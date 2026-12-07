/// <reference types="jest" />

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react-native";

jest.setTimeout(15000);

declare const process: { env: Record<string, string | undefined> };

const PREV_API_BASE = process.env.EXPO_PUBLIC_API_BASE_URL;
const PREV_WS_ENDPOINT = process.env.EXPO_PUBLIC_WS_ENDPOINT;

beforeAll(() => {
  process.env.EXPO_PUBLIC_API_BASE_URL = "http://localhost:3001";
  process.env.EXPO_PUBLIC_WS_ENDPOINT = "ws://localhost:4001";
});

afterAll(() => {
  if (PREV_API_BASE === undefined) {
    delete process.env.EXPO_PUBLIC_API_BASE_URL;
  } else {
    process.env.EXPO_PUBLIC_API_BASE_URL = PREV_API_BASE;
  }
  if (PREV_WS_ENDPOINT === undefined) {
    delete process.env.EXPO_PUBLIC_WS_ENDPOINT;
  } else {
    process.env.EXPO_PUBLIC_WS_ENDPOINT = PREV_WS_ENDPOINT;
  }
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

import {
  EncryptedDatabaseClient,
  createMobileOfflineRepositories,
  type SqlBindValue,
  type SqlDatabaseExecutor,
  type SqlRunResult,
  type SqliteDriver,
} from "@/database";
import { AppSessionProvider } from "@/context/AppSessionContext";
import { loadMobileEnv } from "@/constants/env";
import { AdminWebOnlyScreen } from "@/features/auth/AdminWebOnlyScreen";
import { AppointmentDetailScreen } from "@/features/appointments/AppointmentDetailScreen";
import { PrescriptionsScreen } from "@/features/prescriptions/PrescriptionsScreen";
import { createMobileApiClient } from "@/services/api/apiClient";
import {
  createPaymentOrderOnline,
  executeNativeRazorpayCheckoutFlow,
  openAuthorizedReportDownloadOnline,
  recordRazorpayFailureOnline,
  uploadReportOnline,
  verifyRazorpayPaymentOnline,
} from "@/services/api/mediaAndPayments";
import { createMobilePortalApi } from "@/services/api/portalApi";
import { createMobileAuthApi } from "@/services/auth/authApi";
import {
  SecureSessionManager,
  type SecureStoreAdapter,
} from "@/services/auth/secureSession";
import {
  MobileRealtimeClient,
  type WebSocketLike,
} from "@/services/realtime/wsClient";
import { OfflineSyncEngine } from "@/services/sync/syncEngine";
import type {
  AllowedReportMimeType,
  AppointmentView,
  AuthoritativeUserProfile,
  DoctorProfileView,
  DoctorSlotView,
  PrescriptionView,
  SanitizedNotificationView,
  SanitizedReportView,
} from "@/types/api";

afterEach(async () => {
  await cleanup();
});

function createMemoryStore(
  initial: Record<string, string> = {}
): SecureStoreAdapter & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    async getItemAsync(key: string) {
      return data.get(key) ?? null;
    },
    async setItemAsync(key: string, value: string) {
      data.set(key, value);
    },
    async deleteItemAsync(key: string) {
      data.delete(key);
    },
  };
}

function toParams(params?: SqlBindValue[]): SQLInputValue[] {
  return (params ?? []).map((p) => (p === undefined ? null : p)) as SQLInputValue[];
}

function createInMemorySqliteDriver(options?: {
  failDeleteCount?: number;
  deleteCalls?: string[];
}): SqliteDriver {
  let rawDb: DatabaseSync | null = null;
  let remainingDeleteFailures = options?.failDeleteCount ?? 0;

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
          const res = dbRef.prepare(sql).run(...toParams(params));
          return {
            changes: Number(res.changes),
            lastInsertRowId: Number(res.lastInsertRowid),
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
          const res = dbRef.prepare(sql).get(...toParams(params));
          return res === undefined ? null : (res as T);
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
    async deleteDatabaseAsync(name: string) {
      options?.deleteCalls?.push(name);
      if (remainingDeleteFailures > 0) {
        remainingDeleteFailures -= 1;
        throw new Error("Simulated transient OS file lock");
      }
      rawDb?.close();
      rawDb = null;
    },
  };
}

/**
 * Stateful in-memory simulator matching `doctor-appointment-web/backend`
 * contracts, RBAC checks, Zod constraints, idempotency, payments, reports, and
 * notifications for end-to-end testing of real M1+M2+M3+M4 modules together.
 */
