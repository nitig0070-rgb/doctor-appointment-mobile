/// <reference types="jest" />

jest.mock("expo-secure-store", () => ({
  getItemAsync: jest.fn(async () => null),
  setItemAsync: jest.fn(async () => undefined),
  deleteItemAsync: jest.fn(async () => undefined),
}));

jest.mock("expo-crypto", () => ({
  getRandomBytesAsync: jest.fn(async (length: number) =>
    new Uint8Array(length).fill(0xab)
  ),
}));

jest.mock("expo-sqlite", () => ({
  openDatabaseAsync: jest.fn(),
  deleteDatabaseAsync: jest.fn(async () => undefined),
}));

import {
  loadMobileEnv,
  normalizeApiBaseUrl,
  normalizeWsEndpoint,
  resolveApiUrl,
} from "@/constants/env";
import {
  ApiClientError,
  createMobileApiClient,
  generateIdempotencyKey,
} from "@/services/api/apiClient";
import { createMobilePortalApi } from "@/services/api/portalApi";
import {
  createMobileAuthApi,
  parseAccountRestriction,
} from "@/services/auth/authApi";
import {
  SECURE_KEYS,
  SecureSessionManager,
  type SecureStoreAdapter,
} from "@/services/auth/secureSession";
import type { AuthoritativeUserProfile, LoginUserSnapshot } from "@/types/api";

const SAMPLE_LOGIN_USER: LoginUserSnapshot = {
  userId: "pat-1",
  email: "patient@example.com",
  name: "Patient One",
  role: "PATIENT",
};

function createMemorySecureStore(
  initial: Record<string, string> = {}
): SecureStoreAdapter & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    async getItemAsync(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    async setItemAsync(key: string, value: string) {
      data.set(key, value);
    },
    async deleteItemAsync(key: string) {
      data.delete(key);
    },
  };
}

function makeJsonResponse(status: number, body: unknown): Response {
  const serialized = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => serialized,
    headers: {
      get: () => "application/json",
    },
  } as unknown as Response;
}

