import { afterEach, describe, expect, spyOn, test } from "bun:test"
import * as sdkUi from "@openchamber/sdk/ui"
import { mountGuestAction } from "./guest-actions.js"
import type { ButtonProps } from "@openchamber/sdk/ui"

class FakeElement {
    className = ""
    children: FakeElement[] = []
    parent: FakeElement | undefined

    append(child: FakeElement): void {
        child.parent = this
        this.children.push(child)
    }

    remove(): void {
        if (this.parent) this.parent.children = this.parent.children.filter((child): boolean => child !== this)
        this.parent = undefined
    }
}

describe("guest actions", () => {
    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document")

    afterEach(() => {
        if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument)
        else Reflect.deleteProperty(globalThis, "document")
    })

    test("forwards button props, callback and lifecycle to the SDK", () => {
        Object.defineProperty(globalThis, "document", {
            configurable: true,
            value: { createElement: (): FakeElement => new FakeElement() },
        })
        const initial: ButtonProps[] = []
        let presses = 0
        const updates: Partial<ButtonProps>[] = []
        let disposals = 0
        const mount = spyOn(sdkUi, "mountButton").mockImplementation((_root, props) => {
            initial.push(props)
            return {
                update(next): void { updates.push(next) },
                dispose(): void { disposals++ },
            }
        })
        try {
            const root = new FakeElement()
            const action = mountGuestAction(root as unknown as Element, {
                label: "Refresh", variant: "outline", disabled: true, onPress: (): void => { presses++ },
            })
            expect(root.children[0]?.className).toBe("guest-action")
            expect(initial[0]).toMatchObject({ label: "Refresh", variant: "outline", disabled: true })
            initial[0]?.onClick()
            expect(presses).toBe(1)
            action.update({ disabled: false, loading: true })
            expect(updates).toEqual([{ disabled: false, loading: true }])
            action.dispose()
            expect(disposals).toBe(1)
            expect(root.children).toHaveLength(0)
        } finally {
            mount.mockRestore()
        }
    })
})
