import { Buffer } from "node:buffer"
import { realpathSync, writeSync } from "node:fs"
import { resolve } from "node:path"
import type { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { TextDecoder, types } from "node:util"
import { writePlaintextProfile } from "./credentials/provision"
import { createGuardedCliDependencies, GUARDED_ERROR_MESSAGES, GuardedCliError, runGuardedCredentialsCli } from "./credentials/guarded-cli"
import { createCredentialListingErrorResponse, formatCredentialListing } from "./credentials/listing"
import { createRuntimeCredentialResolver } from "./credentials/runtime"
import { inventoryWindowsSplitProfiles } from "./credentials/windows-split-inventory"
import { deleteGuardedWindowsSplitProfile, setGuardedWindowsSplitProfile, type WindowsSplitExpectedRevisions, type WindowsSplitProvisionResult } from "./credentials/windows-split-provision"
import {
    CredentialError,
    MAX_CREDENTIAL_ENVELOPE_BYTES,
    MAX_CREDENTIAL_FIELD_BYTES,
    type CredentialErrorCode,
    type CredentialKind,
    type CredentialResolver,
} from "./credentials/types"
import { validateCredentialProfile } from "./credentials/validation"
import {
    getWindowsCredentialIdentity,
    getWindowsProfilePin,
    type writeWindowsProfile,
    type WindowsCredentialIdentity,
    type WindowsProfilePin,
} from "./credentials/windows"
import { buildEnvVarName, normalizeEnvKey } from "./utils/envkey"

export type CredentialsCliInput = Readable & {
    readonly isTTY?: boolean
    readonly isRaw?: boolean
    setRawMode?: (mode: boolean) => unknown
}

export interface CredentialsCliOutput {
    readonly isTTY?: boolean
    write(text: string): void
}

export interface CredentialsCliDependencies {
    stdin?: CredentialsCliInput
    stdout?: CredentialsCliOutput
    stderr?: CredentialsCliOutput
    promptOutput?: CredentialsCliOutput
    env?: Readonly<Record<string, string | undefined>>
    platform?: NodeJS.Platform
    getWindowsCredentialIdentity?: typeof getWindowsCredentialIdentity
    getWindowsProfilePin?: typeof getWindowsProfilePin
    inventoryWindowsSplitProfiles?: typeof inventoryWindowsSplitProfiles
    setGuardedWindowsSplitProfile?: typeof setGuardedWindowsSplitProfile
    deleteGuardedWindowsSplitProfile?: typeof deleteGuardedWindowsSplitProfile
    writeWindowsProfile?: typeof writeWindowsProfile
    writePlaintextProfile?: typeof writePlaintextProfile
    credentialResolver?: CredentialResolver
}

type CliErrorReason = "usage" | "tty" | "interactive" | "sid" | "aborted" | "stale" | "legacy" | "rollback" | "partial" | "unknown" | "confirmation"
type WriteProvider = "windows" | "linux" | "text"

interface WriteCommand {
    command: "set" | "import-env"
    provider: WriteProvider
    kind: CredentialKind
    id: string
    expectedSid?: string
    stdin: boolean
}

class CliError extends Error {
    constructor(readonly reason: CliErrorReason) {
        super(FAILURE_MESSAGE)
    }
}

const CONTEXT_GUIDANCE = "Warning: Run under the actual OpenCode service logon context; matching SID alone does not prove the same logon session."
const PLAINTEXT_WARNING = "Warning: Plaintext credentials are stored unencrypted at the fixed global credential path."
const FAILURE_MESSAGE = "Credential setup failed."
const CLI_ERROR_MESSAGES: Readonly<Record<CliErrorReason, string>> = {
    usage: "Invalid credentials command or options. Use --help.",
    tty: "Hidden input requires stdin and prompt output TTYs with working raw-mode support. Use --stdin instead.",
    interactive: "Guarded changes require stdin and prompt output TTYs with working raw-mode support.",
    sid: "Windows writes require a nonempty --expected-sid matching the current token.",
    aborted: "Credential setup aborted.",
    stale: "Credential profile changed; review and retry.",
    legacy: "A legacy Windows credential conflicts with this profile; no changes were made.",
    rollback: "Credential write failed; the native change was rolled back.",
    partial: "Credential change is partial; inspect both stores before retrying.",
    unknown: "Credential change outcome is unknown; inspect both stores before retrying.",
    confirmation: "Replacing a Windows profile requires interactive confirmation; --stdin cannot be used.",
}
const CREDENTIAL_ERROR_MESSAGES: Readonly<Record<CredentialErrorCode, string>> = {
    locked: "Credential store is locked.",
    denied: "Credential access or identity assertion denied.",
    invalid: "Invalid credential profile or ID.",
    unsafe_location: "Plaintext credentials require a private global configuration directory outside workspaces and Git repositories.",
    too_large: "Credential input exceeds the supported size limit.",
    failed: FAILURE_MESSAGE,
    missing: "Credential profile is missing.",
    incomplete: "Credential profile is incomplete.",
    unavailable: "Credential provider is unavailable.",
    unsupported: "Credential setup or identity assertion is unsupported on this platform.",
}
const HELP = `Usage:
  autocode credentials identity
  autocode credentials list
  autocode credentials inspect
  autocode credentials create|update|delete --kind ssh|db|rest --key ID [--expected-sid SID]
  autocode credentials delete --provider windows --kind ssh|db|rest --key ID --expected-sid SID
  autocode credentials provider-policy [set windows|linux|text | reset]
  autocode credentials set --provider windows|linux|text|windows-credential-manager|plaintext --kind ssh|db|rest --key ID [--expected-sid SID] [--stdin]
  autocode credentials import-env --provider windows|linux|text|windows-credential-manager|plaintext --kind ssh|db|rest --key ID [--expected-sid SID]

identity shows the Windows service account and SID; list shows available credential profiles.
inspect shows UI profile metadata without stored field values.
create, update, delete, and provider-policy changes require interactive review and confirmation.
create and update accept hidden JSON fields; update uses {"field":{"op":"keep"|"clear"|"set","value":"..."}}.
Omit value for keep and clear. Creation uses {"field":"value"}.
Text set and import-env overwrite existing profiles without guarded create/update checks and write legacy records.
Legacy Windows records may be shadowed by newer Windows credential pairs.
Guarded create, update, and delete require a writable profile service; unavailable stores are not modified.
Guarded text writes use the global configuration on supported platforms.
Windows set and import-env use guarded split storage; replacing a profile requires interactive confirmation.
Windows set --stdin cannot replace an existing profile.
Explicit Windows delete requires interactive confirmation; split-store writes are not atomic.
The new text layout stores fields in global autocode.credentials.text.KIND.ID.
The new Windows layout stores username and password natively and other fields in global autocode.credentials.windows.KIND.ID.
Windows writes require --expected-sid, checked before input and again at write time.
For non-Windows plaintext writes, omit --expected-sid. Linux set and import-env are unsupported.
Guarded Linux create, update, and delete use Secret Service without plaintext fallback.
set prompts every field with hidden input; empty terminal fields are omitted.
--stdin accepts a raw UTF-8 profile JSON object, at most 65,536 bytes.
import-env reads only the selected profile's exact AUTOCODE environment keys.
stdin and environment input preserve explicit empty strings.
${PLAINTEXT_WARNING}
${CONTEXT_GUIDANCE}
`
const AUTOCODE_HELP = `Usage:
  autocode --help
  autocode credentials --help

Commands:
  credentials  List and manage credential profiles.

AutoCode also runs as an OpenCode plugin.
`
const PROFILE_FIELDS: Readonly<Record<CredentialKind, readonly { name: string; label: string }[]>> = {
    ssh: [
        { name: "host", label: "Host (hidden): " },
        { name: "username", label: "Username (hidden): " },
        { name: "port", label: "Port (hidden): " },
        { name: "keyfile", label: "Keyfile (hidden): " },
        { name: "agent", label: "Agent (hidden): " },
        { name: "password", label: "Password (hidden): " },
        { name: "keypass", label: "Key passphrase (hidden): " },
    ],
    db: [
        { name: "connection", label: "Connection (hidden): " },
        { name: "username", label: "Username (hidden): " },
        { name: "password", label: "Password (hidden): " },
    ],
    rest: [
        { name: "authorization", label: "Authorization (hidden): " },
        { name: "username", label: "Username (hidden): " },
        { name: "password", label: "Password (hidden): " },
    ],
}

function parseCommand(args: readonly string[]): WriteCommand | "identity" | "list" | "help" {
    const command = args[0]
    const knownCommand = command === "identity" || command === "list" || command === "set" || command === "import-env"
        || command === "inspect" || command === "create" || command === "update" || command === "delete" || command === "provider-policy"
    if ((args.length === 1 && (command === "--help" || command === "-h"))
        || (args.length === 2 && knownCommand && (args[1] === "--help" || args[1] === "-h"))) {
        return "help"
    }
    if (command === "identity" && args.length === 1) {
        return "identity"
    }
    if (command === "list" && args.length === 1) {
        return "list"
    }
    if (command !== "set" && command !== "import-env") {
        throw new CliError("usage")
    }

    const flags = new Map<string, string>()
    let stdin = false
    for (let index = 1; index < args.length; index++) {
        const flag = args[index]
        if (flag === "--stdin") {
            if (command !== "set" || stdin) throw new CliError("usage")
            stdin = true
            continue
        }
        if (flag !== "--provider" && flag !== "--kind" && flag !== "--key" && flag !== "--expected-sid") {
            throw new CliError("usage")
        }
        const value = args[++index]
        if (flags.has(flag) || value === undefined || value.startsWith("--")) {
            throw new CliError("usage")
        }
        flags.set(flag, value)
    }

    const selectedProvider = flags.get("--provider")
    const provider = selectedProvider === "windows-credential-manager" ? "windows"
        : selectedProvider === "plaintext" ? "text" : selectedProvider
    const kind = flags.get("--kind")
    const key = flags.get("--key")
    if ((provider !== "windows" && provider !== "linux" && provider !== "text")
        || (kind !== "ssh" && kind !== "db" && kind !== "rest") || key === undefined) {
        throw new CliError("usage")
    }
    let id: string
    try {
        id = normalizeEnvKey(key, { allowHyphen: kind === "ssh" })
    } catch {
        throw new CredentialError("invalid")
    }
    return { command, provider, kind, id, expectedSid: flags.get("--expected-sid"), stdin }
}

function errorMessage(error: unknown): string {
    try {
        if (typeof error !== "object" || error === null || types.isProxy(error)) return FAILURE_MESSAGE
        if (error instanceof CliError) {
            const reason: unknown = Object.getOwnPropertyDescriptor(error, "reason")?.value
            if (typeof reason === "string" && Object.hasOwn(CLI_ERROR_MESSAGES, reason)) {
                return CLI_ERROR_MESSAGES[reason as CliErrorReason]
            }
        }
        if (error instanceof GuardedCliError) {
            const code: unknown = Object.getOwnPropertyDescriptor(error, "code")?.value
            if (typeof code === "string" && Object.hasOwn(GUARDED_ERROR_MESSAGES, code)) {
                return GUARDED_ERROR_MESSAGES[code as keyof typeof GUARDED_ERROR_MESSAGES]
            }
        }
        if (error instanceof CredentialError) {
            const code: unknown = Object.getOwnPropertyDescriptor(error, "code")?.value
            if (typeof code === "string" && Object.hasOwn(CREDENTIAL_ERROR_MESSAGES, code)) {
                return CREDENTIAL_ERROR_MESSAGES[code as CredentialErrorCode]
            }
        }
    } catch {
        // Error inspection must not expose untrusted messages or reflection failures.
    }
    return FAILURE_MESSAGE
}

function terminalOutput(stream: NodeJS.WriteStream): CredentialsCliOutput {
    if (!("fd" in stream) || typeof stream.fd !== "number") {
        throw new CredentialError("failed")
    }
    const fd = stream.fd
    return {
        isTTY: stream.isTTY,
        write(text: string): void {
            // Synchronous writes keep broken-pipe errors inside the sanitized runner.
            const bytes = Buffer.from(text, "utf8")
            let offset = 0
            while (offset < bytes.length) {
                const written = writeSync(fd, bytes, offset, bytes.length - offset)
                if (written <= 0) throw new CredentialError("failed")
                offset += written
            }
        },
    }
}

function inputBytes(chunk: unknown): Uint8Array {
    if (typeof chunk === "string") {
        if (chunk.length > MAX_CREDENTIAL_ENVELOPE_BYTES
            || Buffer.byteLength(chunk, "utf8") > MAX_CREDENTIAL_ENVELOPE_BYTES) {
            throw new CredentialError("too_large")
        }
        if (!chunk.isWellFormed()) throw new CredentialError("invalid")
        return Buffer.from(chunk, "utf8")
    }
    if (!types.isUint8Array(chunk)) throw new CredentialError("invalid")
    if (chunk.byteLength > MAX_CREDENTIAL_ENVELOPE_BYTES) throw new CredentialError("too_large")
    return chunk
}

function decodeUtf8(decoder: TextDecoder, bytes?: Uint8Array, stream: boolean = false): string {
    try {
        return decoder.decode(bytes, { stream })
    } catch {
        throw new CredentialError("invalid")
    }
}

async function consumeInput(input: CredentialsCliInput, consume: (chunk: unknown) => boolean): Promise<void> {
    // Predecoded streams can silently replace malformed UTF-8 before validation.
    if (typeof input.readableEncoding === "string") throw new CredentialError("invalid")
    await new Promise<void>((resolveRead: () => void, rejectRead: (reason?: unknown) => void): void => {
        let settled = false
        const finish = (error?: unknown): void => {
            if (settled) return
            settled = true
            input.removeListener("data", onData)
            input.removeListener("end", onEnd)
            input.removeListener("close", onClose)
            input.removeListener("error", onError)
            process.removeListener("SIGINT", onAbort)
            process.removeListener("SIGTERM", onAbort)
            process.removeListener("SIGHUP", onAbort)
            try {
                input.pause()
            } catch {
                rejectRead(new CredentialError("failed"))
                return
            }
            if (error === undefined) resolveRead()
            else rejectRead(error)
        }
        const onData = (chunk: unknown): void => {
            if (settled) return
            try {
                if (consume(chunk)) finish()
            } catch (error: unknown) {
                finish(error)
            }
        }
        const onEnd = (): void => finish()
        const onClose = (): void => finish(new CliError("aborted"))
        const onError = (_error: unknown): void => finish(new CredentialError("failed"))
        const onAbort = (): void => finish(new CliError("aborted"))
        try {
            if (input.readableEnded) {
                finish()
                return
            }
            if (input.destroyed || input.errored) {
                finish(new CliError("aborted"))
                return
            }
            input.on("error", onError)
            input.on("end", onEnd)
            input.on("close", onClose)
            process.on("SIGINT", onAbort)
            process.on("SIGTERM", onAbort)
            process.on("SIGHUP", onAbort)
            input.on("data", onData)
            if (!settled) input.resume()
        } catch (error: unknown) {
            finish(error)
        }
    })
}

async function readStdinProfile(input: CredentialsCliInput): Promise<unknown> {
    const storage = Buffer.alloc(MAX_CREDENTIAL_ENVELOPE_BYTES)
    let size = 0
    try {
        await consumeInput(input, (chunk: unknown): boolean => {
            const bytes = inputBytes(chunk)
            if (bytes.byteLength > storage.length - size) throw new CredentialError("too_large")
            storage.set(bytes, size)
            size += bytes.byteLength
            return false
        })
        const text = decodeUtf8(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }), storage.subarray(0, size))
        try {
            const profile: unknown = JSON.parse(text)
            return profile
        } catch {
            throw new CredentialError("invalid")
        }
    } finally {
        storage.fill(0)
    }
}