describe("Stage M1 — Environment validation", () => {
  it("requires HTTPS/WSS for non-local URLs and strips trailing slashes", () => {
    expect(
      normalizeApiBaseUrl("https://api.example.com/prod/")
    ).toBe("https://api.example.com/prod");
    expect(
      normalizeWsEndpoint("wss://ws.example.com/prod///")
    ).toBe("wss://ws.example.com/prod");

    expect(() =>
      normalizeApiBaseUrl("http://api.example.com")
    ).toThrow(/https:\/\//i);
    expect(() =>
      normalizeWsEndpoint("ws://ws.example.com")
    ).toThrow(/wss:\/\//i);
  });

  it("permits HTTP/WS for local development hosts including 10.0.2.2", () => {
    expect(
      loadMobileEnv({
        apiBaseUrl: "http://localhost:3001/",
        wsEndpoint: "ws://10.0.2.2:3002/",
      })
    ).toEqual({
      apiBaseUrl: "http://localhost:3001",
      wsEndpoint: "ws://10.0.2.2:3002",
    });

    expect(normalizeApiBaseUrl("http://127.0.0.1:4000")).toBe(
      "http://127.0.0.1:4000"
    );
    expect(normalizeWsEndpoint("ws://[::1]:4001")).toBe("ws://[::1]:4001");
  });

  it("rejects embedded credentials and resolves API URLs safely", () => {
    expect(() =>
      normalizeApiBaseUrl("https://user:pass@api.example.com")
    ).toThrow(/credentials/i);
    expect(() =>
      normalizeWsEndpoint("wss://token@ws.example.com")
    ).toThrow(/credentials/i);

    expect(
      resolveApiUrl("https://api.example.com/prod", "/auth/otp/request")
    ).toBe("https://api.example.com/prod/auth/otp/request");
  });
});

describe("Stage M1 — SecureSessionManager", () => {
  it("stores tokens strictly in SecureStore without role hints, passwords, or OTPs", async () => {
    const store = createMemorySecureStore();
    const session = new SecureSessionManager({
      store,
      nowMs: () => 1_700_000_000_000,
    });

    await session.setLoginTokens({
      accessToken: "acc-1",
      idToken: "id-1",
      refreshToken: "ref-1",
      expiresIn: 3600,
      user: SAMPLE_LOGIN_USER,
    });

    expect(store.data.get(SECURE_KEYS.ACCESS_TOKEN)).toBe("acc-1");
    expect(store.data.get(SECURE_KEYS.ID_TOKEN)).toBe("id-1");
    expect(store.data.get(SECURE_KEYS.REFRESH_TOKEN)).toBe("ref-1");
    expect(store.data.get(SECURE_KEYS.EXPIRES_AT_MS)).toBe(
      String(1_700_000_000_000 + 3600 * 1000)
    );
    expect(Array.from(store.data.keys()).sort()).toEqual([
      SECURE_KEYS.ACCESS_TOKEN,
      SECURE_KEYS.EXPIRES_AT_MS,
      SECURE_KEYS.ID_TOKEN,
      SECURE_KEYS.REFRESH_TOKEN,
    ]);
    expect(session.getAuthoritativeProfile()).toBeNull();
  });

  it("provisions and persists a 256-bit SQLCipher encryption key in SecureStore", async () => {
    const store = createMemorySecureStore();
    const session = new SecureSessionManager({ store });

    const key1 = await session.getOrCreateDbEncryptionKey();
    const key2 = await session.getOrCreateDbEncryptionKey();

    expect(key1).toMatch(/^[0-9a-f]{64}$/);
    expect(key2).toBe(key1);
    expect(store.data.get(SECURE_KEYS.DB_ENCRYPTION_KEY)).toBe(key1);
  });

  it("deduplicates concurrent token refreshes and preserves existing refreshToken", async () => {
    const store = createMemorySecureStore();
    const now = 1_700_000_000_000;
    const session = new SecureSessionManager({
      store,
      nowMs: () => now,
    });

    await session.setLoginTokens({
      accessToken: "acc-old",
      idToken: "id-old",
      refreshToken: "ref-keep",
      expiresIn: 60,
      user: SAMPLE_LOGIN_USER,
    });

    let resolveRefresh!: (val: {
      accessToken: string;
      idToken: string;
      expiresIn: number;
    }) => void;
    const refreshHandler = jest.fn(
      () =>
        new Promise<{
          accessToken: string;
          idToken: string;
          expiresIn: number;
        }>((resolve) => {
          resolveRefresh = resolve;
        })
    );
    session.setRefreshHandler(refreshHandler);

    const p1 = session.getValidAccessToken();
    const p2 = session.getValidAccessToken();
    expect(refreshHandler).toHaveBeenCalledTimes(1);
    expect(refreshHandler).toHaveBeenCalledWith("ref-keep");

    resolveRefresh({
      accessToken: "acc-new",
      idToken: "id-new",
      expiresIn: 1800,
    });

    await expect(Promise.all([p1, p2])).resolves.toEqual([
      "acc-new",
      "acc-new",
    ]);
    expect(store.data.get(SECURE_KEYS.REFRESH_TOKEN)).toBe("ref-keep");
    expect(store.data.get(SECURE_KEYS.ACCESS_TOKEN)).toBe("acc-new");
  });

  it("prevents an in-flight refresh from resurrecting a session after logout", async () => {
    const store = createMemorySecureStore();
    const session = new SecureSessionManager({ store });
    await session.setLoginTokens({
      accessToken: "acc-old",
      idToken: "id-old",
      refreshToken: "ref-1",
      expiresIn: 60,
      user: SAMPLE_LOGIN_USER,
    });

    let resolveRefresh!: (val: {
      accessToken: string;
      idToken: string;
      expiresIn: number;
    }) => void;
    session.setRefreshHandler(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        })
    );

    const refreshPromise = session.refreshAccessToken();
    await session.performFailClosedLogout("manual");

    resolveRefresh({
      accessToken: "acc-zombie",
      idToken: "id-zombie",
      expiresIn: 3600,
    });

    await expect(refreshPromise).rejects.toThrow(/Session ended/i);
    expect(session.hasTokens()).toBe(false);
    expect(store.data.get(SECURE_KEYS.ACCESS_TOKEN)).toBeUndefined();
  });

  it("executes fail-closed logout: deletes credentials and locks DB/hydration when wipe fails until retry succeeds", async () => {
    const store = createMemorySecureStore();
    const session = new SecureSessionManager({ store });
    await session.setLoginTokens({
      accessToken: "acc-1",
      idToken: "id-1",
      refreshToken: "ref-1",
      expiresIn: 3600,
      user: SAMPLE_LOGIN_USER,
    });
    await session.getOrCreateDbEncryptionKey();

    let shouldFailWipe = true;
    const callOrder: string[] = [];
    session.registerCleanupHooks({
      pauseRealtimeAndSync: async () => {
        callOrder.push("pause");
      },
      wipeEncryptedLocalData: async () => {
        callOrder.push("wipe");
        if (shouldFailWipe) {
          throw new Error("SQLCipher locked");
        }
      },
    });

    const failedResult = await session.performFailClosedLogout("manual");
    expect(failedResult.ok).toBe(false);
    expect(failedResult.wipePending).toBe(true);
    expect(callOrder).toEqual(["pause", "wipe"]);

    // Tokens and DB key must still be erased even though local DB wipe failed
    expect(store.data.get(SECURE_KEYS.ACCESS_TOKEN)).toBeUndefined();
    expect(store.data.get(SECURE_KEYS.REFRESH_TOKEN)).toBeUndefined();
    expect(store.data.get(SECURE_KEYS.DB_ENCRYPTION_KEY)).toBeUndefined();
    expect(store.data.get(SECURE_KEYS.WIPE_PENDING)).toBe("true");

    await expect(session.getOrCreateDbEncryptionKey()).rejects.toThrow(
      /wipe completes/i
    );
    await expect(session.hydrateFromSecureStore()).resolves.toEqual({
      hydrated: false,
      wipePending: true,
    });

    // Now simulate recovery on subsequent launch
    shouldFailWipe = false;
    const recovered = await session.hydrateFromSecureStore();
    expect(recovered).toEqual({ hydrated: false, wipePending: false });
    expect(store.data.get(SECURE_KEYS.WIPE_PENDING)).toBeUndefined();
  });
});

