import { describe, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { CredentialError } from "./types"
import type { WindowsCredentialPair } from "./windows"
import {
    createWindowsCredentialProvider,
    deleteGuardedWindowsCredentialPair,
    deleteWindowsProfile,
    enumerateWindowsCredentialPairs,
    getWindowsProfilePin,
    readWindowsCredentialPair,
    writeGuardedWindowsCredentialPair,
    writeWindowsProfile,
} from "./windows"

describe("Windows credential pairs", (): void => {
    test("native helper uses separate fields and checks the pair marker", async (): Promise<void> => {
        const helper = await readFile(new URL("./windows-credentials.ps1", import.meta.url), "utf8")
        expect(helper).toContain("credential.UserName = usernamePointer;")
        expect(helper).toContain('byte[] bytes = Utf16.GetBytes(hasPassword ? RequiredString(request, "password") : "");')
        expect(helper).toContain('comment == PairComment || comment == PairComment + "/username"')
        expect(helper).toContain("PairStamp(username, bytes, hasUsername, hasPassword)")
        expect(helper).toContain("fields.Count >= 8")
    })

    test.skipIf(process.platform !== "win32")("round trips guarded native pairs without changing legacy profiles", async (): Promise<void> => {
        const id = `PAIR_${randomUUID().replaceAll("-", "_").toUpperCase()}`
        const pin = await getWindowsProfilePin()
        const pair = { username: "user_例🧪", password: "synthetic_漢🧪\0tail" }
        const legacy = { connection: "synthetic-connection", username: "legacy-user", password: "legacy-password" }
        let legacyWritten = false
        try {
            expect(await readWindowsCredentialPair("db", id, pin)).toEqual({ status: "missing" })
            await writeWindowsProfile("db", id, legacy, { expectedSid: pin.sid })
            legacyWritten = true
            await writeGuardedWindowsCredentialPair("db", id, pair, pin, "missing")
            expect(await enumerateWindowsCredentialPairs("db", pin)).toContain(id)
            const result = await readWindowsCredentialPair("db", id, pin)
            expect(result.status).toBe("found")
            if (result.status !== "found") throw new Error("Pair missing")
            expect(result.pair).toEqual(pair)
            const name = Buffer.from(pair.username, "utf16le")
            const password = Buffer.from(pair.password, "utf16le")
            const length = Buffer.alloc(4)
            length.writeUInt32LE(name.length)
            expect(result.stamp).toBe(createHash("sha256").update(length).update(name).update(password).digest("hex").toUpperCase())
            name.fill(0)
            password.fill(0)
            expect(JSON.stringify(result)).not.toContain(result.stamp)
            expect(await createWindowsCredentialProvider({ expectedSid: pin.sid }).read("db", id))
                .toEqual({ status: "found", profile: legacy })
            await expect(writeGuardedWindowsCredentialPair("db", id, pair, pin, "missing")).rejects.toBeInstanceOf(CredentialError)
            const changed = { ...pair, username: "another-user" }
            await writeGuardedWindowsCredentialPair("db", id, changed, pin, result.stamp)
            const updated = await readWindowsCredentialPair("db", id, pin)
            expect(updated.status).toBe("found")
            if (updated.status !== "found") throw new Error("Updated pair missing")
            expect(updated.pair).toEqual(changed)
            expect(updated.stamp).not.toBe(result.stamp)
            const wrongPin = { ...pin, authenticationId: pin.authenticationId === "0000000000000000"
                ? "0000000000000001" : "0000000000000000" }
            await expect(readWindowsCredentialPair("db", id, wrongPin)).rejects.toMatchObject({ code: "denied" })
            await expect(deleteGuardedWindowsCredentialPair("db", id, pin, result.stamp)).rejects.toBeInstanceOf(CredentialError)
            await expect(writeGuardedWindowsCredentialPair("db", id, { ...pair, password: "x".repeat(1281) }, pin, updated.stamp))
                .rejects.toMatchObject({ code: "too_large" })
            await expect(writeGuardedWindowsCredentialPair("db", id, { ...pair, username: "bad\0name" }, pin, updated.stamp))
                .rejects.toMatchObject({ code: "invalid" })
            const boundary = { ...pair, password: "x".repeat(1280) }
            await writeGuardedWindowsCredentialPair("db", id, boundary, pin, updated.stamp)
            const maximum = await readWindowsCredentialPair("db", id, pin)
            expect(maximum.status).toBe("found")
            if (maximum.status !== "found") throw new Error("Maximum pair missing")
            expect(maximum.pair).toEqual(boundary)
            let previousStamp = maximum.stamp
            const stamps = new Set<string>()
            for (const partial of [
                { username: "" }, { username: "", password: "" }, { password: "" },
                { password: "synthetic-only-password" }, { username: "only-user" },
                { username: "only-user", password: "" },
            ] satisfies WindowsCredentialPair[]) {
                await writeGuardedWindowsCredentialPair("db", id, partial, pin, previousStamp)
                const observed = await readWindowsCredentialPair("db", id, pin)
                if (observed.status !== "found") throw new Error("Partial pair missing")
                expect(observed.pair).toEqual(partial)
                expect(stamps.has(observed.stamp)).toBe(false)
                stamps.add(observed.stamp)
                previousStamp = observed.stamp
            }
        } finally {
            const current = await readWindowsCredentialPair("db", id, pin)
            if (current.status === "found") await deleteGuardedWindowsCredentialPair("db", id, pin, current.stamp)
            if (legacyWritten) await deleteWindowsProfile("db", id, { expectedSid: pin.sid })
        }
    }, 180_000)
})