export async function readGuardedLine(input: CredentialsCliInput, output: CredentialsCliOutput, prompt: string): Promise<string> {
    const setRawMode = input.setRawMode
    if (input.isTTY !== true || output.isTTY !== true || typeof setRawMode !== "function") throw new CliError("interactive")
    const previousRawMode = input.isRaw === true
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    let value = ""
    let totalBytes = 0
    input.pause()
    try {
        setRawMode.call(input, true)
        if (input.isRaw !== true) throw new CliError("interactive")
        output.write(prompt)
        await consumeInput(input, (chunk: unknown): boolean => {
            const bytes = inputBytes(chunk)
            totalBytes += bytes.byteLength
            if (totalBytes > MAX_CREDENTIAL_ENVELOPE_BYTES) throw new CredentialError("too_large")
            const text = decodeUtf8(decoder, bytes, true)
            for (let index = 0; index < text.length;) {
                const codePoint = text.codePointAt(index)
                if (codePoint === undefined) break
                const character = String.fromCodePoint(codePoint)
                index += character.length
                if (character === "\r" || character === "\n") {
                    if (text.slice(index) !== "" && !(character === "\r" && text.slice(index) === "\n")) throw new CredentialError("invalid")
                    return true
                }
                if (character === "\x03" || character === "\x04" || character === "\x1a") throw new CliError("aborted")
                if (character === "\b" || character === "\x7f") {
                    const last = value.charCodeAt(value.length - 1)
                    value = value.slice(0, Math.max(0, value.length - (last >= 0xdc00 && last <= 0xdfff ? 2 : 1)))
                } else if (/[\x00-\x1f\x7f-\x9f]/u.test(character)) throw new CredentialError("invalid")
                else value += character
            }
            return false
        })
        decodeUtf8(decoder)
        output.write("\n")
        return value
    } finally {
        try {
            input.pause()
        } finally {
            setRawMode.call(input, previousRawMode)
        }
    }
}