describe("Stage M1 — MobileApiClient", () => {
  it("supports GET/POST/PATCH/DELETE, attaches Bearer auth and validates Idempotency-Key", async () => {
    const store = createMemorySecureStore();
    const session = new SecureSessionManager({
      store,
      nowMs: () => 1_700_000_000_000,
    });
    await session.setLoginTokens({
      accessToken: "acc-valid",
      idToken: "id-valid",
      refreshToken: "ref-valid",
      expiresIn: 3600,
      user: SAMPLE_LOGIN_USER,
    });

    const fetchMock = jest.fn(
      async (_url: RequestInfo | URL, _init?: RequestInit) =>
        makeJsonResponse(200, { ok: true })
    );
    const client = createMobileApiClient({
      apiBaseUrl: "https://api.example.com/v1",
      sessionManager: session,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const idemKey = generateIdempotencyKey("appt");
    await client.get("/appointments", { status: "CONFIRMED", limit: 20 });
    await client.post(
      "/appointments",
      { doctorId: "doc-1", date: "2026-12-10", slotStart: "09:00" },
      { idempotencyKey: idemKey }
    );
    await client.patch("/me", { name: "Patient Updated" });
    await client.delete("/appointments/appt-1");

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://api.example.com/v1/appointments?status=CONFIRMED&limit=20"
    );
    const postInit = fetchMock.mock.calls[1][1] as RequestInit;
    expect((postInit.headers as Record<string, string>)["Idempotency-Key"]).toBe(
      idemKey
    );
    expect((postInit.headers as Record<string, string>).Authorization).toBe(
      "Bearer acc-valid"
    );

    await expect(
      client.post("/appointments", {}, { idempotencyKey: "bad" })
    ).rejects.toMatchObject({
      status: 400,
      code: "BAD_REQUEST",
    });
  });

  it("performs one controlled refresh and retry on 401, then fails closed if second attempt returns 401", async () => {
    const store = createMemorySecureStore();
    const session = new SecureSessionManager({
      store,
      nowMs: () => 1_700_000_000_000,
    });
    await session.setLoginTokens({
      accessToken: "acc-1",
      idToken: "id-1",
      refreshToken: "ref-1",
      expiresIn: 3600,
      user: SAMPLE_LOGIN_USER,
    });

    let callCount = 0;
    const fetchMock = jest.fn(async (url: RequestInfo | URL) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/auth/refresh")) {
        return makeJsonResponse(200, {
          accessToken: "acc-2",
          idToken: "id-2",
          expiresIn: 3600,
        });
      }
      callCount += 1;
      if (callCount === 1) {
        return makeJsonResponse(401, {
          error: { code: "UNAUTHORIZED", message: "Expired" },
        });
      }
      return makeJsonResponse(200, { userId: "pat-1" });
    });

    const client = createMobileApiClient({
      apiBaseUrl: "https://api.example.com",
      sessionManager: session,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await expect(client.get("/me")).resolves.toEqual({ userId: "pat-1" });
    expect(session.getAccessToken()).toBe("acc-2");

    // Second scenario: retried request also returns 401 -> fail-closed logout
    const always401Fetch = jest.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith("/auth/refresh")) {
        return makeJsonResponse(200, {
          accessToken: "acc-3",
          idToken: "id-3",
          expiresIn: 3600,
        });
      }
      return makeJsonResponse(401, {
        error: { code: "UNAUTHORIZED", message: "Revoked" },
      });
    });

    const failingClient = createMobileApiClient({
      apiBaseUrl: "https://api.example.com",
      sessionManager: session,
      fetchImpl: always401Fetch as unknown as typeof fetch,
    });

    await expect(failingClient.get("/me")).rejects.toMatchObject({
      status: 401,
      code: "UNAUTHORIZED",
    });
    expect(session.hasTokens()).toBe(false);
    expect(store.data.get(SECURE_KEYS.ACCESS_TOKEN)).toBeUndefined();
  });

  it("normalizes aborted requests into TIMEOUT errors", async () => {
    const abortingFetch = jest.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("Aborted"));
          });
        })
    );

    const client = createMobileApiClient({
      apiBaseUrl: "https://api.example.com",
      sessionManager: new SecureSessionManager({
        store: createMemorySecureStore(),
      }),
      fetchImpl: abortingFetch as unknown as typeof fetch,
    });

    await expect(
      client.get("/health", undefined, { authRequired: false, timeoutMs: 15 })
    ).rejects.toMatchObject({
      status: 408,
      code: "TIMEOUT",
      isTimeout: true,
    });
  });
});

