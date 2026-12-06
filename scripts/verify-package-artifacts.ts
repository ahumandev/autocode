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
import { access, readFile } from "node:fs/promises"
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
