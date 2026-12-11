import { describe, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import {
    createLinuxSecretServiceWriter,
    LinuxProfilePartialError,
    LinuxProfilePreconditionError,
    type LinuxSecretServiceCall,
    type LinuxSecretServiceWriteTransport,
    type LinuxSecretServiceWriteTransportFactory,
} from "./linux"
import { CredentialError, type CredentialKind } from "./types"

const profiles = {
    ssh: { host: "host", username: "user", port: "22", keyfile: "key", agent: "false", password: "secret", keypass: "pass" },
    db: { connection: "connection", username: "user", password: "secret" },
    rest: { authorization: "secret", username: "user", password: "pass" },
}

class FakeTransport implements LinuxSecretServiceWriteTransport {
    stored?: { kind: CredentialKind; id: string; profile: unknown }
    mutations = 0
    searchCount = 0
    changeOnRecheck = false
    locked = false
    duplicate = false
    failMutation = false
    prompt = false
    closeFails = false
    lastPayload?: Buffer

    async connect(_address: string): Promise<void> {}
    assertPrimary(): void {}
    assertTransport(): void {}
    stopPrimaryTimer(): void {}
    isLive(): boolean { return true }
    dispose(): CredentialError | undefined { return undefined }

    async call(call: LinuxSecretServiceCall): Promise<unknown[]> {
        switch (call.member) {
            case "Hello": return [":1.1"]
            case "GetNameOwner": return [":1.2"]
            case "SearchItems":
                this.searchCount++
                if (this.duplicate) return [["/item", "/item2"], []]
                if (this.changeOnRecheck && this.searchCount === 2) return [["/other"], []]
                return [this.stored === undefined ? [] : ["/item"], this.locked ? ["/locked"] : []]
            case "Get":
                if (call.body[1] === "Locked") return [{ signature: "b", value: false }]
                return [{ signature: "a{ss}", value: {
                    application: "autocode", kind: this.stored?.kind, profile: this.stored?.id,
                } }]
            case "OpenSession": return [{ signature: "s", value: "" }, "/session"]
            case "GetSecret": return [["/session", Buffer.alloc(0), Buffer.from(JSON.stringify({
                version: 1, kind: this.stored?.kind, fields: this.stored?.profile,
            })), "application/json"]]
            case "ReadAlias": return ["/collection"]
            case "CreateItem":
            case "SetSecret": {
                this.mutations++
                if (this.failMutation) throw new Error("secret")
                const tuple = call.body[call.member === "CreateItem" ? 1 : 0] as unknown[]
                const bytes = tuple[2] as Buffer
                this.lastPayload = bytes
                const envelope = JSON.parse(bytes.toString("utf8")) as { kind: CredentialKind; fields: unknown }
                const id = this.stored?.id ?? "TEST"
                this.stored = { kind: envelope.kind, id, profile: envelope.fields }
                return call.member === "CreateItem" ? ["/item", this.prompt ? "/prompt" : "/"] : []
            }
            case "Delete":
                this.mutations++
                if (this.failMutation) throw new Error("secret")
                this.stored = undefined
                return [this.prompt ? "/prompt" : "/"]
            case "Close":
                if (this.closeFails) throw new Error("secret")
                return []
            default: throw new Error("Unexpected call")
        }
    }
}

function factory(transport: FakeTransport): LinuxSecretServiceWriteTransportFactory {
    return {
        create(): { transport: FakeTransport; variant(signature: string, value: unknown): unknown } {
            return { transport, variant: (signature: string, value: unknown): unknown => ({ signature, value }) }
        },
    }
}

describe("Linux Secret Service profile writer", () => {
    for (const kind of ["ssh", "db", "rest"] as const) {
        test(`creates, updates and deletes full ${kind} profiles`, async () => {
            const transport = new FakeTransport()
            const writer = createLinuxSecretServiceWriter(undefined, factory(transport))
            const missing = { kind, id: "TEST", status: "missing" } as const
            await writer.write(kind, "TEST", profiles[kind], missing)
            expect(transport.stored?.profile).toEqual(profiles[kind])
            expect(transport.lastPayload?.every((byte: number): boolean => byte === 0)).toBe(true)
            const found = { kind, id: "TEST", status: "found", profile: profiles[kind] } as const
            await writer.write(kind, "TEST", profiles[kind], found)
            expect(transport.stored?.profile).toEqual(profiles[kind])
            await writer.delete(kind, "TEST", found)
            expect(transport.stored).toBeUndefined()
        })
    }

    test("rejects invalid and incomplete profiles before transport creation", async () => {
        const transport = new FakeTransport()
        const writer = createLinuxSecretServiceWriter(undefined, factory(transport))
        const guard = { kind: "ssh", id: "TEST", status: "missing" } as const
        await expect(writer.write("ssh", "TEST", { password: "secret" }, guard)).rejects.toMatchObject({ code: "incomplete" })
        await expect(writer.write("ssh", "test", profiles.ssh, guard)).rejects.toMatchObject({ code: "invalid" })
        await expect(writer.write("ssh", "TEST", { ...profiles.ssh, extra: "secret" }, guard)).rejects.toMatchObject({ code: "invalid" })
        expect(transport.searchCount).toBe(0)
    })

    test("rejects stale guards and changed item identity without mutation", async () => {
        const transport = new FakeTransport()
        transport.stored = { kind: "ssh", id: "TEST", profile: profiles.ssh }
        const writer = createLinuxSecretServiceWriter(undefined, factory(transport))
        const missing = { kind: "ssh", id: "TEST", status: "missing" } as const
        await expect(writer.write("ssh", "TEST", profiles.ssh, missing)).rejects.toBeInstanceOf(LinuxProfilePreconditionError)
        const stale = { kind: "ssh", id: "TEST", status: "found", profile: { host: "old" } } as const
        await expect(writer.delete("ssh", "TEST", stale)).rejects.toBeInstanceOf(LinuxProfilePreconditionError)
        transport.searchCount = 0
        transport.changeOnRecheck = true
        const found = { kind: "ssh", id: "TEST", status: "found", profile: profiles.ssh } as const
        await expect(writer.delete("ssh", "TEST", found)).rejects.toBeInstanceOf(LinuxProfilePreconditionError)
        expect(transport.mutations).toBe(0)
    })

    test("rejects locked or duplicate matches without mutation", async () => {
        const transport = new FakeTransport()
        const writer = createLinuxSecretServiceWriter(undefined, factory(transport))
        const guard = { kind: "ssh", id: "TEST", status: "missing" } as const
        transport.locked = true
        await expect(writer.write("ssh", "TEST", profiles.ssh, guard)).rejects.toMatchObject({ code: "locked" })
        transport.locked = false
        transport.duplicate = true
        await expect(writer.write("ssh", "TEST", profiles.ssh, guard)).rejects.toMatchObject({ code: "invalid" })
        expect(transport.mutations).toBe(0)
    })

    test("fails closed and sanitizes transport initialization errors", async () => {
        const writer = createLinuxSecretServiceWriter(undefined, {
            create(): never { throw new Error("secret") },
        })
        const guard = { kind: "ssh", id: "TEST", status: "missing" } as const
        try {
            await writer.write("ssh", "TEST", profiles.ssh, guard)
            throw new Error("Expected failure")
        } catch (error: unknown) {
            expect(error).toBeInstanceOf(CredentialError)
            expect((error as CredentialError).code).toBe("failed")
            expect((error as Error).message).not.toContain("secret")
        }
    })

    test("reports sanitized partial errors for mutation, prompt and cleanup failures", async () => {
        for (const failure of ["failMutation", "prompt", "closeFails"] as const) {
            const transport = new FakeTransport()
            transport[failure] = true
            const writer = createLinuxSecretServiceWriter(undefined, factory(transport))
            const guard = { kind: "ssh", id: "TEST", status: "missing" } as const
            try {
                await writer.write("ssh", "TEST", profiles.ssh, guard)
                throw new Error("Expected failure")
            } catch (error: unknown) {
                expect(error).toBeInstanceOf(LinuxProfilePartialError)
                expect((error as Error).message).not.toContain("secret")
                expect(transport.lastPayload?.every((byte: number): boolean => byte === 0) ?? true).toBe(true)
            }
        }
    })
})
