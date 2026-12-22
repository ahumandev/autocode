import { describe, expect, test } from "bun:test"
import {
    CredentialError,
    type CredentialErrorCode,
    type CredentialKind,
    type CredentialProvider,
    type CredentialProviderPolicy,
    type CredentialReadResult,
} from "../credentials/types"
import { createCredentialProfileService, type CredentialServiceProvider } from "./credentials"

const SECRET = "synthetic-inventory-secret-canary"
const PARTIAL_ID = "PARTIAL_FIXTURE"

function credentialError(code: CredentialErrorCode): CredentialError {
    const error = new CredentialError(code)
    error.message = SECRET
    error.stack = SECRET
    Object.assign(error, { profile: SECRET })
    return error
}

async function assertInventoryFailure(
    policy: CredentialProviderPolicy,
    errors: Partial<Record<CredentialServiceProvider, unknown>>,
    category?: string,
): Promise<void> {
    const calls: string[] = []
    const writes: string[] = []
    const reads: string[] = []
    const warnings: unknown[][] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]): void => { warnings.push(args) }
    try {
        const service = createCredentialProfileService({
            platform: "linux",
            loadPolicy: async (): Promise<CredentialProviderPolicy> => policy,
            createProvider: async (name: CredentialServiceProvider): Promise<CredentialProvider> => ({
                async enumerate(kind: CredentialKind): Promise<string[]> {
                    calls.push(`${name}/${kind}`)
                    if (kind === "db") return [PARTIAL_ID]
                    throw errors[name]
                },
                async read(kind: CredentialKind, id: string): Promise<CredentialReadResult> {
                    reads.push(`${name}/${kind}/${id}`)
                    return { status: "found", profile: { connection: "postgres://localhost/fixture" } }
                },
            }),
            linuxWriter: {
                async write(): Promise<void> { writes.push("linux/write") },
                async delete(): Promise<void> { writes.push("linux/delete") },
            },
            writePlaintextAtomic: async (): Promise<void> => { writes.push("text/write") },
            deletePlaintextAtomic: async (): Promise<void> => { writes.push("text/delete") },
        })
        const expectedWarnings = category === undefined ? [] : [[`autocode: credential inventory text failed: ${category}`]]
        const expectedCalls = policy === "auto"
            ? ["linux/db", "linux/rest", "text/db", "text/rest"]
            : [`${policy}/db`, `${policy}/rest`]

        const listing = await service.listCredentialProfiles()
        expect(listing.ok).toBe(true)
        if (!listing.ok) throw new Error("Expected inventory listing")
        expect(listing.data.profiles).toEqual([])
        expect(listing.data.createDestination).toBeUndefined()
        for (const provider of policy === "auto" ? ["linux", "text"] : [policy]) {
            expect(listing.data.providers.find((item): boolean => item.provider === provider)).toMatchObject({
                unavailable: true,
                truncated: provider === "text" && category === "too_large",
            })
        }
        expect(calls).toEqual(expectedCalls)
        expect(reads).toEqual([])
        expect(warnings.splice(0)).toEqual(expectedWarnings)
        expect(JSON.stringify(listing)).not.toContain(SECRET)

        const result = await service.createCredentialProfile({
            kind: "rest",
            id: "new_fixture",
            provider: policy === "linux" ? "linux" : "text",
            fields: { authorization: SECRET },
            confirmPlaintext: true,
        })
        expect(result.ok).toBe(false)
        if (result.ok) throw new Error("Expected provider failure")
        expect(result.error.code).toBe("provider_unavailable")
        expect(JSON.stringify(result)).not.toContain(SECRET)
        expect(calls).toEqual([...expectedCalls, ...expectedCalls])
        expect(reads).toEqual([])
        expect(writes).toEqual([])
        expect(warnings).toEqual(expectedWarnings)
        expect(JSON.stringify(warnings)).not.toContain(SECRET)
    } finally {
        console.warn = originalWarn
    }
}

describe("credential inventory failure warning policy", (): void => {
    test("keeps Linux inventory failures silent and blocks native writes", async (): Promise<void> => {
        await assertInventoryFailure("linux", { linux: credentialError("denied") })
    })

    test("warns only for text when both auto inventories fail", async (): Promise<void> => {
        await assertInventoryFailure("auto", {
            linux: credentialError("locked"),
            text: credentialError("denied"),
        }, "denied")
    })

    test.each([
        "denied", "too_large", "locked", "invalid", "unsafe_location",
        "failed", "missing", "incomplete", "unavailable", "unsupported",
    ] as const)("warns with allowlisted text category %s", async (code: CredentialErrorCode): Promise<void> => {
        await assertInventoryFailure("text", { text: credentialError(code) }, code)
    })

    test("sanitizes unknown text inventory errors", async (): Promise<void> => {
        const invalidCode = credentialError("failed")
        Object.defineProperty(invalidCode, "code", { value: SECRET })
        const getterCode = credentialError("failed")
        Object.defineProperty(getterCode, "code", { get: (): never => { throw new Error(SECRET) } })
        const revoked = Proxy.revocable({}, {})
        revoked.revoke()
        for (const error of [new Error(SECRET), invalidCode, getterCode, revoked.proxy]) {
            await assertInventoryFailure("text", { text: error }, "unknown")
        }
    })
})
