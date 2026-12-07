import {
  normalizePagination,
  runAuthorizedReadTransaction,
  runAuthorizedWriteTransaction,
} from "@/database/accessControl";
import type { EncryptedDatabaseClient } from "@/database/client";
import type { SqlBindValue } from "@/database/migrations";
import type { SecureSessionManager } from "@/services/auth/secureSession";
import type {
  NotificationCategory,
  SanitizedNotificationView,
  SyncStatus,
} from "@/types/api";

export interface CachedNotificationRecord extends SanitizedNotificationView {
  syncStatus: SyncStatus;
  cachedAt: string;
}

interface NotificationCacheRow {
  owner_user_id: string;
  notification_id: string;
  category: NotificationCategory;
  event_type: string;
  title: string;
  message: string;
  entity_type: SanitizedNotificationView["entityType"];
  entity_id: string;
  appointment_id: string | null;
  is_read: number;
  read_at: string | null;
  sync_status: SyncStatus;
  created_at: string;
  updated_at: string;
  cached_at: string;
}

function mapNotificationRow(
  row: NotificationCacheRow
): CachedNotificationRecord {
  return {
    notificationId: row.notification_id,
    category: row.category,
    eventType: row.event_type,
    title: row.title,
    message: row.message,
    entityType: row.entity_type,
    entityId: row.entity_id,
    ...(row.appointment_id !== null
      ? { appointmentId: row.appointment_id }
      : {}),
    isRead: row.is_read === 1,
    ...(row.read_at !== null ? { readAt: row.read_at } : {}),
    syncStatus: row.sync_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    cachedAt: row.cached_at,
  };
}

export function createNotificationsRepository(deps: {
  dbClient: EncryptedDatabaseClient;
  sessionManager: SecureSessionManager;
  nowIso?: () => string;
}) {
  const nowIso = deps.nowIso ?? (() => new Date().toISOString());

  return {
    async upsertNotifications(
      items: readonly SanitizedNotificationView[],
      options?: { preservePendingSync?: boolean }
    ): Promise<void> {
      const preservePending = options?.preservePendingSync !== false;

      await runAuthorizedWriteTransaction(deps, async ({ txn, actor, now }) => {
        const conflictWhere = preservePending
          ? "WHERE notifications_cache.sync_status = 'synced'"
          : "";

        for (const item of items) {
          await txn.runAsync(
            `INSERT INTO notifications_cache (
              owner_user_id,
              notification_id,
              category,
              event_type,
              title,
              message,
              entity_type,
              entity_id,
              appointment_id,
              is_read,
              read_at,
              sync_status,
              created_at,
              updated_at,
              cached_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', ?, ?, ?)
            ON CONFLICT(owner_user_id, notification_id) DO UPDATE SET
              category = excluded.category,
              event_type = excluded.event_type,
              title = excluded.title,
              message = excluded.message,
              entity_type = excluded.entity_type,
              entity_id = excluded.entity_id,
              appointment_id = excluded.appointment_id,
              is_read = excluded.is_read,
              read_at = excluded.read_at,
              sync_status = 'synced',
              created_at = excluded.created_at,
              updated_at = excluded.updated_at,
              cached_at = excluded.cached_at
            ${conflictWhere};`,
            [
              actor.userId,
              item.notificationId,
              item.category,
              item.eventType,
              item.title,
              item.message,
              item.entityType,
              item.entityId,
              item.appointmentId ?? null,
              item.isRead ? 1 : 0,
              item.readAt ?? null,
              item.createdAt,
              item.updatedAt,
              now,
            ]
          );
        }
      });
    },

    async listCachedNotifications(filters?: {
      unreadOnly?: boolean;
      category?: NotificationCategory;
      limit?: number;
      offset?: number;
    }): Promise<CachedNotificationRecord[]> {
      const { limit, offset } = normalizePagination(filters);

      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const clauses: string[] = ["owner_user_id = ?"];
        const params: SqlBindValue[] = [actor.userId];

        if (filters?.unreadOnly) {
          clauses.push("is_read = 0");
        }
        if (filters?.category) {
          clauses.push("category = ?");
          params.push(filters.category);
        }

        params.push(limit, offset);

        const rows = await txn.getAllAsync<NotificationCacheRow>(
          `SELECT * FROM notifications_cache
          WHERE ${clauses.join(" AND ")}
          ORDER BY created_at DESC, notification_id DESC
          LIMIT ? OFFSET ?;`,
          params
        );
        return rows.map(mapNotificationRow);
      });
    },

    async getUnreadCount(): Promise<number> {
      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const row = await txn.getFirstAsync<{ unread_count: number }>(
          "SELECT COUNT(*) AS unread_count FROM notifications_cache WHERE owner_user_id = ? AND is_read = 0;",
          [actor.userId]
        );
        return row?.unread_count ?? 0;
      });
    },

    async setNotificationReadState(input: {
      notificationId: string;
      isRead: boolean;
      syncStatus?: SyncStatus;
    }): Promise<void> {
      const syncStatus = input.syncStatus ?? "synced";

      await runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const timestamp = nowIso();
        await txn.runAsync(
          `UPDATE notifications_cache
          SET is_read = ?,
              read_at = ?,
              sync_status = ?,
              updated_at = ?
          WHERE owner_user_id = ? AND notification_id = ?;`,
          [
            input.isRead ? 1 : 0,
            input.isRead ? timestamp : null,
            syncStatus,
            timestamp,
            actor.userId,
            input.notificationId,
          ]
        );
      });
    },

    async markAllNotificationsReadLocal(): Promise<void> {
      await runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const timestamp = nowIso();
        await txn.runAsync(
          `UPDATE notifications_cache
          SET is_read = 1,
              read_at = COALESCE(read_at, ?),
              sync_status = 'synced',
              updated_at = ?
          WHERE owner_user_id = ? AND is_read = 0;`,
          [timestamp, timestamp, actor.userId]
        );
      });
    },

    async deleteNotification(notificationId: string): Promise<void> {
      await runAuthorizedReadTransaction(
        deps,
        async ({ txn, actor }) => {
          await txn.runAsync(
            "DELETE FROM notifications_cache WHERE owner_user_id = ? AND notification_id = ?;",
            [actor.userId, notificationId]
          );
        },
        { purgeForeign: false }
      );
    },
  };
}

export type NotificationsRepository = ReturnType<
  typeof createNotificationsRepository
>;
