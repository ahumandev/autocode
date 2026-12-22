import { createHash, randomUUID } from "node:crypto"
import { open, rename } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { TextDecoder } from "node:util"
import { applyEdits, findNodeAtLocation, modify, parseTree, visit, type Node, type ParseError } from "jsonc-parser/lib/esm/main.js"
import { resolveOpenCodePaths } from "../utils/paths"
import { normalizeCredentialId } from "./lookup"
import { MAX_PLAINTEXT_STORE_BYTES, resolvePlaintextCredentialStorePath, resolveTextCredentialStorePath } from "./plaintext"
import {
    acquireProvisionLock, readGuardedPosixFile, releaseOwnedFile, sanitizeProvisionError, withProvisionGate,
} from "./provision"
import { CredentialError, type CredentialKind, type CredentialProviderName } from "./types"
import { serializeCredentialEnvelope, validateCredentialProfile } from "./validation"
import { getWindowsProfilePin, type WindowsProfilePin } from "./windows"
import { runWindowsCredentialOperation } from "./windows-process"

export type ConfigProfileRevision = string
export type ConfigProfileTarget = { provider: CredentialProviderName; kind: CredentialKind; id: string }
export type ConfigProfileWriteResult = { status: "written"; revision: ConfigProfileRevision } | { status: "drift" }
export type ConfigProfileScope = { worktree: string }

function copyWindowsPin(pin: Readonly<WindowsProfilePin> | undefined): WindowsProfilePin | undefined {
    if (pin === undefined) return undefined
    if (process.platform !== "win32") throw new CredentialError("unsupported")
    if (typeof pin !== "object" || pin === null) throw new CredentialError("invalid")
    const sid = pin.sid
    const authenticationId = pin.authenticationId
    if (typeof sid !== "string" || typeof authenticationId !== "string"
        || /^S-\d+(?:-\d+)+$/.exec(sid)?.[0] !== sid
        || /^[0-9A-F]{16}$/.exec(authenticationId)?.[0] !== authenticationId) throw new CredentialError("invalid")
    return { sid, authenticationId }
}

export class ConfigProfileWriteError extends Error {
    constructor(readonly reason: "changed" | "comments") {
        super(reason === "changed" ? "Credential configuration changed before commit."
            : "Credential configuration edit would remove comments.")
        this.name = "ConfigProfileWriteError"
    }
}

function revision(contents: string | undefined): ConfigProfileRevision {
    return contents === undefined ? "missing" : createHash("sha256").update(contents, "utf8").digest("hex")
}

async function globalPath(provider?: "text"): Promise<string> {
    const root = resolveOpenCodePaths().globalConfigRoot
    if (!isAbsolute(root)) throw new CredentialError("invalid")
    if (provider !== undefined && provider !== "text") throw new CredentialError("invalid")
    const store = provider === "text" ? await resolveTextCredentialStorePath() : await resolvePlaintextCredentialStorePath()
    if (dirname(dirname(store)) !== resolve(root)) throw new CredentialError("denied")
    return join(resolve(root), "autocode.jsonc")
}

async function configPath(provider?: "text", scope?: ConfigProfileScope): Promise<string> {
    if (scope === undefined) return globalPath(provider)
    if (provider !== "text" || typeof scope.worktree !== "string" || !scope.worktree.isWellFormed()
        || scope.worktree.includes("\0") || !isAbsolute(scope.worktree)) throw new CredentialError("invalid")
    return join(resolve(scope.worktree), ".opencode", "autocode.jsonc")
}

function parseDocument(contents: string): Node {
    const errors: ParseError[] = []
    const root = parseTree(contents, errors, { allowTrailingComma: true })
    if (root?.type !== "object" || errors.length !== 0) throw new CredentialError("invalid")
    const pending = [root]
    while (pending.length > 0) {
        const node = pending.pop()
        if (node === undefined) throw new CredentialError("invalid")
        if (node.type === "object") {
            const keys = new Set<string>()
            for (const property of node.children ?? []) {
                const key = property.children?.[0]?.value
                if (typeof key !== "string" || keys.has(key)) throw new CredentialError("invalid")
                keys.add(key)
            }
        }
        pending.push(...node.children ?? [])
    }
    return root
}

function comments(contents: string): string[] {
    const result: string[] = []
    visit(contents, { onComment(offset: number, length: number): void { result.push(contents.slice(offset, offset + length)) } },
        { allowTrailingComma: true })
    return result
}