async function readHiddenProfile(
    kind: CredentialKind,
    input: CredentialsCliInput,
    output: CredentialsCliOutput,
): Promise<Record<string, string>> {
    const setRawMode = input.setRawMode
    if (input.isTTY !== true || output.isTTY !== true || typeof setRawMode !== "function") {
        throw new CliError("tty")
    }
    const previousRawMode = input.isRaw === true
    const fields = PROFILE_FIELDS[kind]
    const profile: Record<string, string> = Object.create(null)
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    let index = 0
    let value = ""
    let fieldBytes = 0
    let totalBytes = 0
    let skipLineFeed = false
    input.pause()
    try {
        setRawMode.call(input, true)
        if (input.isRaw !== true) throw new CliError("tty")
        output.write(fields[index].label)
        await consumeInput(input, (chunk: unknown): boolean => {
            const bytes = inputBytes(chunk)
            totalBytes += bytes.byteLength
            if (totalBytes > MAX_CREDENTIAL_ENVELOPE_BYTES) throw new CredentialError("too_large")
            const text = decodeUtf8(decoder, bytes, true)
            for (const character of text) {
                if (character === "\x03" || character === "\x04" || character === "\x1a") {
                    throw new CliError("aborted")
                }
                if (skipLineFeed) {
                    skipLineFeed = false
                    if (character === "\n") continue
                }
                if (index === fields.length) throw new CredentialError("invalid")
                if (character === "\r" || character === "\n") {
                    if (value.length > 0) profile[fields[index].name] = value
                    value = ""
                    fieldBytes = 0
                    index++
                    skipLineFeed = character === "\r"
                    output.write("\n")
                    if (index < fields.length) output.write(fields[index].label)
                    continue
                }
                if (character === "\b" || character === "\x7f") {
                    const last = value.charCodeAt(value.length - 1)
                    const width = last >= 0xdc00 && last <= 0xdfff ? 2 : 1
                    fieldBytes -= Buffer.byteLength(value.slice(-width), "utf8")
                    value = value.slice(0, Math.max(0, value.length - width))
                    continue
                }
                if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(character)) {
                    throw new CredentialError("invalid")
                }
                fieldBytes += Buffer.byteLength(character, "utf8")
                if (fieldBytes > MAX_CREDENTIAL_FIELD_BYTES) throw new CredentialError("too_large")
                value += character
            }
            return index === fields.length
        })
        decodeUtf8(decoder)
        if (index !== fields.length) throw new CliError("aborted")
        return profile
    } finally {
        try {
            input.pause()
        } finally {
            setRawMode.call(input, previousRawMode)
        }
    }
}

