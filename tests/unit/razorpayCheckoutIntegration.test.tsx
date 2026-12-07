/// <reference types="jest" />

/**
 * Stage COE Section 7 — Native Razorpay Checkout Integration Tests (Mocked SDK Layer)
 *
 * IMPORTANT BOUNDARY:
 * These tests exercise real mobile service code (`mediaAndPayments.ts`, `AppointmentDetailScreen.tsx`,
 * `SecureSessionManager`) against a MOCKED `react-native-razorpay` SDK and mocked backend handlers.
 * Real on-device `CheckoutActivity` UI testing requires an Android development/preview APK build.
 */

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import React from "react";
import { AppState, Platform, type AppStateStatus } from "react-native";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react-native";

jest.setTimeout(15000);

const mockRazorpayOpen = jest.fn();

jest.mock("react-native-razorpay", () => ({
  __esModule: true,
  default: {
    open: mockRazorpayOpen,
  },
}));

jest.mock("expo-router", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  useLocalSearchParams: () => ({}),
  usePathname: () => "/(tabs)",
  Tabs: Object.assign(({ children }: { children: React.ReactNode }) => children, {
    Screen: () => null,
  }),
  Stack: Object.assign(({ children }: { children: React.ReactNode }) => children, {
    Screen: () => null,
  }),
}));

jest.mock("expo-web-browser", () => ({
  openBrowserAsync: jest.fn(async () => ({ type: "opened" })),
}));

jest.mock("expo-sqlite", () => ({
  openDatabaseAsync: jest.fn(),
  deleteDatabaseAsync: jest.fn(async () => undefined),
}));

import {
  EncryptedDatabaseClient,
  createMobileOfflineRepositories,
  type SqlBindValue,
  type SqlDatabaseExecutor,
  type SqlRunResult,
  type SqliteDriver,
} from "@/database";
import { AppSessionProvider } from "@/context/AppSessionContext";
import { AppointmentDetailScreen } from "@/features/appointments/AppointmentDetailScreen";
import { ApiClientError } from "@/services/api/apiClient";
import {
  classifyRazorpaySdkError,
  defaultNativeRazorpayCheckoutRunner,
  executeNativeRazorpayCheckoutFlow,
  PaymentSessionAbortedError,
} from "@/services/api/mediaAndPayments";
import type { MobilePortalApi } from "@/services/api/portalApi";
import type { MobileAuthApi } from "@/services/auth/authApi";
import {
  SecureSessionManager,
  type SecureStoreAdapter,
} from "@/services/auth/secureSession";
import { MobileRealtimeClient } from "@/services/realtime/wsClient";
import {
  OfflineSyncEngine,
  type AppStateMonitorAdapter,
  type NetworkMonitorAdapter,
} from "@/services/sync/syncEngine";
import type {
  AppointmentPaymentsResponse,
  AppointmentView,
  AuthoritativeUserProfile,
  CreatePaymentOrderResponse,
  VerifyPaymentResponse,
} from "@/types/api";

afterEach(async () => {
  mockRazorpayOpen.mockReset();
  await cleanup();
});

const PATIENT_PROFILE: AuthoritativeUserProfile = {
  userId: "pat-1",
  email: "patient@example.com",
  name: "Aarav Patient",
  role: "PATIENT",
  emailVerified: true,
  approvalStatus: "ACTIVE",
};

const BASE_APPT: AppointmentView = {
  appointmentId: "appt-pay-1",
  patientId: "pat-1",
  patientName: "Aarav Patient",
  doctorId: "doc-1",
  doctorName: "Dr. Meera Nair",
  specialty: "Cardiology",
  date: "2026-12-20",
  startTime: "10:00",
  endTime: "10:30",
  reason: "Annual checkup",
  status: "CONFIRMED",
  paymentStatus: "UNPAID",
  consultationFeeInr: 750,
  version: 1,
  createdAt: "2026-12-07T09:00:00Z",
  updatedAt: "2026-12-07T09:00:00Z",
};

function makeOrderResponse(
  overrides?: Partial<CreatePaymentOrderResponse["checkout"]>
): CreatePaymentOrderResponse {
  const checkout = {
    keyId: "rzp_test_public_only_123",
    orderId: "order_test_9001",
    amountPaise: 75000,
    currency: "INR" as const,
    receipt: "rcpt_appt_pay_1",
    appointmentId: "appt-pay-1",
    ...overrides,
  };
  return {
    paymentOrder: {
      appointmentId: checkout.appointmentId,
      orderGeneration: 1,
      razorpayOrderId: checkout.orderId,
      receipt: checkout.receipt,
      amountPaise: checkout.amountPaise,
      currency: "INR",
      orderStatus: "CREATED",
      appointmentPaymentStatus: "ORDER_CREATED",
      capturedAmountPaise: 0,
      refundedAmountPaise: 0,
      pendingRefundAmountPaise: 0,
      attemptCount: 0,
      createdAt: "2026-12-07T10:00:00Z",
      updatedAt: "2026-12-07T10:00:00Z",
    },
    checkout,
    reusedOrder: false,
    replayed: false,
  };
}

function createMemoryStore(): SecureStoreAdapter {
  const map = new Map<string, string>();
  return {
    async getItemAsync(k) {
      return map.get(k) ?? null;
    },
    async setItemAsync(k, v) {
      map.set(k, v);
    },
    async deleteItemAsync(k) {
      map.delete(k);
    },
  };
}

