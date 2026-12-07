/// <reference types="jest" />

/**
 * UI, Lifecycle, Role Isolation & Web Regression Tests for Native Document Picker Report Flow
 *
 * IMPORTANT BOUNDARY:
 * Uses mocked `expo-document-picker`, `expo-file-system`, and `expo-web-browser`.
 * Real Android/iOS OS document picker intents and hardware filesystem behavior require
 * a built native APK / dev build on a physical device or emulator.
 */

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import React from "react";
import { Platform } from "react-native";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react-native";

jest.setTimeout(15000);

const mockGetDocumentAsync = jest.fn(
  async (_options?: unknown): Promise<unknown> => ({
    canceled: true,
    assets: null,
  })
);
jest.mock("expo-document-picker", () => ({
  getDocumentAsync: (options?: unknown) => mockGetDocumentAsync(options),
}));

const mockFileDelete = jest.fn();
const mockUploadCancel = jest.fn();
let mockFileBytesHeader = new Uint8Array([37, 80, 68, 70, 45, 49]);
let mockFileSize = 2048;
let mockFileExists = true;
let mockUploadBehavior: (
  url: string,
  options: {
    httpMethod?: string;
    uploadType?: number;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    onProgress?: (p: { bytesSent: number; totalBytes: number }) => void;
  }
) => Promise<{ status: number; body: string; headers: Record<string, string> }> =
  async (_url, options) => {
    options.onProgress?.({ bytesSent: 1024, totalBytes: 2048 });
    return { status: 200, body: "", headers: {} };
  };

jest.mock("expo-file-system", () => {
  class MockFile {
    uri: string;
    get exists() {
      return mockFileExists;
    }
    get size() {
      return mockFileSize;
    }
    delete() {
      mockFileDelete(this.uri);
    }
    open() {
      return {
        readBytes: async () => mockFileBytesHeader,
        close: jest.fn(),
      };
    }
    createUploadTask(
      url: string,
      options: Parameters<typeof mockUploadBehavior>[1]
    ) {
      return {
        uploadAsync: () => mockUploadBehavior(url, options),
        cancel: mockUploadCancel,
      };
    }
    constructor(uri: string) {
      this.uri = uri;
    }
  }
  return {
    File: MockFile,
    FileMode: { ReadOnly: "r" },
    UploadType: { BINARY_CONTENT: 0 },
  };
});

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

