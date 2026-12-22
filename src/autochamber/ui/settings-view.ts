import { DIRECTORY_EFFECTS, isMappingName, issueText, MODEL_TIERS, PROVIDER_POLICIES, SYNC_METHODS } from "./transport.js"
import { captureSettingsDraft, isSettingsDraftControl, settingDraft } from "./drafts.js"
import { createToast } from "./toast.js"
import * as guestActions from "./guest-actions.js"
import type { DraftControl, SettingsDrafts } from "./drafts.js"
import type {
    AutoChamberTransport, DirectoryEffect, DirectoryEntry, DirectoryListing, ModelTier, ProfilesSnapshot, ProviderPolicy, ScalarSettingChange, ScopeView,
    SettingOriginView, SettingWrite, SettingsSnapshot, TierField, TierMap, TierViews, UiResult, ValueView,
} from "./transport.js"

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag)
    if (text !== undefined) node.textContent = text
    if (className !== undefined) node.className = className
    return node
}

function button(text: string, action: () => void, disabled: boolean = false): HTMLButtonElement {
    const node = element("button", text)
    node.type = "button"
    node.disabled = disabled
    node.addEventListener("click", action)
    return node
}

function labeled<T extends HTMLElement>(text: string, control: T, draftKey: string | null = text): HTMLLabelElement {
    const label = element("label", text, "field")
    if (draftKey !== null) control.dataset.draftKey = draftKey
    label.append(control)
    return label
}

function selectOptions(values: readonly string[], raw?: string, placeholderText?: string): HTMLSelectElement {
    const select = element("select")
    const placeholder = element("option", placeholderText ?? "Choose a value")
    placeholder.value = ""
    if (placeholderText !== undefined) placeholder.disabled = true
    select.append(placeholder)
    for (const value of values) {
        const option = element("option", value)
        option.value = value
        select.append(option)
    }
    if (raw !== undefined && raw !== "" && !values.includes(raw)) {
        const option = element("option", `${raw} (unavailable)`)
        option.value = raw
        option.disabled = true
        select.append(option)
    }
    select.value = raw ?? ""
    return select
}

function valueText(value: string | number | boolean | undefined): string {
    return value === undefined ? "unset" : JSON.stringify(value)
}

function fullSourceFile(file: string | undefined): string | undefined {
    if (!file || file.includes("\0") || /[\\/]$/.test(file)) return undefined
    return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+[\\/]|\/)/.test(file) ? file : undefined
}

function originDetails(parent: HTMLElement, label: string, origin: SettingOriginView): void {
    const group = element("div", undefined, "metadata")
    group.append(element("p", `${label} file: ${origin.file}`),
        element("p", `${label} path: ${JSON.stringify(origin.path)}`),
        element("p", `${label} scope: ${origin.scopeId ?? "read-only wrapper"}`))
    parent.append(group)
}

function valueDetails<T extends string | number | boolean>(
    parent: HTMLElement, view?: ValueView<T>, showRaw: boolean = true, scopeLabel: string = "selected scope",
): void {
    const raw = showRaw ? `Raw in ${scopeLabel}: ${view?.state === "invalid" ? "invalid (not displayed)" : valueText(view?.raw)}; ` : ""
    parent.append(element("p", `${raw}Effective: ${view?.effectiveAvailable === false ? "unavailable" : valueText(view?.effective)}`))
    parent.append(element("p", `State: ${view?.state ?? "unset"}; Source: ${view?.source ?? "no file source supplied"}`, "metadata"))
    if (view?.state === "invalid") parent.append(element("p", `${scopeLabel === "global scope" ? "Global" : "Selected"} scope contains an invalid value; loader result is shown separately.`, "notice danger"))
    if (view?.sourceOrigin) originDetails(parent, "Source", view.sourceOrigin)
    if (view?.overriddenOrigins) {
        for (const item of view.overriddenOrigins) originDetails(parent, "Overridden", item)
    } else if (view?.overridden !== undefined && view.overridden.length > 0) {
        parent.append(element("p", `Overridden sources: ${view.overridden.join(", ")}`, "metadata"))
    }
    if (view?.causeOrigin) originDetails(parent, "Cause", view.causeOrigin)
    else if (view?.cause !== undefined) parent.append(element("p", `Cause: ${view.cause}`, "metadata"))
}

function roles(scope: ScopeView): readonly ScopeView["role"][] {
    return scope.roles ?? [scope.role]
}

function sameRules(left: readonly DirectoryEntry[], right: readonly DirectoryEntry[]): boolean {
    return left.length === right.length && left.every((rule, index): boolean =>
        rule.id === right[index].id && rule.resource === right[index].resource && rule.effect === right[index].effect)
}

function defaultScope(snapshot: SettingsSnapshot): string | undefined {
    const active = snapshot.scopes.find((scope): boolean => scope.id === snapshot.activeScopeId)
    if (active !== undefined) return active.id
    for (const role of ["active", "worktree", "global"] as const) {
        const scope = snapshot.scopes.find((item): boolean => roles(item).includes(role))
        if (scope !== undefined) return scope.id
    }
    return undefined
}

function profileScope(snapshot: SettingsSnapshot): { scopeId: string | undefined; native: boolean; policy: ProviderPolicy | undefined } {
    const globals = snapshot.scopes.filter((scope): boolean => roles(scope).includes("global"))
    const resolved = snapshot.scopes.find((scope): boolean => scope.settings.credentialsProvider?.effective !== undefined)
        ?.settings.credentialsProvider?.effective
    const native = resolved === "windows" || resolved === "linux"
    return { scopeId: native ? (globals.length === 1 ? globals[0].id : undefined) : defaultScope(snapshot), native, policy: resolved }
}

const APPLIED_SCOPE = "$applied"

function selectedProfileScope(snapshot: SettingsSnapshot, selectedId: string | undefined): ReturnType<typeof profileScope> {
    const applied = profileScope(snapshot)
    const globals = snapshot.scopes.filter((scope): boolean => roles(scope).includes("global"))
    const global = globals.length === 1 ? globals[0] : undefined
    if (global === undefined && applied.native) return { ...applied, scopeId: undefined }
    const globalView = global?.settings.credentialsProvider
    const globalPolicy = globalView?.raw ?? globalView?.defaultValue
        ?? (globalView?.sourceOrigin === undefined || globalView.sourceOrigin.scopeId === global?.id ? globalView?.effective : undefined)
    if (selectedId === APPLIED_SCOPE) {
        return { ...applied, scopeId: global && snapshot.scopes.length > 0 ? APPLIED_SCOPE : undefined }
    }
    const selected = snapshot.scopes.find((scope): boolean => scope.id === selectedId)
    const policy = selected && roles(selected).includes("global") ? globalPolicy
        : selected?.settings.credentialsProvider?.raw ?? globalPolicy
    const native = policy === "windows" || policy === "linux"
    return { scopeId: native && policy === globalPolicy ? global?.id : selected?.id, native, policy }
}

const TIER_VARIANTS = ["none", "low", "medium", "high", "xhigh", "max"] as const
let tierVariantListSequence = 0
let ruleResourceHelpSequence = 0

