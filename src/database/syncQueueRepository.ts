import {
  CacheAuthorizationError,
  type CacheActorContext,
  normalizePagination,
  runAuthorizedReadTransaction,
  runAuthorizedWriteTransaction,
} from "@/database/accessControl";
import type { CachedAppointmentRecord } from "@/database/appointmentsRepository";
import type { EncryptedDatabaseClient } from "@/database/client";
import type { SqlBindValue } from "@/database/migrations";
import { generateIdempotencyKey } from "@/services/api/apiClient";
import type { SecureSessionManager } from "@/services/auth/secureSession";
import type {
  AppointmentView,
  DoctorProfileView,
  DoctorSlotView,
} from "@/types/api";

export type OfflineMutationType =
  | "CREATE_APPOINTMENT"
  | "MARK_NOTIFICATION_READ"
  | "MARK_NOTIFICATION_UNREAD"
  | "MARK_ALL_NOTIFICATIONS_READ";

export type SyncQueueStatus = "pending" | "syncing" | "failed";
export type SyncQueueEntityType = "APPOINTMENT" | "NOTIFICATION";

const ALLOWED_MUTATIONS = new Set<string>([
  "CREATE_APPOINTMENT",
  "MARK_NOTIFICATION_READ",
  "MARK_NOTIFICATION_UNREAD",
  "MARK_ALL_NOTIFICATIONS_READ",
]);

const FORBIDDEN_SECRET_KEY_RE =
  /password|otp|token|secret|dbkey|cipher|card|cvv|signature|filebytes|rawbytes/i;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}$/;

export interface CreateAppointmentQueuePayload {
  clientTempId: string;
  doctorId: string;
  date: string;
  startTime: string;
  reason: string;
}

export interface NotificationToggleQueuePayload {
  notificationId: string;
}

export interface MarkAllNotificationsReadQueuePayload {
  requestedAt: string;
}

export type SyncQueuePayload =
  | CreateAppointmentQueuePayload
  | NotificationToggleQueuePayload
  | MarkAllNotificationsReadQueuePayload;

export interface SyncQueueItemRecord<
  TPayload extends SyncQueuePayload = SyncQueuePayload,
> {
  queueId: string;
  ownerUserId: string;
  entityType: SyncQueueEntityType;
  entityId: string;
  mutationType: OfflineMutationType;
  payload: TPayload;
  idempotencyKey: string;
  createdAt: string;
  retryCount: number;
  nextRetryAt?: string;
  status: SyncQueueStatus;
  lastErrorCode?: string;
  lastErrorMessage?: string;
  updatedAt: string;
}

interface SyncQueueRow {
  queue_id: string;
  owner_user_id: string;
  entity_type: SyncQueueEntityType;
  entity_id: string;
  mutation_type: OfflineMutationType;
  payload_json: string;
  idempotency_key: string;
  created_at: string;
  retry_count: number;
  next_retry_at: string | null;
  status: SyncQueueStatus;
  last_error_code: string | null;
  last_error_message: string | null;
  updated_at: string;
}

