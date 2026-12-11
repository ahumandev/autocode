import { describe, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { Readable } from "node:stream"
import { runCredentialsCli, type CredentialsCliDependencies, type CredentialsCliInput } from "./credentials-cli"
import type { WindowsSplitProvisionResult } from "./credentials/windows-split-provision"

const SID = "S-1-5-21-123"
const PIN = { sid: SID, authenticationId: "0000000000000001" }
const REVISION = "a".repeat(64)
const STAMP = "B".repeat(64)
const SECRET = "synthetic-password-canary"
const SET = ["set", "--provider", "windows", "--kind", "db", "--key", "selected", "--expected-sid", SID, "--stdin"]
const IMPORT = ["import-env", "--provider", "windows", "--kind", "db", "--key", "selected", "--expected-sid", SID]
const DELETE = ["delete", "--provider", "windows", "--kind", "db", "--key", "selected", "--expected-sid", SID]

function terminal(answer: string | string[]): CredentialsCliInput {
    const chunks = typeof answer === "string" ? [answer] : answer
    const stream = Readable.from(chunks.map((chunk): Buffer => Buffer.from(chunk))) as CredentialsCliInput & { isTTY: boolean; isRaw: boolean }
    stream.isTTY = true
    stream.isRaw = false
    stream.setRawMode = (mode: boolean): void => { stream.isRaw = mode }
    return stream
}

function fixture(exists: boolean, status: WindowsSplitProvisionResult["status"] = "written"): {
    deps: CredentialsCliDependencies
    output: string[]
    setCalls: Parameters<NonNullable<CredentialsCliDependencies["setGuardedWindowsSplitProfile"]>>[]
    deleteCalls: Parameters<NonNullable<CredentialsCliDependencies["deleteGuardedWindowsSplitProfile"]>>[]
} {
    const output: string[] = []
    const setCalls: Parameters<NonNullable<CredentialsCliDependencies["setGuardedWindowsSplitProfile"]>>[] = []
    const deleteCalls: Parameters<NonNullable<CredentialsCliDependencies["deleteGuardedWindowsSplitProfile"]>>[] = []
    const deps: CredentialsCliDependencies = {
        platform: "win32",
        stdin: Readable.from([Buffer.from(JSON.stringify({ connection: "database", username: "user", password: SECRET }))]),
        stdout: { write(text): void { output.push(text) } },
        stderr: { write(text): void { output.push(text) } },
        promptOutput: { isTTY: true, write(text): void { output.push(text) } },
        getWindowsCredentialIdentity: async () => ({ sid: SID, account: "account" }),
        getWindowsProfilePin: async (expectedSid) => {
            expect(expectedSid).toBe(SID)
            return PIN
        },
        inventoryWindowsSplitProfiles: async (pin) => {
            expect(pin).toEqual(PIN)
            return { status: "ok", configRevision: REVISION, profiles: exists
                ? [{ kind: "db", id: "SELECTED", status: "complete", fields: ["connection", "password", "username"], nativeStamp: STAMP }]
                : [] }
        },
        setGuardedWindowsSplitProfile: async (...args) => { setCalls.push(args); return { status } },
        deleteGuardedWindowsSplitProfile: async (...args) => { deleteCalls.push(args); return { status } },
    }
    return { deps, output, setCalls, deleteCalls }
}

describe("Windows split credential CLI", (): void => {
    test("set creates a profile with reviewed pin and revisions", async (): Promise<void> => {
        const f = fixture(false)
        expect(await runCredentialsCli(SET, f.deps)).toBe(0)
        expect(f.setCalls).toHaveLength(1)
        expect(f.setCalls[0]).toEqual(["db", "SELECTED", { connection: "database", username: "user", password: SECRET },
            PIN, { configRevision: REVISION, nativeStamp: "missing" }])
        expect(f.output.join("")).toContain("does not exist; it will be created")
        for (const value of [SECRET, REVISION, STAMP]) expect(f.output.join("")).not.toContain(value)
    })

    test("set --stdin refuses to replace an existing profile before reading input", async (): Promise<void> => {
        const f = fixture(true)
        let reads = 0
        f.deps.stdin = new Readable({ read(): void { reads++ } })
        expect(await runCredentialsCli(SET, f.deps)).toBe(1)
        expect(reads).toBe(0)
        expect(f.setCalls).toHaveLength(0)
        expect(f.output.join("")).toContain("requires interactive confirmation")
    })

    test("interactive set replacement requires confirmation before hidden input", async (): Promise<void> => {
        const f = fixture(true)
        f.deps.stdin = terminal(["yes\n", `database\nuser\n${SECRET}\n`])
        expect(await runCredentialsCli(SET.filter((arg): boolean => arg !== "--stdin"), f.deps)).toBe(0)
        expect(f.setCalls).toEqual([["db", "SELECTED", { connection: "database", username: "user", password: SECRET },
            PIN, { configRevision: REVISION, nativeStamp: STAMP }]])
        expect(f.output.join("")).not.toContain(SECRET)
        const cancelled = fixture(true)
        cancelled.deps.stdin = terminal("no\n")
        expect(await runCredentialsCli(SET.filter((arg): boolean => arg !== "--stdin"), cancelled.deps)).toBe(1)
        expect(cancelled.setCalls).toHaveLength(0)
    })

    test.each([false, true])("import-env uses guarded split writer: existing=%s", async (exists): Promise<void> => {
        const f = fixture(exists)
        f.deps.env = {
            AUTOCODE_DB_SELECTED_CONNECTION: "database",
            AUTOCODE_DB_SELECTED_USERNAME: "user",
            AUTOCODE_DB_SELECTED_PASSWORD: SECRET,
        }
        if (exists) f.deps.stdin = terminal("yes\n")
        expect(await runCredentialsCli(IMPORT, f.deps)).toBe(0)
        expect(f.setCalls).toEqual([["db", "SELECTED", { connection: "database", username: "user", password: SECRET },
            PIN, { configRevision: REVISION, nativeStamp: exists ? STAMP : "missing" }]])
        for (const value of [SECRET, REVISION, STAMP]) expect(f.output.join("")).not.toContain(value)
    })

    test("import-env declines replacement before reading environment", async (): Promise<void> => {
        const f = fixture(true)
        let reads = 0
        f.deps.env = new Proxy({}, { get(): never { reads++; throw new Error(SECRET) } })
        f.deps.stdin = terminal("no\n")
        expect(await runCredentialsCli(IMPORT, f.deps)).toBe(1)
        expect(reads).toBe(0)
        expect(f.setCalls).toHaveLength(0)
        expect(f.output.join("")).not.toContain(SECRET)
    })

    test("delete confirms and forwards reviewed pin and revisions", async (): Promise<void> => {
        const f = fixture(true)
        f.deps.stdin = terminal("yes\n")
        expect(await runCredentialsCli(DELETE, f.deps)).toBe(0)
        expect(f.deleteCalls).toEqual([["db", "SELECTED", PIN, { configRevision: REVISION, nativeStamp: STAMP }]])
        for (const value of [SECRET, REVISION, STAMP]) expect(f.output.join("")).not.toContain(value)
    })

    test("delete refuses missing profiles and cancelled confirmations", async (): Promise<void> => {
        const missing = fixture(false)
        expect(await runCredentialsCli(DELETE, missing.deps)).toBe(1)
        expect(missing.deleteCalls).toHaveLength(0)
        const cancelled = fixture(true)
        cancelled.deps.stdin = terminal("no\n")
        expect(await runCredentialsCli(DELETE, cancelled.deps)).toBe(1)
        expect(cancelled.deleteCalls).toHaveLength(0)
    })

    test.each(["stale", "legacy-conflict", "rolled-back", "partial", "unknown"] as const)(
        "delete reports %s without success or secret output", async (status): Promise<void> => {
            const f = fixture(true, status)
            f.deps.stdin = terminal("yes\n")
            expect(await runCredentialsCli(DELETE, f.deps)).toBe(1)
            expect(f.output.join("")).not.toContain("Credential profile deleted.")
            for (const value of [SECRET, REVISION, STAMP]) expect(f.output.join("")).not.toContain(value)
            if (status === "partial" || status === "unknown") expect(f.output.join("")).toContain("inspect both stores")
        },
    )

    test.each(["stale", "legacy-conflict", "rolled-back", "partial", "unknown", "failed"] as const)(
        "set reports %s without success or secret output", async (status): Promise<void> => {
            const f = fixture(false, status)
            expect(await runCredentialsCli(SET, f.deps)).toBe(1)
            expect(f.output.join("")).not.toContain("Credential profile saved.")
            for (const value of [SECRET, REVISION, STAMP]) expect(f.output.join("")).not.toContain(value)
            if (status === "partial" || status === "unknown") expect(f.output.join("")).toContain("inspect both stores")
        },
    )

    test.each(["stale", "legacy-conflict", "rolled-back", "partial", "unknown"] as const)(
        "import-env reports %s without success or secret output", async (status): Promise<void> => {
            const f = fixture(true, status)
            f.deps.env = { AUTOCODE_DB_SELECTED_CONNECTION: SECRET }
            f.deps.stdin = terminal("yes\n")
            expect(await runCredentialsCli(IMPORT, f.deps)).toBe(1)
            expect(f.setCalls).toHaveLength(1)
            expect(f.setCalls[0]?.[4]).toEqual({ configRevision: REVISION, nativeStamp: STAMP })
            expect(f.output.join("")).not.toContain("Credential profile saved.")
            for (const value of [SECRET, REVISION, STAMP]) expect(f.output.join("")).not.toContain(value)
            if (status === "partial" || status === "unknown") expect(f.output.join("")).toContain("inspect both stores")
        },
    )

    test("SID mismatch, inventory drift and legacy conflict prevent writes", async (): Promise<void> => {
        for (const args of [SET, IMPORT]) {
            for (const mode of ["sid", "drift", "legacy"] as const) {
                const f = fixture(true)
                if (mode === "sid") f.deps.getWindowsProfilePin = async () => ({ ...PIN, sid: "S-1-5-21-999" })
                if (mode === "drift") f.deps.inventoryWindowsSplitProfiles = async () => ({ status: "drift" })
                if (mode === "legacy") f.deps.inventoryWindowsSplitProfiles = async () => ({
                    status: "ok", configRevision: REVISION, profiles: [
                        { kind: "db", id: "SELECTED", status: "legacy-conflict", fields: [], nativeStamp: "missing" },
                    ],
                })
                expect(await runCredentialsCli(args, f.deps)).toBe(1)
                expect(f.setCalls).toHaveLength(0)
                expect(f.output.join("")).not.toContain(SECRET)
            }
        }
    })

    test("unexpected mutation failure reports unknown without exposing its message", async (): Promise<void> => {
        const f = fixture(false)
        f.deps.setGuardedWindowsSplitProfile = async (): Promise<never> => { throw new Error(SECRET) }
        expect(await runCredentialsCli(SET, f.deps)).toBe(1)
        expect(f.output.join("")).toContain("outcome is unknown")
        expect(f.output.join("")).not.toContain(SECRET)
    })
})
