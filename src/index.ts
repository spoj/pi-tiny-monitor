import { delimiter, join } from "node:path";
import type { TextContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
	getAgentDir,
	getShellConfig,
	SHELL_COMMAND_ENV_VAR,
	SettingsManager,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { MonitorManager, type RunHandle, type RunOptions, type RunSnapshot } from "./manager.ts";
import type { LiveChunk } from "./live-output.ts";

export type { RunHandle, RunSnapshot } from "./manager.ts";
export type MonitorRunRequest = RunOptions & {
	onStart(handle: RunHandle): void;
	onError(error: Error): void;
};

const STATUS_KEY = "pi-tiny-monitor";
const RUN_EVENT = "pi-tiny-monitor:run";

const monitorTool = Type.Object({
	command: Type.String({ minLength: 1, description: "Shell command to run in the background" }),
});

const monitorStopTool = Type.Object({
	id: Type.String({ minLength: 1, description: "Running monitor ID" }),
});

function renderStatus(ctx: ExtensionContext, manager: MonitorManager): void {
	const active = manager.list().length;
	ctx.ui.setStatus(STATUS_KEY, active ? `monitors:${active}` : undefined);
}

function liveText(run: RunSnapshot, chunk: LiveChunk & { streamEnded?: boolean }): string {
	const flags = [
		chunk.startsWithContinuation ? "continues previous line" : undefined,
		chunk.endsWithPartialLine ? "last line incomplete" : undefined,
	].filter((flag): flag is string => flag !== undefined);
	if (chunk.suppressed) flags.push(`suppressed: ${chunk.text}`, `log: ${run.logPath}`);
	if (chunk.streamEnded) {
		flags.push(`status: ${run.status}`);
		if (run.exitCode !== undefined) flags.push(`exit code: ${run.exitCode}`);
		if (run.signal !== undefined) flags.push(`signal: ${run.signal}`);
		flags.push(`log: ${run.logPath}`);
	}
	return `[${[run.id, ...flags].join(" · ")}]${chunk.suppressed ? "" : `\n${chunk.text}`}`;
}

export function shellCommand(shell: ReturnType<typeof getShellConfig>, command: string, env: NodeJS.ProcessEnv = {}) {
	const argv = [shell.shell, ...shell.args];
	if (shell.commandTransport === "env") return { argv, env: { ...env, [SHELL_COMMAND_ENV_VAR]: command } };
	if (shell.commandTransport === "stdin") return { argv, env, stdin: command };
	return { argv: [...argv, command], env };
}

function registerTools(pi: ExtensionAPI, manager: MonitorManager): void {
	pi.registerTool({
		name: "monitor",
		label: "Monitor",
		description: "Runs a shell command in the background and returns at once. What the command prints arrives as later messages, followed by its exit status.",
		promptSnippet: "Run a shell command in the background; its output arrives as later messages",
		promptGuidelines: [
			"Call monitor and monitor_stop directly, not from codemode. Use monitor for long-running commands instead of polling. End your turn to wait; blocking calls delay updates.",
		],
		parameters: monitorTool,
		// Updates arrive as later messages, not in the result, so codemode scripts cannot use monitors.
		exposure: "model-only",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { shellPath, shellCommandPrefix: prefix } = pi.getSettings();
			const shell = getShellConfig(shellPath && SettingsManager.inMemory({ shellPath }).getShellPath());
			// Match Pi's bash PATH without importing its private getShellEnv or duplicating Path on Windows.
			const bin = join(getAgentDir(), "bin");
			const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
			const path = process.env[pathKey] ?? "";
			const command = prefix ? `${prefix}\n${params.command}` : params.command;
			// Resolve these per invocation, just like Pi's bash tool, not from an outer Pi's environment.
			const run = manager.run({
				command: params.command,
				cwd: ctx.cwd,
				...shellCommand(shell, command, {
					[pathKey]: path.split(delimiter).includes(bin) ? path : [bin, path].filter(Boolean).join(delimiter),
					PI_SESSION_ID: ctx.sessionManager.getSessionId(),
					PI_SESSION_FILE: ctx.sessionManager.getSessionFile(),
					PI_PROVIDER: ctx.model?.provider,
					PI_MODEL: ctx.model?.id,
					PI_REASONING_LEVEL: ctx.thinkingLevel,
				}),
			});
			return {
				content: [{ type: "text", text: `Started ${run.id}. Its output arrives as later messages, which wake you if you have ended your turn.` }],
				details: undefined,
			};
		},
	});

	pi.registerTool({
		name: "monitor_stop",
		label: "Monitor Stop",
		description: "Stops a running monitor and its processes. No exit status follows.",
		parameters: monitorStopTool,
		exposure: "model-only",
		async execute(_toolCallId, params) {
			await manager.stop(params.id);
			return { content: [{ type: "text", text: "Monitor stopped." }], details: undefined };
		},
	});
}