function createInMemoryDriver(): SqliteDriver {
  let raw: DatabaseSync | null = null;
  const toParams = (p?: SqlBindValue[]) =>
    (p ?? []).map((v) => (v === undefined ? null : v)) as SQLInputValue[];
  return {
    async openDatabaseAsync(): Promise<SqlDatabaseExecutor> {
      if (!raw) raw = new DatabaseSync(":memory:");
      const dbRef = raw;
      let keyed = false;
      return {
        async execAsync(sql: string) {
          if (/^PRAGMA\s+key/i.test(sql.trim())) {
            keyed = true;
            return;
          }
          if (/^PRAGMA\s+journal_mode/i.test(sql.trim())) {
            dbRef.exec("PRAGMA journal_mode = MEMORY;");
            return;
          }
          dbRef.exec(sql);
        },
        async runAsync(sql: string, params?: SqlBindValue[]): Promise<SqlRunResult> {
          const r = dbRef.prepare(sql).run(...toParams(params));
          return {
            changes: Number(r.changes),
            lastInsertRowId: Number(r.lastInsertRowid),
          };
        },
        async getFirstAsync<T>(sql: string, params?: SqlBindValue[]) {
          if (/^\s*PRAGMA\s+cipher_version/i.test(sql)) {
            return keyed ? ({ cipher_version: "4.6.1" } as unknown as T) : null;
          }
          const r = dbRef.prepare(sql).get(...toParams(params));
          return r === undefined ? null : (r as T);
        },
        async getAllAsync<T>(sql: string, params?: SqlBindValue[]) {
          return dbRef.prepare(sql).all(...toParams(params)) as T[];
        },
        async closeAsync() {
          return undefined;
        },
      };
    },
    async deleteDatabaseAsync() {
      raw?.close();
      raw = null;
    },
  };
}

async function buildPaymentUiHarness(portalOverrides?: Partial<MobilePortalApi>) {
  const sessionManager = new SecureSessionManager({ store: createMemoryStore() });
  await sessionManager.setLoginTokens({
    accessToken: "secret-access-token-must-never-log",
    idToken: "id-1",
    refreshToken: "ref-1",
    expiresIn: 3600,
    user: {
      userId: PATIENT_PROFILE.userId,
      email: PATIENT_PROFILE.email,
      name: PATIENT_PROFILE.name,
      role: "PATIENT",
    },
  });
  sessionManager.setAuthoritativeProfile(PATIENT_PROFILE);

  const dbClient = new EncryptedDatabaseClient({
    sessionManager,
    driver: createInMemoryDriver(),
  });
  const repos = createMobileOfflineRepositories({ dbClient, sessionManager });

  let serverAppt: AppointmentView = { ...BASE_APPT };
  let serverPayments: AppointmentPaymentsResponse = {
    order: null,
    attempts: [],
    refunds: [],
    hasMore: false,
  };

  const portalApi = {
    listApprovedDoctors: jest.fn(async () => ({ items: [] })),
    getDoctorSlots: jest.fn(async () => ({
      doctorId: "doc-1",
      date: "2026-12-20",
      timezone: "Asia/Kolkata",
      slots: [],
    })),
    bookAppointment: jest.fn(),
    listAppointments: jest.fn(async () => ({
      items: [serverAppt],
      hasMore: false,
      pageBudgetExhausted: false,
    })),
    getAppointmentById: jest.fn(async () => ({ ...serverAppt })),
    transitionAppointmentStatus: jest.fn(),
    requestReportUploadUrl: jest.fn(),
    confirmReportUpload: jest.fn(),
    listAppointmentReports: jest.fn(async () => ({ items: [] })),
    getReportDownloadUrl: jest.fn(),
    listCallerPrescriptions: jest.fn(async () => ({ items: [] })),
    listAppointmentPrescriptions: jest.fn(async () => ({ items: [] })),
    listPrescriptionVersions: jest.fn(async () => ({ items: [] })),
    createPrescription: jest.fn(),
    amendPrescription: jest.fn(),
    createPaymentOrder: jest.fn(async () => makeOrderResponse()),
    verifyPayment: jest.fn(async () => {
      serverAppt = { ...serverAppt, paymentStatus: "PAID" };
      const orderView = {
        ...makeOrderResponse().paymentOrder,
        orderStatus: "PAID" as const,
        appointmentPaymentStatus: "PAID" as const,
        capturedAmountPaise: 75000,
        attemptCount: 1,
      };
      serverPayments = {
        ...serverPayments,
        order: orderView,
        attempts: [
          {
            attemptId: "att-captured-1",
            appointmentId: serverAppt.appointmentId,
            razorpayOrderId: "order_test_9001",
            razorpayPaymentId: "pay_native001",
            amountPaise: 75000,
            currency: "INR",
            status: "CAPTURED",
            source: "CLIENT_VERIFY",
            createdAt: "2026-12-07T10:01:00Z",
            capturedAt: "2026-12-07T10:01:00Z",
          },
        ],
      };
      return {
        paymentOrder: orderView,
        appointmentPaymentStatus: "PAID",
        alreadyPaid: false,
      } satisfies VerifyPaymentResponse;
    }),
    recordPaymentFailure: jest.fn(async (_id, payload) => {
      serverAppt = { ...serverAppt, paymentStatus: "FAILED" };
      serverPayments = {
        ...serverPayments,
        attempts: [
          {
            attemptId: "att-failed-1",
            appointmentId: serverAppt.appointmentId,
            razorpayOrderId: payload.razorpay_order_id,
            amountPaise: 75000,
            currency: "INR",
            status: "FAILED",
            source: "CLIENT_FAIL",
            failureCode: payload.errorCode,
            failureDescription: payload.errorDescription,
            createdAt: "2026-12-07T10:01:00Z",
            failedAt: "2026-12-07T10:01:00Z",
          },
        ],
      };
      return {
        attempt: serverPayments.attempts[0],
        appointmentPaymentStatus: "FAILED" as const,
        replayed: false,
      };
    }),
    listAppointmentPayments: jest.fn(async () => ({ ...serverPayments })),
    issueWebSocketTicket: jest.fn(async () => ({
      ticket: "tk-1",
      expiresInSeconds: 60,
      wsEndpoint: "wss://ws.example.com",
    })),
    listNotifications: jest.fn(async () => ({
      items: [],
      unreadCount: 0,
      hasMore: false,
      pageBudgetExhausted: false,
      serverTime: "2026-12-07T10:00:00Z",
    })),
    getUnreadNotificationsCount: jest.fn(async () => ({
      unreadCount: 0,
      serverTime: "2026-12-07T10:00:00Z",
    })),
    markNotificationRead: jest.fn(),
    markNotificationUnread: jest.fn(),
    markAllNotificationsRead: jest.fn(),
    ...portalOverrides,
  } as unknown as MobilePortalApi;

  const authApi = {
    register: jest.fn(),
    confirmRegistration: jest.fn(),
    resendRegistrationCode: jest.fn(),
    requestLoginOtp: jest.fn(),
    verifyLoginOtp: jest.fn(),
    getMe: jest.fn(async () => PATIENT_PROFILE),
    hydrateSession: jest.fn(async () => PATIENT_PROFILE),
    logout: jest.fn(async () => sessionManager.performFailClosedLogout("manual")),
  } as unknown as MobileAuthApi;

  let netOnline = true;
  const netListeners = new Set<
    (state: { isConnected: boolean; isInternetReachable: boolean }) => void
  >();
  const networkMonitor: NetworkMonitorAdapter = {
    fetch: async () => ({
      isConnected: netOnline,
      isInternetReachable: netOnline,
    }),
    addEventListener: (cb) => {
      netListeners.add(cb);
      return () => {
        netListeners.delete(cb);
      };
    },
  };
  const appStateMonitor: AppStateMonitorAdapter = {
    addEventListener: () => () => undefined,
  };
  const syncEngine = new OfflineSyncEngine({
    repos,
    portalApi,
    authApi,
    sessionManager,
    networkMonitor,
    appStateMonitor,
  });
  const realtimeClient = new MobileRealtimeClient({
    portalApi,
    sessionManager,
    appStateMonitor,
    onEvent: () => undefined,
    onPollFallback: async () => undefined,
    wsFactory: () => ({
      readyState: 1,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send: () => undefined,
      close: () => undefined,
    }),
  });

  return {
    sessionManager,
    repos,
    portalApi,
    authApi,
    setOnline: (online: boolean) => {
      netOnline = online;
      for (const cb of netListeners) {
        cb({ isConnected: online, isInternetReachable: online });
      }
    },
    setServerState: (appt: AppointmentView, pay: AppointmentPaymentsResponse) => {
      serverAppt = appt;
      serverPayments = pay;
    },
    overrides: {
      sessionManager,
      dbClient,
      repos,
      portalApi,
      authApi,
      syncEngine,
      realtimeClient,
    },
  };
}

