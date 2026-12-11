import { describe, expect, test } from "bun:test"
import { validateCredentialConfigBranches } from "./config-profiles"

describe("credential configuration branches", (): void => {
    test("validates partial profiles for all credential kinds without requiring completeness", (): void => {
        const branches = {
            text: {
                db: { DATABASE: { connection: "db", username: "user", password: "secret" } },
                rest: { API: { authorization: "token" } },
                ssh: { SERVER: { host: "host", keypass: "phrase" } },
            },
            windows: {
                db: { DATABASE: { connection: "db" } },
                rest: { API: { authorization: "token" } },
                ssh: { SERVER: { host: "host", keypass: "phrase" } },
            },
            linux: { db: { DATABASE: {} } },
        }
        expect(validateCredentialConfigBranches(branches)).toEqual(branches)
    })

    test("rejects invalid branches, fields, identifiers, and native secrets with sanitized errors", (): void => {
        const canary = "config-secret-canary"
        const invalid = [
            { other: {} }, { text: [] }, { text: { other: {} } },
            { text: { db: { lowercase: { connection: canary } } } },
            { text: { db: { DATABASE: { unexpected: canary } } } },
            { text: { db: { DATABASE: { password: 1 } } } },
            { windows: { db: { DATABASE: { username: canary } } } },
            { windows: { ssh: { SERVER: { password: canary } } } },
            { linux: { rest: { API: { authorization: canary } } } },
        ]
        for (const input of invalid) {
            try {
                validateCredentialConfigBranches(input)
                throw new Error("Expected invalid credential configuration")
            } catch (error: unknown) {
                expect(error).toMatchObject({ code: "invalid" })
                expect(String(error)).not.toContain(canary)
            }
        }
    })
})