function checkedTarget(target: ConfigProfileTarget): string[] {
    const { provider, kind, id } = target
    if (provider !== "text" && provider !== "windows" && provider !== "linux") throw new CredentialError("invalid")
    if (normalizeCredentialId(kind, id) !== id) throw new CredentialError("invalid")
    return ["autocode", "credentials", provider, kind, id]
}

function checkedProfile(target: ConfigProfileTarget, profile: unknown): unknown {
    const fields = (JSON.parse(serializeCredentialEnvelope(target.kind, profile)) as { fields: Record<string, string> }).fields
    if (target.provider === "linux" && Object.keys(fields).length !== 0) throw new CredentialError("invalid")
    if (target.provider === "windows" && (Object.hasOwn(fields, "username") || Object.hasOwn(fields, "password"))) {
        throw new CredentialError("invalid")
    }
    if (target.provider === "text" && validateCredentialProfile(target.kind, fields).status !== "found") {
        throw new CredentialError("incomplete")
    }
    return fields
}

function edit(contents: string, targetPath: string[], value: unknown): string {
    const root = parseDocument(contents)
    for (let length = 1; length < targetPath.length; length++) {
        const node = findNodeAtLocation(root, targetPath.slice(0, length))
        if (node !== undefined && node.type !== "object") throw new CredentialError("invalid")
    }
    if (value === undefined && findNodeAtLocation(root, targetPath) === undefined) throw new CredentialError("missing")
    const result = applyEdits(contents, modify(contents, targetPath, value, {}))
    parseDocument(result)
    if (JSON.stringify(comments(contents)) !== JSON.stringify(comments(result))) throw new ConfigProfileWriteError("comments")
    if (Buffer.byteLength(result, "utf8") > MAX_PLAINTEXT_STORE_BYTES) throw new CredentialError("too_large")
    return result
}

async function readRevision(path: string, pin?: WindowsProfilePin): Promise<{ contents: string | undefined; revision: ConfigProfileRevision }> {
    if (pin !== undefined) {
        const response = await runWindowsCredentialOperation({
            operation: "profile-config-read", path, authenticationId: pin.authenticationId,
        }, { expectedSid: pin.sid })
        if (response.status === "missing" && response.nativeCode === 2) return { contents: undefined, revision: "missing" }
        if (response.status !== "ok" || typeof response.payload !== "string" || typeof response.stamp !== "string"
            || !/^[0-9A-F]{64}$/.test(response.stamp)
            || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(response.payload)
            || response.payload.length > Math.ceil(MAX_PLAINTEXT_STORE_BYTES / 3) * 4) throw new CredentialError("failed")
        const bytes = Buffer.from(response.payload, "base64")
        try {
            if (bytes.length > MAX_PLAINTEXT_STORE_BYTES || bytes.toString("base64") !== response.payload
                || createHash("sha256").update(bytes).digest("hex").toUpperCase() !== response.stamp) {
                throw new CredentialError("failed")
            }
            const contents = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
            return { contents, revision: response.stamp.toLowerCase() }
        } finally {
            bytes.fill(0)
        }
    }
    const file = await readGuardedPosixFile(path)
    const contents = file.status === "found" ? file.contents : undefined
    return { contents, revision: revision(contents) }
}

function sanitized(error: unknown): Error {
    if (error instanceof ConfigProfileWriteError) return new ConfigProfileWriteError(error.reason)
    return sanitizeProvisionError(error)
}

export async function readConfigProfileRevision(
    pin?: Readonly<WindowsProfilePin>, provider?: "text" | "native", scope?: ConfigProfileScope,
): Promise<ConfigProfileRevision> {
    try {
        const suppliedPin = copyWindowsPin(pin)
        if (provider !== undefined && provider !== "text" && provider !== "native") throw new CredentialError("invalid")
        const path = await configPath(provider === "text" || (provider === undefined && suppliedPin === undefined) ? "text" : undefined, scope)
        const effectivePin = suppliedPin ?? (process.platform === "win32" ? await getWindowsProfilePin() : undefined)
        const snapshot = await readRevision(path, effectivePin)
        if (snapshot.contents !== undefined) parseDocument(snapshot.contents)
        return snapshot.revision
    } catch (error: unknown) {
        throw sanitized(error)
    }
}

export async function setConfigProfile(
    target: ConfigProfileTarget, profile: unknown, expected: ConfigProfileRevision, pin?: Readonly<WindowsProfilePin>, scope?: ConfigProfileScope,
): Promise<ConfigProfileWriteResult> {
    try {
        return await mutate(target, checkedProfile(target, profile), expected, pin, scope)
    } catch (error: unknown) {
        throw sanitized(error)
    }
}