describe("COE Section 7 — Native Razorpay Checkout SDK Security & UI Flows (Mocked SDK)", () => {
  it("replaces manual payment inputs with Pay Now, creates backend order, launches native Razorpay SDK with server amount/key, and verifies signature on backend", async () => {
    const consoleSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const { overrides, portalApi } = await buildPaymentUiHarness();

    let capturedOptions: Record<string, unknown> | undefined;
    const view = await render(
      <AppSessionProvider overrides={overrides}>
        <AppointmentDetailScreen
          appointmentIdOverride="appt-pay-1"
          openNativeCheckoutOverride={async (opts) => {
            capturedOptions = opts as unknown as Record<string, unknown>;
            return {
              razorpay_order_id: opts.order_id,
              razorpay_payment_id: "pay_native001",
              razorpay_signature: "sig_hmac_secret_proof_123456",
            };
          }}
        />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(view.getByTestId("create-payment-order-button")).toBeTruthy();
    });

    // Ensure manual payment entry inputs are completely absent
    expect(view.queryByTestId("rzp-payment-id-input")).toBeNull();
    expect(view.queryByTestId("rzp-signature-input")).toBeNull();

    await fireEvent.press(view.getByTestId("create-payment-order-button"));

    await waitFor(() => {
      expect(view.getByText(/Payment verified and confirmed by backend/i)).toBeTruthy();
      expect(view.getByText(/Payment Status: PAID/)).toBeTruthy();
    });

    expect(portalApi.createPaymentOrder).toHaveBeenCalledTimes(1);
    expect(capturedOptions).toMatchObject({
      key: "rzp_test_public_only_123",
      order_id: "order_test_9001",
      amount: 75000,
      currency: "INR",
      retry: { enabled: false },
    });
    expect(portalApi.verifyPayment).toHaveBeenCalledWith("appt-pay-1", {
      razorpay_order_id: "order_test_9001",
      razorpay_payment_id: "pay_native001",
      razorpay_signature: "sig_hmac_secret_proof_123456",
    });

    // No tokens, signatures, or secret values logged
    const allLogs = consoleSpy.mock.calls.flat().join(" ");
    expect(allLogs).not.toContain("sig_hmac_secret_proof_123456");
    expect(allLogs).not.toContain("secret-access-token");
    consoleSpy.mockRestore();
  });

  it("never marks appointment PAID when backend rejects an invalid Razorpay signature", async () => {
    const { overrides, portalApi } = await buildPaymentUiHarness({
      verifyPayment: jest.fn(async () => {
        throw new ApiClientError({
          status: 400,
          code: "BAD_REQUEST",
          message: "Invalid Razorpay payment signature",
        });
      }),
    });

    const view = await render(
      <AppSessionProvider overrides={overrides}>
        <AppointmentDetailScreen
          appointmentIdOverride="appt-pay-1"
          openNativeCheckoutOverride={async (opts) => ({
            razorpay_order_id: opts.order_id,
            razorpay_payment_id: "pay_badSig1",
            razorpay_signature: "tampered_sig_value_00000000",
          })}
        />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(view.getByTestId("create-payment-order-button")).toBeTruthy();
    });

    await fireEvent.press(view.getByTestId("create-payment-order-button"));

    await waitFor(() => {
      expect(portalApi.verifyPayment).toHaveBeenCalledTimes(1);
      expect(view.getByText(/Invalid Razorpay payment signature/)).toBeTruthy();
    });

    expect(view.queryByText(/Payment Status: PAID/)).toBeNull();
    expect(view.getByTestId("create-payment-order-button")).toBeTruthy();
  });

  it("handles user cancellation cleanly without falsely verifying or clobbering status, and allows retry", async () => {
    const { overrides, portalApi } = await buildPaymentUiHarness();

    let attempt = 0;
    const view = await render(
      <AppSessionProvider overrides={overrides}>
        <AppointmentDetailScreen
          appointmentIdOverride="appt-pay-1"
          openNativeCheckoutOverride={async (opts) => {
            attempt += 1;
            if (attempt === 1) {
              throw {
                code: 0,
                reason: "payment_cancelled",
                description: "Payment Cancelled by User",
                metadata: { order_id: opts.order_id },
              };
            }
            return {
              razorpay_order_id: opts.order_id,
              razorpay_payment_id: "pay_retryOk1",
              razorpay_signature: "sig_valid_after_cancel_1234",
            };
          }}
        />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(view.getByTestId("create-payment-order-button")).toBeTruthy();
    });

    await fireEvent.press(view.getByTestId("create-payment-order-button"));

    await waitFor(() => {
      expect(
        view.getByText(/Payment checkout cancelled\. No payment was confirmed\./)
      ).toBeTruthy();
      expect(view.getByText("Retry Pay Now")).toBeTruthy();
    });
    expect(portalApi.verifyPayment).not.toHaveBeenCalled();

    // Retry safely
    await fireEvent.press(view.getByTestId("create-payment-order-button"));
    await waitFor(() => {
      expect(view.getByText(/Payment Status: PAID/)).toBeTruthy();
    });
    expect(portalApi.verifyPayment).toHaveBeenCalledTimes(1);
  });

  it("records gateway payment failures cleanly via backend /fail endpoint", async () => {
    const { overrides, portalApi } = await buildPaymentUiHarness();

    const view = await render(
      <AppSessionProvider overrides={overrides}>
        <AppointmentDetailScreen
          appointmentIdOverride="appt-pay-1"
          openNativeCheckoutOverride={async (opts) => {
            throw {
              code: 1,
              source: "bank",
              description: "Insufficient test balance",
              metadata: {
                order_id: opts.order_id,
                payment_id: "pay_failed1",
              },
            };
          }}
        />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(view.getByTestId("create-payment-order-button")).toBeTruthy();
    });

    await fireEvent.press(view.getByTestId("create-payment-order-button"));

    await waitFor(() => {
      expect(portalApi.recordPaymentFailure).toHaveBeenCalledWith(
        "appt-pay-1",
        {
          razorpay_order_id: "order_test_9001",
          razorpay_payment_id: "pay_failed1",
          errorCode: "RZP_1",
          errorDescription: "Insufficient test balance",
          errorSource: "bank",
        },
        expect.any(String)
      );
      expect(view.getByText(/Insufficient test balance/)).toBeTruthy();
    });
    expect(portalApi.verifyPayment).not.toHaveBeenCalled();
  });

  it("enters pending_reconcile on /verify timeout, never shows PAID prematurely, and reconciles when AppState returns active or user taps Reconcile", async () => {
    let appStateHandler: ((state: AppStateStatus) => void) | null = null;
    const addListenerSpy = jest
      .spyOn(AppState, "addEventListener")
      .mockImplementation((_type, handler) => {
        appStateHandler = handler;
        return { remove: jest.fn() };
      });

    const { overrides, portalApi, setServerState } = await buildPaymentUiHarness({
      verifyPayment: jest.fn(async () => {
        throw new ApiClientError({
          status: 408,
          code: "TIMEOUT",
          message: "Verify timed out",
          isTimeout: true,
        });
      }),
    });

    const view = await render(
      <AppSessionProvider overrides={overrides}>
        <AppointmentDetailScreen
          appointmentIdOverride="appt-pay-1"
          openNativeCheckoutOverride={async (opts) => ({
            razorpay_order_id: opts.order_id,
            razorpay_payment_id: "pay_timeout1",
            razorpay_signature: "sig_valid_timeout_12345678",
          })}
        />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(view.getByTestId("create-payment-order-button")).toBeTruthy();
    });

    await fireEvent.press(view.getByTestId("create-payment-order-button"));

    await waitFor(() => {
      expect(view.getByTestId("reconcile-payment-button")).toBeTruthy();
    });
    expect(view.queryByText(/Payment Status: PAID/)).toBeNull();

    // Webhook completes asynchronously on backend; returning to foreground / clicking reconcile refreshes server PAID status
    setServerState(
      { ...BASE_APPT, paymentStatus: "PAID" },
      {
        order: {
          ...makeOrderResponse().paymentOrder,
          orderStatus: "PAID",
          appointmentPaymentStatus: "PAID",
        },
        attempts: [],
        refunds: [],
        hasMore: false,
      }
    );

    await act(async () => {
      appStateHandler?.("background");
      appStateHandler?.("active");
    });

    await waitFor(() => {
      expect(view.getByText(/Payment Status: PAID/)).toBeTruthy();
    });
    expect(portalApi.getAppointmentById).toHaveBeenCalled();
    addListenerSpy.mockRestore();
  });

  it("blocks repeated Pay Now double-taps, deduplicates identical SDK callbacks, and aborts on session/account switch mid-checkout", async () => {
    // 1. Repeated Pay Now double-tap protection in UI
    const { overrides, portalApi, sessionManager } = await buildPaymentUiHarness();
    const deferred: {
      resolve?: (val: {
        razorpay_order_id: string;
        razorpay_payment_id: string;
        razorpay_signature: string;
      }) => void;
    } = {};
    const sdkOpenSpy = jest.fn(
      () =>
        new Promise<{
          razorpay_order_id: string;
          razorpay_payment_id: string;
          razorpay_signature: string;
        }>((resolve) => {
          deferred.resolve = resolve;
        })
    );

    const view = await render(
      <AppSessionProvider overrides={overrides}>
        <AppointmentDetailScreen
          appointmentIdOverride="appt-pay-1"
          openNativeCheckoutOverride={sdkOpenSpy}
        />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(view.getByTestId("create-payment-order-button")).toBeTruthy();
    });

    await fireEvent.press(view.getByTestId("create-payment-order-button"));
    await fireEvent.press(view.getByTestId("create-payment-order-button"));

    await waitFor(() => {
      expect(sdkOpenSpy).toHaveBeenCalledTimes(1);
    });
    expect(portalApi.createPaymentOrder).toHaveBeenCalledTimes(1);

    // Account logs out while native CheckoutActivity is open -> verification aborted!
    await act(async () => {
      await sessionManager.performFailClosedLogout("manual");
    });
    await act(async () => {
      deferred.resolve?.({
        razorpay_order_id: "order_test_9001",
        razorpay_payment_id: "pay_staleSession1",
        razorpay_signature: "sig_valid_after_logout_123456",
      });
    });

    await waitFor(() => {
      expect(portalApi.verifyPayment).not.toHaveBeenCalled();
      expect(portalApi.recordPaymentFailure).not.toHaveBeenCalled();
    });

    // 2. Concurrency-safe callback deduplication: second concurrent call cannot clear in-flight key
    const processedKeys = new Set<string>();
    const verifyGate: { resolve?: (val: VerifyPaymentResponse) => void } = {};
    const slowVerifyMock = jest.fn(
      () =>
        new Promise<VerifyPaymentResponse>((resolve) => {
          verifyGate.resolve = resolve;
        })
    );
    const failOnRetryVerifyMock = jest.fn(async () => {
      throw new ApiClientError({
        status: 408,
        code: "TIMEOUT",
        message: "Verify timeout",
        isTimeout: true,
      });
    });

    const firstInFlight = executeNativeRazorpayCheckoutFlow({
      portalApi: {
        createPaymentOrder: async () => makeOrderResponse(),
        verifyPayment: slowVerifyMock,
        recordPaymentFailure: jest.fn(),
        listAppointmentPayments: jest.fn(),
      },
      appointmentId: "appt-pay-1",
      isOnline: true,
      assertActiveSession: () => undefined,
      checkoutMeta: {
        doctorName: "Dr. Meera",
        patientName: "Aarav",
        patientEmail: "pat@example.com",
      },
      processedPaymentKeys: processedKeys,
      openNativeCheckout: async () => ({
        razorpay_order_id: "order_test_9001",
        razorpay_payment_id: "pay_dup999",
        razorpay_signature: "sig_valid_dup_callback_123456",
      }),
    });

    await waitFor(() => {
      expect(slowVerifyMock).toHaveBeenCalledTimes(1);
    });

    const concurrentDup = await executeNativeRazorpayCheckoutFlow({
      portalApi: {
        createPaymentOrder: async () => makeOrderResponse(),
        verifyPayment: failOnRetryVerifyMock,
        recordPaymentFailure: jest.fn(),
        listAppointmentPayments: jest.fn(),
      },
      appointmentId: "appt-pay-1",
      isOnline: true,
      assertActiveSession: () => undefined,
      checkoutMeta: {
        doctorName: "Dr. Meera",
        patientName: "Aarav",
        patientEmail: "pat@example.com",
      },
      processedPaymentKeys: processedKeys,
      openNativeCheckout: async () => ({
        razorpay_order_id: "order_test_9001",
        razorpay_payment_id: "pay_dup999",
        razorpay_signature: "sig_valid_dup_callback_123456",
      }),
    });
    expect(concurrentDup.outcome).toBe("duplicate_ignored");
    expect(failOnRetryVerifyMock).not.toHaveBeenCalled();

    verifyGate.resolve?.({
      paymentOrder: {
        ...makeOrderResponse().paymentOrder,
        orderStatus: "PAID" as const,
        appointmentPaymentStatus: "PAID" as const,
      },
      appointmentPaymentStatus: "PAID" as const,
      alreadyPaid: false,
    });
    const first = await firstInFlight;
    expect(first.outcome).toBe("verified");
    expect(slowVerifyMock).toHaveBeenCalledTimes(1);

    const postVerifyDup = await executeNativeRazorpayCheckoutFlow({
      portalApi: {
        createPaymentOrder: async () => makeOrderResponse(),
        verifyPayment: slowVerifyMock,
        recordPaymentFailure: jest.fn(),
        listAppointmentPayments: jest.fn(),
      },
      appointmentId: "appt-pay-1",
      isOnline: true,
      assertActiveSession: () => undefined,
      checkoutMeta: {
        doctorName: "Dr. Meera",
        patientName: "Aarav",
        patientEmail: "pat@example.com",
      },
      processedPaymentKeys: processedKeys,
      openNativeCheckout: async () => ({
        razorpay_order_id: "order_test_9001",
        razorpay_payment_id: "pay_dup999",
        razorpay_signature: "sig_valid_dup_callback_123456",
      }),
    });
    expect(postVerifyDup.outcome).toBe("duplicate_ignored");
    expect(slowVerifyMock).toHaveBeenCalledTimes(1);
  });

  it("delegates to official react-native-razorpay on native platforms and rejects Web browser checkout without invoking native module", async () => {
    const origOs = Platform.OS;
    try {
      Object.defineProperty(Platform, "OS", { value: "web", configurable: true });
      await expect(
        defaultNativeRazorpayCheckoutRunner({
          key: "rzp_test_public",
          amount: 50000,
          currency: "INR",
          order_id: "order_test_1",
        })
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(mockRazorpayOpen).not.toHaveBeenCalled();

      Object.defineProperty(Platform, "OS", {
        value: "android",
        configurable: true,
      });
      mockRazorpayOpen.mockResolvedValueOnce({
        razorpay_order_id: "order_test_1",
        razorpay_payment_id: "pay_android1",
        razorpay_signature: "sig_android_1234567890",
      });
      const sdkRes = await defaultNativeRazorpayCheckoutRunner({
        key: "rzp_test_public",
        amount: 50000,
        currency: "INR",
        order_id: "order_test_1",
      });
      expect(mockRazorpayOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          key: "rzp_test_public",
          amount: 50000,
          order_id: "order_test_1",
        })
      );
      expect(sdkRes.razorpay_payment_id).toBe("pay_android1");
    } finally {
      Object.defineProperty(Platform, "OS", { value: origOs, configurable: true });
    }
  });

  it("rejects invalid backend order responses and malformed/mismatched SDK callbacks before calling /verify", async () => {
    const verifySpy = jest.fn();
    const failSpy = jest.fn();
    const openSpy = jest.fn();

    await expect(
      executeNativeRazorpayCheckoutFlow({
        portalApi: {
          createPaymentOrder: async () => ({
            ...makeOrderResponse({ amountPaise: 0, orderId: "invalid_order" }),
          }),
          verifyPayment: verifySpy,
          recordPaymentFailure: failSpy,
          listAppointmentPayments: jest.fn(),
        },
        appointmentId: "appt-pay-1",
        isOnline: true,
        assertActiveSession: () => undefined,
        checkoutMeta: {
          doctorName: "Dr. Meera",
          patientName: "Aarav",
          patientEmail: "pat@example.com",
        },
        openNativeCheckout: openSpy,
      })
    ).rejects.toMatchObject({ status: 502, code: "INTERNAL_ERROR" });
    expect(openSpy).not.toHaveBeenCalled();

    await expect(
      executeNativeRazorpayCheckoutFlow({
        portalApi: {
          createPaymentOrder: async () => makeOrderResponse(),
          verifyPayment: verifySpy,
          recordPaymentFailure: failSpy,
          listAppointmentPayments: jest.fn(),
        },
        appointmentId: "appt-pay-1",
        isOnline: true,
        assertActiveSession: () => undefined,
        checkoutMeta: {
          doctorName: "Dr. Meera",
          patientName: "Aarav",
          patientEmail: "pat@example.com",
        },
        openNativeCheckout: async () => ({
          razorpay_order_id: "order_test_9001",
          razorpay_payment_id: "bad_payment_id",
          razorpay_signature: "sig_valid_hmac_proof_123456",
        }),
      })
    ).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });

    await expect(
      executeNativeRazorpayCheckoutFlow({
        portalApi: {
          createPaymentOrder: async () => makeOrderResponse(),
          verifyPayment: verifySpy,
          recordPaymentFailure: failSpy,
          listAppointmentPayments: jest.fn(),
        },
        appointmentId: "appt-pay-1",
        isOnline: true,
        assertActiveSession: () => undefined,
        checkoutMeta: {
          doctorName: "Dr. Meera",
          patientName: "Aarav",
          patientEmail: "pat@example.com",
        },
        openNativeCheckout: async () => ({
          razorpay_order_id: "order_other_9999",
          razorpay_payment_id: "pay_validId1",
          razorpay_signature: "sig_valid_hmac_proof_123456",
        }),
      })
    ).rejects.toMatchObject({ status: 409, code: "CONFLICT" });

    expect(verifySpy).not.toHaveBeenCalled();
    expect(failSpy).not.toHaveBeenCalled();
  });

  it("distinguishes Checkout timeout (Android code 2 NETWORK_ERROR) from user cancel and gateway declines containing 'cancel'", async () => {
    expect(
      classifyRazorpaySdkError({
        code: 2,
        description: "Network error during checkout",
      })
    ).toMatchObject({ cancelled: false, uncertainTimeout: true });

    expect(
      classifyRazorpaySdkError({
        code: 2,
        description: "Payment Cancelled",
      })
    ).toMatchObject({ cancelled: true, uncertainTimeout: false });

    expect(
      classifyRazorpaySdkError({
        code: 1,
        source: "bank",
        description: "Transaction cancelled by issuer risk control",
      })
    ).toMatchObject({ cancelled: false, uncertainTimeout: false });

    const recordFailSpy = jest.fn();
    const timeoutOutcome = await executeNativeRazorpayCheckoutFlow({
      portalApi: {
        createPaymentOrder: async () => makeOrderResponse(),
        verifyPayment: jest.fn(),
        recordPaymentFailure: recordFailSpy,
        listAppointmentPayments: jest.fn(async () => ({
          order: makeOrderResponse().paymentOrder,
          attempts: [],
          refunds: [],
          hasMore: false,
        })),
      },
      appointmentId: "appt-pay-1",
      isOnline: true,
      assertActiveSession: () => undefined,
      checkoutMeta: {
        doctorName: "Dr. Meera",
        patientName: "Aarav",
        patientEmail: "pat@example.com",
      },
      openNativeCheckout: async () => {
        throw { code: 2, description: "Checkout timed out waiting for bank" };
      },
    });
    expect(timeoutOutcome.outcome).toBe("verification_pending");
    expect(recordFailSpy).not.toHaveBeenCalled();
  });

  it("handles HTTP 401, 403, 404, 409 (authorized-not-captured) and mid-verify session abort safely without duplicate orders", async () => {
    for (const errCase of [
      { status: 401, code: "UNAUTHORIZED" as const, msg: "Session expired" },
      { status: 403, code: "FORBIDDEN" as const, msg: "Cannot verify another user payment" },
      { status: 404, code: "NOT_FOUND" as const, msg: "Payment order not found" },
    ]) {
      const processed = new Set<string>();
      await expect(
        executeNativeRazorpayCheckoutFlow({
          portalApi: {
            createPaymentOrder: async () => makeOrderResponse(),
            verifyPayment: async () => {
              throw new ApiClientError({
                status: errCase.status,
                code: errCase.code,
                message: errCase.msg,
              });
            },
            recordPaymentFailure: jest.fn(),
            listAppointmentPayments: jest.fn(),
          },
          appointmentId: "appt-pay-1",
          isOnline: true,
          assertActiveSession: () => undefined,
          checkoutMeta: {
            doctorName: "Dr. Meera",
            patientName: "Aarav",
            patientEmail: "pat@example.com",
          },
          processedPaymentKeys: processed,
          openNativeCheckout: async () => ({
            razorpay_order_id: "order_test_9001",
            razorpay_payment_id: "pay_errCase1",
            razorpay_signature: "sig_valid_err_test_123456",
          }),
        })
      ).rejects.toMatchObject({ status: errCase.status, message: errCase.msg });
      expect(processed.size).toBe(0);
    }

    const createOrderSpy = jest.fn(async () => makeOrderResponse());
    const conflictPending = await executeNativeRazorpayCheckoutFlow({
      portalApi: {
        createPaymentOrder: createOrderSpy,
        verifyPayment: async () => {
          throw new ApiClientError({
            status: 409,
            code: "CONFLICT",
            message: "Payment is authorized but not yet captured",
          });
        },
        recordPaymentFailure: jest.fn(),
        listAppointmentPayments: jest.fn(async () => ({
          order: {
            ...makeOrderResponse().paymentOrder,
            appointmentPaymentStatus: "AUTHORIZED" as const,
          },
          attempts: [],
          refunds: [],
          hasMore: false,
        })),
      },
      appointmentId: "appt-pay-1",
      isOnline: true,
      assertActiveSession: () => undefined,
      checkoutMeta: {
        doctorName: "Dr. Meera",
        patientName: "Aarav",
        patientEmail: "pat@example.com",
      },
      openNativeCheckout: async () => ({
        razorpay_order_id: "order_test_9001",
        razorpay_payment_id: "pay_authPending1",
        razorpay_signature: "sig_valid_auth_1234567890",
      }),
    });
    expect(conflictPending.outcome).toBe("verification_pending");
    if (conflictPending.outcome === "verification_pending") {
      expect(conflictPending.errorMessage).toContain(
        "Payment is authorized but not yet captured"
      );
    }
    expect(createOrderSpy).toHaveBeenCalledTimes(1);

    // Session switches mid-verify -> aborts via PaymentSessionAbortedError without returning verified
    let sessionAlive = true;
    await expect(
      executeNativeRazorpayCheckoutFlow({
        portalApi: {
          createPaymentOrder: async () => makeOrderResponse(),
          verifyPayment: async () => {
            sessionAlive = false;
            return {
              paymentOrder: {
                ...makeOrderResponse().paymentOrder,
                orderStatus: "PAID" as const,
                appointmentPaymentStatus: "PAID" as const,
              },
              appointmentPaymentStatus: "PAID" as const,
              alreadyPaid: false,
            };
          },
          recordPaymentFailure: jest.fn(),
          listAppointmentPayments: jest.fn(),
        },
        appointmentId: "appt-pay-1",
        isOnline: true,
        assertActiveSession: () => {
          if (!sessionAlive) throw new PaymentSessionAbortedError();
        },
        checkoutMeta: {
          doctorName: "Dr. Meera",
          patientName: "Aarav",
          patientEmail: "pat@example.com",
        },
        openNativeCheckout: async () => ({
          razorpay_order_id: "order_test_9001",
          razorpay_payment_id: "pay_midVerifyAbort1",
          razorpay_signature: "sig_valid_abort_12345678",
        }),
      })
    ).rejects.toBeInstanceOf(PaymentSessionAbortedError);
  });

  it("recovers from reconciliation failure when network connectivity restores without creating duplicate orders", async () => {
    const {
      overrides,
      portalApi,
      setServerState,
      setOnline,
    } = await buildPaymentUiHarness({
      verifyPayment: jest.fn(async () => {
        throw new ApiClientError({
          status: 408,
          code: "TIMEOUT",
          message: "Verify timeout",
          isTimeout: true,
        });
      }),
    });

    const view = await render(
      <AppSessionProvider overrides={overrides}>
        <AppointmentDetailScreen
          appointmentIdOverride="appt-pay-1"
          openNativeCheckoutOverride={async (opts) => ({
            razorpay_order_id: opts.order_id,
            razorpay_payment_id: "pay_netRecover1",
            razorpay_signature: "sig_valid_net_recover_1234",
          })}
        />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(view.getByTestId("create-payment-order-button")).toBeTruthy();
    });

    await fireEvent.press(view.getByTestId("create-payment-order-button"));
    await waitFor(() => {
      expect(view.getByTestId("reconcile-payment-button")).toBeTruthy();
    });

    (portalApi.getAppointmentById as jest.Mock).mockRejectedValueOnce(
      new ApiClientError({
        status: 0,
        code: "NETWORK_ERROR",
        message: "Temporary offline failure",
        isNetworkError: true,
      })
    );
    await fireEvent.press(view.getByTestId("reconcile-payment-button"));
    await waitFor(() => {
      expect(view.getByText(/Temporary offline failure/)).toBeTruthy();
      expect(view.getByTestId("reconcile-payment-button")).toBeTruthy();
    });

    await act(async () => {
      setOnline(false);
    });
    setServerState(
      { ...BASE_APPT, paymentStatus: "PAID" },
      {
        order: {
          ...makeOrderResponse().paymentOrder,
          orderStatus: "PAID",
          appointmentPaymentStatus: "PAID",
        },
        attempts: [],
        refunds: [],
        hasMore: false,
      }
    );
    await act(async () => {
      setOnline(true);
    });
    await waitFor(() => {
      expect(view.getByText(/Payment Status: PAID/)).toBeTruthy();
    });
    expect(portalApi.createPaymentOrder).toHaveBeenCalledTimes(1);
  });

  it("ignores stale UNPAID server responses resolving after a newer PAID response", async () => {
    const deferredGet: Array<(v: AppointmentView) => void> = [];
    const customHarness = await buildPaymentUiHarness({
      getAppointmentById: jest.fn(
        () =>
          new Promise<AppointmentView>((resolve) => {
            deferredGet.push(resolve);
          })
      ),
    });

    const staleView = await render(
      <AppSessionProvider overrides={customHarness.overrides}>
        <AppointmentDetailScreen appointmentIdOverride="appt-pay-1" />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(deferredGet.length).toBe(1);
    });

    await act(async () => {
      customHarness.setOnline(false);
    });
    await act(async () => {
      customHarness.setOnline(true);
    });

    await waitFor(() => {
      expect(deferredGet.length).toBeGreaterThanOrEqual(2);
    });

    await act(async () => {
      deferredGet[deferredGet.length - 1]?.({
        ...BASE_APPT,
        paymentStatus: "PAID",
      });
    });
    await waitFor(() => {
      expect(staleView.getByText(/Payment Status: PAID/)).toBeTruthy();
    });

    await act(async () => {
      deferredGet[0]?.({ ...BASE_APPT, paymentStatus: "UNPAID" });
    });
    expect(staleView.getByText(/Payment Status: PAID/)).toBeTruthy();
    expect(staleView.queryByText(/Payment Status: UNPAID/)).toBeNull();
  });

  it("isolates account switching mid-checkout and handles component unmount during async checkout cleanly", async () => {
    const switchHarness = await buildPaymentUiHarness();
    const openDeferred: {
      resolve?: (val: {
        razorpay_order_id: string;
        razorpay_payment_id: string;
        razorpay_signature: string;
      }) => void;
    } = {};
    const switchView = await render(
      <AppSessionProvider overrides={switchHarness.overrides}>
        <AppointmentDetailScreen
          appointmentIdOverride="appt-pay-1"
          openNativeCheckoutOverride={() =>
            new Promise<{
              razorpay_order_id: string;
              razorpay_payment_id: string;
              razorpay_signature: string;
            }>((resolve) => {
              openDeferred.resolve = resolve;
            })
          }
        />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(switchView.getByTestId("create-payment-order-button")).toBeTruthy();
    });
    await fireEvent.press(switchView.getByTestId("create-payment-order-button"));
    await waitFor(() => {
      expect(openDeferred.resolve).toBeDefined();
    });

    await act(async () => {
      await switchHarness.sessionManager.performFailClosedLogout("manual");
      await switchHarness.sessionManager.setLoginTokens({
        accessToken: "pat-2-token",
        idToken: "id-2",
        refreshToken: "ref-2",
        expiresIn: 3600,
        user: {
          userId: "pat-2",
          email: "pat2@example.com",
          name: "Meera Patient",
          role: "PATIENT",
        },
      });
      switchHarness.sessionManager.setAuthoritativeProfile({
        ...PATIENT_PROFILE,
        userId: "pat-2",
        email: "pat2@example.com",
        name: "Meera Patient",
      });
      openDeferred.resolve?.({
        razorpay_order_id: "order_test_9001",
        razorpay_payment_id: "pay_switched1",
        razorpay_signature: "sig_valid_switched_123456",
      });
    });

    await waitFor(() => {
      expect(switchHarness.portalApi.verifyPayment).not.toHaveBeenCalled();
      expect(switchHarness.portalApi.recordPaymentFailure).not.toHaveBeenCalled();
    });

    await switchView.unmount();

    // Also test direct unmount while checkout promise settles
    const unmountHarness = await buildPaymentUiHarness();
    const unmountDeferred: {
      resolve?: (val: {
        razorpay_order_id: string;
        razorpay_payment_id: string;
        razorpay_signature: string;
      }) => void;
    } = {};
    const unmountView = await render(
      <AppSessionProvider overrides={unmountHarness.overrides}>
        <AppointmentDetailScreen
          appointmentIdOverride="appt-pay-1"
          openNativeCheckoutOverride={() =>
            new Promise<{
              razorpay_order_id: string;
              razorpay_payment_id: string;
              razorpay_signature: string;
            }>((resolve) => {
              unmountDeferred.resolve = resolve;
            })
          }
        />
      </AppSessionProvider>
    );
    await waitFor(() => {
      expect(unmountView.getByTestId("create-payment-order-button")).toBeTruthy();
    });
    await fireEvent.press(unmountView.getByTestId("create-payment-order-button"));
    await waitFor(() => {
      expect(unmountDeferred.resolve).toBeDefined();
    });
    await unmountView.unmount();
    await act(async () => {
      unmountDeferred.resolve?.({
        razorpay_order_id: "order_test_9001",
        razorpay_payment_id: "pay_afterUnmount1",
        razorpay_signature: "sig_valid_unmount_1234567",
      });
    });
    expect(unmountHarness.portalApi.verifyPayment).not.toHaveBeenCalled();
  });

  it("reuses the order idempotency key across transient retries and issues a fresh key for a new attempt", async () => {
    const retryKeys: Array<string | undefined> = [];
    const idempHarness = await buildPaymentUiHarness({
      createPaymentOrder: jest.fn(async (_id, key) => {
        retryKeys.push(key);
        if (retryKeys.length === 1) {
          throw new ApiClientError({
            status: 0,
            code: "NETWORK_ERROR",
            message: "Transient order timeout",
            isNetworkError: true,
          });
        }
        return makeOrderResponse();
      }),
    });
    const idempView = await render(
      <AppSessionProvider overrides={idempHarness.overrides}>
        <AppointmentDetailScreen
          appointmentIdOverride="appt-pay-1"
          openNativeCheckoutOverride={async (opts) => {
            if (retryKeys.length === 2) {
              throw {
                code: 0,
                reason: "payment_cancelled",
                description: "Payment Cancelled",
                metadata: { order_id: opts.order_id },
              };
            }
            return {
              razorpay_order_id: opts.order_id,
              razorpay_payment_id: "pay_idempOk1",
              razorpay_signature: "sig_valid_idemp_12345678",
            };
          }}
        />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(idempView.getByTestId("create-payment-order-button")).toBeTruthy();
    });
    await fireEvent.press(idempView.getByTestId("create-payment-order-button"));
    await waitFor(() => {
      expect(idempView.getByText(/Transient order timeout/)).toBeTruthy();
    });
    await fireEvent.press(idempView.getByTestId("create-payment-order-button"));
    await waitFor(() => {
      expect(idempView.getByText("Retry Pay Now")).toBeTruthy();
    });
    await fireEvent.press(idempView.getByTestId("create-payment-order-button"));
    await waitFor(() => {
      expect(idempView.getByText(/Payment Status: PAID/)).toBeTruthy();
    });
    expect(retryKeys).toHaveLength(3);
    expect(retryKeys[0]).toBeTruthy();
    expect(retryKeys[1]).toBe(retryKeys[0]);
    expect(retryKeys[2]).not.toBe(retryKeys[0]);
  });
});
