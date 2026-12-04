import { tool } from "@opencode-ai/plugin"
import type { OpencodeClient } from "@opencode-ai/sdk"
import { createAbortResponse, createRetryResponse, flattenError } from "@/utils/tools"
import { assertDirectSandboxPath, assertSafeSandboxDeletionPath, cleanupExpiredSandboxCacheEntries, defaultSandboxDependencies, detectEffectiveSandboxSyncMethod, detectSandboxBackend, ensureSandboxRootfsCache, getSandboxHomePath, getSandboxRootHomePath, getSandboxRootfsPath, materializeSandboxRootfs, normalizeOptionalDistro, normalizeSandboxName, readSandboxMetadata, resolveSandboxOwner, validateSandboxMetadata, writeSandboxMetadata, type EffectiveSandboxSyncMethod, type SandboxConfig, type SandboxDependencies, type SandboxDistro, type SandboxMetadata, type SandboxPaths } from "@/utils/sandbox"
import { DEFAULT_SANDBOX_SYNC_METHOD } from "@/utils/sandbox_defaults"
import { addBubblewrapBind, addBubblewrapProxyEnv, addOptionalBubblewrapReadOnlyBind, bubblewrapHostNetworkReadOnlyBinds, bubblewrapQuickEtcReadOnlyBinds, bubblewrapQuickRootReadOnlyBinds, pathExists, redactProxyCredentials } from "@/utils/autocode_sandbox_helpers"

const limitationGuidance = "Sandbox uses bubblewrap (bwrap) only; proot and proot-distro are unsupported."
const internetValidationUrls = ["https://github.com", "https://registry.npmjs.org", "https://dl-cdn.alpinelinux.org", "http://example.com", "http://dl-cdn.alpinelinux.org"]

type InternetValidationCleanupDiagnostics = {
    attempted_path: string
    success: boolean
    status: "succeeded" | "failed" | "skipped"
    reason?: string
    error?: string
}

type InternetEndpointDiagnostics = {
    url: string
    stdout: string
    stderr: string
    status: number | null
    command: string
}

function createMetadata(sandboxName: string, jobName: string, distro: SandboxDistro | "quick", backend: SandboxMetadata["backend"], rootPath: string, backendData?: SandboxMetadata["backend_data"]): SandboxMetadata {
    const now = new Date().toISOString()
    return {
        sandbox_name: sandboxName,
        job_name: jobName,
        distro,
        backend,
        root_path: rootPath,
        created_at: now,
        updated_at: now,
        backend_data: backendData,
    }
}

function internetEnabled(input: unknown): boolean {
    return input === true
}

async function createBubblewrapSandbox(deps: SandboxDependencies, paths: SandboxPaths, distro: SandboxDistro | "quick", backendData: SandboxMetadata["backend_data"]): Promise<SandboxMetadata | string> {
    const safePath = assertDirectSandboxPath(paths.sandboxPath, paths.jobSandboxRoot)
    if (!safePath.ok) return JSON.stringify({ ok: false, status: "unsafe_path", reason: safePath.reason, guidance: limitationGuidance })

    await deps.fileSystem.mkdir(safePath.value, { recursive: true })
    await deps.fileSystem.mkdir(getSandboxRootHomePath(paths), { recursive: true })
    const metadata = createMetadata(paths.sandboxName, paths.jobName, distro, "bubblewrap", safePath.value, backendData)
    await writeSandboxMetadata(deps.fileSystem, paths.metadataFile, metadata)
    return metadata
}

async function validateInternet(deps: SandboxDependencies, paths: SandboxPaths, metadata: SandboxMetadata): Promise<{ ok: true } | { ok: false, diagnostics: Record<string, unknown> }> {
    const filesystemMode = metadata.backend_data?.filesystem_mode === "rootfs" ? "rootfs" : "quick"
    const rootfsPath = typeof metadata.backend_data?.rootfs_path === "string" ? metadata.backend_data.rootfs_path : undefined
    const baseArgs = ["--die-with-parent", "--unshare-all", "--share-net", "--new-session"]
    if (filesystemMode === "rootfs" && rootfsPath) {
        addBubblewrapBind(baseArgs, rootfsPath, "/", false)
    }
    else {
        for (const hostPath of bubblewrapQuickRootReadOnlyBinds) {
            await addOptionalBubblewrapReadOnlyBind(deps, baseArgs, hostPath)
        }
    }
    baseArgs.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/sandbox", "--dir", "/home", "--setenv", "PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
    addBubblewrapProxyEnv(baseArgs, deps.process.env)
    if (filesystemMode === "quick") baseArgs.push("--dir", "/etc")
    if (filesystemMode === "quick") {
        for (const hostPath of bubblewrapQuickEtcReadOnlyBinds) {
            await addOptionalBubblewrapReadOnlyBind(deps, baseArgs, hostPath)
        }
    }
    else {
        for (const hostPath of bubblewrapHostNetworkReadOnlyBinds) {
            await addOptionalBubblewrapReadOnlyBind(deps, baseArgs, hostPath)
        }
    }
    baseArgs.push("--bind", metadata.root_path, "/sandbox", "--bind", getSandboxHomePath(paths), "/home")

    const endpointDiagnostics: InternetEndpointDiagnostics[] = []
    for (const url of internetValidationUrls) {
        const args = [...baseArgs, "/bin/sh", "-lc", `(command -v curl >/dev/null && curl -fsSI ${url} >/dev/null) || (command -v wget >/dev/null && wget -q --spider ${url})`]
        const result = await deps.spawn("bwrap", args, { env: deps.process.env })
        if (result.exitCode === 0) return { ok: true }
        endpointDiagnostics.push({ url, stdout: redactProxyCredentials(result.stdout, deps.process.env), stderr: redactProxyCredentials(result.stderr, deps.process.env), status: result.exitCode, command: redactProxyCredentials(`bwrap ${args.join(" ")}`, deps.process.env) })
    }

    return { ok: false, diagnostics: { error: "Internet connectivity validation failed.", stdout: endpointDiagnostics.map((diagnostic) => diagnostic.stdout).join("\n"), stderr: endpointDiagnostics.map((diagnostic) => diagnostic.stderr).join("\n"), status: "all_endpoints_failed", command: endpointDiagnostics.map((diagnostic) => diagnostic.command).join("\n"), endpoint_diagnostics: endpointDiagnostics, context: { attempted_urls: internetValidationUrls, filesystem_mode: filesystemMode } } }
}