export function mountSettings(
    root: HTMLElement, transport?: AutoChamberTransport, onCredentialPolicyWrite?: (pending: boolean, canceled?: boolean, uncertain?: boolean) => boolean | void,
    drafts: SettingsDrafts = new Map(), onResolvedScope?: (scopeId: string | undefined, native: boolean, policy: ProviderPolicy | undefined) => void,
    sections?: { settings: HTMLElement; models: HTMLElement; credentials: HTMLElement; permissions: HTMLElement },
    onAppliedScopeChange?: (applied: boolean) => void,
    onManualRefresh?: (refreshSettings: () => Promise<void>) => Promise<void>,
    profileActionsRoot?: HTMLElement,
    confirmCredentialPolicyWrite?: () => Promise<boolean>,
    onFreshSettings?: (policyValid: boolean) => void,
): (() => void) & { suspend(): void; resume(): void; setProviderCapabilities(providers: ProfilesSnapshot["providers"]): void; setPolicyRecovery(value: boolean): void } {
    let snapshot: SettingsSnapshot | undefined
    let selectedId: string | undefined
    let renderedScopeId: string | undefined
    let pending = false
    let manualPending = false
    let manualStartGeneration = 0
    let deferredScope: { id: string; from: string | undefined; generation: number } | undefined
    let validatedSettings: { generation: number; snapshot: SettingsSnapshot } | undefined
    let blocked = true
    let disposed = false
    let suspended = false
    let generation = 0
    let reloadRequired = false
    let focusDraftKey: string | undefined
    let focusScope = false
    let focusScopeRoot: HTMLElement | undefined
    let focusButtonLabel: string | undefined
    let writingScopeId: string | undefined
    let writingProviderTransition = false
    let writingCredentialPolicy = false
    let policyUncertain = false
    let policyRecovery = false
    let uncertainPolicyWrite: { scope: ScopeView; change: ScalarSettingChange; acknowledged: boolean } | undefined
    let policyReviewStaged = false
    let intentSequence = 0
    for (const draft of drafts.values()) {
        for (const key of draft.keys()) {
            const match = /^\$intent:(\d+)$/.exec(key)
            const value = match ? Number(match[1]) : 0
            if (Number.isSafeInteger(value)) intentSequence = Math.max(intentSequence, value)
        }
    }
    let supportedProviders: readonly string[] = []
    let updateCredentialPolicyWarning: (() => void) | undefined
    let renderedPolicyDraft: string | undefined
    let rawRuleDetails: HTMLDetailsElement | undefined
    let effectiveRuleDetails: HTMLDetailsElement | undefined
    const queued = new Map<string, {
        scopeId: string
        change: SettingWrite["change"]
        draftKeys: readonly string[]
        savedDrafts: Map<string, string | undefined>
        ready: boolean
        rules?: readonly DirectoryEntry[]
    }>()
    const unsavedScopes = new Set<string>()
    const autosaveControls: { controls: (HTMLInputElement | HTMLSelectElement)[]; save(): void }[] = []
    const toast = createToast()
    const initialValues = new WeakMap<DraftControl, string>()
    const panel = element("section", undefined, "panel stack")
    const status = element("p", "", "status")
    const permissionStatus = element("p", "", "status")
    const credentialStatus = element("p", "", "status")
    const content = element("div", undefined, "stack")
    const sectionRoots = sections ? [sections.settings, sections.models, sections.credentials, sections.permissions]
        .filter((target): target is HTMLElement => target !== undefined) : []
    const draftRoots = [content, ...sectionRoots]
    status.setAttribute("role", "status")
    status.setAttribute("aria-live", "polite")
    status.setAttribute("aria-label", "Settings status")
    permissionStatus.setAttribute("role", "status")
    permissionStatus.setAttribute("aria-live", "polite")
    credentialStatus.setAttribute("role", "status")
    credentialStatus.setAttribute("aria-live", "polite")
    credentialStatus.setAttribute("aria-label", "Credential policy status")
    const actions = element("div", undefined, "configuration-actions")
    const sources = element("details", undefined, "configuration-sources")
    const sourceList = element("ol")
    sources.append(element("summary", "Configuration files in application order"), sourceList)
    actions.append(sources)
    panel.append(status, actions, content)
    root.replaceChildren(panel)
    const refreshAction = guestActions.mountGuestAction(actions, {
        label: "Refresh", variant: "outline", disabled: transport === undefined,
        onPress: (): void => { void manualRefresh() },
    })

    function setStatus(text: string, invalid: boolean = false): void {
        status.textContent = text
        status.className = invalid ? "status danger" : "status"
    }

    function currentScope(): ScopeView | undefined {
        const id = selectedId === APPLIED_SCOPE && snapshot ? defaultScope(snapshot) : selectedId
        return snapshot?.scopes.find((scope): boolean => scope.id === id)
    }

    function selectScope(id: string | undefined, notify: boolean = true): void {
        if (id !== selectedId && !writingCredentialPolicy) retainQueued()
        selectedId = id
        onAppliedScopeChange?.(id === APPLIED_SCOPE)
        if (snapshot && notify) {
            const profile = selectedProfileScope(snapshot, id)
            onResolvedScope?.(profile.scopeId, profile.native, profile.policy)
        }
    }

    function recordDraft(event: Event): void {
        const target = event.target
        const scope = currentScope()
        if (!scope || (!(target instanceof HTMLInputElement) && !(target instanceof HTMLSelectElement))) return
        const key = target.dataset.draftKey
        if (selectedId === APPLIED_SCOPE && (key !== "New credentials.provider" || !snapshot || !profileScope(snapshot).native)) return
        if (key !== undefined && isSettingsDraftControl(target)) {
            if (key === "New credentials.provider" && onCredentialPolicyWrite?.(true) === false) {
                target.value = initialValues.get(target) ?? target.value
                return
            }
            const draftScope = target.dataset.draftScopeId ?? scope.id
            settingDraft(drafts, draftScope).set(key, target.value)
            for (const item of queued.values()) {
                if (item.scopeId === draftScope && item.draftKeys.includes(key)) {
                    item.ready = false
                    unsavedScopes.add(scope.id)
                    setStatus("Changed edit remains a draft until applied.")
                }
            }
        }
    }

    function captureDraft(): void {
        for (const target of draftRoots) {
            const controls = Array.from(target.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-draft-key]"))
            if (renderedScopeId !== undefined) {
                captureSettingsDraft(settingDraft(drafts, renderedScopeId),
                    controls.filter((control): boolean => control.dataset.draftScopeId === undefined), initialValues)
            }
            for (const control of controls) {
                if (control.dataset.draftScopeId !== undefined) {
                    if (selectedId === APPLIED_SCOPE && control.dataset.draftKey === "New credentials.provider"
                        && snapshot && !profileScope(snapshot).native) continue
                    captureSettingsDraft(settingDraft(drafts, control.dataset.draftScopeId), [control], initialValues)
                }
            }
        }
    }

    function restoreDraft(scope: ScopeView): void {
        for (const control of draftRoots.flatMap((target): (HTMLInputElement | HTMLSelectElement)[] =>
            Array.from(target.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-draft-key]")))) {
            if (selectedId === APPLIED_SCOPE && control.dataset.draftScopeId === undefined) continue
            const key = control.dataset.draftKey
            const value = key === undefined ? undefined : settingDraft(drafts, control.dataset.draftScopeId ?? scope.id).get(key)
            if (!isSettingsDraftControl(control)) continue
            if (key === "New credentials.provider") renderedPolicyDraft = value
            if (value === undefined) {
                initialValues.set(control, control.value)
                continue
            }
            if (control instanceof HTMLSelectElement && value && !Array.from(control.options).some((option): boolean => option.value === value)) {
                const option = element("option", `${value} (unavailable)`)
                option.value = value
                option.disabled = true
                control.append(option)
            }
            control.value = value
            initialValues.set(control, control.value)
        }
    }

    for (const target of [panel, ...sectionRoots]) {
        target.addEventListener("input", recordDraft, true)
        target.addEventListener("change", recordDraft, true)
    }

    function canWrite(scope: ScopeView, credential: boolean = false): boolean {
        return (credential ? snapshot !== undefined && snapshot.scopes.filter((item): boolean => roles(item).includes("global")).length === 1
            && snapshot.scopes.find((item): boolean => item.id === scope.id) === scope
            && roles(scope).includes("global") && (selectedId !== APPLIED_SCOPE || profileScope(snapshot).native)
            : selectedId !== APPLIED_SCOPE && currentScope() === scope)
            && !disposed && !suspended && !pending && !manualPending && !blocked && transport !== undefined
            && scope.writable === true && typeof scope.revision === "string" && scope.revision.length > 0
            && scope.scopeState !== "invalid" && scope.scopeState !== "unreadable"
    }

    function canWriteQueued(scope: ScopeView): boolean {
        return snapshot !== undefined && snapshot.scopes.filter((item): boolean => item.id === scope.id).length === 1
            && snapshot.scopes.find((item): boolean => item.id === scope.id) === scope
            && !disposed && !suspended && !pending && !manualPending && !blocked && transport !== undefined
            && scope.writable === true && typeof scope.revision === "string" && scope.revision.length > 0
            && scope.scopeState !== "invalid" && scope.scopeState !== "unreadable"
    }

    function canEdit(scope: ScopeView, credential: boolean = false): boolean {
        return canWrite(scope, credential) || (!credential && pending && !manualPending && writingScopeId === scope.id && selectedId === scope.id
            && !disposed && !suspended && currentScope() === scope)
            || (!credential && writingCredentialPolicy && pending && !manualPending && selectedId === scope.id
                && !disposed && !suspended && transport !== undefined && currentScope() === scope
                && scope.writable === true && typeof scope.revision === "string" && scope.revision.length > 0
                && scope.scopeState !== "invalid" && scope.scopeState !== "unreadable")
            || (!credential && policyUncertain && !pending && !manualPending && selectedId === scope.id
                && !disposed && !suspended && currentScope() === scope && scope.writable === true)
    }

    function canBrowse(scope: ScopeView): boolean {
        return canWrite(scope) || canStage(scope)
    }

    function canStage(scope: ScopeView): boolean {
        return (writingCredentialPolicy || policyUncertain) && canEdit(scope)
    }

    function policySnapshotMatches(value: SettingsSnapshot, scope: ScopeView, change: ScalarSettingChange, acknowledged: boolean = true): boolean {
        const globals = value.scopes.filter((candidate): boolean => roles(candidate).includes("global"))
        const global = globals.length === 1 ? globals[0] : undefined
        const profile = selectedProfileScope(value, global?.id)
        if (!global || global.id !== scope.id || global.source !== scope.source || global.scopeRoot !== scope.scopeRoot
            || JSON.stringify(roles(global)) !== JSON.stringify(roles(scope)) || !global.writable || !global.revision
            || global.scopeState === "invalid" || global.scopeState === "unreadable"
            || profile.scopeId === undefined || profile.policy === undefined) return false
        if (!acknowledged) return true
        if (change.op === "set" && profile.policy !== change.value) return false
        const previous = scope.settings.credentialsProvider?.raw
        if ((change.op === "set" ? previous !== change.value : previous !== undefined) && global.revision === scope.revision) return false
        return true
    }

    function retainIntent(scope: ScopeView, change: SettingWrite["change"], preimage: unknown): void {
        const draft = settingDraft(drafts, scope.id)
        const key = `$intent:${++intentSequence}`
        draft.set(key, JSON.stringify({
            scopeId: scope.id, source: scope.source, scopeRoot: scope.scopeRoot, roles: roles(scope),
            revision: scope.revision, draftVersion: intentSequence, change, preimage,
        }))
        unsavedScopes.add(scope.id)
    }

    function stageIntent(scope: ScopeView, change: SettingWrite["change"], preimage: unknown): void {
        if (!canStage(scope)) return
        captureDraft()
        for (const item of queued.values()) {
            const base = snapshot?.scopes.find((candidate): boolean => candidate.id === item.scopeId)
            if (base) retainIntent(base, item.change, item.rules ?? base.settings)
            else {
                const key = `$intent:${++intentSequence}`
                settingDraft(drafts, item.scopeId).set(key, JSON.stringify({
                    scopeId: item.scopeId, draftVersion: intentSequence, change: item.change, preimage: item.rules,
                }))
                unsavedScopes.add(item.scopeId)
            }
        }
        queued.clear()
        retainIntent(scope, change, preimage)
        policyReviewStaged = true
        setStatus("Action staged for review; it will not be applied automatically.")
        render()
    }

    function retainQueued(): void {
        for (const item of queued.values()) unsavedScopes.add(item.scopeId)
        queued.clear()
    }

    function autosave(scope: ScopeView, change: SettingWrite["change"], draftKeys: readonly string[], rules?: readonly DirectoryEntry[]): void {
        const credential = change.kind === "scalar" && change.key === "credentialsProvider"
        if (canWrite(scope, credential)) {
            void write(scope, change, draftKeys)
            return
        }
        if (policyUncertain && canStage(scope)) {
            stageIntent(scope, change, rules ?? scope.settings)
            return
        }
        if (!canEdit(scope) || !pending) return
        captureDraft()
        if (writingCredentialPolicy && policyReviewStaged) {
            stageIntent(scope, change, rules ?? scope.settings)
            return
        }
        const savedDrafts = new Map(draftKeys.map((key): [string, string | undefined] => [key, settingDraft(drafts, scope.id).get(key)]))
        const queueKey = JSON.stringify([scope.id, ...draftKeys])
        const existing = queued.get(queueKey)
        if (writingCredentialPolicy && existing && change.kind !== "scalar"
            && (change.kind === "externalDirectory" && change.op === "append"
                || JSON.stringify(existing.change) !== JSON.stringify(change))) {
            stageIntent(scope, change, rules ?? scope.settings)
            return
        }
        queued.set(queueKey, { scopeId: scope.id, change, draftKeys, savedDrafts, ready: true, ...(rules ? { rules } : {}) })
        setStatus("Writing setting; additional edits queued.")
    }

    function queueDetachedEdits(excluded: readonly string[]): void {
        for (const item of autosaveControls) {
            if (item.controls.some((control): boolean => !control.disabled && !excluded.includes(control.dataset.draftKey ?? "")
                && initialValues.has(control) && initialValues.get(control) !== control.value)) item.save()
        }
        for (const target of draftRoots) {
            for (const control of Array.from(target.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-draft-key]"))) {
                if (!control.disabled && !excluded.includes(control.dataset.draftKey ?? "")
                    && initialValues.has(control) && initialValues.get(control) !== control.value
                    && !autosaveControls.some((item): boolean => item.controls.includes(control)) && renderedScopeId) {
                    unsavedScopes.add(renderedScopeId)
                }
            }
        }
    }

    function current(token: number, scopeId: string | undefined): boolean {
        return !disposed && !suspended && token === generation && selectedId === scopeId
    }

    function finish(token: number): void {
        if (disposed) return
        pending = false
        if (suspended) return
        if (reloadRequired) {
            reloadRequired = false
            void load()
        } else if (token === generation) {
            captureDraft()
            render()
        }
    }

    async function load(): Promise<void> {
        if (disposed || suspended || pending || transport === undefined) return
        toast.clear()
        captureDraft()
        const token = ++generation
        validatedSettings = undefined
        const scopeId = selectedId
        pending = true
        blocked = true
        setStatus("Loading settings.")
        render()
        try {
            const result = await transport.readSettings()
            if (!current(token, scopeId)) return
            if (result.ok) {
                captureDraft()
                snapshot = result.value
                if (selectedId === undefined) selectScope(APPLIED_SCOPE, false)
                else if (selectedId !== APPLIED_SCOPE && !snapshot.scopes.some((scope): boolean => scope.id === selectedId)) selectScope(defaultScope(snapshot), false)
                const globalScope = snapshot.scopes.find((scope): boolean => roles(scope).includes("global"))
                const profile = selectedProfileScope(snapshot, globalScope?.id)
                const selectedProfile = selectedProfileScope(snapshot, selectedId)
                onResolvedScope?.(selectedProfile.scopeId, selectedProfile.native, selectedProfile.policy)
                if (disposed || suspended || token !== generation) return
                const recoveredPolicy = policyUncertain && uncertainPolicyWrite !== undefined
                    && policySnapshotMatches(snapshot, uncertainPolicyWrite.scope, uncertainPolicyWrite.change, uncertainPolicyWrite.acknowledged)
                if (recoveredPolicy) {
                    policyUncertain = false
                    uncertainPolicyWrite = undefined
                }
                blocked = policyUncertain
                const globals = snapshot.scopes.filter((scope): boolean => roles(scope).includes("global"))
                const global = globals.length === 1 ? globals[0] : undefined
                const policyValid = global !== undefined && global.writable === true && Boolean(global.revision)
                    && global.scopeState !== "invalid" && global.scopeState !== "unreadable"
                    && profile.scopeId !== undefined && profile.policy !== undefined
                if (!blocked) onFreshSettings?.(policyValid)
                const persistedPolicy = global?.settings.credentialsProvider
                const policyDraft = global && drafts.get(global.id)
                const matchingDraft = !blocked && policyValid && persistedPolicy?.state === "local" && persistedPolicy.effectiveAvailable !== false
                    && persistedPolicy.raw === profile.policy && policyDraft?.get("New credentials.provider") === persistedPolicy.raw
                if (matchingDraft) {
                    policyDraft?.delete("New credentials.provider")
                }
                if (recoveredPolicy || matchingDraft) {
                    onCredentialPolicyWrite?.([...drafts.values()].some((draft): boolean => draft.has("New credentials.provider")))
                }
                const reconciliationFailed = policyUncertain || (policyRecovery && !policyValid)
                setStatus(reconciliationFailed ? "Credential policy could not be verified; refresh and review before writing." : "")
                if (!reconciliationFailed) {
                    credentialStatus.textContent = ""
                    credentialStatus.className = "status"
                    toast.show("Settings refreshed")
                    validatedSettings = { generation: token, snapshot: result.value }
                }
            } else {
                setStatus(`${issueText(result.issue)} Retry refresh before writing.`, result.issue.code === "invalid")
            }
            if (permissionStatus.textContent) {
                permissionStatus.textContent = status.textContent
                permissionStatus.className = status.className
            }
        } catch {
            if (current(token, scopeId)) {
                setStatus("Settings could not be loaded. Retry refresh before writing.")
                if (permissionStatus.textContent) {
                    permissionStatus.textContent = status.textContent
                    permissionStatus.className = status.className
                }
            }
        } finally {
            finish(token)
        }
    }

    function finishDeferredScope(): void {
        const deferred = deferredScope
        deferredScope = undefined
        if (!deferred || disposed || suspended) return
        const validated = validatedSettings
        const validSnapshot = validated !== undefined && validated.generation === generation && validated.snapshot === snapshot
        const validScope = deferred.id === APPLIED_SCOPE ? (snapshot?.scopes.length ?? 0) > 0
            : snapshot?.scopes.filter((scope): boolean => scope.id === deferred.id).length === 1
        if (validSnapshot && deferred.generation === generation && deferred.from === selectedId && validScope) {
            toast.clear()
            permissionStatus.textContent = ""
            permissionStatus.className = "status"
            selectScope(deferred.id)
        } else {
            setStatus(`${status.textContent ? `${status.textContent} ` : ""}Scope selection was not applied; refresh and choose a scope again.`)
        }
    }

    async function manualRefresh(): Promise<void> {
        if (manualPending || pending || disposed || suspended || transport === undefined) return
        manualPending = true
        manualStartGeneration = generation
        deferredScope = undefined
        toast.clear()
        captureDraft()
        render()
        try {
            if (onManualRefresh) await onManualRefresh(load)
            else await load()
        } finally {
            manualPending = false
            if (!disposed && !suspended) {
                captureDraft()
                finishDeferredScope()
                render()
            } else {
                deferredScope = undefined
            }
        }
    }

    async function write(
        scope: ScopeView, change: SettingWrite["change"], draftKeys: readonly string[] = [],
        moveFocus?: { index: number; direction: "up" | "down" },
        queuedDrafts?: Map<string, string | undefined>,
    ): Promise<void> {
        const policy = change.kind === "scalar" && change.key === "credentialsProvider"
        if (!(queuedDrafts === undefined ? canWrite(scope, policy) : !policy && canWriteQueued(scope)) || transport === undefined) return
        if (policy && onCredentialPolicyWrite?.(true) === false) return
        const priorPolicyDraft = policy ? renderedPolicyDraft : undefined
        captureDraft()
        const token = ++generation
        const selectedScopeId = selectedId
        const activeWrite = (): boolean => !disposed && !suspended && token === generation
            && (policy || queuedDrafts !== undefined || selectedId === selectedScopeId)
        const request: SettingWrite = { scopeId: scope.id, revision: scope.revision, change }
        const savedDrafts = queuedDrafts ?? new Map(draftKeys.map((key): [string, string | undefined] => [key, settingDraft(drafts, scope.id).get(key)]))
        const operationStatus = policy ? credentialStatus : status
        const move = change.kind === "externalDirectory" && change.op === "move"
        const providerTransition = change.kind === "provider" || (change.kind === "scalar" && change.key === "tierSelector")
        let moved = false
        let refreshedMove = false
        let completed = false
        let canceled = false
        let writeStarted = false
        let policyQueueInvalid = false
        pending = true
        blocked = true
        writingScopeId = scope.id
        writingProviderTransition = providerTransition
        writingCredentialPolicy = policy
        if (policy) policyReviewStaged = [...drafts.values()].some((draft): boolean =>
            [...draft.keys()].some((key): boolean => key.startsWith("$intent:")))
        operationStatus.textContent = "Writing setting."
        operationStatus.className = "status"
        if (move) {
            permissionStatus.textContent = "Moving rule."
            permissionStatus.className = "status"
        }
        if (providerTransition) {
            retainQueued()
            unsavedScopes.add(scope.id)
        } else if (policy) {
            if (renderedScopeId !== undefined && [...settingDraft(drafts, renderedScopeId).keys()]
                .some((key): boolean => key !== "New credentials.provider")) unsavedScopes.add(renderedScopeId)
        } else queueDetachedEdits(draftKeys)
        render()
        try {
            if (policy && confirmCredentialPolicyWrite) {
                const confirmed = await confirmCredentialPolicyWrite()
                if (!activeWrite()) return
                if (!confirmed) {
                    canceled = true
                    blocked = false
                    for (const key of draftKeys) {
                        if (priorPolicyDraft === undefined) settingDraft(drafts, scope.id).delete(key)
                        else settingDraft(drafts, scope.id).set(key, priorPolicyDraft)
                    }
                    onCredentialPolicyWrite?.(priorPolicyDraft !== undefined, true)
                    operationStatus.textContent = "Credential policy change canceled; private profile inputs remain."
                    return
                }
            }
            if (policy) onCredentialPolicyWrite?.(true)
            let result: UiResult<void>
            try {
                writeStarted = true
                result = await transport.writeSetting(request)
            } catch (error) {
                if (!move) throw error
                result = { ok: false, issue: { code: "failed" } }
            }
            if (policy && result.ok) moved = true
            if (!activeWrite()) return
            if (!result.ok) {
                operationStatus.textContent = `${issueText(result.issue)} ${move ? "Reloading actual settings." : "Refresh before writing again."}`
                operationStatus.className = result.issue.code === "invalid" ? "status danger" : "status"
                if (!move) return
                permissionStatus.textContent = status.textContent
                permissionStatus.className = status.className
            } else {
                moved = true
                captureDraft()
                operationStatus.textContent = "Refreshing settings after write."
                operationStatus.className = "status"
            }
            const refreshed = await transport.readSettings()
            if (!activeWrite()) return
            if (refreshed.ok) {
                captureDraft()
                if (result.ok) {
                    for (const key of draftKeys) {
                        const draft = settingDraft(drafts, scope.id)
                        if (draft.get(key) === savedDrafts.get(key)) draft.delete(key)
                    }
                    if (![...settingDraft(drafts, scope.id).keys()].some((key): boolean => key !== "$provider")) unsavedScopes.delete(scope.id)
                }
                if (result.ok && !providerTransition && !policy) queueDetachedEdits([])
                if (policy && result.ok) {
                    const globals = refreshed.value.scopes.filter((candidate): boolean => roles(candidate).includes("global"))
                    const global = globals.length === 1 ? globals[0] : undefined
                    policyQueueInvalid = !global || global.id !== scope.id || !global.writable || !global.revision
                        || global.source !== scope.source || global.scopeRoot !== scope.scopeRoot
                        || JSON.stringify(roles(global)) !== JSON.stringify(roles(scope))
                        || global.scopeState === "invalid" || global.scopeState === "unreadable"
                    for (const item of queued.values()) {
                        const before = snapshot?.scopes.find((candidate): boolean => candidate.id === item.scopeId)
                        const after = refreshed.value.scopes.find((candidate): boolean => candidate.id === item.scopeId)
                        const sameIdentity = before && after && before.id === after.id && before.source === after.source
                            && before.scopeRoot === after.scopeRoot && JSON.stringify(roles(before)) === JSON.stringify(roles(after))
                        const sameBase = before && after && (item.scopeId === scope.id
                            ? JSON.stringify({ ...before.settings, credentialsProvider: undefined })
                                === JSON.stringify({ ...after.settings, credentialsProvider: undefined })
                                && JSON.stringify(before.rawProviders) === JSON.stringify(after.rawProviders)
                                && JSON.stringify(before.selectableProviders) === JSON.stringify(after.selectableProviders)
                            : before.revision === after.revision)
                        if (!sameIdentity || !sameBase || !after?.writable || !after.revision
                            || (item.rules && !sameRules(item.rules, after.settings.externalDirectories?.raw ?? []))
                            || after.scopeState === "invalid" || after.scopeState === "unreadable") policyQueueInvalid = true
                    }
                }
                if (!policy && result.ok && queuedDrafts !== undefined) {
                    for (const item of queued.values()) {
                        if (item.scopeId === scope.id) continue
                        const before = snapshot?.scopes.find((candidate): boolean => candidate.id === item.scopeId)
                        const after = refreshed.value.scopes.find((candidate): boolean => candidate.id === item.scopeId)
                        if (!before || !after || before.source !== after.source || before.scopeRoot !== after.scopeRoot
                            || JSON.stringify(roles(before)) !== JSON.stringify(roles(after)) || before.revision !== after.revision
                            || !after.writable || !after.revision || after.scopeState === "invalid" || after.scopeState === "unreadable") {
                            policyQueueInvalid = true
                        }
                    }
                }
                if (result.ok && change.kind === "externalDirectory" && change.op === "update") {
                    const before = scope.settings.externalDirectories?.raw ?? []
                    const after = refreshed.value.scopes.find((item): boolean => item.id === scope.id)?.settings.externalDirectories?.raw
                    const expected = before.map((rule): DirectoryEntry => rule.id === change.id
                        ? { ...rule, resource: change.resource, effect: change.effect } : rule)
                    if (after && sameRules(expected, after)) {
                        for (const item of queued.values()) {
                            if (item.scopeId === scope.id && item.rules && sameRules(item.rules, before)) item.rules = after
                        }
                    }
                }
                snapshot = refreshed.value
                if (selectedId !== APPLIED_SCOPE && !snapshot.scopes.some((item): boolean => item.id === selectedId)) selectScope(defaultScope(snapshot), false)
                const selectedProfile = selectedProfileScope(snapshot, selectedId)
                onResolvedScope?.(selectedProfile.scopeId, selectedProfile.native, selectedProfile.policy)
                if (disposed || suspended || token !== generation) return
                blocked = false
                refreshedMove = move
                completed = result.ok && (!policy || (!policyQueueInvalid && policySnapshotMatches(snapshot, scope, change)))
                if (moved) operationStatus.textContent = policy ? "" : "Setting saved and refreshed. Running sessions may require a reload."
                else operationStatus.textContent = `${issueText(result.ok ? { code: "failed" } : result.issue)} Actual settings refreshed.`
                operationStatus.className = !result.ok && result.issue.code === "invalid" ? "status danger" : "status"
                if (policyQueueInvalid) {
                    retainQueued()
                    setStatus("Settings changed; queued edits remain unsaved. Refresh and review before writing.")
                    blocked = true
                } else if (policy && policyReviewStaged) {
                    retainQueued()
                    setStatus("Actions and edits remain unsaved for review; no queued edits were applied.")
                }
                if (move) {
                    permissionStatus.textContent = status.textContent
                    permissionStatus.className = status.className
                }
            } else {
                operationStatus.textContent = `${result.ok ? "Setting was saved. " : `${issueText(result.issue)} `}${issueText(refreshed.issue)} Refresh before writing again.`
                operationStatus.className = (!result.ok && result.issue.code === "invalid") || refreshed.issue.code === "invalid" ? "status danger" : "status"
                if (move) {
                    permissionStatus.textContent = status.textContent
                    permissionStatus.className = status.className
                }
            }
        } catch {
            if (activeWrite()) {
                operationStatus.textContent = `${move && permissionStatus.textContent ? `${permissionStatus.textContent} ` : ""}${moved ? "Setting was saved; refresh failed." : "Settings operation failed."} Refresh before writing again.`
                operationStatus.className = "status"
                if (move) {
                    permissionStatus.textContent = status.textContent
                    permissionStatus.className = status.className
                }
            }
        } finally {
            writingScopeId = undefined
            writingProviderTransition = false
            writingCredentialPolicy = false
            if (!completed || !activeWrite()) {
                captureDraft()
                if ([...settingDraft(drafts, scope.id).keys()].some((key): boolean => key !== "$provider")) unsavedScopes.add(scope.id)
                if (policy && queued.size > 0) setStatus("Queued edits remain unsaved. Refresh and review before writing.")
                retainQueued()
            }
            if (policy && !canceled) {
                if (writeStarted && !completed) {
                    policyUncertain = true
                    blocked = true
                    if (policy) uncertainPolicyWrite = { scope, change, acknowledged: moved }
                    if (moved && activeWrite()) {
                        operationStatus.textContent = "Credential policy was saved, but its current state is uncertain. Refresh settings and profiles before writing."
                        operationStatus.className = "status"
                    }
                }
                if (moved && !completed && activeWrite()) {
                    for (const key of draftKeys) {
                        const draft = settingDraft(drafts, scope.id)
                        if (draft.get(key) === savedDrafts.get(key)) draft.delete(key)
                    }
                    for (const target of draftRoots) {
                        for (const control of Array.from(target.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-draft-key]"))) {
                            if (control.dataset.draftKey === "New credentials.provider" && control.dataset.draftScopeId === scope.id) {
                                initialValues.set(control, control.value)
                            }
                        }
                    }
                }
                const hasDraft = [...drafts.values()].some((draft): boolean => draft.has("New credentials.provider"))
                onCredentialPolicyWrite?.(policyUncertain || !activeWrite() ? false : hasDraft, false, policyUncertain)
            }
            finish(token)
            if (moveFocus && moved && refreshedMove && current(token, selectedScopeId)
                && (document.activeElement === document.body || document.activeElement === null)
                && !sections?.permissions.closest("[hidden]")) {
                const index = moveFocus.index + (moveFocus.direction === "up" ? -1 : 1)
                const buttons = Array.from((sections?.permissions ?? content).querySelectorAll<HTMLButtonElement>("button"))
                const candidates = buttons.filter((item): boolean => item.dataset.ruleIndex === String(index) && !item.disabled)
                const target = candidates.find((item): boolean => item.dataset.ruleDirection === moveFocus.direction) ?? candidates[0]
                target?.focus()
            }
            if (completed && activeWrite() && !pending && !blocked) {
                let next = queued.entries().next().value
                while (next !== undefined && !next[1].ready) {
                    unsavedScopes.add(next[1].scopeId)
                    queued.delete(next[0])
                    next = queued.entries().next().value
                }
                if (next !== undefined) {
                    queued.delete(next[0])
                    const item = next[1]
                    const refreshedScope = snapshot?.scopes.find((candidate): boolean => candidate.id === item.scopeId)
                    const currentRules = refreshedScope?.settings.externalDirectories?.raw
                    if (refreshedScope && canWriteQueued(refreshedScope) && (!item.rules || sameRules(item.rules, currentRules ?? []))) {
                        void write(refreshedScope, item.change, item.draftKeys, undefined, item.savedDrafts)
                    } else {
                        unsavedScopes.add(item.scopeId)
                        retainQueued()
                        setStatus("Settings changed; queued edits remain unsaved. Refresh and review before writing.")
                        blocked = true
                        render()
                    }
                }
            }
        }
    }

    function scalar<T extends string | number | boolean>(
        parent: HTMLElement, scope: ScopeView, title: string, view: ValueView<T> | undefined,
        control: HTMLElement, read: () => T | undefined, set: (value: T) => ScalarSettingChange,
        remove: ScalarSettingChange, allowed: boolean = true, onChange?: (value: T | undefined) => void,
    ): void {
        const row = element("div", undefined, "setting-row")
        const label = element("label", title)
        const controls = element("div", undefined, "setting-controls")
        const credential = title === "credentials.provider"
        const editable = canEdit(scope, credential) && allowed
        const draftKeys = [`New ${title}`]
        const save = (renderPending: boolean = false): void => {
            if (!canEdit(scope, credential) || !allowed) return
            if (title === "credentials.provider" && onCredentialPolicyWrite?.(true) === false) {
                if (control instanceof HTMLSelectElement) control.value = initialValues.get(control) ?? control.value
                return
            }
            const value = read()
            if (value === undefined) {
                captureDraft()
                const inputs = control instanceof HTMLInputElement || control instanceof HTMLSelectElement
                    ? [control] : Array.from(control.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select"))
                for (const input of inputs) {
                    if (input.dataset.draftKey !== undefined) settingDraft(drafts, scope.id).set(input.dataset.draftKey, input.value)
                }
                for (const item of queued.values()) {
                    if (item.scopeId === scope.id && item.draftKeys.some((key): boolean => draftKeys.includes(key))) item.ready = false
                }
                setStatus(`Enter a valid value for ${title}.`, true)
                unsavedScopes.add(scope.id)
                return
            }
            const wasPending = pending
            onChange?.(value)
            autosave(scope, set(value), draftKeys)
            if (wasPending && onChange && renderPending) {
                captureDraft()
                render()
            }
        }
        if (control instanceof HTMLInputElement || control instanceof HTMLSelectElement) {
            control.dataset.draftKey = draftKeys[0]
            if (credential) control.dataset.draftScopeId = scope.id
            control.disabled = !editable
            control.addEventListener("change", (): void => save(true))
            autosaveControls.push({ controls: [control], save })
            label.append(control)
            controls.append(label)
        } else {
            label.id = `setting-${title.replaceAll(".", "-")}`
            control.setAttribute("aria-labelledby", label.id)
            const inputs = Array.from(control.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select"))
            for (const input of inputs) {
                input.disabled = !editable
                input.addEventListener("change", (): void => save(true))
            }
            autosaveControls.push({ controls: inputs, save })
            controls.append(label, control)
        }
        const clear = button("×", (): void => {
            if (!allowed) return
            if (!credential && canStage(scope)) {
                stageIntent(scope, remove, view)
                return
            }
            if (!canWrite(scope, credential)) return
            onChange?.(undefined)
            void write(scope, remove, draftKeys)
        },
            (!canWrite(scope, credential) && (credential || !canStage(scope))) || !allowed
                || (view?.raw === undefined && view?.state !== "invalid"))
        clear.setAttribute("aria-label", `Clear ${title}`)
        clear.title = `Clear ${title}`
        const details = element("details", undefined, "setting-details")
        details.append(element("summary", `Details for ${title}`))
        if (credential) {
            const files = new Set([
                view?.sourceOrigin?.file,
                ...(view?.overriddenOrigins?.map((origin): string => origin.file) ?? []),
                view?.causeOrigin?.file,
            ].map(fullSourceFile).filter((file): file is string => file !== undefined))
            for (const file of files) details.append(element("p", `Source file: ${file}`, "metadata"))
        } else {
            valueDetails(details, view, selectedId !== APPLIED_SCOPE)
        }
        row.append(controls, clear, details)
        parent.append(row)
    }

    function textInput(value?: string): HTMLInputElement {
        const input = element("input")
        input.type = "text"
        input.value = value ?? ""
        return input
    }

    function showProviderDialog(mode: "create" | "delete", scope: ScopeView, trigger: HTMLButtonElement, name?: string): void {
        if ((!canWrite(scope) && !canStage(scope)) || (mode === "delete" && (!name || !(scope.rawProviders ?? []).includes(name)))) return
        const dialog = element("section", undefined, "notice stack")
        dialog.setAttribute("role", "alertdialog")
        dialog.setAttribute("aria-labelledby", "provider-dialog-title")
        dialog.setAttribute("aria-describedby", "provider-dialog-description")
        const title = element("h3", mode === "create" ? "Create provider mapping" : "Delete provider mapping")
        title.id = "provider-dialog-title"
        const description = element("p", mode === "create"
            ? `Create a named mapping in ${scope.source}.`
            : `Delete provider mapping "${name}" from ${scope.source}? This cannot be undone.`)
        description.id = "provider-dialog-description"
        const input = textInput()
        const error = element("p", "", "notice danger")
        error.setAttribute("role", "alert")
        const controls = Array.from(trigger.parentElement?.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button") ?? [])
        const disabled = controls.map((control): boolean => control.disabled)
        for (const control of controls) control.disabled = true
        const cancel = button("Cancel", (): void => {
            dialog.remove()
            controls.forEach((control, index): void => { control.disabled = disabled[index] })
            trigger.focus()
        })
        dialog.addEventListener("keydown", (event: KeyboardEvent): void => {
            if (event.key === "Escape") {
                event.preventDefault()
                cancel.click()
            }
        })
        const confirm = button(mode === "create" ? "Create mapping" : "Delete mapping", (): void => {
            if (!canWrite(scope) && !canStage(scope)) return
            const value = mode === "create" ? input.value : name ?? ""
            if (!isMappingName(value) || (mode === "create" && (scope.rawProviders ?? []).includes(value))
                || (mode === "delete" && !(scope.rawProviders ?? []).includes(value))) {
                error.textContent = "Enter a valid, unused provider mapping name."
                if (mode === "create") input.focus()
                return
            }
            if (canStage(scope)) {
                stageIntent(scope, { kind: "provider", op: mode, name: value }, {
                    rawProviders: scope.rawProviders, selectableProviders: scope.selectableProviders,
                    tierSelector: scope.settings.tierSelector, providerTiers: scope.settings.providerTiers,
                })
                dialog.remove()
                return
            }
            settingDraft(drafts, scope.id).delete("New autocode.tier provider")
            dialog.remove()
            void write(scope, { kind: "provider", op: mode, name: value })
        })
        dialog.append(title, description)
        if (mode === "create") dialog.append(labeled("Provider mapping name", input, null))
        dialog.append(error, confirm, cancel)
        trigger.parentElement?.append(dialog)
        if (mode === "create") input.focus()
        else cancel.focus()
    }

    function renderScalars(parent: HTMLElement, models: HTMLElement, credentials: HTMLElement, scope: ScopeView): void {
        const settings = scope.settings
        const shown = <T extends string | number | boolean>(view?: ValueView<T>): T | undefined =>
            selectedId === APPLIED_SCOPE ? view?.effective : view?.raw
        const placeholder = <T extends string | number | boolean>(view?: ValueView<T>): string | undefined => {
            if (selectedId === APPLIED_SCOPE || view?.raw !== undefined || view?.state === "invalid"
                || view?.state === "unavailable" || view?.effectiveAvailable === false) return undefined
            if (view?.state === "inherited") return view.effective === undefined ? undefined : `Inherited: ${String(view.effective)}`
            if (view?.state === "unattributed" && view.effective !== undefined && view.effective !== view.defaultValue) {
                return `Effective: ${String(view.effective)}`
            }
            return view?.defaultValue === undefined ? undefined : `Default: ${String(view.defaultValue)}`
        }
        const providers = (scope.selectableProviders ?? []).filter(isMappingName)
        const selector = selectOptions(providers, shown(settings.tierSelector))
        selector.options[0].disabled = true
        const selectorRow = element("div", undefined, "setting-row provider-selector-row")
        selector.disabled = !canWrite(scope) && !canStage(scope)
        selectorRow.append(labeled("autocode.tier provider", selector, "New autocode.tier provider"))
        selector.addEventListener("change", (): void => {
            if ((!canWrite(scope) && !canStage(scope)) || !providers.includes(selector.value)) return
            settingDraft(drafts, scope.id).set("New autocode.tier provider", selector.value)
            if (canStage(scope)) {
                stageIntent(scope, { kind: "scalar", key: "tierSelector", op: "set", value: selector.value }, {
                    tierSelector: settings.tierSelector, selectableProviders: scope.selectableProviders,
                })
                return
            }
            void write(scope, { kind: "scalar", key: "tierSelector", op: "set", value: selector.value }, ["New autocode.tier provider"])
        })
        const create = button("New", (): void => showProviderDialog("create", scope, create), !canWrite(scope) && !canStage(scope))
        create.setAttribute("aria-label", "New")
        const addIcon = element("span", " +")
        addIcon.setAttribute("aria-hidden", "true")
        create.append(addIcon)
        const selectedProvider = settings.tierSelector?.raw
        const remove = button("Delete", (): void => showProviderDialog("delete", scope, remove, selectedProvider),
            (!canWrite(scope) && !canStage(scope)) || !selectedProvider || !(scope.rawProviders ?? []).includes(selectedProvider))
        remove.setAttribute("aria-label", "Delete")
        remove.title = "Delete selected provider mapping"
        const deleteIcon = element("span", " 🗑")
        deleteIcon.setAttribute("aria-hidden", "true")
        remove.append(deleteIcon)
        selectorRow.append(create, remove)
        const selectorDetails = element("details", undefined, "setting-details")
        selectorDetails.append(element("summary", "Details for autocode.tier provider"))
        valueDetails(selectorDetails, settings.tierSelector, selectedId !== APPLIED_SCOPE)
        selectorRow.append(selectorDetails)
        models.append(selectorRow)

        const sandbox = element("fieldset", undefined, "settings-group")
        sandbox.append(element("legend", "autocode.sandbox"))
        parent.append(sandbox)
        const sync = selectOptions(SYNC_METHODS, shown(settings.syncMethod), placeholder(settings.syncMethod))
        scalar(sandbox, scope, "autocode.sandbox.sync_method", settings.syncMethod, sync,
            () => SYNC_METHODS.find((value): boolean => value === sync.value),
            (value): ScalarSettingChange => ({ kind: "scalar", key: "syncMethod", op: "set", value }),
            { kind: "scalar", key: "syncMethod", op: "remove" })

        const distro = element("fieldset", undefined, "settings-group")
        distro.append(element("legend", "autocode.sandbox.distro"))
        parent.append(distro)
        const cache = textInput(shown(settings.distroCachePath))
        const cacheHint = settings.distroCachePath?.conditionalCachePathDefault
        cache.placeholder = placeholder(settings.distroCachePath) ?? (selectedId !== APPLIED_SCOPE
            && settings.distroCachePath?.raw === undefined && settings.distroCachePath?.state !== "invalid"
            && settings.distroCachePath?.state !== "inherited" && settings.distroCachePath?.state !== "unavailable"
            && settings.distroCachePath?.effectiveAvailable !== false && cacheHint !== undefined ? `Default: ${cacheHint}` : "")
        scalar(distro, scope, "autocode.sandbox.distro.cache_path", settings.distroCachePath, cache, (): string => cache.value,
            (value): ScalarSettingChange => ({ kind: "scalar", key: "distroCachePath", op: "set", value }),
            { kind: "scalar", key: "distroCachePath", op: "remove" })

        const expireValue = shown(settings.distroExpire)
        const expire = textInput(expireValue === undefined ? undefined : String(expireValue))
        const expiryDefault = settings.distroExpire?.conditionalExpiryDefault
        const expiryHint = expiryDefault === undefined ? "" : `Default: ${expiryDefault.copy} ms with copy; ${
            expiryDefault.otherwise === null ? "no expiry" : `${expiryDefault.otherwise} ms`} otherwise`
        expire.placeholder = placeholder(settings.distroExpire) ?? (selectedId !== APPLIED_SCOPE
            && settings.distroExpire?.raw === undefined && settings.distroExpire?.state !== "invalid"
            && settings.distroExpire?.state !== "inherited" && settings.distroExpire?.state !== "unavailable"
            && settings.distroExpire?.effectiveAvailable !== false ? expiryHint : "")
        scalar(distro, scope, "autocode.sandbox.distro.expire", settings.distroExpire, expire,
            (): string | number => {
                const value = Number(expire.value)
                return typeof settings.distroExpire?.raw === "number" && expire.value.trim() !== "" && Number.isFinite(value)
                    ? value : expire.value
            },
            (value): ScalarSettingChange => ({ kind: "scalar", key: "distroExpire", op: "set", value }),
            { kind: "scalar", key: "distroExpire", op: "remove" })
        const memory = textInput(shown(settings.memoryDirectory))
        memory.placeholder = placeholder(settings.memoryDirectory) ?? ""
        scalar(parent, scope, "autocode.memory.directory", settings.memoryDirectory, memory,
            (): string | undefined => memory.value.trim() ? memory.value : undefined,
            (value): ScalarSettingChange => ({ kind: "scalar", key: "memoryDirectory", op: "set", value }),
            { kind: "scalar", key: "memoryDirectory", op: "remove" })

        const policyOptions = PROVIDER_POLICIES.filter((value): boolean => value !== "auto"
            && (value === "text" || supportedProviders.includes(value)))
        const globals = snapshot?.scopes.filter((item): boolean => roles(item).includes("global")) ?? []
        const policyScope = globals.length === 1 ? globals[0] : undefined
        const policyView = policyScope?.settings.credentialsProvider ?? settings.credentialsProvider
        const policy = selectOptions(policyOptions, policyView?.raw ?? policyView?.effective, placeholder(policyView))
        const warning = element("p", "Plaintext policy may store credentials unencrypted on disk.", "notice")
        updateCredentialPolicyWarning = (): void => { warning.hidden = policy.value !== "text" }
        policy.addEventListener("input", updateCredentialPolicyWarning)
        policy.addEventListener("change", updateCredentialPolicyWarning)
        updateCredentialPolicyWarning()
        credentials.append(warning)
        scalar(credentials, policyScope ?? scope, "credentials.provider", policyView, policy,
            () => policyOptions.find((value): boolean => value === policy.value),
            (value): ScalarSettingChange => ({ kind: "scalar", key: "credentialsProvider", op: "set", value }),
            { kind: "scalar", key: "credentialsProvider", op: "remove" },
            policyScope !== undefined)
        if (profileActionsRoot) credentials.append(profileActionsRoot)
    }

    function renderTierMap(parent: HTMLElement, scope: ScopeView, views: TierViews | undefined, map: TierMap): void {
        const title = "Tiers"
        const draftTitle = map.kind === "direct" ? "Direct tiers" : `Named mapping ${map.provider} tiers`
        const section = element("section", undefined, "stack")
        section.append(element("h4", title))
        const variants = element("datalist")
        do {
            variants.id = `autochamber-tier-variants-${++tierVariantListSequence}`
        } while (document.getElementById(variants.id))
        for (const value of TIER_VARIANTS) {
            const option = element("option")
            option.value = value
            variants.append(option)
        }
        section.append(variants)
        const body = element("tbody")
        const wrapper = element("div", undefined, "tier-table-scroll")
        wrapper.setAttribute("role", "region")
        wrapper.setAttribute("aria-label", `${title} table`)
        wrapper.tabIndex = 0
        const table = element("table", undefined, "tier-table")
        table.setAttribute("aria-label", title)
        const head = element("thead")
        const headings = element("tr")
        for (const name of ["Tier", "Model", "Variant"]) {
            const heading = element("th", name)
            heading.setAttribute("scope", "col")
            headings.append(heading)
        }
        head.append(headings)
        table.append(head, body)
        wrapper.append(table)
        section.append(wrapper)
        for (const tier of MODEL_TIERS) {
            const group = element("tr")
            const heading = element("th", tier)
            heading.setAttribute("scope", "row")
            group.append(heading)
            for (const field of ["model", "variant"] as const) {
                const view = views?.[tier]?.[field]
                const row = element("div", undefined, "setting-row")
                const details = element("details", undefined, "setting-details")
                const summary = element("summary", `Details for ${title} ${tier} ${field}`)
                const draftKey = `New ${draftTitle} ${tier} ${field}`
                const input = textInput(selectedId === APPLIED_SCOPE ? view?.effective
                    : settingDraft(drafts, scope.id).get(draftKey) ?? view?.raw)
                input.disabled = !canEdit(scope) || writingProviderTransition
                input.setAttribute("aria-label", `${title} ${tier} ${field}`)
                if (field === "variant") input.setAttribute("list", variants.id)
                const updateSource = (): void => {
                    const applied = selectedId === APPLIED_SCOPE
                    const present = applied ? view?.effective !== undefined : view?.raw !== undefined && input.value === view.raw
                    const available = view?.state !== "invalid" && view?.state !== "unavailable" && view?.state !== "unattributed"
                        && view?.effectiveAvailable !== false
                    const file = present && available ? fullSourceFile(applied ? view?.sourceOrigin?.file : scope.source) : undefined
                    details.replaceChildren(summary, ...(file === undefined ? [] : [element("p", file)]))
                }
                updateSource()
                input.addEventListener("input", updateSource)
                input.addEventListener("change", updateSource)
                const label = labeled("", input, draftKey)
                label.className = "tier-input"
                row.append(label)
                const change = (op: "set" | "remove"): void => {
                    const base: { kind: "tier"; map: TierMap; tier: ModelTier; field: TierField } = { kind: "tier", map, tier, field }
                    const change = op === "set" ? { ...base, op, value: input.value } as const : { ...base, op } as const
                    if (op === "set") autosave(scope, change, [draftKey])
                    else if (canStage(scope)) stageIntent(scope, change, view)
                    else void write(scope, change, [draftKey])
                }
                input.addEventListener("blur", (): void => {
                    if (initialValues.get(input) !== input.value) {
                        captureDraft()
                        initialValues.set(input, input.value)
                        change("set")
                    }
                })
                autosaveControls.push({ controls: [input], save: (): void => change("set") })
                const clear = button("×", (): void => change("remove"), (!canWrite(scope) && !canStage(scope)) || view?.raw === undefined)
                clear.setAttribute("aria-label", `Clear ${title} ${tier} ${field}`)
                clear.title = `Clear ${title} ${tier} ${field}`
                row.append(clear)
                row.append(details)
                const cell = element("td")
                cell.append(row)
                group.append(cell)
            }
            body.append(group)
        }
        parent.append(section)
    }

    function renderTiers(parent: HTMLElement, scope: ScopeView): void {
        const section = element("section", undefined, "stack")
        section.append(element("h3", "Model tiers"))
        const mappings = scope.settings.providerTiers ?? []
        const selector = selectedId === APPLIED_SCOPE ? scope.settings.tierSelector?.effective : scope.settings.tierSelector?.raw
        const providerName = selectedId === APPLIED_SCOPE ? selector : settingDraft(drafts, scope.id).get("New autocode.tier provider") ?? selector
        const provider = mappings.find((entry): boolean => entry.provider === providerName)
        const map: TierMap = selectedId !== APPLIED_SCOPE && providerName
            ? { kind: "provider", provider: providerName } : { kind: "direct" }
        renderTierMap(section, scope, map.kind === "provider" ? provider?.tiers : scope.settings.directTiers, map)
        section.append(element("p", "context model and variant fall back independently to operator when unset", "notice"))
        parent.append(section)
    }

    function browseDirectory(item: HTMLElement, scope: ScopeView, resource: HTMLInputElement, update: () => void, trigger: HTMLButtonElement): void {
        if (!transport?.browseDirectories || !canBrowse(scope)) return
        trigger.disabled = true
        const browser = element("section", undefined, "directory-browser stack")
        browser.setAttribute("role", "region")
        browser.setAttribute("aria-label", "Browse host directories")
        const path = textInput()
        const message = element("p", "Loading directories.", "status")
        message.setAttribute("role", "status")
        const entries = element("div", undefined, "stack")
        let listing: DirectoryListing | undefined
        let sequence = 0
        let closed = false
        const token = generation
        const active = (): boolean => current(token, scope.id) && canBrowse(scope)
            && draftRoots.some((root): boolean => root.contains(item))
        const cancel = (): void => {
            closed = true
            sequence++
            browser.remove()
            trigger.disabled = !active()
            if (!trigger.disabled) trigger.focus()
        }
        const select = button("Select directory", (): void => {
            if (!listing || !active()) return
            const separator = listing.platform === "windows" ? "\\" : "/"
            resource.value = listing.path.replace(listing.platform === "windows" ? /[\\/]+$/ : /\/+$/, "") + separator + "**"
            cancel()
            update()
        }, true)
        const up = button("Parent directory", (): void => { if (listing) void loadDirectory(listing.parent) }, true)
        async function loadDirectory(directory?: string): Promise<void> {
            if (closed || !active()) return
            const request = ++sequence
            listing = undefined
            select.disabled = true
            up.disabled = true
            entries.replaceChildren()
            message.textContent = "Loading directories."
            message.className = "status"
            let result: UiResult<DirectoryListing>
            try { result = await transport!.browseDirectories!(directory) }
            catch { result = { ok: false, issue: { code: "unavailable" } } }
            if (closed || request !== sequence || !active()) return
            if (!result.ok) {
                message.textContent = `Cannot browse directories: ${issueText(result.issue)}`
                message.className = result.issue.code === "invalid" ? "status danger" : "status"
                return
            }
            listing = result.value
            path.value = listing.path
            message.textContent = "Select a directory on the service host."
            select.disabled = false
            up.disabled = listing.parent === listing.path
            const separator = listing.platform === "windows" ? "\\" : "/"
            for (const name of listing.directories) {
                const child = listing.path.replace(listing.platform === "windows" ? /[\\/]+$/ : /\/+$/, "") + separator + name
                entries.append(button(name, (): void => { void loadDirectory(child) }))
            }
        }
        browser.append(element("p", "Browse directories on the service host, not this browser's device."),
            labeled("Host directory path", path, null),
            button("Open path", (): void => { void loadDirectory(path.value) }), up, message, entries, select, button("Cancel", cancel))
        item.append(browser)
        path.focus()
        void loadDirectory()
    }

    function renderDirectories(parent: HTMLElement, scope: ScopeView): void {
        const section = element("section", undefined, "stack")
        const view = scope.settings.externalDirectories
        const raw = view?.raw ?? []
        section.append(element("h3", "External directories"))
        if (sections) section.append(permissionStatus)
        section.append(element("p", "Last matching rule takes precedence; unmatched requests ask. Effective order and provenance are supplied by the backend.", "notice"))
        if (view?.state !== "local" || view.source !== undefined) {
            section.append(element("p", `State: ${view?.state ?? "unset"}; Source: ${view?.source ?? "not supplied"}`, "metadata"))
        }
        if (view?.overridden?.length) section.append(element("p", `Overridden sources: ${view.overridden.map(permissionSource).join(", ")}`, "metadata"))
        if (view?.cause !== undefined) section.append(element("p", `Cause: ${view.cause}`, "metadata"))
        if (selectedId !== APPLIED_SCOPE) {
        const details = element("details", undefined, "permission-rules")
        details.open = rawRuleDetails?.open ?? true
        rawRuleDetails = details
        const rawContent = element("div", undefined, "stack")
        details.append(element("summary", "Raw ordered rules in selected scope"), rawContent)
        section.append(details)
        if (raw.length === 0) rawContent.append(element("p", view?.raw === undefined ? "Raw: unset" : "Raw: empty"))
        const list = element("ol", undefined, "rule-list")
        raw.forEach((entry: DirectoryEntry, index: number): void => {
            const item = element("li", undefined, "stack")
            const number = index + 1
            const resource = textInput(entry.resource)
            const effect = selectOptions(DIRECTORY_EFFECTS, entry.effect)
            resource.disabled = !canEdit(scope)
            effect.disabled = !canEdit(scope)
            const duplicate = raw.filter((rule): boolean => rule.resource === entry.resource && rule.effect === entry.effect).length > 1
            const key = JSON.stringify(["rule", entry.resource, entry.effect, ...(duplicate ? [entry.id] : [])])
            const draftKeys = [`${key}:resource`, `${key}:effect`]
            const row = element("div", undefined, "permission-row")
            const resourceField = element("div", undefined, "permission-resource")
            resourceField.append(labeled(`Resource for rule ${number}`, resource, draftKeys[0]))
            const browse = button("...", (): void => browseDirectory(item, scope, resource, update, browse), !canBrowse(scope) || !transport?.browseDirectories)
            browse.setAttribute("aria-label", `Browse directory for rule ${number}`)
            browse.title = `Browse directory for rule ${number}`
            resourceField.append(browse)
            row.append(resourceField, labeled(`Effect for rule ${number}`, effect, draftKeys[1]))
            const update = (): void => {
                if (!canEdit(scope)) return
                const chosen = DIRECTORY_EFFECTS.find((value): boolean => value === effect.value)
                if (!resource.value.trim() || chosen === undefined) {
                    settingDraft(drafts, scope.id).set(draftKeys[0], resource.value)
                    settingDraft(drafts, scope.id).set(draftKeys[1], effect.value)
                    for (const item of queued.values()) {
                        if (item.scopeId === scope.id && item.draftKeys.some((key): boolean => draftKeys.includes(key))) item.ready = false
                    }
                    unsavedScopes.add(scope.id)
                    setStatus("Enter a nonblank resource and valid effect.", true)
                    return
                }
                autosave(scope, { kind: "externalDirectory", op: "update", id: entry.id, resource: resource.value, effect: chosen }, draftKeys, raw)
            }
            resource.addEventListener("change", update)
            effect.addEventListener("change", update)
            autosaveControls.push({ controls: [resource, effect], save: update })
            const clear = button("×", (): void => {
                const change = { kind: "externalDirectory", op: "remove", id: entry.id } as const
                if (canStage(scope)) stageIntent(scope, change, raw)
                else void write(scope, change, draftKeys)
            }, !canWrite(scope) && !canStage(scope))
            clear.setAttribute("aria-label", `Clear rule ${number}`)
            clear.title = `Clear rule ${number}`
            row.append(clear)
            const controls = element("div", undefined, "rule-order")
            for (const direction of ["up", "down"] as const) {
                const control = button(direction === "up" ? "↑" : "↓", (): void => {
                    const change = { kind: "externalDirectory", op: "move", id: entry.id, direction } as const
                    if (canStage(scope)) {
                        stageIntent(scope, change, raw)
                        return
                    }
                    void write(scope, change, [],
                        document.activeElement === control ? { index, direction } : undefined)
                }, (!canWrite(scope) && !canStage(scope)) || (direction === "up" ? index === 0 : index === raw.length - 1))
                control.setAttribute("aria-label", `Move rule ${number} ${direction}`)
                control.dataset.ruleIndex = String(index)
                control.dataset.ruleDirection = direction
                controls.append(control)
            }
            row.append(controls)
            item.append(row)
            list.append(item)
        })
        rawContent.append(list)
        const resource = textInput()
        const effect = selectOptions(DIRECTORY_EFFECTS)
        const resourceField = element("div", undefined, "rule-resource-help")
        const resourceHelp = element("span", "Path or pattern matched against external paths. Examples: /tmp/safe/specific, /tmp/safe/*, or *.")
        resourceHelp.id = `autochamber-rule-resource-help-${++ruleResourceHelpSequence}`
        resourceHelp.setAttribute("role", "tooltip")
        resource.setAttribute("aria-describedby", resourceHelp.id)
        resource.addEventListener("keydown", (event): void => {
            if (event.key === "Escape") resourceHelp.hidden = true
        })
        resource.addEventListener("focus", (): void => { resourceHelp.hidden = false })
        resourceField.addEventListener("mouseenter", (): void => { resourceHelp.hidden = false })
        resourceField.append(labeled("New rule resource", resource), resourceHelp)
        rawContent.append(resourceField, labeled("New rule effect", effect))
        rawContent.append(button("Add rule", (): void => {
            const chosen: DirectoryEffect | undefined = DIRECTORY_EFFECTS.find((value): boolean => value === effect.value)
            if (!resource.value.trim() || chosen === undefined) {
                setStatus("Enter a nonblank resource and valid effect.", true)
                return
            }
            autosave(scope, { kind: "externalDirectory", op: "append", resource: resource.value, effect: chosen },
                ["New rule resource", "New rule effect"], raw)
        }, !canWrite(scope) && !(writingCredentialPolicy && canEdit(scope))))
        }
        const details = element("details", undefined, "permission-rules")
        details.open = effectiveRuleDetails?.open ?? true
        effectiveRuleDetails = details
        const effectiveContent = element("div", undefined, "stack")
        details.append(element("summary", "Effective ordered rules"), effectiveContent)
        section.append(details)
        if (view?.effective === undefined) effectiveContent.append(element("p", "Effective: unset"))
        else if (view.effective.length === 0) effectiveContent.append(element("p", "Effective: empty"))
        const scroll = element("div", undefined, "permission-table-scroll")
        scroll.setAttribute("role", "region")
        scroll.setAttribute("aria-label", "Effective rules table")
        scroll.setAttribute("tabindex", "0")
        const effective = element("table", undefined, "permission-table")
        effective.setAttribute("aria-label", "Effective ordered rules")
        const head = element("thead")
        const headings = element("tr")
        for (const label of ["Path", "Permission", "Source"]) {
            const heading = element("th", label)
            heading.setAttribute("scope", "col")
            headings.append(heading)
        }
        head.append(headings)
        const body = element("tbody")
        for (const [index, entry] of (view?.effective ?? []).entries()) {
            const row = element("tr")
            const source = element("td")
            source.append(element("span", entry.source === undefined ? "not supplied" : permissionSource(entry.source)))
            if (selectedId === APPLIED_SCOPE) {
                const clear = button("×", (): void => {}, true)
                clear.setAttribute("aria-label", `Clear effective rule ${index + 1}`)
                clear.title = `Clear effective rule ${index + 1}`
                source.append(clear)
            }
            row.append(element("td", entry.resource), element("td", entry.effect), source)
            body.append(row)
        }
        effective.append(head, body)
        scroll.append(effective)
        effectiveContent.append(scroll)
        parent.append(section)
    }

    function permissionSource(source: string): string {
        return source.replace(/ \[permissions\.\d+\](?: \([^)]*\))?$/, "")
    }

    function intentDescription(raw: string): string {
        let parsed: unknown
        try { parsed = JSON.parse(raw) } catch { return "Action details unavailable; review the original scope." }
        if (typeof parsed !== "object" || parsed === null || !("change" in parsed)
            || typeof parsed.change !== "object" || parsed.change === null) return "Action details unavailable; review the original scope."
        const change = parsed.change as Record<string, unknown>
        const text = (value: unknown): string => typeof value === "string" ? value : "unknown"
        if (change.kind === "provider") return `${change.op === "delete" ? "Delete" : "Create"} provider mapping ${text(change.name)}.`
        if (change.kind === "scalar") {
            const names: Record<string, string> = {
                tierSelector: "autocode.tier provider", syncMethod: "autocode.sandbox.sync_method",
                distroCachePath: "autocode.sandbox.distro.cache_path", distroExpire: "autocode.sandbox.distro.expire",
                memoryDirectory: "autocode.memory.directory",
            }
            const name = names[text(change.key)] ?? text(change.key)
            return change.op === "remove" ? `Clear ${name}.` : `Set ${name} to ${JSON.stringify(change.value)}.`
        }
        if (change.kind === "tier") {
            const map = typeof change.map === "object" && change.map !== null ? change.map as Record<string, unknown> : {}
            const target = map.kind === "provider" ? `mapping ${text(map.provider)}` : "direct tiers"
            return change.op === "remove" ? `Clear ${target} ${text(change.tier)} ${text(change.field)}.`
                : `Set ${target} ${text(change.tier)} ${text(change.field)} to ${JSON.stringify(change.value)}.`
        }
        if (change.kind === "externalDirectory") {
            if (change.op === "append") return `Add rule ${text(change.resource)} — ${text(change.effect)}.`
            const preimage = "preimage" in parsed && Array.isArray(parsed.preimage) ? parsed.preimage : []
            const original = preimage.find((item: unknown): boolean => typeof item === "object" && item !== null
                && "id" in item && item.id === change.id) as { resource?: unknown; effect?: unknown } | undefined
            const rule = original ? `${text(original.resource)} — ${text(original.effect)}` : "original rule"
            if (change.op === "move") return `Move ${rule} ${text(change.direction)}; verify current rule order.`
            if (change.op === "remove") return `Remove ${rule}; verify the current rule.`
            return `Change ${rule} to ${text(change.resource)} — ${text(change.effect)}; verify the current rule.`
        }
        return "Action details unavailable; review the original scope."
    }

    function renderIntentReview(scopeId?: string): void {
        const intents = [...drafts].flatMap(([id, draft]): [string, string, string][] =>
            id === scopeId || !snapshot?.scopes.some((candidate): boolean => candidate.id === id)
                ? [...draft].filter(([key]): boolean => key.startsWith("$intent:")).map(([key, value]): [string, string, string] => [id, key, value])
                : []).sort((left, right): number => Number(left[1].slice(8)) - Number(right[1].slice(8)))
        if (intents.length === 0) return
        const review = element("section", undefined, "notice")
        review.setAttribute("aria-label", "Staged actions for review")
        review.append(element("p", "Staged actions are not applied automatically. Record them before reloading AutoChamber, then review and repeat each action; mapping deletion requires confirmation again."))
        const list = element("ol")
        for (const [id, key, intent] of intents) {
            const row = element("li")
            row.append(element("span", intentDescription(intent)), button("Review and reapply", (): void => {
                if (pending || disposed || suspended || !snapshot?.scopes.some((candidate): boolean => candidate.id === id)) return
                captureDraft()
                selectScope(id)
                setStatus("Review current values and repeat the action using the matching control; then discard the staged action.")
                render()
            }, pending || disposed || suspended || !snapshot?.scopes.some((candidate): boolean => candidate.id === id)),
            button("Discard staged action", (): void => {
                captureDraft()
                settingDraft(drafts, id).delete(key)
                render()
            }))
            list.append(row)
        }
        review.append(list)
        content.append(review)
    }

    function renderCredentialsPreamble(): void {
        const credentialContent = sections?.credentials ?? content
        credentialContent.append(credentialStatus)
        if (transport === undefined || snapshot === undefined) return
        const globalScopes = snapshot.scopes.filter((scope): boolean => roles(scope).includes("global"))
        const globalScope = globalScopes.length === 1 ? globalScopes[0] : undefined
        if (!globalScope || !globalScope.writable || !globalScope.revision
            || globalScope.scopeState === "invalid" || globalScope.scopeState === "unreadable") {
            credentialContent.append(element("p", "Global credential policy scope is unavailable or read-only. Refresh settings and check global scope access and revision.", "notice"))
        }
    }

    function render(): void {
        if (disposed) return
        refreshAction.update({ disabled: pending || manualPending || transport === undefined })
        sourceList.replaceChildren()
        for (const candidate of snapshot?.scopes ?? []) {
            const state = candidate.scopeState ?? "unknown"
            const description = state === "valid" ? (snapshot?.scopes.some((item): boolean => item.issue !== undefined)
                ? "detected; resolution may be incomplete" : "applied")
                : state === "missing" ? "missing; not applied" : `${state}; not applied`
            sourceList.append(element("li", `${candidate.source} — ${description}`))
        }
        const focus = document.activeElement
        const scopeRoots = [...new Set([sections?.settings ?? content, sections?.models, sections?.credentials, sections?.permissions]
            .filter((target): target is HTMLElement => target !== undefined))]
        if ((focus instanceof HTMLInputElement || focus instanceof HTMLSelectElement)
            && [panel, ...sectionRoots].some((target): boolean => target.contains(focus))) {
            focusDraftKey = focus.dataset.draftKey
            focusScope = focus.dataset.scopePicker === "true"
            focusScopeRoot = focusScope ? scopeRoots.find((target): boolean => target.contains(focus)) : undefined
            focusButtonLabel = undefined
        }
        if (focus instanceof HTMLButtonElement
            && [panel, ...sectionRoots].some((target): boolean => target.contains(focus))) {
            focusDraftKey = undefined
            focusScope = false
            focusButtonLabel = focus.dataset.ruleDirection === undefined ? focus.getAttribute("aria-label") ?? undefined : undefined
        }
        const focusText = focus instanceof HTMLButtonElement
            && [panel, ...sectionRoots].some((target): boolean => target.contains(focus))
            ? focus.textContent : undefined
        const focusLabel = focus instanceof HTMLButtonElement ? focus.getAttribute("aria-label") : null
        autosaveControls.length = 0
        content.replaceChildren()
        for (const target of sectionRoots) target.replaceChildren()
        renderCredentialsPreamble()
        renderedScopeId = undefined
        if (transport === undefined) {
            setStatus("Settings are disconnected.")
            content.append(element("p", "Settings are disconnected.", "notice"))
            return
        }
        if (snapshot === undefined) return
        if (snapshot.scopes.length === 0) {
            content.append(element("p", "No settings scopes available.", "notice"))
            renderIntentReview()
            return
        }
        const scopes = snapshot.scopes
        const profile = selectedProfileScope(snapshot, selectedId)
        function createScopeControl(credentials: boolean): HTMLLabelElement {
            const scopeSelect = element("select")
            scopeSelect.dataset.scopePicker = "true"
            const forcedGlobal = credentials && profile.native && selectedId !== APPLIED_SCOPE
                && snapshot?.scopes.some((scope): boolean => scope.id === profile.scopeId && roles(scope).includes("global")) === true
            const placeholder = element("option", "Choose a scope")
            placeholder.value = ""
            scopeSelect.append(placeholder)
            for (const scope of scopes) {
                const option = element("option", `${roles(scope).join(" + ")} — ${scope.source} (${scope.scopeState ?? "state unknown"})`)
                option.value = scope.id
                scopeSelect.append(option)
            }
            const applied = element("option", "Applied Settings")
            applied.value = APPLIED_SCOPE
            scopeSelect.append(applied)
            scopeSelect.value = forcedGlobal ? profile.scopeId ?? "" : selectedId ?? ""
            const standaloneSettled = manualPending && !pending && onManualRefresh === undefined
            scopeSelect.disabled = forcedGlobal || (manualPending && !standaloneSettled) || (pending && !writingCredentialPolicy)
            scopeSelect.addEventListener("change", (): void => {
                const attached = scopeRoots.some((target): boolean => target.contains(scopeSelect))
                const valid = scopeSelect.value === APPLIED_SCOPE || snapshot?.scopes.filter((item): boolean => item.id === scopeSelect.value).length === 1
                if (forcedGlobal) {
                    scopeSelect.value = profile.scopeId ?? ""
                    return
                }
                if (attached && !disposed && !suspended && manualPending && !pending && onManualRefresh !== undefined
                    && generation !== manualStartGeneration && scopeSelect.value !== "") {
                    captureDraft()
                    deferredScope = { id: scopeSelect.value, from: selectedId, generation }
                }
                if (!attached || disposed || suspended || (manualPending && !standaloneSettled) || (pending && !writingCredentialPolicy) || !valid) {
                    scopeSelect.value = selectedId ?? ""
                    return
                }
                toast.clear()
                captureDraft()
                if (writingCredentialPolicy && renderedScopeId !== undefined
                    && [...settingDraft(drafts, renderedScopeId).keys()].some((key): boolean => key !== "New credentials.provider")) {
                    unsavedScopes.add(renderedScopeId)
                }
                permissionStatus.textContent = ""
                permissionStatus.className = "status"
                selectScope(scopeSelect.value)
                render()
            })
            return labeled("Settings scope", scopeSelect, null)
        }
        for (const target of scopeRoots) target.append(createScopeControl(target === sections?.credentials))
        const scope = currentScope()
        if (scope === undefined) {
            content.append(element("p", "Choose a settings scope."))
            renderIntentReview()
            return
        }
        renderedScopeId = selectedId === APPLIED_SCOPE ? undefined : scope.id
        if (snapshot.notice !== undefined) content.append(element("p", snapshot.notice, "notice"))
        if (scope.issue !== undefined) content.append(element("p", issueText(scope.issue), "notice"))
        if (unsavedScopes.has(scope.id) && selectedId !== APPLIED_SCOPE) {
            content.append(element("p", "Some edits remain unsaved drafts. Review and change them to apply.", "notice"))
        }
        renderIntentReview(selectedId === APPLIED_SCOPE ? undefined : scope.id)
        if (!canWrite(scope) && (selectedId !== APPLIED_SCOPE || pending || blocked)) content.append(element("p",
            pending ? "Settings operation pending." : blocked ? "Settings may be stale; refresh before writing."
                : "Scope is read-only, invalid, unreadable, or missing a revision.", "notice"))
        if (writingCredentialPolicy) {
            content.append(element("p", "Queued edits remain bound to their original settings scope during a credential policy operation.", "notice"))
            ;(sections?.settings ?? content).append(element("p", "Clear actions are staged for review during a credential policy operation.", "notice"))
            ;(sections?.models ?? content).append(element("p", "Provider mapping actions and tier clears are staged for review during a credential policy operation.", "notice"))
            ;(sections?.permissions ?? content).append(element("p", "Rule clears and moves are staged for review during a credential policy operation.", "notice"))
        }
        renderScalars(sections?.settings ?? content, sections?.models ?? content, sections?.credentials ?? content, scope)
        renderTiers(sections?.models ?? content, scope)
        renderDirectories(sections?.permissions ?? content, scope)
        if (selectedId === APPLIED_SCOPE) {
            for (const target of sections ? sectionRoots : [content]) {
                for (const control of Array.from(target.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button"))) {
                    if (control.dataset.scopePicker !== "true"
                        && !(profileScope(snapshot).native && (control.dataset.draftKey === "New credentials.provider"
                            || control.getAttribute("aria-label") === "Clear credentials.provider"
                            || profileActionsRoot?.contains(control)))) control.disabled = true
                }
            }
        }
        restoreDraft(scope)
        updateCredentialPolicyWarning?.()
        if (!pending && focusScope && (document.activeElement === document.body || document.activeElement === null)) {
            Array.from(focusScopeRoot?.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select") ?? [])
                .find((control): boolean => control.dataset.scopePicker === "true")?.focus()
            focusScope = false
        } else if (focusDraftKey && (document.activeElement === document.body || document.activeElement === null)) {
            const replacement = draftRoots.flatMap((target): (HTMLInputElement | HTMLSelectElement)[] =>
                Array.from(target.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-draft-key]")))
                .find((item): boolean => item.dataset.draftKey === focusDraftKey && !item.disabled)
            replacement?.focus()
            focusDraftKey = undefined
        } else if (!pending && focusButtonLabel && (document.activeElement === document.body || document.activeElement === null)) {
            const replacement = [panel, ...sectionRoots].flatMap((target): HTMLButtonElement[] =>
                Array.from(target.querySelectorAll<HTMLButtonElement>("button")))
                .find((item): boolean => item.getAttribute("aria-label") === focusButtonLabel && !item.disabled)
            replacement?.focus()
            focusButtonLabel = undefined
        }
        if (focusText) {
            const replacement = [panel, ...sectionRoots].flatMap((target): HTMLButtonElement[] => Array.from(target.querySelectorAll("button")))
                .find((item): boolean => (focusLabel ? item.getAttribute("aria-label") === focusLabel : item.textContent === focusText) && !item.disabled)
            replacement?.focus()
        }
    }

    function dispose(): void {
        if (disposed) return
        toast.clear()
        captureDraft()
        retainQueued()
        disposed = true
        generation++
        window.removeEventListener("pagehide", dispose)
        for (const target of [panel, ...sectionRoots]) {
            target.removeEventListener("input", recordDraft, true)
            target.removeEventListener("change", recordDraft, true)
        }
        for (const target of sectionRoots) target.replaceChildren()
        refreshAction.dispose()
        root.replaceChildren()
    }

    function suspend(): void {
        if (disposed || suspended) return
        toast.clear()
        captureDraft()
        retainQueued()
        suspended = true
        blocked = true
        reloadRequired = true
        generation++
    }

    function resume(): void {
        if (disposed || !suspended) return
        suspended = false
        if (!pending && reloadRequired) {
            reloadRequired = false
            void load()
        }
    }

    function setProviderCapabilities(providers: ProfilesSnapshot["providers"]): void {
        const next = (providers ?? []).filter((item): boolean => item.supported === true).map((item): string => item.provider)
        if (next.join("\0") === supportedProviders.join("\0")) return
        captureDraft()
        supportedProviders = next
        render()
    }

    function setPolicyRecovery(value: boolean): void {
        if (disposed || policyRecovery === value) return
        policyRecovery = value
        render()
    }

    window.addEventListener("pagehide", dispose)
    render()
    if (transport !== undefined) void load()
    return Object.assign(dispose, { suspend, resume, setProviderCapabilities, setPolicyRecovery })
}
