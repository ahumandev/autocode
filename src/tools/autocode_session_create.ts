import { tool } from "@opencode-ai/plugin";
import type { OpencodeClient } from "@opencode-ai/sdk";
import { loadAutocodeConfig } from "@/config";
import type {
	PendingAgentHandoffLifecycleFailure,
	PendingAgentRestartCoordinator,
} from "@/hooks/agent_restart_coordinator";
import {
	createAutocodeSession,
	formatAutocodeSessionTitleForAgent,
	resolveAutocodeAgentSessionSettings,
	validateAutocodeSessionCreateInput,
} from "@/utils/agent_swap";
import { cleanSessionTitleSuffix } from "@/utils/session_title";
import {
	createAbortResponse,
	createRetryResponse,
	flattenError,
} from "@/utils/tools";

function hasNonblankPrompt(
	prompt: string | null | undefined,
): prompt is string {
	return prompt !== undefined && prompt !== null && prompt.trim().length > 0;
}

function getUsableSourceTitle(title: unknown, fallbackTitle: string): string {
	if (typeof title !== "string") {
		return fallbackTitle;
	}

	const cleanedTitle = cleanSessionTitleSuffix(title);
	return cleanedTitle.trim().length > 0 &&
		cleanedTitle.trim().toLowerCase() !== "new session"
		? cleanedTitle
		: fallbackTitle;
}

async function resolveSourceTitle(
	client: OpencodeClient,
	directory: string,
	sessionID: string,
	fallbackTitle: string,
): Promise<string> {
	try {
		const sourceSessionResponse = await client.session.get({
			path: { id: sessionID },
			query: { directory },
		});
		if (sourceSessionResponse.error || !sourceSessionResponse.data) {
			return fallbackTitle;
		}

		return getUsableSourceTitle(
			sourceSessionResponse.data.title,
			fallbackTitle,
		);
	} catch {
		return fallbackTitle;
	}
}

function createSessionMessage(
	title: string,
	sessionID: string,
	agent: string,
	createUrl: string,
): string {
	return `Created new session for ${agent}: [${title}](${createUrl}${encodeURIComponent(sessionID)}). Handoff registered.`;
}

function getResponseError(
	response: unknown,
	missingDataError: string,
): unknown | undefined {
	if (
		response &&
		typeof response === "object" &&
		"error" in response &&
		response.error !== undefined
	) {
		return response.error;
	}

	if (
		!response ||
		typeof response !== "object" ||
		!("data" in response) ||
		response.data === undefined
	) {
		return missingDataError;
	}

	return undefined;
}

async function rollbackDestination(
	client: OpencodeClient,
	directory: string,
	destinationSessionID: string,
): Promise<string | undefined> {
	try {
		// V2 plugin contexts cannot remove sessions, so this V1 rollback reports cleanup failure there.
		const response = await client.session.delete({
			path: { id: destinationSessionID },
			query: { directory },
		});
		const error = getResponseError(
			response,
			"Destination session delete returned no data.",
		);
		if (error !== undefined) {
			return `destination cleanup failed: ${flattenError(error)}`;
		}
		if (response.data !== true) {
			return "destination cleanup failed: Destination session delete returned false.";
		}
	} catch (error) {
		return `destination cleanup failed: ${flattenError(error)}`;
	}

	return undefined;
}

function appendRollbackFailures(
	primaryError: unknown,
	rollbackFailures: Array<string | undefined>,
): string {
	const failures = rollbackFailures.filter(
		(failure): failure is string => failure !== undefined,
	);
	return failures.length === 0
		? flattenError(primaryError)
		: `${flattenError(primaryError)}; rollback: ${failures.join("; ")}`;
}