function importEnvironmentProfile(
    command: WriteCommand,
    environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
    const profile: Record<string, string> = Object.create(null)
    let totalBytes = 0
    for (const field of PROFILE_FIELDS[command.kind]) {
        const key = buildEnvVarName(`AUTOCODE_${command.kind.toUpperCase()}`, command.id, field.name.toUpperCase())
        if (!Object.hasOwn(environment, key)) continue
        const value = environment[key]
        if (value === undefined) continue
        if (typeof value !== "string") throw new CredentialError("invalid")
        const size = Buffer.byteLength(value, "utf8")
        totalBytes += size
        if (size > MAX_CREDENTIAL_FIELD_BYTES || totalBytes > MAX_CREDENTIAL_ENVELOPE_BYTES) {
            throw new CredentialError("too_large")
        }
        profile[field.name] = value
    }
    return profile
}

function checkedIdentity(identity: WindowsCredentialIdentity): WindowsCredentialIdentity {
    if (typeof identity !== "object" || identity === null
        || typeof identity.sid !== "string" || identity.sid.length === 0
        || typeof identity.account !== "string" || identity.account.length === 0
        || Buffer.byteLength(identity.sid, "utf8") > MAX_CREDENTIAL_FIELD_BYTES
        || Buffer.byteLength(identity.account, "utf8") > MAX_CREDENTIAL_FIELD_BYTES
        || /[\x00-\x1f\x7f-\x9f]/u.test(identity.sid)
        || /[\x00-\x1f\x7f-\x9f]/u.test(identity.account)) {
        throw new CredentialError("failed")
    }
    return identity
}

