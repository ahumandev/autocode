export const DEFAULT_SANDBOX_SYNC_METHOD = "auto"
export const DEFAULT_SANDBOX_COPY_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000
export const DEFAULT_SANDBOX_CACHE_SUFFIX = [".cache", "autocode", "distros"] as const

export function sandboxCachePathDefaultHint(): string {
    return `Execution HOME, USERPROFILE, or working directory + ${DEFAULT_SANDBOX_CACHE_SUFFIX.join("/")}`
}

export function defaultSandboxExpiry(method: "overlayfs" | "reflink" | "copy"): number | undefined {
    return method === "copy" ? DEFAULT_SANDBOX_COPY_EXPIRY_MS : undefined
}