const mockOpenBrowserAsync = jest.fn(async (_url: string) => ({ type: "opened" }));
jest.mock("expo-web-browser", () => ({
  openBrowserAsync: (url: string) => mockOpenBrowserAsync(url),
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
import { AppSessionProvider, useAppSession } from "@/context/AppSessionContext";
import { AppointmentDetailScreen } from "@/features/appointments/AppointmentDetailScreen";
import { ApiClientError } from "@/services/api/apiClient";
import { deleteTemporaryCacheUri } from "@/services/api/mediaAndPayments";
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
  AppointmentView,
  AuthoritativeUserProfile,
  SanitizedReportView,
} from "@/types/api";

afterEach(async () => {
  jest.clearAllMocks();
  mockFileBytesHeader = new Uint8Array([37, 80, 68, 70, 45, 49]);
  mockFileSize = 2048;
  mockFileExists = true;
  mockUploadBehavior = async (_url, options) => {
    options.onProgress?.({ bytesSent: 1024, totalBytes: 2048 });
    return { status: 200, body: "", headers: {} };
  };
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

const DOCTOR_PROFILE: AuthoritativeUserProfile = {
  userId: "doc-user-1",
  doctorId: "doc-1",
  email: "doctor@example.com",
  name: "Dr. Meera Nair",
  role: "DOCTOR",
  emailVerified: true,
  approvalStatus: "APPROVED",
};

const BASE_APPT: AppointmentView = {
  appointmentId: "appt-rpt-1",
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

async function buildReportUiHarness(params?: {
  profile?: AuthoritativeUserProfile;
  portalOverrides?: Partial<MobilePortalApi>;
}) {
  const activeProfile = params?.profile ?? PATIENT_PROFILE;
  const sessionManager = new SecureSessionManager({ store: createMemoryStore() });
  await sessionManager.setLoginTokens({
    accessToken: "secret-access-token",
    idToken: "id-1",
    refreshToken: "ref-1",
    expiresIn: 3600,
    user: {
      userId: activeProfile.userId,
      email: activeProfile.email,
      name: activeProfile.name,
      role: activeProfile.role,
    },
  });
  sessionManager.setAuthoritativeProfile(activeProfile);

  const dbClient = new EncryptedDatabaseClient({
    sessionManager,
    driver: createInMemoryDriver(),
  });
  const repos = createMobileOfflineRepositories({ dbClient, sessionManager });

  const serverReports: SanitizedReportView[] = [];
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
      items: [BASE_APPT],
      hasMore: false,
      pageBudgetExhausted: false,
    })),
    getAppointmentById: jest.fn(async () => ({ ...BASE_APPT })),
    transitionAppointmentStatus: jest.fn(),
    requestReportUploadUrl: jest.fn(async (_apptId, input) => {
      const pending: SanitizedReportView = {
        reportId: "rpt-1",
        appointmentId: BASE_APPT.appointmentId,
        patientId: BASE_APPT.patientId,
        doctorId: BASE_APPT.doctorId,
        fileName: input.fileName,
        contentType: input.contentType,
        declaredSizeBytes: input.sizeBytes,
        status: "PENDING_UPLOAD",
        expiresAt: 1700000300,
        createdAt: "2026-12-07T10:00:00Z",
        updatedAt: "2026-12-07T10:00:00Z",
      };
      return {
        report: pending,
        uploadUrl: "https://private-s3.example/staging/rpt-1.pdf?sig=1",
        expiresInSeconds: 300,
        requiredHeaders: { "x-amz-server-side-encryption": "AES256" },
      };
    }),
    confirmReportUpload: jest.fn(async (_apptId, reportId) => {
      const confirmed: SanitizedReportView = {
        reportId,
        appointmentId: BASE_APPT.appointmentId,
        patientId: BASE_APPT.patientId,
        doctorId: BASE_APPT.doctorId,
        fileName: "blood_panel.pdf",
        contentType: "application/pdf",
        declaredSizeBytes: 2048,
        actualSizeBytes: 2048,
        status: "CONFIRMED",
        expiresAt: 1700000300,
        confirmedAt: "2026-12-07T10:01:00Z",
        createdAt: "2026-12-07T10:00:00Z",
        updatedAt: "2026-12-07T10:01:00Z",
      };
      serverReports.splice(0, serverReports.length, confirmed);
      return { report: confirmed, idempotent: false };
    }),
    listAppointmentReports: jest.fn(async () => ({ items: [...serverReports] })),
    getReportDownloadUrl: jest.fn(async (_apptId, reportId) => ({
      report: serverReports[0] ?? {
        reportId,
        appointmentId: BASE_APPT.appointmentId,
        patientId: BASE_APPT.patientId,
        doctorId: BASE_APPT.doctorId,
        fileName: "blood_panel.pdf",
        contentType: "application/pdf",
        declaredSizeBytes: 2048,
        status: "CONFIRMED",
        expiresAt: 1700000300,
        createdAt: "2026-12-07T10:00:00Z",
        updatedAt: "2026-12-07T10:01:00Z",
      },
      downloadUrl: "https://private-s3.example/validated/rpt-1.pdf?X-Amz-Expires=120",
      expiresInSeconds: 120,
    })),
    listCallerPrescriptions: jest.fn(async () => ({ items: [] })),
    listAppointmentPrescriptions: jest.fn(async () => ({ items: [] })),
    listPrescriptionVersions: jest.fn(async () => ({ items: [] })),
    createPrescription: jest.fn(),
    amendPrescription: jest.fn(),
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
    ...params?.portalOverrides,
  } as unknown as MobilePortalApi;

  const authApi = {
    register: jest.fn(),
    confirmRegistration: jest.fn(),
    resendRegistrationCode: jest.fn(),
    requestLoginOtp: jest.fn(),
    verifyLoginOtp: jest.fn(),
    getMe: jest.fn(async () => activeProfile),
    hydrateSession: jest.fn(async () => activeProfile),
    logout: jest.fn(async () => sessionManager.performFailClosedLogout("manual")),
  } as unknown as MobileAuthApi;

  let netOnline = true;
  const netListeners = new Set<
    (state: { isConnected: boolean; isInternetReachable: boolean }) => void
  >();
  const networkMonitor: NetworkMonitorAdapter = {
    fetch: async () => ({ isConnected: netOnline, isInternetReachable: netOnline }),
    addEventListener: (cb) => {
      netListeners.add(cb);
      return () => netListeners.delete(cb);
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
    portalApi,
    serverReports,
    setOnline: (online: boolean) => {
      netOnline = online;
      for (const cb of netListeners) {
        cb({ isConnected: online, isInternetReachable: online });
      }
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

describe("Native Document Picker Report UI, Lifecycle, Role & Web Regression Tests (Mocked)", () => {
  it("supports native Select -> Preview (name + formatted size) -> Upload with progress -> Confirm -> Download on Patient screen", async () => {
    const origOs = Platform.OS;
    Object.defineProperty(Platform, "OS", { value: "android", configurable: true });
    try {
      const { overrides, portalApi } = await buildReportUiHarness();
      mockGetDocumentAsync.mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            name: "blood_panel.pdf",
            uri: "file:///cache/blood_panel.pdf",
            mimeType: "application/pdf",
            size: 2048,
          },
        ],
      });

      const view = await render(
        <AppSessionProvider overrides={overrides}>
          <AppointmentDetailScreen appointmentIdOverride={BASE_APPT.appointmentId} />
        </AppSessionProvider>
      );

      await waitFor(() => {
        expect(view.getByTestId("select-report-button")).toBeTruthy();
      });

      await fireEvent.press(view.getByTestId("select-report-button"));
      await waitFor(() => {
        expect(view.getByTestId("selected-report-preview")).toBeTruthy();
        expect(view.getByText("blood_panel.pdf")).toBeTruthy();
        expect(view.getByText(/2\.0 KB • application\/pdf/)).toBeTruthy();
      });

      await fireEvent.press(view.getByTestId("upload-report-button"));
      await waitFor(() => {
        expect(
          view.getByText(/Uploaded and verified report: blood_panel\.pdf/)
        ).toBeTruthy();
        expect(view.getByTestId("download-report-rpt-1")).toBeTruthy();
      });

      expect(portalApi.requestReportUploadUrl).toHaveBeenCalledTimes(1);
      expect(portalApi.confirmReportUpload).toHaveBeenCalledWith(
        BASE_APPT.appointmentId,
        "rpt-1",
        { signal: expect.any(AbortSignal) }
      );
      expect(mockFileDelete).toHaveBeenCalledWith("file:///cache/blood_panel.pdf");

      await fireEvent.press(view.getByTestId("download-report-rpt-1"));
      await waitFor(() => {
        expect(mockOpenBrowserAsync).toHaveBeenCalledWith(
          "https://private-s3.example/validated/rpt-1.pdf?X-Amz-Expires=120"
        );
      });
    } finally {
      Object.defineProperty(Platform, "OS", { value: origOs, configurable: true });
    }
  });

  it("handles picker cancel silently, cleans invalid spoofed files, supports Cancel Selection, and retries recoverable S3 PUT failure without re-picking", async () => {
    const origOs = Platform.OS;
    Object.defineProperty(Platform, "OS", { value: "android", configurable: true });
    try {
      const { overrides, portalApi, setOnline } = await buildReportUiHarness();
      const view = await render(
        <AppSessionProvider overrides={overrides}>
          <AppointmentDetailScreen appointmentIdOverride={BASE_APPT.appointmentId} />
        </AppSessionProvider>
      );

      await waitFor(() => {
        expect(view.getByTestId("select-report-button")).toBeTruthy();
      });

      // 1. Cancel picker -> no error shown
      mockGetDocumentAsync.mockResolvedValueOnce({ canceled: true, assets: null });
      await fireEvent.press(view.getByTestId("select-report-button"));
      expect(view.queryByTestId("selected-report-preview")).toBeNull();

      // 2. Spoofed PDF bytes -> rejected & cache deleted immediately
      mockFileBytesHeader = new Uint8Array([0x3c, 0x73, 0x63, 0x72, 0x69]);
      mockGetDocumentAsync.mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            name: "spoofed.pdf",
            uri: "file:///cache/spoofed.pdf",
            mimeType: "application/pdf",
            size: 512,
          },
        ],
      });
      await fireEvent.press(view.getByTestId("select-report-button"));
      await waitFor(() => {
        expect(view.getByText(/File contents do not match/)).toBeTruthy();
      });
      expect(mockFileDelete).toHaveBeenCalledWith("file:///cache/spoofed.pdf");
      expect(portalApi.requestReportUploadUrl).not.toHaveBeenCalled();

      // 3. Valid file selected -> Cancel Selection cleans cache
      mockFileBytesHeader = new Uint8Array([37, 80, 68, 70, 45, 49]);
      mockGetDocumentAsync.mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            name: "scan.pdf",
            uri: "file:///cache/scan.pdf",
            mimeType: "application/pdf",
            size: 2048,
          },
        ],
      });
      await fireEvent.press(view.getByTestId("select-report-button"));
      await waitFor(() => {
        expect(view.getByTestId("cancel-report-selection-button")).toBeTruthy();
      });
      await fireEvent.press(view.getByTestId("cancel-report-selection-button"));
      expect(view.queryByTestId("selected-report-preview")).toBeNull();
      expect(mockFileDelete).toHaveBeenCalledWith("file:///cache/scan.pdf");

      // 4. Recoverable S3 PUT network loss -> retains selection for Retry Upload & recovers when online
      mockGetDocumentAsync.mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            name: "blood_panel.pdf",
            uri: "file:///cache/blood_panel_retry.pdf",
            mimeType: "application/pdf",
            size: 2048,
          },
        ],
      });
      await fireEvent.press(view.getByTestId("select-report-button"));
      await waitFor(() => {
        expect(view.getByTestId("upload-report-button")).toBeTruthy();
      });

      const realUploadBehavior = mockUploadBehavior;
      mockUploadBehavior = async () => {
        throw new ApiClientError({
          status: 0,
          code: "NETWORK_ERROR",
          message: "Lost connection during S3 upload",
          isNetworkError: true,
        });
      };

      await fireEvent.press(view.getByTestId("upload-report-button"));
      await waitFor(() => {
        expect(view.getByText(/Lost connection during S3 upload/)).toBeTruthy();
        expect(view.getByText("Retry Upload")).toBeTruthy();
      });
      // Offline blocks retry cleanly, restoring connectivity allows Retry Upload to succeed
      await act(async () => {
        setOnline(false);
      });
      expect(view.getByTestId("upload-report-button").props.accessibilityState?.disabled).toBe(true);
      await act(async () => {
        setOnline(true);
      });
      mockUploadBehavior = realUploadBehavior;
      await fireEvent.press(view.getByTestId("upload-report-button"));
      await waitFor(() => {
        expect(
          view.getByText(/Uploaded and verified report: blood_panel\.pdf/)
        ).toBeTruthy();
      });
    } finally {
      Object.defineProperty(Platform, "OS", { value: origOs, configurable: true });
    }
  });

  it("blocks duplicate upload taps and aborts cleanly on logout, account switch, or unmount mid-upload", async () => {
    const origOs = Platform.OS;
    Object.defineProperty(Platform, "OS", { value: "android", configurable: true });
    try {
      const { overrides, portalApi, sessionManager } = await buildReportUiHarness();
      const uploadDeferred: {
        resolve?: (v: { status: number; body: string; headers: Record<string, string> }) => void;
      } = {};
      mockUploadBehavior = async (_url, options) => {
        options.onProgress?.({ bytesSent: 512, totalBytes: 2048 });
        return new Promise((resolve) => {
          uploadDeferred.resolve = resolve;
        });
      };
      mockGetDocumentAsync.mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            name: "mri.pdf",
            uri: "file:///cache/mri.pdf",
            mimeType: "application/pdf",
            size: 2048,
          },
        ],
      });

      const view = await render(
        <AppSessionProvider overrides={overrides}>
          <AppointmentDetailScreen appointmentIdOverride={BASE_APPT.appointmentId} />
        </AppSessionProvider>
      );

      await waitFor(() => {
        expect(view.getByTestId("select-report-button")).toBeTruthy();
      });
      await fireEvent.press(view.getByTestId("select-report-button"));
      await waitFor(() => {
        expect(view.getByTestId("upload-report-button")).toBeTruthy();
      });

      await fireEvent.press(view.getByTestId("upload-report-button"));
      await fireEvent.press(view.getByTestId("upload-report-button"));

      await waitFor(() => {
        expect(uploadDeferred.resolve).toBeDefined();
      });
      expect(portalApi.requestReportUploadUrl).toHaveBeenCalledTimes(1);

      // Logout / account switch mid-upload -> aborts upload, cleans temp file, never calls /confirm
      await act(async () => {
        await sessionManager.performFailClosedLogout("manual");
        uploadDeferred.resolve?.({ status: 200, body: "", headers: {} });
      });

      await waitFor(() => {
        expect(mockFileDelete).toHaveBeenCalledWith("file:///cache/mri.pdf");
        expect(portalApi.confirmReportUpload).not.toHaveBeenCalled();
      });

      // Unmount while upload in progress also aborts cleanly
      const unmountHarness = await buildReportUiHarness();
      const unmountDeferred: {
        resolve?: (v: { status: number; body: string; headers: Record<string, string> }) => void;
      } = {};
      mockUploadBehavior = async () =>
        new Promise((resolve) => {
          unmountDeferred.resolve = resolve;
        });
      mockGetDocumentAsync.mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            name: "unmount.pdf",
            uri: "file:///cache/unmount.pdf",
            mimeType: "application/pdf",
            size: 2048,
          },
        ],
      });
      const unmountView = await render(
        <AppSessionProvider overrides={unmountHarness.overrides}>
          <AppointmentDetailScreen appointmentIdOverride={BASE_APPT.appointmentId} />
        </AppSessionProvider>
      );
      await waitFor(() => {
        expect(unmountView.getByTestId("select-report-button")).toBeTruthy();
      });
      await fireEvent.press(unmountView.getByTestId("select-report-button"));
      await waitFor(() => {
        expect(unmountView.getByTestId("upload-report-button")).toBeTruthy();
      });
      await fireEvent.press(unmountView.getByTestId("upload-report-button"));
      await waitFor(() => {
        expect(unmountDeferred.resolve).toBeDefined();
      });
      await unmountView.unmount();
      await act(async () => {
        unmountDeferred.resolve?.({ status: 200, body: "", headers: {} });
      });
      expect(mockFileDelete).toHaveBeenCalledWith("file:///cache/unmount.pdf");
      expect(unmountHarness.portalApi.confirmReportUpload).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(Platform, "OS", { value: origOs, configurable: true });
    }
  });

  it("enforces Doctor read-only download access (hides upload controls) and preserves Web file input flow", async () => {
    // 1. Assigned Doctor can download CONFIRMED report, cannot see Select/Upload controls
    const confirmedReport: SanitizedReportView = {
      reportId: "rpt-doc-view-1",
      appointmentId: BASE_APPT.appointmentId,
      patientId: BASE_APPT.patientId,
      doctorId: BASE_APPT.doctorId,
      fileName: "echo.pdf",
      contentType: "application/pdf",
      declaredSizeBytes: 1024,
      status: "CONFIRMED",
      expiresAt: 1700000300,
      createdAt: "2026-12-07T10:00:00Z",
      updatedAt: "2026-12-07T10:01:00Z",
    };
    const docHarness = await buildReportUiHarness({
      profile: DOCTOR_PROFILE,
      portalOverrides: {
        listAppointmentReports: jest.fn(async () => ({ items: [confirmedReport] })),
      },
    });
    const docView = await render(
      <AppSessionProvider overrides={docHarness.overrides}>
        <AppointmentDetailScreen appointmentIdOverride={BASE_APPT.appointmentId} />
      </AppSessionProvider>
    );
    await waitFor(() => {
      expect(docView.getByTestId("download-report-rpt-doc-view-1")).toBeTruthy();
    });
    expect(docView.queryByTestId("select-report-button")).toBeNull();
    expect(docView.queryByTestId("upload-report-button")).toBeNull();

    await fireEvent.press(docView.getByTestId("download-report-rpt-doc-view-1"));
    await waitFor(() => {
      expect(mockOpenBrowserAsync).toHaveBeenCalledTimes(1);
    });
    await cleanup();

    // 2. Web platform regression: uses HTML <input type="file"> without calling expo-document-picker
    const origOs = Platform.OS;
    const origDoc = (globalThis as { document?: unknown }).document;
    const origXhr = (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
    const fakeBlob = new Blob([Uint8Array.from([37, 80, 68, 70, 45, 49])], {
      type: "application/pdf",
    });
    const fakeInput = {
      type: "",
      accept: "",
      files: [
        Object.assign(fakeBlob, {
          name: "web_lab.pdf",
          arrayBuffer: async () => Uint8Array.from([37, 80, 68, 70, 45, 49]).buffer,
        }),
      ],
      onchange: null as null | (() => void),
      addEventListener: jest.fn(),
      click: jest.fn(() => {
        fakeInput.onchange?.();
      }),
    };
    class FakeWebXhr {
      upload: { onprogress: ((ev: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
        onprogress: null,
      };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      status = 200;
      open = jest.fn();
      setRequestHeader = jest.fn();
      abort = jest.fn();
      send = jest.fn(() => {
        this.upload.onprogress?.({ lengthComputable: true, loaded: 6, total: 6 });
        this.onload?.();
      });
    }

    try {
      Object.defineProperty(Platform, "OS", { value: "web", configurable: true });
      (globalThis as { document?: unknown }).document = {
        createElement: jest.fn(() => fakeInput),
      };
      (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = FakeWebXhr;

      const webHarness = await buildReportUiHarness();
      const webView = await render(
        <AppSessionProvider overrides={webHarness.overrides}>
          <AppointmentDetailScreen appointmentIdOverride={BASE_APPT.appointmentId} />
        </AppSessionProvider>
      );
      await waitFor(() => {
        expect(webView.getByTestId("select-report-button")).toBeTruthy();
      });
      await fireEvent.press(webView.getByTestId("select-report-button"));
      await waitFor(() => {
        expect(webView.getByText("web_lab.pdf")).toBeTruthy();
      });
      expect(mockGetDocumentAsync).not.toHaveBeenCalled();

      await fireEvent.press(webView.getByTestId("upload-report-button"));
      await waitFor(() => {
        expect(webView.getByText(/Uploaded and verified report/)).toBeTruthy();
      });
    } finally {
      Object.defineProperty(Platform, "OS", { value: origOs, configurable: true });
      if (origDoc === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = origDoc;
      }
      if (origXhr === undefined) {
        delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
      } else {
        (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = origXhr;
      }
    }
  });

  it("keeps Upload #2 file, cache, progress, and state untouched when cancelled Upload #1 settles late", async () => {
    const origOs = Platform.OS;
    Object.defineProperty(Platform, "OS", { value: "android", configurable: true });
    try {
      let urlDeferredResolve: ((val: unknown) => void) | null = null;
      let secondPutDeferredResolve:
        | ((val: { status: number; body: string; headers: Record<string, string> }) => void)
        | null = null;
      let urlCall = 0;

      const { overrides, portalApi } = await buildReportUiHarness({
        portalOverrides: {
          requestReportUploadUrl: jest.fn((_apptId, input) => {
            urlCall += 1;
            if (urlCall === 1) {
              return new Promise((resolve) => {
                urlDeferredResolve = resolve;
              });
            }
            return Promise.resolve({
              report: {
                reportId: "rpt-2",
                appointmentId: BASE_APPT.appointmentId,
                patientId: BASE_APPT.patientId,
                doctorId: BASE_APPT.doctorId,
                fileName: input.fileName,
                contentType: input.contentType,
                declaredSizeBytes: input.sizeBytes,
                status: "PENDING_UPLOAD",
                expiresAt: 1700000300,
                createdAt: "2026-12-07T10:00:00Z",
                updatedAt: "2026-12-07T10:00:00Z",
              },
              uploadUrl: "https://private-s3.example/staging/rpt-2.pdf?sig=2",
              expiresInSeconds: 300,
              requiredHeaders: { "x-amz-server-side-encryption": "AES256" },
            });
          }) as never,
        },
      });

      mockGetDocumentAsync
        .mockResolvedValueOnce({
          canceled: false,
          assets: [
            {
              name: "first.pdf",
              uri: "file:///cache/first.pdf",
              mimeType: "application/pdf",
              size: 2048,
            },
          ],
        })
        .mockResolvedValueOnce({
          canceled: false,
          assets: [
            {
              name: "second.pdf",
              uri: "file:///cache/second.pdf",
              mimeType: "application/pdf",
              size: 2048,
            },
          ],
        });

      const view = await render(
        <AppSessionProvider overrides={overrides}>
          <AppointmentDetailScreen appointmentIdOverride={BASE_APPT.appointmentId} />
        </AppSessionProvider>
      );

      await waitFor(() => expect(view.getByTestId("select-report-button")).toBeTruthy());
      await fireEvent.press(view.getByTestId("select-report-button"));
      await waitFor(() => expect(view.getByTestId("upload-report-button")).toBeTruthy());

      // Start Upload #1 (suspended in /upload-url that ignores abort)
      await fireEvent.press(view.getByTestId("upload-report-button"));
      await waitFor(() => expect(urlDeferredResolve).not.toBeNull());

      // User cancels Upload #1 -> immediately unlocks & cleans first.pdf only
      await fireEvent.press(view.getByTestId("cancel-report-upload-button"));
      await waitFor(() => expect(view.getByTestId("select-report-button")).toBeTruthy());
      expect(mockFileDelete).toHaveBeenCalledWith("file:///cache/first.pdf");

      // Select & start Upload #2 cleanly while Upload #1 promise hasn't settled yet
      mockUploadBehavior = async (_url, options) => {
        options.onProgress?.({ bytesSent: 1024, totalBytes: 2048 });
        return new Promise((resolve) => {
          secondPutDeferredResolve = resolve;
        });
      };
      await fireEvent.press(view.getByTestId("select-report-button"));
      await waitFor(() => expect(view.getByText("second.pdf")).toBeTruthy());
      await fireEvent.press(view.getByTestId("upload-report-button"));
      await waitFor(() => expect(view.getByText("Uploading report: 50%")).toBeTruthy());

      // Now stale Upload #1 resolves late -> must NOT touch second.pdf cache, progress, stage, or busy state
      await act(async () => {
        urlDeferredResolve?.({
          report: { reportId: "rpt-1" },
          uploadUrl: "https://private-s3.example/staging/rpt-1.pdf",
          expiresInSeconds: 300,
          requiredHeaders: {},
        });
      });

      expect(mockFileDelete).not.toHaveBeenCalledWith("file:///cache/second.pdf");
      expect(view.getByText("second.pdf")).toBeTruthy();
      expect(view.getByText("Uploading report: 50%")).toBeTruthy();
      expect(view.getByTestId("cancel-report-upload-button")).toBeTruthy();

      // Finish Upload #2 -> succeeds and deletes second.pdf
      await act(async () => {
        secondPutDeferredResolve?.({ status: 200, body: "", headers: {} });
      });
      await waitFor(() => {
        expect(view.getByTestId("download-report-rpt-2")).toBeTruthy();
      });
      expect(portalApi.confirmReportUpload).toHaveBeenCalledTimes(1);
      expect(portalApi.confirmReportUpload).toHaveBeenCalledWith(
        BASE_APPT.appointmentId,
        "rpt-2",
        { signal: expect.any(AbortSignal) }
      );
      expect(mockFileDelete).toHaveBeenCalledWith("file:///cache/second.pdf");
    } finally {
      Object.defineProperty(Platform, "OS", { value: origOs, configurable: true });
    }
  });

  it("isolates newer user upload file, cache, progress, and state after logout and account switch when old upload settles late", async () => {
    const origOs = Platform.OS;
    Object.defineProperty(Platform, "OS", { value: "android", configurable: true });
    try {
      const PAT2_PROFILE: AuthoritativeUserProfile = {
        userId: "pat-2",
        email: "patient2@example.com",
        name: "Meera Patient 2",
        role: "PATIENT",
        emailVerified: true,
        approvalStatus: "ACTIVE",
      };

      let activeUser = PATIENT_PROFILE;
      let pat1UrlDeferred: ((val: unknown) => void) | null = null;
      let pat2PutDeferred:
        | ((val: { status: number; body: string; headers: Record<string, string> }) => void)
        | null = null;
      let urlCount = 0;
      const pat2Reports: SanitizedReportView[] = [];

      const harness = await buildReportUiHarness({
        portalOverrides: {
          getAppointmentById: jest.fn(async () => ({
            ...BASE_APPT,
            patientId: activeUser.userId,
            patientName: activeUser.name,
          })),
          requestReportUploadUrl: jest.fn((_apptId, input) => {
            urlCount += 1;
            if (urlCount === 1) {
              return new Promise((resolve) => {
                pat1UrlDeferred = resolve;
              });
            }
            return Promise.resolve({
              report: {
                reportId: "rpt-pat2",
                appointmentId: BASE_APPT.appointmentId,
                patientId: PAT2_PROFILE.userId,
                doctorId: BASE_APPT.doctorId,
                fileName: input.fileName,
                contentType: input.contentType,
                declaredSizeBytes: input.sizeBytes,
                status: "PENDING_UPLOAD",
                expiresAt: 1700000300,
                createdAt: "2026-12-07T10:00:00Z",
                updatedAt: "2026-12-07T10:00:00Z",
              },
              uploadUrl: "https://private-s3.example/staging/rpt-pat2.pdf?sig=2",
              expiresInSeconds: 300,
              requiredHeaders: {},
            });
          }) as never,
          confirmReportUpload: jest.fn(async (_apptId, reportId) => {
            const confirmed: SanitizedReportView = {
              reportId,
              appointmentId: BASE_APPT.appointmentId,
              patientId: activeUser.userId,
              doctorId: BASE_APPT.doctorId,
              fileName: "pat2_report.pdf",
              contentType: "application/pdf",
              declaredSizeBytes: 2048,
              actualSizeBytes: 2048,
              status: "CONFIRMED",
              expiresAt: 1700000300,
              createdAt: "2026-12-07T10:00:00Z",
              updatedAt: "2026-12-07T10:01:00Z",
            };
            pat2Reports.splice(0, pat2Reports.length, confirmed);
            return { report: confirmed, idempotent: false };
          }) as never,
          listAppointmentReports: jest.fn(async () => ({
            items: [...pat2Reports],
          })) as never,
        },
      });

      const verifyLoginOtpMock = harness.overrides.authApi.verifyLoginOtp as jest.Mock;
      verifyLoginOtpMock.mockImplementation(async () => {
        activeUser = PAT2_PROFILE;
        await harness.sessionManager.setLoginTokens({
          accessToken: "pat2-token",
          idToken: "pat2-id",
          refreshToken: "pat2-ref",
          expiresIn: 3600,
          user: {
            userId: PAT2_PROFILE.userId,
            email: PAT2_PROFILE.email,
            name: PAT2_PROFILE.name,
            role: PAT2_PROFILE.role,
          },
        });
        harness.sessionManager.setAuthoritativeProfile(PAT2_PROFILE);
        return { profile: PAT2_PROFILE };
      });
      (harness.overrides.authApi.getMe as jest.Mock).mockImplementation(async () => activeUser);

      let completeOtpLoginFn!: (input: {
        challengeId: string;
        email: string;
        otp: string;
      }) => Promise<AuthoritativeUserProfile>;
      let logoutFn!: () => Promise<void>;
      function SessionDriver() {
        const ctx = useAppSession();
        completeOtpLoginFn = ctx.completeOtpLogin;
        logoutFn = ctx.logout;
        return null;
      }

      mockGetDocumentAsync
        .mockResolvedValueOnce({
          canceled: false,
          assets: [
            {
              name: "pat1_secret.pdf",
              uri: "file:///cache/pat1_secret.pdf",
              mimeType: "application/pdf",
              size: 2048,
            },
          ],
        })
        .mockResolvedValueOnce({
          canceled: false,
          assets: [
            {
              name: "pat2_report.pdf",
              uri: "file:///cache/pat2_report.pdf",
              mimeType: "application/pdf",
              size: 2048,
            },
          ],
        });

      const view = await render(
        <AppSessionProvider overrides={harness.overrides}>
          <SessionDriver />
          <AppointmentDetailScreen appointmentIdOverride={BASE_APPT.appointmentId} />
        </AppSessionProvider>
      );

      await waitFor(() => expect(view.getByTestId("select-report-button")).toBeTruthy());
      await fireEvent.press(view.getByTestId("select-report-button"));
      await waitFor(() => expect(view.getByText("pat1_secret.pdf")).toBeTruthy());
      await fireEvent.press(view.getByTestId("upload-report-button"));
      await waitFor(() => expect(pat1UrlDeferred).not.toBeNull());

      // Logout pat-1 and log in pat-2 on the same mounted screen
      await act(async () => {
        await logoutFn();
      });
      expect(mockFileDelete).toHaveBeenCalledWith("file:///cache/pat1_secret.pdf");

      await act(async () => {
        await completeOtpLoginFn({
          challengeId: "ch-2",
          email: PAT2_PROFILE.email,
          otp: "654321",
        });
      });

      await waitFor(() => expect(view.getByTestId("select-report-button")).toBeTruthy());
      mockUploadBehavior = async (_url, options) => {
        options.onProgress?.({ bytesSent: 1024, totalBytes: 2048 });
        return new Promise((resolve) => {
          pat2PutDeferred = resolve;
        });
      };

      await fireEvent.press(view.getByTestId("select-report-button"));
      await waitFor(() => expect(view.getByText("pat2_report.pdf")).toBeTruthy());
      await fireEvent.press(view.getByTestId("upload-report-button"));
      await waitFor(() => expect(view.getByText("Uploading report: 50%")).toBeTruthy());

      // Late settle of pat-1's aborted upload must not disturb pat-2
      await act(async () => {
        pat1UrlDeferred?.({
          report: { reportId: "rpt-pat1" },
          uploadUrl: "https://private-s3.example/staging/rpt-pat1.pdf",
          expiresInSeconds: 300,
          requiredHeaders: {},
        });
      });

      expect(mockFileDelete).not.toHaveBeenCalledWith("file:///cache/pat2_report.pdf");
      expect(view.getByText("pat2_report.pdf")).toBeTruthy();
      expect(view.getByText("Uploading report: 50%")).toBeTruthy();
      expect(view.queryByTestId("pat1_secret.pdf")).toBeNull();

      await act(async () => {
        pat2PutDeferred?.({ status: 200, body: "", headers: {} });
      });
      await waitFor(() => {
        expect(view.getByTestId("download-report-rpt-pat2")).toBeTruthy();
      });
      expect(mockFileDelete).toHaveBeenCalledWith("file:///cache/pat2_report.pdf");
    } finally {
      Object.defineProperty(Platform, "OS", { value: origOs, configurable: true });
    }
  });

  it("displays Retry Confirmation on UI confirm failure and retries without re-requesting URL or repeating S3 PUT", async () => {
    const origOs = Platform.OS;
    Object.defineProperty(Platform, "OS", { value: "android", configurable: true });
    try {
      const s3PutSpy = jest.fn();
      mockUploadBehavior = async (_url, options) => {
        s3PutSpy();
        options.onProgress?.({ bytesSent: 2048, totalBytes: 2048 });
        return { status: 200, body: "", headers: {} };
      };

      let confirmCalls = 0;
      const { overrides, portalApi } = await buildReportUiHarness({
        portalOverrides: {
          confirmReportUpload: jest.fn(async (_apptId, reportId) => {
            confirmCalls += 1;
            if (confirmCalls === 1) {
              throw new ApiClientError({
                status: 503,
                code: "INTERNAL_ERROR",
                message: "Transient confirm timeout",
              });
            }
            return {
              report: {
                reportId,
                appointmentId: BASE_APPT.appointmentId,
                patientId: BASE_APPT.patientId,
                doctorId: BASE_APPT.doctorId,
                fileName: "confirm_retry.pdf",
                contentType: "application/pdf",
                declaredSizeBytes: 2048,
                actualSizeBytes: 2048,
                status: "CONFIRMED",
                expiresAt: 1700000300,
                createdAt: "2026-12-07T10:00:00Z",
                updatedAt: "2026-12-07T10:01:00Z",
              },
              idempotent: false,
            };
          }) as never,
        },
      });

      mockGetDocumentAsync.mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            name: "confirm_retry.pdf",
            uri: "file:///cache/confirm_retry.pdf",
            mimeType: "application/pdf",
            size: 2048,
          },
        ],
      });

      const view = await render(
        <AppSessionProvider overrides={overrides}>
          <AppointmentDetailScreen appointmentIdOverride={BASE_APPT.appointmentId} />
        </AppSessionProvider>
      );

      await waitFor(() => expect(view.getByTestId("select-report-button")).toBeTruthy());
      await fireEvent.press(view.getByTestId("select-report-button"));
      await waitFor(() => expect(view.getByTestId("upload-report-button")).toBeTruthy());
      await fireEvent.press(view.getByTestId("upload-report-button"));

      await waitFor(() => {
        expect(view.getByText("Transient confirm timeout")).toBeTruthy();
        expect(view.getByText("Retry Confirmation")).toBeTruthy();
      });
      expect(mockFileDelete).toHaveBeenCalledWith("file:///cache/confirm_retry.pdf");
      expect(portalApi.requestReportUploadUrl).toHaveBeenCalledTimes(1);
      expect(s3PutSpy).toHaveBeenCalledTimes(1);

      await fireEvent.press(view.getByTestId("upload-report-button"));
      await waitFor(() => {
        expect(view.getByText(/Uploaded and verified report: confirm_retry\.pdf/)).toBeTruthy();
      });
      expect(portalApi.requestReportUploadUrl).toHaveBeenCalledTimes(1);
      expect(s3PutSpy).toHaveBeenCalledTimes(1);
      expect(portalApi.confirmReportUpload).toHaveBeenCalledTimes(2);
    } finally {
      Object.defineProperty(Platform, "OS", { value: origOs, configurable: true });
    }
  });

  it("supports Cancel Upload while /upload-url or /confirm is in flight without stale state updates", async () => {
    const origOs = Platform.OS;
    Object.defineProperty(Platform, "OS", { value: "android", configurable: true });
    try {
      const capturedUrlSignals: AbortSignal[] = [];
      const capturedConfirmSignals: AbortSignal[] = [];
      let rejectUrl!: (err: unknown) => void;
      let resolveConfirm!: (val: unknown) => void;
      let urlStep = 0;

      const { overrides, portalApi } = await buildReportUiHarness({
        portalOverrides: {
          requestReportUploadUrl: jest.fn((_apptId, _input, options) => {
            urlStep += 1;
            if (options?.signal) capturedUrlSignals.push(options.signal);
            if (urlStep === 1) {
              return new Promise((_resolve, reject) => {
                rejectUrl = reject;
              });
            }
            return Promise.resolve({
              report: {
                reportId: "rpt-confirm-cancel",
                appointmentId: BASE_APPT.appointmentId,
                patientId: BASE_APPT.patientId,
                doctorId: BASE_APPT.doctorId,
                fileName: "step2.pdf",
                contentType: "application/pdf",
                declaredSizeBytes: 2048,
                status: "PENDING_UPLOAD",
                expiresAt: 1700000300,
                createdAt: "2026-12-07T10:00:00Z",
                updatedAt: "2026-12-07T10:00:00Z",
              },
              uploadUrl: "https://private-s3.example/staging/rpt-confirm-cancel.pdf",
              expiresInSeconds: 300,
              requiredHeaders: {},
            });
          }) as never,
          confirmReportUpload: jest.fn((_apptId, _reportId, options) => {
            if (options?.signal) capturedConfirmSignals.push(options.signal);
            return new Promise((resolve) => {
              resolveConfirm = resolve;
            });
          }) as never,
        },
      });

      mockGetDocumentAsync
        .mockResolvedValueOnce({
          canceled: false,
          assets: [
            {
              name: "step1.pdf",
              uri: "file:///cache/step1.pdf",
              mimeType: "application/pdf",
              size: 2048,
            },
          ],
        })
        .mockResolvedValueOnce({
          canceled: false,
          assets: [
            {
              name: "step2.pdf",
              uri: "file:///cache/step2.pdf",
              mimeType: "application/pdf",
              size: 2048,
            },
          ],
        });

      const view = await render(
        <AppSessionProvider overrides={overrides}>
          <AppointmentDetailScreen appointmentIdOverride={BASE_APPT.appointmentId} />
        </AppSessionProvider>
      );

      // 1. Cancel during /upload-url
      await waitFor(() => expect(view.getByTestId("select-report-button")).toBeTruthy());
      await fireEvent.press(view.getByTestId("select-report-button"));
      await waitFor(() => expect(view.getByTestId("upload-report-button")).toBeTruthy());
      await fireEvent.press(view.getByTestId("upload-report-button"));
      await waitFor(() => expect(capturedUrlSignals).toHaveLength(1));

      await fireEvent.press(view.getByTestId("cancel-report-upload-button"));
      expect(capturedUrlSignals[0].aborted).toBe(true);
      await act(async () => {
        rejectUrl(new Error("aborted"));
      });
      expect(view.queryByTestId("selected-report-preview")).toBeNull();
      expect(portalApi.confirmReportUpload).not.toHaveBeenCalled();

      // 2. Cancel during /confirm -> Cancel Upload button stays visible during confirming
      await fireEvent.press(view.getByTestId("select-report-button"));
      await waitFor(() => expect(view.getByTestId("upload-report-button")).toBeTruthy());
      await fireEvent.press(view.getByTestId("upload-report-button"));
      await waitFor(() => expect(capturedConfirmSignals).toHaveLength(1));
      expect(view.getByText("Confirming report with server...")).toBeTruthy();

      await fireEvent.press(view.getByTestId("cancel-report-upload-button"));
      expect(capturedConfirmSignals[0].aborted).toBe(true);
      expect(view.queryByTestId("selected-report-preview")).toBeNull();

      await act(async () => {
        resolveConfirm({
          report: { reportId: "rpt-confirm-cancel", fileName: "step2.pdf", status: "CONFIRMED" },
          idempotent: false,
        });
      });
      expect(view.queryByText(/Uploaded and verified report/)).toBeNull();
      expect(view.getByTestId("select-report-button")).toBeTruthy();
    } finally {
      Object.defineProperty(Platform, "OS", { value: origOs, configurable: true });
    }
  });

  it("handles cancellation during temporary cache cleanup without triggering /confirm or restoring Retry Confirmation", async () => {
    const origOs = Platform.OS;
    Object.defineProperty(Platform, "OS", { value: "android", configurable: true });
    try {
      let resolvePostPutCleanup!: () => void;
      let cleanupStarts = 0;

      const { overrides, portalApi } = await buildReportUiHarness();
      const view = await render(
        <AppSessionProvider overrides={overrides}>
          <AppointmentDetailScreen
            appointmentIdOverride={BASE_APPT.appointmentId}
            pickFileOverride={async () => ({
              fileName: "slow_cleanup.pdf",
              contentType: "application/pdf",
              sizeBytes: 2048,
              uri: "file:///cache/slow_cleanup.pdf",
              cleanup: () => {
                cleanupStarts += 1;
                return new Promise<void>((resolve) => {
                  resolvePostPutCleanup = () => {
                    void deleteTemporaryCacheUri("file:///cache/slow_cleanup.pdf");
                    resolve();
                  };
                });
              },
            })}
          />
        </AppSessionProvider>
      );

      await waitFor(() => expect(view.getByTestId("select-report-button")).toBeTruthy());
      await fireEvent.press(view.getByTestId("select-report-button"));
      await waitFor(() => expect(view.getByTestId("upload-report-button")).toBeTruthy());
      await fireEvent.press(view.getByTestId("upload-report-button"));

      await waitFor(() => {
        expect(cleanupStarts).toBe(1);
        expect(view.getByTestId("cancel-report-upload-button")).toBeTruthy();
      });

      await fireEvent.press(view.getByTestId("cancel-report-upload-button"));
      expect(view.queryByTestId("selected-report-preview")).toBeNull();

      await act(async () => {
        resolvePostPutCleanup();
      });

      expect(mockFileDelete).toHaveBeenCalledTimes(1);
      expect(mockFileDelete).toHaveBeenCalledWith("file:///cache/slow_cleanup.pdf");
      expect(portalApi.confirmReportUpload).not.toHaveBeenCalled();
      expect(view.queryByText("Retry Confirmation")).toBeNull();
      expect(view.getByTestId("select-report-button")).toBeTruthy();
    } finally {
      Object.defineProperty(Platform, "OS", { value: origOs, configurable: true });
    }
  });
});
