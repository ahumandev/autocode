import { describe, expect, test } from "bun:test"
import type { WindowsSplitExpectedRevisions, WindowsSplitProvisionResult } from "../credentials/windows-split-provision"
import type { WindowsProfilePin } from "../credentials/windows"
import { createCredentialProfileService } from "./credentials"

const PIN: WindowsProfilePin = { sid: "S-1-5-21-123", authenticationId: "0000000000000001" }
const SECRET = "windows-split-canary"

function fixture(): {
    service: ReturnType<typeof createCredentialProfileService>
    calls: WindowsSplitExpectedRevisions[]
    changeRevision(): void
    changeStamp(): void
    setOutcome(status: WindowsSplitProvisionResult["status"]): void
} {
    let fields: Record<string, string> | undefined
    let revision = "a".repeat(64)
    let stamp = "missing"
    let outcome: WindowsSplitProvisionResult["status"] = "written"
    const calls: WindowsSplitExpectedRevisions[] = []
    const service = createCredentialProfileService({
        platform: "win32",
        expectedSid: PIN.sid,
        loadPolicy: async () => "windows",
        getWindowsIdentity: async () => PIN,
        windowsSplitInventory: async (pin) => {
            expect(pin).toEqual(PIN)
            return { status: "ok", configRevision: revision, profiles: fields === undefined ? [] : [{
                kind: "rest", id: "API", status: "complete", fields: Object.keys(fields).sort(), nativeStamp: stamp,
            }] }
        },
        windowsSplitRead: async (_kind, _id, pin, expected) => {
            expect(pin).toEqual(PIN)
            if (expected.configRevision !== revision || expected.nativeStamp !== stamp || fields === undefined) return { status: "missing" }
            return { status: "found", profile: { ...fields } }
        },
        windowsSplitSet: async (_kind, _id, input, pin, expected) => {
            expect(pin).toEqual(PIN)
            calls.push({ ...expected })
            if (expected.configRevision !== revision || expected.nativeStamp !== stamp) return { status: "stale" }
            if (outcome !== "written") return { status: outcome }
            fields = { ...input }
            revision = revision === "a".repeat(64) ? "b".repeat(64) : "c".repeat(64)
            stamp = "A".repeat(64)
            return { status: "written" }
        },
        windowsSplitDelete: async (_kind, _id, pin, expected) => {
            expect(pin).toEqual(PIN)
            calls.push({ ...expected })
            if (expected.configRevision !== revision || expected.nativeStamp !== stamp) return { status: "stale" }
            if (outcome !== "written") return { status: outcome }
            fields = undefined
            revision = "d".repeat(64)
            stamp = "missing"
            return { status: "written" }
        },
    })
    return { service, calls, changeRevision: (): void => { revision = "e".repeat(64) },
        changeStamp: (): void => { stamp = "F".repeat(64) },
        setOutcome: (status): void => { outcome = status } }
}

