import {
  CacheAuthorizationError,
  normalizePagination,
  runAuthorizedReadTransaction,
  runAuthorizedWriteTransaction,
} from "@/database/accessControl";
import type { EncryptedDatabaseClient } from "@/database/client";
import type { SqlBindValue } from "@/database/migrations";
import type { SecureSessionManager } from "@/services/auth/secureSession";
import type { DoctorProfileView, DoctorSlotView } from "@/types/api";

interface DoctorCacheRow {
  owner_user_id: string;
  doctor_id: string;
  user_id: string;
  name: string;
  email: string;
  specialty: string;
  qualifications: string;
  experience_years: number;
  consultation_fee_inr: number;
  approval_status: "APPROVED";
  version: number;
  created_at: string;
  updated_at: string;
}

interface DoctorSlotCacheRow {
  owner_user_id: string;
  slot_id: string;
  doctor_id: string;
  date: string;
  start_time: string;
  end_time: string;
  start_minutes: number;
  end_minutes: number;
  duration_minutes: number;
  timezone: string;
  status: DoctorSlotView["status"];
  appointment_id: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

function mapDoctorRow(row: DoctorCacheRow): DoctorProfileView {
  return {
    doctorId: row.doctor_id,
    userId: row.user_id,
    name: row.name,
    email: row.email,
    specialty: row.specialty,
    qualifications: row.qualifications,
    experienceYears: row.experience_years,
    consultationFeeInr: row.consultation_fee_inr,
    approvalStatus: row.approval_status,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSlotRow(row: DoctorSlotCacheRow): DoctorSlotView {
  return {
    slotId: row.slot_id,
    doctorId: row.doctor_id,
    date: row.date,
    startTime: row.start_time,
    endTime: row.end_time,
    startMinutes: row.start_minutes,
    endMinutes: row.end_minutes,
    durationMinutes: row.duration_minutes,
    timezone: row.timezone,
    status: row.status,
    ...(row.appointment_id ? { appointmentId: row.appointment_id } : {}),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createDoctorsRepository(deps: {
  dbClient: EncryptedDatabaseClient;
  sessionManager: SecureSessionManager;
  nowIso?: () => string;
}) {
  return {
    async upsertDoctors(doctors: readonly DoctorProfileView[]): Promise<void> {
      await runAuthorizedWriteTransaction(deps, async ({ txn, actor, now }) => {
        for (const doc of doctors) {
          if (doc.approvalStatus !== "APPROVED") {
            throw new CacheAuthorizationError(
              "FORBIDDEN",
              "Only Admin-approved doctors may be stored in mobile directory cache."
            );
          }

          await txn.runAsync(
            `INSERT INTO doctors_cache (
              owner_user_id,
              doctor_id,
              user_id,
              name,
              email,
              specialty,
              qualifications,
              experience_years,
              consultation_fee_inr,
              approval_status,
              version,
              created_at,
              updated_at,
              cached_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(owner_user_id, doctor_id) DO UPDATE SET
              user_id = excluded.user_id,
              name = excluded.name,
              email = excluded.email,
              specialty = excluded.specialty,
              qualifications = excluded.qualifications,
              experience_years = excluded.experience_years,
              consultation_fee_inr = excluded.consultation_fee_inr,
              approval_status = excluded.approval_status,
              version = excluded.version,
              created_at = excluded.created_at,
              updated_at = excluded.updated_at,
              cached_at = excluded.cached_at;`,
            [
              actor.userId,
              doc.doctorId,
              doc.userId,
              doc.name,
              doc.email,
              doc.specialty,
              doc.qualifications,
              doc.experienceYears,
              doc.consultationFeeInr,
              doc.approvalStatus,
              doc.version,
              doc.createdAt,
              doc.updatedAt,
              now,
            ]
          );
        }
      });
    },

    async listCachedDoctors(filters?: {
      specialty?: string;
      search?: string;
      limit?: number;
      offset?: number;
    }): Promise<DoctorProfileView[]> {
      const { limit, offset } = normalizePagination(filters);

      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const clauses: string[] = [
          "owner_user_id = ?",
          "approval_status = 'APPROVED'",
        ];
        const params: SqlBindValue[] = [actor.userId];

        const specialty = filters?.specialty?.trim();
        if (specialty) {
          clauses.push("LOWER(specialty) = LOWER(?)");
          params.push(specialty);
        }

        const search = filters?.search?.trim();
        if (search) {
          const pattern = `%${search.toLowerCase()}%`;
          clauses.push("(LOWER(name) LIKE ? OR LOWER(specialty) LIKE ?)");
          params.push(pattern, pattern);
        }

        params.push(limit, offset);

        const rows = await txn.getAllAsync<DoctorCacheRow>(
          `SELECT
            owner_user_id,
            doctor_id,
            user_id,
            name,
            email,
            specialty,
            qualifications,
            experience_years,
            consultation_fee_inr,
            approval_status,
            version,
            created_at,
            updated_at
          FROM doctors_cache
          WHERE ${clauses.join(" AND ")}
          ORDER BY name ASC, doctor_id ASC
          LIMIT ? OFFSET ?;`,
          params
        );
        return rows.map(mapDoctorRow);
      });
    },

    async getDoctorById(doctorId: string): Promise<DoctorProfileView | null> {
      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const row = await txn.getFirstAsync<DoctorCacheRow>(
          `SELECT
            owner_user_id,
            doctor_id,
            user_id,
            name,
            email,
            specialty,
            qualifications,
            experience_years,
            consultation_fee_inr,
            approval_status,
            version,
            created_at,
            updated_at
          FROM doctors_cache
          WHERE owner_user_id = ? AND doctor_id = ? AND approval_status = 'APPROVED';`,
          [actor.userId, doctorId]
        );
        return row ? mapDoctorRow(row) : null;
      });
    },

    async replaceDoctorSlotsForDate(input: {
      doctorId: string;
      date: string;
      slots: readonly DoctorSlotView[];
    }): Promise<void> {
      await runAuthorizedWriteTransaction(deps, async ({ txn, actor, now }) => {
        await txn.runAsync(
          "DELETE FROM doctor_slots_cache WHERE owner_user_id = ? AND doctor_id = ? AND date = ?;",
          [actor.userId, input.doctorId, input.date]
        );

        for (const slot of input.slots) {
          if (slot.doctorId !== input.doctorId || slot.date !== input.date) {
            throw new CacheAuthorizationError(
              "FORBIDDEN",
              "Slot batch contains records mismatched with target doctor or date."
            );
          }

          await txn.runAsync(
            `INSERT INTO doctor_slots_cache (
              owner_user_id,
              slot_id,
              doctor_id,
              date,
              start_time,
              end_time,
              start_minutes,
              end_minutes,
              duration_minutes,
              timezone,
              status,
              appointment_id,
              version,
              created_at,
              updated_at,
              cached_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(owner_user_id, slot_id) DO UPDATE SET
              doctor_id = excluded.doctor_id,
              date = excluded.date,
              start_time = excluded.start_time,
              end_time = excluded.end_time,
              start_minutes = excluded.start_minutes,
              end_minutes = excluded.end_minutes,
              duration_minutes = excluded.duration_minutes,
              timezone = excluded.timezone,
              status = excluded.status,
              appointment_id = excluded.appointment_id,
              version = excluded.version,
              created_at = excluded.created_at,
              updated_at = excluded.updated_at,
              cached_at = excluded.cached_at;`,
            [
              actor.userId,
              slot.slotId,
              slot.doctorId,
              slot.date,
              slot.startTime,
              slot.endTime,
              slot.startMinutes,
              slot.endMinutes,
              slot.durationMinutes,
              slot.timezone,
              slot.status,
              slot.appointmentId ?? null,
              slot.version,
              slot.createdAt,
              slot.updatedAt,
              now,
            ]
          );
        }
      });
    },

    async listDoctorSlots(input: {
      doctorId: string;
      date: string;
      onlyAvailable?: boolean;
    }): Promise<DoctorSlotView[]> {
      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const clauses = ["owner_user_id = ?", "doctor_id = ?", "date = ?"];
        const params: SqlBindValue[] = [actor.userId, input.doctorId, input.date];

        if (input.onlyAvailable) {
          clauses.push("status = 'AVAILABLE'");
        }

        const rows = await txn.getAllAsync<DoctorSlotCacheRow>(
          `SELECT
            owner_user_id,
            slot_id,
            doctor_id,
            date,
            start_time,
            end_time,
            start_minutes,
            end_minutes,
            duration_minutes,
            timezone,
            status,
            appointment_id,
            version,
            created_at,
            updated_at
          FROM doctor_slots_cache
          WHERE ${clauses.join(" AND ")}
          ORDER BY start_minutes ASC, slot_id ASC;`,
          params
        );
        return rows.map(mapSlotRow);
      });
    },

    async deleteDoctorCache(doctorId: string): Promise<void> {
      await runAuthorizedReadTransaction(
        deps,
        async ({ txn, actor }) => {
          await txn.runAsync(
            "DELETE FROM doctor_slots_cache WHERE owner_user_id = ? AND doctor_id = ?;",
            [actor.userId, doctorId]
          );
          await txn.runAsync(
            "DELETE FROM doctors_cache WHERE owner_user_id = ? AND doctor_id = ?;",
            [actor.userId, doctorId]
          );
        },
        { purgeForeign: false }
      );
    },
  };
}

export type DoctorsRepository = ReturnType<typeof createDoctorsRepository>;
