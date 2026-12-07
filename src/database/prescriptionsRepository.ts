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
import type { MedicineItem, PrescriptionView } from "@/types/api";

export interface CachedPrescriptionRecord extends PrescriptionView {
  cachedAt: string;
}

interface PrescriptionCacheRow {
  owner_user_id: string;
  prescription_id: string;
  appointment_id: string;
  patient_id: string;
  doctor_id: string;
  current_version: number;
  status: PrescriptionView["status"];
  prescribed_date: string;
  medicines_json: string;
  diagnosis_summary: string | null;
  clinical_notes: string | null;
  follow_up_date: string | null;
  referenced_report_ids_json: string | null;
  created_by_doctor_id: string;
  last_amended_by_doctor_id: string | null;
  amendment_reason: string | null;
  created_at: string;
  updated_at: string;
  cached_at: string;
}

function assertPrescriptionOwnership(
  actor: CacheActorContext,
  rx: PrescriptionView
): void {
  if (actor.role === "PATIENT" && rx.patientId !== actor.userId) {
    throw new CacheAuthorizationError(
      "FORBIDDEN",
      "Patient cache cannot store or access another patient's prescription."
    );
  }
  if (actor.role === "DOCTOR" && rx.doctorId !== actor.doctorId) {
    throw new CacheAuthorizationError(
      "FORBIDDEN",
      "Doctor cache cannot store or access prescriptions for unassigned patients."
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

function parseJsonArray<T>(raw: string | null): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function mapPrescriptionRow(
  row: PrescriptionCacheRow
): CachedPrescriptionRecord {
  const referencedReportIds = parseJsonArray<string>(
    row.referenced_report_ids_json
  );
  return {
    prescriptionId: row.prescription_id,
    appointmentId: row.appointment_id,
    patientId: row.patient_id,
    doctorId: row.doctor_id,
    currentVersion: row.current_version,
    status: row.status,
    prescribedDate: row.prescribed_date,
    medicines: parseJsonArray<MedicineItem>(row.medicines_json),
    ...(row.diagnosis_summary !== null
      ? { diagnosisSummary: row.diagnosis_summary }
      : {}),
    ...(row.clinical_notes !== null
      ? { clinicalNotes: row.clinical_notes }
      : {}),
    ...(row.follow_up_date !== null ? { followUpDate: row.follow_up_date } : {}),
    ...(referencedReportIds.length > 0 ? { referencedReportIds } : {}),
    createdByDoctorId: row.created_by_doctor_id,
    ...(row.last_amended_by_doctor_id !== null
      ? { lastAmendedByDoctorId: row.last_amended_by_doctor_id }
      : {}),
    ...(row.amendment_reason !== null
      ? { amendmentReason: row.amendment_reason }
      : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    cachedAt: row.cached_at,
  };
}

export function createPrescriptionsRepository(deps: {
  dbClient: EncryptedDatabaseClient;
  sessionManager: SecureSessionManager;
  nowIso?: () => string;
}) {
  return {
    async upsertPrescriptions(
      prescriptions: readonly PrescriptionView[]
    ): Promise<void> {
      await runAuthorizedWriteTransaction(deps, async ({ txn, actor, now }) => {
        for (const rx of prescriptions) {
          assertPrescriptionOwnership(actor, rx);

          await txn.runAsync(
            `INSERT INTO prescriptions_cache (
              owner_user_id,
              prescription_id,
              appointment_id,
              patient_id,
              doctor_id,
              current_version,
              status,
              prescribed_date,
              medicines_json,
              diagnosis_summary,
              clinical_notes,
              follow_up_date,
              referenced_report_ids_json,
              created_by_doctor_id,
              last_amended_by_doctor_id,
              amendment_reason,
              created_at,
              updated_at,
              cached_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(owner_user_id, prescription_id) DO UPDATE SET
              appointment_id = excluded.appointment_id,
              patient_id = excluded.patient_id,
              doctor_id = excluded.doctor_id,
              current_version = excluded.current_version,
              status = excluded.status,
              prescribed_date = excluded.prescribed_date,
              medicines_json = excluded.medicines_json,
              diagnosis_summary = excluded.diagnosis_summary,
              clinical_notes = excluded.clinical_notes,
              follow_up_date = excluded.follow_up_date,
              referenced_report_ids_json = excluded.referenced_report_ids_json,
              created_by_doctor_id = excluded.created_by_doctor_id,
              last_amended_by_doctor_id = excluded.last_amended_by_doctor_id,
              amendment_reason = excluded.amendment_reason,
              created_at = excluded.created_at,
              updated_at = excluded.updated_at,
              cached_at = excluded.cached_at;`,
            [
              actor.userId,
              rx.prescriptionId,
              rx.appointmentId,
              rx.patientId,
              rx.doctorId,
              rx.currentVersion,
              rx.status,
              rx.prescribedDate,
              JSON.stringify(rx.medicines),
              rx.diagnosisSummary ?? null,
              rx.clinicalNotes ?? null,
              rx.followUpDate ?? null,
              rx.referencedReportIds?.length
                ? JSON.stringify(rx.referencedReportIds)
                : null,
              rx.createdByDoctorId,
              rx.lastAmendedByDoctorId ?? null,
              rx.amendmentReason ?? null,
              rx.createdAt,
              rx.updatedAt,
              now,
            ]
          );
        }
      });
    },

    async getPrescriptionById(
      prescriptionId: string
    ): Promise<CachedPrescriptionRecord | null> {
      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const ownership = ownershipFilterSql(actor);
        const row = await txn.getFirstAsync<PrescriptionCacheRow>(
          `SELECT * FROM prescriptions_cache
          WHERE owner_user_id = ? AND prescription_id = ? AND ${ownership.clause};`,
          [actor.userId, prescriptionId, ownership.param]
        );
        return row ? mapPrescriptionRow(row) : null;
      });
    },

    async listPrescriptionsForAppointment(
      appointmentId: string
    ): Promise<CachedPrescriptionRecord[]> {
      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const ownership = ownershipFilterSql(actor);
        const rows = await txn.getAllAsync<PrescriptionCacheRow>(
          `SELECT * FROM prescriptions_cache
          WHERE owner_user_id = ? AND appointment_id = ? AND ${ownership.clause}
          ORDER BY updated_at DESC, prescription_id ASC;`,
          [actor.userId, appointmentId, ownership.param]
        );
        return rows.map(mapPrescriptionRow);
      });
    },

    async listCachedPrescriptions(filters?: {
      fromDate?: string;
      toDate?: string;
      limit?: number;
      offset?: number;
    }): Promise<CachedPrescriptionRecord[]> {
      const { limit, offset } = normalizePagination(filters);

      return runAuthorizedReadTransaction(deps, async ({ txn, actor }) => {
        const ownership = ownershipFilterSql(actor);
        const clauses: string[] = ["owner_user_id = ?", ownership.clause];
        const params: SqlBindValue[] = [actor.userId, ownership.param];

        if (filters?.fromDate) {
          clauses.push("prescribed_date >= ?");
          params.push(filters.fromDate);
        }
        if (filters?.toDate) {
          clauses.push("prescribed_date <= ?");
          params.push(filters.toDate);
        }

        params.push(limit, offset);

        const rows = await txn.getAllAsync<PrescriptionCacheRow>(
          `SELECT * FROM prescriptions_cache
          WHERE ${clauses.join(" AND ")}
          ORDER BY prescribed_date DESC, prescription_id ASC
          LIMIT ? OFFSET ?;`,
          params
        );
        return rows.map(mapPrescriptionRow);
      });
    },

    async deletePrescription(prescriptionId: string): Promise<void> {
      await runAuthorizedReadTransaction(
        deps,
        async ({ txn, actor }) => {
          const ownership = ownershipFilterSql(actor);
          await txn.runAsync(
            `DELETE FROM prescriptions_cache
            WHERE owner_user_id = ? AND prescription_id = ? AND ${ownership.clause};`,
            [actor.userId, prescriptionId, ownership.param]
          );
        },
        { purgeForeign: false }
      );
    },
  };
}

export type PrescriptionsRepository = ReturnType<
  typeof createPrescriptionsRepository
>;
