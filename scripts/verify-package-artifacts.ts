/**
 * @file verify-package-artifacts.ts
 * @description Validates the existence and contents of the package artifacts before publishing the plugin package.
 * 
 * Why it is used:
 * Protects against publishing broken builds by verifying required files exist in `dist/` and checking package.json configurations.
 * 
 * Where it is called:
 * - Run via `bun run verify:package` in package.json.
 * - Run automatically before publishing during the `prepublishOnly` lifecycle hook:
 *   `bun run test && bun run typecheck && bun run build && bun run verify:package`
 */

import { execFileSync } from "node:child_process"
import { access, lstat, readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { verifySkillBundleManifest } from "./skill-bundle"

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const packageJsonPath = resolve(rootDir, "package.json")
const skillsRoot = resolve(rootDir, "dist", "skills")
const pluginEntry = resolve(rootDir, "dist", "plugin.js")

interface PackageJson {
  main?: string;
  types?: string;
  bin?: Record<string, string>;
  private?: boolean;
  publishConfig?: {
    access?: string;
  };
  files?: string[];
}

const packageJson: PackageJson = JSON.parse(await readFile(packageJsonPath, "utf8"))

const requiredFiles = [
  pluginEntry,
  resolve(rootDir, "dist", "plugin.d.ts"),
]

for (const filePath of requiredFiles) {
  await access(filePath)
}

await verifySkillBundleManifest(skillsRoot)

if (packageJson.main !== "./dist/plugin.js") {
  throw new Error(`Expected main to be ./dist/plugin.js, got ${packageJson.main}`)
}

if (packageJson.types !== "./dist/plugin.d.ts") {
  throw new Error(`Expected types to be ./dist/plugin.d.ts, got ${packageJson.types}`)
}

if (JSON.stringify(packageJson.bin) !== JSON.stringify({ autocode: "./dist/plugin.js" })) {
  throw new Error("Expected autocode as the only executable")
}

try {
  await lstat(resolve(rootDir, "dist", "credentials-cli.js"))
  throw new Error("Obsolete credentials CLI bundle must not be published")
} catch (error) {
  if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")) throw error
}

if (!(await readFile(pluginEntry, "utf8")).startsWith("#!/usr/bin/env node\n")) {
  throw new Error("Expected Node shebang on shared entrypoint")
}

if (packageJson.private !== false) {
  throw new Error("Expected package to be publishable with private set to false")
}

if (packageJson.publishConfig?.access !== "public") {
  throw new Error("Expected publishConfig.access to be public")
}

if (!Array.isArray(packageJson.files) || !packageJson.files.includes("dist")) {
  throw new Error("Expected package files to include dist")
}

// Bun's native loader would hide accidental reliance on Bun during plugin import.
execFileSync("node", ["--input-type=module", "-e", `
  import { pathToFileURL } from "node:url"
  const { default: plugin } = await import(pathToFileURL(process.argv[1]).href)
  if (plugin?.id !== "autocode" || typeof plugin.setup !== "function") {
    throw new Error("Expected the AutoCode server plugin")
  }
`, pluginEntry], { stdio: "inherit" })

const cliEntry = pluginEntry
for (const args of [["--help"], ["credentials", "--help"]]) {
  const help = execFileSync("node", [cliEntry, ...args]).toString("utf8")
  if (!help.includes("autocode credentials")) throw new Error("Expected CLI help under Node")
}
execFileSync("node", ["--input-type=module", "-e", `
  import { pathToFileURL } from "node:url"
  const cli = await import(pathToFileURL(process.argv[1]).href)
  if (typeof cli.runAutocodeCli !== "function") throw new Error("Expected AutoCode CLI export")
`, cliEntry], { stdio: "inherit" })
