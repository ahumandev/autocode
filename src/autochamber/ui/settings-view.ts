import { DIRECTORY_EFFECTS, isMappingName, issueText, MODEL_TIERS, PROVIDER_POLICIES, SYNC_METHODS } from "./transport.js"
import { captureSettingsDraft, isSettingsDraftControl, settingDraft } from "./drafts.js"
import { createToast } from "./toast.js"
import * as guestActions from "./guest-actions.js"
import type { DraftControl, SettingsDrafts } from "./drafts.js"
import type {
    AutoChamberTransport, DirectoryEffect, DirectoryEntry, DirectoryListing, ModelTier, ProfilesSnapshot, ScalarSettingChange, ScopeView,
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

function valueDetails<T extends string | number | boolean>(parent: HTMLElement, view?: ValueView<T>, showRaw: boolean = true): void {
    const raw = showRaw ? `Raw in selected scope: ${view?.state === "invalid" ? "invalid (not displayed)" : valueText(view?.raw)}; ` : ""
    parent.append(element("p", `${raw}Effective: ${view?.effectiveAvailable === false ? "unavailable" : valueText(view?.effective)}`))
    parent.append(element("p", `State: ${view?.state ?? "unset"}; Source: ${view?.source ?? "no file source supplied"}`, "metadata"))
    if (view?.state === "invalid") parent.append(element("p", "Selected scope contains an invalid value; loader result is shown separately.", "notice"))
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

const APPLIED_SCOPE = "$applied"
const TIER_VARIANTS = ["none", "low", "medium", "high", "xhigh", "max"] as const
let tierVariantListSequence = 0

export function mountSettings(
    root: HTMLElement, transport?: AutoChamberTransport, onCredentialPolicyWrite?: (pending: boolean) => void,
    drafts: SettingsDrafts = new Map(), onResolvedScope?: (scopeId: string | undefined) => void,
    sections?: { settings: HTMLElement; models: HTMLElement; credentials: HTMLElement; permissions: HTMLElement },
    onAppliedScopeChange?: (applied: boolean) => void,
    onManualRefresh?: (refreshSettings: () => Promise<void>) => Promise<void>,
    profileActionsRoot?: HTMLElement,
): (() => void) & { suspend(): void; resume(): void; setProviderCapabilities(providers: ProfilesSnapshot["providers"]): void } {
    let snapshot: SettingsSnapshot | undefined
    let selectedId: string | undefined
    let renderedScopeId: string | undefined
    let pending = false
    let manualPending = false
    let blocked = true
    let disposed = false
    let suspended = false
    let generation = 0
    let reloadRequired = false
    let focusDraftKey: string | undefined
    let focusScope = false
    let focusButtonLabel: string | undefined
    let writingScopeId: string | undefined
    let writingProviderTransition = false
    let supportedProviders: readonly string[] = []
    let updateCredentialPolicyWarning: (() => void) | undefined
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
    const actions = element("div", undefined, "actions")
    const content = element("div", undefined, "stack")
    const sectionRoots = sections ? [sections.settings, sections.models, sections.credentials, sections.permissions] : []
    const draftRoots = [content, ...sectionRoots]
    status.setAttribute("role", "status")
    status.setAttribute("aria-live", "polite")
    status.setAttribute("aria-label", "Settings status")
    permissionStatus.setAttribute("role", "status")
    permissionStatus.setAttribute("aria-live", "polite")
    panel.append(element("h2", "Settings"), status, actions, content)
    root.replaceChildren(panel)
    const refreshAction = guestActions.mountGuestAction(actions, {
        label: "Refresh",
        variant: "outline",
        disabled: pending || manualPending || transport === undefined,
        onPress: (): void => { void manualRefresh() },
    })

    function currentScope(): ScopeView | undefined {
        const id = selectedId === APPLIED_SCOPE && snapshot ? defaultScope(snapshot) : selectedId
        return snapshot?.scopes.find((scope): boolean => scope.id === id)
    }

    function selectScope(id: string | undefined): void {
        if (id !== selectedId) retainQueued()
        selectedId = id
        onAppliedScopeChange?.(id === APPLIED_SCOPE)
    }

    function recordDraft(event: Event): void {
        const target = event.target
        const scope = currentScope()
        if (selectedId === APPLIED_SCOPE || !scope || (!(target instanceof HTMLInputElement) && !(target instanceof HTMLSelectElement))) return
        const key = target.dataset.draftKey
        if (key !== undefined && isSettingsDraftControl(target)) {
            settingDraft(drafts, scope.id).set(key, target.value)
            if (key === "New credentials.provider") onCredentialPolicyWrite?.(true)
            for (const item of queued.values()) {
                if (item.scopeId === scope.id && item.draftKeys.includes(key)) {
                    item.ready = false
                    unsavedScopes.add(scope.id)
                    status.textContent = "Changed edit remains a draft until applied."
                }
            }
        }
    }

    function captureDraft(): void {
        if (renderedScopeId === undefined) return
        for (const target of draftRoots) {
            captureSettingsDraft(settingDraft(drafts, renderedScopeId),
                target.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-draft-key]"), initialValues)
        }
    }

    function restoreDraft(scope: ScopeView): void {
        const draft = settingDraft(drafts, scope.id)
        for (const control of draftRoots.flatMap((target): (HTMLInputElement | HTMLSelectElement)[] =>
            Array.from(target.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-draft-key]")))) {
            const key = control.dataset.draftKey
            const value = key === undefined ? undefined : draft.get(key)
            if (!isSettingsDraftControl(control)) continue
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

    function canWrite(scope: ScopeView): boolean {
        return selectedId !== APPLIED_SCOPE && !disposed && !suspended && !pending && !blocked && transport !== undefined && currentScope() === scope
            && scope.writable === true && typeof scope.revision === "string" && scope.revision.length > 0
            && scope.scopeState !== "invalid" && scope.scopeState !== "unreadable"
    }

    function canEdit(scope: ScopeView): boolean {
        return canWrite(scope) || (pending && writingScopeId === scope.id && selectedId === scope.id
            && !disposed && !suspended && currentScope() === scope)
    }

    function retainQueued(): void {
        for (const item of queued.values()) unsavedScopes.add(item.scopeId)
        queued.clear()
    }

    function autosave(scope: ScopeView, change: SettingWrite["change"], draftKeys: readonly string[], rules?: readonly DirectoryEntry[]): void {
        if (canWrite(scope)) {
            void write(scope, change, draftKeys)
            return
        }
        if (!canEdit(scope) || !pending) return
        captureDraft()
        const savedDrafts = new Map(draftKeys.map((key): [string, string | undefined] => [key, settingDraft(drafts, scope.id).get(key)]))
        queued.set(JSON.stringify([scope.id, ...draftKeys]), { scopeId: scope.id, change, draftKeys, savedDrafts, ready: true, ...(rules ? { rules } : {}) })
        status.textContent = "Writing setting; additional edits queued."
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
        const scopeId = selectedId
        pending = true
        blocked = true
        status.textContent = "Loading settings."
        render()
        try {
            const result = await transport.readSettings()
            if (!current(token, scopeId)) return
            if (result.ok) {
                captureDraft()
                snapshot = result.value
                if (selectedId === undefined) selectScope(APPLIED_SCOPE)
                else if (selectedId !== APPLIED_SCOPE && !snapshot.scopes.some((scope): boolean => scope.id === selectedId)) selectScope(defaultScope(snapshot))
                onResolvedScope?.(defaultScope(snapshot))
                if (disposed || suspended || token !== generation) return
                blocked = false
                status.textContent = ""
                toast.show("Settings refreshed")
            } else {
                status.textContent = `${issueText(result.issue)} Retry refresh before writing.`
            }
            if (permissionStatus.textContent) permissionStatus.textContent = status.textContent
        } catch {
            if (current(token, scopeId)) {
                status.textContent = "Settings could not be loaded. Retry refresh before writing."
                if (permissionStatus.textContent) permissionStatus.textContent = status.textContent
            }
        } finally {
            finish(token)
        }
    }

    async function manualRefresh(): Promise<void> {
        if (manualPending || pending || disposed || suspended || transport === undefined) return
        manualPending = true
        captureDraft()
        render()
        try {
            if (onManualRefresh) await onManualRefresh(load)
            else await load()
        } finally {
            manualPending = false
            if (!disposed && !suspended) {
                captureDraft()
                render()
            }
        }
    }

    async function write(
        scope: ScopeView, change: SettingWrite["change"], draftKeys: readonly string[] = [],
        moveFocus?: { index: number; direction: "up" | "down" },
        queuedDrafts?: Map<string, string | undefined>,
    ): Promise<void> {
        if (!canWrite(scope) || transport === undefined) return
        if (change.kind === "scalar" && change.key === "credentialsProvider" && !roles(scope).includes("global")) return
        captureDraft()
        const token = ++generation
        const request: SettingWrite = { scopeId: scope.id, revision: scope.revision, change }
        const savedDrafts = queuedDrafts ?? new Map(draftKeys.map((key): [string, string | undefined] => [key, settingDraft(drafts, scope.id).get(key)]))
        const policy = change.kind === "scalar" && change.key === "credentialsProvider"
        const move = change.kind === "externalDirectory" && change.op === "move"
        const providerTransition = change.kind === "provider" || (change.kind === "scalar" && change.key === "tierSelector")
        let moved = false
        let refreshedMove = false
        let completed = false
        pending = true
        blocked = true
        writingScopeId = scope.id
        writingProviderTransition = providerTransition
        status.textContent = "Writing setting."
        if (move) permissionStatus.textContent = "Moving rule."
        if (providerTransition) {
            retainQueued()
            unsavedScopes.add(scope.id)
        } else queueDetachedEdits(draftKeys)
        render()
        try {
            if (policy) onCredentialPolicyWrite?.(true)
            let result: UiResult<void>
            try {
                result = await transport.writeSetting(request)
            } catch (error) {
                if (!move) throw error
                result = { ok: false, issue: { code: "failed" } }
            }
            if (!current(token, scope.id)) return
            if (!result.ok) {
                status.textContent = `${issueText(result.issue)} ${move ? "Reloading actual settings." : "Refresh before writing again."}`
                if (!move) return
                permissionStatus.textContent = status.textContent
            } else {
                moved = true
                captureDraft()
                for (const key of draftKeys) {
                    const draft = settingDraft(drafts, scope.id)
                    if (draft.get(key) === savedDrafts.get(key)) draft.delete(key)
                }
                if (![...settingDraft(drafts, scope.id).keys()].some((key): boolean => key !== "$provider")) unsavedScopes.delete(scope.id)
                status.textContent = "Refreshing settings after write."
            }
            const refreshed = await transport.readSettings()
            if (!current(token, scope.id)) return
            if (refreshed.ok) {
                captureDraft()
                if (result.ok && !providerTransition) queueDetachedEdits([])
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
                if (!snapshot.scopes.some((item): boolean => item.id === selectedId)) selectScope(defaultScope(snapshot))
                onResolvedScope?.(defaultScope(snapshot))
                if (disposed || suspended || token !== generation) return
                blocked = false
                refreshedMove = move
                completed = result.ok
                if (moved) status.textContent = "Setting saved and refreshed. Running sessions may require a reload."
                else status.textContent = `${issueText(result.ok ? { code: "failed" } : result.issue)} Actual settings refreshed.`
                if (move) permissionStatus.textContent = status.textContent
            } else {
                status.textContent = `${!result.ok ? `${issueText(result.issue)} ` : ""}${issueText(refreshed.issue)} Refresh before writing again.`
                if (move) permissionStatus.textContent = status.textContent
            }
        } catch {
            if (current(token, scope.id)) {
                status.textContent = `${move && permissionStatus.textContent ? `${permissionStatus.textContent} ` : ""}Settings operation failed. Refresh before writing again.`
                if (move) permissionStatus.textContent = status.textContent
            }
        } finally {
            if (policy && completed && ![...drafts.values()].some((draft): boolean => draft.has("New credentials.provider"))) {
                onCredentialPolicyWrite?.(false)
            }
            writingScopeId = undefined
            writingProviderTransition = false
            if (!completed || !current(token, scope.id)) {
                captureDraft()
                if ([...settingDraft(drafts, scope.id).keys()].some((key): boolean => key !== "$provider")) unsavedScopes.add(scope.id)
                retainQueued()
            }
            finish(token)
            if (moveFocus && moved && refreshedMove && current(token, scope.id)
                && (document.activeElement === document.body || document.activeElement === null)
                && !sections?.permissions.closest("[hidden]")) {
                const index = moveFocus.index + (moveFocus.direction === "up" ? -1 : 1)
                const buttons = Array.from((sections?.permissions ?? content).querySelectorAll<HTMLButtonElement>("button"))
                const candidates = buttons.filter((item): boolean => item.dataset.ruleIndex === String(index) && !item.disabled)
                const target = candidates.find((item): boolean => item.dataset.ruleDirection === moveFocus.direction) ?? candidates[0]
                target?.focus()
            }
            if (completed && current(token, scope.id) && !pending && !blocked) {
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
                    if (refreshedScope && canWrite(refreshedScope) && (!item.rules || (currentRules && sameRules(item.rules, currentRules)))) {
                        void write(refreshedScope, item.change, item.draftKeys, undefined, item.savedDrafts)
                    } else {
                        unsavedScopes.add(item.scopeId)
                        retainQueued()
                        status.textContent = "Settings changed; queued edits remain unsaved. Refresh and review before writing."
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
        const editable = canEdit(scope) && allowed
        const draftKeys = [`New ${title}`]
        const save = (renderPending: boolean = false): void => {
            if (!canEdit(scope) || !allowed) return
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
                status.textContent = `Enter a valid value for ${title}.`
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
            if (!canWrite(scope) || !allowed) return
            onChange?.(undefined)
            void write(scope, remove, draftKeys)
        },
            !canWrite(scope) || !allowed || (view?.raw === undefined && view?.state !== "invalid"))
        clear.setAttribute("aria-label", `Clear ${title}`)
        clear.title = `Clear ${title}`
        const details = element("details", undefined, "setting-details")
        details.append(element("summary", `Details for ${title}`))
        valueDetails(details, view, selectedId !== APPLIED_SCOPE)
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
        if (!canWrite(scope) || (mode === "delete" && (!name || !(scope.rawProviders ?? []).includes(name)))) return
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
        const error = element("p", "", "notice")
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
            if (!canWrite(scope)) return
            const value = mode === "create" ? input.value : name ?? ""
            if (!isMappingName(value) || (mode === "create" && (scope.rawProviders ?? []).includes(value))
                || (mode === "delete" && !(scope.rawProviders ?? []).includes(value))) {
                error.textContent = "Enter a valid, unused provider mapping name."
                if (mode === "create") input.focus()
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
        selector.disabled = !canWrite(scope)
        selectorRow.append(labeled("autocode.tier provider", selector, "New autocode.tier provider"))
        selector.addEventListener("change", (): void => {
            if (!canWrite(scope) || !providers.includes(selector.value)) return
            settingDraft(drafts, scope.id).set("New autocode.tier provider", selector.value)
            void write(scope, { kind: "scalar", key: "tierSelector", op: "set", value: selector.value }, ["New autocode.tier provider"])
        })
        const create = button("New", (): void => showProviderDialog("create", scope, create), !canWrite(scope))
        create.setAttribute("aria-label", "New")
        const addIcon = element("span", " +")
        addIcon.setAttribute("aria-hidden", "true")
        create.append(addIcon)
        const selectedProvider = settings.tierSelector?.raw
        const remove = button("Delete", (): void => showProviderDialog("delete", scope, remove, selectedProvider),
            !canWrite(scope) || !selectedProvider || !(scope.rawProviders ?? []).includes(selectedProvider))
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

        const freezeValue = shown(settings.skillsFreeze)
        const freeze = selectOptions(["true", "false"], freezeValue === undefined ? undefined : String(freezeValue), placeholder(settings.skillsFreeze))
        scalar(parent, scope, "autocode.skills.freeze", settings.skillsFreeze, freeze,
            (): boolean | undefined => freeze.value === "true" ? true : freeze.value === "false" ? false : undefined,
            (value): ScalarSettingChange => ({ kind: "scalar", key: "skillsFreeze", op: "set", value }),
            { kind: "scalar", key: "skillsFreeze", op: "remove" })

        const memory = textInput(shown(settings.memoryDirectory))
        memory.placeholder = placeholder(settings.memoryDirectory) ?? ""
        scalar(parent, scope, "autocode.memory.directory", settings.memoryDirectory, memory,
            (): string | undefined => memory.value.trim() ? memory.value : undefined,
            (value): ScalarSettingChange => ({ kind: "scalar", key: "memoryDirectory", op: "set", value }),
            { kind: "scalar", key: "memoryDirectory", op: "remove" })

        const policyOptions = PROVIDER_POLICIES.filter((value): boolean => value === "auto" || value === "text"
            || supportedProviders.includes(value))
        const policy = selectOptions(policyOptions, shown(settings.credentialsProvider), placeholder(settings.credentialsProvider))
        const warning = element("p", "Credential policy is editable only in global scope. Plaintext policy may store credentials unencrypted on disk.", "notice")
        updateCredentialPolicyWarning = (): void => { warning.hidden = policy.value !== "text" }
        policy.addEventListener("input", updateCredentialPolicyWarning)
        policy.addEventListener("change", updateCredentialPolicyWarning)
        updateCredentialPolicyWarning()
        credentials.append(warning)
        scalar(credentials, scope, "credentials.provider", settings.credentialsProvider, policy,
            () => policyOptions.find((value): boolean => value === policy.value),
            (value): ScalarSettingChange => ({ kind: "scalar", key: "credentialsProvider", op: "set", value }),
            { kind: "scalar", key: "credentialsProvider", op: "remove" }, roles(scope).includes("global"))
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
                const clear = button("×", (): void => change("remove"), !canWrite(scope) || view?.raw === undefined)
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
        if (!transport?.browseDirectories || !canWrite(scope)) return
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
        const cancel = (): void => {
            closed = true
            sequence++
            browser.remove()
            trigger.disabled = !canWrite(scope)
            if (!trigger.disabled) trigger.focus()
        }
        const select = button("Select directory", (): void => {
            if (!listing || !current(token, scope.id) || !canWrite(scope)) return
            const separator = listing.platform === "windows" ? "\\" : "/"
            resource.value = listing.path.replace(listing.platform === "windows" ? /[\\/]+$/ : /\/+$/, "") + separator + "**"
            cancel()
            update()
        }, true)
        const up = button("Parent directory", (): void => { if (listing) void loadDirectory(listing.parent) }, true)
        async function loadDirectory(directory?: string): Promise<void> {
            const request = ++sequence
            listing = undefined
            select.disabled = true
            up.disabled = true
            entries.replaceChildren()
            message.textContent = "Loading directories."
            let result: UiResult<DirectoryListing>
            try { result = await transport!.browseDirectories!(directory) }
            catch { result = { ok: false, issue: { code: "unavailable" } } }
            if (closed || request !== sequence || !current(token, scope.id) || !canWrite(scope)) return
            if (!result.ok) {
                message.textContent = `Cannot browse directories: ${issueText(result.issue)}`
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
        section.append(element("h3", "permissions.external_directory"))
        if (sections) section.append(permissionStatus)
        section.append(element("p", "Last matching rule takes precedence; unmatched requests ask. Effective order and provenance are supplied by the backend.", "notice"))
        section.append(element("p", `State: ${view?.state ?? "unset"}; Source: ${view?.source ?? "not supplied"}`, "metadata"))
        if (view?.overridden?.length) section.append(element("p", `Overridden sources: ${view.overridden.join(", ")}`, "metadata"))
        if (view?.cause !== undefined) section.append(element("p", `Cause: ${view.cause}`, "metadata"))
        if (selectedId !== APPLIED_SCOPE) {
        section.append(element("h4", "Raw ordered rules in selected scope"))
        if (raw.length === 0) section.append(element("p", view?.raw === undefined ? "Raw: unset" : "Raw: empty"))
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
            const browse = button("...", (): void => browseDirectory(item, scope, resource, update, browse), !canWrite(scope) || !transport?.browseDirectories)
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
                    status.textContent = "Enter a nonblank resource and valid effect."
                    return
                }
                autosave(scope, { kind: "externalDirectory", op: "update", id: entry.id, resource: resource.value, effect: chosen }, draftKeys, raw)
            }
            resource.addEventListener("change", update)
            effect.addEventListener("change", update)
            autosaveControls.push({ controls: [resource, effect], save: update })
            const clear = button("×", (): void => {
                void write(scope, { kind: "externalDirectory", op: "remove", id: entry.id }, draftKeys)
            }, !canWrite(scope))
            clear.setAttribute("aria-label", `Clear rule ${number}`)
            clear.title = `Clear rule ${number}`
            row.append(clear)
            const controls = element("div", undefined, "rule-order")
            for (const direction of ["up", "down"] as const) {
                const control = button(direction === "up" ? "↑" : "↓", (): void => {
                    void write(scope, { kind: "externalDirectory", op: "move", id: entry.id, direction }, [],
                        document.activeElement === control ? { index, direction } : undefined)
                }, !canWrite(scope) || (direction === "up" ? index === 0 : index === raw.length - 1))
                control.setAttribute("aria-label", `Move rule ${number} ${direction}`)
                control.dataset.ruleIndex = String(index)
                control.dataset.ruleDirection = direction
                controls.append(control)
            }
            row.append(controls)
            item.append(row)
            list.append(item)
        })
        section.append(list)
        const resource = textInput()
        const effect = selectOptions(DIRECTORY_EFFECTS)
        section.append(labeled("New rule resource", resource), labeled("New rule effect", effect))
        section.append(button("Add rule", (): void => {
            const chosen: DirectoryEffect | undefined = DIRECTORY_EFFECTS.find((value): boolean => value === effect.value)
            if (!resource.value.trim() || chosen === undefined) {
                status.textContent = "Enter a nonblank resource and valid effect."
                return
            }
            void write(scope, { kind: "externalDirectory", op: "append", resource: resource.value, effect: chosen },
                ["New rule resource", "New rule effect"])
        }, !canWrite(scope)))
        }
        section.append(element("h4", "Effective ordered rules"))
        if (view?.effective === undefined) section.append(element("p", "Effective: unset"))
        else if (view.effective.length === 0) section.append(element("p", "Effective: empty"))
        const effective = element("ol", undefined, "rule-list")
        for (const [index, entry] of (view?.effective ?? []).entries()) {
            const description = `${entry.resource} — ${entry.effect}; source: ${entry.source ?? "not supplied"}`
            if (selectedId !== APPLIED_SCOPE) {
                effective.append(element("li", description))
                continue
            }
            const row = element("li", undefined, "setting-row")
            const clear = button("×", (): void => {}, true)
            clear.setAttribute("aria-label", `Clear effective rule ${index + 1}`)
            clear.title = `Clear effective rule ${index + 1}`
            row.append(element("span", description), clear)
            effective.append(row)
        }
        section.append(effective)
        parent.append(section)
    }

    function render(): void {
        if (disposed) return
        const focus = document.activeElement
        if ((focus instanceof HTMLInputElement || focus instanceof HTMLSelectElement)
            && [panel, ...sectionRoots].some((target): boolean => target.contains(focus))) {
            focusDraftKey = focus.dataset.draftKey
            focusScope = focus.dataset.scopePicker === "true"
            focusButtonLabel = undefined
        }
        if (focus instanceof HTMLButtonElement && !actions.contains(focus)
            && [panel, ...sectionRoots].some((target): boolean => target.contains(focus))) {
            focusDraftKey = undefined
            focusScope = false
            focusButtonLabel = focus.dataset.ruleDirection === undefined ? focus.getAttribute("aria-label") ?? undefined : undefined
        }
        const focusText = focus instanceof HTMLButtonElement && !actions.contains(focus)
            && [panel, ...sectionRoots].some((target): boolean => target.contains(focus))
            ? focus.textContent : undefined
        const focusLabel = focus instanceof HTMLButtonElement ? focus.getAttribute("aria-label") : null
        autosaveControls.length = 0
        refreshAction.update({ disabled: pending || manualPending || transport === undefined })
        content.replaceChildren()
        for (const target of sectionRoots) target.replaceChildren()
        renderedScopeId = undefined
        if (transport === undefined) {
            status.textContent = "Settings are disconnected."
            content.append(element("p", "Settings are disconnected.", "notice"))
            return
        }
        if (snapshot === undefined) return
        if (snapshot.scopes.length === 0) {
            content.append(element("p", "No settings scopes available.", "notice"))
            return
        }
        const scopeSelect = element("select")
        scopeSelect.dataset.scopePicker = "true"
        const placeholder = element("option", "Choose a scope")
        placeholder.value = ""
        scopeSelect.append(placeholder)
        for (const scope of snapshot.scopes) {
            const option = element("option", `${roles(scope).join(" + ")} — ${scope.source} (${scope.scopeState ?? "state unknown"})`)
            option.value = scope.id
            scopeSelect.append(option)
        }
        const applied = element("option", "Applied Settings")
        applied.value = APPLIED_SCOPE
        scopeSelect.append(applied)
        scopeSelect.value = selectedId ?? ""
        scopeSelect.disabled = pending
        scopeSelect.addEventListener("change", (): void => {
            if (disposed || suspended || pending) return
            toast.clear()
            captureDraft()
            permissionStatus.textContent = ""
            selectScope(scopeSelect.value)
            render()
        })
        content.append(labeled("Settings scope", scopeSelect, null))
        const scope = currentScope()
        if (scope === undefined) {
            content.append(element("p", "Choose a settings scope."))
            return
        }
        renderedScopeId = selectedId === APPLIED_SCOPE ? undefined : scope.id
        content.append(element("p", selectedId === APPLIED_SCOPE
            ? "Applied Settings combine multiple sources and defaults; see setting details for provenance."
            : `Selected file: ${scope.source}`, "metadata"))
        const sources = selectedId === APPLIED_SCOPE ? element("div") : element("details")
        sources.append(element(selectedId === APPLIED_SCOPE ? "p" : "summary", "Configuration files in application order"))
        const list = element("ol")
        for (const candidate of snapshot.scopes) {
            const state = candidate.scopeState ?? "unknown"
            const description = state === "valid" ? (snapshot.scopes.some((item): boolean => item.issue !== undefined)
                ? "detected; resolution may be incomplete" : "applied")
                : state === "missing" ? "missing; not applied" : `${state}; not applied`
            list.append(element("li", `${candidate.source} — ${description}`))
        }
        sources.append(list)
        content.append(sources)
        content.append(element("p", "Credential profiles use the active directory and are not controlled by this selector.", "metadata"))
        if (snapshot.notice !== undefined) content.append(element("p", snapshot.notice, "notice"))
        if (selectedId !== APPLIED_SCOPE) content.append(element("p", `Scope state: ${scope.scopeState ?? "not supplied"}; Permission count: ${scope.permissionCount ?? "not supplied"}`, "metadata"))
        if (scope.issue !== undefined) content.append(element("p", issueText(scope.issue), "notice"))
        if (unsavedScopes.has(scope.id) && selectedId !== APPLIED_SCOPE) {
            content.append(element("p", "Some edits remain unsaved drafts. Review and change them to apply.", "notice"))
        }
        if (!canWrite(scope)) content.append(element("p", selectedId === APPLIED_SCOPE ? "Applied Settings are read-only." : pending ? "Settings operation pending." : blocked
            ? "Settings may be stale; refresh before writing." : "Scope is read-only, invalid, unreadable, or missing a revision.", "notice"))
        renderScalars(sections?.settings ?? content, sections?.models ?? content, sections?.credentials ?? content, scope)
        renderTiers(sections?.models ?? content, scope)
        renderDirectories(sections?.permissions ?? content, scope)
        if (selectedId === APPLIED_SCOPE) {
            for (const target of sections ? sectionRoots : [content]) {
                for (const control of Array.from(target.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button"))) {
                    if (control !== scopeSelect) control.disabled = true
                }
            }
        } else restoreDraft(scope)
        updateCredentialPolicyWarning?.()
        if (!pending && focusScope && (document.activeElement === document.body || document.activeElement === null)) {
            scopeSelect.focus()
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

    window.addEventListener("pagehide", dispose)
    render()
    if (transport !== undefined) void load()
    return Object.assign(dispose, { suspend, resume, setProviderCapabilities })
}