async function cleanupInternetValidationFailure(deps: SandboxDependencies, sandboxPath: string): Promise<InternetValidationCleanupDiagnostics> {
    if (!deps.fileSystem.rm) {
        return { attempted_path: sandboxPath, success: false, status: "skipped", reason: "rm unavailable" }
    }

    try {
        await deps.fileSystem.rm(sandboxPath, { recursive: true, force: true })
        return { attempted_path: sandboxPath, success: true, status: "succeeded" }
    }
    catch (error) {
        return { attempted_path: sandboxPath, success: false, status: "failed", reason: "rm threw", error: flattenError(error) }
    }
}

function createSuccessResponse(paths: SandboxPaths, metadata: SandboxMetadata, repaired: boolean): string {
    const backendData = metadata.backend_data ?? {}
    return JSON.stringify({
        ok: true,
        status: "created",
        backend: "bubblewrap",
        sandbox_name: paths.sandboxName,
        job_name: paths.jobName,
        sandbox_path: paths.sandboxPath,
        root_path: metadata.root_path,
        distro: metadata.distro,
        distro_mode: backendData.distro_mode ?? "quick",
        filesystem_mode: backendData.filesystem_mode ?? "quick",
        internet_enabled: backendData.internet_enabled === true,
        rootfs_path: backendData.rootfs_path,
        cache_entry_path: backendData.cache_entry_path,
        cache_rootfs_path: backendData.cache_rootfs_path,
        requested_sync_method: backendData.requested_sync_method,
        effective_sync_method: backendData.effective_sync_method,
        ...(repaired ? { repaired: true } : {}),
        guidance: limitationGuidance,
    })
}

function createInternetValidationFailureResponse(validationDiagnostics: Record<string, unknown>, cleanupDiagnostics: InternetValidationCleanupDiagnostics): string {
    const { status: validationStatus, ...topLevelDiagnostics } = validationDiagnostics
    return JSON.stringify({
        ok: false,
        status: "internet_validation_failed",
        ...topLevelDiagnostics,
        validation_diagnostics: validationDiagnostics,
        ...(validationStatus !== undefined ? { validation_status: validationStatus } : {}),
        cleanup_diagnostics: cleanupDiagnostics,
        guidance: limitationGuidance,
    })
}