describe("Stage M1 — MobileAuthApi contracts & authorization", () => {
  it("registers strictly with { name, email } and runs confirm/resend/OTP flow backed by /me", async () => {
    const store = createMemorySecureStore();
    const session = new SecureSessionManager({
      store,
      nowMs: () => 1_700_000_000_000,
    });

    const requests: Array<{ url: string; body?: unknown }> = [];
    const profile: AuthoritativeUserProfile = {
      userId: "pat-1",
      email: "patient@example.com",
      name: "Patient One",
      role: "PATIENT",
      approvalStatus: "ACTIVE",
      emailVerified: true,
    };

    const fetchMock = jest.fn(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = String(url);
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url: urlStr, body });

        if (urlStr.endsWith("/auth/register")) {
          return makeJsonResponse(201, {
            status: "CONFIRMATION_REQUIRED",
            email: "patient@example.com",
            message: "Verification code sent",
          });
        }
        if (urlStr.endsWith("/auth/register/confirm")) {
          return makeJsonResponse(200, {
            confirmed: true,
            role: "PATIENT",
            nextStep: "LOGIN_WITH_OTP",
          });
        }
        if (urlStr.endsWith("/auth/register/resend")) {
          return makeJsonResponse(200, {
            cooldownSeconds: 60,
            message: "Verification code resent",
          });
        }
        if (urlStr.endsWith("/auth/otp/request")) {
          return makeJsonResponse(200, {
            challengeId: "chal-1",
            expiresInSeconds: 300,
            cooldownSeconds: 60,
            message: "OTP sent",
          });
        }
        if (urlStr.endsWith("/auth/otp/verify")) {
          return makeJsonResponse(200, {
            accessToken: "acc-pat",
            idToken: "id-pat",
            refreshToken: "ref-pat",
            expiresIn: 3600,
            user: SAMPLE_LOGIN_USER,
          });
        }
        if (urlStr.endsWith("/me")) {
          return makeJsonResponse(200, profile);
        }
        return makeJsonResponse(404, {});
      }
    );

    const apiClient = createMobileApiClient({
      apiBaseUrl: "https://api.example.com",
      sessionManager: session,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const authApi = createMobileAuthApi({
      apiClient,
      sessionManager: session,
    });

    await authApi.register({
      name: "  Patient One  ",
      email: "  Patient@Example.com ",
    });
    expect(requests[0].body).toEqual({
      name: "Patient One",
      email: "patient@example.com",
    });

    await authApi.confirmRegistration({
      email: "patient@example.com",
      code: "123456",
    });
    await authApi.resendRegistrationCode({ email: "patient@example.com" });
    const otpReq = await authApi.requestLoginOtp({
      email: "patient@example.com",
    });
    expect(otpReq.challengeId).toBe("chal-1");

    const loginRes = await authApi.verifyLoginOtp({
      challengeId: otpReq.challengeId,
      email: "patient@example.com",
      otp: "654321",
    });

    expect(loginRes.profile.role).toBe("PATIENT");
    expect(session.getAuthoritativeProfile()).toEqual(profile);
    // OTP must never be persisted to SecureStore
    expect(Array.from(store.data.values())).not.toContain("654321");
  });

  it("handles DOCTOR_PENDING_APPROVAL and ACCOUNT_SUSPENDED 403 restrictions by wiping tokens", async () => {
    for (const scenario of [
      {
        reason: "DOCTOR_PENDING_APPROVAL",
        approvalStatus: "PENDING_APPROVAL",
        message: "Doctor account is awaiting admin approval.",
      },
      {
        reason: "ACCOUNT_SUSPENDED",
        approvalStatus: "SUSPENDED",
        message: "Your account has been suspended.",
      },
      {
        reason: "DOCTOR_REJECTED",
        approvalStatus: "REJECTED",
        message: "Doctor application was rejected by Admin.",
      },
    ]) {
      const store = createMemorySecureStore();
      const session = new SecureSessionManager({
        store,
        nowMs: () => 1_700_000_000_000,
      });

      const fetchMock = jest.fn(async (url: RequestInfo | URL) => {
        if (String(url).endsWith("/auth/otp/verify")) {
          return makeJsonResponse(200, {
            accessToken: "acc-doc",
            idToken: "id-doc",
            refreshToken: "ref-doc",
            expiresIn: 3600,
            user: SAMPLE_LOGIN_USER,
          });
        }
        return makeJsonResponse(403, {
          error: {
            code: "FORBIDDEN",
            message: scenario.message,
            details: {
              reason: scenario.reason,
              approvalStatus: scenario.approvalStatus,
            },
          },
        });
      });

      const apiClient = createMobileApiClient({
        apiBaseUrl: "https://api.example.com",
        sessionManager: session,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      const authApi = createMobileAuthApi({
        apiClient,
        sessionManager: session,
      });

      let caught: unknown;
      try {
        await authApi.verifyLoginOtp({
          challengeId: "chal-1",
          email: "user@example.com",
          otp: "111222",
        });
      } catch (err) {
        caught = err;
      }

      expect(parseAccountRestriction(caught)).toEqual({
        reason: scenario.reason,
        approvalStatus: scenario.approvalStatus,
        message: scenario.message,
      });
      expect(session.hasTokens()).toBe(false);
      expect(store.data.get(SECURE_KEYS.ACCESS_TOKEN)).toBeUndefined();
    }
  });

  it("rejects ADMIN role on mobile with ADMIN_WEB_ONLY and fails closed", async () => {
    const store = createMemorySecureStore();
    const session = new SecureSessionManager({
      store,
      nowMs: () => 1_700_000_000_000,
    });

    const fetchMock = jest.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith("/auth/otp/verify")) {
        return makeJsonResponse(200, {
          accessToken: "acc-admin",
          idToken: "id-admin",
          refreshToken: "ref-admin",
          expiresIn: 3600,
          user: {
            ...SAMPLE_LOGIN_USER,
            role: "ADMIN",
          },
        });
      }
      return makeJsonResponse(200, {
        userId: "admin-1",
        email: "admin@example.com",
        name: "Platform Admin",
        role: "ADMIN",
        approvalStatus: "ACTIVE",
        emailVerified: true,
      } satisfies AuthoritativeUserProfile);
    });

    const apiClient = createMobileApiClient({
      apiBaseUrl: "https://api.example.com",
      sessionManager: session,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const authApi = createMobileAuthApi({
      apiClient,
      sessionManager: session,
    });

    let caught: unknown;
    try {
      await authApi.verifyLoginOtp({
        challengeId: "chal-admin",
        email: "admin@example.com",
        otp: "999888",
      });
    } catch (err) {
      caught = err;
    }

    expect(parseAccountRestriction(caught)).toMatchObject({
      reason: "ADMIN_WEB_ONLY",
    });
    expect(session.hasTokens()).toBe(false);
    expect(session.getAuthoritativeProfile()).toBeNull();
    expect(store.data.get(SECURE_KEYS.ACCESS_TOKEN)).toBeUndefined();
  });

  it("calls doctor profile GET/PATCH and authorized patients endpoints cleanly through portalApi", async () => {
    const store = createMemorySecureStore();
    const session = new SecureSessionManager({
      store,
      nowMs: () => 1_700_000_000_000,
    });
    await session.setLoginTokens({
      accessToken: "acc-doc",
      idToken: "id-doc",
      refreshToken: "ref-doc",
      expiresIn: 3600,
      user: {
        userId: "doc-u1",
        email: "doc@clinic.com",
        name: "Dr. Nair",
        role: "DOCTOR",
        doctorId: "doc-1",
      },
    });

    const recordedCalls: Array<{ url: string; method: string; body?: unknown }> =
      [];
    const fetchMock = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = String(url);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      recordedCalls.push({ url: urlStr, method, body });

      if (urlStr.endsWith("/doctor/profile")) {
        return makeJsonResponse(200, {
          doctor: {
            doctorId: "doc-1",
            userId: "doc-u1",
            name: (body as { name?: string } | undefined)?.name ?? "Dr. Nair",
            email: "doc@clinic.com",
            specialty: "Cardiology",
            qualifications: "MBBS, DM",
            experienceYears: 10,
            consultationFeeInr: 900,
            approvalStatus: "APPROVED",
            version: 1,
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: "2026-12-01T00:00:00Z",
          },
        });
      }
      if (urlStr.includes("/doctor/patients")) {
        return makeJsonResponse(200, {
          items: [
            {
              patientId: "pat-1",
              patientName: "Asha Verma",
              appointmentCount: 2,
              latestAppointmentId: "appt-1",
              latestAppointmentDate: "2026-12-10",
              latestStartTime: "10:00",
              latestStatus: "CONFIRMED",
            },
          ],
          hasMore: false,
        });
      }
      return makeJsonResponse(404, { error: { code: "NOT_FOUND", message: "Not found" } });
    });

    const apiClient = createMobileApiClient({
      apiBaseUrl: "https://api.example.com",
      sessionManager: session,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const portalApi = createMobilePortalApi({ apiClient });

    const prof = await portalApi.getDoctorProfile();
    expect(prof.doctor.doctorId).toBe("doc-1");

    const updated = await portalApi.updateDoctorProfile({
      name: "Dr. Meera Nair",
      specialty: "Cardiology",
      qualifications: "MBBS, DM",
      experienceYears: 10,
      consultationFeeInr: 900,
    });
    expect(updated.doctor.name).toBe("Dr. Meera Nair");

    const patients = await portalApi.listDoctorPatients({ q: "Asha" });
    expect(patients.items).toHaveLength(1);
    expect(patients.items[0].patientId).toBe("pat-1");
    expect(recordedCalls.some((c) => c.method === "PATCH" && c.url.endsWith("/doctor/profile"))).toBe(true);
    expect(recordedCalls.some((c) => c.method === "GET" && c.url.includes("/doctor/patients"))).toBe(true);
  });
});
