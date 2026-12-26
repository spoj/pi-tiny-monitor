import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createAssistantMessageEventStream,
	InMemoryCredentialStore,
	InMemoryModelsStore,
	type AssistantMessage,
	type Context,
} from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import {
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

type ManagerOptions = ConstructorParameters<typeof import("../src/manager.ts").MonitorManager>[0];

const mocks = vi.hoisted(() => {
	const runInfo = {
		id: "run-1",
		command: "printf hello",
		logPath: "/tmp/pi-run-1.log",
		startedAt: 0,
	};
	const runs: Array<typeof runInfo> = [];
	const run = vi.fn((_options: unknown) => runInfo);
	const stop = vi.fn(async (_id: string) => undefined);
	const shutdown = vi.fn(async () => undefined);
	const managers: ManagerOptions[] = [];
	class FakeManager {
		constructor(options: ManagerOptions) { managers.push(options); }
		list() { return runs; }
		run = run;
		stop = stop;
		shutdown = shutdown;
	}
	return { FakeManager, runInfo, runs, run, stop, shutdown, managers };
});

vi.mock("../src/manager.ts", () => ({ MonitorManager: mocks.FakeManager }));

function output(text: string, id = "run-1") {
	mocks.managers.at(-1)!.onOutput({ ...mocks.runInfo, id }, { text, startsWithContinuation: false, endsWithPartialLine: false });
}

const cleanups: Array<() => Promise<void>> = [];

async function setup(mode = "tui") {
	const { default: piTinyMonitor } = await import("../src/index.ts");
	const pi = { registerTool: vi.fn(), registerCommand: vi.fn(), on: vi.fn(), sendMessage: vi.fn(), getSettings: vi.fn(() => ({})) };
	const ctx = {
		mode,
		cwd: "/tmp/parent",
		isIdle: vi.fn(() => true),
		ui: { setStatus: vi.fn(), notify: vi.fn(), select: vi.fn(async (_title: string, items: string[]) => items[0]) },
	};
	piTinyMonitor(pi as never);
	const event = (name: string) => pi.on.mock.calls.find(([type]) => type === name)?.[1];
	await event("session_start")?.({}, ctx);
	cleanups.push(async () => { await event("session_shutdown")?.({}, ctx); });
	const tools = Object.fromEntries(pi.registerTool.mock.calls.map(([tool]) => [tool.name, tool]));
	const deliver = (index = pi.sendMessage.mock.calls.length - 1) => {
		const message = { role: "custom", ...pi.sendMessage.mock.calls[index][0], timestamp: Date.now() };
		event("message_start")({ message }, ctx);
		return { ...message, content: message.content.map((block: { text: string }) => block.text).join("\n") };
	};
	return { pi, ctx, event, tools, deliver };
}

async function setupAgent(...extensionFactories: Array<(pi: ExtensionAPI) => void>) {
	const { default: piTinyMonitor } = await import("../src/index.ts");
	const cwd = mkdtempSync(join(tmpdir(), "pi-tiny-monitor-delivery-"));
	const settingsManager = SettingsManager.inMemory({
		steeringMode: "one-at-a-time",
		compaction: { enabled: false },
		retry: { enabled: false },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [piTinyMonitor, ...extensionFactories],
	});
	await resourceLoader.reload();
	const model = getModel("anthropic", "claude-sonnet-5-5")!;
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, model, modelRuntime, settingsManager, resourceLoader,
		sessionManager: SessionManager.inMemory(cwd), tools: [],
	});
	const errors: unknown[] = [];
	await session.bindExtensions({ mode: "tui", onError: (error) => { errors.push(error); } });
	const requests: Context[] = [];
	const streams: ReturnType<typeof createAssistantMessageEventStream>[] = [];
	const messageStarts: unknown[] = [];
	session.subscribe((event) => {
		if (event.type === "message_start" && event.message.role === "custom") {
			messageStarts.push(structuredClone(event.message));
		}
	});
	const finish = (index: number, stopReason: "stop" | "aborted" | "error" = "stop") => {
		const message: AssistantMessage = {
			role: "assistant", api: model.api, provider: model.provider, model: model.id,
			content: [{ type: "text", text: "response" }], stopReason, timestamp: Date.now(),
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			...(stopReason === "error" ? { errorMessage: "429 Too Many Requests" } : {}),
		};
		if (stopReason === "stop") streams[index].push({ type: "done", reason: "stop", message });
		else streams[index].push({ type: "error", reason: stopReason, error: message });
	};
	session.agent.streamFunction = (_model, context, options) => {
		const index = streams.length;
		requests.push(structuredClone(context));
		const stream = createAssistantMessageEventStream();
		streams.push(stream);
		options?.signal?.addEventListener("abort", () => finish(index, "aborted"), { once: true });
		return stream;
	};
	cleanups.push(async () => {
		await session.abort();
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
		rmSync(cwd, { recursive: true, force: true });
		expect(errors).toEqual([]);
	});
	const start = () => session.sendCustomMessage({ customType: "test", content: "work", display: false }, { triggerTurn: true });
	return { session, requests, streams, messageStarts, start, finish, settingsManager };
}