export function createAutocodeSandboxCreateTool(client?: OpencodeClient, deps: SandboxDependencies = defaultSandboxDependencies, sandboxConfig: SandboxConfig = {}) {
    return tool({
        description: "Create sandbox environment in current title-derived job workspace when you need to test deployments, isolate dependency problem, or run experimental scripts. Workspace is created on demand. Sandboxes are job-local at `.agents/jobs/YYYY-MM-DD_hh-mm-ss_{title_dir}/sandboxes/{sandbox_name}`. Always run `autocode_sandbox_create` before tasking `execute-sandbox` agents.",
        args: {
            sandbox_name: tool.schema.string().describe("Lowercase name inside current title-derived job workspace, using letters, numbers, and underscores only. Same names in other workspaces are independent."),
            distro: tool.schema.string().optional().describe("Omit `distro` for fast startup using read-only host OS filesystem mounts. Use `alpine` for isolated OS/installation testing and experimentation. Use `debian` when Alpine is incompatible with project dependencies or glibc expectations."),
            internet_enabled: tool.schema.boolean().optional().describe("Enable sandbox network access; defaults to false."),
        },
        async execute(args, context) {
            const sandboxName = normalizeSandboxName(args.sandbox_name)
            if (!sandboxName.ok) return createRetryResponse("create sandbox", sandboxName.reason, "Use lowercase letters, numbers, and underscores only.")
            const distro = normalizeOptionalDistro(args.distro)
            if (!distro.ok) return createRetryResponse("create sandbox", distro.reason, "Use alpine, debian, ubuntu, archlinux, opensuse, or omit distro for quick mode.")
            const network = internetEnabled(args.internet_enabled)

            try {
                const owner = await resolveSandboxOwner(deps.fileSystem, client, context, sandboxName.value)
                if (!owner.ok) return createRetryResponse("create sandbox", owner.reason, "Set current session title to include letters or numbers, then retry.")
                const paths = owner.owner
                const safePath = assertDirectSandboxPath(paths.sandboxPath, paths.jobSandboxRoot)
                if (!safePath.ok) return JSON.stringify({ ok: false, status: "unsafe_path", reason: safePath.reason, guidance: limitationGuidance })
                let repaired = false
                if (await pathExists(deps, paths.sandboxPath)) {
                    const metadata = await readSandboxMetadata(deps.fileSystem, paths.metadataFile)
                    if (metadata !== undefined) {
                        const metadataValidation = validateSandboxMetadata(paths, metadata)
                        if (!metadataValidation.ok) return JSON.stringify({ ok: false, status: "invalid_metadata", reason: metadataValidation.reason, guidance: limitationGuidance })
                        return JSON.stringify({ ok: true, status: "exists", warning: "Sandbox already exists; not overwriting.", sandbox_name: sandboxName.value, job_name: paths.jobName, sandbox_path: paths.sandboxPath, guidance: limitationGuidance })
                    }

                    const safeDeletionPath = assertSafeSandboxDeletionPath(paths.sandboxPath, paths.jobSandboxRoot)
                    if (!safeDeletionPath.ok) return JSON.stringify({ ok: false, status: "unsafe_path", reason: safeDeletionPath.reason, guidance: limitationGuidance })
                    if (!deps.fileSystem.rm) return JSON.stringify({ ok: false, status: "stale_directory_error", reason: "Unable to remove stale sandbox directory: rm is unavailable.", sandbox_name: sandboxName.value, job_name: paths.jobName, sandbox_path: paths.sandboxPath, guidance: limitationGuidance })
                    await deps.fileSystem.rm(safeDeletionPath.value, { recursive: true, force: true })
                    repaired = true
                }

                const backend = await detectSandboxBackend(deps)
                if (backend.backend === "macos_unsupported" || backend.backend === "unsupported") {
                    return JSON.stringify({ ok: false, status: "unsupported", backend: backend.backend, reason: backend.reason, guidance: backend.guidance ?? limitationGuidance, signals: backend.signals })
                }
                const requestedSyncMethod = sandboxConfig.sync_method ?? DEFAULT_SANDBOX_SYNC_METHOD
                let effectiveSyncMethod: EffectiveSandboxSyncMethod | undefined
                let backendData: SandboxMetadata["backend_data"] = { bwrap: "bwrap", policy: "autocode_bubblewrap_v1", internet_enabled: network }
                if (distro.value) {
                    effectiveSyncMethod = await detectEffectiveSandboxSyncMethod(sandboxConfig, deps)
                    const cache = await ensureSandboxRootfsCache(distro.value, sandboxConfig, deps)
                    if (!cache.ok) return JSON.stringify({ ok: false, status: cache.status ?? "rootfs_error", reason: cache.reason, source_url: cache.source_url, stdout: cache.stdout, stderr: cache.stderr, exit_code: cache.exit_code, command: cache.command, guidance: limitationGuidance })
                    const rootfsPath = getSandboxRootfsPath(paths)
                    const actualSyncMethod = await materializeSandboxRootfs(cache.cache.rootfs_path, rootfsPath, effectiveSyncMethod, deps)
                    await cleanupExpiredSandboxCacheEntries(cache.cache, paths, sandboxConfig, actualSyncMethod, deps)
                    backendData = { ...backendData, distro_mode: "rootfs", filesystem_mode: "rootfs", rootfs_path: rootfsPath, cache_entry_path: cache.cache.entry_path, cache_rootfs_path: cache.cache.rootfs_path, requested_sync_method: requestedSyncMethod, effective_sync_method: actualSyncMethod, cache_source_url: cache.cache.source_url, cache_version: cache.cache.version, cache_architecture: cache.cache.architecture }
                }
                else {
                    backendData = { ...backendData, distro_mode: "quick", filesystem_mode: "quick", requested_sync_method: requestedSyncMethod }
                }
                const metadataResult = await createBubblewrapSandbox(deps, paths, distro.value ?? "quick", backendData)
                if (typeof metadataResult === "string") return metadataResult
                if (network) {
                    const validation = await validateInternet(deps, paths, metadataResult)
                    if (!validation.ok) {
                        const cleanupDiagnostics = await cleanupInternetValidationFailure(deps, paths.sandboxPath)
                        return createInternetValidationFailureResponse(validation.diagnostics, cleanupDiagnostics)
                    }
                }
                return createSuccessResponse(paths, metadataResult, repaired)
            }
            catch (error) {
                return createAbortResponse("create sandbox", error)
            }
        },
    })
}