function generateLocalId(prefix: string): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `${prefix}_${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function assertNoForbiddenSecretFields(value: unknown, depth = 0): void {
  if (depth > 4 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoForbiddenSecretFields(item, depth + 1);
    }
    return;
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_SECRET_KEY_RE.test(key)) {
      throw new CacheAuthorizationError(
        "FORBIDDEN",
        `Refusing to store restricted field '${key}' in offline sync queue.`
      );
    }
    assertNoForbiddenSecretFields(val, depth + 1);
  }
}

export function assertSupportedOfflineMutation(
  mutationType: string,
  actor: CacheActorContext
): OfflineMutationType {
  if (!ALLOWED_MUTATIONS.has(mutationType)) {
    throw new CacheAuthorizationError(
      "FORBIDDEN",
      `Operation '${mutationType}' is online-only and cannot be queued offline.`
    );
  }
  if (mutationType === "CREATE_APPOINTMENT" && actor.role !== "PATIENT") {
    throw new CacheAuthorizationError(
      "FORBIDDEN",
      "Only Patient accounts may queue offline appointment booking drafts."
    );
  }
  return mutationType as OfflineMutationType;
}

function validateBookingInputs(input: {
  doctorId: string;
  date: string;
  startTime: string;
  reason: string;
}): { doctorId: string; date: string; startTime: string; reason: string } {
  const doctorId = input.doctorId.trim();
  const date = input.date.trim();
  const startTime = input.startTime.trim();
  const reason = input.reason.trim();

  if (!doctorId || doctorId.length > 64) {
    throw new CacheAuthorizationError("FORBIDDEN", "Invalid doctorId for draft.");
  }
  if (!DATE_RE.test(date)) {
    throw new CacheAuthorizationError("FORBIDDEN", "Date must be YYYY-MM-DD.");
  }
  if (!TIME_RE.test(startTime)) {
    throw new CacheAuthorizationError("FORBIDDEN", "Start time must be HH:MM.");
  }
  if (reason.length < 3 || reason.length > 300) {
    throw new CacheAuthorizationError(
      "FORBIDDEN",
      "Appointment reason must be between 3 and 300 characters."
    );
  }

  return { doctorId, date, startTime, reason };
}

function mapQueueRow(row: SyncQueueRow): SyncQueueItemRecord {
  let payload: SyncQueuePayload;
  try {
    payload = JSON.parse(row.payload_json) as SyncQueuePayload;
  } catch {
    payload = { requestedAt: row.created_at };
  }
  return {
    queueId: row.queue_id,
    ownerUserId: row.owner_user_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    mutationType: row.mutation_type,
    payload,
    idempotencyKey: row.idempotency_key,
    createdAt: row.created_at,
    retryCount: row.retry_count,
    ...(row.next_retry_at !== null ? { nextRetryAt: row.next_retry_at } : {}),
    status: row.status,
    ...(row.last_error_code !== null
      ? { lastErrorCode: row.last_error_code }
      : {}),
    ...(row.last_error_message !== null
      ? { lastErrorMessage: row.last_error_message }
      : {}),
    updatedAt: row.updated_at,
  };
}

export function createSyncQueueRepository(deps: {
  dbClient: EncryptedDatabaseClient;
  sessionManager: SecureSessionManager;
  nowIso?: () => string;
}) {
  return {
    /**
     * Atomically creates a local `PENDING_LOCAL` appointment draft and its durable
     * `CREATE_APPOINTMENT` outbox item inside one encrypted SQLite transaction.
     */
    async createOfflineAppointmentDraft(input: {
      doctor: Pick<
        DoctorProfileView,
        "doctorId" | "name" | "specialty" | "consultationFeeInr"
      >;
      slot: Pick<DoctorSlotView, "date" | "startTime" | "endTime">;
      reason: string;
    }): Promise<{
      draft: CachedAppointmentRecord;
      queueItem: SyncQueueItemRecord<CreateAppointmentQueuePayload>;
    }> {
      const cleaned = validateBookingInputs({
        doctorId: input.doctor.doctorId,
        date: input.slot.date,
        startTime: input.slot.startTime,
        reason: input.reason,
      });

      return runAuthorizedWriteTransaction(
        deps,
        async ({ txn, actor, now }) => {
          assertSupportedOfflineMutation("CREATE_APPOINTMENT", actor);

          const clientTempId = generateLocalId("local");
          const queueId = generateLocalId("q");
          const idempotencyKey = generateIdempotencyKey("mob-appt");
          const payload: CreateAppointmentQueuePayload = {
            clientTempId,
            doctorId: cleaned.doctorId,
            date: cleaned.date,
            startTime: cleaned.startTime,
            reason: cleaned.reason,
          };
          assertNoForbiddenSecretFields(payload);

          await txn.runAsync(
            `INSERT INTO appointments_cache (
              owner_user_id,
              appointment_id,
              patient_id,
              patient_name,
              doctor_id,
              doctor_name,
              specialty,
              date,
              start_time,
              end_time,
              reason,
              status,
              payment_status,
              consultation_fee_inr,
              version,
              status_reason,
              sync_status,
              local_error_code,
              local_error_message,
              created_at,
              updated_at,
              cached_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_LOCAL', 'UNPAID', ?, NULL, NULL, 'pending_sync', NULL, NULL, ?, ?, ?);`,
            [
              actor.userId,
              clientTempId,
              actor.userId,
              actor.profile.name,
              cleaned.doctorId,
              input.doctor.name,
              input.doctor.specialty,
              cleaned.date,
              cleaned.startTime,
              input.slot.endTime,
              cleaned.reason,
              input.doctor.consultationFeeInr,
              now,
              now,
              now,
            ]
          );

          await txn.runAsync(
            `INSERT INTO sync_queue (
              queue_id,
              owner_user_id,
              entity_type,
              entity_id,
              mutation_type,
              payload_json,
              idempotency_key,
              created_at,
              retry_count,
              next_retry_at,
              status,
              last_error_code,
              last_error_message,
              updated_at
            ) VALUES (?, ?, 'APPOINTMENT', ?, 'CREATE_APPOINTMENT', ?, ?, ?, 0, NULL, 'pending', NULL, NULL, ?);`,
            [
              queueId,
              actor.userId,
              clientTempId,
              JSON.stringify(payload),
              idempotencyKey,
              now,
              now,
            ]
          );

          const draft: CachedAppointmentRecord = {
            appointmentId: clientTempId,
            patientId: actor.userId,
            patientName: actor.profile.name,
            doctorId: cleaned.doctorId,
            doctorName: input.doctor.name,
            specialty: input.doctor.specialty,
            date: cleaned.date,
            startTime: cleaned.startTime,
            endTime: input.slot.endTime,
            reason: cleaned.reason,
            status: "PENDING_LOCAL",
            paymentStatus: "UNPAID",
            consultationFeeInr: input.doctor.consultationFeeInr,
            syncStatus: "pending_sync",
            createdAt: now,
            updatedAt: now,
            cachedAt: now,
          };

          const queueItem: SyncQueueItemRecord<CreateAppointmentQueuePayload> =
            {
              queueId,
              ownerUserId: actor.userId,
              entityType: "APPOINTMENT",
              entityId: clientTempId,
              mutationType: "CREATE_APPOINTMENT",
              payload,
              idempotencyKey,
              createdAt: now,
              retryCount: 0,
              status: "pending",
              updatedAt: now,
            };

          return { draft, queueItem };
        }
      );
    },

    /**
     * Atomically updates local notification read state and coalesces any unstarted
     * `'pending'` toggle for the same notification with a fresh idempotency key.
     */
    async queueNotificationReadToggle(input: {
      notificationId: string;
      isRead: boolean;
    }): Promise<SyncQueueItemRecord<NotificationToggleQueuePayload>> {
      const mutationType: OfflineMutationType = input.isRead
        ? "MARK_NOTIFICATION_READ"
        : "MARK_NOTIFICATION_UNREAD";

      return runAuthorizedWriteTransaction(
        deps,
        async ({ txn, actor, now }) => {
          assertSupportedOfflineMutation(mutationType, actor);

          const existingNotif = await txn.getFirstAsync<{
            notification_id: string;
          }>(
            "SELECT notification_id FROM notifications_cache WHERE owner_user_id = ? AND notification_id = ?;",
            [actor.userId, input.notificationId]
          );
          if (!existingNotif) {
            throw new CacheAuthorizationError(
              "FORBIDDEN",
              "Notification record does not exist for this user."
            );
          }

          await txn.runAsync(
            `UPDATE notifications_cache
            SET is_read = ?,
                read_at = ?,
                sync_status = 'pending_sync',
                updated_at = ?
            WHERE owner_user_id = ? AND notification_id = ?;`,
            [
              input.isRead ? 1 : 0,
              input.isRead ? now : null,
              now,
              actor.userId,
              input.notificationId,
            ]
          );

          await txn.runAsync(
            `DELETE FROM sync_queue
            WHERE owner_user_id = ?
              AND entity_type = 'NOTIFICATION'
              AND entity_id = ?
              AND status = 'pending'
              AND mutation_type IN ('MARK_NOTIFICATION_READ', 'MARK_NOTIFICATION_UNREAD');`,
            [actor.userId, input.notificationId]
          );

          const queueId = generateLocalId("q");
          const idempotencyKey = generateIdempotencyKey("mob-notif");
          const payload: NotificationToggleQueuePayload = {
            notificationId: input.notificationId,
          };

          await txn.runAsync(
            `INSERT INTO sync_queue (
              queue_id,
              owner_user_id,
              entity_type,
              entity_id,
              mutation_type,
              payload_json,
              idempotency_key,
              created_at,
              retry_count,
              next_retry_at,
              status,
              last_error_code,
              last_error_message,
              updated_at
            ) VALUES (?, ?, 'NOTIFICATION', ?, ?, ?, ?, ?, 0, NULL, 'pending', NULL, NULL, ?);`,
            [
              queueId,
              actor.userId,
              input.notificationId,
              mutationType,
              JSON.stringify(payload),
              idempotencyKey,
              now,
              now,
            ]
          );

          return {
            queueId,
            ownerUserId: actor.userId,
            entityType: "NOTIFICATION",
            entityId: input.notificationId,
            mutationType,
            payload,
            idempotencyKey,
            createdAt: now,
            retryCount: 0,
            status: "pending",
            updatedAt: now,
          };
        }
      );
    },

    async queueMarkAllNotificationsRead(): Promise<
      SyncQueueItemRecord<MarkAllNotificationsReadQueuePayload>
    > {
      return runAuthorizedWriteTransaction(
        deps,
        async ({ txn, actor, now }) => {
          assertSupportedOfflineMutation("MARK_ALL_NOTIFICATIONS_READ", actor);

          await txn.runAsync(
            `UPDATE notifications_cache
            SET is_read = 1,
                read_at = COALESCE(read_at, ?),
                sync_status = 'pending_sync',
                updated_at = ?
            WHERE owner_user_id = ? AND is_read = 0;`,
            [now, now, actor.userId]
          );

          await txn.runAsync(
            `DELETE FROM sync_queue
            WHERE owner_user_id = ?
              AND entity_type = 'NOTIFICATION'
              AND status = 'pending'
              AND mutation_type IN ('MARK_NOTIFICATION_READ', 'MARK_NOTIFICATION_UNREAD', 'MARK_ALL_NOTIFICATIONS_READ');`,
            [actor.userId]
          );

          const queueId = generateLocalId("q");
          const idempotencyKey = generateIdempotencyKey("mob-notif-all");
          const payload: MarkAllNotificationsReadQueuePayload = {
            requestedAt: now,
          };

          await txn.runAsync(
            `INSERT INTO sync_queue (
              queue_id,
              owner_user_id,
              entity_type,
              entity_id,
              mutation_type,
              payload_json,
              idempotency_key,
              created_at,
              retry_count,
              next_retry_at,
              status,
              last_error_code,
              last_error_message,
              updated_at
            ) VALUES (?, ?, 'NOTIFICATION', '*', 'MARK_ALL_NOTIFICATIONS_READ', ?, ?, ?, 0, NULL, 'pending', NULL, NULL, ?);`,
            [
              queueId,
              actor.userId,
              JSON.stringify(payload),
              idempotencyKey,
              now,
              now,
            ]
          );

          return {
            queueId,
            ownerUserId: actor.userId,
            entityType: "NOTIFICATION",
            entityId: "*",
            mutationType: "MARK_ALL_NOTIFICATIONS_READ",
            payload,
            idempotencyKey,
            createdAt: now,
            retryCount: 0,
            status: "pending",
            updatedAt: now,
          };
        }
      );
    },

    /**
     * Explicit guard against any caller attempting to queue disallowed online-only actions.
     */
    assertMutationQueueAllowed(mutationType: string): OfflineMutationType {
      const preActor = deps.sessionManager.getAuthoritativeProfile();
      if (!preActor) {
        throw new CacheAuthorizationError(
          "UNAUTHORIZED",
          "Authenticated session is required."
        );
      }
      if (preActor.role === "ADMIN") {
        throw new CacheAuthorizationError(
          "ADMIN_WEB_ONLY",
          "Admin operations are disallowed on mobile."
        );
      }
      return assertSupportedOfflineMutation(mutationType, {
        userId: preActor.userId,
        role: preActor.role,
        doctorId: preActor.doctorId,
        profile: preActor,
      });
    },

    async listQueueItems(filters?: {
      status?: SyncQueueStatus;
      limit?: number;
      offset?: number;
    }): Promise<SyncQueueItemRecord[]> {
      const { limit, offset } = normalizePagination(filters);
      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const clauses = ["owner_user_id = ?"];
        const params: SqlBindValue[] = [actor.userId];
        if (filters?.status) {
          clauses.push("status = ?");
          params.push(filters.status);
        }
        params.push(limit, offset);

        const rows = await txn.getAllAsync<SyncQueueRow>(
          `SELECT * FROM sync_queue
          WHERE ${clauses.join(" AND ")}
          ORDER BY created_at ASC, queue_id ASC
          LIMIT ? OFFSET ?;`,
          params
        );
        return rows.map(mapQueueRow);
      });
    },

    async listReadyPendingItems(nowIso: string): Promise<SyncQueueItemRecord[]> {
      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const rows = await txn.getAllAsync<SyncQueueRow>(
          `SELECT * FROM sync_queue
          WHERE owner_user_id = ?
            AND status = 'pending'
            AND (next_retry_at IS NULL OR next_retry_at <= ?)
          ORDER BY created_at ASC, queue_id ASC
          LIMIT 50;`,
          [actor.userId, nowIso]
        );
        return rows.map(mapQueueRow);
      });
    },

    async getQueueCounts(): Promise<{ pending: number; syncing: number; failed: number }> {
      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const rows = await txn.getAllAsync<{
          status: SyncQueueStatus;
          cnt: number;
        }>(
          `SELECT status, COUNT(*) AS cnt
          FROM sync_queue
          WHERE owner_user_id = ?
          GROUP BY status;`,
          [actor.userId]
        );
        const counts = { pending: 0, syncing: 0, failed: 0 };
        for (const r of rows) {
          if (r.status in counts) {
            counts[r.status] = Number(r.cnt);
          }
        }
        return counts;
      });
    },

    async recoverStuckSyncingItems(): Promise<number> {
      return runAuthorizedWriteTransaction(
        deps,
        async ({ txn, actor, now }) => {
          const res = await txn.runAsync(
            `UPDATE sync_queue
            SET status = 'pending',
                updated_at = ?
            WHERE owner_user_id = ? AND status = 'syncing';`,
            [now, actor.userId]
          );
          return res.changes;
        }
      );
    },

    async markQueueItemSyncing(queueId: string): Promise<SyncQueueItemRecord | null> {
      return runAuthorizedWriteTransaction(
        deps,
        async ({ txn, actor, now }) => {
          const row = await txn.getFirstAsync<SyncQueueRow>(
            "SELECT * FROM sync_queue WHERE owner_user_id = ? AND queue_id = ?;",
            [actor.userId, queueId]
          );
          if (!row || row.status !== "pending") {
            return null;
          }
          await txn.runAsync(
            `UPDATE sync_queue
            SET status = 'syncing', updated_at = ?
            WHERE owner_user_id = ? AND queue_id = ? AND status = 'pending';`,
            [now, actor.userId, queueId]
          );
          return {
            ...mapQueueRow(row),
            status: "syncing",
            updatedAt: now,
          };
        }
      );
    },

    async revertSyncingItemToPending(queueId: string): Promise<void> {
      await runAuthorizedWriteTransaction(deps, async ({ txn, actor, now }) => {
        await txn.runAsync(
          `UPDATE sync_queue
          SET status = 'pending', updated_at = ?
          WHERE owner_user_id = ? AND queue_id = ? AND status = 'syncing';`,
          [now, actor.userId, queueId]
        );
      });
    },

    async scheduleQueueItemRetry(input: {
      queueId: string;
      retryCount: number;
      nextRetryAt: string;
      errorCode: string;
      errorMessage: string;
    }): Promise<void> {
      await runAuthorizedWriteTransaction(deps, async ({ txn, actor, now }) => {
        await txn.runAsync(
          `UPDATE sync_queue
          SET status = 'pending',
              retry_count = ?,
              next_retry_at = ?,
              last_error_code = ?,
              last_error_message = ?,
              updated_at = ?
          WHERE owner_user_id = ? AND queue_id = ?;`,
          [
            input.retryCount,
            input.nextRetryAt,
            input.errorCode,
            input.errorMessage,
            now,
            actor.userId,
            input.queueId,
          ]
        );
      });
    },

    async markQueueItemFailed(input: {
      queueId: string;
      retryCount: number;
      errorCode: string;
      errorMessage: string;
    }): Promise<void> {
      await runAuthorizedWriteTransaction(deps, async ({ txn, actor, now }) => {
        const row = await txn.getFirstAsync<SyncQueueRow>(
          "SELECT * FROM sync_queue WHERE owner_user_id = ? AND queue_id = ?;",
          [actor.userId, input.queueId]
        );
        if (!row) return;

        await txn.runAsync(
          `UPDATE sync_queue
          SET status = 'failed',
              retry_count = ?,
              next_retry_at = NULL,
              last_error_code = ?,
              last_error_message = ?,
              updated_at = ?
          WHERE owner_user_id = ? AND queue_id = ?;`,
          [
            input.retryCount,
            input.errorCode,
            input.errorMessage,
            now,
            actor.userId,
            input.queueId,
          ]
        );

        if (row.entity_type === "APPOINTMENT") {
          await txn.runAsync(
            `UPDATE appointments_cache
            SET sync_status = 'failed',
                local_error_code = ?,
                local_error_message = ?,
                updated_at = ?
            WHERE owner_user_id = ? AND appointment_id = ? AND status = 'PENDING_LOCAL';`,
            [
              input.errorCode,
              input.errorMessage,
              now,
              actor.userId,
              row.entity_id,
            ]
          );
        } else if (row.entity_type === "NOTIFICATION") {
          if (row.entity_id === "*") {
            await txn.runAsync(
              `UPDATE notifications_cache
              SET sync_status = 'failed', updated_at = ?
              WHERE owner_user_id = ? AND sync_status = 'pending_sync';`,
              [now, actor.userId]
            );
          } else {
            await txn.runAsync(
              `UPDATE notifications_cache
              SET sync_status = 'failed', updated_at = ?
              WHERE owner_user_id = ? AND notification_id = ?;`,
              [now, actor.userId, row.entity_id]
            );
          }
        }
      });
    },

    /**
     * Atomically promotes a synced local draft into the server-confirmed appointment record
     * and removes its queue entry.
     */
    async completeCreateAppointmentSync(input: {
      queueId: string;
      clientTempId: string;
      appointment: AppointmentView;
    }): Promise<void> {
      await runAuthorizedWriteTransaction(deps, async ({ txn, actor, now }) => {
        if (input.appointment.patientId !== actor.userId) {
          throw new CacheAuthorizationError(
            "FORBIDDEN",
            "Server appointment patientId mismatch; aborting cache promotion."
          );
        }

        await txn.runAsync(
          "DELETE FROM appointments_cache WHERE owner_user_id = ? AND appointment_id = ?;",
          [actor.userId, input.clientTempId]
        );

        await txn.runAsync(
          `INSERT INTO appointments_cache (
            owner_user_id,
            appointment_id,
            patient_id,
            patient_name,
            doctor_id,
            doctor_name,
            specialty,
            date,
            start_time,
            end_time,
            reason,
            status,
            payment_status,
            consultation_fee_inr,
            version,
            status_reason,
            sync_status,
            local_error_code,
            local_error_message,
            created_at,
            updated_at,
            cached_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', NULL, NULL, ?, ?, ?)
          ON CONFLICT(owner_user_id, appointment_id) DO UPDATE SET
            status = excluded.status,
            payment_status = excluded.payment_status,
            version = excluded.version,
            status_reason = excluded.status_reason,
            sync_status = 'synced',
            local_error_code = NULL,
            local_error_message = NULL,
            updated_at = excluded.updated_at,
            cached_at = excluded.cached_at;`,
          [
            actor.userId,
            input.appointment.appointmentId,
            input.appointment.patientId,
            input.appointment.patientName,
            input.appointment.doctorId,
            input.appointment.doctorName,
            input.appointment.specialty,
            input.appointment.date,
            input.appointment.startTime,
            input.appointment.endTime,
            input.appointment.reason ?? null,
            input.appointment.status,
            input.appointment.paymentStatus,
            input.appointment.consultationFeeInr ?? null,
            input.appointment.version ?? null,
            input.appointment.statusReason ?? null,
            input.appointment.createdAt,
            input.appointment.updatedAt,
            now,
          ]
        );

        await txn.runAsync(
          "DELETE FROM sync_queue WHERE owner_user_id = ? AND queue_id = ?;",
          [actor.userId, input.queueId]
        );
      });
    },

    async completeNotificationQueueSync(input: {
      queueId: string;
      notificationId?: string;
    }): Promise<void> {
      await runAuthorizedWriteTransaction(deps, async ({ txn, actor, now }) => {
        if (input.notificationId) {
          await txn.runAsync(
            `UPDATE notifications_cache
            SET sync_status = 'synced', updated_at = ?
            WHERE owner_user_id = ? AND notification_id = ?;`,
            [now, actor.userId, input.notificationId]
          );
        } else {
          await txn.runAsync(
            `UPDATE notifications_cache
            SET sync_status = 'synced', updated_at = ?
            WHERE owner_user_id = ? AND sync_status <> 'synced';`,
            [now, actor.userId]
          );
        }

        await txn.runAsync(
          "DELETE FROM sync_queue WHERE owner_user_id = ? AND queue_id = ?;",
          [actor.userId, input.queueId]
        );
      });
    },

    async retryFailedQueueItem(queueId: string): Promise<void> {
      await runAuthorizedWriteTransaction(deps, async ({ txn, actor, now }) => {
        const row = await txn.getFirstAsync<SyncQueueRow>(
          "SELECT * FROM sync_queue WHERE owner_user_id = ? AND queue_id = ?;",
          [actor.userId, queueId]
        );
        if (!row) return;

        await txn.runAsync(
          `UPDATE sync_queue
          SET status = 'pending',
              retry_count = 0,
              next_retry_at = NULL,
              last_error_code = NULL,
              last_error_message = NULL,
              updated_at = ?
          WHERE owner_user_id = ? AND queue_id = ?;`,
          [now, actor.userId, queueId]
        );

        if (row.entity_type === "APPOINTMENT") {
          await txn.runAsync(
            `UPDATE appointments_cache
            SET sync_status = 'pending_sync',
                local_error_code = NULL,
                local_error_message = NULL,
                updated_at = ?
            WHERE owner_user_id = ? AND appointment_id = ? AND status = 'PENDING_LOCAL';`,
            [now, actor.userId, row.entity_id]
          );
        } else if (row.entity_type === "NOTIFICATION") {
          await txn.runAsync(
            `UPDATE notifications_cache
            SET sync_status = 'pending_sync', updated_at = ?
            WHERE owner_user_id = ? AND (? = '*' OR notification_id = ?);`,
            [now, actor.userId, row.entity_id, row.entity_id]
          );
        }
      });
    },

    /**
     * Resolves a 409 slot-conflict on an offline appointment draft by picking a new slot
     * and issuing a fresh idempotency key while keeping the draft as `PENDING_LOCAL`.
     */
    async resolveConflictedAppointmentSlot(input: {
      clientTempId: string;
      newSlot: Pick<DoctorSlotView, "date" | "startTime" | "endTime">;
      reason?: string;
    }): Promise<void> {
      await runAuthorizedWriteTransaction(deps, async ({ txn, actor, now }) => {
        assertSupportedOfflineMutation("CREATE_APPOINTMENT", actor);

        const existingDraft = await txn.getFirstAsync<{
          appointment_id: string;
          doctor_id: string;
          reason: string | null;
        }>(
          `SELECT appointment_id, doctor_id, reason
          FROM appointments_cache
          WHERE owner_user_id = ? AND appointment_id = ? AND status = 'PENDING_LOCAL';`,
          [actor.userId, input.clientTempId]
        );
        if (!existingDraft) {
          throw new CacheAuthorizationError(
            "FORBIDDEN",
            "Local pending appointment draft not found."
          );
        }

        const cleaned = validateBookingInputs({
          doctorId: existingDraft.doctor_id,
          date: input.newSlot.date,
          startTime: input.newSlot.startTime,
          reason: input.reason ?? existingDraft.reason ?? "Consultation",
        });

        await txn.runAsync(
          `UPDATE appointments_cache
          SET date = ?,
              start_time = ?,
              end_time = ?,
              reason = ?,
              sync_status = 'pending_sync',
              local_error_code = NULL,
              local_error_message = NULL,
              updated_at = ?
          WHERE owner_user_id = ? AND appointment_id = ? AND status = 'PENDING_LOCAL';`,
          [
            cleaned.date,
            cleaned.startTime,
            input.newSlot.endTime,
            cleaned.reason,
            now,
            actor.userId,
            input.clientTempId,
          ]
        );

        await txn.runAsync(
          `DELETE FROM sync_queue
          WHERE owner_user_id = ? AND entity_type = 'APPOINTMENT' AND entity_id = ?;`,
          [actor.userId, input.clientTempId]
        );

        const queueId = generateLocalId("q");
        const idempotencyKey = generateIdempotencyKey("mob-appt");
        const payload: CreateAppointmentQueuePayload = {
          clientTempId: input.clientTempId,
          doctorId: cleaned.doctorId,
          date: cleaned.date,
          startTime: cleaned.startTime,
          reason: cleaned.reason,
        };

        await txn.runAsync(
          `INSERT INTO sync_queue (
            queue_id,
            owner_user_id,
            entity_type,
            entity_id,
            mutation_type,
            payload_json,
            idempotency_key,
            created_at,
            retry_count,
            next_retry_at,
            status,
            last_error_code,
            last_error_message,
            updated_at
          ) VALUES (?, ?, 'APPOINTMENT', ?, 'CREATE_APPOINTMENT', ?, ?, ?, 0, NULL, 'pending', NULL, NULL, ?);`,
          [
            queueId,
            actor.userId,
            input.clientTempId,
            JSON.stringify(payload),
            idempotencyKey,
            now,
            now,
          ]
        );
      });
    },

    async discardFailedAppointmentDraft(clientTempId: string): Promise<void> {
      await runAuthorizedWriteTransaction(deps, async ({ txn, actor }) => {
        await txn.runAsync(
          `DELETE FROM sync_queue
          WHERE owner_user_id = ? AND entity_type = 'APPOINTMENT' AND entity_id = ?;`,
          [actor.userId, clientTempId]
        );
        await txn.runAsync(
          `DELETE FROM appointments_cache
          WHERE owner_user_id = ? AND appointment_id = ? AND status = 'PENDING_LOCAL';`,
          [actor.userId, clientTempId]
        );
      });
    },
  };
}

export type SyncQueueRepository = ReturnType<typeof createSyncQueueRepository>;
