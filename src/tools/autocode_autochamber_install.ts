import { stat } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { tool } from "@opencode-ai/plugin"
import { createErrorResponse } from "../utils/tools"

export function createAutocodeAutochamberInstallTool(moduleUrl: string = import.meta.url): ReturnType<typeof tool> {
    return tool({
        description: "Provide manual OpenChamber setup instructions for the bundled AutoChamber extension.",
        args: {},
        async execute(): Promise<string> {
            try {
                const modulePath = new URL(moduleUrl)
                const folder = fileURLToPath(new URL(modulePath.pathname.endsWith(".ts") ? "../../dist/autochamber/" : "./autochamber/", modulePath))
                for (const artifact of ["package.json", "panel/index.html", "panel/main.js", "panel/styles.css", "service/main.js", "service/windows-credentials.ps1", "icon.svg"]) {
                    const path = join(folder, artifact)
                    if (!(await stat(path)).isFile()) throw new Error(`Not a file: ${path}`)
                }
                return JSON.stringify({
                    folder,
                    instruction: "Installation has not been completed. In OpenChamber, open Settings → Extensions, enter the absolute folder above in 'Folder, ZIP, or URL', click Add, and approve the requested permissions. The folder must exist and be accessible on the OpenChamber host; if OpenChamber runs remotely, use a folder on that host instead. Enterprise policy may block installation.",
                })
            } catch (error) {
                return createErrorResponse("Prepare AutoChamber installation", error, "Report the missing or inaccessible package artifact. Reinstall the npm package and retry; do not modify user files.")
            }
        },
    })
}
