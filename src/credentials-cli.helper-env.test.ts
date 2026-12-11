import { describe, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const TEMP_ROOT = tmpdir()
const WINDOWS_ROOT = "C:\\Windows"
const TEST_SID = "S-1-5-21-123"
const CHILD_TIMEOUT_MS = 60_000
const TEST_TIMEOUT_MS = 120_000
const MAX_OUTPUT_BYTES = 16_384
const SUCCESS_MARKER = "HELPER_ENV_ISOLATED\n"
const PROBE_SOURCE = String.raw`
import { mock } from "bun:test"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import { join } from "node:path"
import { PassThrough, Writable } from "node:stream"
import { fileURLToPath } from "node:url"

let passed = false
try {
    const childProcess = await import("node:child_process")
    const realExports = { ...childProcess }
    const sourceUrl = process.env.CLI_HELPER_ENV_SOURCE_URL
    const id = process.env.CLI_HELPER_ENV_ID
    const sid = process.env.CLI_HELPER_ENV_SID
    if (!sourceUrl || !id || !sid || !/^[A-Z0-9_]+$/.test(id)) throw new Error("Invalid probe setup.")
    const authorization = process.env["AUTOCODE_REST_" + id + "_AUTHORIZATION"]
    if (!authorization) throw new Error("Missing probe input.")
    const expectedHelper = fileURLToPath(new URL("./credentials/windows-credentials.ps1", sourceUrl))
    const expectedExecutable = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
    const expectedConfig = join(process.env.OPENCODE_CONFIG_DIR, "autocode.jsonc")
    const authenticationId = "0000000000000001"
    const allowedKeys = new Set(["SystemRoot", "WINDIR", "TEMP", "TMP"])
    const captures = []
    const requests = []
    let configPayload

    function configStamp() {
        return configPayload === undefined ? "missing"
            : createHash("sha256").update(Buffer.from(configPayload, "base64")).digest("hex").toUpperCase()
    }

    function respond(request) {
        const error = { version: 1, status: "error", code: "denied" }
        if (request.expectedSid !== sid) return error
        if (request.operation === "identity") {
            return { version: 1, status: "ok", identity: { sid, account: "synthetic-account" } }
        }
        if (request.operation === "profile-identity") {
            return { version: 1, status: "ok", profileSid: sid, authenticationId }
        }
        if (request.authenticationId !== authenticationId) return error
        if (request.operation === "profile-enumerate" || request.operation === "profile-pair-enumerate") {
            return { version: 1, status: "ok", ids: [] }
        }
        if (request.operation === "profile-raw-read" && request.target === "AutoCode/v1/rest/" + id
            || request.operation === "profile-pair-read" && request.target === "AutoCode/v2/rest/" + id) {
            return { version: 1, status: "missing", nativeCode: 1168 }
        }
        if (request.operation === "profile-config-read" && request.path === expectedConfig) {
            return configPayload === undefined ? { version: 1, status: "missing", nativeCode: 2 }
                : { version: 1, status: "ok", payload: configPayload, stamp: configStamp() }
        }
        if (request.operation === "profile-config-write" && request.path === expectedConfig
            && request.expectedStamp === configStamp()) {
            configPayload = request.payload
            return { version: 1, status: "ok" }
        }
        return error
    }

    function observedSpawn(command, args, options) {
        const capture = { helper: false, safe: false, closed: false }
        captures.push(capture)
        try {
            capture.helper = typeof command === "string"
                && command.toLowerCase() === expectedExecutable.toLowerCase()
                && JSON.stringify(args) === JSON.stringify(["-NoLogo", "-NoProfile", "-NonInteractive", "-File", expectedHelper])
            const environment = options?.env
            if (environment && typeof environment === "object" && !Array.isArray(environment)) {
                const keys = Object.keys(environment)
                capture.safe = keys.length > 0 && keys.every((key) => allowedKeys.has(key)
                    && !/^AUTOCODE_/i.test(key) && key.toUpperCase() !== "OPENCODE_CONFIG_DIR"
                    && !/^CLI_HELPER_ENV_/i.test(key)
                    && typeof environment[key] === "string" && !environment[key].includes(authorization))
            }
        } catch { }
        const child = new EventEmitter()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.kill = () => true
        child.unref = () => {}
        let input = ""
        child.stdin = new Writable({
            write(chunk, encoding, callback) {
                input += chunk.toString("utf8")
                callback()
            },
            final(callback) {
                const request = JSON.parse(input)
                requests.push(request)
                const response = respond(request)
                callback()
                setImmediate(() => {
                    child.stdout.end(JSON.stringify(response) + "\n")
                    child.stderr.end()
                    child.stdout.once("end", () => setImmediate(() => {
                        capture.closed = true
                        child.emit("exit", 0, null)
                        child.emit("close", 0, null)
                    }))
                })
            },
        })
        return child
    }

    mock.module("node:child_process", () => ({ ...realExports, spawn: observedSpawn }))
    const { runCredentialsCli } = await import(sourceUrl)
    const importSafe = captures.length === 0 && process.exitCode === undefined
    const code = importSafe ? await runCredentialsCli([
        "import-env", "--provider", "windows-credential-manager", "--kind", "rest",
        "--key", id, "--expected-sid", sid,
    ]) : 1
    const writes = requests.filter((request) => request.operation === "profile-config-write")
    passed = code === 0 && captures.length === requests.length && captures.length > 2
        && captures.every((capture) => capture.helper && capture.safe && capture.closed)
        && requests[0]?.operation === "identity" && requests[0]?.expectedSid === sid
        && requests.some((request) => request.operation === "profile-identity")
        && requests.some((request) => request.operation === "profile-raw-read")
        && requests.some((request) => request.operation === "profile-pair-read")
        && requests.every((request) => request.expectedSid === sid
            && (request.operation === "identity" || request.operation === "profile-identity"
                || request.authenticationId === authenticationId))
        && writes.length === 1 && writes[0].expectedStamp === "missing"
        && JSON.parse(Buffer.from(configPayload, "base64").toString("utf8")).autocode.credentials.windows.rest[id].authorization === authorization
} catch { }
process.stdout.write(passed ? "HELPER_ENV_ISOLATED\n" : "HELPER_ENV_PROBE_FAILED\n")
process.exitCode = passed ? 0 : 1
`

type ProbeResult = { successfulExit: boolean; isolatedMarker: boolean; privateOutput: boolean }

async function safely<T>(stage: string, action: () => Promise<T>): Promise<T> {
    try {
        return await action()
    } catch {
        throw new Error(`Credential CLI helper environment probe failed (${stage}).`)
    }
}

async function runProbe(environment: NodeJS.ProcessEnv, authorization: string, cwd: string): Promise<ProbeResult> {
    let child: ChildProcessWithoutNullStreams
    try {
        child = spawn(process.execPath, ["--eval", PROBE_SOURCE], {
            cwd,
            env: environment,
            stdio: ["pipe", "pipe", "pipe"],
            shell: false,
            windowsHide: true,
        })
    } catch {
        throw new Error("Credential CLI helper environment probe failed (spawn).")
    }

    let closed = false
    let failure: string | undefined
    let outputBytes = 0
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []

    function killChild(): void {
        if (closed) return
        try { child.kill("SIGKILL") } catch { }
    }

    function fail(stage: string): void {
        if (closed || failure !== undefined) return
        failure = stage
        child.stdin.destroy()
        killChild()
    }

    function capture(chunks: Buffer[], chunk: Buffer): void {
        outputBytes = Math.min(MAX_OUTPUT_BYTES + 1, outputBytes + chunk.byteLength)
        if (outputBytes > MAX_OUTPUT_BYTES) fail("output-limit")
        if (failure === undefined) chunks.push(chunk)
        else chunk.fill(0)
    }

    const result = new Promise<ProbeResult>((resolve: (value: ProbeResult) => void, reject: (error: Error) => void): void => {
        const timer = setTimeout((): void => fail("timeout"), CHILD_TIMEOUT_MS)
        child.on("error", (): void => fail("spawn"))
        child.stdin.on("error", (): void => fail("stdin"))
        child.stdout.on("error", (): void => fail("stdout"))
        child.stderr.on("error", (): void => fail("stderr"))
        child.once("spawn", (): void => {
            if (failure !== undefined) killChild()
        })
        child.stdout.on("data", (chunk: Buffer): void => capture(stdout, chunk))
        child.stderr.on("data", (chunk: Buffer): void => capture(stderr, chunk))
        child.once("close", (code: number | null, signal: NodeJS.Signals | null): void => {
            closed = true
            clearTimeout(timer)
            if (failure === undefined) {
                const output = Buffer.concat(stdout).toString("utf8")
                const errors = Buffer.concat(stderr).toString("utf8")
                const escaped = JSON.stringify(authorization).slice(1, -1)
                resolve({
                    successfulExit: code === 0 && signal === null,
                    isolatedMarker: output.endsWith(SUCCESS_MARKER),
                    privateOutput: ![authorization, escaped].some((value: string): boolean =>
                        output.includes(value) || errors.includes(value)),
                })
            } else {
                reject(new Error(`Credential CLI helper environment probe failed (${failure}).`))
            }
            for (const chunk of [...stdout, ...stderr]) chunk.fill(0)
        })
    })

    try {
        try { child.stdin.end() } catch { fail("stdin") }
        return await result
    } finally {
        // Wait for child close, including timeout and output-limit failures.
        killChild()
        await result.catch((): void => { })
    }
}

describe.skipIf(process.platform !== "win32")("Windows CLI helper environment", (): void => {
    test("fake import-env helper spawns exclude credential and probe environment", async (): Promise<void> => {
        const root = await safely("temporary-root", (): Promise<string> =>
            mkdtemp(join(TEMP_ROOT, "autocode-cli-helper-env-")))
        const id = `AUTOCODE_CLI_HELPER_ENV_${randomUUID().replaceAll("-", "").toUpperCase()}`
        const authorization = `synthetic-helper-env-${randomUUID()}`
        try {
            const cwd = join(root, "working")
            const configRoot = join(root, "config")
            await safely("temporary-directories", async (): Promise<void> => {
                await mkdir(cwd)
                await mkdir(configRoot)
            })
            const result = await runProbe({
                SystemRoot: WINDOWS_ROOT,
                WINDIR: WINDOWS_ROOT,
                TEMP: root,
                TMP: root,
                OPENCODE_CONFIG_DIR: configRoot,
                CLI_HELPER_ENV_SOURCE_URL: new URL("./credentials-cli.ts", import.meta.url).href,
                CLI_HELPER_ENV_ID: id,
                CLI_HELPER_ENV_SID: TEST_SID,
                [`AUTOCODE_REST_${id}_AUTHORIZATION`]: authorization,
            }, authorization, cwd)
            expect(result.privateOutput, "Child output must not expose synthetic authorization.").toBe(true)
            expect(result.isolatedMarker, "Probe must intercept safe guarded helper launches.").toBe(true)
            expect(result.successfulExit, "CLI helper environment probe must exit successfully.").toBe(true)
        } finally {
            await safely("temporary-cleanup", (): Promise<void> =>
                rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
        }
    }, TEST_TIMEOUT_MS)
})
