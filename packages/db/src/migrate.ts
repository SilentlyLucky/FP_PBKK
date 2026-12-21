import { fileURLToPath } from "node:url";

import { createDatabaseClient } from "./index.js";
import {
  applyMigrationsOneByOne,
  type MigratableDatabase,
} from "./migrate-each.ts";

const connectionString = process.env.PROMPTLAB_DATABASE_URL;
if (!connectionString) {
  throw new Error(
    "Set PROMPTLAB_DATABASE_URL to an isolated PromptLab database before migrating.",
  );
}

const { db, pool } = createDatabaseClient(connectionString);

try {
  await applyMigrationsOneByOne(
    db as unknown as MigratableDatabase,
    fileURLToPath(new URL("../drizzle", import.meta.url)),
  );
  process.stdout.write("PromptLab migrations applied.\n");
} finally {
  await pool.end();
}
