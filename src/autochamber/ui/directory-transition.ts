export interface DirectoryTransitionHooks {
    hasSecrets(): boolean
    clearSecrets(): void
    suspend(): void
    resume(): void
    showWarning(canCancel: boolean): void
    hideWarning(): void
    activate(directory: string | null): void
}

export function createDirectoryTransition(hooks: DirectoryTransitionHooks): {
    change(directory: string | null, force?: boolean): void
    confirm(): void
    cancel(): boolean
    waiting(): boolean
} {
    let initialized = false
    let current: string | null = null
    let target: string | null = null
    let pending = false
    let forced = false

    function activate(): void {
        pending = false
        hooks.hideWarning()
        current = target
        initialized = true
        hooks.activate(target)
        hooks.resume()
    }

    function change(directory: string | null, force: boolean = false): void {
        if (pending) {
            target = directory
            forced ||= force
            hooks.showWarning(!forced && target === current)
            return
        }
        if (initialized && directory === current && !force) {
            return
        }
        target = directory
        hooks.suspend()
        if (initialized && hooks.hasSecrets()) {
            pending = true
            forced = force
            hooks.showWarning(false)
            return
        }
        activate()
    }

    function confirm(): void {
        if (!pending) return
        hooks.clearSecrets()
        forced = false
        activate()
    }

    function cancel(): boolean {
        if (!pending || forced || target !== current) return false
        pending = false
        hooks.hideWarning()
        hooks.resume()
        return true
    }

    return { change, confirm, cancel, waiting: (): boolean => pending }
}