async function preflightWrite(
    command: WriteCommand,
    platform: NodeJS.Platform,
    identity: typeof getWindowsCredentialIdentity,
    output: CredentialsCliOutput,
): Promise<void> {
    if (command.provider === "linux") {
        throw new CredentialError("unsupported")
    }
    if (platform === "win32" || command.provider === "windows") {
        output.write(`${CONTEXT_GUIDANCE}\n`)
    }
    if (command.provider === "windows" && platform !== "win32") {
        throw new CredentialError("unsupported")
    }
    if (platform !== "win32") {
        if (command.expectedSid !== undefined) throw new CredentialError("unsupported")
        return
    }
    if (command.expectedSid === undefined || command.expectedSid.trim().length === 0) {
        throw new CliError("sid")
    }
    const current = checkedIdentity(await identity({ expectedSid: command.expectedSid }))
    if (current.sid !== command.expectedSid) throw new CredentialError("denied")
}

interface WindowsSplitReview {
    pin: WindowsProfilePin
    expected: WindowsSplitExpectedRevisions
    exists: boolean
}

async function reviewWindowsSplit(
    command: WriteCommand, dependencies: CredentialsCliDependencies,
): Promise<WindowsSplitReview> {
    const pin = await (dependencies.getWindowsProfilePin ?? getWindowsProfilePin)(command.expectedSid)
    if (pin.sid !== command.expectedSid || !/^S-\d+(?:-\d+)+$/.test(pin.sid)
        || !/^[0-9A-F]{16}$/.test(pin.authenticationId)) throw new CredentialError("denied")
    const inventory = await (dependencies.inventoryWindowsSplitProfiles ?? inventoryWindowsSplitProfiles)(pin)
    if (inventory.status !== "ok") throw new CliError("stale")
    const entry = inventory.profiles.find((item): boolean => item.kind === command.kind && item.id === command.id)
    if (entry?.status === "legacy-conflict") throw new CliError("legacy")
    return { pin, expected: { configRevision: inventory.configRevision, nativeStamp: entry?.nativeStamp ?? "missing" }, exists: entry !== undefined }
}

