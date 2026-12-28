import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { createAutocodeAutochamberInstallTool } from "./autocode_autochamber_install"
import { createToolContext } from "./test_context"

const artifacts = ["package.json", "panel/index.html", "panel/main.js", "panel/styles.css", "service/main.js", "service/windows-credentials.ps1", "icon.svg"]

describe("autocode_autochamber_install", (): void => {
    test("resolves bundled files beside installed plugin and provides manual setup", async (): Promise<void> => {
        const root = await mkdtemp(join(tmpdir(), "autochamber package "))
        const folder = join(root, "dist", "autochamber")
        try {
            for (const artifact of artifacts) {
                const path = join(folder, artifact)
                await mkdir(dirname(path), { recursive: true })
                await writeFile(path, "fixture")
            }
            const tool = createAutocodeAutochamberInstallTool(pathToFileURL(join(root, "dist", "plugin.js")).href)
            const result = JSON.parse(await tool.execute({}, createToolContext()) as string) as { folder: string, install_url?: string, instruction: string }
            expect(result.folder).toBe(`${folder}${sep}`)
            expect(result.install_url).toBeUndefined()
            expect(result.instruction).toContain("approve")
            expect(result.instruction).toContain("Settings → Extensions")
            expect(result.instruction).toContain("Folder, ZIP, or URL")
            expect(result.instruction).toContain("click Add")
            expect(result.instruction).toContain("OpenChamber host")
            expect(result.instruction).toContain("Enterprise policy")
            expect(result.instruction).toContain("not been completed")
        } finally {
            await rm(root, { recursive: true, force: true })
        }
    })

    test("resolves source module to the build artifact rather than the working directory", async (): Promise<void> => {
        const root = await mkdtemp(join(tmpdir(), "autochamber-source-"))
        const folder = join(root, "dist", "autochamber")
        try {
            for (const artifact of artifacts) {
                const path = join(folder, artifact)
                await mkdir(dirname(path), { recursive: true })
                await writeFile(path, "fixture")
            }
            const tool = createAutocodeAutochamberInstallTool(pathToFileURL(join(root, "src", "tools", "install.ts")).href)
            const result = JSON.parse(await tool.execute({}, createToolContext()) as string) as { folder: string }
            expect(result.folder).toBe(`${folder}${sep}`)
        } finally {
            await rm(root, { recursive: true, force: true })
        }
    })

    test("reports a directory in place of a required artifact", async (): Promise<void> => {
        const root = await mkdtemp(join(tmpdir(), "autochamber-directory-"))
        try {
            await mkdir(join(root, "dist", "autochamber", "package.json"), { recursive: true })
            const tool = createAutocodeAutochamberInstallTool(pathToFileURL(join(root, "dist", "plugin.js")).href)
            const result = JSON.parse(await tool.execute({}, createToolContext()) as string) as { error: string }
            expect(result.error).toContain("Not a file:")
            expect(result.error).toContain("package.json")
        } finally {
            await rm(root, { recursive: true, force: true })
        }
    })

    test.each(artifacts)("reports missing %s without an install link", async (missing): Promise<void> => {
        const root = await mkdtemp(join(tmpdir(), "autochamber-missing-"))
        const folder = join(root, "dist", "autochamber")
        try {
            for (const artifact of artifacts.filter((entry): boolean => entry !== missing)) {
                const path = join(folder, artifact)
                await mkdir(dirname(path), { recursive: true })
                await writeFile(path, "fixture")
            }
            const tool = createAutocodeAutochamberInstallTool(pathToFileURL(join(root, "dist", "plugin.js")).href)
            const result = JSON.parse(await tool.execute({}, createToolContext()) as string) as { error: string, install_url?: string }
            expect(result.error).toContain(join(folder, missing))
            expect(result.install_url).toBeUndefined()
        } finally {
            await rm(root, { recursive: true, force: true })
        }
    })
})
