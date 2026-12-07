import {
  runAuthorizedReadTransaction,
  runAuthorizedWriteTransaction,
} from "@/database/accessControl";
import type { EncryptedDatabaseClient } from "@/database/client";
import type { SecureSessionManager } from "@/services/auth/secureSession";

export type SyncEntityKey =
  | "doctors"
  | "doctor_slots"
  | "appointments"
  | "prescriptions"
  | "notifications";

export interface SyncMetadataRecord {
  entityKey: string;
  cursor?: string;
  lastSyncedAt?: string;
  lastSince?: string;
  unreadCount?: number;
  extra?: Record<string, unknown>;
  updatedAt: string;
}

interface SyncMetadataRow {
  owner_user_id: string;
  entity_key: string;
  cursor: string | null;
  last_synced_at: string | null;
  last_since: string | null;
  unread_count: number | null;
  extra_json: string | null;
  updated_at: string;
}

function parseExtraJson(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function mapSyncMetadataRow(row: SyncMetadataRow): SyncMetadataRecord {
  const extra = parseExtraJson(row.extra_json);
  return {
    entityKey: row.entity_key,
    ...(row.cursor !== null ? { cursor: row.cursor } : {}),
    ...(row.last_synced_at !== null
      ? { lastSyncedAt: row.last_synced_at }
      : {}),
    ...(row.last_since !== null ? { lastSince: row.last_since } : {}),
    ...(row.unread_count !== null ? { unreadCount: row.unread_count } : {}),
    ...(extra ? { extra } : {}),
    updatedAt: row.updated_at,
  };
}

export function createSyncMetadataRepository(deps: {
  dbClient: EncryptedDatabaseClient;
  sessionManager: SecureSessionManager;
  nowIso?: () => string;
}) {
  return {
    async upsertMetadata(input: {
      entityKey: SyncEntityKey | string;
      cursor?: string | null;
      lastSyncedAt?: string | null;
      lastSince?: string | null;
      unreadCount?: number | null;
      extra?: Record<string, unknown> | null;
    }): Promise<SyncMetadataRecord> {
      return runAuthorizedWriteTransaction(deps, async ({ txn, actor, now }) => {
        await txn.runAsync(
          `INSERT INTO sync_metadata (
            owner_user_id,
            entity_key,
            cursor,
            last_synced_at,
            last_since,
            unread_count,
            extra_json,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(owner_user_id, entity_key) DO UPDATE SET
            cursor = excluded.cursor,
            last_synced_at = excluded.last_synced_at,
            last_since = excluded.last_since,
            unread_count = excluded.unread_count,
            extra_json = excluded.extra_json,
            updated_at = excluded.updated_at;`,
          [
            actor.userId,
            input.entityKey,
            input.cursor ?? null,
            input.lastSyncedAt ?? null,
            input.lastSince ?? null,
            input.unreadCount ?? null,
            input.extra ? JSON.stringify(input.extra) : null,
            now,
          ]
        );

        return {
          entityKey: input.entityKey,
          ...(input.cursor ? { cursor: input.cursor } : {}),
          ...(input.lastSyncedAt ? { lastSyncedAt: input.lastSyncedAt } : {}),
          ...(input.lastSince ? { lastSince: input.lastSince } : {}),
          ...(typeof input.unreadCount === "number"
            ? { unreadCount: input.unreadCount }
            : {}),
          ...(input.extra ? { extra: input.extra } : {}),
          updatedAt: now,
        };
      });
    },

    async getMetadata(
      entityKey: SyncEntityKey | string
    ): Promise<SyncMetadataRecord | null> {
      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const row = await txn.getFirstAsync<SyncMetadataRow>(
          "SELECT * FROM sync_metadata WHERE owner_user_id = ? AND entity_key = ?;",
          [actor.userId, entityKey]
        );
        return row ? mapSyncMetadataRow(row) : null;
      });
    },

    async listAllMetadata(): Promise<SyncMetadataRecord[]> {
      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const rows = await txn.getAllAsync<SyncMetadataRow>(
          "SELECT * FROM sync_metadata WHERE owner_user_id = ? ORDER BY entity_key ASC;",
          [actor.userId]
        );
        return rows.map(mapSyncMetadataRow);
      });
    },

    async deleteMetadata(entityKey: SyncEntityKey | string): Promise<void> {
      await runAuthorizedReadTransaction(
        deps,
        async ({ txn, actor }) => {
          await txn.runAsync(
            "DELETE FROM sync_metadata WHERE owner_user_id = ? AND entity_key = ?;",
            [actor.userId, entityKey]
          );
        },
        { purgeForeign: false }
      );
    },
  };
}

export type SyncMetadataRepository = ReturnType<
  typeof createSyncMetadataRepository
>;
