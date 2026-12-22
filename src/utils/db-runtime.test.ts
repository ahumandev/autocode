import { describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer, type Socket } from "node:net"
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

    for (const runtime of ["Bun", "Node"] as const) {
        for (const sslmode of ["disable", "default"] as const) {
            test(`${runtime} PostgreSQL ${sslmode} sends the expected initial packet`, async (): Promise<void> => {
                const server = createServer()
                const sockets = new Set<Socket>()
                let resolvePacket: (packet: Buffer) => void = () => {}
                const packet = new Promise<Buffer>((resolve): void => { resolvePacket = resolve })
                server.on("connection", (socket): void => {
                    sockets.add(socket)
                    socket.once("close", (): void => { sockets.delete(socket) })
                    let received = Buffer.alloc(0)
                    socket.on("data", (chunk): void => {
                        received = Buffer.concat([received, chunk])
                        if (received.length >= 8 && (received.readUInt32BE(0) < 8
                            || received.readUInt32BE(0) > 16384 || received.length >= received.readUInt32BE(0))) {
                            resolvePacket(received.subarray(0, Math.min(received.length, Math.max(8, received.readUInt32BE(0)))))
                            socket.destroy()
                            server.close()
                        }
                    })
                })
                await new Promise<void>((resolve, reject): void => {
                    server.once("error", reject)
                    server.listen(0, "127.0.0.1", resolve)
                })
                const address = server.address()
                if (!address || typeof address === "string") throw new Error("Expected TCP listener.")
                const pgConfig: DbConfig = {
                    adapter: "postgres",
                    connection: `postgresql://127.0.0.1:${address.port}/test${sslmode === "disable" ? "?sslmode=disable" : ""}`,
                    dbKey: "test",
                    normalizedDbKey: "test",
                    username: "test_user",
                    password: "synthetic_password",
                }
                let directory: string | undefined
                let child: ReturnType<typeof spawn> | undefined
                let childExit: Promise<number | null> | undefined
                async function bounded<T>(promise: Promise<T>, message: string): Promise<T> {
                    let timer: ReturnType<typeof setTimeout> | undefined
                    try {
                        return await Promise.race([
                            promise,
                            new Promise<never>((_resolve, reject): void => {
                                timer = setTimeout((): void => reject(new Error(message)), 5000)
                            }),
                        ])
                    }
                    finally {
                        if (timer) clearTimeout(timer)
                    }
                }
                try {
                    const root = resolve(import.meta.dir, "../..")
                    directory = await mkdtemp(join(root, ".db-runtime-test-"))
                    const result = await Bun.build({
                        entrypoints: [join(root, "src/utils/db.ts")],
                        outdir: directory,
                        naming: "db.mjs",
                        target: runtime === "Node" ? "node" : "bun",
                        format: "esm",
                        external: ["bun", "better-sqlite3", "mysql2/promise", "pg", "dbus-next"],
                    })
                    expect(result.success).toBe(true)
                    const script = `
                        import { defaultDbClientFactory } from ${JSON.stringify(pathToFileURL(join(directory, "db.mjs")).href)};
                        const client = await defaultDbClientFactory(${JSON.stringify(pgConfig)});
                        try { await client.query("SELECT 1"); } catch {} finally { await client.close(); }
                    `
                    child = spawn(runtime === "Node" ? "node" : process.execPath, ["--input-type=module", "--eval", script], { stdio: "ignore" })
                    const nodeClient = child
                    childExit = new Promise<number | null>((resolve, reject): void => {
                        nodeClient.once("error", reject)
                        nodeClient.once("close", resolve)
                    })
                    const initialPacket = await bounded(Promise.race([
                        packet,
                        childExit.then((): never => { throw new Error("Client ended before sending a PostgreSQL packet.") }),
                    ]), "PostgreSQL client timed out before sending a packet.")
                    expect(initialPacket.readUInt32BE(0)).toBe(initialPacket.length)
                    expect(initialPacket.readUInt32BE(4)).toBe(sslmode === "disable" ? 196608 : 80877103)
                    if (sslmode === "disable") {
                        expect(initialPacket.length).toBeGreaterThan(10)
                        expect(initialPacket.at(-2)).toBe(0)
                        expect(initialPacket.at(-1)).toBe(0)
                    }
                    else {
                        expect(initialPacket.length).toBe(8)
                    }
                    expect(await bounded(childExit, "PostgreSQL client did not exit.")).toBe(0)
                }
                finally {
                    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
                    for (const socket of sockets) socket.destroy()
                    server.close()
                    try {
                        if (childExit) await bounded(childExit.catch((): null => null), "PostgreSQL client cleanup timed out.")
                    }
                    finally {
                        if (directory) await rm(directory, { recursive: true, force: true })
                    }
                }
            }, 20000)
        }
    }
})
