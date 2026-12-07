export const SECURE_DATABASE_NAME = "doctor_appointment_secure.db";

/**
 * Matches expo-sqlite native `DatabaseNotFoundException` on Android (`SQLExceptions.kt`)
 * and iOS (`Exceptions.swift`), including Expo Modules wrapped rejection messages.
 * Deliberately does NOT match `DeleteDatabaseException` ("currently open") or
 * `DeleteDatabaseFileException` ("Unable to delete the database file").
 */
export function isDatabaseNotFoundError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  if (err.name === "DatabaseNotFoundException") {
    return true;
  }
  return /DatabaseNotFoundException|\bDatabase\s+['"]?[^\r\n]+['"]?\s+not found\b/i.test(
    err.message
  );
}

/**
 * Deletes a SQLite database file while treating missing-file `DatabaseNotFoundException`
 * as already wiped, preserving all other filesystem or lock errors.
 */
export async function deleteDatabaseIgnoringNotFound(
  deleteDatabaseAsync: (name: string) => Promise<void>,
  dbName: string = SECURE_DATABASE_NAME
): Promise<void> {
  try {
    await deleteDatabaseAsync(dbName);
  } catch (err) {
    if (isDatabaseNotFoundError(err)) {
      return;
    }
    throw err;
  }
}
