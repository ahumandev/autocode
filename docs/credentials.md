# Profile Credentials

AutoCode credential profiles supply SSH, database, and REST credentials. Profiles can be configured in global `autocode.jsonc` or read from supported provider stores.

Guarded CLI and AutoChamber writers support provisioning, subject to provider restrictions below. Windows 11 is the only supported and tested Windows target. Linux native integration remains unverified.

## Setup

Install `@ahumandev/autocode` using the [installation guide](../README.md#installation). The `autocode` executable requires Node >=20.

All provider config branches can contain secrets, including connection strings, authorization values, and SSH key passphrases. Restrict access to `autocode.jsonc` with secure file ACLs. Plaintext may be exposed through source control, backups, logs, or other copies. Never put secrets in command arguments, shell history, logs, or model prompts.

## Identity Check

On Windows, existing native credentials must be accessible under the same account **and logon context** as OpenCode.

1. Check the OpenCode process owner in **Task Manager > Details > User name**, or the service account in **Windows Services > relevant service > Properties > Log On**.
2. Open a terminal in the same account and logon context. A matching username or SID alone does not prove the logon session matches. If unsure, stop and consult the deployment owner.
3. Run `autocode credentials identity` to check the SID. This check does not establish the logon session.

### Terminal Commands

With the installed executable and Node >=20, discover available commands and credential options:

```sh
autocode --help
autocode credentials --help
autocode credentials list
```

CLI provisioning uses guarded writes. Check command help for input options and see [terminal provisioning](#terminal-provisioning) for provider restrictions. Command availability or help text does not establish that provisioning works in a particular environment.

## Global Config

Choose a provider in global `<config-root>/autocode.jsonc`. The config root is `OPENCODE_CONFIG_DIR` if set, otherwise `XDG_CONFIG_HOME/opencode` if set, otherwise `~/.config/opencode`.

Merge the setting into the existing file without removing other settings:

```jsonc
{
  "autocode": {
    "credentials": {
      "provider": "text"
    }
  }
}
```

Choose `windows` for Windows Credential Manager, `text` for unencrypted storage, or `linux` for Linux Secret Service. Fresh installations default to `text`. With `auto`, AutoCode can fall back to plaintext; use an explicit provider if plaintext fallback is unacceptable. Project and worktree provider overrides are ignored.

A valid legacy top-level `credentials` setting is used only when `autocode.credentials` is absent. The nested setting takes precedence; an empty nested section resets to the bundled default. The file is not rewritten automatically. To use the canonical setting, move the legacy policy under `autocode.credentials` and preserve other settings.

Restart OpenCode after changing the provider. Explicit `text`, `windows`, and `linux` selections do not fall back to another provider if a profile is missing or unavailable. Any config branch can contain secrets; restrict file ACLs and keep plaintext out of source control and other untrusted copies.

## Manual provider setup

The examples below show storage for each provider and DB, REST, and SSH profiles. Values and IDs are fictitious; merge relevant config settings into the existing file and restart OpenCode after changing it. See [fields and auth](#fields-and-auth) for supported fields.

Native provider examples illustrate stored fields, not verified native provisioning instructions. See [terminal provisioning](#terminal-provisioning) for guarded CLI writes.

### Text provider

> [!WARNING]
> The `text` provider stores credentials unencrypted. Config values can be exposed through source control, backups, or code running under the same account. Restrict `autocode.jsonc` with secure file ACLs and use plaintext only when its risks are acceptable.

Place all profile fields under `autocode.credentials.text.<kind>.<id>`:

```jsonc
{
  "autocode": {
    "credentials": {
      "provider": "text",
      "text": {
        "db": {
          "DEMO_DB": { "connection": "postgresql://db.example.invalid/app", "username": "example-user", "password": "example-password" }
        },
        "rest": {
          "DEMO_REST": { "authorization": "Bearer example-token" }
        },
        "ssh": {
          "DEMO_SSH": { "host": "ssh.example.invalid", "username": "example-user", "port": "22", "password": "example-password" }
        }
      }
    }
  }
}
```

For an explicitly trusted local experimental PostgreSQL server known not to support TLS, use `sslmode=disable` in the connection string. This disables TLS, exposing credentials and data to network observers. Prefer TLS for remote connections.

Existing profiles in the legacy secure profile store at `<config-root>/credentials/profiles.json` remain readable. Do not edit that store manually or bypass its permissions.

### Windows provider

Place non-username/password profile fields under `autocode.credentials.windows.<kind>.<id>`. Windows native v2 credentials hold `username` and `password` separately from this metadata. For example:

```jsonc
{
  "autocode": {
    "credentials": {
      "provider": "windows",
      "windows": {
        "db": {
          "DEMO_DB": { "connection": "postgresql://db.example.invalid/app" }
        },
        "rest": {
          "DEMO_REST": { "authorization": "Bearer example-token" }
        },
        "ssh": {
          "DEMO_SSH": { "host": "ssh.example.invalid", "port": "22", "keyfile": "C:\\example\\id_ed25519", "keypass": "example-passphrase" }
        }
      }
    }
  }
}
```

For illustration, corresponding native v2 credentials could hold username `example-user` and password `example-password`; these are fictitious values, not provisioning instructions. A REST profile can instead use the native username/password pair without an `authorization` value. Native v2 takes precedence over legacy v1, which remains readable. See [resolution](#resolution) for config precedence.

Windows metadata can itself contain secrets, including connection strings, authorization values, and `keypass`. Restrict the config file with secure ACLs and keep it out of source control and other untrusted copies. Native credentials must be available to the same account and logon context as OpenCode; see [identity check](#identity-check).

Windows writes across config and Credential Manager are guarded but **not atomic**. A partial or unknown outcome requires reconciliation of both stores before retrying. Windows `set --stdin` cannot replace an existing profile. On Windows, AutoChamber writes with provider `auto` are blocked pending collision checks.

### Linux provider

The Linux Secret Service provider stores a full profile, including supported DB, REST, and SSH fields, in Secret Service. No config metadata is required for those fields. Select it in the global config:

```jsonc
{
  "autocode": {
    "credentials": {
      "provider": "linux"
    }
  }
}
```

The following are illustrative full-profile fields, not config entries or native provisioning instructions. Each object represents a separate profile; all values are fictitious:

```jsonc
// DB profile
{ "connection": "postgresql://db.example.invalid/app", "username": "example-user", "password": "example-password" }
```

```jsonc
// REST profile
{ "authorization": "Bearer example-token" }
```

```jsonc
// SSH profile
{ "host": "ssh.example.invalid", "username": "example-user", "port": "22", "password": "example-password" }
```

The Linux writer requires a Linux session bus and an available, unlocked default Secret Service collection. Native integration is unverified; these examples do not create profiles. Explicit `linux` selection has no plaintext fallback.

To read an existing compatible profile, restart OpenCode after changing the provider. OpenCode needs a reachable Secret Service on the current login's filesystem-backed D-Bus session; setting `DBUS_SESSION_BUS_ADDRESS` alone is not sufficient. Run `autocode credentials list` to check availability. Other config branches may still contain secrets, so restrict config ACLs and avoid exposing plaintext through source control or copies.

## Terminal Provisioning

The CLI provides guarded `set` and `import-env` provisioning paths; AutoChamber also provides guarded writes. Cross-store writes are permitted, but Windows updates are not atomic. Reconcile both config and Credential Manager after a partial or unknown outcome before retrying. On Windows, AutoChamber writes with provider `auto` are blocked pending collision checks.

Linux writes require a Linux session bus and an available, unlocked default Secret Service collection. Linux native integration is unverified and explicit `linux` selection has no plaintext fallback.

Profile names use letters, digits, and underscores. Names are trimmed and uppercased. SSH also accepts hyphens and converts them to underscores; database and REST names reject hyphens.

Never put secrets in command arguments, shell history, logs, or model prompts. Do not dump environment variables or ask AI to read credentials.

### Hidden Prompts and Stdin

The CLI supports hidden prompts and trusted stdin input. Check `autocode credentials --help` and the relevant command's help for options. On Windows, `set --stdin` cannot replace an existing profile. Do not put secret values in command arguments or use an untrusted stdin source.

### Import Existing Shell Variables

The CLI provides guarded `import-env` writes. AutoCode does not use inherited environment variables as a credential fallback.

The import option expects the exact name `AUTOCODE_<KIND>_<NORMALIZED_ID>_<FIELD>`, such as `AUTOCODE_SSH_DEMO_HOST`, using uppercase kind and field names:

| Kind | Field suffixes |
| --- | --- |
| `SSH` | `HOST`, `USERNAME`, `PORT`, `KEYFILE`, `AGENT`, `PASSWORD`, `KEYPASS` |
| `DB` | `CONNECTION`, `USERNAME`, `PASSWORD` |
| `REST` | `AUTHORIZATION`, `USERNAME`, `PASSWORD` |

## Fields and Auth

| Kind | Fields | Required |
| --- | --- | --- |
| `ssh` | `host`, `username`, `port`, `keyfile`, `agent`, `password`, `keypass` | Nonblank `host` |
| `db` | `connection`, `username`, `password` | Nonblank `connection` |
| `rest` | `authorization`, `username`, `password` | `authorization`, or both `username` and `password`; empty strings are valid |

SSH defaults to username `root` and port `22` unless supplied. A readable `keyfile` takes precedence over password, then agent; `keypass` is the private-key passphrase.

For REST, an explicit `Authorization` header takes precedence over the profile. Otherwise, `authorization` takes precedence over username and password.

## Resolution

A matching profile in `autocode.credentials.text.<kind>.<id>` takes precedence as a whole profile. Its fields are not merged with a provider's profile. For Windows native credentials, v2 takes precedence over legacy v1; v1 remains readable. The legacy secure profile store also remains readable.

Explicit `text`, `windows`, and `linux` selections do not fall back to another provider when a profile is missing, incomplete, or unavailable.

The `auto` provider can fall back to plaintext. Plaintext credentials are unencrypted and may be accessible to code running under the same account. Choose an explicit provider if that risk is unacceptable.

## Storage Limits

Windows Credential Manager limits stored credentials to **2560 UTF-8 bytes**, including storage overhead. Unicode characters may use more than one byte.

The legacy unencrypted text store has a **1 MiB total limit**. Config profiles are unencrypted; use them only if plaintext storage is acceptable. Profiles are not copied automatically between providers.

Neither provider protects credentials from compromised code running under the same account. Restrict config file ACLs even when using native storage because config metadata can contain secrets.

## Troubleshooting and Support

| Symptom | Check or action |
| --- | --- |
| OpenCode cannot see a Windows profile | Recheck the account and logon context. A matching SID alone is insufficient. |
| `autocode` cannot find Node | Install Node >=20 and check that it is on PATH. |
| Config seems ignored | Check the global `autocode.jsonc`, restart OpenCode, and check [resolution](#resolution) for whole-profile precedence. |
| Environment variables exist but the profile is missing | AutoCode does not use them as a fallback; check the guarded `import-env` path. |
| Selected provider or profile is unavailable | Check the selected provider and profile. Explicit `text`, `windows`, and `linux` selections do not fall back; `auto` can fall back to plaintext. Linux native integration is unverified. |
| Linux write fails | Check the Linux session bus and availability of the unlocked default Secret Service collection. |
| Windows write has a partial or unknown outcome | Reconcile config and Credential Manager before retrying; updates are not atomic. |
| Windows profile is too large | See [storage limits](#storage-limits). Do not switch to plaintext unless its risks are acceptable. |
| Input is rejected | Check the profile name, required fields, options, size limits, and provider restrictions. Windows `set --stdin` cannot replace an existing profile; Windows AutoChamber writes with `auto` are blocked pending collision checks. |

For support, share only the command name, provider, kind, profile name, sanitised error, and identity-check status. Do not share credential values, raw profiles, or environment dumps.