export async function deleteConfigProfile(
    target: ConfigProfileTarget, expected: ConfigProfileRevision, pin?: Readonly<WindowsProfilePin>, scope?: ConfigProfileScope,
): Promise<ConfigProfileWriteResult> {
    try {
        return await mutate(target, undefined, expected, pin, scope)
    } catch (error: unknown) {
        throw sanitized(error)
    }
}

async function mutate(
    target: ConfigProfileTarget, value: unknown, expected: string, pin?: Readonly<WindowsProfilePin>, scope?: ConfigProfileScope,
): Promise<ConfigProfileWriteResult> {
    const suppliedPin = copyWindowsPin(pin)
    const targetPath = checkedTarget(target)
    if (typeof expected !== "string" || (expected !== "missing" && !/^[0-9a-f]{64}$/.test(expected))) {
        throw new CredentialError("invalid")
    }
    const provider = target.provider === "text" ? "text" : undefined
    const path = await configPath(provider, scope)
    if (process.platform === "win32") return mutateWindows(path, targetPath, value, expected, provider, suppliedPin, scope)
    await readRevision(path)
    let outcome: ConfigProfileWriteResult = { status: "drift" }
    await withProvisionGate(path, async (): Promise<void> => {
        const lock = await acquireProvisionLock(join(dirname(path), ".autocode-config-profiles.lock"))
        let committed = false
        try {
            if (await configPath(provider, scope) !== path) throw new CredentialError("denied")
            const before = await readRevision(path)
            if (before.revision !== expected) throw new ConfigProfileWriteError("changed")
            const contents = edit(before.contents ?? "{}", targetPath, value)
            const temporaryPath = join(dirname(path), `.autocode-config-${randomUUID()}.tmp`)
            const file = await open(temporaryPath, "wx", 0o600)
            let closeFailed = false
            try {
                const info = await file.stat()
                if (typeof process.getuid !== "function" || info.uid !== process.getuid()
                    || !info.isFile() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600) {
                    throw new CredentialError("denied")
                }
                await file.writeFile(contents, "utf8")
                await file.sync()
                if (await configPath(provider, scope) !== path || (await readRevision(path)).revision !== expected) {
                    throw new ConfigProfileWriteError("changed")
                }
                // External writers can still race between the final revision check and rename.
                await rename(temporaryPath, path)
                committed = true
            } finally {
                if (committed) {
                    try { await file.close() } catch { closeFailed = true }
                }
                else await releaseOwnedFile(temporaryPath, file)
            }
            try {
                const after = await readRevision(path)
                outcome = !closeFailed && after.revision === revision(contents)
                    ? { status: "written", revision: after.revision } : { status: "drift" }
            } catch {
                outcome = { status: "drift" }
            }
        } finally {
            try {
                await releaseOwnedFile(join(dirname(path), ".autocode-config-profiles.lock"), lock)
            } catch (error: unknown) {
                if (!committed) throw error
                outcome = { status: "drift" }
            }
        }
    })
    return outcome
}

async function mutateWindows(
    path: string, targetPath: string[], value: unknown, expected: string, provider: "text" | undefined,
    suppliedPin?: WindowsProfilePin, scope?: ConfigProfileScope,
): Promise<ConfigProfileWriteResult> {
    const pin = suppliedPin ?? await getWindowsProfilePin()
    let outcome: ConfigProfileWriteResult = { status: "drift" }
    await withProvisionGate(path, async (): Promise<void> => {
        if (await configPath(provider, scope) !== path) throw new CredentialError("denied")
        const before = await readRevision(path, pin)
        if (before.revision !== expected) throw new ConfigProfileWriteError("changed")
        const contents = edit(before.contents ?? "{}", targetPath, value)
        if (await configPath(provider, scope) !== path) throw new CredentialError("denied")
        const bytes = Buffer.from(contents, "utf8")
        try {
            try {
                const result = await runWindowsCredentialOperation({
                    operation: "profile-config-write", path, payload: bytes.toString("base64"),
                    authenticationId: pin.authenticationId, expectedStamp: expected === "missing" ? expected : expected.toUpperCase(),
                }, { expectedSid: pin.sid })
                if (result.status !== "ok") return
                if (await configPath(provider, scope) !== path) return
                const after = await readRevision(path, pin)
                if (after.revision === revision(contents) && await configPath(provider, scope) === path) {
                    outcome = { status: "written", revision: after.revision }
                }
            } catch {
                // A failed helper may already have replaced the file or left a staged artifact.
                outcome = { status: "drift" }
            }
        } finally {
            bytes.fill(0)
        }
    })
    return outcome
}
