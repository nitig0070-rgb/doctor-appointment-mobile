import {
  CacheAuthorizationError,
  type CacheActorContext,
  normalizePagination,
  runAuthorizedReadTransaction,
  runAuthorizedWriteTransaction,
} from "@/database/accessControl";
import type { EncryptedDatabaseClient } from "@/database/client";
import type { SqlBindValue } from "@/database/migrations";
import type { SecureSessionManager } from "@/services/auth/secureSession";
import type {
  AppointmentView,
  LocalAppointmentStatus,
  SyncStatus,
} from "@/types/api";

export interface CachedAppointmentRecord
  extends Omit<AppointmentView, "status"> {
  status: LocalAppointmentStatus;
  syncStatus: SyncStatus;
  localErrorCode?: string;
  localErrorMessage?: string;
  cachedAt: string;
}

interface AppointmentCacheRow {
  owner_user_id: string;
  appointment_id: string;
  patient_id: string;
  patient_name: string;
  doctor_id: string;
  doctor_name: string;
  specialty: string;
  date: string;
  start_time: string;
  end_time: string;
  reason: string | null;
  status: LocalAppointmentStatus;
  payment_status: AppointmentView["paymentStatus"];
  consultation_fee_inr: number | null;
  version: number | null;
  status_reason: string | null;
  sync_status: SyncStatus;
  local_error_code?: string | null;
  local_error_message?: string | null;
  created_at: string;
  updated_at: string;
  cached_at: string;
}

function assertAppointmentOwnership(
  actor: CacheActorContext,
  appointment: AppointmentView
): void {
  if (actor.role === "PATIENT" && appointment.patientId !== actor.userId) {
    throw new CacheAuthorizationError(
      "FORBIDDEN",
      "Patient cache cannot store or access another patient's appointment."
    );
  }
  if (actor.role === "DOCTOR" && appointment.doctorId !== actor.doctorId) {
    throw new CacheAuthorizationError(
      "FORBIDDEN",
      "Doctor cache cannot store or access unassigned patient appointments."
    );
  }
}

function ownershipFilterSql(actor: CacheActorContext): {
  clause: string;
  param: string;
} {
  if (actor.role === "DOCTOR") {
    return { clause: "doctor_id = ?", param: actor.doctorId! };
  }
  return { clause: "patient_id = ?", param: actor.userId };
}

