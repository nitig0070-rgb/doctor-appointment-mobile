import {
  runAuthorizedReadTransaction,
  runAuthorizedWriteTransaction,
} from "@/database/accessControl";
import type { EncryptedDatabaseClient } from "@/database/client";
import type { SecureSessionManager } from "@/services/auth/secureSession";
import type { AuthoritativeUserProfile } from "@/types/api";

export interface CachedProfileRecord extends AuthoritativeUserProfile {
  cachedAt: string;
}

interface CachedProfileRow {
  owner_user_id: string;
  email: string;
  name: string;
  role: "PATIENT" | "DOCTOR";
  email_verified: number;
  approval_status: AuthoritativeUserProfile["approvalStatus"];
  doctor_id: string | null;
  cached_at: string;
}

function mapProfileRow(row: CachedProfileRow): CachedProfileRecord {
  return {
    userId: row.owner_user_id,
    email: row.email,
    name: row.name,
    role: row.role,
    emailVerified: row.email_verified === 1,
    approvalStatus: row.approval_status,
    ...(row.doctor_id ? { doctorId: row.doctor_id } : {}),
    cachedAt: row.cached_at,
  };
}

export function createProfileRepository(deps: {
  dbClient: EncryptedDatabaseClient;
  sessionManager: SecureSessionManager;
  nowIso?: () => string;
}) {
  return {
    async upsertCurrentProfile(): Promise<CachedProfileRecord> {
      return runAuthorizedWriteTransaction(deps, async ({ actor, now }) => ({
        ...actor.profile,
        cachedAt: now,
      }));
    },

    async getCurrentProfile(): Promise<CachedProfileRecord | null> {
      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const row = await txn.getFirstAsync<CachedProfileRow>(
          `SELECT
            owner_user_id,
            email,
            name,
            role,
            email_verified,
            approval_status,
            doctor_id,
            cached_at
          FROM cached_profiles
          WHERE owner_user_id = ?;`,
          [actor.userId]
        );
        return row ? mapProfileRow(row) : null;
      });
    },

    async clearCurrentUserCache(): Promise<void> {
      await runAuthorizedReadTransaction(
        deps,
        async ({ txn, actor }) => {
          await txn.runAsync(
            "DELETE FROM cached_profiles WHERE owner_user_id = ?;",
            [actor.userId]
          );
        },
        { purgeForeign: false }
      );
    },
  };
}

export type ProfileRepository = ReturnType<typeof createProfileRepository>;
