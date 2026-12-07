import {
  ApiClientError,
  getDefaultMobileApiClient,
  type MobileApiClient,
} from "@/services/api/apiClient";
import {
  createDefaultColdStartDbWipeHook,
  getDefaultMobileSessionManager,
  type LogoutCleanupResult,
  type SecureSessionManager,
} from "@/services/auth/secureSession";
import type {
  AccountRestrictionInfo,
  AuthoritativeUserProfile,
  ConfirmRegistrationRequest,
  ConfirmRegistrationResponse,
  DoctorRegisterRequest,
  OtpRequestPayload,
  OtpRequestResponse,
  OtpVerifyPayload,
  OtpVerifyResponse,
  RegisterRequest,
  RegisterResponse,
  ResendRegistrationRequest,
  ResendRegistrationResponse,
} from "@/types/api";

const SIX_DIGIT_RE = /^\d{6}$/;

function normalizeEmail(email: string): string {
  const cleaned = email.trim().toLowerCase();
  if (!cleaned || !cleaned.includes("@") || cleaned.length > 254) {
    throw new ApiClientError({
      status: 400,
      code: "BAD_REQUEST",
      message: "Valid email address is required",
    });
  }
  return cleaned;
}

export function parseAccountRestriction(
  err: unknown
): AccountRestrictionInfo | null {
  if (!(err instanceof ApiClientError) || err.status !== 403 || !err.details) {
    return null;
  }
  const reason = err.details.reason;
  const approvalStatus = err.details.approvalStatus;
  if (reason === "ACCOUNT_SUSPENDED" && approvalStatus === "SUSPENDED") {
    return {
      reason: "ACCOUNT_SUSPENDED",
      approvalStatus: "SUSPENDED",
      message: err.message || "Account is suspended.",
    };
  }
  if (
    reason === "DOCTOR_REJECTED" &&
    approvalStatus === "REJECTED"
  ) {
    return {
      reason: "DOCTOR_REJECTED",
      approvalStatus: "REJECTED",
      message: err.message || "Doctor registration was rejected by Admin.",
    };
  }
  if (
    reason === "DOCTOR_PENDING_APPROVAL" &&
    approvalStatus === "PENDING_APPROVAL"
  ) {
    return {
      reason: "DOCTOR_PENDING_APPROVAL",
      approvalStatus: "PENDING_APPROVAL",
      message: err.message || "Doctor account requires Admin approval.",
    };
  }
  if (reason === "ADMIN_WEB_ONLY") {
    return {
      reason: "ADMIN_WEB_ONLY",
      message:
        err.message ||
        "Administrator accounts must sign in on the Web Admin Portal.",
    };
  }
  return null;
}

