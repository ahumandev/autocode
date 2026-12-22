import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { defaultDbClientFactory, type DbConfig } from "./db"

const config: DbConfig = {
    adapter: "sqlite",
    connection: "sqlite::memory:",
    dbKey: "test",
    normalizedDbKey: "test",
}

describe("database runtime clients", () => {
    test("Bun SQLite supports parameterized queries and schema discovery", async () => {
        const client = await defaultDbClientFactory(config)
        try {
            expect(await client.query("SELECT ? AS value", ["test"])).toEqual([{ value: "test" }])
            expect((await client.query("PRAGMA database_list")).map((row) => row.name)).toContain("main")
        }
        finally {
            await client.close()
        }
    })

    test("Node SQLite supports parameterized queries and schema discovery", async () => {
        const root = resolve(import.meta.dir, "../..")
        const directory = await mkdtemp(join(root, ".db-runtime-test-"))
        try {
            const result = await Bun.build({
                entrypoints: [join(root, "src/utils/db.ts")],
                outdir: directory,
                naming: "db.mjs",
                target: "node",
                format: "esm",
                external: ["bun", "better-sqlite3", "mysql2/promise", "pg", "dbus-next"],
            })
            expect(result.success).toBe(true)
            const script = `
                import assert from "node:assert/strict";
                import { defaultDbClientFactory } from ${JSON.stringify(pathToFileURL(join(directory, "db.mjs")).href)};
                assert.equal(process.versions.bun, undefined);
                const client = await defaultDbClientFactory(${JSON.stringify(config)});
                try {
                    assert.deepEqual(await client.query("SELECT ? AS value", ["test"]), [{ value: "test" }]);
                    assert.ok((await client.query("PRAGMA database_list")).some(row => row.name === "main"));
                } finally {
                    await client.close();
                }
            `
            const child = spawnSync("node", ["--input-type=module", "--eval", script], { encoding: "utf8" })
            expect(child.error).toBeUndefined()
            expect({ status: child.status, stderr: child.status === 0 ? "" : child.stderr }).toEqual({ status: 0, stderr: "" })
        }
        finally {
            await rm(directory, { recursive: true, force: true })
        }
    })
})
