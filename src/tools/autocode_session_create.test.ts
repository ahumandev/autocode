import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "@opencode-ai/plugin";
import type { Event, OpencodeClient } from "@opencode-ai/sdk";
import {
	createPendingAgentRestartCoordinator,
	type PendingAgentRestartCoordinator,
} from "../hooks/agent_restart_coordinator";
import { resetRetryCounts } from "../utils/tools";
import { createAutocodeSessionCreateTool } from "./autocode_session_create";
import { createNoopAsk } from "./test_context";

type ParsedToolResult = Record<string, unknown>;
type StringSchema = { safeParse(input: unknown): { success: boolean } };
type CreateTestClient = OpencodeClient & {
	session: {
		get: ReturnType<typeof mock>;
		create: ReturnType<typeof mock>;
		update: ReturnType<typeof mock>;
		delete: ReturnType<typeof mock>;
		promptAsync: ReturnType<typeof mock>;
	};
	_client?: { getConfig(): { baseUrl?: unknown } };
};

const primaryAgents: Array<"assist" | "advise" | "auto" | "design" | "spy"> = [
	"assist",
	"advise",
	"auto",
	"design",
	"spy",
];

describe("autocode_session_create tool", () => {
	let worktree: string;
	let originalConfigDir: string | undefined;

	beforeEach(() => {
		resetRetryCounts();
		worktree = mkdtempSync(join(tmpdir(), "autocode-session-create-"));
		originalConfigDir = process.env.OPENCODE_CONFIG_DIR;
		process.env.OPENCODE_CONFIG_DIR = join(worktree, "config");
		mkdirSync(join(worktree, ".opencode"), { recursive: true });
		writeFileSync(
			join(worktree, ".opencode", "autocode.jsonc"),
			JSON.stringify({
				autocode: {
					tiers: {
						balanced: { model: "anthropic/claude-sonnet-4-5", variant: "high" },
						smart: { model: "openai/gpt-5.5", variant: "thinking" },
					},
				},
			}),
		);
	});

	afterEach(() => {
		resetRetryCounts();
		if (originalConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
		else process.env.OPENCODE_CONFIG_DIR = originalConfigDir;
		rmSync(worktree, { recursive: true, force: true });
	});

	function createToolContext(
		overrides: Partial<ToolContext> = {},
	): ToolContext {
		return {
			sessionID: "source-session",
			messageID: "message-1",
			agent: "assist",
			directory: worktree,
			worktree,
			abort: new AbortController().signal,
			metadata() {},
			ask: createNoopAsk(),
			...overrides,
		};
	}

	function sourceTurnEndedEvent(): Event {
		return {
			type: "session.next.step.ended",
			directory: worktree,
			data: {
				sessionID: "source-session",
				assistantMessageID: "message-1",
				finish: "stop",
			},
		} as unknown as Event;
	}

	function createMockClient(
		options: {
			sourceTitle?: unknown;
			baseUrl?: unknown;
			createResponse?: unknown;
			deleteResponse?: unknown;
		} = {},
	): CreateTestClient {
		const sourceTitle =
			"sourceTitle" in options ? options.sourceTitle : "Source session";
		return {
			session: {
				get: mock(async () => ({ data: { title: sourceTitle } })),
				create: mock(
					async () =>
						options.createResponse ?? { data: { id: "destination/session" } },
				),
				update: mock(async () => ({ data: true })),
				delete: mock(async () => options.deleteResponse ?? { data: true }),
				promptAsync: mock(async () => ({})),
			},
			...(options.baseUrl === undefined
				? {}
				: { _client: { getConfig: () => ({ baseUrl: options.baseUrl }) } }),
		} as unknown as CreateTestClient;
	}

	function parseToolResult(
		result: string | { output: string },
	): ParsedToolResult {
		return JSON.parse(typeof result === "string" ? result : result.output);
	}

	test("schema accepts optional prompt and requires string agent", () => {
		const tool = createAutocodeSessionCreateTool();
		const promptSchema = tool.args.prompt as unknown as StringSchema;
		const agentSchema = tool.args.agent as unknown as StringSchema;

		expect(Object.keys(tool.args)).toEqual(["prompt", "agent"]);
		expect(promptSchema.safeParse(undefined).success).toBe(true);
		expect(promptSchema.safeParse("Continue work").success).toBe(true);
		expect(promptSchema.safeParse(1).success).toBe(false);
		for (const agent of primaryAgents) {
			expect(agentSchema.safeParse(agent).success).toBe(true);
		}
		expect(agentSchema.safeParse(1).success).toBe(false);
	});

	test.each(primaryAgents)(
		"registers supported %s agent without dispatching during tool execution",
		async (agent) => {
			const client = createMockClient();
			const coordinator = createPendingAgentRestartCoordinator();

			const result = parseToolResult(
				await createAutocodeSessionCreateTool(client, coordinator).execute(
					{ prompt: "Continue", agent },
					createToolContext(),
				),
			);

			expect(result).toMatchObject({
				session_id: "destination/session",
				session_title: `Source session (${agent})`,
				message: expect.any(String),
			});
			expect(client.session.update).not.toHaveBeenCalled();
			expect(client.session.promptAsync).not.toHaveBeenCalled();
			expect(coordinator.pendingCount()).toBe(1);
			coordinator.dispose();
		},
	);

	test("archives source then dispatches exact destination prompt once after matching source turn", async () => {
		const calls: string[] = [];
		const client = createMockClient({
			sourceTitle: "Research topic (old status) stale text",
		});
		const coordinator = createPendingAgentRestartCoordinator();
		client.session.create.mockImplementation(async () => {
			calls.push("create");
			return { data: { id: "destination/session" } };
		});
		client.session.update.mockImplementation(async () => {
			calls.push("update");
			return { data: true };
		});
		client.session.promptAsync.mockImplementation(async () => {
			calls.push("promptAsync");
			return {};
		});

		const result = parseToolResult(
			await createAutocodeSessionCreateTool(client, coordinator).execute(
				{ prompt: "Implement exact handoff", agent: "auto" },
				createToolContext(),
			),
		);

		expect(calls).toEqual(["create"]);
		expect(result).toMatchObject({
			session_id: "destination/session",
			session_title: "Research topic (auto)",
			message:
				"Created new session for auto: [Research topic (auto)](http://127.0.0.1:3000?session=destination%2Fsession). Handoff registered.",
		});

		await Promise.all([
			coordinator.handleEvent(sourceTurnEndedEvent()),
			coordinator.handleEvent(sourceTurnEndedEvent()),
		]);

		expect(calls).toEqual(["create", "update", "promptAsync"]);
		expect(client.session.update).toHaveBeenCalledWith({
			path: { id: "source-session" },
			query: { directory: worktree },
			body: {
				title: expect.stringMatching(
					/^Research topic \(\d{4}-\d{2}-\d{2} \d{2}:\d{2}\)$/,
				),
			},
		});
		expect(client.session.promptAsync).toHaveBeenCalledWith({
			path: { id: "destination/session" },
			query: { directory: worktree },
			body: {
				agent: "auto",
				model: {
					providerID: "openai",
					modelID: "gpt-5.5",
					variant: "thinking",
				},
				parts: [{ type: "text", text: "Implement exact handoff" }],
			},
		});
		expect(client.session.promptAsync).toHaveBeenCalledTimes(1);
		coordinator.dispose();
	});

	test("requires an explicit prompt", async () => {
		const client = createMockClient();
		const coordinator = createPendingAgentRestartCoordinator();

		const result = parseToolResult(await createAutocodeSessionCreateTool(client, coordinator).execute(
			{ prompt: "\t ", agent: "assist" },
			createToolContext(),
		));

		expect(result).toEqual({
			failedAction: "autocode_session_create",
			error: "prompt is required.",
			instruction: "Provide a nonempty prompt and retry autocode_session_create.",
		});
		expect(client.session.create).not.toHaveBeenCalled();
		coordinator.dispose();
	});

	test("uses configured create_url for the linked title", async () => {
		writeFileSync(
			join(worktree, ".opencode", "autocode.jsonc"),
			JSON.stringify({
				autocode: {
					tiers: { balanced: { model: "anthropic/claude-sonnet-4-5" } },
					session: { create_url: "https://chamber.example/open?session=" },
				},
			}),
		);
		const client = createMockClient();
		const coordinator = createPendingAgentRestartCoordinator();
		const result = parseToolResult(
			await createAutocodeSessionCreateTool(client, coordinator).execute(
				{ prompt: "Continue", agent: "assist" },
				createToolContext(),
			),
		);
		expect(result).toMatchObject({
			session_id: "destination/session",
			session_title: "Source session (assist)",
			message: "Created new session for assist: [Source session (assist)](https://chamber.example/open?session=destination%2Fsession). Handoff registered.",
		});
		coordinator.dispose();
	});

	test("cleans destination when handoff registration fails", async () => {
		const client = createMockClient();
		const coordinator: PendingAgentRestartCoordinator = {
			register: () => "registered",
			registerHandoff: () => ({
				status: "duplicate",
				error: "A continuation is already pending for this source session.",
				instruction:
					"Wait for pending source-session handoff before requesting another continuation.",
			}),
			async handleEvent(): Promise<void> {},
			dispose(): void {},
			pendingCount: () => 0,
		};

		const result = parseToolResult(
			await createAutocodeSessionCreateTool(client, coordinator).execute(
				{ prompt: "Continue", agent: "assist" },
				createToolContext(),
			),
		);

		expect(result).toMatchObject({
			failedAction: "autocode_session_create",
			error: "A continuation is already pending for this source session.",
		});
		expect(client.session.delete).toHaveBeenCalledWith({
			path: { id: "destination/session" },
			query: { directory: worktree },
		});
		expect(client.session.update).not.toHaveBeenCalled();
		expect(client.session.promptAsync).not.toHaveBeenCalled();
	});

	test("cleans destination when handoff registration throws", async () => {
		const client = createMockClient();
		const coordinator: PendingAgentRestartCoordinator = {
			register: () => "registered",
			registerHandoff: () => {
				throw new Error("registration failed");
			},
			async handleEvent(): Promise<void> {},
			dispose(): void {},
			pendingCount: () => 0,
		};

		const result = parseToolResult(
			await createAutocodeSessionCreateTool(client, coordinator).execute(
				{ prompt: "Continue", agent: "assist" },
				createToolContext(),
			),
		);

		expect(result).toMatchObject({
			failedAction: "autocode_session_create",
			error: "registration failed",
		});
		expect(client.session.delete).toHaveBeenCalledWith({
			path: { id: "destination/session" },
			query: { directory: worktree },
		});
	});

	test("rejects overlapping source and destination without deleting source", async () => {
		const client = createMockClient({
			createResponse: { data: { id: "source-session" } },
		});
		const coordinator = createPendingAgentRestartCoordinator();

		const result = parseToolResult(
			await createAutocodeSessionCreateTool(client, coordinator).execute(
				{ prompt: "Continue", agent: "assist" },
				createToolContext(),
			),
		);

		expect(result).toMatchObject({
			failedAction: "autocode_session_create",
			error: "Source and destination sessions must be distinct.",
		});
		expect(client.session.delete).not.toHaveBeenCalled();
		expect(client.session.update).not.toHaveBeenCalled();
		expect(client.session.promptAsync).not.toHaveBeenCalled();
		coordinator.dispose();
	});

	test("cleans destination when deferred source archive fails", async () => {
		const client = createMockClient();
		const coordinator = createPendingAgentRestartCoordinator();
		client.session.update.mockImplementation(async () => ({
			error: "rename failed",
		}));

		await createAutocodeSessionCreateTool(client, coordinator).execute(
			{ prompt: "Continue", agent: "assist" },
			createToolContext(),
		);
		await coordinator.handleEvent(sourceTurnEndedEvent());

		expect(client.session.delete).toHaveBeenCalledWith({
			path: { id: "destination/session" },
			query: { directory: worktree },
		});
		expect(client.session.promptAsync).not.toHaveBeenCalled();
		coordinator.dispose();
	});

	test("rejects unavailable lifecycle before destination creation", async () => {
		const client = createMockClient();

		const result = parseToolResult(
			await createAutocodeSessionCreateTool(client).execute(
				{ prompt: "Continue", agent: "assist" },
				createToolContext(),
			),
		);

		expect(result).toMatchObject({ failedAction: "autocode_session_create" });
		expect(client.session.create).not.toHaveBeenCalled();
	});
});