function checkWindowsSplitResult(result: WindowsSplitProvisionResult): void {
    let status: WindowsSplitProvisionResult["status"]
    try {
        status = result.status
    } catch {
        throw new CliError("unknown")
    }
    switch (status) {
        case "written": return
        case "stale": throw new CliError("stale")
        case "legacy-conflict": throw new CliError("legacy")
        case "rolled-back": throw new CliError("rollback")
        case "partial": throw new CliError("partial")
        case "unknown": throw new CliError("unknown")
        case "failed": throw new CredentialError("failed")
        default: throw new CliError("unknown")
    }
}

async function runWindowsSplitMutation(action: () => Promise<WindowsSplitProvisionResult>): Promise<void> {
    let result: WindowsSplitProvisionResult
    try {
        result = await action()
    } catch {
        throw new CliError("unknown")
    }
    checkWindowsSplitResult(result)
}

export async function runCredentialsCli(
    args: readonly string[],
    dependencies: CredentialsCliDependencies = {},
): Promise<number> {
    let errorOutput: CredentialsCliOutput | undefined
    try {
        const stdout = dependencies.stdout ?? terminalOutput(process.stdout)
        const stderr = dependencies.stderr ?? terminalOutput(process.stderr)
        errorOutput = stderr
        if (args[0] === "delete" && args.includes("--provider")) {
            const command = parseCommand(["set", ...args.slice(1)])
            if (typeof command !== "object" || command.provider !== "windows" || command.stdin) throw new CliError("usage")
            await preflightWrite(command, dependencies.platform ?? process.platform,
                dependencies.getWindowsCredentialIdentity ?? getWindowsCredentialIdentity, stderr)
            const review = await reviewWindowsSplit(command, dependencies)
            if (!review.exists) throw new CredentialError("missing")
            const promptOutput = dependencies.promptOutput ?? stderr
            promptOutput.write("Windows profile exists; deletion affects split storage and is not atomic.\n")
            if (await readGuardedLine(dependencies.stdin ?? process.stdin, promptOutput, "Type yes to confirm: ") !== "yes") {
                throw new CliError("aborted")
            }
            await runWindowsSplitMutation(() => (dependencies.deleteGuardedWindowsSplitProfile ?? deleteGuardedWindowsSplitProfile)(
                command.kind, command.id, review.pin, review.expected))
            stdout.write("Credential profile deleted.\n")
            return 0
        }
        const guarded = ["inspect", "create", "update", "delete", "provider-policy"]
        if (guarded.includes(args[0]) && !(args.length === 2 && (args[1] === "--help" || args[1] === "-h"))) {
            const promptOutput = dependencies.promptOutput ?? stderr
            await runGuardedCredentialsCli(args, createGuardedCliDependencies(
                dependencies.platform ?? process.platform,
                (text: string): void => stdout.write(text),
                (text: string): void => promptOutput.write(text),
                (text: string): Promise<string> => readGuardedLine(dependencies.stdin ?? process.stdin, promptOutput, text),
            ))
            return 0
        }
        const command = parseCommand(args)
        if (command === "help") {
            stdout.write(HELP)
            return 0
        }
        if (command === "list") {
            const credentialResolver = dependencies.credentialResolver ?? createRuntimeCredentialResolver()
            try {
                stdout.write(`${await formatCredentialListing(credentialResolver)}\n`)
                return 0
            } catch {
                try {
                    stderr.write(`${createCredentialListingErrorResponse()}\n`)
                } catch {
                    // Error output failures must not expose the original provider failure.
                }
                return 1
            }
        }
        const platform = dependencies.platform ?? process.platform
        const identity = dependencies.getWindowsCredentialIdentity ?? getWindowsCredentialIdentity
        if (command === "identity") {
            if (platform !== "win32") throw new CredentialError("unsupported")
            const current = checkedIdentity(await identity())
            stdout.write(`SID: ${current.sid}\nAccount: ${current.account}\n${CONTEXT_GUIDANCE}\n`)
            return 0
        }

        await preflightWrite(command, platform, identity, stderr)
        const review = command.provider === "windows"
            ? await reviewWindowsSplit(command, dependencies) : undefined
        if (review?.exists) {
            const promptOutput = dependencies.promptOutput ?? stderr
            promptOutput.write("Windows profile exists; replacement affects split storage and is not atomic.\n")
            if (command.stdin) throw new CliError("confirmation")
            if (await readGuardedLine(dependencies.stdin ?? process.stdin, promptOutput, "Type yes to confirm: ") !== "yes") {
                throw new CliError("aborted")
            }
        }
        if (command.provider === "text") stderr.write(`${PLAINTEXT_WARNING}\n`)
        let profile: unknown
        if (command.command === "import-env") {
            profile = importEnvironmentProfile(command, dependencies.env ?? process.env)
        } else {
            const input = dependencies.stdin ?? process.stdin
            profile = command.stdin
                ? await readStdinProfile(input)
                : await readHiddenProfile(command.kind, input, dependencies.promptOutput ?? stderr)
        }
        const validation = validateCredentialProfile(command.kind, profile)
        if (validation.status !== "found") throw new CredentialError("incomplete")
        const options = { expectedSid: command.expectedSid }
        if (review !== undefined) {
            const promptOutput = dependencies.promptOutput ?? stderr
            if (!review.exists) promptOutput.write("Windows profile does not exist; it will be created.\n")
            await runWindowsSplitMutation(() => (dependencies.setGuardedWindowsSplitProfile ?? setGuardedWindowsSplitProfile)(
                command.kind, command.id, validation.profile, review.pin, review.expected))
        } else {
            await (dependencies.writePlaintextProfile ?? writePlaintextProfile)(command.kind, command.id, validation.profile, options)
        }
        stdout.write("Credential profile saved.\n")
        return 0
    } catch (error: unknown) {
        try {
            (errorOutput ?? terminalOutput(process.stderr)).write(`${errorMessage(error)}\n`)
        } catch {
            // An unavailable error stream must not turn failures into uncaught exceptions.
        }
        return 1
    }
}