describe("AutoChamber guarded Windows split profiles", () => {
    test("creates, updates, and deletes with pinned opaque revisions", async (): Promise<void> => {
        const f = fixture()
        const listing = await f.service.listCredentialProfiles()
        if (!listing.ok) throw new Error("Listing failed")
        expect(listing.data.createDestination).toBe("windows")
        const created = await f.service.createCredentialProfile({
            kind: "rest", id: "api", provider: "windows", expectedPolicy: "windows", fields: { authorization: SECRET },
        })
        if (!created.ok) throw new Error("Create failed")
        expect(JSON.stringify(created)).not.toContain(SECRET)
        expect(JSON.stringify(created)).not.toContain("a".repeat(64))
        expect(f.calls[0]).toEqual({ configRevision: "a".repeat(64), nativeStamp: "missing" })
        const updated = await f.service.updateCredentialProfile({
            kind: "rest", id: "api", provider: "windows", revision: created.data.revision,
            fields: { authorization: { op: "set", value: `${SECRET}-updated` } },
        })
        if (!updated.ok) throw new Error("Update failed")
        expect(JSON.stringify(updated)).not.toContain(SECRET)
        expect(f.calls[1]).toEqual({ configRevision: "b".repeat(64), nativeStamp: "A".repeat(64) })
        const deleted = await f.service.deleteCredentialProfile({
            kind: "rest", id: "api", provider: "windows", revision: updated.data.revision, confirm: true,
        })
        expect(deleted).toEqual({ ok: true, data: { deleted: true } })
        expect(f.calls[2]).toEqual({ configRevision: "c".repeat(64), nativeStamp: "A".repeat(64) })
    })

    test("rejects stale config before dispatch", async (): Promise<void> => {
        const f = fixture()
        const created = await f.service.createCredentialProfile({
            kind: "rest", id: "api", provider: "windows", fields: { authorization: SECRET },
        })
        if (!created.ok) throw new Error("Create failed")
        f.changeRevision()
        const result = await f.service.updateCredentialProfile({
            kind: "rest", id: "api", provider: "windows", revision: created.data.revision,
            fields: { authorization: { op: "set", value: "replacement" } },
        })
        expect(result).toMatchObject({ ok: false, error: { code: "stale_revision" } })
        expect(f.calls).toHaveLength(1)
    })

    test("masks stored Windows usernames and passwords in REST summaries", async (): Promise<void> => {
        const f = fixture()
        const result = await f.service.createCredentialProfile({
            kind: "rest", id: "api", provider: "windows", fields: { username: "private-user", password: SECRET },
        })
        if (!result.ok) throw new Error("Create failed")
        expect(result.data.configured).toEqual({ authorization: false, username: true, password: true })
        expect(JSON.stringify(result)).not.toContain(SECRET)
        expect(JSON.stringify(result)).not.toContain("private-user")
        expect(JSON.stringify(await f.service.listCredentialProfiles())).not.toContain(SECRET)
    })

    test("rejects native stamp drift before dispatch", async (): Promise<void> => {
        const f = fixture()
        const created = await f.service.createCredentialProfile({
            kind: "rest", id: "api", provider: "windows", fields: { authorization: SECRET },
        })
        if (!created.ok) throw new Error("Create failed")
        f.changeStamp()
        const result = await f.service.deleteCredentialProfile({
            kind: "rest", id: "api", provider: "windows", revision: created.data.revision, confirm: true,
        })
        expect(result).toMatchObject({ ok: false, error: { code: "stale_revision" } })
        expect(f.calls).toHaveLength(1)
    })

    test("lists incomplete and legacy-conflicted entries as read-only", async (): Promise<void> => {
        const service = createCredentialProfileService({
            platform: "win32",
            loadPolicy: async () => "windows",
            getWindowsIdentity: async () => PIN,
            windowsSplitInventory: async () => ({ status: "ok", configRevision: "a".repeat(64), profiles: [
                { kind: "ssh", id: "LEGACY", status: "legacy-conflict", fields: ["host"], nativeStamp: "missing" },
                { kind: "rest", id: "INCOMPLETE", status: "incomplete", fields: ["username"], nativeStamp: "missing" },
            ] }),
            windowsSplitRead: async () => { throw new Error("Unexpected read") },
            windowsSplitSet: async () => { throw new Error("Unexpected write") },
            windowsSplitDelete: async () => { throw new Error("Unexpected delete") },
        })
        const result = await service.listCredentialProfiles()
        if (!result.ok) throw new Error("Listing failed")
        expect(result.data.profiles).toHaveLength(2)
        expect(result.data.profiles.every((row): boolean => row.readOnly && row.revision === undefined)).toBe(true)
        expect(result.data.profiles.find((row): boolean => row.id === "INCOMPLETE")?.configured.username).toBe(true)
        const duplicate = await service.createCredentialProfile({
            kind: "rest", id: "incomplete", provider: "windows", fields: { authorization: SECRET },
        })
        expect(duplicate).toMatchObject({ ok: false, error: { code: "duplicate_profile" } })
    })

    test.each([
        ["failed", "write_failed"], ["stale", "stale_revision"], ["legacy-conflict", "profile_shadowed"],
        ["rolled-back", "rolled_back"], ["partial", "partial_write"], ["unknown", "unknown_write"],
    ] as const)("reports %s without exposing credentials", async (status, code): Promise<void> => {
        const f = fixture()
        f.setOutcome(status)
        const result = await f.service.createCredentialProfile({
            kind: "rest", id: "api", provider: "windows", fields: { authorization: SECRET },
        })
        expect(result).toMatchObject({ ok: false, error: { code } })
        expect(JSON.stringify(result)).not.toContain(SECRET)
    })
})