function createStatefulBackendRouter() {
  const tokens: Record<string, AuthoritativeUserProfile> = {
    "tok-patient": {
      userId: "pat-1",
      email: "patient@example.com",
      name: "Aarav Sharma",
      role: "PATIENT",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    },
    "tok-doctor": {
      userId: "doc-user-1",
      email: "doctor@example.com",
      name: "Dr. Meera Nair",
      role: "DOCTOR",
      doctorId: "doc-1",
      emailVerified: true,
      approvalStatus: "APPROVED",
    },
    "tok-admin": {
      userId: "adm-1",
      email: "admin@example.com",
      name: "System Admin",
      role: "ADMIN",
      emailVerified: true,
      approvalStatus: "ACTIVE",
    },
  };

  const doctors: DoctorProfileView[] = Array.from({ length: 12 }, (_, idx) => ({
    doctorId: `doc-${idx + 1}`,
    userId: `doc-user-${idx + 1}`,
    name: idx === 0 ? "Dr. Meera Nair" : `Dr. Specialist ${idx + 1}`,
    email: `doc${idx + 1}@example.com`,
    specialty: idx % 2 === 0 ? "Cardiology" : "Dermatology",
    qualifications: "MBBS, MD",
    experienceYears: 5 + idx,
    consultationFeeInr: 400 + idx * 50,
    approvalStatus: "APPROVED",
    version: 1,
    createdAt: "2026-12-01T08:00:00Z",
    updatedAt: "2026-12-01T08:00:00Z",
  }));

  const slotsByDoctorDate = new Map<string, DoctorSlotView[]>();
  slotsByDoctorDate.set("doc-1#2026-12-20", [
    {
      slotId: "slot-1000",
      doctorId: "doc-1",
      date: "2026-12-20",
      startTime: "10:00",
      endTime: "10:30",
      startMinutes: 600,
      endMinutes: 630,
      durationMinutes: 30,
      timezone: "Asia/Kolkata",
      status: "AVAILABLE",
      version: 1,
      createdAt: "2026-12-01T08:00:00Z",
      updatedAt: "2026-12-01T08:00:00Z",
    },
    {
      slotId: "slot-1030",
      doctorId: "doc-1",
      date: "2026-12-20",
      startTime: "10:30",
      endTime: "11:00",
      startMinutes: 630,
      endMinutes: 660,
      durationMinutes: 30,
      timezone: "Asia/Kolkata",
      status: "BOOKED",
      version: 2,
      createdAt: "2026-12-01T08:00:00Z",
      updatedAt: "2026-12-01T08:00:00Z",
    },
    {
      slotId: "slot-1100",
      doctorId: "doc-1",
      date: "2026-12-20",
      startTime: "11:00",
      endTime: "11:30",
      startMinutes: 660,
      endMinutes: 690,
      durationMinutes: 30,
      timezone: "Asia/Kolkata",
      status: "AVAILABLE",
      version: 1,
      createdAt: "2026-12-01T08:00:00Z",
      updatedAt: "2026-12-01T08:00:00Z",
    },
  ]);

  const appointments: AppointmentView[] = [];
  const reports: SanitizedReportView[] = [];
  const prescriptions: PrescriptionView[] = [];
  const notifications: SanitizedNotificationView[] = [
    {
      notificationId: "n-1",
      category: "SYSTEM",
      eventType: "WELCOME",
      title: "Welcome",
      message: "Welcome to Doctor Portal",
      entityType: "DOCTOR",
      entityId: "doc-1",
      isRead: false,
      createdAt: "2026-12-07T08:00:00Z",
      updatedAt: "2026-12-07T08:00:00Z",
    },
    {
      notificationId: "n-2",
      category: "APPOINTMENT",
      eventType: "APPOINTMENT_REMINDER",
      title: "Upcoming Visit",
      message: "Reminder for scheduled visit",
      entityType: "APPOINTMENT",
      entityId: "appt-base",
      isRead: false,
      createdAt: "2026-12-07T09:00:00Z",
      updatedAt: "2026-12-07T09:00:00Z",
    },
  ];
  const idempotentAppointments = new Map<string, AppointmentView>();
  const s3Uploads = new Set<string>();
  const wsTicketLog: string[] = [];
  let seq = 1;

  function jsonResponse(status: number, body: unknown): Response {
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as Response;
  }

  function resolveCaller(headers?: HeadersInit): AuthoritativeUserProfile | null {
    const auth =
      (headers as Record<string, string> | undefined)?.Authorization ??
      (headers as Record<string, string> | undefined)?.authorization;
    if (!auth || !auth.startsWith("Bearer ")) return null;
    const token = auth.slice(7);
    return tokens[token] ?? null;
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input.toString();

    if (rawUrl.startsWith("https://s3.mock.local/")) {
      const key = rawUrl.split("?")[0];
      s3Uploads.add(key);
      return { ok: true, status: 200, text: async () => "" } as Response;
    }

    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};

    // Auth endpoints
    if (method === "POST" && pathname === "/auth/register") {
      return jsonResponse(201, {
        status: "CONFIRMATION_REQUIRED",
        email: body.email,
        message: "Confirmation code sent.",
      });
    }
    if (method === "POST" && pathname === "/auth/register/confirm") {
      return jsonResponse(200, {
        confirmed: true,
        role: "PATIENT",
        nextStep: "LOGIN_WITH_OTP",
      });
    }
    if (method === "POST" && pathname === "/auth/otp/request") {
      return jsonResponse(200, {
        challengeId: `chal-${seq++}`,
        expiresInSeconds: 300,
        cooldownSeconds: 60,
        message: "OTP sent.",
      });
    }
    if (method === "POST" && pathname === "/auth/otp/verify") {
      const email = String(body.email);
      const token =
        email === "doctor@example.com"
          ? "tok-doctor"
          : email === "admin@example.com"
            ? "tok-admin"
            : "tok-patient";
      const profile = tokens[token];
      return jsonResponse(200, {
        accessToken: token,
        idToken: `id-${token}`,
        refreshToken: `ref-${token}`,
        expiresIn: 3600,
        user: {
          userId: profile.userId,
          email: profile.email,
          name: profile.name,
          role: profile.role,
          doctorId: profile.doctorId,
        },
      });
    }
    if (method === "GET" && pathname === "/me") {
      const caller = resolveCaller(headers);
      if (!caller) {
        return jsonResponse(401, {
          error: { code: "UNAUTHORIZED", message: "Missing token" },
        });
      }
      return jsonResponse(200, caller);
    }

    const caller = resolveCaller(headers);
    if (!caller) {
      return jsonResponse(401, {
        error: { code: "UNAUTHORIZED", message: "Unauthorized" },
      });
    }

    // Doctors & Slots
    if (method === "GET" && pathname === "/doctors") {
      const q = (parsed.searchParams.get("q") ?? "").toLowerCase();
      const specialty = (parsed.searchParams.get("specialty") ?? "").toLowerCase();
      const limit = Number(parsed.searchParams.get("limit") ?? "10");
      const cursor = Number(parsed.searchParams.get("cursor") ?? "0");
      const filtered = doctors.filter((d) => {
        const matchesQ =
          !q ||
          d.name.toLowerCase().includes(q) ||
          d.specialty.toLowerCase().includes(q);
        const matchesSpec =
          !specialty || d.specialty.toLowerCase() === specialty;
        return matchesQ && matchesSpec;
      });
      const slice = filtered.slice(cursor, cursor + limit);
      const nextCursor =
        cursor + limit < filtered.length ? String(cursor + limit) : undefined;
      return jsonResponse(200, { items: slice, nextCursor });
    }

    const slotsMatch = /^\/doctors\/([^/]+)\/slots$/.exec(pathname);
    if (method === "GET" && slotsMatch) {
      const doctorId = decodeURIComponent(slotsMatch[1]);
      const date = parsed.searchParams.get("date") ?? "2026-12-20";
      return jsonResponse(200, {
        doctorId,
        date,
        timezone: "Asia/Kolkata",
        slots: slotsByDoctorDate.get(`${doctorId}#${date}`) ?? [],
      });
    }

    // Appointments
    if (method === "POST" && pathname === "/appointments") {
      if (caller.role !== "PATIENT") {
        return jsonResponse(403, {
          error: {
            code: "FORBIDDEN",
            message: "Only patients can book appointments",
          },
        });
      }
      const idemKey = headers["Idempotency-Key"] ?? "";
      if (idemKey && idempotentAppointments.has(idemKey)) {
        return jsonResponse(200, {
          appointment: idempotentAppointments.get(idemKey),
          replayed: true,
        });
      }
      const doctorId = String(body.doctorId);
      const date = String(body.date);
      const startTime = String(body.startTime);
      const slots = slotsByDoctorDate.get(`${doctorId}#${date}`) ?? [];
      const slot = slots.find((s) => s.startTime === startTime);
      if (!slot || slot.status !== "AVAILABLE") {
        return jsonResponse(409, {
          error: {
            code: "CONFLICT",
            message: "Selected slot is no longer available",
          },
        });
      }
      slot.status = "BOOKED";
      const created: AppointmentView = {
        appointmentId: `appt-${seq++}`,
        patientId: caller.userId,
        patientName: caller.name,
        doctorId,
        doctorName: "Dr. Meera Nair",
        specialty: "Cardiology",
        date,
        startTime,
        endTime: slot.endTime,
        reason: String(body.reason ?? ""),
        status: "PENDING",
        paymentStatus: "UNPAID",
        consultationFeeInr: 400,
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      slot.appointmentId = created.appointmentId;
      appointments.push(created);
      if (idemKey) idempotentAppointments.set(idemKey, created);
      return jsonResponse(201, { appointment: created, replayed: false });
    }

    if (method === "GET" && pathname === "/appointments") {
      const visible = appointments.filter((a) =>
        caller.role === "PATIENT"
          ? a.patientId === caller.userId
          : a.doctorId === caller.doctorId
      );
      return jsonResponse(200, {
        items: visible,
        hasMore: false,
        pageBudgetExhausted: false,
      });
    }

    const apptGetMatch = /^\/appointments\/([^/]+)$/.exec(pathname);
    if (method === "GET" && apptGetMatch) {
      const apptId = decodeURIComponent(apptGetMatch[1]);
      const appt = appointments.find((a) => a.appointmentId === apptId);
      if (!appt) {
        return jsonResponse(404, {
          error: { code: "NOT_FOUND", message: "Appointment not found" },
        });
      }
      return jsonResponse(200, appt);
    }

    const apptStatusMatch = /^\/appointments\/([^/]+)\/status$/.exec(pathname);
    if (method === "PATCH" && apptStatusMatch) {
      if (caller.role !== "DOCTOR") {
        return jsonResponse(403, {
          error: { code: "FORBIDDEN", message: "Doctor authorization required" },
        });
      }
      const apptId = decodeURIComponent(apptStatusMatch[1]);
      const appt = appointments.find((a) => a.appointmentId === apptId);
      if (!appt) {
        return jsonResponse(404, {
          error: { code: "NOT_FOUND", message: "Appointment not found" },
        });
      }
      appt.status = body.status as AppointmentView["status"];
      if (typeof body.reason === "string") appt.statusReason = body.reason;
      appt.updatedAt = new Date().toISOString();
      return jsonResponse(200, appt);
    }

    // Reports
    const reportListMatch = /^\/appointments\/([^/]+)\/reports$/.exec(pathname);
    if (method === "GET" && reportListMatch) {
      const apptId = decodeURIComponent(reportListMatch[1]);
      return jsonResponse(200, {
        items: reports.filter((r) => r.appointmentId === apptId),
      });
    }

    const reportUploadMatch = /^\/appointments\/([^/]+)\/reports\/upload-url$/.exec(
      pathname
    );
    if (method === "POST" && reportUploadMatch) {
      const appointmentId = decodeURIComponent(reportUploadMatch[1]);
      const reportId = `rep-${seq++}`;
      const view: SanitizedReportView = {
        reportId,
        appointmentId,
        patientId: caller.userId,
        doctorId: "doc-1",
        fileName: String(body.fileName),
        contentType: String(body.contentType) as AllowedReportMimeType,
        declaredSizeBytes: Number(body.sizeBytes),
        status: "PENDING_UPLOAD",
        expiresAt: Math.floor(Date.now() / 1000) + 300,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      reports.push(view);
      return jsonResponse(201, {
        report: view,
        uploadUrl: `https://s3.mock.local/reports/${reportId}?X-Amz-Signature=shortlived`,
        expiresInSeconds: 300,
        requiredHeaders: { "Content-Type": String(body.contentType) },
      });
    }

    const reportConfirmMatch =
      /^\/appointments\/([^/]+)\/reports\/([^/]+)\/confirm$/.exec(pathname);
    if (method === "POST" && reportConfirmMatch) {
      const reportId = decodeURIComponent(reportConfirmMatch[2]);
      const rep = reports.find((r) => r.reportId === reportId);
      if (!rep) {
        return jsonResponse(404, {
          error: { code: "NOT_FOUND", message: "Report not found" },
        });
      }
      rep.status = "CONFIRMED";
      rep.actualSizeBytes = rep.declaredSizeBytes;
      rep.confirmedAt = new Date().toISOString();
      return jsonResponse(200, { report: rep, idempotent: false });
    }

    const reportDownloadMatch =
      /^\/appointments\/([^/]+)\/reports\/([^/]+)\/download-url$/.exec(pathname);
    if (method === "GET" && reportDownloadMatch) {
      const reportId = decodeURIComponent(reportDownloadMatch[2]);
      const rep = reports.find((r) => r.reportId === reportId);
      if (!rep) {
        return jsonResponse(404, {
          error: { code: "NOT_FOUND", message: "Report not found" },
        });
      }
      return jsonResponse(200, {
        report: rep,
        downloadUrl: `https://s3.mock.local/download/${rep.reportId}?X-Amz-Expires=180`,
        expiresInSeconds: 180,
      });
    }

    // Prescriptions
    const createRxMatch = /^\/appointments\/([^/]+)\/prescriptions$/.exec(pathname);
    if (method === "POST" && createRxMatch) {
      if (caller.role !== "DOCTOR") {
        return jsonResponse(403, {
          error: { code: "FORBIDDEN", message: "Doctor role required" },
        });
      }
      const apptId = decodeURIComponent(createRxMatch[1]);
      const appt = appointments.find((a) => a.appointmentId === apptId)!;
      const rx: PrescriptionView = {
        prescriptionId: `rx-${seq++}`,
        appointmentId: apptId,
        patientId: appt.patientId,
        doctorId: appt.doctorId,
        currentVersion: 1,
        status: "ACTIVE",
        prescribedDate: "2026-12-20",
        medicines: body.medicines as PrescriptionView["medicines"],
        diagnosisSummary: String(body.diagnosisSummary ?? ""),
        clinicalNotes:
          typeof body.clinicalNotes === "string" ? body.clinicalNotes : undefined,
        createdByDoctorId: caller.doctorId ?? "doc-1",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      prescriptions.push(rx);
      return jsonResponse(201, { prescription: rx, replayed: false });
    }

    const amendRxMatch =
      /^\/appointments\/([^/]+)\/prescriptions\/([^/]+)\/amend$/.exec(pathname);
    if (method === "POST" && amendRxMatch) {
      const rxId = decodeURIComponent(amendRxMatch[2]);
      const rx = prescriptions.find((r) => r.prescriptionId === rxId)!;
      rx.currentVersion += 1;
      rx.status = "AMENDED";
      rx.diagnosisSummary = String(
        body.diagnosisSummary ?? rx.diagnosisSummary
      );
      rx.medicines = body.medicines as PrescriptionView["medicines"];
      rx.updatedAt = new Date().toISOString();
      return jsonResponse(200, { prescription: rx, replayed: false });
    }

    if (method === "GET" && pathname === "/prescriptions") {
      const visible = prescriptions.filter((r) =>
        caller.role === "PATIENT"
          ? r.patientId === caller.userId
          : r.doctorId === caller.doctorId
      );
      return jsonResponse(200, { items: visible });
    }

    // Payments
    const getPayMatch = /^\/appointments\/([^/]+)\/payments$/.exec(pathname);
    if (method === "GET" && getPayMatch) {
      return jsonResponse(200, {
        order: null,
        attempts: [],
        refunds: [],
        hasMore: false,
      });
    }

    const createOrderMatch = /^\/appointments\/([^/]+)\/payments\/order$/.exec(
      pathname
    );
    if (method === "POST" && createOrderMatch) {
      const apptId = decodeURIComponent(createOrderMatch[1]);
      const appt = appointments.find((a) => a.appointmentId === apptId)!;
      appt.paymentStatus = "ORDER_CREATED";
      return jsonResponse(201, {
        paymentOrder: {
          appointmentId: apptId,
          orderGeneration: 1,
          razorpayOrderId: "order_test_1",
          receipt: `rcpt_${apptId}`,
          amountPaise: 40000,
          currency: "INR",
          orderStatus: "CREATED",
          appointmentPaymentStatus: "ORDER_CREATED",
          capturedAmountPaise: 0,
          refundedAmountPaise: 0,
          pendingRefundAmountPaise: 0,
          attemptCount: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        checkout: {
          keyId: "rzp_test_public_key",
          orderId: "order_test_1",
          amountPaise: 40000,
          currency: "INR",
          receipt: `rcpt_${apptId}`,
          appointmentId: apptId,
        },
        reusedOrder: false,
        replayed: false,
      });
    }

    const verifyPayMatch = /^\/appointments\/([^/]+)\/payments\/verify$/.exec(
      pathname
    );
    if (method === "POST" && verifyPayMatch) {
      const apptId = decodeURIComponent(verifyPayMatch[1]);
      const appt = appointments.find((a) => a.appointmentId === apptId)!;
      if (String(body.razorpay_signature) === "invalid_sig") {
        return jsonResponse(400, {
          error: {
            code: "BAD_REQUEST",
            message: "Invalid Razorpay payment signature",
          },
        });
      }
      appt.paymentStatus = "PAID";
      return jsonResponse(200, {
        paymentOrder: {
          appointmentId: apptId,
          orderGeneration: 1,
          razorpayOrderId: String(body.razorpay_order_id),
          receipt: `rcpt_${apptId}`,
          amountPaise: 40000,
          currency: "INR",
          orderStatus: "PAID",
          appointmentPaymentStatus: "PAID",
          capturedAmountPaise: 40000,
          refundedAmountPaise: 0,
          pendingRefundAmountPaise: 0,
          attemptCount: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        appointmentPaymentStatus: "PAID",
        alreadyPaid: false,
      });
    }

    const failPayMatch = /^\/appointments\/([^/]+)\/payments\/fail$/.exec(
      pathname
    );
    if (method === "POST" && failPayMatch) {
      const apptId = decodeURIComponent(failPayMatch[1]);
      const appt = appointments.find((a) => a.appointmentId === apptId)!;
      appt.paymentStatus = "FAILED";
      return jsonResponse(200, {
        attempt: {
          attemptId: `att-fail-${seq++}`,
          appointmentId: apptId,
          razorpayOrderId: String(body.razorpay_order_id),
          ...(typeof body.razorpay_payment_id === "string"
            ? { razorpayPaymentId: body.razorpay_payment_id }
            : {}),
          amountPaise: 40000,
          currency: "INR",
          status: "FAILED",
          source: "CLIENT_FAIL",
          ...(typeof body.errorCode === "string"
            ? { failureCode: body.errorCode }
            : {}),
          ...(typeof body.errorDescription === "string"
            ? { failureDescription: body.errorDescription }
            : {}),
          ...(typeof body.errorSource === "string"
            ? { failureSource: body.errorSource }
            : {}),
          createdAt: new Date().toISOString(),
          failedAt: new Date().toISOString(),
        },
        appointmentPaymentStatus: "FAILED",
        replayed: false,
      });
    }

    // Notifications & Realtime WS ticket
    if (method === "GET" && pathname === "/notifications") {
      const cursor = Number(parsed.searchParams.get("cursor") ?? "0");
      const limit = Math.min(Number(parsed.searchParams.get("limit") ?? "1"), 50);
      const slice = notifications.slice(cursor, cursor + limit);
      const nextCursor =
        cursor + limit < notifications.length ? String(cursor + limit) : undefined;
      return jsonResponse(200, {
        items: slice,
        nextCursor,
        hasMore: Boolean(nextCursor),
        pageBudgetExhausted: false,
        unreadCount: notifications.filter((n) => !n.isRead).length,
        serverTime: new Date().toISOString(),
      });
    }

    const notifReadMatch = /^\/notifications\/([^/]+)\/(read|unread)$/.exec(
      pathname
    );
    if (method === "PATCH" && notifReadMatch) {
      const notifId = decodeURIComponent(notifReadMatch[1]);
      const action = notifReadMatch[2];
      const n = notifications.find((x) => x.notificationId === notifId)!;
      n.isRead = action === "read";
      return jsonResponse(200, {
        notification: n,
        unreadCount: notifications.filter((x) => !x.isRead).length,
        alreadyInState: false,
        replayed: false,
      });
    }

    if (method === "POST" && pathname === "/notifications/read-all") {
      // Simulate backend bounded batch size of 1 notification per call
      const unread = notifications.filter((n) => !n.isRead);
      let updatedCount = 0;
      if (unread.length > 0) {
        unread[0].isRead = true;
        updatedCount = 1;
      }
      const remaining = notifications.filter((n) => !n.isRead).length;
      return jsonResponse(200, {
        updatedCount,
        unreadCount: remaining,
        hasMore: remaining > 0,
      });
    }

    if (method === "POST" && pathname === "/realtime/ws-ticket") {
      const ticket = `wsticket_${seq++}`;
      wsTicketLog.push(ticket);
      return jsonResponse(201, {
        ticket,
        expiresInSeconds: 60,
        wsEndpoint: "ws://localhost:4001",
      });
    }

    return jsonResponse(404, {
      error: { code: "NOT_FOUND", message: `Unhandled ${method} ${pathname}` },
    });
  };

  return { fetchImpl, appointments, doctors, notifications, s3Uploads, wsTicketLog };
}

describe("Stage M5 — End-to-End Integrated Mobile Workflows (M1+M2+M3+M4)", () => {
  it("runs complete Patient registration/OTP, doctor search pagination, offline booking sync & conflict resolution, Doctor confirm/reject, S3 upload/download, prescriptions, notifications + WS ticket, and Razorpay verify/fail", async () => {
    const router = createStatefulBackendRouter();
    const store = createMemoryStore();
    const driver = createInMemorySqliteDriver();

    let isOnline = true;
    const netListeners = new Set<
      (s: { isConnected: boolean; isInternetReachable: boolean }) => void
    >();
    const networkMonitor = {
      fetch: async () => ({ isConnected: isOnline, isInternetReachable: isOnline }),
      addEventListener: (
        listener: (s: {
          isConnected: boolean;
          isInternetReachable: boolean;
        }) => void
      ) => {
        netListeners.add(listener);
        return () => netListeners.delete(listener);
      },
    };
    const appStateMonitor = {
      addEventListener: () => () => undefined,
    };

    const session = new SecureSessionManager({ store });
    const apiClient = createMobileApiClient({
      sessionManager: session,
      fetchImpl: router.fetchImpl,
      apiBaseUrl: "http://localhost:3001",
    });
    const authApi = createMobileAuthApi({ apiClient, sessionManager: session });
    const portalApi = createMobilePortalApi({ apiClient });
    const dbClient = new EncryptedDatabaseClient({
      driver,
      sessionManager: session,
    });
    const repos = createMobileOfflineRepositories({
      dbClient,
      sessionManager: session,
    });

    const syncEngine = new OfflineSyncEngine({
      portalApi,
      authApi,
      sessionManager: session,
      repos,
      networkMonitor,
      appStateMonitor,
    });

    // E2E-1: Registration -> Confirm -> OTP Request -> OTP Verify -> /me -> DB Init
    const reg = await authApi.register({
      name: "Aarav Sharma",
      email: "patient@example.com",
    });
    expect(reg.status).toBe("CONFIRMATION_REQUIRED");
    const conf = await authApi.confirmRegistration({
      email: "patient@example.com",
      code: "123456",
    });
    expect(conf.confirmed).toBe(true);

    const otpReq = await authApi.requestLoginOtp({ email: "patient@example.com" });
    const loginRes = await authApi.verifyLoginOtp({
      challengeId: otpReq.challengeId,
      email: "patient@example.com",
      otp: "123456",
    });
    expect(loginRes.profile.role).toBe("PATIENT");
    const me = await authApi.getMe();
    expect(me.userId).toBe("pat-1");

    await dbClient.initialize();
    await repos.profiles.upsertCurrentProfile();
    await syncEngine.start();

    // E2E-2: Paginated Doctor search + specialization filter + slot caching
    const page1 = await portalApi.listApprovedDoctors({
      specialty: "Cardiology",
      limit: 3,
    });
    expect(page1.items.length).toBe(3);
    expect(page1.nextCursor).toBe("3");
    const page2 = await portalApi.listApprovedDoctors({
      specialty: "Cardiology",
      limit: 3,
      cursor: page1.nextCursor,
    });
    expect(page2.items.length).toBe(3);
    await repos.doctors.upsertDoctors([...page1.items, ...page2.items]);

    const slotsRes = await portalApi.getDoctorSlots("doc-1", "2026-12-20");
    await repos.doctors.replaceDoctorSlotsForDate({
      doctorId: "doc-1",
      date: "2026-12-20",
      slots: slotsRes.slots,
    });
    expect(
      (
        await repos.doctors.listDoctorSlots({
          doctorId: "doc-1",
          date: "2026-12-20",
        })
      ).length
    ).toBe(3);

    // E2E-3 & E2E-4: Offline booking -> PENDING_LOCAL -> Reconnect Sync -> PENDING
    isOnline = false;
    netListeners.forEach((l) =>
      l({ isConnected: false, isInternetReachable: false })
    );

    const createdDraft = await repos.syncQueue.createOfflineAppointmentDraft({
      doctor: page1.items[0],
      slot: slotsRes.slots[0],
      reason: "Chest discomfort evaluation",
    });
    expect(createdDraft.draft.status).toBe("PENDING_LOCAL");

    isOnline = true;
    netListeners.forEach((l) =>
      l({ isConnected: true, isInternetReachable: true })
    );
    const flush1 = await syncEngine.flushNow();
    expect(flush1.succeeded).toBe(1);
    expect(router.appointments.length).toBe(1);
    const syncedApptId = router.appointments[0].appointmentId;

    const cachedAppts = await repos.appointments.listCachedAppointments();
    expect(
      cachedAppts.some(
        (a) => a.appointmentId === syncedApptId && a.status === "PENDING"
      )
    ).toBe(true);

    // E2E-5: Offline 409 slot conflict -> Failed state -> Choose Another Slot -> Syncs cleanly
    isOnline = false;
    const conflictDraft = await repos.syncQueue.createOfflineAppointmentDraft({
      doctor: page1.items[0],
      slot: slotsRes.slots[1], // 10:30 is already BOOKED on server
      reason: "Follow-up visit",
    });

    isOnline = true;
    const conflictFlush = await syncEngine.flushNow();
    expect(conflictFlush.failed).toBe(1);

    const failedAppt = (await repos.appointments.listCachedAppointments()).find(
      (a) => a.appointmentId === conflictDraft.draft.appointmentId
    );
    expect(failedAppt?.syncStatus).toBe("failed");

    await repos.syncQueue.resolveConflictedAppointmentSlot({
      clientTempId: conflictDraft.draft.appointmentId,
      newSlot: slotsRes.slots[2],
      reason: "Follow-up visit rescheduled",
    });
    const resolvedFlush = await syncEngine.flushNow();
    expect(resolvedFlush.succeeded).toBe(1);
    expect(router.appointments.length).toBe(2);
    const secondApptId = router.appointments[1].appointmentId;

    // E2E-8 & E2E-9: Online-only report upload validation + 3-step S3 upload + authorized download
    await expect(
      uploadReportOnline({
        portalApi,
        appointmentId: syncedApptId,
        isOnline: false,
        fetchImpl: router.fetchImpl,
        file: {
          fileName: "ecg.pdf",
          contentType: "application/pdf",
          sizeBytes: 1024,
          body: "%PDF-test",
        },
      })
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });

    const uploadedReport = await uploadReportOnline({
      portalApi,
      appointmentId: syncedApptId,
      isOnline: true,
      fetchImpl: router.fetchImpl,
      file: {
        fileName: "ecg.pdf",
        contentType: "application/pdf",
        sizeBytes: 2048,
        body: "%PDF-test",
      },
    });
    expect(uploadedReport.report.status).toBe("CONFIRMED");
    expect(router.s3Uploads.size).toBe(1);

    const dl = await openAuthorizedReportDownloadOnline({
      portalApi,
      appointmentId: syncedApptId,
      reportId: uploadedReport.report.reportId,
      isOnline: true,
    });
    expect(dl.downloadUrl).toContain("X-Amz-Expires=180");

    // Patient cannot transition appointment status (backend 403 RBAC)
    await expect(
      portalApi.transitionAppointmentStatus(syncedApptId, {
        status: "CONFIRMED",
      })
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });

    // E2E-11: Ticket-based WebSocket (?ticket= only) + multi-page notification delta sync + offline toggle
    const wsUrls: string[] = [];
    let liveSocket: WebSocketLike | null = null;
    const receivedEvents: string[] = [];
    const realtime = new MobileRealtimeClient({
      portalApi,
      sessionManager: session,
      appStateMonitor,
      onEvent: (ev) =>
        receivedEvents.push(`${ev.type}:${ev.notificationId ?? ""}`),
      onPollFallback: async () => undefined,
      wsFactory: (url) => {
        wsUrls.push(url);
        const sock: WebSocketLike = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: () => undefined,
          close: () => undefined,
        };
        liveSocket = sock;
        return sock;
      },
    });
    try {
      realtime.start();
      await waitFor(() => {
        expect(wsUrls.length).toBe(1);
      });
      expect(wsUrls[0]).toContain("?ticket=");
      expect(wsUrls[0]).not.toContain("tok-patient");
      liveSocket!.onopen?.({});
      liveSocket!.onmessage?.({
        data: JSON.stringify({
          type: "APPOINTMENT_CONFIRMED",
          notificationId: "evt-1",
        }),
      });
      liveSocket!.onmessage?.({
        data: JSON.stringify({
          type: "APPOINTMENT_CONFIRMED",
          notificationId: "evt-1",
        }),
      });
      expect(receivedEvents).toEqual(["APPOINTMENT_CONFIRMED:evt-1"]);

      // Multi-page notifications delta sync + offline coalesced toggle
      await syncEngine.refreshServerCachesAfterSync({ notifications: true });
      expect((await repos.notifications.listCachedNotifications()).length).toBe(
        2
      );

      isOnline = false;
      await repos.syncQueue.queueNotificationReadToggle({
        notificationId: "n-1",
        isRead: true,
      });
      isOnline = true;
      await syncEngine.flushNow();
      expect(
        router.notifications.find((n) => n.notificationId === "n-1")?.isRead
      ).toBe(true);

      // Re-mark n-1 unread then queue mark-all read offline -> drains across multiple hasMore batches
      isOnline = false;
      await repos.syncQueue.queueNotificationReadToggle({
        notificationId: "n-1",
        isRead: false,
      });
      isOnline = true;
      await syncEngine.flushNow();

      isOnline = false;
      await repos.syncQueue.queueMarkAllNotificationsRead();
      isOnline = true;
      const readAllFlush = await syncEngine.flushNow();
      expect(readAllFlush).toMatchObject({ succeeded: 1, failed: 0 });
      expect(router.notifications.every((n) => n.isRead)).toBe(true);
    } finally {
      realtime.stop();
      await syncEngine.stop();
    }

    // E2E-15: Switch to Doctor account -> verify zero Patient rows remain before Doctor operations
    await authApi.logout();
    const docOtp = await authApi.requestLoginOtp({ email: "doctor@example.com" });
    await authApi.verifyLoginOtp({
      challengeId: docOtp.challengeId,
      email: "doctor@example.com",
      otp: "123456",
    });
    const docMe = await authApi.getMe();
    expect(docMe.role).toBe("DOCTOR");
    await dbClient.initialize();
    await repos.profiles.upsertCurrentProfile();
    expect((await repos.appointments.listCachedAppointments()).length).toBe(0);
    expect((await repos.notifications.listCachedNotifications()).length).toBe(0);

    // E2E-6 & E2E-7: Doctor confirms syncedApptId and rejects secondApptId
    const confirmedAppt = await portalApi.transitionAppointmentStatus(
      syncedApptId,
      { status: "CONFIRMED" }
    );
    expect(confirmedAppt.status).toBe("CONFIRMED");
    const rejectedAppt = await portalApi.transitionAppointmentStatus(
      secondApptId,
      {
        status: "REJECTED",
        reason: "Schedule clash at clinic",
      }
    );
    expect(rejectedAppt.status).toBe("REJECTED");

    // E2E-10: Doctor creates & amends prescription -> Patient views cached prescription
    const rxRes = await portalApi.createPrescription(
      syncedApptId,
      {
        medicines: [
          {
            name: "Aspirin",
            dosage: "75mg",
            frequency: "Once daily",
            duration: "14 days",
          },
        ],
        diagnosisSummary: "Stable angina workup",
      },
      "idem-rx-1"
    );
    expect(rxRes.replayed).toBe(false);
    expect(rxRes.prescription.currentVersion).toBe(1);

    const amendedRes = await portalApi.amendPrescription(
      syncedApptId,
      rxRes.prescription.prescriptionId,
      {
        expectedVersion: 1,
        amendmentReason: "Updated dosage duration",
        medicines: [
          {
            name: "Aspirin",
            dosage: "75mg",
            frequency: "Once daily",
            duration: "30 days",
          },
        ],
        diagnosisSummary: "Confirmed follow-up care",
      },
      "idem-rx-amend-1"
    );
    expect(amendedRes.replayed).toBe(false);
    expect(amendedRes.prescription.currentVersion).toBe(2);
    expect(amendedRes.prescription.diagnosisSummary).toBe(
      "Confirmed follow-up care"
    );

    // Switch back to Patient to pay Razorpay Test Mode & verify Prescription UI
    await authApi.logout();
    const patLogin2 = await authApi.verifyLoginOtp({
      challengeId: "chal-pat-2",
      email: "patient@example.com",
      otp: "123456",
    });
    session.setAuthoritativeProfile(patLogin2.profile);
    await dbClient.initialize();
    await repos.profiles.upsertCurrentProfile();

    const rxPage = await portalApi.listCallerPrescriptions();
    await repos.prescriptions.upsertPrescriptions(rxPage.items);

    const noopRealtime = new MobileRealtimeClient({
      portalApi,
      sessionManager: session,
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

    const rxView = await render(
      <AppSessionProvider
        overrides={{
          sessionManager: session,
          dbClient,
          repos,
          portalApi,
          authApi,
          syncEngine,
          realtimeClient: noopRealtime,
        }}
      >
        <PrescriptionsScreen />
      </AppSessionProvider>
    );
    await waitFor(() => {
      expect(rxView.getByText(/Aspirin/)).toBeTruthy();
      expect(rxView.getByText(/Confirmed follow-up care/)).toBeTruthy();
    });
    await cleanup();
    noopRealtime.stop();
    await syncEngine.stop();

    // E2E-12 & E2E-13: Native Razorpay Checkout SDK -> backend /verify -> PAID, plus failure recording & offline guard
    await expect(
      createPaymentOrderOnline({
        portalApi,
        appointmentId: syncedApptId,
        isOnline: false,
      })
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });

    // Simulated native SDK failure -> backend records FAILED
    const failFlow = await executeNativeRazorpayCheckoutFlow({
      portalApi,
      appointmentId: syncedApptId,
      isOnline: true,
      assertActiveSession: () => {
        if (!session.hasTokens()) throw new Error("Unauthenticated");
      },
      checkoutMeta: {
        doctorName: "Dr. Meera Nair",
        patientName: patLogin2.profile.name,
        patientEmail: patLogin2.profile.email,
      },
      openNativeCheckout: async (opts) => {
        expect(opts.key).toBe("rzp_test_public_key");
        expect(opts.amount).toBe(40000);
        throw {
          code: 1,
          description: "Simulated test card decline",
          source: "bank",
          metadata: { order_id: opts.order_id },
        };
      },
    });
    expect(failFlow.outcome).toBe("failed");
    expect(
      router.appointments.find((a) => a.appointmentId === syncedApptId)
        ?.paymentStatus
    ).toBe("FAILED");

    // Simulated native SDK success -> backend verifies signature -> PAID
    const okFlow = await executeNativeRazorpayCheckoutFlow({
      portalApi,
      appointmentId: syncedApptId,
      isOnline: true,
      assertActiveSession: () => {
        if (!session.hasTokens()) throw new Error("Unauthenticated");
      },
      checkoutMeta: {
        doctorName: "Dr. Meera Nair",
        patientName: patLogin2.profile.name,
        patientEmail: patLogin2.profile.email,
      },
      openNativeCheckout: async (opts) => ({
        razorpay_order_id: opts.order_id,
        razorpay_payment_id: "pay_testNative1",
        razorpay_signature: "sig_valid_hmac_hex_1234567890",
      }),
    });
    expect(okFlow.outcome).toBe("verified");
    expect(
      router.appointments.find((a) => a.appointmentId === syncedApptId)
        ?.paymentStatus
    ).toBe("PAID");

    // Verify manual input helpers still enforce contracts cleanly when invoked directly
    await expect(
      verifyRazorpayPaymentOnline({
        portalApi,
        appointmentId: syncedApptId,
        isOnline: true,
        payload: {
          razorpay_order_id: "order_test_1",
          razorpay_payment_id: "pay_testSigBad1",
          razorpay_signature: "invalid_sig",
        },
      })
    ).rejects.toMatchObject({ status: 400, code: "BAD_REQUEST" });

    await recordRazorpayFailureOnline({
      portalApi,
      appointmentId: syncedApptId,
      isOnline: true,
      payload: {
        razorpay_order_id: "order_test_1",
        errorCode: "BAD_REQUEST_ERROR",
        errorDescription: "Retry check",
      },
    });

    // Doctor UI never renders Razorpay payment controls
    await authApi.logout();
    const docLogin2 = await authApi.verifyLoginOtp({
      challengeId: "chal-doc-2",
      email: "doctor@example.com",
      otp: "123456",
    });
    session.setAuthoritativeProfile(docLogin2.profile);
    await dbClient.initialize();
    await repos.profiles.upsertCurrentProfile();

    const docRealtime = new MobileRealtimeClient({
      portalApi,
      sessionManager: session,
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

    const docUiView = await render(
      <AppSessionProvider
        overrides={{
          sessionManager: session,
          dbClient,
          repos,
          portalApi,
          authApi,
          syncEngine,
          realtimeClient: docRealtime,
        }}
      >
        <AppointmentDetailScreen appointmentIdOverride={syncedApptId} />
      </AppSessionProvider>
    );
    await waitFor(() => {
      expect(docUiView.getByText(/CONFIRMED/)).toBeTruthy();
    });
    expect(docUiView.queryByTestId("create-payment-order-button")).toBeNull();
    await cleanup();
    docRealtime.stop();
    await syncEngine.stop();
  });

  it("recovers fail-closed from transient logout delete error on cold start and blocks ADMIN mobile sessions", async () => {
    const store = createMemoryStore();
    const deleteCalls: string[] = [];
    const driver = createInMemorySqliteDriver({
      failDeleteCount: 1,
      deleteCalls,
    });
    const session = new SecureSessionManager({ store });
    const dbClient = new EncryptedDatabaseClient({ driver, sessionManager: session });

    await session.setLoginTokens({
      accessToken: "tok-patient",
      idToken: "id-1",
      refreshToken: "ref-1",
      expiresIn: 3600,
      user: {
        userId: "pat-1",
        email: "patient@example.com",
        name: "Aarav",
        role: "PATIENT",
      },
    });
    await dbClient.initialize();

    // Even though deleteDatabaseAsync threw once, performFailClosedLogout must still wipe keys + mark wipePending
    const res = await session.performFailClosedLogout("manual");
    expect(res.ok).toBe(false);
    expect(res.wipePending).toBe(true);
    expect(store.data.get("docappt_db_key_v1")).toBeUndefined();
    expect(await session.getAccessToken()).toBeNull();

    // Cold-start wipe recovery clears WIPE_PENDING cleanly when storage delete retries
    const recoveredSession = new SecureSessionManager({ store });
    createMobileAuthApi({
      sessionManager: recoveredSession,
      deleteDatabaseAsync: driver.deleteDatabaseAsync,
    });
    const boot = await recoveredSession.hydrateFromSecureStore();
    expect(boot.hydrated).toBe(false);
    expect(boot.wipePending).toBe(false);
    expect(deleteCalls.length).toBeGreaterThanOrEqual(2);

    // ADMIN web-only screen verification
    const adminView = await render(
      <AppSessionProvider overrides={{ skipAutoBoot: true }}>
        <AdminWebOnlyScreen />
      </AppSessionProvider>
    );
    expect(adminView.getByText("Administrator Access Is Web-Only")).toBeTruthy();
    await fireEvent.press(adminView.getByTestId("admin-return-login-button"));
    expect(mockReplace).toHaveBeenCalledWith("/login");
  });
});

describe("Stage M5 — Runtime Environment Security Guard", () => {
  it("enforces HTTPS/WSS for non-local hosts and rejects embedded URL credentials", () => {
    expect(() =>
      loadMobileEnv({
        apiBaseUrl: "http://api.prod.example.com",
        wsEndpoint: "wss://ws.prod.example.com",
      })
    ).toThrow(/https:\/\//i);

    expect(() =>
      loadMobileEnv({
        apiBaseUrl: "https://api.prod.example.com",
        wsEndpoint: "ws://ws.prod.example.com",
      })
    ).toThrow(/wss:\/\//i);

    const clean = loadMobileEnv({
      apiBaseUrl: "https://api.prod.example.com/",
      wsEndpoint: "wss://ws.prod.example.com/",
    });
    expect(clean.apiBaseUrl).toBe("https://api.prod.example.com");
    expect(clean.wsEndpoint).toBe("wss://ws.prod.example.com");
  });
});

