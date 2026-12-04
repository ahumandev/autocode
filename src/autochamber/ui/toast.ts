const TOAST_DURATION_MS = 4000

export function createToast(): { show(text: string): void; clear(): void } {
    const notifications = new Map<HTMLElement, ReturnType<typeof setTimeout>>()

    function clear(): void {
        for (const [node, timer] of notifications) {
            try { clearTimeout(timer) } catch {}
            try { node.remove() } catch {}
        }
        notifications.clear()
    }

    function show(text: string): void {
        try {
            const region = document.getElementById("toast-region")
            if (!region) return
            const node = document.createElement("div")
            node.className = "toast"
            node.textContent = text
            const timer = setTimeout((): void => {
                notifications.delete(node)
                try { node.remove() } catch {}
            }, TOAST_DURATION_MS)
            notifications.set(node, timer)
            region.append(node)
        } catch {
            clear()
        }
    }

    return { show, clear }
}
