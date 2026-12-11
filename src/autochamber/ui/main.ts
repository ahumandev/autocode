import { connectHost } from "@openchamber/sdk"
import type { HostClient } from "@openchamber/sdk"
import { clearPrivateProfileInputs, hasPrivateProfileInputs, mountProfiles } from "./profiles-view.js"
import { createDirectoryHandler, createReadyHandler } from "./ready.js"
import { createDirectoryTransition } from "./directory-transition.js"
import type { ProfileDrafts, SettingsDrafts } from "./drafts.js"
import { mountSettings } from "./settings-view.js"
import { createSdkTransport } from "./sdk-transport.js"
import { mountPanelNavigation, PANEL_NARROW_QUERY } from "./panel-navigation.js"
import { createCombinedRefresh } from "./refresh-all.js"
import { createConfirmationView } from "./confirmation-view.js"
import type { ProviderPolicy } from "./transport.js"

function cleanup(action: () => void): void {
    try { action() } catch {}
}

export function start(connect: typeof connectHost = connectHost, makeTransport: typeof createSdkTransport = createSdkTransport): void {
    const settingsRoot = document.getElementById("settings-root")
    const profilesRoot = document.getElementById("profiles-root")
    const profileCreateActions = document.getElementById("profile-create-actions")
    const profilesScope = document.getElementById("profiles-scope")
    const profilesReadOnly = document.getElementById("profiles-read-only")
    const profilesRefreshStatus = document.getElementById("profiles-refresh-status")
    const statusHeader = document.getElementById("status-header")
    const shell = document.getElementById("panel-navigation")
    const menu = document.getElementById("panel-menu")
    const detail = document.getElementById("panel-details")
    const back = document.getElementById("panel-back")
    const title = document.getElementById("panel-detail-title")
    const ids = ["settings", "models", "credentials", "permissions"]
    const buttons = ids.map((id): HTMLElement | null => document.getElementById(`nav-${id}`))
    const panels = ids.map((id): HTMLElement | null => document.getElementById(`panel-${id}`))
    const contents = ids.map((id): HTMLElement | null => document.getElementById(`${id}-content`))
    if (!(settingsRoot instanceof HTMLElement) || !(profilesRoot instanceof HTMLElement) || !(profileCreateActions instanceof HTMLElement)
        || !(profilesScope instanceof HTMLFieldSetElement) || !(profilesReadOnly instanceof HTMLElement)
        || !(profilesRefreshStatus instanceof HTMLElement) || !(statusHeader instanceof HTMLElement)
        || !(shell instanceof HTMLElement) || !(menu instanceof HTMLElement) || !(detail instanceof HTMLElement)
        || !(back instanceof HTMLButtonElement) || !(title instanceof HTMLElement)
        || !buttons.every((button): button is HTMLButtonElement => button instanceof HTMLButtonElement)
        || !panels.every((panel): panel is HTMLElement => panel instanceof HTMLElement)
        || !contents.every((content): content is HTMLElement => content instanceof HTMLElement)) return

    const disposePanelNavigation = mountPanelNavigation({
        shell, menu, detail, back, title,
        pages: buttons.map((button, index): { button: HTMLButtonElement; panel: HTMLElement } => ({ button, panel: panels[index] })),
    }, window.matchMedia(PANEL_NARROW_QUERY))
    const sections = { settings: contents[0], models: contents[1], credentials: contents[2], permissions: contents[3] }
    let disposeProfiles = mountProfiles(profilesRoot, undefined, undefined, undefined, undefined, undefined, profileCreateActions)
    let appliedScope = false
    let nativePolicy = false
    let profilePolicyBlocked = false
    let profilePolicyUncertain = false
    let profileRefreshGuard: object | undefined
    const appliedScopeChanged = (applied: boolean): void => {
        appliedScope = applied
        const readOnly = profilePolicyBlocked || profilePolicyUncertain || profileRefreshGuard !== undefined || (applied && !nativePolicy)
        profilesScope.disabled = profilePolicyBlocked || profilePolicyUncertain || profileRefreshGuard !== undefined
        profilesReadOnly.hidden = !applied || nativePolicy
        disposeProfiles.setReadOnly(readOnly)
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
        host = connect()
        const client = host
        let warning: HTMLElement | undefined
        let cancelWarning: HTMLButtonElement | undefined
        let cancelSecretConfirmation: (() => void) | undefined
        const transition = createDirectoryTransition({
            hasSecrets: (): boolean => hasPrivateProfileInputs(profilesRoot),
            clearSecrets: (): void => clearPrivateProfileInputs(profilesRoot),
            suspend: (): void => {
                cancelSecretConfirmation?.()
                suspended = true
                profilesRefreshStatus.textContent = ""
                statusHeader.inert = true
                shell.inert = true
                invalidateSettings()
                disposeSettings.suspend()
            },
            resume: (): void => {
                suspended = false
                appliedScopeChanged(appliedScope)
                statusHeader.inert = false
                shell.inert = false
                disposeSettings.resume()
                while (!suspended && deferred.length > 0) deferred.shift()?.()
            },
            showWarning: (canCancel: boolean): void => {
                if (warning) {
                    if (cancelWarning) cancelWarning.hidden = !canCancel
                    return
                }
                const view = createConfirmationView({
                    idBase: "directory-warning",
                    title: "Secret inputs will be cleared",
                    description: "The directory or resolved scope changed. Secret inputs must be cleared before continuing. Non-secret drafts remain in memory for their original scope.",
                    confirmLabel: "Clear secret inputs and continue",
                    cancelLabel: "Keep editing in original scope",
                })
                warning = view.section
                const confirm = view.confirm
                confirm.addEventListener("click", (): void => transition.confirm())
                cancelWarning = view.cancel
                cancelWarning.hidden = !canCancel
                cancelWarning.addEventListener("click", (): void => { transition.cancel() })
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
                let resolvedPolicy: ProviderPolicy | undefined
                let awaitingPolicyCatalog = false
                let manualRefreshPending = false
                let refreshSettingsTrusted = false
                cleanup(disposeSettings)
                cleanup(disposeProfiles)
                profilePolicyBlocked = [...settingsDrafts.values()].some((draft): boolean => draft.has("New credentials.provider"))
                profilePolicyUncertain = false
                const active = (): boolean => !stopped && !suspended && mountGeneration === generation
                const transport = makeTransport(client, directory, active)
                const catalogChanged = (snapshot: import("./transport.js").ProfilesSnapshot | undefined): void => {
                    if (!active()) return
                    disposeSettings.setProviderCapabilities(snapshot?.providers)
                    if (awaitingPolicyCatalog) {
                        profilePolicyUncertain = snapshot === undefined || resolvedPolicy === undefined || snapshot.policy !== resolvedPolicy
                            || (manualRefreshPending && !refreshSettingsTrusted)
                        profilesRefreshStatus.textContent = profilePolicyUncertain
                            ? "Credential policy or profile catalog is unavailable or changed. Refresh settings and profiles before writing." : ""
                        appliedScopeChanged(appliedScope)
                        disposeSettings.setPolicyRecovery(profilePolicyUncertain)
                        if (!profilePolicyUncertain) awaitingPolicyCatalog = false
                    }
                }
                if (profilePolicyBlocked) void transport.readProfiles().then((result): void => {
                    catalogChanged(result.ok ? result.value : undefined)
                })
                invalidateSettings = transport.invalidateSettings
                disposeProfiles = mountProfiles(profilesRoot, undefined, undefined, undefined, undefined, undefined, profileCreateActions)
                disposeProfiles.setReadOnly(appliedScope)
                const policyChanged = (pending: boolean, canceled: boolean = false, uncertain: boolean = false): boolean => {
                    if (stopped || mountGeneration !== generation) return false
                    if (suspended) {
                        deferred.push((): void => { policyChanged(pending, canceled, uncertain) })
                        return false
                    }
                    if (uncertain) {
                        profilePolicyBlocked = pending
                        profilePolicyUncertain = true
                        disposeSettings.setPolicyRecovery(true)
                        awaitingPolicyCatalog = false
                        profilesRefreshStatus.textContent = "Credential policy may have changed. Refresh settings and profiles before writing."
                        appliedScopeChanged(appliedScope)
                        return true
                    }
                    if (profilePolicyBlocked === pending && !profilePolicyUncertain) return true
                    profilesRefreshStatus.textContent = ""
                    profilePolicyBlocked = pending
                    appliedScopeChanged(appliedScope)
                    if (pending || canceled) return true
                    awaitingPolicyCatalog = true
                    profilePolicyUncertain = true
                    disposeSettings.setPolicyRecovery(true)
                    appliedScopeChanged(appliedScope)
                    cleanup(disposeProfiles)
                    disposeProfiles = pending || profileScope === undefined
                        ? mountProfiles(profilesRoot, undefined, undefined, undefined, undefined, undefined, profileCreateActions)
                        : mountProfiles(profilesRoot, makeTransport(client, directory, active), profileDrafts, profileScope, undefined, active, profileCreateActions, catalogChanged)
                    if (profileScope === undefined) profilesRefreshStatus.textContent = "Credential scope is unavailable. Refresh settings and profiles before writing."
                    disposeProfiles.setReadOnly(profilePolicyBlocked || profilePolicyUncertain || profileRefreshGuard !== undefined || (appliedScope && !nativePolicy))
                    return true
                }
                const confirmPrivateInputs = async (reason: "policy" | "refresh"): Promise<boolean> => {
                    if (!hasPrivateProfileInputs(profilesRoot)) return true
                    return new Promise<boolean>((resolve): void => {
                        const view = createConfirmationView({
                            idBase: `${reason}-warning`,
                            title: "Secret inputs will be cleared",
                            description: reason === "policy"
                                ? "Changing credential provider requires clearing secret inputs. Non-secret profile drafts remain in memory."
                                : "Refreshing profiles requires clearing secret inputs. Non-secret profile drafts remain in memory.",
                            confirmLabel: "Clear secret inputs and continue",
                            cancelLabel: "Keep editing",
                        })
                        const dialog = view.section
                        const confirm = view.confirm
                        const cancel = view.cancel
                        const finish = (accepted: boolean): void => {
                            if (cancelSecretConfirmation === undefined) return
                            cancelSecretConfirmation = undefined
                            dialog.remove()
                            if (accepted) clearPrivateProfileInputs(profilesRoot)
                            resolve(accepted)
                        }
                        cancelSecretConfirmation = (): void => finish(false)
                        confirm.addEventListener("click", (): void => finish(true))
                        cancel.addEventListener("click", (): void => finish(false))
                        statusHeader.before(dialog)
                        confirm.focus()
                    })
                }
                const scopeResolved = (scopeId: string | undefined, native: boolean = false, policy?: ProviderPolicy): void => {
                    if (stopped || mountGeneration !== generation) return
                    if (suspended) {
                        deferred.push((): void => scopeResolved(scopeId, native, policy))
                        return
                    }
                    nativePolicy = native
                    appliedScopeChanged(appliedScope)
                    if (profileScope !== undefined && (profileScope !== scopeId || resolvedPolicy !== policy)) {
                        if ((profilePolicyBlocked || profilePolicyUncertain) && !hasPrivateProfileInputs(profilesRoot)) {
                            profileScope = scopeId
                            resolvedPolicy = policy
                            return
                        }
                        if (manualRefreshPending) manualScopeTransfer = { directory }
                        transition.change(directory, true)
                        return
                    }
                    resolvedPolicy = policy
                    if (profileScope === scopeId) return
                    profileScope = scopeId
                    cleanup(disposeProfiles)
                    disposeProfiles = scopeId === undefined || profilePolicyBlocked
                        ? mountProfiles(profilesRoot, undefined, undefined, undefined, undefined, undefined, profileCreateActions)
                        : mountProfiles(profilesRoot, makeTransport(client, directory, active), profileDrafts, scopeId, undefined, active, profileCreateActions, catalogChanged)
                    disposeProfiles.setReadOnly(profilePolicyBlocked || profilePolicyUncertain || profileRefreshGuard !== undefined || (appliedScope && !nativePolicy))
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
                let refreshGuard: object | undefined
                const refreshAll = createCombinedRefresh(() => disposeProfiles, active,
                    (message): void => {
                        profilesRefreshStatus.textContent = profilePolicyUncertain && message !== "Refreshing profiles."
                            ? `${message ? `${message} ` : ""}Credential policy may be stale. Refresh settings and profiles before writing.`
                            : message
                    }, {
                        begin: async (): Promise<boolean> => {
                            refreshGuard = {}
                            profileRefreshGuard = refreshGuard
                            appliedScopeChanged(appliedScope)
                            disposeProfiles.clearRefreshToast()
                            return confirmPrivateInputs("refresh")
                        },
                        end: (): void => {
                            if (profileRefreshGuard !== refreshGuard) return
                            profileRefreshGuard = undefined
                            refreshGuard = undefined
                            if (!stopped && !suspended) appliedScopeChanged(appliedScope)
                        },
                    })
                disposeSettings = mountSettings(settingsRoot, transport, policyChanged, settingsDrafts, scopeResolved, sections,
                    (applied): void => { if (active()) appliedScopeChanged(applied) }, async (refresh): Promise<void> => {
                        manualRefreshPending = true
                        refreshSettingsTrusted = false
                        try { await refreshAll(refresh) } finally { manualRefreshPending = false }
                    }, profileCreateActions, (): Promise<boolean> => confirmPrivateInputs("policy"),
                    (policyValid): void => { if (manualRefreshPending) refreshSettingsTrusted = policyValid })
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
            cancelSecretConfirmation?.()
            manualScopeTransfer = undefined
            generation++
            cleanup(unsubscribeReady)
            cleanup(unsubscribeDirectory)
            cleanup(disposePanelNavigation)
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

if (typeof document !== "undefined") start()
