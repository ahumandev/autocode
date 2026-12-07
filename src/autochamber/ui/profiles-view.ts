import { issueText, PROFILE_FIELDS } from "./transport.js"
import { DEFAULT_SSH_PORT } from "../../utils/ssh_defaults.js"
import { profileDraftFields } from "./drafts.js"
import { createToast } from "./toast.js"
import * as guestActions from "./guest-actions.js"
import type { ProfileDraft, ProfileDrafts } from "./drafts.js"
import type {
    AutoChamberTransport, ProfileDelete, ProfileFieldOperation, ProfileKind, ProfileSummary, ProfileWrite, ProfilesSnapshot, ResolvedProvider, UiIssue,
} from "./transport.js"

type FieldName = (typeof PROFILE_FIELDS)[ProfileKind][number]
type FieldControls = { action: HTMLSelectElement; input: HTMLInputElement }
export type ProfileRefreshResult = "success" | "failed" | "unavailable" | "stale"

const KINDS: readonly ProfileKind[] = ["rest", "ssh", "db"]
const KIND_LABELS: Record<ProfileKind, string> = { rest: "REST", ssh: "SSH", db: "DB" }
const KIND_HELP: Record<ProfileKind, string> = {
    rest: "Use autocode_rest with rest_key. Stored Authorization takes precedence over stored username and password. An explicit request Authorization header skips profile lookup. Profile writes require either Authorization alone or both username and password.",
    ssh: "Use SSH tools with ssh_key. Provide host and keyfile, password, or agent; username and port are optional. Key passphrase requires keyfile. Hyphens in ssh_key normalize to underscores.",
    db: "Use database tools with db_key. Provide a connection string; username and password are optional.",
}
const FIELD_LABELS: Record<FieldName, string> = {
    authorization: "Authorization", username: "Username", password: "Password", host: "Host",
    port: "Port", keyfile: "Keyfile", agent: "Agent", keypass: "Key passphrase", connection: "Connection",
}
const PRIVATE_FIELDS: readonly FieldName[] = ["authorization", "password", "keypass"]
const PRIVATE_INPUT_SELECTOR = 'input[data-autochamber-private], input[type="password"]'

export function hasPrivateProfileInputs(root: HTMLElement): boolean {
    return Array.from(root.querySelectorAll<HTMLInputElement>(PRIVATE_INPUT_SELECTOR)).some((input): boolean => input.value.length > 0)
}

export function clearPrivateProfileInputs(root: HTMLElement): void {
    for (const input of root.querySelectorAll<HTMLInputElement>(PRIVATE_INPUT_SELECTOR)) input.value = ""
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag)
    if (text !== undefined) node.textContent = text
    if (className !== undefined) node.className = className
    return node
}

function button(text: string, action: () => void): HTMLButtonElement {
    const node = element("button", text)
    node.type = "button"
    node.addEventListener("click", action)
    return node
}

function addIssues(parent: HTMLElement, issues: readonly UiIssue[]): void {
    for (const issue of issues) parent.append(element("p", issueText(issue), "notice"))
}

function providerText(value: string | undefined, policy: boolean): string {
    if (value === "text" || value === "windows" || value === "linux"
        || (policy && value === "auto")) return value
    return "Unknown"
}

function knownProvider(value: string | undefined): value is ResolvedProvider {
    return value === "text" || value === "windows" || value === "linux"
}

function normalizedId(kind: ProfileKind, value: string): string | undefined {
    const trimmed = value.trim()
    const pattern = kind === "ssh" ? /^[A-Za-z0-9_-]+$/ : /^[A-Za-z0-9_]+$/
    return trimmed.length <= 256 && pattern.test(trimmed) ? trimmed.toUpperCase().replaceAll("-", "_") : undefined
}

