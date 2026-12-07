import {
  createAppointmentsRepository,
  type AppointmentsRepository,
  type CachedAppointmentRecord,
} from "@/database/appointmentsRepository";
import {
  EncryptedDatabaseClient,
  DatabaseSecurityError,
  getDefaultEncryptedDatabaseClient,
  SECURE_DATABASE_NAME,
  type DatabaseSecurityErrorCode,
  type SqliteDriver,
} from "@/database/client";
import {
  createDoctorsRepository,
  type DoctorsRepository,
} from "@/database/doctorsRepository";
import {
  CURRENT_SCHEMA_VERSION,
  DATABASE_MIGRATIONS,
  executeTransactionOnConnection,
  getAppliedMigrations,
  runDatabaseMigrations,
  type AppliedMigrationRecord,
  type SqlBindValue,
  type SqlDatabaseExecutor,
  type SqlMigrationDefinition,
  type SqlQueryExecutor,
  type SqlRunResult,
} from "@/database/migrations";
import {
  deleteDatabaseIgnoringNotFound,
  isDatabaseNotFoundError,
} from "@/database/sqliteDeleteHelper";
import {
  createNotificationsRepository,
  type CachedNotificationRecord,
  type NotificationsRepository,
} from "@/database/notificationsRepository";
import {
  createPrescriptionsRepository,
  type CachedPrescriptionRecord,
  type PrescriptionsRepository,
} from "@/database/prescriptionsRepository";
import {
  createProfileRepository,
  type CachedProfileRecord,
  type ProfileRepository,
} from "@/database/profileRepository";
import {
  createSyncMetadataRepository,
  type SyncEntityKey,
  type SyncMetadataRecord,
  type SyncMetadataRepository,
} from "@/database/syncMetadataRepository";
import {
  CacheAuthorizationError,
  type CacheActorContext,
  type CacheAuthorizationErrorCode,
  requireAuthorizedMobileActor,
} from "@/database/accessControl";
import {
  getDefaultMobileSessionManager,
  type SecureSessionManager,
} from "@/services/auth/secureSession";

export {
  CacheAuthorizationError,
  CURRENT_SCHEMA_VERSION,
  DATABASE_MIGRATIONS,
  DatabaseSecurityError,
  EncryptedDatabaseClient,
  deleteDatabaseIgnoringNotFound,
  executeTransactionOnConnection,
  getAppliedMigrations,
  getDefaultEncryptedDatabaseClient,
  isDatabaseNotFoundError,
  requireAuthorizedMobileActor,
  runDatabaseMigrations,
  SECURE_DATABASE_NAME,
  createAppointmentsRepository,
  createDoctorsRepository,
  createNotificationsRepository,
  createPrescriptionsRepository,
  createProfileRepository,
  createSyncMetadataRepository,
};

export type {
  AppliedMigrationRecord,
  AppointmentsRepository,
  CacheActorContext,
  CacheAuthorizationErrorCode,
  CachedAppointmentRecord,
  CachedNotificationRecord,
  CachedPrescriptionRecord,
  CachedProfileRecord,
  DatabaseSecurityErrorCode,
  DoctorsRepository,
  NotificationsRepository,
  PrescriptionsRepository,
  ProfileRepository,
  SqlBindValue,
  SqlDatabaseExecutor,
  SqliteDriver,
  SqlMigrationDefinition,
  SqlQueryExecutor,
  SqlRunResult,
  SyncEntityKey,
  SyncMetadataRecord,
  SyncMetadataRepository,
};

export interface MobileOfflineRepositories {
  dbClient: EncryptedDatabaseClient;
  profiles: ProfileRepository;
  doctors: DoctorsRepository;
  appointments: AppointmentsRepository;
  prescriptions: PrescriptionsRepository;
  notifications: NotificationsRepository;
  syncMetadata: SyncMetadataRepository;
}

export function createMobileOfflineRepositories(deps?: {
  dbClient?: EncryptedDatabaseClient;
  sessionManager?: SecureSessionManager;
  nowIso?: () => string;
}): MobileOfflineRepositories {
  const sessionManager =
    deps?.sessionManager ?? getDefaultMobileSessionManager();
  const dbClient =
    deps?.dbClient ?? getDefaultEncryptedDatabaseClient();
  const shared = {
    dbClient,
    sessionManager,
    nowIso: deps?.nowIso,
  };

  return {
    dbClient,
    profiles: createProfileRepository(shared),
    doctors: createDoctorsRepository(shared),
    appointments: createAppointmentsRepository(shared),
    prescriptions: createPrescriptionsRepository(shared),
    notifications: createNotificationsRepository(shared),
    syncMetadata: createSyncMetadataRepository(shared),
  };
}
