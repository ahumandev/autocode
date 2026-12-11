export const PANEL_NARROW_QUERY = "(max-width: 48rem)"

export interface PanelNavigationElements {
    shell: HTMLElement
    menu: HTMLElement
    detail: HTMLElement
    back: HTMLButtonElement
    title: HTMLElement
    pages: readonly { button: HTMLButtonElement; panel: HTMLElement }[]
}

export function mountPanelNavigation(elements: PanelNavigationElements, media: MediaQueryList): () => void {
    const { shell, menu, detail, back, title, pages } = elements
    if (pages.length === 0) return (): void => {}

    let selected = 0
    let narrowStage: "menu" | "detail" = "menu"

    function render(): void {
        shell.dataset.layout = media.matches ? "narrow" : "wide"
        menu.hidden = media.matches && narrowStage === "detail"
        detail.hidden = media.matches && narrowStage === "menu"
        back.hidden = !media.matches || narrowStage !== "detail"
        pages.forEach((page, index): void => {
            if (index === selected) page.button.setAttribute("aria-current", "page")
            else page.button.removeAttribute("aria-current")
            page.panel.hidden = index !== selected
        })
        const label = pages[selected].button.cloneNode(true) as HTMLButtonElement
        label.querySelectorAll('[aria-hidden="true"]').forEach((icon): void => icon.remove())
        title.textContent = label.textContent?.trim() ?? ""
    }

    function select(index: number): void {
        const active = shell.ownerDocument.activeElement
        const rescueFocus = !media.matches && index !== selected && pages[selected].panel.contains(active)
        selected = index
        if (media.matches) narrowStage = "detail"
        render()
        if (media.matches) title.focus()
        else if (rescueFocus) pages[index].button.focus()
    }

    function moveFocus(event: KeyboardEvent, index: number): void {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        let next: number
        if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (index + pages.length - 1) % pages.length
        else if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (index + 1) % pages.length
        else if (event.key === "Home") next = 0
        else if (event.key === "End") next = pages.length - 1
        else return
        event.preventDefault()
        pages[next].button.focus()
    }

    const listeners = pages.map((page, index): { click: () => void; keydown: (event: KeyboardEvent) => void } => {
        const click = (): void => select(index)
        const keydown = (event: KeyboardEvent): void => moveFocus(event, index)
        page.button.addEventListener("click", click)
        page.button.addEventListener("keydown", keydown)
        return { click, keydown }
    })
    const goBack = (): void => {
        narrowStage = "menu"
        render()
        pages[selected].button.focus()
    }
    const changeLayout = (): void => {
        const active = shell.ownerDocument.activeElement
        if (media.matches) {
            if (detail.contains(active)) narrowStage = "detail"
            else if (menu.contains(active)) narrowStage = "menu"
        }
        render()
        if (!media.matches && active === back) title.focus()
    }
    back.addEventListener("click", goBack)
    media.addEventListener("change", changeLayout)
    render()

    return (): void => {
        pages.forEach((page, index): void => {
            page.button.removeEventListener("click", listeners[index].click)
            page.button.removeEventListener("keydown", listeners[index].keydown)
        })
        back.removeEventListener("click", goBack)
        media.removeEventListener("change", changeLayout)
    }
}