export async function runAutocodeCli(
    args: readonly string[],
    dependencies: CredentialsCliDependencies = {},
): Promise<number> {
    if (args[0] === "credentials") {
        return runCredentialsCli(args.length === 1 ? ["--help"] : args.slice(1), dependencies)
    }
    try {
        if (args.length === 0 || (args.length === 1 && (args[0] === "--help" || args[0] === "-h"))) {
            (dependencies.stdout ?? terminalOutput(process.stdout)).write(AUTOCODE_HELP)
            return 0
        }
        (dependencies.stderr ?? terminalOutput(process.stderr)).write("Invalid autocode command or options. Use autocode --help.\n")
    } catch {
        return 1
    }
    return 1
}

function isDirectEntry(): boolean {
    try {
        if (process.execArgv.some((arg): boolean => arg === "-e" || arg === "--eval" || arg.startsWith("--eval=")
            || arg === "-p" || arg === "--print" || arg.startsWith("--print=") || /^-[a-z]*[ep]/.test(arg))) return false
        const entry = process.argv[1]
        if (entry === undefined) return false
        const entryPath = entry.startsWith("file:") ? fileURLToPath(new URL(entry)) : resolve(entry)
        const currentPath = realpathSync(fileURLToPath(import.meta.url))
        const invokedPath = realpathSync(entryPath)
        return process.platform === "win32"
            ? currentPath.toLowerCase() === invokedPath.toLowerCase()
            : currentPath === invokedPath
    } catch {
        return false
    }
}

if (isDirectEntry()) {
    process.exitCode = await runAutocodeCli(process.argv.slice(2))
}
