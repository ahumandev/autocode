import { describe, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import * as configWriter from "./config-profile-writer"
import { CredentialError, type CredentialReadResult } from "./types"
import * as windows from "./windows"
import {
    deleteGuardedWindowsSplitProfile, deleteWindowsSplitProfile, setGuardedWindowsSplitProfile, setWindowsSplitProfile,
} from "./windows-split-provision"
import type { WindowsCredentialPair, WindowsCredentialPairReadResult } from "./windows"

const PIN = { sid: "S-1-5-21-123", authenticationId: "0000000000000001" }
const SECRET = "synthetic-split-secret"
const OLD = { username: "old-user", password: "old-password" }
const NEW = { username: "new-user", password: SECRET }

function stamp(pair: WindowsCredentialPair): string {
    return createHash("sha256").update(JSON.stringify(pair)).digest("hex").toUpperCase()
}

async function withFixture(action: (fixture: {
    pair: WindowsCredentialPair | undefined
    config: Record<string, string> | undefined
    revision: string
    legacy: CredentialReadResult
    mode: string
    pairWrites: number
    configCalls: number
}) => Promise<void>): Promise<void> {
    const fixture: {
        pair: WindowsCredentialPair | undefined
        config: Record<string, string> | undefined
        revision: string
        legacy: CredentialReadResult
        mode: string
        pairWrites: number
        configCalls: number
    } = {
        pair: undefined, config: undefined, revision: "missing", legacy: { status: "missing" },
        mode: "ok", pairWrites: 0, configCalls: 0,
    }
    const spies = [
        spyOn(windows, "getWindowsProfilePin").mockImplementation(async (): Promise<typeof PIN> =>
            fixture.mode === "pin-mismatch" || (fixture.mode === "pin-drift" && fixture.pairWrites > 0)
                ? { ...PIN, authenticationId: "0000000000000002" } : PIN),
        spyOn(windows, "createWindowsRuntimeLegacyProvider").mockImplementation(() => ({
            async read(): Promise<CredentialReadResult> { return fixture.legacy },
        })),
        spyOn(windows, "readWindowsCredentialPair").mockImplementation(async (_kind, _id, pin): Promise<WindowsCredentialPairReadResult> => {
            expect(pin).toEqual(PIN)
            return fixture.pair === undefined ? { status: "missing" }
                : { status: "found", pair: { ...fixture.pair }, stamp: stamp(fixture.pair) }
        }),
        spyOn(windows, "writeGuardedWindowsCredentialPair").mockImplementation(async (_kind, _id, pair, pin, expected): Promise<void> => {
            expect(pin).toEqual(PIN)
            if (fixture.mode === "native-stale") fixture.pair = { username: "concurrent", password: "other" }
            const current = fixture.pair === undefined ? "missing" : stamp(fixture.pair)
            if (expected !== current) throw new CredentialError("denied")
            fixture.pairWrites++
            if (fixture.mode === "rollback-fails" && fixture.pairWrites > 1) throw new CredentialError("denied")
            fixture.pair = { ...pair }
            if (fixture.mode === "native-unknown") throw new CredentialError("failed")
        }),
        spyOn(windows, "deleteGuardedWindowsCredentialPair").mockImplementation(async (_kind, _id, pin, expected): Promise<void> => {
            expect(pin).toEqual(PIN)
            if (fixture.pair === undefined || stamp(fixture.pair) !== expected) throw new CredentialError("denied")
            fixture.pairWrites++
            fixture.pair = undefined
        }),
        spyOn(configWriter, "readConfigProfileRevision").mockImplementation(async (pin): Promise<string> => {
            expect(pin).toEqual(PIN)
            return fixture.revision
        }),
        spyOn(configWriter, "setConfigProfile").mockImplementation(async (target, profile, expected, pin) => {
            expect(pin).toEqual(PIN)
            fixture.configCalls++
            expect(target).toMatchObject({ provider: "windows", id: "PROFILE" })
            if (fixture.mode === "native-race") fixture.pair = { username: "concurrent", password: "other" }
            if (fixture.mode === "config-race") {
                fixture.revision = "c".repeat(64)
                throw new configWriter.ConfigProfileWriteError("changed")
            }
            if (fixture.mode === "native-race") throw new configWriter.ConfigProfileWriteError("changed")
            if (fixture.mode === "drift" || fixture.mode === "rollback-fails") return { status: "drift" }
            if (expected !== fixture.revision) throw new configWriter.ConfigProfileWriteError("changed")
            fixture.config = profile as Record<string, string>
            fixture.revision = "a".repeat(64)
            if (fixture.mode === "commit-unknown") return { status: "drift" }
            return { status: "written", revision: fixture.revision }
        }),
        spyOn(configWriter, "deleteConfigProfile").mockImplementation(async (_target, expected, pin) => {
            expect(pin).toEqual(PIN)
            fixture.configCalls++
            if (expected !== fixture.revision) throw new configWriter.ConfigProfileWriteError("changed")
            if (fixture.mode === "drift") return { status: "drift" }
            if (fixture.config === undefined) throw new CredentialError("missing")
            fixture.config = undefined
            fixture.revision = "b".repeat(64)
            return { status: "written", revision: fixture.revision }
        }),
    ]
    try {
        await action(fixture)
    } finally {
        for (const spy of spies) spy.mockRestore()
    }
}

describe("Windows split provisioning", (): void => {
    test("stores only the native pair and verifies the config revision", async (): Promise<void> => {
        await withFixture(async (fixture): Promise<void> => {
            expect(await setWindowsSplitProfile("db", "profile", { connection: "database", ...NEW }))
                .toEqual({ status: "written" })
            expect(fixture.pair).toEqual(NEW)
            expect(fixture.config).toEqual({ connection: "database" })
            expect(JSON.stringify(fixture.config)).not.toContain(SECRET)
        })
    })

    test("enforces caller revisions and session before either mutation", async (): Promise<void> => {
        await withFixture(async (fixture): Promise<void> => {
            fixture.pair = { ...OLD }
            const desired = { connection: "db", ...NEW }
            expect(await setGuardedWindowsSplitProfile("db", "profile", desired, PIN,
                { configRevision: "a".repeat(64), nativeStamp: stamp(OLD) })).toEqual({ status: "stale" })
            expect(await deleteGuardedWindowsSplitProfile("db", "profile", PIN,
                { configRevision: "missing", nativeStamp: "A".repeat(64) })).toEqual({ status: "stale" })
            fixture.mode = "pin-mismatch"
            expect(await setGuardedWindowsSplitProfile("db", "profile", desired, PIN,
                { configRevision: "missing", nativeStamp: stamp(OLD) })).toEqual({ status: "failed" })
            expect(fixture.pairWrites).toBe(0)
            expect(fixture.configCalls).toBe(0)
        })
    })

    test("copies caller pin and revisions before asynchronous operations", async (): Promise<void> => {
        await withFixture(async (fixture): Promise<void> => {
            fixture.pair = { ...OLD }
            const pin = { ...PIN }
            const expected = { configRevision: "missing", nativeStamp: stamp(OLD) }
            const pending = setGuardedWindowsSplitProfile("db", "profile", { connection: "db", ...NEW }, pin, expected)
            pin.authenticationId = "0000000000000002"
            expected.nativeStamp = "A".repeat(64)
            expect(await pending).toEqual({ status: "written" })
            expect(fixture.pair).toEqual(NEW)
        })
    })

    test("removes the native pair when the replacement has no username or password", async (): Promise<void> => {
        await withFixture(async (fixture): Promise<void> => {
            fixture.pair = { ...OLD }
            expect(await setWindowsSplitProfile("db", "profile", { connection: "database" }))
                .toEqual({ status: "written" })
            expect(fixture.pair).toBeUndefined()
            expect(fixture.config).toEqual({ connection: "database" })
        })
    })

    test("guards legacy records and rejects oversized pairs before writing", async (): Promise<void> => {
        await withFixture(async (fixture): Promise<void> => {
            fixture.legacy = { status: "found", profile: { connection: "old" } }
            expect(await setWindowsSplitProfile("db", "profile", { connection: "new", ...NEW }))
                .toEqual({ status: "legacy-conflict" })
            expect(await deleteWindowsSplitProfile("db", "profile")).toEqual({ status: "legacy-conflict" })
            fixture.legacy = { status: "missing" }
            await expect(setWindowsSplitProfile("db", "profile", { connection: "db", username: "u", password: "x".repeat(1281) }))
                .rejects.toMatchObject({ code: "too_large" })
            expect(fixture.pairWrites).toBe(0)
            expect(fixture.configCalls).toBe(0)
        })
    })

    test("stores username and password independently without inventing absent fields", async (): Promise<void> => {
        await withFixture(async (fixture): Promise<void> => {
            for (const pair of [{ username: "only-user" }, { password: SECRET }, { username: "" },
                { password: "" }, { username: "", password: "" }] satisfies WindowsCredentialPair[]) {
                expect(await setWindowsSplitProfile("db", "profile", { connection: "db", ...pair })).toEqual({ status: "written" })
                expect(fixture.pair).toEqual(pair)
                expect(fixture.config).toEqual({ connection: "db" })
            }
        })
    })

    test("accepts SSH keys and REST authorization without inventing basic credentials", async (): Promise<void> => {
        await withFixture(async (fixture): Promise<void> => {
            expect(await setWindowsSplitProfile("ssh", "profile", { host: "host", keyfile: "key", username: "user" }))
                .toEqual({ status: "written" })
            expect(fixture.pair).toEqual({ username: "user" })
            expect(fixture.config).toEqual({ host: "host", keyfile: "key" })
            expect(await setWindowsSplitProfile("rest", "profile", { authorization: "Bearer token" }))
                .toEqual({ status: "written" })
            expect(fixture.pair).toBeUndefined()
            expect(fixture.config).toEqual({ authorization: "Bearer token" })
            await expect(setWindowsSplitProfile("rest", "profile", { username: "user" }))
                .rejects.toMatchObject({ code: "incomplete" })
        })
    })

    test("restores independently optional fields after a config failure", async (): Promise<void> => {
        await withFixture(async (fixture): Promise<void> => {
            fixture.pair = { username: "" }
            fixture.mode = "drift"
            expect(await setWindowsSplitProfile("db", "profile", { connection: "db", password: SECRET }))
                .toEqual({ status: "rolled-back" })
            expect(fixture.pair).toEqual({ username: "" })
        })
    })

    test("rolls back a guarded native update when the config write fails", async (): Promise<void> => {
        await withFixture(async (fixture): Promise<void> => {
            fixture.pair = { ...OLD }
            fixture.mode = "config-race"
            expect(await setWindowsSplitProfile("db", "profile", { connection: "db", ...NEW }))
                .toEqual({ status: "rolled-back" })
            expect(fixture.pair).toEqual(OLD)
            expect(fixture.revision).toBe("c".repeat(64))
            expect(fixture.pairWrites).toBe(2)
        })
    })

    test("removes a newly created native pair when config write does not commit", async (): Promise<void> => {
        await withFixture(async (fixture): Promise<void> => {
            fixture.mode = "drift"
            expect(await setWindowsSplitProfile("db", "profile", { connection: "db", ...NEW }))
                .toEqual({ status: "rolled-back" })
            expect(fixture.pair).toBeUndefined()
            expect(fixture.config).toBeUndefined()
        })
    })

    test("reports unknown or partial outcomes without overwriting racing credentials", async (): Promise<void> => {
        for (const mode of ["native-race", "native-stale", "commit-unknown", "rollback-fails", "native-unknown", "pin-drift"]) {
            await withFixture(async (fixture): Promise<void> => {
                fixture.pair = { ...OLD }
                fixture.mode = mode
                const result = await setWindowsSplitProfile("db", "profile", { connection: "db", ...NEW })
                expect(result.status).toBe(mode === "rollback-fails" ? "partial" : "unknown")
                expect(JSON.stringify(result)).not.toContain(SECRET)
                if (mode === "native-race" || mode === "native-stale") expect(fixture.pair?.username).toBe("concurrent")
                if (mode === "commit-unknown") expect(fixture.pair).toEqual(NEW)
                if (mode === "pin-drift") expect(fixture.configCalls).toBe(0)
            })
        }
    })

    test("deletes split and native-only profiles and restores native data on config failure", async (): Promise<void> => {
        await withFixture(async (fixture): Promise<void> => {
            fixture.pair = { ...OLD }
            fixture.config = { connection: "db" }
            fixture.revision = "d".repeat(64)
            fixture.mode = "drift"
            expect(await deleteWindowsSplitProfile("db", "profile")).toEqual({ status: "rolled-back" })
            expect(fixture.pair).toEqual(OLD)
            fixture.mode = "ok"
            expect(await deleteWindowsSplitProfile("db", "profile")).toEqual({ status: "written" })
            expect(fixture.pair).toBeUndefined()
            expect(fixture.config).toBeUndefined()
            fixture.pair = { ...OLD }
            expect(await deleteWindowsSplitProfile("db", "profile")).toEqual({ status: "written" })
            expect(fixture.pair).toBeUndefined()
        })
    })
})
