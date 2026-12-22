import { enumerateAutocodeConfigCandidates, loadAutocodeConfigDetails } from "../../config.js";
import type { CredentialProviderPolicy } from "../../credentials/types.js";
import {
  createCredentialProfileService,
  type CredentialServiceErrorCode,
  type CredentialServiceResult,
} from "../credentials.js";
import { readSettings, settingsScopeId, SettingsError, updateSettings, type SettingsErrorCode } from "../settings.js";
import {
  AutoChamberContextInputError,
  resolveAutoChamberSettingsContext,
  type AutoChamberServiceBootstrap,
} from "./context.js";
import { AutoChamberServiceResponse, type AutoChamberServiceHandlers } from "./server.js";

export type { AutoChamberServiceHandlers } from "./server.js";

const SETTINGS_MESSAGES: Readonly<Record<SettingsErrorCode, string>> = {
  invalid_request: "Invalid settings request.",
  invalid_config: "Invalid settings configuration.",
  conflict: "Settings revision is stale.",
  io_error: "Settings storage is unavailable.",
};

const CREDENTIAL_MESSAGES: Readonly<Record<CredentialServiceErrorCode, string>> = {
  invalid_request: "Invalid credential request.",
  confirmation_required: "Credential deletion confirmation is required.",
  plaintext_confirmation_required: "Plaintext credentials are stored unencrypted; confirmation is required.",
  provider_not_allowed: "Credential provider is not allowed.",
  provider_unavailable: "Credential provider is unavailable.",
  duplicate_profile: "Credential profile already exists.",
  profile_not_found: "Credential profile was not found.",
  profile_shadowed: "Credential profile is shadowed.",
  stale_revision: "Credential profile revision is stale.",
  profile_drift: "Credential profile cannot be safely updated.",
  write_failed: "Credential write failed.",
  partial_write: "Credential mutation may have partially completed. Refresh and verify the profile before retrying.",
  unknown_write: "Credential mutation outcome is unknown. Refresh and verify both stores before retrying.",
  rolled_back: "Credential write failed and the native change was rolled back. Refresh before retrying.",
};

function settingsFailure(error: unknown): AutoChamberServiceResponse {
  const code = error instanceof AutoChamberContextInputError ? "invalid_request"
    : error instanceof SettingsError ? error.code : undefined;
  if (code === undefined || !Object.hasOwn(SETTINGS_MESSAGES, code)) throw error;
  const status = code === "invalid_request" ? 400 : code === "io_error" ? 500 : 409;
  return new AutoChamberServiceResponse(status, { error: { code, message: SETTINGS_MESSAGES[code] } });
}

function credentialFailure(code: CredentialServiceErrorCode): AutoChamberServiceResponse {
  if (!Object.hasOwn(CREDENTIAL_MESSAGES, code)) throw new Error("Unknown credential failure");
  const status = code === "profile_not_found" ? 404
    : code === "write_failed" || code === "partial_write" || code === "unknown_write" || code === "rolled_back" ? 500
    : ["duplicate_profile", "profile_shadowed", "stale_revision", "profile_drift"].includes(code) ? 409 : 400;
  return new AutoChamberServiceResponse(status, { ok: false, error: { code, message: CREDENTIAL_MESSAGES[code] } });
}

function credentialResult<T>(result: CredentialServiceResult<T>): Record<string, unknown> | AutoChamberServiceResponse {
  if (!result.ok) return credentialFailure(result.error.code);
  return { ok: true, data: result.data };
}

function allowedKeys(body: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(body).every((key): boolean => keys.includes(key));
}

