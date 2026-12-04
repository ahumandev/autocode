import { describe, expect, test } from "bun:test"
import { createCredentialResolver } from "./resolver"
import { CredentialError, isCredentialProviderPolicy, type CredentialProvider } from "./types"

describe("credential provider policy names", (): void => {
    test("accepts only the current policy values", (): void => {
        for (const value of ["auto", "text", "windows", "linux"]) expect(isCredentialProviderPolicy(value)).toBe(true)
        for (const value of ["plaintext", "windows-credential-manager", "linux-secret-service", "", "TEXT"]) {
            expect(isCredentialProviderPolicy(value)).toBe(false)
        }
    })

    test("auto reads fall back after a native miss but not after denied access", async (): Promise<void> => {
        let textReads = 0
        const text: CredentialProvider = {
            async read() {
                textReads++
                return { status: "found", profile: { authorization: "synthetic" } }
            },
        }
        const missing: CredentialProvider = { async read() { return { status: "missing" } } }
        const resolver = createCredentialResolver({ platform: "win32", provider: "auto", providers: { windows: missing, text }, warn: (): void => {} })
        expect((await resolver.resolve("rest", "api")).provider).toBe("text")
        expect(textReads).toBe(1)
        const denied: CredentialProvider = { async read() { throw new CredentialError("denied") } }
        const blocked = createCredentialResolver({ platform: "win32", provider: "auto", providers: { windows: denied, text } })
        await expect(blocked.resolve("rest", "api")).rejects.toMatchObject({ code: "denied" })
        expect(textReads).toBe(1)
    })
})
