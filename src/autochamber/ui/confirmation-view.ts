export function createConfirmationView(options: {
    idBase: string
    title: string
    description: string
    confirmLabel: string
    cancelLabel: string
}): { section: HTMLElement; confirm: HTMLButtonElement; cancel: HTMLButtonElement } {
    const section = document.createElement("section")
    section.className = "notice stack"
    section.setAttribute("role", "alertdialog")
    section.setAttribute("aria-labelledby", `${options.idBase}-title`)
    section.setAttribute("aria-describedby", `${options.idBase}-description`)
    const title = document.createElement("h2")
    title.id = `${options.idBase}-title`
    title.textContent = options.title
    const description = document.createElement("p")
    description.id = `${options.idBase}-description`
    description.textContent = options.description
    const confirm = document.createElement("button")
    confirm.type = "button"
    confirm.textContent = options.confirmLabel
    const cancel = document.createElement("button")
    cancel.type = "button"
    cancel.textContent = options.cancelLabel
    section.append(title, description, confirm, cancel)
    return { section, confirm, cancel }
}
