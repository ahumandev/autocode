export function mountTabs(tabs: readonly HTMLButtonElement[], panels: readonly HTMLElement[]): void {
    function select(index: number, focus: boolean): void {
        tabs.forEach((tab, position): void => {
            const selected = position === index
            tab.setAttribute("aria-selected", String(selected))
            tab.tabIndex = selected ? 0 : -1
            panels[position].hidden = !selected
        })
        if (focus) tabs[index].focus()
    }

    tabs.forEach((tab, index): void => {
        tab.addEventListener("click", (): void => select(index, false))
        tab.addEventListener("keydown", (event: KeyboardEvent): void => {
            let next: number
            if (event.key === "ArrowRight") next = (index + 1) % tabs.length
            else if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length
            else if (event.key === "Home") next = 0
            else if (event.key === "End") next = tabs.length - 1
            else return
            event.preventDefault()
            select(next, true)
        })
    })
}