export function createMobileAuthApi(deps?: {
  apiClient?: MobileApiClient;
  sessionManager?: SecureSessionManager;
  deleteDatabaseAsync?: (name: string) => Promise<void>;
}) {
  const api = deps?.apiClient ?? getDefaultMobileApiClient();
  const session = deps?.sessionManager ?? getDefaultMobileSessionManager();

  // Ensure cold-start WIPE_PENDING recovery can still delete the DB file even before
  // EncryptedDatabaseClient has been constructed.
  session.registerDefaultDatabaseWipeHook(
    createDefaultColdStartDbWipeHook(deps?.deleteDatabaseAsync)
  );

  async function enforceMobileProfileAuthority(
    profile: AuthoritativeUserProfile
  ): Promise<AuthoritativeUserProfile> {
    if (profile.role === "ADMIN") {
      await session.performFailClosedLogout("admin_web_only");
      throw new ApiClientError({
        status: 403,
        code: "FORBIDDEN",
        message:
          "Administrator accounts are managed on the Web Admin Portal. Please sign in on the web application.",
        details: {
          reason: "ADMIN_WEB_ONLY",
          webPortalRequired: true,
        },
      });
    }
    session.setAuthoritativeProfile(profile);
    return profile;
  }

function assertValidTextLength(
  value: string,
  label: string,
  min: number,
  max: number
): string {
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) {
    throw new ApiClientError({
      status: 400,
      code: "BAD_REQUEST",
      message: `${label} must be between ${min} and ${max} characters`,
    });
  }
  return trimmed;
}

  return {
    async register(input: RegisterRequest): Promise<RegisterResponse> {
      const name = assertValidTextLength(input.name, "Name", 2, 80);
      // Strictly send only { name, email }; backend enforces PATIENT role server-side.
      return api.post<RegisterResponse>(
        "/auth/register",
        {
          name,
          email: normalizeEmail(input.email),
        },
        { authRequired: false }
      );
    },

    async registerDoctor(input: DoctorRegisterRequest): Promise<RegisterResponse> {
      const name = assertValidTextLength(input.name, "Name", 2, 80);
      const specialty = assertValidTextLength(input.specialty, "Specialty", 2, 60);
      const qualifications = assertValidTextLength(
        input.qualifications,
        "Qualifications",
        2,
        120
      );
      if (
        !Number.isInteger(input.experienceYears) ||
        input.experienceYears < 0 ||
        input.experienceYears > 70
      ) {
        throw new ApiClientError({
          status: 400,
          code: "BAD_REQUEST",
          message: "Experience must be a whole number between 0 and 70 years",
        });
      }
      if (
        !Number.isInteger(input.consultationFeeInr) ||
        input.consultationFeeInr < 50 ||
        input.consultationFeeInr > 50000
      ) {
        throw new ApiClientError({
          status: 400,
          code: "BAD_REQUEST",
          message: "Consultation fee must be a whole number between 50 and 50000 INR",
        });
      }
      // Server creates doctor in PENDING_APPROVAL until Admin approves.
      return api.post<RegisterResponse>(
        "/auth/doctor/register",
        {
          name,
          email: normalizeEmail(input.email),
          specialty,
          qualifications,
          experienceYears: input.experienceYears,
          consultationFeeInr: input.consultationFeeInr,
        },
        { authRequired: false }
      );
    },

    async confirmRegistration(
      input: ConfirmRegistrationRequest
    ): Promise<ConfirmRegistrationResponse> {
      const code = input.code.trim();
      if (!SIX_DIGIT_RE.test(code)) {
        throw new ApiClientError({
          status: 400,
          code: "BAD_REQUEST",
          message: "Verification code must be 6 digits",
        });
      }
      return api.post<ConfirmRegistrationResponse>(
        "/auth/register/confirm",
        {
          email: normalizeEmail(input.email),
          code,
        },
        { authRequired: false }
      );
    },

    async resendRegistrationCode(
      input: ResendRegistrationRequest
    ): Promise<ResendRegistrationResponse> {
      return api.post<ResendRegistrationResponse>(
        "/auth/register/resend",
        { email: normalizeEmail(input.email) },
        { authRequired: false }
      );
    },

    async requestLoginOtp(
      input: OtpRequestPayload
    ): Promise<OtpRequestResponse> {
      return api.post<OtpRequestResponse>(
        "/auth/otp/request",
        { email: normalizeEmail(input.email) },
        { authRequired: false }
      );
    },

    async verifyLoginOtp(input: OtpVerifyPayload): Promise<{
      tokens: OtpVerifyResponse;
      profile: AuthoritativeUserProfile;
    }> {
      const challengeId = input.challengeId.trim();
      const otp = input.otp.trim();
      if (!challengeId) {
        throw new ApiClientError({
          status: 400,
          code: "BAD_REQUEST",
          message: "Missing OTP challengeId",
        });
      }
      if (!SIX_DIGIT_RE.test(otp)) {
        throw new ApiClientError({
          status: 400,
          code: "BAD_REQUEST",
          message: "OTP must be 6 digits",
        });
      }

      const verifyRes = await api.post<OtpVerifyResponse>(
        "/auth/otp/verify",
        {
          challengeId,
          email: normalizeEmail(input.email),
          otp,
        },
        { authRequired: false }
      );

      await session.setLoginTokens(verifyRes);

      try {
        // Hydrate authoritative role & approvalStatus from backend /me before continuing.
        const rawProfile = await api.get<AuthoritativeUserProfile>("/me");
        const profile = await enforceMobileProfileAuthority(rawProfile);
        return { tokens: verifyRes, profile };
      } catch (err) {
        const restriction = parseAccountRestriction(err);
        if (!restriction || restriction.reason !== "ADMIN_WEB_ONLY") {
          await session.performFailClosedLogout("unauthorized");
        }
        throw err;
      }
    },

    async getMe(): Promise<AuthoritativeUserProfile> {
      try {
        const rawProfile = await api.get<AuthoritativeUserProfile>("/me");
        return await enforceMobileProfileAuthority(rawProfile);
      } catch (err) {
        const restriction = parseAccountRestriction(err);
        if (restriction && restriction.reason !== "ADMIN_WEB_ONLY") {
          await session.performFailClosedLogout("unauthorized");
        }
        throw err;
      }
    },

    async hydrateSession(): Promise<AuthoritativeUserProfile | null> {
      const boot = await session.hydrateFromSecureStore();
      if (!boot.hydrated || boot.wipePending) {
        return null;
      }
      try {
        const rawProfile = await api.get<AuthoritativeUserProfile>("/me");
        return await enforceMobileProfileAuthority(rawProfile);
      } catch {
        await session.performFailClosedLogout("expired");
        return null;
      }
    },

    async logout(): Promise<LogoutCleanupResult> {
      return session.performFailClosedLogout("manual");
    },
  };
}

export type MobileAuthApi = ReturnType<typeof createMobileAuthApi>;
