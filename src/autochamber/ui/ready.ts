import type { HostReadyContext } from "@openchamber/sdk"
import { applyHostReady } from "@openchamber/sdk/ui"
import type { ThemeRoot } from "@openchamber/sdk/ui"

export function createDirectoryHandler(onChange: (directory: string | null) => void): (directory: string | null) => void {
    let current: string | null | undefined
    return (directory: string | null): void => {
        if (current === directory) return
        current = directory
        onChange(directory)
    }
}

export function createReadyHandler(root: ThemeRoot, onDirectory: (directory: string | null) => void): (context: HostReadyContext) => void {
    return (context: HostReadyContext): void => {
        applyHostReady(context, root)
        onDirectory(context.directory)
    }
}
