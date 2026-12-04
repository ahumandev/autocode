import { mountButton } from "@openchamber/sdk/ui"
import type { ButtonProps } from "@openchamber/sdk/ui"

export type GuestActionProps = Omit<ButtonProps, "onClick"> & { onPress: () => void }

export function mountGuestAction(root: Element, props: GuestActionProps): {
    update(next: Partial<Pick<ButtonProps, "disabled" | "loading">>): void
    dispose(): void
} {
    const wrapper = document.createElement("span")
    wrapper.className = "guest-action"
    root.append(wrapper)
    const { onPress, ...buttonProps } = props
    const button = mountButton(wrapper, { ...buttonProps, onClick: onPress })
    return {
        update(next): void {
            button.update(next)
        },
        dispose(): void {
            button.dispose()
            wrapper.remove()
        },
    }
}
