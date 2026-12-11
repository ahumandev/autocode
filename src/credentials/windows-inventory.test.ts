import { describe, expect, spyOn, test } from "bun:test"
import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import * as configWriter from "./config-profile-writer"
import * as plaintext from "./plaintext"
import * as windows from "./windows"
import * as windowsProcess from "./windows-process"
import { inventoryWindowsSplitProfiles } from "./windows-split-inventory"
import type { CredentialKind } from "./types"

const PIN = { sid: "S-1-5-21-123", authenticationId: "0000000000000001" }
const SECRET = "synthetic-inventory-secret"

async function withInventory(mode: string, action: () => Promise<void>): Promise<void> {
    const config = Buffer.from(JSON.stringify({ autocode: { credentials: { windows: {
        ssh: { PROFILE: { host: "example", keypass: SECRET } },
        db: { META: { connection: "database" } },
    } } } }))
    const revision = createHash("sha256").update(config).digest("hex")
    let revisionReads = 0
    let pairReads = 0
    const spies = [
        spyOn(windows, "getWindowsProfilePin").mockImplementation(async () =>
            mode === "pin-drift" ? { ...PIN, authenticationId: "0000000000000002" } : PIN),
        spyOn(plaintext, "resolvePlaintextCredentialStorePath").mockResolvedValue("C:\\Global\\credentials\\profiles.json"),
        spyOn(windowsProcess, "runWindowsCredentialOperation").mockImplementation(async (request, options) => {
            expect(request).toMatchObject({ operation: "profile-config-read", authenticationId: PIN.authenticationId })
            expect(options).toMatchObject({ expectedSid: PIN.sid })
            return { version: 1, status: "ok", payload: config.toString("base64"), stamp: revision.toUpperCase() }
        }),
        spyOn(configWriter, "readConfigProfileRevision").mockImplementation(async (pin) => {
            expect(pin).toEqual(PIN)
            revisionReads++
            return mode === "config-drift" && revisionReads > 1 ? "b".repeat(64) : revision
        }),
        spyOn(windows, "createWindowsRuntimeLegacyProvider").mockImplementation((pin) => {
            expect(pin).toEqual(PIN)
            return {
                async read() { return { status: "missing" } },
                async enumerate(kind: CredentialKind) { return kind === "rest" ? ["OLD"] : [] },
            }
        }),
        spyOn(windows, "enumerateWindowsCredentialPairs").mockImplementation(async (kind, pin) => {
            expect(pin).toEqual(PIN)
            if (mode === "overflow" && kind === "db") return Array.from({ length: 129 }, (_, i): string => `ID_${i}`)
            return kind === "ssh" ? ["PROFILE"] : []
        }),
        spyOn(windows, "readWindowsCredentialPair").mockImplementation(async (kind, id, pin) => {
            expect(pin).toEqual(PIN)
            if (kind !== "ssh" || id !== "PROFILE") return { status: "missing" }
            pairReads++
            return { status: "found", pair: { username: "user", password: SECRET },
                stamp: mode === "pair-drift" && pairReads > 1 ? "B".repeat(64) : "A".repeat(64) }
        }),
    ]
    try {
        await action()
    } finally {
        config.fill(0)
        for (const spy of spies) spy.mockRestore()
    }
}

describe("pinned Windows split inventory", (): void => {
    test("reports field names and private revisions without returning secrets", async (): Promise<void> => {
        await withInventory("ok", async (): Promise<void> => {
            const result = await inventoryWindowsSplitProfiles(PIN)
            if (result.status !== "ok") throw new Error("Unexpected inventory drift")
            expect(result.profiles).toMatchObject([
                { kind: "db", id: "META", status: "complete", fields: ["connection"] },
                { kind: "rest", id: "OLD", status: "legacy-conflict", fields: [] },
                { kind: "ssh", id: "PROFILE", status: "complete", fields: ["host", "keypass", "password", "username"] },
            ])
            expect(result.profiles[2].nativeStamp).toBe("A".repeat(64))
            expect(result.profiles[0].nativeStamp).toBe("missing")
            expect(result.configRevision).toMatch(/^[0-9a-f]{64}$/)
            expect(JSON.stringify(result)).not.toContain(SECRET)
            expect(JSON.stringify(result)).not.toContain(result.configRevision)
            expect(JSON.stringify(result)).not.toContain("A".repeat(64))
        })
    })

    test("reports config and native drift and refuses session mismatch or overflow", async (): Promise<void> => {
        for (const mode of ["config-drift", "pair-drift"]) {
            await withInventory(mode, async (): Promise<void> => {
                expect(await inventoryWindowsSplitProfiles(PIN)).toEqual({ status: "drift" })
            })
        }
        await withInventory("pin-drift", async (): Promise<void> => {
            await expect(inventoryWindowsSplitProfiles(PIN)).rejects.toMatchObject({ code: "denied" })
        })
        await withInventory("overflow", async (): Promise<void> => {
            await expect(inventoryWindowsSplitProfiles(PIN)).rejects.toMatchObject({ code: "too_large" })
        })
    })
})
