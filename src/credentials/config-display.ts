import { realpath } from "node:fs/promises"
import { resolve } from "node:path"
import { resolveOpenCodePaths } from "../utils/paths"
import { mayContainCredentialProfiles } from "../config"
import { readSecureAutocodeConfig } from "./plaintext"

function samePath(left: string, right: string): boolean {
    return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right
}

async function isGlobalConfig(path: string): Promise<boolean> {
    const global = resolve(resolveOpenCodePaths().globalAutocodeConfigPath)
    const target = await realpath(path)
    let globalTarget: string
    try {
        globalTarget = await realpath(global)
    } catch (error: unknown) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return false
        throw new Error("Configuration unavailable")
    }
    return samePath(target, globalTarget)
}

export async function readConfigForDisplay(path: string, read: () => Promise<string>): Promise<string> {
    if (!await isGlobalConfig(path)) return read()
    const probe = await read()
    if (!mayContainCredentialProfiles(probe)) return probe
    const result = await readSecureAutocodeConfig(resolveOpenCodePaths().globalAutocodeConfigPath)
    if (result.status !== "found") throw new Error("Configuration unavailable")
    return result.contents
}

export async function validateConfigWrite(path: string, raw: string): Promise<void> {
    if (!mayContainCredentialProfiles(raw) || !await isGlobalConfig(path)) return
    const result = await readSecureAutocodeConfig(resolveOpenCodePaths().globalAutocodeConfigPath)
    if (result.status !== "found") throw new Error("Configuration unavailable")
}
