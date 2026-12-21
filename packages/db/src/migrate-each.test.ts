import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { applyMigrationsOneByOne } from "./migrate-each.ts";

function folderWith(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "promptlab-migrations-"));
  mkdirSync(join(root, "meta"));
  const entries = Object.keys(files).map((tag, idx) => ({
    idx,
    version: "7",
    when: 1_700_000_000_000 + idx,
    tag,
    breakpoints: true,
  }));
  writeFileSync(
    join(root, "meta", "_journal.json"),
    JSON.stringify({ version: "7", dialect: "postgresql", entries }),
  );
  for (const [tag, sql] of Object.entries(files))
    writeFileSync(join(root, `${tag}.sql`), sql);
  return root;
}

describe("applyMigrationsOneByOne", () => {
  it("memanggil migrasi drizzle satu berkas per transaksi, berurutan", async () => {
    const folder = folderWith({
      "0000_a": "CREATE TABLE a (id int);",
      "0001_b": "ALTER TABLE a ADD COLUMN x int;",
      "0002_c": "ALTER TABLE a ADD COLUMN y int;",
    });
    const migrate = vi.fn(async () => undefined);
    const session = { id: "session" };
    const count = await applyMigrationsOneByOne(
      { dialect: { migrate }, session },
      folder,
    );
    expect(count).toBe(3);
    expect(migrate).toHaveBeenCalledTimes(3);
    for (const call of migrate.mock.calls) {
      const [list, passedSession, config] = call as unknown as [
        { sql: string[] }[],
        unknown,
        { migrationsFolder: string },
      ];
      expect(list).toHaveLength(1);
      expect(passedSession).toBe(session);
      expect(config.migrationsFolder).toBe(folder);
    }
    const order = migrate.mock.calls.map(
      (call) => (call as unknown as [{ sql: string[] }[]])[0][0]!.sql[0],
    );
    expect(order).toEqual([
      "CREATE TABLE a (id int);",
      "ALTER TABLE a ADD COLUMN x int;",
      "ALTER TABLE a ADD COLUMN y int;",
    ]);
  });
});