function mapAppointmentRow(row: AppointmentCacheRow): CachedAppointmentRecord {
  return {
    appointmentId: row.appointment_id,
    patientId: row.patient_id,
    patientName: row.patient_name,
    doctorId: row.doctor_id,
    doctorName: row.doctor_name,
    specialty: row.specialty,
    date: row.date,
    startTime: row.start_time,
    endTime: row.end_time,
    ...(row.reason !== null ? { reason: row.reason } : {}),
    status: row.status,
    paymentStatus: row.payment_status,
    ...(row.consultation_fee_inr !== null
      ? { consultationFeeInr: row.consultation_fee_inr }
      : {}),
    ...(row.version !== null ? { version: row.version } : {}),
    ...(row.status_reason !== null ? { statusReason: row.status_reason } : {}),
    syncStatus: row.sync_status,
    ...(row.local_error_code ? { localErrorCode: row.local_error_code } : {}),
    ...(row.local_error_message
      ? { localErrorMessage: row.local_error_message }
      : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    cachedAt: row.cached_at,
  };
}

export function createAppointmentsRepository(deps: {
  dbClient: EncryptedDatabaseClient;
  sessionManager: SecureSessionManager;
  nowIso?: () => string;
}) {
  return {
    async upsertAppointments(
      appointments: readonly AppointmentView[]
    ): Promise<void> {
      await runAuthorizedWriteTransaction(deps, async ({ txn, actor, now }) => {
        for (const appt of appointments) {
          assertAppointmentOwnership(actor, appt);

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
              created_at,
              updated_at,
              cached_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', ?, ?, ?)
            ON CONFLICT(owner_user_id, appointment_id) DO UPDATE SET
              patient_id = excluded.patient_id,
              patient_name = excluded.patient_name,
              doctor_id = excluded.doctor_id,
              doctor_name = excluded.doctor_name,
              specialty = excluded.specialty,
              date = excluded.date,
              start_time = excluded.start_time,
              end_time = excluded.end_time,
              reason = excluded.reason,
              status = excluded.status,
              payment_status = excluded.payment_status,
              consultation_fee_inr = excluded.consultation_fee_inr,
              version = excluded.version,
              status_reason = excluded.status_reason,
              sync_status = 'synced',
              local_error_code = NULL,
              local_error_message = NULL,
              created_at = excluded.created_at,
              updated_at = excluded.updated_at,
              cached_at = excluded.cached_at
            WHERE appointments_cache.status <> 'PENDING_LOCAL';`,
            [
              actor.userId,
              appt.appointmentId,
              appt.patientId,
              appt.patientName,
              appt.doctorId,
              appt.doctorName,
              appt.specialty,
              appt.date,
              appt.startTime,
              appt.endTime,
              appt.reason ?? null,
              appt.status,
              appt.paymentStatus,
              appt.consultationFeeInr ?? null,
              appt.version ?? null,
              appt.statusReason ?? null,
              appt.createdAt,
              appt.updatedAt,
              now,
            ]
          );
        }
      });
    },

    async getAppointmentById(
      appointmentId: string
    ): Promise<CachedAppointmentRecord | null> {
      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const ownership = ownershipFilterSql(actor);
        const row = await txn.getFirstAsync<AppointmentCacheRow>(
          `SELECT * FROM appointments_cache
          WHERE owner_user_id = ? AND appointment_id = ? AND ${ownership.clause};`,
          [actor.userId, appointmentId, ownership.param]
        );
        return row ? mapAppointmentRow(row) : null;
      });
    },

    async listCachedAppointments(filters?: {
      status?: LocalAppointmentStatus;
      fromDate?: string;
      toDate?: string;
      limit?: number;
      offset?: number;
    }): Promise<CachedAppointmentRecord[]> {
      const { limit, offset } = normalizePagination(filters);

      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const ownership = ownershipFilterSql(actor);
        const clauses: string[] = ["owner_user_id = ?", ownership.clause];
        const params: SqlBindValue[] = [actor.userId, ownership.param];

        if (filters?.status) {
          clauses.push("status = ?");
          params.push(filters.status);
        }
        if (filters?.fromDate) {
          clauses.push("date >= ?");
          params.push(filters.fromDate);
        }
        if (filters?.toDate) {
          clauses.push("date <= ?");
          params.push(filters.toDate);
        }

        params.push(limit, offset);

        const rows = await txn.getAllAsync<AppointmentCacheRow>(
          `SELECT * FROM appointments_cache
          WHERE ${clauses.join(" AND ")}
          ORDER BY date DESC, start_time DESC, appointment_id ASC
          LIMIT ? OFFSET ?;`,
          params
        );
        return rows.map(mapAppointmentRow);
      });
    },

    async deleteAppointment(appointmentId: string): Promise<void> {
      await runAuthorizedReadTransaction(
        deps,
        async ({ txn, actor }) => {
          const ownership = ownershipFilterSql(actor);
          await txn.runAsync(
            `DELETE FROM appointments_cache
            WHERE owner_user_id = ? AND appointment_id = ? AND ${ownership.clause};`,
            [actor.userId, appointmentId, ownership.param]
          );
        },
        { purgeForeign: false }
      );
    },

    async clearAppointments(): Promise<void> {
      await runAuthorizedReadTransaction(
        deps,
        async ({ txn, actor }) => {
          await txn.runAsync(
            "DELETE FROM appointments_cache WHERE owner_user_id = ?;",
            [actor.userId]
          );
        },
        { purgeForeign: false }
      );
    },
  };
}

export type AppointmentsRepository = ReturnType<
  typeof createAppointmentsRepository
>;
