import type { EncryptedDatabaseClient } from "@/database/client";
import type { SqlQueryExecutor } from "@/database/migrations";
import type { SecureSessionManager } from "@/services/auth/secureSession";
import type { AuthoritativeUserProfile } from "@/types/api";

export type CacheAuthorizationErrorCode =
  | "WIPE_PENDING"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "ADMIN_WEB_ONLY";

export class CacheAuthorizationError extends Error {
  public readonly code: CacheAuthorizationErrorCode;

  constructor(code: CacheAuthorizationErrorCode, message: string) {
    super(message);
    this.name = "CacheAuthorizationError";
    this.code = code;
  }
}

export interface CacheActorContext {
  userId: string;
  role: "PATIENT" | "DOCTOR";
  doctorId?: string;
  profile: AuthoritativeUserProfile;
}

/**
 * Derives the active user identity and role strictly from the authoritative `/me` profile
 * held in SecureSessionManager memory (never from client-supplied parameters or disk hints).
 */
export function requireAuthorizedMobileActor(
  sessionManager: SecureSessionManager
): CacheActorContext {
  if (sessionManager.isWipePending()) {
    throw new CacheAuthorizationError(
      "WIPE_PENDING",
      "Local cache is locked while logout data wipe is pending."
    );
  }

  if (!sessionManager.hasTokens()) {
    throw new CacheAuthorizationError(
      "UNAUTHORIZED",
      "Active authenticated session is required for cache access."
    );
  }

  const profile = sessionManager.getAuthoritativeProfile();
  if (!profile || !profile.userId) {
    throw new CacheAuthorizationError(
      "UNAUTHORIZED",
      "Authoritative /me profile has not been verified for this session."
    );
  }

  if (!profile.emailVerified) {
    throw new CacheAuthorizationError(
      "FORBIDDEN",
      "Verified email is required before accessing local health cache."
    );
  }

  if (profile.approvalStatus === "SUSPENDED") {
    throw new CacheAuthorizationError(
      "FORBIDDEN",
      "Suspended accounts cannot access local cache."
    );
  }

  if (profile.role === "ADMIN") {
    throw new CacheAuthorizationError(
      "ADMIN_WEB_ONLY",
      "Administrator clinical/portal caches are disabled on mobile."
    );
  }

  if (profile.role === "DOCTOR") {
    if (profile.approvalStatus !== "APPROVED" || !profile.doctorId) {
      throw new CacheAuthorizationError(
        "FORBIDDEN",
        "Doctor account must be Admin-approved before accessing local cache."
      );
    }
    return {
      userId: profile.userId,
      role: "DOCTOR",
      doctorId: profile.doctorId,
      profile,
    };
  }

  return {
    userId: profile.userId,
    role: "PATIENT",
    profile,
  };
}

/**
 * Enforces single-account isolation inside the encrypted database:
 * deletes any residual rows belonging to a different user (triggering ON DELETE CASCADE)
 * and ensures the current authoritative user's profile row exists.
 */
export async function ensureOwnerProfileAndIsolateAccount(
  txn: SqlQueryExecutor,
  actor: CacheActorContext,
  cachedAtIso: string
): Promise<void> {
  await txn.runAsync(
    "DELETE FROM cached_profiles WHERE owner_user_id <> ?;",
    [actor.userId]
  );

  await txn.runAsync(
    `INSERT INTO cached_profiles (
      owner_user_id,
      email,
      name,
      role,
      email_verified,
      approval_status,
      doctor_id,
      cached_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner_user_id) DO UPDATE SET
      email = excluded.email,
      name = excluded.name,
      role = excluded.role,
      email_verified = excluded.email_verified,
      approval_status = excluded.approval_status,
      doctor_id = excluded.doctor_id,
      cached_at = excluded.cached_at;`,
    [
      actor.userId,
      actor.profile.email,
      actor.profile.name,
      actor.role,
      actor.profile.emailVerified ? 1 : 0,
      actor.profile.approvalStatus,
      actor.doctorId ?? null,
      cachedAtIso,
    ]
  );
}

/**
 * Prevents stale previous-account data from remaining readable after account switching.
 */
export async function purgeForeignAccountCacheIfPresent(
  txn: SqlQueryExecutor,
  actor: CacheActorContext
): Promise<void> {
  const foreignRow = await txn.getFirstAsync<{ owner_user_id: string }>(
    "SELECT owner_user_id FROM cached_profiles WHERE owner_user_id <> ? LIMIT 1;",
    [actor.userId]
  );
  if (foreignRow) {
    await txn.runAsync(
      "DELETE FROM cached_profiles WHERE owner_user_id <> ?;",
      [actor.userId]
    );
  }
}

export function assertSameActorContext(
  expected: CacheActorContext,
  current: CacheActorContext
): void {
  if (
    current.userId !== expected.userId ||
    current.role !== expected.role ||
    current.doctorId !== expected.doctorId
  ) {
    throw new CacheAuthorizationError(
      "UNAUTHORIZED",
      "Session changed while waiting for database lock; aborting stale operation."
    );
  }
}

export async function runAuthorizedWriteTransaction<T>(
  deps: {
    dbClient: EncryptedDatabaseClient;
    sessionManager: SecureSessionManager;
    nowIso?: () => string;
  },
  task: (ctx: {
    txn: SqlQueryExecutor;
    actor: CacheActorContext;
    now: string;
  }) => Promise<T>
): Promise<T> {
  const preActor = requireAuthorizedMobileActor(deps.sessionManager);
  const now = (deps.nowIso ?? (() => new Date().toISOString()))();

  return deps.dbClient.withExclusiveTransaction(async (txn) => {
    const actor = requireAuthorizedMobileActor(deps.sessionManager);
    assertSameActorContext(preActor, actor);
    await ensureOwnerProfileAndIsolateAccount(txn, actor, now);
    return task({ txn, actor, now });
  });
}

export async function runAuthorizedReadTransaction<T>(
  deps: {
    dbClient: EncryptedDatabaseClient;
    sessionManager: SecureSessionManager;
  },
  task: (ctx: {
    txn: SqlQueryExecutor;
    actor: CacheActorContext;
  }) => Promise<T>,
  options?: { purgeForeign?: boolean }
): Promise<T> {
  const preActor = requireAuthorizedMobileActor(deps.sessionManager);

  return deps.dbClient.withExclusiveTransaction(async (txn) => {
    const actor = requireAuthorizedMobileActor(deps.sessionManager);
    assertSameActorContext(preActor, actor);
    if (options?.purgeForeign !== false) {
      await purgeForeignAccountCacheIfPresent(txn, actor);
    }
    return task({ txn, actor });
  });
}

export function normalizePagination(options?: {
  limit?: number;
  offset?: number;
}): { limit: number; offset: number } {
  const rawLimit = options?.limit ?? 20;
  const rawOffset = options?.offset ?? 0;
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100)
    : 20;
  const offset = Number.isFinite(rawOffset)
    ? Math.max(Math.trunc(rawOffset), 0)
    : 0;
  return { limit, offset };
}