afterEach(async () => {
	for (const close of cleanups.splice(0)) await close();
	vi.clearAllMocks();
	vi.resetModules();
	mocks.managers.length = 0;
	mocks.runs.length = 0;
});

describe("monitor extension", () => {
	it("registers only the monitor tools and no system prompt hook", async () => {
		const { pi, tools } = await setup();
		expect(Object.keys(tools)).toEqual(["monitor", "monitor_stop"]);
		expect(tools.monitor.parameters.required).toEqual(["command"]);
		expect(tools.monitor_stop.parameters.required).toEqual(["id"]);
		expect([tools.monitor.exposure, tools.monitor_stop.exposure]).toEqual(["model-only", "model-only"]);
		expect(pi.on.mock.calls.map(([name]) => name)).toEqual(["message_start", "agent_settled", "session_start", "session_compact", "session_shutdown"]);
		expect(mocks.managers).toHaveLength(1);
	});

	it("registers no tools in print and JSON modes", async () => {
		for (const mode of ["print", "json"]) expect((await setup(mode)).tools).toEqual({});
	});

	it("shows a footer count only while monitors are active", async () => {
		const { ctx } = await setup();
		mocks.managers[0].onCountChange(2);
		expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("pi-tiny-monitor", "monitors:2");
		mocks.managers[0].onCountChange(0);
		expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("pi-tiny-monitor", undefined);
	});

	it("lists running monitors and stops a picked one", async () => {
		const { pi, ctx } = await setup();
		const { handler } = pi.registerCommand.mock.calls.find(([name]) => name === "monitors")![1];
		await handler("", ctx);
		expect(ctx.ui.notify).toHaveBeenLastCalledWith("No monitors running", "info");
		mocks.runs.push({ ...mocks.runInfo, command: "printf hello\nprintf more", startedAt: Date.now() - 120_000 });
		await handler("", ctx);
		expect(ctx.ui.notify).toHaveBeenLastCalledWith("run-1 · 2m · printf hello", "info");
		await handler("stop", ctx);
		expect(mocks.stop).toHaveBeenCalledWith("run-1");
	});

	it("starts monitors with the current cwd, session, model and thinking level", async () => {
		const { tools } = await setup();
		const result = await tools.monitor.execute("call-1", { command: "printf hello" }, undefined, undefined, {
			cwd: "/tmp/parent",
			sessionManager: { getSessionId: () => "id", getSessionFile: () => "/tmp/s.jsonl" },
			model: { provider: "openai-codex", id: "gpt-6.3-astra" },
			thinkingLevel: "high",
		} as never);
		expect(mocks.run).toHaveBeenCalledOnce();
		expect(mocks.run.mock.calls[0][0]).toMatchObject({
			command: "printf hello", cwd: "/tmp/parent",
			env: {
				PI_SESSION_ID: "id", PI_SESSION_FILE: "/tmp/s.jsonl",
				PI_PROVIDER: "openai-codex", PI_MODEL: "gpt-6.3-astra", PI_REASONING_LEVEL: "high",
			},
		});
		expect(result.content[0].text).toContain("Started run-1.");
	});

	it("uses effective shell settings, including runtime overrides, without rereading the project", async () => {
		const { pi, tools } = await setup();
		const create = vi.spyOn(SettingsManager, "create");
		try {
			pi.getSettings.mockReturnValue({ shellPath: process.execPath, shellCommandPrefix: "prepare" });
			await tools.monitor.execute("call", { command: "run" }, undefined, undefined, {
				cwd: process.cwd(),
				sessionManager: { getSessionId: () => "id", getSessionFile: () => undefined },
			});
			expect(create).not.toHaveBeenCalled();
			expect(mocks.run.mock.calls[0][0]).toMatchObject({
				shell: { shell: process.execPath, args: ["-c"] }, command: "run", prefix: "prepare",
			});
		} finally {
			create.mockRestore();
		}
	});

	it("adds the managed bin only when missing, without changing the parent PATH", async () => {
		const { tools } = await setup();
		const bin = join(getAgentDir(), "bin");
		const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
		try {
			for (const path of ["other", ["first", bin].join(delimiter)]) {
				vi.stubEnv(pathKey, path);
				await tools.monitor.execute("call", { command: "run" }, undefined, undefined, {
					cwd: process.cwd(),
					sessionManager: { getSessionId: () => "id", getSessionFile: () => undefined },
				});
				const expected = path === "other" ? [bin, path].join(delimiter) : path;
				expect(mocks.run.mock.calls.at(-1)![0]).toMatchObject({ env: { [pathKey]: expected } });
				expect(process.env[pathKey]).toBe(path);
			}
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("does not queue a new session's output behind the last session's steering", async () => {
		const { pi, ctx, event, deliver } = await setup();
		output("first");
		await event("session_shutdown")({}, ctx);
		await event("session_start")({}, ctx);
		output("second");
		expect(pi.sendMessage).toHaveBeenCalledTimes(2);
		expect(deliver().content).toBe("[run-1]\nsecond");
	});

	it("stops monitors by ID", async () => {
		const { tools } = await setup();
		const result = await tools.monitor_stop.execute("call-1", { id: "run-1" });
		expect(mocks.stop).toHaveBeenCalledWith("run-1");
		expect(result.content[0].text).toContain("Monitor stopped");
	});

	it("delivers live flags and final log paths", async () => {
		const { pi, deliver } = await setup();
		const options = mocks.managers[0];
		options.onOutput(mocks.runInfo, {
			text: "partial",
			startsWithContinuation: true,
			endsWithPartialLine: true,
		});
		expect(pi.sendMessage).toHaveBeenCalledOnce();
		const liveText = deliver().content;
		expect(liveText).toContain("[run-1 · continues previous line · last line incomplete]");
		expect(liveText).toContain("]\npartial");

		options.onOutput(mocks.runInfo, {
			text: "",
			startsWithContinuation: false,
			endsWithPartialLine: false,
		}, { code: 0, signal: null });
		const finalText = deliver().content;
		expect(finalText).toContain("[run-1 · status: completed · exit code: 0 · log: /tmp/pi-run-1.log]");
		expect(finalText.endsWith("]\n")).toBe(true);
		expect(pi.sendMessage).toHaveBeenCalledTimes(2);
	});

	it("batches ready output into one queued message", async () => {
		const { pi, event, ctx, deliver } = await setup();
		output("first");
		event("message_start")({ message: { role: "user", content: "human steering" } }, ctx);
		event("message_start")({ message: { role: "custom", customType: "other", content: [] } }, ctx);
		output("second", "run-2");

		expect(pi.sendMessage).toHaveBeenCalledOnce();
		expect(pi.sendMessage.mock.calls[0][1]).toEqual({ deliverAs: "steer", triggerTurn: true });
		const batch = deliver();
		expect(batch.content).toBe("[run-1]\nfirst\n[run-2]\nsecond");

		output("later");
		expect(pi.sendMessage).toHaveBeenCalledTimes(2);
		expect(deliver().content).toBe("[run-1]\nlater");
		expect(batch.content).not.toContain("later");
	});

	it("allows new notifications after settling with an undelivered batch", async () => {
		const { pi, event, ctx, deliver } = await setup();
		output("before cancellation");
		event("agent_settled")({}, ctx);
		expect(pi.sendMessage).toHaveBeenCalledOnce();

		output("after cancellation");
		deliver(0);
		output("another result");
		expect(pi.sendMessage).toHaveBeenCalledTimes(2);
		const batch = deliver();
		expect(batch.content).toContain("after cancellation");
		expect(batch.content).toContain("another result");
		expect(batch.content).not.toContain("before cancellation");
	});

	it("keeps batches isolated between sessions", async () => {
		const first = await setup();
		const second = await setup();
		mocks.managers[0].onOutput(mocks.runInfo, { text: "first session", startsWithContinuation: false, endsWithPartialLine: false });
		mocks.managers[1].onOutput(mocks.runInfo, { text: "second session", startsWithContinuation: false, endsWithPartialLine: false });
		expect(first.deliver().content).not.toContain("second session");
		expect(second.deliver().content).not.toContain("first session");
	});

	it("restates running monitors after compaction", async () => {
		const { pi, event, ctx, deliver } = await setup();
		event("session_compact")({}, ctx);
		expect(pi.sendMessage).not.toHaveBeenCalled();

		mocks.runs.push(
			mocks.runInfo,
			{ ...mocks.runInfo, id: "run-3", command: "letmeknow --session happy-wren listen", logPath: "/tmp/pi-run-3.log" },
		);
		event("session_compact")({}, ctx);
		expect(pi.sendMessage).toHaveBeenCalledOnce();
		expect(pi.sendMessage.mock.calls[0][1]).toEqual({ deliverAs: "steer" });
		expect(deliver().content).toBe([
			"Monitors still running after compaction:",
			"[run-1 · log: /tmp/pi-run-1.log]",
			"printf hello",
			"[run-3 · log: /tmp/pi-run-3.log]",
			"letmeknow --session happy-wren listen",
		].join("\n"));
	});

	it("includes the suppression reason once with the log", async () => {
		const { deliver } = await setup();
		mocks.managers[0].onOutput(mocks.runInfo, {
			text: "output limit exceeded",
			startsWithContinuation: false,
			endsWithPartialLine: false,
			suppressed: true,
		});
		const suppressed = deliver().content;
		expect(suppressed.split("output limit exceeded")).toHaveLength(2);
		expect(suppressed).toContain("suppressed:");
		expect(suppressed).toContain("log: /tmp/pi-run-1.log");
	});
});

describe("batched delivery through AgentSession", () => {
	it("delivers all ready updates together without changing human steering", async () => {
		const { session, requests, streams, messageStarts, start, finish } = await setupAgent();
		const active = start();
		await vi.waitFor(() => expect(streams).toHaveLength(1));
		await session.steer("human one");
		for (let i = 0; i < 25; i++) output(`chunk ${i}`, `run-${i % 2}`);
		await session.steer("human two");
		finish(0);
		await vi.waitFor(() => expect(streams).toHaveLength(2));
		expect(JSON.stringify(requests[1])).toContain("human one");
		expect(JSON.stringify(requests[1])).not.toContain("human two");
		expect(JSON.stringify(requests[1])).not.toContain("chunk 0");

		output("review ready");
		finish(1);
		await vi.waitFor(() => expect(streams).toHaveLength(3));
		const delivered = JSON.stringify(requests[2]);
		for (let i = 0; i < 25; i++) expect(delivered).toContain(`chunk ${i}`);
		expect(delivered).toContain("review ready");
		expect(delivered).not.toContain("human two");
		const entries = session.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === "pi-tiny-monitor");
		expect(entries).toHaveLength(1);
		expect(JSON.stringify(entries[0])).toContain("review ready");
		expect(JSON.stringify(messageStarts)).toContain("review ready");
		expect(session.agent.steeringMode).toBe("one-at-a-time");

		finish(2);
		await vi.waitFor(() => expect(streams).toHaveLength(4));
		expect(JSON.stringify(requests[3])).toContain("human two");
		finish(3);
		await active;
		expect(streams).toHaveLength(4);
	});

	it("delivers ready updates with all queued human steering in all mode", async () => {
		const { session, requests, streams, start, finish } = await setupAgent();
		session.setSteeringMode("all");
		const active = start();
		await vi.waitFor(() => expect(streams).toHaveLength(1));
		await session.steer("human one");
		output("chunk");
		await session.steer("human two");
		finish(0);
		await vi.waitFor(() => expect(streams).toHaveLength(2));
		for (const text of ["human one", "chunk", "human two"]) expect(JSON.stringify(requests[1])).toContain(text);

		output("review ready");
		finish(1);
		await vi.waitFor(() => expect(streams).toHaveLength(3));
		expect(JSON.stringify(requests[2])).toContain("review ready");
		finish(2);
		await active;
		expect(streams).toHaveLength(3);
		expect(session.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === "pi-tiny-monitor")).toHaveLength(2);
	});

	it("wakes an idle session once for arrivals before delivery", async () => {
		const { session, requests, streams, finish } = await setupAgent();
		output("output");
		output("review ready");
		await vi.waitFor(() => expect(streams).toHaveLength(1));
		expect(JSON.stringify(requests[0])).toContain("output");
		expect(JSON.stringify(requests[0])).toContain("review ready");
		finish(0);
		await vi.waitFor(() => expect(session.isIdle).toBe(true));
		expect(streams).toHaveLength(1);
	});

	it("does not requeue cancelled output or block later completions", async () => {
		const { session, requests, streams, start, finish } = await setupAgent();
		const active = start();
		await vi.waitFor(() => expect(streams).toHaveLength(1));
		output("cancelled result");
		session.clearQueue();
		await session.abort();
		await active;
		expect(session.isIdle).toBe(true);
		expect(streams).toHaveLength(1);

		output("new result");
		await vi.waitFor(() => expect(streams).toHaveLength(2));
		expect(JSON.stringify(requests[1])).toContain("new result");
		expect(JSON.stringify(requests[1])).not.toContain("cancelled result");
		finish(1);
		await vi.waitFor(() => expect(session.isIdle).toBe(true));
		expect(streams).toHaveLength(2);
	});

	it("appends running monitors after an idle compaction without waking the session", async () => {
		const summarize = (pi: ExtensionAPI) => pi.on("session_before_compact", ({ preparation }) => ({
			compaction: { summary: "summary", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore },
		}));
		const { session, streams, start, finish, settingsManager } = await setupAgent(summarize);
		settingsManager.applyOverrides({ compaction: { keepRecentTokens: 0 } });
		const active = start();
		await vi.waitFor(() => expect(streams).toHaveLength(1));
		finish(0);
		await active;

		mocks.runs.push({ ...mocks.runInfo, command: "letmeknow --session happy-wren listen" });
		await session.compact();
		const entries = session.sessionManager.getBranch();
		expect(entries.at(-2)?.type).toBe("compaction");
		expect(JSON.stringify(entries.at(-1))).toContain("letmeknow --session happy-wren listen");
		expect(session.isIdle).toBe(true);
		expect(streams).toHaveLength(1);
	});

	it("steers running monitors into the current run after a compaction", async () => {
		const { session, requests, streams, start, finish } = await setupAgent();
		mocks.runs.push({ ...mocks.runInfo, command: "letmeknow --session happy-wren listen" });
		const active = start();
		await vi.waitFor(() => expect(streams).toHaveLength(1));
		await session.extensionRunner.emit({ type: "session_compact" } as never);
		finish(0);
		await vi.waitFor(() => expect(streams).toHaveLength(2));
		expect(JSON.stringify(requests[1])).toContain("letmeknow --session happy-wren listen");
		finish(1);
		await active;
		expect(streams).toHaveLength(2);
	});

	it("keeps one pending batch across automatic retries", async () => {
		const { session, requests, streams, start, finish, settingsManager } = await setupAgent();
		settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } });
		const active = start();
		await vi.waitFor(() => expect(streams).toHaveLength(1));
		output("first result");
		finish(0, "error");
		output("second result");
		await vi.waitFor(() => expect(streams).toHaveLength(2));
		expect(JSON.stringify(requests[1])).toContain("first result");
		expect(JSON.stringify(requests[1])).toContain("second result");
		finish(1);
		await active;
		expect(streams).toHaveLength(2);
		expect(session.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === "pi-tiny-monitor")).toHaveLength(1);
	});
});
