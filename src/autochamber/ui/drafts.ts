import type { ProfileKind, ResolvedProvider } from "./transport.js"

export type SettingsDrafts = Map<string, Map<string, string>>

export interface ProfileDraft {
    kind: ProfileKind
    row?: { id: string; provider: ResolvedProvider; revision?: string }
    id: string
    provider: string
    fields: Record<string, { action: string; value: string }>
}

export type ProfileDrafts = Map<string, ProfileDraft>

export interface DraftControl {
    readonly type: string
    readonly dataset: { readonly draftKey?: string }
    readonly value: string
}

export function isSettingsDraftControl(control: DraftControl): boolean {
    return (control.type === "text" || control.type === "select-one") && control.dataset.draftKey !== undefined
}

export function captureSettingsDraft(
    draft: Map<string, string>, controls: Iterable<DraftControl>, initial: WeakMap<DraftControl, string>,
): void {
    for (const control of controls) {
        if (!isSettingsDraftControl(control)) continue
        const key = control.dataset.draftKey
        if (key !== undefined && initial.has(control) && control.value !== initial.get(control)) draft.set(key, control.value)
    }
}

export function settingDraft(drafts: SettingsDrafts, scopeId: string): Map<string, string> {
    let draft = drafts.get(scopeId)
    if (!draft) {
        draft = new Map()
        drafts.set(scopeId, draft)
    }
    return draft
}

export function profileDraftFields(fields: readonly {
    name: string
    private: boolean
    action: string
    value: () => string
}[]): ProfileDraft["fields"] {
    const result: ProfileDraft["fields"] = {}
    for (const field of fields) {
        if (!field.private) result[field.name] = { action: field.action, value: field.value() }
        else if (field.action === "clear") result[field.name] = { action: "clear", value: "" }
    }
    return result
}