export function createAutoChamberServiceHandlers(bootstrap: AutoChamberServiceBootstrap): AutoChamberServiceHandlers {
  const profiles = createCredentialProfileService({
    async loadPolicy(): Promise<CredentialProviderPolicy> {
      const details = await loadAutocodeConfigDetails({});
      if (details.failure !== undefined || details.config === undefined) {
        throw new Error("Credential policy unavailable");
      }
      return details.config.credentials.provider;
    },
  });
  const scopedProfiles = new Map<string, ReturnType<typeof createCredentialProfileService>>();
  async function selectedProfiles(directory: unknown, scopeId: unknown): Promise<ReturnType<typeof createCredentialProfileService>> {
    if (directory !== undefined && (typeof directory !== "string" || directory.length === 0)) throw new AutoChamberContextInputError();
    if (scopeId === undefined && directory === undefined) return profiles;
    if (typeof scopeId !== "string") throw new AutoChamberContextInputError();
    const resolved = await resolveAutoChamberSettingsContext(directory as string | undefined, bootstrap);
    const candidate = scopeId === "$applied" ? undefined : enumerateAutocodeConfigCandidates(resolved.context)
      .find((item): boolean => settingsScopeId(item.path) === scopeId);
    if (scopeId !== "$applied" && (!candidate || (!candidate.roles.includes("global") && !candidate.roles.includes("worktree")))) {
      throw new AutoChamberContextInputError();
    }
    if (candidate?.roles.includes("global")) return profiles;
    const scope = candidate === undefined ? { kind: "applied" as const, ...resolved.context }
      : { kind: "worktree" as const, worktree: candidate.scopeRoot };
    const key = candidate?.path ?? JSON.stringify(["$applied", resolved.context]);
    let service = scopedProfiles.get(key);
    if (!service) {
      if (scopedProfiles.size >= 128) scopedProfiles.clear();
      service = createCredentialProfileService({ scope });
      scopedProfiles.set(key, service);
    }
    return service;
  }
  async function profileMutation(
    body: Record<string, unknown>, keys: readonly string[],
    operation: "createCredentialProfile" | "updateCredentialProfile" | "deleteCredentialProfile",
  ): Promise<Record<string, unknown> | AutoChamberServiceResponse> {
    if (!allowedKeys(body, [...keys, "directory", "scopeId"]) || typeof body.scopeId !== "string") {
      return credentialFailure("invalid_request");
    }
    try {
      const service = await selectedProfiles(body.directory, body.scopeId);
      const { directory: _directory, scopeId: _scopeId, ...input } = body;
      if (operation === "createCredentialProfile") return credentialResult(await service.createCredentialProfile(input));
      if (operation === "updateCredentialProfile") return credentialResult(await service.updateCredentialProfile(input));
      return credentialResult(await service.deleteCredentialProfile(input));
    } catch {
      return credentialFailure("invalid_request");
    }
  }
  return {
    async getSettings(directory?: string): Promise<Record<string, unknown> | AutoChamberServiceResponse> {
      try {
        const resolved = await resolveAutoChamberSettingsContext(directory, bootstrap);
        const snapshot = await readSettings(resolved.context);
        return { ...snapshot, ...(resolved.notice === undefined ? {} : { notice: resolved.notice }) };
      } catch (error: unknown) {
        return settingsFailure(error);
      }
    },
    async patchSettings(body: Record<string, unknown>): Promise<Record<string, unknown> | AutoChamberServiceResponse> {
      try {
        if (!allowedKeys(body, ["directory", "scopeId", "revision", "patches"])
          || (Object.hasOwn(body, "directory") && (typeof body.directory !== "string" || body.directory.length === 0))
          || typeof body.scopeId !== "string" || typeof body.revision !== "string" || !Array.isArray(body.patches)) {
          throw new AutoChamberContextInputError();
        }
        const directory = typeof body.directory === "string" ? body.directory : undefined;
        const resolved = await resolveAutoChamberSettingsContext(directory, bootstrap);
        const snapshot = await updateSettings(resolved.context, {
          scopeId: body.scopeId, revision: body.revision, patches: body.patches,
        });
        return { ...snapshot, ...(resolved.notice === undefined ? {} : { notice: resolved.notice }) };
      } catch (error: unknown) {
        return settingsFailure(error);
      }
    },
    async listProfiles(directory?: string, scopeId?: string): Promise<Record<string, unknown> | AutoChamberServiceResponse> {
      try {
        return credentialResult(await (await selectedProfiles(directory, scopeId)).listCredentialProfiles());
      } catch {
        return credentialFailure("invalid_request");
      }
    },
    async createProfile(body: Record<string, unknown>): Promise<Record<string, unknown> | AutoChamberServiceResponse> {
      return profileMutation(body, ["kind", "id", "provider", "fields", "confirmPlaintext", "expectedPolicy"], "createCredentialProfile");
    },
    async patchProfile(body: Record<string, unknown>): Promise<Record<string, unknown> | AutoChamberServiceResponse> {
      return profileMutation(body, ["kind", "id", "provider", "revision", "confirm", "fields", "confirmPlaintext"], "updateCredentialProfile");
    },
    async deleteProfile(body: Record<string, unknown>): Promise<Record<string, unknown> | AutoChamberServiceResponse> {
      return profileMutation(body, ["kind", "id", "provider", "revision", "confirm"], "deleteCredentialProfile");
    },
  };
}