function handleRunRequest(manager: MonitorManager, data: unknown): void {
	const request = data as Partial<MonitorRunRequest> | undefined;
	if (typeof request?.onError !== "function") return;
	let handle: RunHandle;
	try {
		const { argv, command, cwd, env, onData } = request;
		if (!Array.isArray(argv) || !argv[0] || !argv.every((arg) => typeof arg === "string") ||
			typeof command !== "string" || typeof cwd !== "string" || !cwd || typeof request.onStart !== "function" ||
			(onData !== undefined && typeof onData !== "function")) {
			throw new TypeError("Expected argv with an executable, a command label, cwd, and onStart");
		}
		handle = manager.start({ argv, command, cwd, env, onData });
	} catch (error) {
		request.onError(error instanceof Error ? error : new Error(String(error)));
		return;
	}
	// A caller's onStart exception is not a startup failure and must not invoke onError as well.
	request.onStart(handle);
}

export default function piTinyMonitor(pi: ExtensionAPI): void {
	let manager: MonitorManager | undefined;
	let unsubscribeRun: (() => void) | undefined;
	let pending: TextContent[] | undefined;

	function notify(text: string): void {
		const queued = pending !== undefined;
		pending ??= [];
		// Pi retains this array until message_start; later arrivals join the same queued message.
		pending.push({ type: "text", text });
		if (!queued) {
			pi.sendMessage(
				{ customType: "pi-tiny-monitor", content: pending, display: true },
				{ deliverAs: "steer", triggerTurn: true },
			);
		}
	}

	pi.on("message_start", ({ message }) => {
		if (message.role === "custom" && message.customType === "pi-tiny-monitor" && message.content === pending) {
			pending = undefined;
		}
	});
	pi.on("agent_settled", (_event, ctx) => {
		if (ctx.isIdle()) pending = undefined;
	});

	pi.on("session_start", async (_event, ctx) => {
		const current = new MonitorManager({
			onUpdate: () => renderStatus(ctx, current),
			onOutput: (run, chunk) => notify(liveText(run, chunk)),
		});
		manager = current;
		// Print and JSON modes exit once the agent finishes, which would stop monitors before they report.
		if (ctx.mode !== "print" && ctx.mode !== "json") {
			registerTools(pi, current);
			unsubscribeRun = pi.events.on(RUN_EVENT, (data) => handleRunRequest(current, data));
		}
	});

	// Compaction can summarize away the calls that started monitors, so restate the ones still running.
	// Without triggerTurn, a steer joins the current run or is appended to an idle session without waking it.
	pi.on("session_compact", () => {
		const running = manager?.list() ?? [];
		if (!running.length) return;
		const text = [
			"Monitors still running after compaction:",
			...running.map((run) => `[${run.id} · log: ${run.logPath}]\n${run.command}`),
		].join("\n");
		pi.sendMessage({ customType: "pi-tiny-monitor", content: [{ type: "text", text }], display: true }, { deliverAs: "steer" });
	});

	pi.on("session_shutdown", () => {
		unsubscribeRun?.();
		unsubscribeRun = undefined;
		pending = undefined;
		return manager?.shutdown();
	});

	pi.registerCommand("monitors", {
		description: "List running monitors; /monitors stop picks one to stop",
		handler: async (args, ctx) => {
			const now = Date.now();
			const runs = manager!.list().map((run) => {
				const age = now - run.startedAt;
				return `${run.id} · ${age < 60_000 ? `${Math.round(age / 1000)}s` : `${Math.round(age / 60_000)}m`} · ${run.command.split("\n")[0].slice(0, 80)}`;
			});
			if (!runs.length) return ctx.ui.notify("No monitors running", "info");
			if (args.trim() !== "stop") return ctx.ui.notify(runs.join("\n"), "info");
			const choice = await ctx.ui.select("Stop monitor", runs);
			if (choice) await manager!.stop(choice.slice(0, choice.indexOf(" ")));
		},
	});
}
