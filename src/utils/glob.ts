import { existsSync, statSync } from "node:fs"
import { isAbsolute, posix, relative, resolve, win32 } from "node:path"

export interface GlobMatch {
    /** Path key: relative to cwd if inside cwd, else absolute */
    key: string
    /** Always-absolute filesystem path */
    absolute: string
}

const GLOB_META = /[*?[{]/

export function absoluteScanCwd(pattern: string): string {
    const path = isWindowsAbsolute(pattern) ? win32 : posix
    const normalized = path.normalize(pattern)
    const { root } = path.parse(normalized)
    const segments = normalized.slice(root.length).split(path.sep)
    const globSegment = segments.findIndex((segment) => GLOB_META.test(segment))
    const staticSegments = segments.slice(0, globSegment === -1 ? undefined : globSegment)

    return staticSegments.length > 0 ? path.join(root, ...staticSegments) : root
}

function isWindowsAbsolute(pattern: string): boolean {
    return /^[A-Za-z]:[\\/]/.test(pattern) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(pattern)
}

/**
 * Expand a glob pattern to file matches, sorted by key.
 * Files inside cwd get a cwd-relative key; files outside cwd get an absolute key.
 * `onlyFiles: true` (directories excluded). Duplicate absolutes de-duplicated.
 */
export async function expandGlob(
    pattern: string,
    cwd: string,
    opts?: { dot?: boolean; followSymlinks?: boolean },
): Promise<GlobMatch[]> {
    if (pattern === "") throw new Error("glob pattern must not be empty")

    // Short-circuit absolute paths without glob metacharacters: Bun's Glob
    // emits scanCwd-relative paths, which never match an absolute literal.
    // Mirror the onlyFiles: true semantic of the normal scan path so callers
    // (e.g. file readers) never receive directories or symlinks-to-dirs.
    if (isAbsolute(pattern) && !GLOB_META.test(pattern)) {
        if (!existsSync(pattern)) return []
        if (!statSync(pattern).isFile()) return []
        const relToCwd = relative(cwd, pattern)
        const outsideCwd = relToCwd === "" || relToCwd.startsWith("..") || isAbsolute(relToCwd)
        return [{ key: outsideCwd ? pattern : relToCwd, absolute: pattern }]
    }

    const scanCwd = isAbsolute(pattern) ? absoluteScanCwd(pattern) : cwd

    if (!process.versions.bun) {
        throw new Error("Glob expansion requires OpenCode to run under Bun.")
    }
    const { Glob } = await import("bun")
    const glob = new Glob(pattern)
    const relPaths: string[] = []
    for await (const rel of glob.scan({
        cwd: scanCwd,
        onlyFiles: true,
        dot: opts?.dot ?? false,
        absolute: false,
        ...(opts?.followSymlinks !== undefined ? { followSymlinks: opts.followSymlinks } : {}),
    })) {
        relPaths.push(rel)
    }

    const seen = new Set<string>()
    const matches: GlobMatch[] = []
    for (const rel of relPaths) {
        const absolute = resolve(scanCwd, rel)
        if (seen.has(absolute)) continue
        seen.add(absolute)

        const relToCwd = relative(cwd, absolute)
        const outsideCwd = relToCwd === "" || relToCwd.startsWith("..") || isAbsolute(relToCwd)
        matches.push({ key: outsideCwd ? absolute : relToCwd, absolute })
    }

    matches.sort((left, right) => left.key.localeCompare(right.key))
    return matches
}

/** Returns true if absolute path is inside cwd. */
export function isInsideCwd(absolute: string, cwd: string): boolean {
    const rel = relative(cwd, absolute)
    return rel !== "" && !rel.startsWith("..")
}
