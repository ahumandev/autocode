import { describe, expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readConfigForDisplay, validateConfigWrite } from "./config-display"

describe.skipIf(process.platform !== "linux")("global display reads", (): void => {
test.serial("accepts non-private config permissions, including aliases", async (): Promise<void> => {
    const root = await mkdtemp(join(tmpdir(), "autocode-config-display-"))
    const previous = process.env.OPENCODE_CONFIG_DIR
    try {
        process.env.OPENCODE_CONFIG_DIR = root
        await chmod(root, 0o700)
        const file = join(root, "autocode.jsonc")
        const alias = join(root, "alias.jsonc")
        const secret = "display-acl-canary"
        const contents = JSON.stringify({ autocode: { credentials: { text: { db: { PROFILE: { password: secret } } } } } })
        await writeFile(file, contents, { mode: 0o600 })
        await symlink(file, alias)
        let unsafeReads = 0
        const read = async (): Promise<string> => { unsafeReads++; return readFile(alias, "utf8") }
        expect(await readConfigForDisplay(alias, read)).toBe(contents)
        expect(unsafeReads).toBe(1)
        await chmod(file, 0o644)
        expect(await readConfigForDisplay(alias, read)).toBe(contents)
        expect(unsafeReads).toBe(2)
        await expect(validateConfigWrite(file, contents)).resolves.toBeUndefined()
        const ordinary = JSON.stringify({ autocode: { credentials: { provider: "text" } } })
        await writeFile(file, ordinary)
        expect(await readConfigForDisplay(alias, read)).toBe(ordinary)
        await expect(validateConfigWrite(file, ordinary)).resolves.toBeUndefined()
    } finally {
        if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR
        else process.env.OPENCODE_CONFIG_DIR = previous
        await rm(root, { recursive: true, force: true })
    }
})
})
