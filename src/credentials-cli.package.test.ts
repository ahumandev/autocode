import { expect, test } from "bun:test"
import { runAutocodeCli, runCredentialsCli } from "./credentials-cli"
import { runAutocodeCli as sharedAutocodeCli, runCredentialsCli as sharedCredentialsCli } from "./plugin"

test("shared plugin entry exports credential CLI functions", (): void => {
    expect(sharedAutocodeCli).toBe(runAutocodeCli)
    expect(sharedCredentialsCli).toBe(runCredentialsCli)
})
