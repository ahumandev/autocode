import type { ProfileRefreshResult } from "./profiles-view.js"

type ProfileRefresh = {
    refresh(): Promise<ProfileRefreshResult>
    settled(): Promise<ProfileRefreshResult>
}

export function createCombinedRefresh(
    current: () => ProfileRefresh, active: () => boolean, profileStatus: (message: string) => void,
    guard?: { begin(): Promise<boolean>; end(): void },
): (refreshSettings: () => Promise<void>) => Promise<void> {
    let pending = false
    return async (refreshSettings): Promise<void> => {
        if (pending || !active()) return
        pending = true
        const previous = current()
        try {
            if (guard && !await guard.begin()) {
                if (active()) profileStatus("Refresh canceled; private profile inputs remain.")
                return
            }
            if (!active()) return
            try { await refreshSettings() } catch {}
            if (!active()) return
            profileStatus("Refreshing profiles.")
            let target = current()
            let result = await (target === previous ? target.refresh() : target.settled())
            while (active() && current() !== target) {
                target = current()
                result = await target.settled()
            }
            if (!active() || result === "stale") return
            profileStatus(result === "success" ? "" : "Profiles could not be refreshed. Check Credentials for details.")
        } catch {
            if (active()) profileStatus("Profiles could not be refreshed. Check Credentials for details.")
        } finally {
            try { guard?.end() } finally { pending = false }
        }
    }
}
