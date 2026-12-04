import { connectHost } from "@openchamber/sdk"
import type { HostClient } from "@openchamber/sdk"
import { clearPrivateProfileInputs, hasPrivateProfileInputs, mountProfiles } from "./profiles-view.js"
import { createDirectoryHandler, createReadyHandler } from "./ready.js"
import { createDirectoryTransition } from "./directory-transition.js"
import type { ProfileDrafts, SettingsDrafts } from "./drafts.js"
import { mountSettings } from "./settings-view.js"
import { createSdkTransport } from "./sdk-transport.js"
import { mountTabs } from "./tabs.js"
import { createCombinedRefresh } from "./refresh-all.js"

function cleanup(action: () => void): void {
    try { action() } catch {}
}

function start(): void {
    const settingsRoot = document.getElementById("settings-root")
    const profilesRoot = document.getElementById("profiles-root")
    const profileCreateActions = document.getElementById("profile-create-actions")
    const profilesScope = document.getElementById("profiles-scope")
    const profilesReadOnly = document.getElementById("profiles-read-only")
    const profilesRefreshStatus = document.getElementById("profiles-refresh-status")
    const statusHeader = document.getElementById("status-header")
    const tablist = document.getElementById("panel-tabs")
    const ids = ["settings", "models", "credentials", "permissions"]
    const tabs = ids.map((id): HTMLElement | null => document.getElementById(`tab-${id}`))
    const panels = ids.map((id): HTMLElement | null => document.getElementById(`panel-${id}`))
    const contents = ids.map((id): HTMLElement | null => document.getElementById(`${id}-content`))
    if (!(settingsRoot instanceof HTMLElement) || !(profilesRoot instanceof HTMLElement) || !(profileCreateActions instanceof HTMLElement)
        || !(profilesScope instanceof HTMLFieldSetElement) || !(profilesReadOnly instanceof HTMLElement)
        || !(profilesRefreshStatus instanceof HTMLElement) || !(statusHeader instanceof HTMLElement) || !(tablist instanceof HTMLElement)
        || !tabs.every((tab): tab is HTMLButtonElement => tab instanceof HTMLButtonElement)
        || !panels.every((panel): panel is HTMLElement => panel instanceof HTMLElement)
        || !contents.every((content): content is HTMLElement => content instanceof HTMLElement)) return

    mountTabs(tabs, panels)
    const sections = { settings: contents[0], models: contents[1], credentials: contents[2], permissions: contents[3] }
    let disposeProfiles = mountProfiles(profilesRoot, undefined, undefined, undefined, undefined, undefined, profileCreateActions)
    let appliedScope = false
    const appliedScopeChanged = (applied: boolean): void => {
        appliedScope = applied
        profilesScope.disabled = applied
        profilesReadOnly.hidden = !applied
        disposeProfiles.setReadOnly(applied)
    }

    let disposeSettings = mountSettings(settingsRoot, undefined, undefined, undefined, undefined, sections, undefined, undefined, profileCreateActions)
    let generation = 0
    const settingsDrafts: SettingsDrafts = new Map()
    const profileDrafts: ProfileDrafts = new Map()
    let stopped = false
    let suspended = false
    let invalidateSettings: () => void = (): void => {}
    const deferred: (() => void)[] = []
    let ready = false
    let manualScopeTransfer: { directory: string | null } | undefined
    let unsubscribeReady: () => void = (): void => {}
    let unsubscribeDirectory: () => void = (): void => {}
    let host: HostClient | undefined
    try {
        host = connectHost()
        const client = host
        let warning: HTMLElement | undefined
        let cancelWarning: HTMLButtonElement | undefined
        const transition = createDirectoryTransition({
            hasSecrets: (): boolean => hasPrivateProfileInputs(profilesRoot),
            clearSecrets: (): void => clearPrivateProfileInputs(profilesRoot),
            suspend: (): void => {
                suspended = true
                profilesRefreshStatus.textContent = ""
                statusHeader.inert = true
                tablist.inert = true
                for (const panel of panels) panel.inert = true
                invalidateSettings()
                disposeSettings.suspend()
            },
            resume: (): void => {
                suspended = false
                statusHeader.inert = false
                tablist.inert = false
                for (const panel of panels) panel.inert = false
                disposeSettings.resume()
                while (!suspended && deferred.length > 0) deferred.shift()?.()
            },
            showWarning: (canCancel: boolean): void => {
                if (warning) {
                    if (cancelWarning) cancelWarning.hidden = !canCancel
                    return
                }
                warning = document.createElement("section")
                warning.className = "notice stack"
                warning.setAttribute("role", "alertdialog")
                warning.setAttribute("aria-labelledby", "directory-warning-title")
                warning.setAttribute("aria-describedby", "directory-warning-description")
                const title = document.createElement("h2")
                title.id = "directory-warning-title"
                title.textContent = "Secret inputs will be cleared"
                const description = document.createElement("p")
                description.id = "directory-warning-description"
                description.textContent = "The directory or resolved scope changed. Secret inputs must be cleared before continuing. Non-secret drafts remain in memory for their original scope."
                const confirm = document.createElement("button")
                confirm.type = "button"
                confirm.textContent = "Clear secret inputs and continue"
                confirm.addEventListener("click", (): void => transition.confirm())
                cancelWarning = document.createElement("button")
                cancelWarning.type = "button"
                cancelWarning.textContent = "Keep editing in original scope"
                cancelWarning.hidden = !canCancel
                cancelWarning.addEventListener("click", (): void => { transition.cancel() })
                warning.append(title, description, confirm, cancelWarning)
                statusHeader.before(warning)
                confirm.focus()
            },
            hideWarning: (): void => {
                warning?.remove()
                warning = undefined
                cancelWarning = undefined
            },
            activate: (directory: string | null): void => {
                if (stopped) return
                const mountGeneration = ++generation
                profilesRefreshStatus.textContent = ""
                let profileScope: string | undefined
                let manualRefreshPending = false
                cleanup(disposeSettings)
                cleanup(disposeProfiles)
                let profilePolicyBlocked = [...settingsDrafts.values()].some((draft): boolean => draft.has("New credentials.provider"))
                const active = (): boolean => !stopped && !suspended && mountGeneration === generation
                const transport = createSdkTransport(client, directory, active)
                const catalogChanged = (snapshot: import("./transport.js").ProfilesSnapshot | undefined): void => {
                    if (active()) disposeSettings.setProviderCapabilities(snapshot?.providers)
                }
                if (profilePolicyBlocked) void transport.readProfiles().then((result): void => {
                    catalogChanged(result.ok ? result.value : undefined)
                })
                invalidateSettings = transport.invalidateSettings
                disposeProfiles = mountProfiles(profilesRoot, undefined, undefined, undefined, undefined, undefined, profileCreateActions)
                disposeProfiles.setReadOnly(appliedScope)
                const policyChanged = (pending: boolean): void => {
                    if (stopped || mountGeneration !== generation) return
                    if (suspended) {
                        deferred.push((): void => policyChanged(pending))
                        return
                    }
                    if (profilePolicyBlocked === pending) return
                    profilePolicyBlocked = pending
                    cleanup(disposeProfiles)
                    disposeProfiles = pending || profileScope === undefined
                        ? mountProfiles(profilesRoot, undefined, undefined, undefined, undefined, undefined, profileCreateActions)
                        : mountProfiles(profilesRoot, createSdkTransport(client, directory, active), profileDrafts, profileScope, undefined, active, profileCreateActions, catalogChanged)
                    disposeProfiles.setReadOnly(appliedScope)
                }
                const scopeResolved = (scopeId: string | undefined): void => {
                    if (stopped || mountGeneration !== generation) return
                    if (suspended) {
                        deferred.push((): void => scopeResolved(scopeId))
                        return
                    }
                    if (profileScope !== undefined && profileScope !== scopeId) {
                        if (manualRefreshPending) manualScopeTransfer = { directory }
                        transition.change(directory, true)
                        return
                    }
                    if (profileScope === scopeId) return
                    profileScope = scopeId
                    cleanup(disposeProfiles)
                    disposeProfiles = scopeId === undefined || profilePolicyBlocked
                        ? mountProfiles(profilesRoot, undefined, undefined, undefined, undefined, undefined, profileCreateActions)
                        : mountProfiles(profilesRoot, createSdkTransport(client, directory, active), profileDrafts, scopeId, undefined, active, profileCreateActions, catalogChanged)
                    disposeProfiles.setReadOnly(appliedScope)
                    const transfer = manualScopeTransfer
                    if (transfer && transfer.directory === directory) {
                        profilesRefreshStatus.textContent = "Refreshing profiles."
                        void (async (): Promise<void> => {
                            try {
                                let target = disposeProfiles
                                let result = await target.settled()
                                while (active() && manualScopeTransfer === transfer && target !== disposeProfiles) {
                                    target = disposeProfiles
                                    result = await target.settled()
                                }
                                if (!active() || manualScopeTransfer !== transfer || result === "stale") return
                                manualScopeTransfer = undefined
                                profilesRefreshStatus.textContent = result === "success" ? "" : "Profiles could not be refreshed. Check Credentials for details."
                            } catch {
                                if (active() && manualScopeTransfer === transfer) {
                                    manualScopeTransfer = undefined
                                    profilesRefreshStatus.textContent = "Profiles could not be refreshed. Check Credentials for details."
                                }
                            }
                        })()
                    }
                }
                appliedScopeChanged(false)
                const refreshAll = createCombinedRefresh(() => disposeProfiles, active,
                    (message): void => { profilesRefreshStatus.textContent = message })
                disposeSettings = mountSettings(settingsRoot, transport, policyChanged, settingsDrafts, scopeResolved, sections,
                    (applied): void => { if (active()) appliedScopeChanged(applied) }, async (refresh): Promise<void> => {
                        manualRefreshPending = true
                        try { await refreshAll(refresh) } finally { manualRefreshPending = false }
                    }, profileCreateActions)
            },
        })
        const changeDirectory = createDirectoryHandler((directory: string | null): void => {
            manualScopeTransfer = undefined
            if (!stopped) transition.change(directory)
        })
        unsubscribeReady = client.onReady(createReadyHandler(document.documentElement, (directory: string | null): void => {
            ready = true
            changeDirectory(directory)
        }))
        unsubscribeDirectory = client.onDirectory((directory: string | null): void => {
            if (ready) changeDirectory(directory)
        })
        window.addEventListener("pagehide", (): void => {
            if (stopped) return
            stopped = true
            manualScopeTransfer = undefined
            generation++
            cleanup(unsubscribeReady)
            cleanup(unsubscribeDirectory)
            cleanup(disposeSettings)
            cleanup(disposeProfiles)
            cleanup((): void => client.dispose())
        }, { once: true })
    } catch {
        stopped = true
        cleanup(unsubscribeReady)
        cleanup(unsubscribeDirectory)
        cleanup((): void => host?.dispose())
        cleanup(disposeSettings)
        cleanup(disposeProfiles)
        disposeSettings = mountSettings(settingsRoot, undefined, undefined, undefined, undefined, sections, undefined, undefined, profileCreateActions)
        disposeProfiles = mountProfiles(profilesRoot, undefined, undefined, undefined, undefined, undefined, profileCreateActions)
    }
}

start()