export function createAutocodeSessionCreateTool(
	client?: OpencodeClient,
	coordinator?: PendingAgentRestartCoordinator,
): ReturnType<typeof tool> {
	return tool({
		description: "Only call when requested by user. On success, include the exact Markdown link from the tool response's `message` in your response; never reconstruct the URL from the session ID or append a path.",
		args: {
			prompt: tool.schema
				.string()
				.optional()
				.describe("Instructions for agent after handoff."),
			agent: tool.schema.string().describe("Agent to run after handoff."),
		},
		async execute(args, context): Promise<string> {
			let prompt: string;
			if (hasNonblankPrompt(args.prompt)) {
				prompt = args.prompt;
			} else {
				if (!client) {
					return createAbortResponse(
						"autocode_session_create",
						"Unable to create session: client is unavailable",
					);
				}
				if (!coordinator) {
					return createAbortResponse(
						"autocode_session_create",
						"Unable to create session: handoff coordinator is unavailable",
					);
				}

				return createRetryResponse(
					"autocode_session_create",
					"prompt is required.",
					"Provide a nonempty prompt and retry autocode_session_create.",
				);
			}

			const validation = validateAutocodeSessionCreateInput(
				prompt,
				args.agent,
			);
			if ("error" in validation) {
				return createRetryResponse(
					"autocode_session_create",
					validation.error,
					validation.instruction ||
						"Provide a nonblank prompt and supported agent.",
				);
			}

			if (!client) {
				return createAbortResponse(
					"autocode_session_create",
					"Unable to create session: client is unavailable",
				);
			}
			if (!coordinator) {
				return createAbortResponse(
					"autocode_session_create",
						"Unable to create session: handoff coordinator is unavailable",
				);
			}
			try {
				const cleanSourceTitle = await resolveSourceTitle(
					client,
					context.directory,
					context.sessionID,
					validation.title,
				);
				const destinationTitle = formatAutocodeSessionTitleForAgent(
					cleanSourceTitle,
					validation.agent,
				);
				const sessionSettings = await resolveAutocodeAgentSessionSettings(
					validation.agent,
					context.worktree,
					context.directory,
				);
				if ("error" in sessionSettings) {
					return createAbortResponse(
						"autocode_session_create",
						sessionSettings.error,
					);
				}
				const { session } = await loadAutocodeConfig(context.worktree, context.directory);

				const createdSession = await createAutocodeSession(
					client,
					context.directory,
					destinationTitle,
					validation.agent,
				);
				if ("error" in createdSession) {
					return createAbortResponse(
						"autocode_session_create",
						createdSession.error,
					);
				}

				const rollbackCreatedDestination = async (): Promise<
					string | undefined
				> =>
					createdSession.sessionID === context.sessionID
						? undefined
						: rollbackDestination(
								client,
								context.directory,
								createdSession.sessionID,
							);
				const reportLifecycleFailure = async (
					failure: PendingAgentHandoffLifecycleFailure,
				): Promise<void> => {
					if (failure.stage === "rename") {
						await rollbackCreatedDestination();
					}
				};
				let registration: ReturnType<
					PendingAgentRestartCoordinator["registerHandoff"]
				>;
				try {
					registration = coordinator.registerHandoff({
						client,
						directory: context.directory,
						source: {
							sessionID: context.sessionID,
							title: cleanSourceTitle,
							messageID: context.messageID,
						},
						destination: {
							sessionID: createdSession.sessionID,
							title: destinationTitle,
							agent: validation.agent,
							prompt: validation.prompt,
							resolvedModel: sessionSettings.resolvedModel,
						},
						abort: context.abort,
						reportLifecycleFailure,
					});
				} catch (error) {
					const cleanupFailure = await rollbackCreatedDestination();
					return createAbortResponse(
						"autocode_session_create",
						appendRollbackFailures(error, [cleanupFailure]),
					);
				}
				if (registration.status !== "registered") {
					const cleanupFailure = await rollbackCreatedDestination();
					return createAbortResponse(
						"autocode_session_create",
						appendRollbackFailures(registration.error, [cleanupFailure]),
						registration.instruction,
					);
				}

				return JSON.stringify({
					session_id: createdSession.sessionID,
					session_title: destinationTitle,
					message: createSessionMessage(
						destinationTitle,
						createdSession.sessionID,
						validation.agent,
						session.create_url,
					),
				});
			} catch (error) {
				return createAbortResponse("autocode_session_create", error);
			}
		},
	});
}
