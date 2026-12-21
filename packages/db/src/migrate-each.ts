import { readMigrationFiles } from "drizzle-orm/migrator";

type MigrationList = ReturnType<typeof readMigrationFiles>;

/** The part of a drizzle node-postgres database that its own migrator uses. */
export interface MigratableDatabase {
  dialect: {
    migrate(
      migrations: MigrationList,
      session: unknown,
      config: { migrationsFolder: string },
    ): Promise<void>;
  };
  session: unknown;
}

/**
 * Applies pending migrations one file at a time, each in its own transaction.
 *
 * drizzle's `migrate()` runs every pending migration in a single transaction.
 * On an empty database that breaks any migration that uses an enum value added
 * by an earlier one (Postgres error 55P04, for example 0007 adds `vllm_local`
 * and 0008 sets it as a default). Committing between files avoids that. The
 * bookkeeping is the same as drizzle's, because each call re-reads the last
 * applied migration, so a database that is already up to date is unchanged.
 */
export async function applyMigrationsOneByOne(
  db: MigratableDatabase,
  migrationsFolder: string,
): Promise<number> {
  const migrations = readMigrationFiles({ migrationsFolder });
  for (const migration of migrations) {
    await db.dialect.migrate([migration], db.session, { migrationsFolder });
  }
  return migrations.length;
}