function catalogEntry(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validCatalogEntry(value: unknown): value is NonNullable<ProfilesSnapshot["providers"]>[number] {
    return catalogEntry(value) && typeof value.provider === "string" && knownProvider(value.provider)
        && typeof value.supported === "boolean" && typeof value.writable === "boolean" && Array.isArray(value.issues)
        && value.issues.every((issue: unknown): boolean => catalogEntry(issue) && typeof issue.code === "string")
}

function catalogEntries(snapshot: ProfilesSnapshot): readonly unknown[] {
    return Array.isArray(snapshot.providers) ? snapshot.providers : []
}

function availableProviders(snapshot: ProfilesSnapshot): readonly ResolvedProvider[] {
    if (snapshot.providers !== undefined) {
        const entries = catalogEntries(snapshot)
        return entries
            .filter(validCatalogEntry)
            .filter((entry): boolean => entry.writable === true && entry.supported === true && entry.provider !== "linux"
                && entries.filter((candidate): boolean => catalogEntry(candidate) && candidate.provider === entry.provider).length === 1)
            .map((entry): ResolvedProvider => entry.provider)
    }
    return []
}

function rowProvider(snapshot: ProfilesSnapshot, row: ProfileSummary): ResolvedProvider | undefined {
    if (row.provider !== undefined) return knownProvider(row.provider) ? row.provider : undefined
    if (snapshot.providers === undefined && knownProvider(snapshot.resolvedProvider)) return snapshot.resolvedProvider
    return undefined
}

function rowRevision(snapshot: ProfilesSnapshot, row: ProfileSummary): string | undefined {
    if (snapshot.providers !== undefined || row.provider !== undefined) return row.revision || undefined
    return row.revision ?? snapshot.revision
}

function presence(row: ProfileSummary | undefined, field: FieldName): boolean {
    if (row === undefined) return false
    const fields: Readonly<Partial<Record<FieldName, boolean>>> = row.fields
    return fields[field] === true
}

function profileValue(row: ProfileSummary | undefined, field: FieldName): string | undefined {
    if (row?.kind === "db" && (field === "connection" || field === "username")) return row.values?.[field]
    if (row?.kind === "ssh" && (field === "host" || field === "username" || field === "port"
        || field === "keyfile" || field === "agent")) return row.values?.[field]
    return undefined
}

function validPresence(kind: ProfileKind, present: Readonly<Partial<Record<FieldName, boolean>>>): boolean {
    if (kind === "rest") return present.authorization === true
        ? present.username !== true && present.password !== true
        : present.username === true && present.password === true
    if (kind === "ssh") return present.host === true && (present.keyfile === true || present.password === true || present.agent === true)
        && (present.keypass !== true || present.keyfile === true)
    return present.connection === true
}

export function mountProfiles(
    root: HTMLElement, transport?: AutoChamberTransport, drafts?: ProfileDrafts, scopeId?: string, statusRoot?: HTMLElement,
    canNotify?: () => boolean, actionsRoot?: HTMLElement, onCatalog?: (snapshot: ProfilesSnapshot | undefined) => void,
): (() => void) & { setReadOnly(readOnly: boolean): void; refresh(): Promise<ProfileRefreshResult>; settled(): Promise<ProfileRefreshResult> } {
    let snapshot: ProfilesSnapshot | undefined
    let pending = false
    let disposed = false
    let readOnly = false
    let generation = 0
    let readPromise: Promise<ProfileRefreshResult> | undefined
    let lastRead: ProfileRefreshResult = "unavailable"
    let scrubEditor: (() => void) | undefined
    let captureEditor: (() => ProfileDraft) | undefined
    let disposeEditorAction: (() => void) | undefined
    let activeSelection: string | undefined
    let profileKind: ProfileKind = "rest"
    let idInput: HTMLInputElement | undefined
    let kindInput: HTMLSelectElement | undefined
    let suggestions: HTMLDataListElement | undefined
    type WriteControl = HTMLButtonElement | HTMLInputElement | HTMLSelectElement
    let listControls: WriteControl[] = []
    let editorControls: WriteControl[] = []
    const previousDisabled = new Map<WriteControl, boolean>()
    const toast = createToast()
    const panel = element("section", undefined, "panel stack")
    const status = element("p", "", "status")
    const content = element("div", undefined, "stack")
    const editor = element("div")
    const createActions = actionsRoot ?? element("div", undefined, "actions")
    status.setAttribute("role", "status")
    status.setAttribute("aria-live", "polite")
    if (statusRoot) {
        statusRoot.replaceChildren(status)
        panel.append(...(actionsRoot ? [] : [createActions]), content, editor)
    } else {
        panel.append(status, ...(actionsRoot ? [] : [createActions]), content, editor)
    }
    root.replaceChildren(panel)

    function trackControl(control: WriteControl, controls: WriteControl[]): void {
        controls.push(control)
        if (readOnly) {
            previousDisabled.set(control, control.disabled)
            control.disabled = true
        }
    }

    function clearControls(controls: WriteControl[]): void {
        for (const control of controls) previousDisabled.delete(control)
    }

    function setReadOnly(value: boolean): void {
        if (disposed || readOnly === value) return
        readOnly = value
        for (const control of [...listControls, ...editorControls]) {
            if (readOnly) {
                previousDisabled.set(control, control.disabled)
                control.disabled = true
            } else {
                control.disabled = previousDisabled.get(control) ?? control.disabled
                previousDisabled.delete(control)
            }
        }
    }

    function closeEditor(preserve: boolean = false): void {
        try {
            if (drafts && scopeId && captureEditor) {
                if (preserve) drafts.set(scopeId, captureEditor())
                else drafts.delete(scopeId)
            }
        } finally {
            captureEditor = undefined
            activeSelection = undefined
            try {
                scrubEditor?.()
            } finally {
                scrubEditor = undefined
                disposeEditorAction?.()
                disposeEditorAction = undefined
                clearControls(editorControls)
                editorControls = []
                editor.replaceChildren()
            }
        }
    }

    function setStatus(text: string): void {
        status.textContent = text
    }

    function render(): void {
        clearControls(listControls)
        listControls = []
        content.replaceChildren()
        createActions.replaceChildren()
        idInput = undefined
        kindInput = undefined
        suggestions = undefined
        const destination = snapshot?.createDestination
        const available = snapshot ? availableProviders(snapshot) : []
        const canCreate = snapshot !== undefined && knownProvider(destination)
            && available.includes(destination) && snapshot.policy !== undefined
        for (const kind of KINDS) {
            const create = button(`Create ${KIND_LABELS[kind]} profile`, (): void => {
                if (pending || readOnly || snapshot?.writable !== true || !canCreate) return
                if (!idInput) return
                closeEditor()
                setProfileKind(kind)
                idInput.value = ""
                setStatus(`Enter a ${KIND_LABELS[kind]} profile ID to create or select a profile.`)
                idInput.focus()
            })
            create.disabled = pending || snapshot?.writable !== true || !canCreate
            trackControl(create, listControls)
            createActions.append(create)
        }
        if (transport === undefined) {
            content.append(element("p", "Profiles are disconnected or credential policy is unsaved; creation is unavailable.", "notice"))
            return
        }
        if (snapshot === undefined) return
        const current = snapshot
        content.append(element("p", "Provider policy is global-only. With auto, reads may fall back from native storage to plaintext when native reads report missing, incomplete, or unavailable; locked or denied access does not fall back. Explicit policies do not fall back.", "notice"))
        content.append(element("p", "Writes never fall back. Windows Credential Manager writes require Windows and the expected SID; Linux Secret Service is read-only and unvalidated. Plaintext is stored unencrypted on disk.", "notice"))
        content.append(element("p", `Policy: ${providerText(current.policy, true)}`, "metadata"))
        addIssues(content, current.issues)
        if (current.writable !== true) content.append(element("p", issueText({ code: "writer-unavailable" }), "notice"))
        const statusProvider = current.policy === "auto" ? current.createDestination : current.policy
        const entries = catalogEntries(current).filter((entry): boolean => catalogEntry(entry) && entry.provider === statusProvider)
        const entry = entries.length === 1 && validCatalogEntry(entries[0]) ? entries[0] : undefined
        const providerStatus = entry === undefined ? "status unknown" : entry.supported === false ? "unsupported on this host"
            : entry.provider === "linux" ? "read-only" : entry.writable ? "available for writing" : "unavailable for writing"
        content.append(element("p", knownProvider(statusProvider)
            ? `${providerText(statusProvider, false)}: ${providerStatus}`
            : "Create destination unavailable or unknown.", "metadata"))
        if (entry) addIssues(content, entry.issues)
        if (!canCreate) content.append(element("p", "No service-selected credential destination is available for creation.", "notice"))
        const selector = element("div", undefined, "actions")
        const kindLabel = element("label", "Profile kind", "field")
        const kindControl = element("select")
        kindControl.setAttribute("aria-label", "Profile kind")
        for (const kind of KINDS) {
            const option = element("option", KIND_LABELS[kind])
            option.value = kind
            kindControl.append(option)
        }
        kindInput = kindControl
        const idLabel = element("label", "Profile ID", "field")
        const input = element("input")
        input.type = "text"
        input.autocomplete = "off"
        input.setAttribute("list", "credential-profile-ids")
        input.setAttribute("aria-label", "Profile ID")
        idInput = input
        suggestions = element("datalist")
        suggestions.id = "credential-profile-ids"
        kindControl.addEventListener("change", (): void => {
            const kind = KINDS.find((item): boolean => item === kindControl.value)
            if (!kind) return
            closeEditor()
            setProfileKind(kind)
            input.value = ""
            setStatus("")
        })
        input.addEventListener("input", (): void => selectProfile(profileKind, input.value))
        input.addEventListener("change", (): void => selectProfile(profileKind, input.value))
        kindLabel.append(kindControl)
        idLabel.append(input)
        selector.append(kindLabel, idLabel, suggestions)
        content.append(selector)
        setProfileKind(profileKind)
    }

    function setProfileKind(kind: ProfileKind): void {
        profileKind = kind
        if (kindInput) kindInput.value = kind
        if (!suggestions) return
        suggestions.replaceChildren()
        for (const row of snapshot?.profiles ?? []) {
            if (row.kind !== kind) continue
            const option = element("option")
            option.value = row.id
            suggestions.append(option)
        }
    }

    function selectProfile(kind: ProfileKind, value: string): void {
        if (!snapshot || pending || disposed) return
        const id = normalizedId(kind, value)
        const selection = id === undefined ? undefined : `${kind}/${id}`
        if (selection !== undefined && selection === activeSelection) return
        closeEditor()
        if (id === undefined) {
            setStatus(value.trim() ? "Enter a valid profile ID." : "")
            return
        }
        const row = snapshot.profiles.find((item): boolean => item.kind === kind && item.id === id)
        const provider = row && rowProvider(snapshot, row)
        const editable = row !== undefined && snapshot.writable && row.writable && !readOnly
            && provider !== undefined && availableProviders(snapshot).includes(provider)
            && (rowRevision(snapshot, row) !== undefined || (snapshot.providers === undefined && row.provider === undefined))
        if (row && !editable) {
            activeSelection = selection
            editor.append(element("p", `Profile ID: ${row.id}; provider: ${providerText(provider, false)}. Updating is unavailable.`, "notice"))
            for (const field of PROFILE_FIELDS[kind]) {
                const value = profileValue(row, field)
                editor.append(element("p", `${FIELD_LABELS[field]}: ${value ?? (presence(row, field) ? "Configured" : "Not configured")}`, "metadata"))
            }
            addIssues(editor, row.issues)
            setStatus("Selected profile is read-only or its provider or revision is unavailable.")
            return
        }
        if (!row && (readOnly || !knownProvider(snapshot.createDestination) || snapshot.policy === undefined
            || !availableProviders(snapshot).includes(snapshot.createDestination) || !snapshot.writable)) {
            setStatus("No service-selected credential destination is available for creation.")
            return
        }
        setStatus("")
        openEditor(kind, row, undefined, id)
    }

    async function load(): Promise<ProfileRefreshResult> {
        if (disposed || pending || transport === undefined) return "unavailable"
        toast.clear()
        closeEditor(true)
        snapshot = undefined
        pending = true
        const token = ++generation
        setStatus("Refreshing profiles.")
        render()
        try {
            const result = await transport.readProfiles()
            if (disposed || token !== generation) return "stale"
            if (result.ok) {
                snapshot = result.value
                try { onCatalog?.(result.value) } catch {}
                setStatus("")
                try { if (canNotify?.() !== false) toast.show("Profiles refreshed") } catch {}
                return "success"
            } else {
                try { onCatalog?.(undefined) } catch {}
                setStatus(issueText(result.issue))
                return "failed"
            }
        } catch {
            if (!disposed && token === generation) {
                try { onCatalog?.(undefined) } catch {}
                setStatus(issueText({ code: "failed" }))
            }
            return disposed || token !== generation ? "stale" : "failed"
        } finally {
            if (!disposed && token === generation) {
                pending = false
                render()
                const draft = scopeId === undefined ? undefined : drafts?.get(scopeId)
                if (snapshot && draft) {
                    const current = snapshot
                    const row = draft.row && current.profiles.find((item): boolean => item.kind === draft.kind
                        && item.id === draft.row?.id && rowProvider(current, item) === draft.row?.provider
                        && rowRevision(current, item) === draft.row?.revision)
                    const available = availableProviders(current)
                    if (current.writable && available.length > 0 && (!draft.row || row?.writable)
                        && (draft.row || (!current.profiles.some((item): boolean => item.kind === draft.kind && item.id === normalizedId(draft.kind, draft.id))
                            && knownProvider(current.createDestination) && current.policy !== undefined
                            && draft.provider === current.createDestination))
                        && (!draft.row || (row && available.includes(draft.row.provider)))) {
                        openEditor(draft.kind, row || undefined, draft, draft.id)
                    } else {
                        setStatus("Profile or provider changed or is unavailable; its non-secret draft remains in memory.")
                    }
                }
            }
        }
    }

    function refresh(): Promise<ProfileRefreshResult> {
        if (readPromise) return readPromise
        if (disposed || pending || transport === undefined) return Promise.resolve("unavailable")
        const operation = load()
        readPromise = operation
        void operation.then((result): void => {
            lastRead = result
            if (readPromise === operation) readPromise = undefined
        }, (): void => {
            lastRead = "failed"
            if (readPromise === operation) readPromise = undefined
        })
        return operation
    }

    function settled(): Promise<ProfileRefreshResult> {
        return readPromise ?? Promise.resolve(disposed ? "stale" : lastRead)
    }

    function openEditor(kind: ProfileKind, row?: ProfileSummary, draft?: ProfileDraft, selectedId?: string): void {
        if (disposed || pending || (readOnly && draft === undefined) || snapshot === undefined
            || snapshot.writable !== true || (row !== undefined && row.writable !== true)) return
        closeEditor()
        const current = snapshot
        const selected = row?.id ?? normalizedId(kind, selectedId ?? "")
        if (!selected || !idInput) return
        const id: string = selected
        setProfileKind(kind)
        idInput.value = id
        activeSelection = `${kind}/${id}`
        const available = availableProviders(current)
        const fixedProvider = row === undefined ? current.createDestination : rowProvider(current, row)
        if (available.length === 0 || !knownProvider(fixedProvider) || !available.includes(fixedProvider)
            || (row === undefined && current.policy === undefined)
            || (row !== undefined && (fixedProvider === undefined || !available.includes(fixedProvider)
            || (rowRevision(current, row) === undefined && (current.providers !== undefined || row.provider !== undefined))))) return
        const form = element("form", undefined, "stack")
        form.noValidate = true
        form.method = "post"
        const fieldset = element("fieldset", undefined, "stack")
        fieldset.append(element("legend", `${row === undefined ? "Create" : "Update"} ${KIND_LABELS[kind]} profile`))
        fieldset.append(element("p", `Profile ID: ${id}`))
        fieldset.append(element("p", `${row === undefined ? "Create destination" : "Credential provider"}: ${providerText(fixedProvider, false)}`))
        fieldset.append(element("p", KIND_HELP[kind], "notice"))
        fieldset.append(element("p", kind === "ssh"
            ? "Stored non-secret values are displayed. Password and key passphrase values are masked and never displayed."
            : kind === "db" ? "Stored connection and username are displayed. Password values are masked and never displayed."
                : "Stored private values are never displayed; new password values are masked.", "notice"))
        fieldset.append(element("p", "IDs use ASCII letters, digits, and underscores and normalize to uppercase.", "metadata"))
        const controls: Partial<Record<FieldName, FieldControls>> = {}
        const grid = element("div", undefined, "credentials-field-list")
        for (const field of PROFILE_FIELDS[kind]) {
            const group = element("fieldset", undefined, "credentials-field-group")
            group.append(element("legend", FIELD_LABELS[field]))
            const fieldRow = element("div", undefined, "credentials-field-row")
            const fieldName = element("div", undefined, "credentials-field-name")
            fieldName.append(element("span", FIELD_LABELS[field]))
            if (row !== undefined) fieldName.append(element("span", presence(row, field) ? "Configured; unchanged unless set or cleared" : "Not configured", "metadata"))
            const action = element("select")
            action.setAttribute("aria-label", `Action for ${FIELD_LABELS[field]}`)
            for (const [value, label] of row === undefined
                ? [["omit", "Omit"], ["set", "Set"]]
                : [["keep", "Keep unchanged"], ["set", "Set new value"], ["clear", "Clear stored value"]]) {
                const option = element("option", label)
                option.value = value
                action.append(option)
            }
            const input = element("input")
            input.setAttribute("aria-label", `New ${FIELD_LABELS[field]}`)
            const isPrivate = PRIVATE_FIELDS.includes(field)
            const storedValue = profileValue(row, field)
            input.type = field === "port" ? "number" : field === "password" || field === "keypass" ? "password" : "text"
            if (storedValue !== undefined) input.value = storedValue
            if (isPrivate && storedValue === undefined && presence(row, field)) input.placeholder = "•••••••• (configured; unchanged)"
            if (field === "port") {
                input.min = "1"
                input.max = "65535"
                input.step = "1"
                if (!presence(row, field)) input.placeholder = String(DEFAULT_SSH_PORT)
            }
            if (isPrivate) input.dataset.autochamberPrivate = field
            input.autocomplete = "new-password"
            input.disabled = row !== undefined
            if (row === undefined) input.addEventListener("input", (): void => {
                action.value = input.value ? "set" : "omit"
            })
            action.addEventListener("change", (): void => {
                if (action.value === "keep") input.value = storedValue ?? ""
                else if (action.value !== "set") input.value = ""
                input.disabled = row !== undefined && action.value !== "set"
                if (isPrivate) input.placeholder = action.value === "set" ? (input.type === "password" ? "New value" : "New value (visible)")
                    : storedValue === undefined && presence(row, field) ? "•••••••• (configured; unchanged)" : ""
            })
            fieldRow.append(fieldName, input, action)
            group.append(fieldRow)
            grid.append(group)
            controls[field] = { action, input }
        }
        fieldset.append(grid)
        const consent = element("input")
        consent.type = "checkbox"
        const consentLabel = element("label", undefined, "notice")
        consentLabel.append(consent, document.createTextNode(" I consent to storing these credentials unencrypted on disk."))
        function updateConsent(): void {
            const target = fixedProvider
            const required = target === "text"
                || (current.providers === undefined && current.plaintextDisposition === "required")
            consentLabel.hidden = !required
            consent.checked = false
        }
        updateConsent()
        fieldset.append(consentLabel)
        const formActions = element("div", undefined, "actions")
        const submit = element("button", row === undefined ? "Create" : "Update")
        submit.type = "button"
        formActions.append(submit)
        if (row !== undefined) {
            const revision = rowRevision(current, row)
            const prompt = element("div", undefined, "actions")
            prompt.hidden = true
            prompt.append(element("p", `Delete ${KIND_LABELS[kind]} profile ${id}?`))
            const confirmDelete = button("Confirm delete", (): void => {
                if (pending || disposed || readOnly || snapshot !== current || revision === undefined
                    || normalizedId(kind, idInput?.value ?? "") !== id || kindInput?.value !== kind) return
                closeEditor()
                void remove({ kind, id, provider: fixedProvider, revision, confirmed: true })
            })
            const cancelDelete = button("Cancel delete", (): void => { prompt.hidden = true })
            prompt.append(confirmDelete, cancelDelete)
            const deleteButton = button("Delete", (): void => { prompt.hidden = false })
            deleteButton.disabled = transport?.deleteProfile === undefined || revision === undefined
            formActions.append(deleteButton)
            trackControl(deleteButton, editorControls)
            trackControl(confirmDelete, editorControls)
            trackControl(cancelDelete, editorControls)
            fieldset.append(prompt)
        }
        const cancel = guestActions.mountGuestAction(formActions, {
            label: "Cancel",
            variant: "outline",
            onPress: (): void => closeEditor(),
        })
        disposeEditorAction = (): void => cancel.dispose()
        fieldset.append(formActions)
        form.append(fieldset)
        editor.append(form)
        scrubEditor = (): void => {
            for (const field of PROFILE_FIELDS[kind]) {
                const control = controls[field]
                if (control !== undefined) control.input.value = ""
            }
            consent.checked = false
        }
        captureEditor = (): ProfileDraft => {
            const fields = profileDraftFields(PROFILE_FIELDS[kind].flatMap((field) => {
                const control = controls[field]
                return control ? [{ name: field, private: PRIVATE_FIELDS.includes(field), action: control.action.value,
                    value: (): string => control.input.value }] : []
            }))
            return {
                kind, ...(row && fixedProvider ? { row: { id: row.id, provider: fixedProvider, revision: rowRevision(current, row) } } : {}),
                id, provider: fixedProvider, fields,
            }
        }
        if (draft) {
            updateConsent()
            for (const field of PROFILE_FIELDS[kind]) {
                const control = controls[field]
                const saved = draft.fields[field]
                if (!control || !saved) continue
                control.action.value = saved.action
                control.input.disabled = row !== undefined && control.action.value !== "set"
                if (!PRIVATE_FIELDS.includes(field)) control.input.value = saved.value
            }
            setStatus("Non-secret draft restored. Re-enter any secret values.")
        }
        for (const field of PROFILE_FIELDS[kind]) {
            const control = controls[field]
            if (control !== undefined) {
                trackControl(control.action, editorControls)
                trackControl(control.input, editorControls)
            }
        }
        trackControl(consent, editorControls)
        trackControl(submit, editorControls)
        function submitProfile(event: Event): void {
            event.preventDefault()
            if (readOnly) return
            const target = fixedProvider
            const needsConsent = target === "text"
                || (current.providers === undefined && current.plaintextDisposition === "required")
            const consented = needsConsent && consent.checked
            const fields: Partial<Record<FieldName, ProfileFieldOperation>> = {}
            const present: Partial<Record<FieldName, boolean>> = {}
            let changed = false
            let invalidValue = false
            for (const field of PROFILE_FIELDS[kind]) {
                const control = controls[field]
                if (control === undefined) continue
                const operation = control.action.value
                present[field] = presence(row, field)
                if (operation === "set") {
                    const value = control.input.value
                    fields[field] = { op: "set", value }
                    present[field] = true
                    changed = true
                    if (value.trim() === "") invalidValue = true
                    if (field === "port" && (!/^[0-9]+$/.test(value)
                        || Number(value) < 1 || Number(value) > 65535)) invalidValue = true
                } else if (operation === "clear") {
                    fields[field] = { op: "clear" }
                    present[field] = false
                    changed = true
                } else if (row !== undefined) {
                    fields[field] = { op: "keep" }
                }
            }
            scrubEditor?.()
            if (pending || disposed || snapshot !== current) return
            const idPattern = kind === "ssh" ? /^[A-Za-z0-9_-]+$/ : /^[A-Za-z0-9_]+$/
            if (!knownProvider(target) || !available.includes(target) || !idPattern.test(id)
                || !idInput || normalizedId(kind, idInput.value) !== id || kindInput?.value !== kind
                || !changed || invalidValue || !validPresence(kind, present)) {
                setStatus("Check profile ID, field changes, and required fields; entered values were cleared.")
                return
            }
            if (needsConsent && !consented) {
                setStatus("Plaintext consent is required; entered values were cleared.")
                return
            }
            const request: ProfileWrite = {
                kind, id, mode: row === undefined ? "create" : "update",
                revision: row === undefined ? current.revision : rowRevision(current, row),
                provider: target, plaintextConsent: consented, fields,
                ...(row === undefined ? { expectedPolicy: current.policy } : {}),
            }
            closeEditor()
            void write(request)
        }
        submit.addEventListener("click", submitProfile)
        form.addEventListener("submit", submitProfile)
        form.addEventListener("keydown", (event: KeyboardEvent): void => {
            if (event.key !== "Enter" || event.isComposing || !(event.target instanceof HTMLInputElement)
                || (event.target.type !== "text" && event.target.type !== "password" && event.target.type !== "number")) return
            submitProfile(event)
        })
    }

    async function write(request: ProfileWrite): Promise<void> {
        if (disposed || pending || transport === undefined) return
        pending = true
        const token = ++generation
        setStatus("Writing profile.")
        render()
        try {
            const result = await transport.writeProfile(request)
            if (disposed || token !== generation) return
            snapshot = undefined
            if (result.ok) {
                pending = false
                await refresh()
                return
            }
            setStatus(`${issueText(result.issue)} Refresh before writing again.`)
        } catch {
            if (!disposed && token === generation) {
                snapshot = undefined
                setStatus(`${issueText({ code: "failed" })} Refresh before writing again.`)
            }
        } finally {
            if (!disposed && token === generation) {
                pending = false
                render()
            }
        }
    }

    async function remove(request: ProfileDelete): Promise<void> {
        if (disposed || pending || transport?.deleteProfile === undefined) return
        pending = true
        const token = ++generation
        setStatus("Deleting profile.")
        render()
        try {
            const result = await transport.deleteProfile(request)
            if (disposed || token !== generation) return
            snapshot = undefined
            if (result.ok) {
                pending = false
                await refresh()
                return
            }
            setStatus(`${issueText(result.issue)} Refresh before writing again.`)
        } catch {
            if (!disposed && token === generation) {
                snapshot = undefined
                setStatus(`${issueText({ code: "failed" })} Refresh before writing again.`)
            }
        } finally {
            if (!disposed && token === generation) {
                pending = false
                render()
            }
        }
    }

    function dispose(): void {
        if (disposed) return
        toast.clear()
        disposed = true
        generation++
        try {
            closeEditor(true)
        } finally {
            window.removeEventListener("pagehide", dispose)
            root.replaceChildren()
            statusRoot?.replaceChildren()
            createActions.replaceChildren()
        }
    }

    window.addEventListener("pagehide", dispose)
    render()
    if (transport !== undefined) void refresh()
    return Object.assign(dispose, { setReadOnly, refresh, settled })
}
