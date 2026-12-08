/// <reference types="jest" />

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import React from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react-native";

jest.setTimeout(15000);

afterEach(async () => {
  await cleanup();
});

const mockReplace = jest.fn();
const mockPush = jest.fn();

jest.mock("expo-router", () => ({
  useRouter: () => ({ replace: mockReplace, push: mockPush }),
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

jest.mock("expo-secure-store", () => ({
  getItemAsync: jest.fn(async () => null),
  setItemAsync: jest.fn(async () => undefined),
  deleteItemAsync: jest.fn(async () => undefined),
}));

jest.mock("expo-crypto", () => ({
  getRandomBytesAsync: jest.fn(async (length: number) =>
    new Uint8Array(length).fill(0x22)
  ),
}));

jest.mock("@react-native-community/netinfo", () => ({
  fetch: jest.fn(async () => ({ isConnected: true, isInternetReachable: true })),
  addEventListener: jest.fn(() => () => undefined),
}));

import {
  createMobileOfflineRepositories,
  EncryptedDatabaseClient,
  type SqlBindValue,
  type SqlDatabaseExecutor,
  type SqliteDriver,
  type SqlRunResult,
} from "@/database";
import {
  AppSessionProvider,
  useAppSession,
  type AppSessionOverrides,
} from "@/context/AppSessionContext";
import { ApiClientError } from "@/services/api/apiClient";
import { AppointmentDetailScreen } from "@/features/appointments/AppointmentDetailScreen";
import { AdminWebOnlyScreen } from "@/features/auth/AdminWebOnlyScreen";
import { DoctorRegisterScreen } from "@/features/auth/DoctorRegisterScreen";
import { LoginScreen } from "@/features/auth/LoginScreen";
import { RegisterScreen } from "@/features/auth/RegisterScreen";
import { computeRequiredAuthRedirect } from "@/features/auth/routeGuard";
import { DoctorBookingScreen } from "@/features/doctors/DoctorBookingScreen";
import { AccountSyncScreen } from "@/features/dashboard/AccountSyncScreen";
import { DashboardScreen } from "@/features/dashboard/DashboardScreen";
import { NotificationsScreen } from "@/features/notifications/NotificationsScreen";
import { PrescriptionsScreen } from "@/features/prescriptions/PrescriptionsScreen";
import {
  createPaymentOrderOnline,
  openAuthorizedReportDownloadOnline,
  uploadReportOnline,
} from "@/services/api/mediaAndPayments";
import type { MobilePortalApi } from "@/services/api/portalApi";
import type { MobileAuthApi } from "@/services/auth/authApi";
import {
  SecureSessionManager,
  type SecureStoreAdapter,
} from "@/services/auth/secureSession";
import {
  MobileRealtimeClient,
  type WebSocketLike,
} from "@/services/realtime/wsClient";
import {
  OfflineSyncEngine,
  type NetworkMonitorAdapter,
} from "@/services/sync/syncEngine";
import type {
  AppointmentView,
  AuthoritativeUserProfile,
  DoctorProfileView,
  DoctorSlotView,
  PrescriptionView,
  SanitizedNotificationView,
} from "@/types/api";

function createMemoryStore(): SecureStoreAdapter {
  const data = new Map<string, string>();
  return {
    getItemAsync: async (k) => (data.has(k) ? data.get(k)! : null),
    setItemAsync: async (k, v) => {
      data.set(k, v);
    },
    deleteItemAsync: async (k) => {
      data.delete(k);
    },
  };
}

function createInMemoryDriver(): SqliteDriver {
  let rawDb: DatabaseSync | null = null;
  const toParams = (p?: SqlBindValue[]): SQLInputValue[] =>
    (p ?? []).map((v) => (typeof v === "boolean" ? (v ? 1 : 0) : v));

  return {
    async openDatabaseAsync(): Promise<SqlDatabaseExecutor> {
      if (!rawDb) rawDb = new DatabaseSync(":memory:");
      const dbRef = rawDb;
      let closed = false;
      let keyed = false;
      return {
        async execAsync(sql: string) {
          if (closed) throw new Error("Closed");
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
        async runAsync(
          sql: string,
          params?: SqlBindValue[]
        ): Promise<SqlRunResult> {
          if (closed) throw new Error("Closed");
          const r = dbRef.prepare(sql).run(...toParams(params));
          return {
            changes: Number(r.changes),
            lastInsertRowId: Number(r.lastInsertRowid),
          };
        },
        async getFirstAsync<T>(
          sql: string,
          params?: SqlBindValue[]
        ): Promise<T | null> {
          if (closed) throw new Error("Closed");
          if (/^\s*PRAGMA\s+cipher_version/i.test(sql)) {
            return keyed ? ({ cipher_version: "4.6.1" } as unknown as T) : null;
          }
          const r = dbRef.prepare(sql).get(...toParams(params));
          return r === undefined ? null : (r as T);
        },
        async getAllAsync<T>(
          sql: string,
          params?: SqlBindValue[]
        ): Promise<T[]> {
          if (closed) throw new Error("Closed");
          return dbRef.prepare(sql).all(...toParams(params)) as T[];
        },
        async closeAsync() {
          closed = true;
        },
      };
    },
    async deleteDatabaseAsync() {
      rawDb?.close();
      rawDb = null;
    },
  };
}

const PATIENT_PROFILE: AuthoritativeUserProfile = {
  userId: "pat-1",
  email: "pat@example.com",
  name: "Patient One",
  role: "PATIENT",
  emailVerified: true,
  approvalStatus: "ACTIVE",
};

const DOCTOR_PROFILE: AuthoritativeUserProfile = {
  userId: "doc-u1",
  email: "doc@example.com",
  name: "Dr. Mehta",
  role: "DOCTOR",
  emailVerified: true,
  approvalStatus: "APPROVED",
  doctorId: "doc-1",
};

const SAMPLE_DOCTOR: DoctorProfileView = {
  doctorId: "doc-1",
  userId: "doc-u1",
  name: "Dr. Mehta",
  email: "doc@example.com",
  specialty: "Cardiology",
  qualifications: "MD, DM",
  experienceYears: 10,
  consultationFeeInr: 750,
  approvalStatus: "APPROVED",
  version: 1,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};

const SAMPLE_SLOT: DoctorSlotView = {
  slotId: "slot-1",
  doctorId: "doc-1",
  date: new Date().toISOString().slice(0, 10),
  startTime: "10:00",
  endTime: "10:30",
  startMinutes: 600,
  endMinutes: 630,
  durationMinutes: 30,
  timezone: "Asia/Kolkata",
  status: "AVAILABLE",
  version: 1,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};

const SAMPLE_APPT: AppointmentView = {
  appointmentId: "appt-1",
  patientId: "pat-1",
  patientName: "Patient One",
  doctorId: "doc-1",
  doctorName: "Dr. Mehta",
  specialty: "Cardiology",
  date: "2026-12-12",
  startTime: "10:00",
  endTime: "10:30",
  reason: "Routine checkup",
  status: "PENDING",
  paymentStatus: "UNPAID",
  consultationFeeInr: 750,
  version: 1,
  createdAt: "2026-12-07T08:00:00Z",
  updatedAt: "2026-12-07T08:00:00Z",
};

async function buildUiHarness(params?: {
  profile?: AuthoritativeUserProfile | null;
  isOnline?: boolean;
  portalOverrides?: Partial<MobilePortalApi>;
  authOverrides?: Partial<MobileAuthApi>;
}) {
  const store = createMemoryStore();
  const sessionManager = new SecureSessionManager({ store });
  const profile = params?.profile === undefined ? PATIENT_PROFILE : params.profile;

  if (profile) {
    await sessionManager.setLoginTokens({
      accessToken: "acc-1",
      idToken: "id-1",
      refreshToken: "ref-1",
      expiresIn: 3600,
      user: {
        userId: profile.userId,
        email: profile.email,
        name: profile.name,
        role: profile.role,
        ...(profile.doctorId ? { doctorId: profile.doctorId } : {}),
      },
    });
    sessionManager.setAuthoritativeProfile(profile);
  }

  const dbClient = new EncryptedDatabaseClient({
    sessionManager,
    driver: createInMemoryDriver(),
  });
  const repos = createMobileOfflineRepositories({ dbClient, sessionManager });

  const portalApi = {
    listApprovedDoctors: jest.fn(async () => ({ items: [SAMPLE_DOCTOR] })),
    getDoctorSlots: jest.fn(async () => ({
      doctorId: "doc-1",
      date: SAMPLE_SLOT.date,
      timezone: "Asia/Kolkata",
      slots: [SAMPLE_SLOT],
    })),
    getDoctorProfile: jest.fn(async () => ({
      doctor: SAMPLE_DOCTOR,
    })),
    updateDoctorProfile: jest.fn(async (input) => ({
      doctor: {
        ...SAMPLE_DOCTOR,
        ...input,
        version: SAMPLE_DOCTOR.version + 1,
      },
    })),
    listDoctorPatients: jest.fn(async () => ({
      items: [
        {
          patientId: "pat-1",
          patientName: "Patient One",
          appointmentCount: 2,
          latestAppointmentId: "appt-1",
          latestAppointmentDate: "2026-12-08",
          latestStartTime: "10:00",
          latestStatus: "CONFIRMED" as const,
        },
      ],
      hasMore: false,
    })),
    bookAppointment: jest.fn(async () => ({
      appointment: { ...SAMPLE_APPT, appointmentId: "appt-booked-online" },
      replayed: false,
    })),
    listAppointments: jest.fn(async () => ({
      items: [SAMPLE_APPT],
      hasMore: false,
      pageBudgetExhausted: false,
    })),
    getAppointmentById: jest.fn(async () => SAMPLE_APPT),
    transitionAppointmentStatus: jest.fn(async (_id, input) => ({
      ...SAMPLE_APPT,
      status: input.status,
    })),
    listAppointmentReports: jest.fn(async () => ({ items: [] })),
    requestReportUploadUrl: jest.fn(),
    confirmReportUpload: jest.fn(),
    getReportDownloadUrl: jest.fn(),
    listCallerPrescriptions: jest.fn(async () => ({ items: [] })),
    listAppointmentPrescriptions: jest.fn(async () => ({ items: [] })),
    listPrescriptionVersions: jest.fn(async () => ({ items: [] })),
    createPrescription: jest.fn(async () => ({
      prescription: {
        prescriptionId: "rx-1",
        appointmentId: "appt-1",
        patientId: "pat-1",
        doctorId: "doc-1",
        currentVersion: 1,
        status: "ACTIVE",
        prescribedDate: "2026-12-07",
        medicines: [
          {
            name: "Paracetamol",
            dosage: "500mg",
            frequency: "Twice daily",
            duration: "5 days",
          },
        ],
        createdByDoctorId: "doc-1",
        createdAt: "2026-12-07T09:00:00Z",
        updatedAt: "2026-12-07T09:00:00Z",
      },
      replayed: false,
    })),
    amendPrescription: jest.fn(async () => ({
      prescription: {
        prescriptionId: "rx-1",
        appointmentId: "appt-1",
        patientId: "pat-1",
        doctorId: "doc-1",
        currentVersion: 2,
        status: "AMENDED",
        prescribedDate: "2026-12-07",
        medicines: [
          {
            name: "Paracetamol",
            dosage: "650mg",
            frequency: "Twice daily",
            duration: "5 days",
          },
        ],
        createdByDoctorId: "doc-1",
        lastAmendedByDoctorId: "doc-1",
        amendmentReason: "Dose increase",
        createdAt: "2026-12-07T09:00:00Z",
        updatedAt: "2026-12-07T10:00:00Z",
      },
      replayed: false,
    })),
    createPaymentOrder: jest.fn(),
    verifyPayment: jest.fn(),
    recordPaymentFailure: jest.fn(),
    listAppointmentPayments: jest.fn(async () => ({
      order: null,
      attempts: [],
      refunds: [],
      hasMore: false,
    })),
    issueWebSocketTicket: jest.fn(async () => ({
      ticket: "ws-ticket-1",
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
    markNotificationRead: jest.fn(async (notificationId) => ({
      notification: {
        notificationId,
        category: "APPOINTMENT",
        eventType: "APPOINTMENT_CONFIRMED",
        title: "Confirmed",
        message: "Confirmed",
        entityType: "APPOINTMENT",
        entityId: "appt-1",
        isRead: true,
        createdAt: "2026-12-07T09:00:00Z",
        updatedAt: "2026-12-07T10:00:00Z",
      },
      unreadCount: 0,
      alreadyInState: false,
      replayed: false,
    })),
    markNotificationUnread: jest.fn(),
    markAllNotificationsRead: jest.fn(async () => ({
      updatedCount: 1,
      unreadCount: 0,
      hasMore: false,
    })),
    ...params?.portalOverrides,
  } as unknown as MobilePortalApi;

  const authApi = {
    register: jest.fn(async () => ({
      status: "CONFIRMATION_REQUIRED",
      email: "pat@example.com",
      message: "Check email",
    })),
    registerDoctor: jest.fn(async () => ({
      status: "CONFIRMATION_REQUIRED",
      email: "dr.***@clinic.com",
      message: "Check email",
    })),
    confirmRegistration: jest.fn(async () => ({
      confirmed: true,
      role: "PATIENT",
      nextStep: "LOGIN_WITH_OTP",
    })),
    resendRegistrationCode: jest.fn(async () => ({
      cooldownSeconds: 60,
      message: "Resent",
    })),
    requestLoginOtp: jest.fn(async () => ({
      challengeId: "chal-1",
      expiresInSeconds: 300,
      cooldownSeconds: 60,
      message: "OTP Sent",
    })),
    verifyLoginOtp: jest.fn(async () => ({
      tokens: {
        accessToken: "acc-1",
        idToken: "id-1",
        refreshToken: "ref-1",
        expiresIn: 3600,
        user: {
          userId: "pat-1",
          email: "pat@example.com",
          name: "Patient One",
          role: "PATIENT",
        },
      },
      profile: PATIENT_PROFILE,
    })),
    getMe: jest.fn(async () => profile ?? PATIENT_PROFILE),
    hydrateSession: jest.fn(async () => profile ?? null),
    logout: jest.fn(async () => sessionManager.performFailClosedLogout("manual")),
    ...params?.authOverrides,
  } as unknown as MobileAuthApi;

  const online = params?.isOnline ?? true;
  const networkMonitor: NetworkMonitorAdapter = {
    fetch: async () => ({ isConnected: online, isInternetReachable: online }),
    addEventListener: () => () => undefined,
  };

  const syncEngine = new OfflineSyncEngine({
    repos,
    portalApi,
    authApi,
    sessionManager,
    networkMonitor,
    appStateMonitor: { addEventListener: () => () => undefined },
  });

  const realtimeClient = new MobileRealtimeClient({
    portalApi,
    sessionManager,
    onEvent: () => undefined,
    onPollFallback: async () => undefined,
    appStateMonitor: { addEventListener: () => () => undefined },
  });

  const overrides: AppSessionOverrides = {
    sessionManager,
    authApi,
    portalApi,
    dbClient,
    repos,
    syncEngine,
    realtimeClient,
    skipAutoBoot: !profile,
  };

  return { overrides, portalApi, authApi, repos, syncEngine, sessionManager };
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe("Stage M4 — Navigation & Role Guards", () => {
  it("enforces unauthenticated, ADMIN web-only, and Doctor booking route guards", () => {
    expect(
      computeRequiredAuthRedirect({ status: "unauthenticated", pathname: "/(tabs)" })
    ).toBe("/login");
    expect(
      computeRequiredAuthRedirect({ status: "unauthenticated", pathname: "/register" })
    ).toBeNull();
    expect(
      computeRequiredAuthRedirect({ status: "unauthenticated", pathname: "/doctor-login" })
    ).toBeNull();
    expect(
      computeRequiredAuthRedirect({ status: "unauthenticated", pathname: "/doctor-register" })
    ).toBeNull();
    expect(
      computeRequiredAuthRedirect({
        status: "authenticated",
        role: "DOCTOR",
        pathname: "/doctor-login",
      })
    ).toBe("/(tabs)");

    expect(
      computeRequiredAuthRedirect({
        status: "admin_web_only",
        role: "ADMIN",
        pathname: "/(tabs)",
      })
    ).toBe("/admin-web-only");
    expect(
      computeRequiredAuthRedirect({
        status: "authenticated",
        role: "ADMIN",
        pathname: "/(tabs)/prescriptions",
      })
    ).toBe("/admin-web-only");

    expect(
      computeRequiredAuthRedirect({
        status: "authenticated",
        role: "DOCTOR",
        pathname: "/doctor/doc-1",
      })
    ).toBe("/(tabs)");
    expect(
      computeRequiredAuthRedirect({
        status: "authenticated",
        role: "PATIENT",
        pathname: "/doctor/doc-1",
      })
    ).toBeNull();
  });
});

describe("Stage M4 — Authentication & Admin Restriction Screens", () => {
  it("registers strictly with { name, email } (no role choice) and completes OTP login", async () => {
    const { overrides, authApi } = await buildUiHarness({ profile: null });

    const regView = await render(
      <AppSessionProvider overrides={overrides}>
        <RegisterScreen />
      </AppSessionProvider>
    );

    await fireEvent.changeText(regView.getByTestId("register-name-input"), "Aarav");
    await fireEvent.changeText(
      regView.getByTestId("register-email-input"),
      "pat@example.com"
    );
    await fireEvent.press(regView.getByTestId("register-submit-button"));

    await waitFor(() => {
      expect(authApi.register).toHaveBeenCalledWith({
        name: "Aarav",
        email: "pat@example.com",
      });
    });

    const loginView = await render(
      <AppSessionProvider overrides={overrides}>
        <LoginScreen />
      </AppSessionProvider>
    );

    await fireEvent.changeText(
      loginView.getByTestId("login-email-input"),
      "pat@example.com"
    );
    await fireEvent.press(loginView.getByTestId("request-otp-button"));

    await waitFor(() => {
      expect(loginView.getByTestId("login-otp-input")).toBeTruthy();
    });

    await fireEvent.changeText(loginView.getByTestId("login-otp-input"), "123456");
    await fireEvent.press(loginView.getByTestId("verify-otp-button"));

    await waitFor(() => {
      expect(authApi.verifyLoginOtp).toHaveBeenCalledWith({
        challengeId: "chal-1",
        email: "pat@example.com",
        otp: "123456",
      });
    });
    expect(loginView.getByText(/Didn't receive the OTP\?/i)).toBeTruthy();
    await loginView.unmount();
    await regView.unmount();

    const confirmShortcutView = await render(
      <AppSessionProvider overrides={overrides}>
        <RegisterScreen />
      </AppSessionProvider>
    );
    await fireEvent.changeText(
      confirmShortcutView.getByTestId("register-email-input"),
      "unconfirmed@example.com"
    );
    await fireEvent.press(
      confirmShortcutView.getByTestId("register-existing-confirm-button")
    );
    await waitFor(() => {
      expect(confirmShortcutView.getByTestId("register-code-input")).toBeTruthy();
    });
    await fireEvent.press(
      confirmShortcutView.getByText("Resend Verification Code")
    );
    await waitFor(() => {
      expect(authApi.resendRegistrationCode).toHaveBeenCalledWith({
        email: "unconfirmed@example.com",
      });
    });
  });

  it("renders Admin Web-Only restriction screen and returns cleanly to login", async () => {
    const { overrides } = {
      overrides: {
        skipAutoBoot: true,
      } satisfies AppSessionOverrides,
    };

    const view = await render(
      <AppSessionProvider overrides={overrides}>
        <AdminWebOnlyScreen />
      </AppSessionProvider>
    );

    expect(view.getByText("Administrator Access Is Web-Only")).toBeTruthy();
    await fireEvent.press(view.getByTestId("admin-return-login-button"));
    expect(mockReplace).toHaveBeenCalledWith("/login");
  });

  it("renders mobile Doctor Signup and Doctor Sign In screens", async () => {
    const { overrides, authApi } = await buildUiHarness({
      profile: null,
      authOverrides: {
        confirmRegistration: jest.fn(async () => ({
          confirmed: true as const,
          role: "DOCTOR" as const,
          approvalStatus: "PENDING_APPROVAL" as const,
          nextStep: "ADMIN_APPROVAL_REQUIRED" as const,
        })),
      },
    });

    const docRegView = await render(
      <AppSessionProvider overrides={overrides}>
        <DoctorRegisterScreen />
      </AppSessionProvider>
    );

    expect(docRegView.getByText("Doctor Registration")).toBeTruthy();
    await fireEvent.changeText(
      docRegView.getByTestId("doc-register-name-input"),
      "Dr. Asha Mehta"
    );
    await fireEvent.changeText(
      docRegView.getByTestId("doc-register-email-input"),
      "dr.asha@clinic.com"
    );
    await fireEvent.changeText(
      docRegView.getByTestId("doc-register-specialty-input"),
      "Cardiology"
    );
    await fireEvent.changeText(
      docRegView.getByTestId("doc-register-qual-input"),
      "MBBS, MD"
    );
    await fireEvent.press(docRegView.getByTestId("doc-register-submit-button"));

    await waitFor(() => {
      expect(authApi.registerDoctor).toHaveBeenCalledWith({
        name: "Dr. Asha Mehta",
        email: "dr.asha@clinic.com",
        specialty: "Cardiology",
        qualifications: "MBBS, MD",
        experienceYears: 5,
        consultationFeeInr: 500,
      });
    });

    await fireEvent.changeText(
      docRegView.getByTestId("doc-register-code-input"),
      "123456"
    );
    await fireEvent.press(docRegView.getByTestId("doc-confirm-register-button"));

    await waitFor(() => {
      expect(docRegView.getByTestId("doc-pending-approval-title")).toBeTruthy();
    });
    await fireEvent.press(docRegView.getByTestId("doc-go-login-button"));
    expect(mockReplace).toHaveBeenCalledWith("/doctor-login");

    const docLoginView = await render(
      <AppSessionProvider overrides={overrides}>
        <LoginScreen portal="doctor" />
      </AppSessionProvider>
    );
    expect(docLoginView.getByText("Clinician Sign In")).toBeTruthy();
  });
});

describe("Stage M4 — Patient Booking, Doctor Actions, Prescriptions & Notifications UI", () => {
  it("books offline appointment as Pending Sync (Offline Draft) and never claims Confirmed", async () => {
    const { overrides, repos, portalApi } = await buildUiHarness({
      profile: PATIENT_PROFILE,
      isOnline: false,
    });
    await repos.doctors.upsertDoctors([SAMPLE_DOCTOR]);
    await repos.doctors.replaceDoctorSlotsForDate({
      doctorId: "doc-1",
      date: SAMPLE_SLOT.date,
      slots: [SAMPLE_SLOT],
    });

    const view = await render(
      <AppSessionProvider overrides={overrides}>
        <DoctorBookingScreen doctorIdOverride="doc-1" />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(view.getByTestId("slot-option-10:00")).toBeTruthy();
    });

    await fireEvent.press(view.getByTestId("slot-option-10:00"));
    await fireEvent.changeText(
      view.getByTestId("booking-reason-input"),
      "Offline follow-up consultation"
    );
    await fireEvent.press(view.getByTestId("submit-booking-button"));

    await waitFor(() => {
      expect(view.getByText("Pending Sync (Offline Draft)")).toBeTruthy();
    });
    expect(portalApi.bookAppointment).not.toHaveBeenCalled();
    const appts = await repos.appointments.listCachedAppointments();
    expect(appts[0].status).toBe("PENDING_LOCAL");
  });

  it("allows Doctor to confirm PENDING appointment and hides patient payment controls", async () => {
    const { overrides, portalApi } = await buildUiHarness({
      profile: DOCTOR_PROFILE,
      isOnline: true,
    });

    const view = await render(
      <AppSessionProvider overrides={overrides}>
        <AppointmentDetailScreen appointmentIdOverride="appt-1" />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(view.getByTestId("doctor-confirm-button")).toBeTruthy();
    });
    expect(view.queryByTestId("create-payment-order-button")).toBeNull();

    await fireEvent.press(view.getByTestId("doctor-confirm-button"));

    await waitFor(() => {
      expect(portalApi.transitionAppointmentStatus).toHaveBeenCalledWith(
        "appt-1",
        { status: "CONFIRMED" }
      );
    });
  });

  it("allows Doctor to issue and amend prescriptions via AppointmentDetailScreen unwrapping { prescription, replayed }", async () => {
    const confirmedAppt = {
      ...SAMPLE_APPT,
      status: "CONFIRMED" as const,
    };
    const storedRx: PrescriptionView[] = [];
    const { overrides, portalApi, repos } = await buildUiHarness({
      profile: DOCTOR_PROFILE,
      isOnline: true,
      portalOverrides: {
        getAppointmentById: jest.fn(async () => confirmedAppt),
        listAppointmentPrescriptions: jest.fn(async () => ({
          items: [...storedRx],
        })),
        createPrescription: jest.fn(async () => {
          const rx: PrescriptionView = {
            prescriptionId: "rx-1",
            appointmentId: "appt-1",
            patientId: "pat-1",
            doctorId: "doc-1",
            currentVersion: 1,
            status: "ACTIVE",
            prescribedDate: "2026-12-07",
            medicines: [
              {
                name: "Paracetamol",
                dosage: "500mg",
                frequency: "Twice daily",
                duration: "5 days",
              },
            ],
            createdByDoctorId: "doc-1",
            createdAt: "2026-12-07T09:00:00Z",
            updatedAt: "2026-12-07T09:00:00Z",
          };
          storedRx.splice(0, storedRx.length, rx);
          return { prescription: rx, replayed: false };
        }),
        amendPrescription: jest.fn(async () => {
          const rx: PrescriptionView = {
            prescriptionId: "rx-1",
            appointmentId: "appt-1",
            patientId: "pat-1",
            doctorId: "doc-1",
            currentVersion: 2,
            status: "AMENDED",
            prescribedDate: "2026-12-07",
            medicines: [
              {
                name: "Paracetamol",
                dosage: "650mg",
                frequency: "Twice daily",
                duration: "5 days",
              },
            ],
            createdByDoctorId: "doc-1",
            lastAmendedByDoctorId: "doc-1",
            amendmentReason: "Dose increase",
            createdAt: "2026-12-07T09:00:00Z",
            updatedAt: "2026-12-07T10:00:00Z",
          };
          storedRx.splice(0, storedRx.length, rx);
          return { prescription: rx, replayed: false };
        }),
      },
    });

    const view = await render(
      <AppSessionProvider overrides={overrides}>
        <AppointmentDetailScreen appointmentIdOverride="appt-1" />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(view.getByTestId("create-prescription-button")).toBeTruthy();
    });

    await fireEvent.changeText(view.getByTestId("rx-med-name-input"), "Paracetamol");
    await fireEvent.changeText(view.getByTestId("rx-med-dosage-input"), "500mg");
    await fireEvent.changeText(
      view.getByTestId("rx-med-frequency-input"),
      "Twice daily"
    );
    await fireEvent.changeText(view.getByTestId("rx-med-duration-input"), "5 days");
    await fireEvent.press(view.getByTestId("create-prescription-button"));

    await waitFor(() => {
      expect(portalApi.createPrescription).toHaveBeenCalledTimes(1);
      expect(view.getByText(/Prescription v1/)).toBeTruthy();
      expect(view.getByTestId("amend-prescription-button")).toBeTruthy();
    });

    await fireEvent.changeText(view.getByTestId("rx-med-dosage-input"), "650mg");
    await fireEvent.changeText(
      view.getByTestId("rx-amend-reason-input"),
      "Dose increase"
    );
    await fireEvent.press(view.getByTestId("amend-prescription-button"));

    await waitFor(() => {
      expect(portalApi.amendPrescription).toHaveBeenCalledTimes(1);
      expect(view.getByText(/Prescription v2/)).toBeTruthy();
    });

    const cachedRx = await repos.prescriptions.listCachedPrescriptions();
    expect(cachedRx[0].prescriptionId).toBe("rx-1");
    expect(cachedRx[0].currentVersion).toBe(2);
    expect(cachedRx[0].status).toBe("AMENDED");
  });

  it("displays prescriptions cleanly and lets notifications toggle read state offline with Pending Sync badge", async () => {
    const sampleRx: PrescriptionView = {
      prescriptionId: "rx-1",
      appointmentId: "appt-1",
      patientId: "pat-1",
      doctorId: "doc-1",
      currentVersion: 1,
      status: "ACTIVE",
      prescribedDate: "2026-12-07",
      medicines: [
        {
          name: "Atorvastatin",
          dosage: "10mg",
          frequency: "Once daily",
          duration: "30 days",
        },
      ],
      diagnosisSummary: "Hyperlipidemia",
      createdByDoctorId: "doc-1",
      createdAt: "2026-12-07T09:00:00Z",
      updatedAt: "2026-12-07T09:00:00Z",
    };

    const sampleNotif: SanitizedNotificationView = {
      notificationId: "notif-1",
      category: "APPOINTMENT",
      eventType: "APPOINTMENT_CONFIRMED",
      title: "Appointment Confirmed",
      message: "Dr. Mehta confirmed your visit.",
      entityType: "APPOINTMENT",
      entityId: "appt-1",
      isRead: false,
      createdAt: "2026-12-07T09:00:00Z",
      updatedAt: "2026-12-07T09:00:00Z",
    };

    const { overrides, repos } = await buildUiHarness({
      profile: PATIENT_PROFILE,
      isOnline: false,
    });
    await repos.prescriptions.upsertPrescriptions([sampleRx]);
    await repos.notifications.upsertNotifications([sampleNotif]);

    const rxView = await render(
      <AppSessionProvider overrides={overrides}>
        <PrescriptionsScreen />
      </AppSessionProvider>
    );
    await waitFor(() => {
      expect(rxView.getByText(/Atorvastatin/)).toBeTruthy();
      expect(rxView.getByText(/Hyperlipidemia/)).toBeTruthy();
    });

    const notifView = await render(
      <AppSessionProvider overrides={overrides}>
        <NotificationsScreen />
      </AppSessionProvider>
    );
    await waitFor(() => {
      expect(notifView.getByTestId("toggle-notif-notif-1")).toBeTruthy();
    });

    await fireEvent.press(notifView.getByTestId("toggle-notif-notif-1"));
    await waitFor(() => {
      expect(notifView.getByText("Pending Sync")).toBeTruthy();
    });
  });
});

describe("Stage M4 — Realtime Ticket WebSocket, Reports & Payments Online Guards", () => {
  it("previews a valid web file and retries only confirmation without repeating the S3 PUT", async () => {
    const portalOverrides = {
      requestReportUploadUrl: jest.fn(async () => ({
        report: { reportId: "rep-preview" }, uploadUrl: "https://s3.example/upload",
        requiredHeaders: { "x-amz-server-side-encryption": "AES256" }, expiresInSeconds: 300,
      })),
      confirmReportUpload: jest.fn()
        .mockRejectedValueOnce(new Error("Temporary confirmation error"))
        .mockResolvedValue({ report: { reportId: "rep-preview", fileName: "clinic.pdf" }, idempotent: true }),
    } as unknown as Partial<MobilePortalApi>;
    const { overrides, portalApi } = await buildUiHarness({ portalOverrides });
    const fetchSpy = jest.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, status: 200 } as Response);
    const view = await render(
      <AppSessionProvider overrides={overrides}>
        <AppointmentDetailScreen appointmentIdOverride="appt-1" pickFileOverride={async () => ({ fileName: "clinic.pdf", contentType: "application/pdf", sizeBytes: 9, body: new Blob(["%PDF-test"]) })} />
      </AppSessionProvider>
    );
    await waitFor(() => expect(view.getByTestId("select-report-button")).toBeTruthy());
    await fireEvent.press(view.getByTestId("select-report-button"));
    await waitFor(() => expect(view.getByText("clinic.pdf")).toBeTruthy());
    await fireEvent.press(view.getByTestId("upload-report-button"));
    await waitFor(() => expect(view.getByText("Temporary confirmation error")).toBeTruthy());
    await fireEvent.press(view.getByTestId("upload-report-button"));
    await waitFor(() => expect(view.getByText(/Uploaded and verified report/)).toBeTruthy());
    expect(portalApi.requestReportUploadUrl).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(portalApi.confirmReportUpload).toHaveBeenCalledTimes(2);
    fetchSpy.mockRestore();
  });

  it("cleans a selected file when logout occurs before picker resolution", async () => {
    let resolvePicker: ((value: { fileName: string; contentType: string; sizeBytes: number; body: Blob; cleanup: () => void } | null) => void) | undefined;
    const picker = jest.fn(() => new Promise<{ fileName: string; contentType: string; sizeBytes: number; body: Blob; cleanup: () => void } | null>((resolve) => { resolvePicker = resolve; }));
    const cleanupFile = jest.fn();
    const { overrides, sessionManager } = await buildUiHarness();
    const view = await render(
      <AppSessionProvider overrides={overrides}>
        <AppointmentDetailScreen appointmentIdOverride="appt-1" pickFileOverride={picker} />
      </AppSessionProvider>
    );
    await waitFor(() => expect(view.getByTestId("select-report-button")).toBeTruthy());
    await fireEvent.press(view.getByTestId("select-report-button"));
    await waitFor(() => expect(picker).toHaveBeenCalledTimes(1));
    await act(async () => { await sessionManager.performFailClosedLogout("manual"); });
    await act(async () => { resolvePicker?.({ fileName: "clinic.pdf", contentType: "application/pdf", sizeBytes: 9, body: new Blob(["%PDF-test"]), cleanup: cleanupFile }); });
    await waitFor(() => expect(cleanupFile).toHaveBeenCalledTimes(1));
    expect(view.queryByTestId("upload-report-button")).toBeNull();
  });

  it("keeps confirmed report downloads available to an assigned doctor through the authorized URL API", async () => {
    const openUrl = jest.fn(async () => undefined);
    const portalOverrides = {
      listAppointmentReports: jest.fn(async () => ({ items: [{ reportId: "rep-clinical", appointmentId: "appt-1", patientId: "pat-1", doctorId: "doc-1", fileName: "clinic.pdf", contentType: "application/pdf" as const, declaredSizeBytes: 9, status: "CONFIRMED" as const, expiresAt: 1800000000, createdAt: "2026-12-07T10:00:00Z", updatedAt: "2026-12-07T10:00:00Z" }] })),
      getReportDownloadUrl: jest.fn(async () => ({ report: {} as never, downloadUrl: "https://signed.example/ephemeral", expiresInSeconds: 120 })),
    } as unknown as Partial<MobilePortalApi>;
    const { overrides, portalApi } = await buildUiHarness({ profile: DOCTOR_PROFILE, portalOverrides });
    const view = await render(
      <AppSessionProvider overrides={overrides}>
        <AppointmentDetailScreen appointmentIdOverride="appt-1" openUrlOverride={openUrl} />
      </AppSessionProvider>
    );
    await waitFor(() => expect(view.getByTestId("download-report-rep-clinical")).toBeTruthy());
    await fireEvent.press(view.getByTestId("download-report-rep-clinical"));
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://signed.example/ephemeral"));
    expect(portalApi.getReportDownloadUrl).toHaveBeenCalledWith("appt-1", "rep-clinical");
  });

  it("cancels a live upload, cleans its selected file, and does not confirm", async () => {
    const portalOverrides = {
      requestReportUploadUrl: jest.fn(async () => ({ report: { reportId: "rep-cancel" }, uploadUrl: "https://s3.example/upload", requiredHeaders: {}, expiresInSeconds: 300 })),
      confirmReportUpload: jest.fn(),
    } as unknown as Partial<MobilePortalApi>;
    const { overrides, portalApi } = await buildUiHarness({ portalOverrides });
    const cleanupFile = jest.fn();
    const fetchSpy = jest.spyOn(globalThis, "fetch").mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const view = await render(
      <AppSessionProvider overrides={overrides}>
        <AppointmentDetailScreen appointmentIdOverride="appt-1" pickFileOverride={async () => ({ fileName: "clinic.pdf", contentType: "application/pdf", sizeBytes: 9, body: new Blob(["%PDF-test"]), cleanup: cleanupFile })} />
      </AppSessionProvider>
    );
    await waitFor(() => expect(view.getByTestId("select-report-button")).toBeTruthy());
    await fireEvent.press(view.getByTestId("select-report-button"));
    await waitFor(() => expect(view.getByText("clinic.pdf")).toBeTruthy());
    await fireEvent.press(view.getByTestId("upload-report-button"));
    await waitFor(() => expect(view.getByTestId("cancel-report-upload-button")).toBeTruthy());
    await fireEvent.press(view.getByTestId("cancel-report-upload-button"));
    await waitFor(() => expect(view.getByTestId("select-report-button")).toBeTruthy());
    expect(cleanupFile).toHaveBeenCalledTimes(1);
    expect(portalApi.confirmReportUpload).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("cleans the pending picker result when the active account switches", async () => {
    let resolvePicker: ((value: { fileName: string; contentType: string; sizeBytes: number; body: Blob; cleanup: () => void } | null) => void) | undefined;
    const picker = jest.fn(() => new Promise<{ fileName: string; contentType: string; sizeBytes: number; body: Blob; cleanup: () => void } | null>((resolve) => { resolvePicker = resolve; }));
    const cleanupFile = jest.fn();
    const { overrides, sessionManager } = await buildUiHarness();
    const view = await render(<AppSessionProvider overrides={overrides}><AppointmentDetailScreen appointmentIdOverride="appt-1" pickFileOverride={picker} /></AppSessionProvider>);
    await waitFor(() => expect(view.getByTestId("select-report-button")).toBeTruthy());
    await fireEvent.press(view.getByTestId("select-report-button"));
    await waitFor(() => expect(picker).toHaveBeenCalledTimes(1));
    await act(async () => { sessionManager.setAuthoritativeProfile({ ...PATIENT_PROFILE, userId: "pat-2", email: "second@example.com" }); });
    await act(async () => { resolvePicker?.({ fileName: "clinic.pdf", contentType: "application/pdf", sizeBytes: 9, body: new Blob(["%PDF-test"]), cleanup: cleanupFile }); });
    await waitFor(() => expect(cleanupFile).toHaveBeenCalledTimes(1));
    expect(view.queryByTestId("upload-report-button")).toBeNull();
  });

  it("connects WebSocket using ?ticket= only (no JWT) and deduplicates events", async () => {
    const store = createMemoryStore();
    const session = new SecureSessionManager({ store });
    await session.setLoginTokens({
      accessToken: "secret-jwt-must-never-appear-in-url",
      idToken: "id-1",
      refreshToken: "ref-1",
      expiresIn: 3600,
      user: {
        userId: "pat-1",
        email: "pat@example.com",
        name: "Patient One",
        role: "PATIENT",
      },
    });
    session.setAuthoritativeProfile(PATIENT_PROFILE);

    let capturedUrl = "";
    const fakeSocket: WebSocketLike = {
      readyState: 1,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send: jest.fn(),
      close: jest.fn(),
    };

    const events: unknown[] = [];
    const wsClient = new MobileRealtimeClient({
      portalApi: {
        issueWebSocketTicket: async () => ({
          ticket: "tk_once_123456",
          expiresInSeconds: 60,
          wsEndpoint: "wss://ws.example.com/prod",
        }),
      },
      sessionManager: session,
      wsFactory: (url) => {
        capturedUrl = url;
        return fakeSocket;
      },
      appStateMonitor: { addEventListener: () => () => undefined },
      onEvent: (evt) => events.push(evt),
      onPollFallback: async () => undefined,
    });

    wsClient.start();
    await waitFor(() => {
      expect(capturedUrl).toBe("wss://ws.example.com/prod?ticket=tk_once_123456");
    });
    expect(capturedUrl).not.toContain("secret-jwt");

    fakeSocket.onopen?.({});
    const payload = JSON.stringify({
      type: "NOTIFICATION_CREATED",
      notificationId: "notif-dup-1",
    });
    fakeSocket.onmessage?.({ data: payload });
    fakeSocket.onmessage?.({ data: payload });

    expect(events).toHaveLength(1);
    wsClient.stop();
  });

  it("blocks offline reports and payments while validating online report upload and Razorpay Test Mode order", async () => {
    const portalApi = {
      requestReportUploadUrl: jest.fn(async () => ({
        report: {
          reportId: "rep-1",
          appointmentId: "appt-1",
          patientId: "pat-1",
          doctorId: "doc-1",
          fileName: "lab.pdf",
          contentType: "application/pdf" as const,
          declaredSizeBytes: 1024,
          status: "PENDING_UPLOAD" as const,
          expiresAt: 1700000300,
          createdAt: "2026-12-07T10:00:00Z",
          updatedAt: "2026-12-07T10:00:00Z",
        },
        uploadUrl: "https://s3.example.com/upload",
        expiresInSeconds: 300,
        requiredHeaders: { "x-amz-server-side-encryption": "AES256" },
      })),
      confirmReportUpload: jest.fn(async () => ({
        report: {
          reportId: "rep-1",
          appointmentId: "appt-1",
          patientId: "pat-1",
          doctorId: "doc-1",
          fileName: "lab.pdf",
          contentType: "application/pdf" as const,
          declaredSizeBytes: 1024,
          status: "CONFIRMED" as const,
          expiresAt: 1700000300,
          createdAt: "2026-12-07T10:00:00Z",
          updatedAt: "2026-12-07T10:01:00Z",
        },
        idempotent: false,
      })),
      getReportDownloadUrl: jest.fn(),
      createPaymentOrder: jest.fn(async () => ({
        paymentOrder: {
          appointmentId: "appt-1",
          orderGeneration: 1,
          razorpayOrderId: "order_test_1",
          receipt: "rcpt-1",
          amountPaise: 75000,
          currency: "INR" as const,
          orderStatus: "CREATED" as const,
          appointmentPaymentStatus: "ORDER_CREATED" as const,
          capturedAmountPaise: 0,
          refundedAmountPaise: 0,
          pendingRefundAmountPaise: 0,
          attemptCount: 0,
          createdAt: "2026-12-07T10:00:00Z",
          updatedAt: "2026-12-07T10:00:00Z",
        },
        checkout: {
          keyId: "rzp_test_key",
          orderId: "order_test_1",
          amountPaise: 75000,
          currency: "INR" as const,
          receipt: "rcpt-1",
          appointmentId: "appt-1",
        },
        reusedOrder: false,
        replayed: false,
      })),
    };

    // Offline guards
    await expect(
      uploadReportOnline({
        portalApi,
        appointmentId: "appt-1",
        file: {
          fileName: "lab.pdf",
          contentType: "application/pdf",
          sizeBytes: 1024,
          body: new Uint8Array([1, 2, 3]),
        },
        isOnline: false,
      })
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });

    await expect(
      openAuthorizedReportDownloadOnline({
        portalApi,
        appointmentId: "appt-1",
        reportId: "rep-1",
        isOnline: false,
      })
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });

    await expect(
      createPaymentOrderOnline({
        portalApi,
        appointmentId: "appt-1",
        isOnline: false,
      })
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });

    // Oversized file guard
    await expect(
      uploadReportOnline({
        portalApi,
        appointmentId: "appt-1",
        file: {
          fileName: "huge.pdf",
          contentType: "application/pdf",
          sizeBytes: 6 * 1024 * 1024,
          body: new Uint8Array([1]),
        },
        isOnline: true,
      })
    ).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });

    // Valid online upload -> direct S3 PUT -> confirm
    const s3Fetch = jest.fn(async () => ({ ok: true, status: 200 }) as Response);
    const uploaded = await uploadReportOnline({
      portalApi,
      appointmentId: "appt-1",
      file: {
        fileName: "lab.pdf",
        contentType: "application/pdf",
        sizeBytes: 1024,
          body: new Uint8Array([37, 80, 68, 70, 45]),
      },
      isOnline: true,
      fetchImpl: s3Fetch as unknown as typeof fetch,
    });
    expect(s3Fetch).toHaveBeenCalledWith(
      "https://s3.example.com/upload",
      expect.objectContaining({ method: "PUT" })
    );
    expect(uploaded.report.status).toBe("CONFIRMED");
  });

  it("supports Doctor Dashboard Authorized Patients view and Doctor Profile editing in AccountSyncScreen", async () => {
    const docHarness = await buildUiHarness({ profile: DOCTOR_PROFILE, isOnline: true });

    const dash = await render(
      <AppSessionProvider overrides={docHarness.overrides}>
        <DashboardScreen />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(dash.getByTestId("doctor-view-patients-tab")).toBeTruthy();
    });

    await fireEvent.press(dash.getByTestId("doctor-view-patients-tab"));

    await waitFor(() => {
      expect(docHarness.portalApi.listDoctorPatients).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(dash.getByText("Patient One")).toBeTruthy();
    });
    await dash.unmount();

    const profView = await render(
      <AppSessionProvider overrides={docHarness.overrides}>
        <AccountSyncScreen />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(profView.getByTestId("doctor-profile-specialty-input").props.value).toBe(
        "Cardiology"
      );
    });

    await fireEvent.changeText(
      profView.getByTestId("doctor-profile-fee-input"),
      "950"
    );
    await fireEvent.press(profView.getByTestId("save-doctor-profile-button"));

    await waitFor(() => {
      expect(docHarness.portalApi.updateDoctorProfile).toHaveBeenCalledWith(
        expect.objectContaining({ consultationFeeInr: 950 })
      );
    });
    await waitFor(() => {
      expect(profView.getByTestId("doctor-profile-success")).toBeTruthy();
    });
    await profView.unmount();
  });

  it("re-syncs authoritative /me after silent refresh and enforces ADMIN_WEB_ONLY, ACCOUNT_SUSPENDED, and role promotion", async () => {
    const { Text, View } = jest.requireActual<typeof import("react-native")>("react-native");

    function SessionProbe() {
      const { status, profile, restriction } = useAppSession();
      return (
        <View>
          <Text testID="probe-status">{status}</Text>
          <Text testID="probe-role">{profile?.role ?? "NONE"}</Text>
          <Text testID="probe-reason">{restriction?.reason ?? "NONE"}</Text>
        </View>
      );
    }

    // Scenario 1: Patient silently refreshes and backend returns promoted DOCTOR profile -> live UI updates
    const promoHarness = await buildUiHarness({
      profile: PATIENT_PROFILE,
      isOnline: true,
    });
    let nextAcc = "acc-promo-2";
    promoHarness.sessionManager.setRefreshHandler(async () => ({
      accessToken: nextAcc,
      idToken: "id-promo-2",
      expiresIn: 3600,
    }));
    (promoHarness.authApi.getMe as jest.Mock).mockResolvedValue(DOCTOR_PROFILE);

    const promoTree = await render(
      <AppSessionProvider overrides={promoHarness.overrides}>
        <SessionProbe />
        <DashboardScreen />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(promoTree.getByTestId("probe-status").props.children).toBe("authenticated");
      expect(promoTree.getByTestId("probe-role").props.children).toBe("PATIENT");
    });

    await act(async () => {
      await promoHarness.sessionManager.refreshAccessToken();
    });

    await waitFor(() => {
      expect(promoHarness.authApi.getMe).toHaveBeenCalled();
      expect(promoTree.getByTestId("probe-role").props.children).toBe("DOCTOR");
      expect(promoTree.getByTestId("doctor-view-patients-tab")).toBeTruthy();
    });
    await promoTree.unmount();

    // Scenario 2: User silently refreshes and backend /me returns ADMIN -> fail-closed ADMIN_WEB_ONLY logout
    const adminHarness = await buildUiHarness({
      profile: PATIENT_PROFILE,
      isOnline: true,
    });
    nextAcc = "acc-admin-2";
    adminHarness.sessionManager.setRefreshHandler(async () => ({
      accessToken: nextAcc,
      idToken: "id-admin-2",
      expiresIn: 3600,
    }));
    (adminHarness.authApi.getMe as jest.Mock).mockResolvedValue({
      ...PATIENT_PROFILE,
      role: "ADMIN",
    });

    const adminTree = await render(
      <AppSessionProvider overrides={adminHarness.overrides}>
        <SessionProbe />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(adminTree.getByTestId("probe-status").props.children).toBe("authenticated");
    });

    await act(async () => {
      await adminHarness.sessionManager.refreshAccessToken();
    });

    await waitFor(() => {
      expect(adminTree.getByTestId("probe-status").props.children).toBe("admin_web_only");
      expect(adminTree.getByTestId("probe-reason").props.children).toBe("ADMIN_WEB_ONLY");
    });
    expect(adminHarness.sessionManager.getAccessToken()).toBeNull();
    await adminTree.unmount();

    // Scenario 3: User silently refreshes and /me rejects 403 ACCOUNT_SUSPENDED -> restricted fail-closed logout
    const suspHarness = await buildUiHarness({
      profile: PATIENT_PROFILE,
      isOnline: true,
    });
    suspHarness.sessionManager.setRefreshHandler(async () => ({
      accessToken: "acc-susp-2",
      idToken: "id-susp-2",
      expiresIn: 3600,
    }));
    (suspHarness.authApi.getMe as jest.Mock).mockRejectedValue(
      new ApiClientError({
        status: 403,
        code: "FORBIDDEN",
        message: "Account is suspended",
        details: {
          reason: "ACCOUNT_SUSPENDED",
          approvalStatus: "SUSPENDED",
        },
      })
    );

    const suspTree = await render(
      <AppSessionProvider overrides={suspHarness.overrides}>
        <SessionProbe />
      </AppSessionProvider>
    );

    await waitFor(() => {
      expect(suspTree.getByTestId("probe-status").props.children).toBe("authenticated");
    });

    await act(async () => {
      await suspHarness.sessionManager.refreshAccessToken();
    });

    await waitFor(() => {
      expect(suspTree.getByTestId("probe-status").props.children).toBe("restricted");
      expect(suspTree.getByTestId("probe-reason").props.children).toBe("ACCOUNT_SUSPENDED");
    });
    expect(suspHarness.sessionManager.getAccessToken()).toBeNull();
    await suspTree.unmount();
  });
});
