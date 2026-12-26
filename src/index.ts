import { delimiter, join } from "node:path";
import type { TextContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
	getAgentDir,
	getShellConfig,
	SettingsManager,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { MonitorManager } from "./manager.ts";

const MONITOR = "pi-tiny-monitor";

function registerTools(pi: ExtensionAPI, manager: MonitorManager): void {
	pi.registerTool({
		name: "monitor",
		label: "Monitor",
		description: "Runs a shell command in the background and returns at once. What the command prints arrives as later messages, followed by its exit status.",
		promptSnippet: "Run a shell command in the background; its output arrives as later messages",
		promptGuidelines: [
			"Call monitor and monitor_stop directly, not from codemode. Use monitor for long-running commands instead of polling. End your turn to wait; blocking calls delay updates.",
		],
		parameters: Type.Object({ command: Type.String({ minLength: 1, description: "Shell command to run in the background" }) }),
		// Updates arrive as later messages, not in the result, so codemode scripts cannot use monitors.
		exposure: "model-only",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { shellPath, shellCommandPrefix: prefix } = pi.getSettings();
			const shell = getShellConfig(shellPath && SettingsManager.inMemory({ shellPath }).getShellPath());
			// Match Pi's bash PATH without importing its private getShellEnv or duplicating Path on Windows.
			const bin = join(getAgentDir(), "bin");
			const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
			const path = process.env[pathKey] ?? "";
			// Resolve these per invocation, just like Pi's bash tool, not from an outer Pi's environment.
			const run = manager.run({
				command: params.command,
				cwd: ctx.cwd,
				shell,
				prefix,
				env: {
					[pathKey]: path.split(delimiter).includes(bin) ? path : [bin, path].filter(Boolean).join(delimiter),
					PI_SESSION_ID: ctx.sessionManager.getSessionId(),
					PI_SESSION_FILE: ctx.sessionManager.getSessionFile(),
					PI_PROVIDER: ctx.model?.provider,
					PI_MODEL: ctx.model?.id,
					PI_REASONING_LEVEL: ctx.thinkingLevel,
				},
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
		parameters: Type.Object({ id: Type.String({ minLength: 1, description: "Running monitor ID" }) }),
		exposure: "model-only",
		async execute(_toolCallId, params) {
			await manager.stop(params.id);
			return { content: [{ type: "text", text: "Monitor stopped." }], details: undefined };
		},
	});
}

export default function piTinyMonitor(pi: ExtensionAPI): void {
	let manager: MonitorManager | undefined;
	let pending: TextContent[] | undefined;

	function notify(text: string): void {
		const queued = pending !== undefined;
		pending ??= [];
		// Pi retains this array until message_start; later arrivals join the same queued message.
		pending.push({ type: "text", text });
		if (!queued) {
			pi.sendMessage(
				{ customType: MONITOR, content: pending, display: true },
				{ deliverAs: "steer", triggerTurn: true },
			);
		}
	}

	pi.on("message_start", ({ message }) => {
		if (message.role === "custom" && message.customType === MONITOR && message.content === pending) {
			pending = undefined;
		}
	});
	pi.on("agent_settled", (_event, ctx) => {
		if (ctx.isIdle()) pending = undefined;
	});

	pi.on("session_start", (_event, ctx) => {
		// Print and JSON modes exit once the agent finishes, before monitors could report.
		if (ctx.mode === "print" || ctx.mode === "json") return;
		manager = new MonitorManager({
			onCountChange: (active) => ctx.ui.setStatus(MONITOR, active ? `monitors:${active}` : undefined),
			onOutput: (run, chunk, exit) => {
				const flags = [run.id];
				if (chunk.startsWithContinuation) flags.push("continues previous line");
				if (chunk.endsWithPartialLine) flags.push("last line incomplete");
				if (chunk.suppressed) flags.push(`suppressed: ${chunk.text}`, `log: ${run.logPath}`);
				if (exit) {
					flags.push(`status: ${exit.code === 0 ? "completed" : "failed"}`);
					if (exit.code !== null) flags.push(`exit code: ${exit.code}`);
					if (exit.signal !== null) flags.push(`signal: ${exit.signal}`);
					flags.push(`log: ${run.logPath}`);
				}
				notify(`[${flags.join(" · ")}]${chunk.suppressed ? "" : `\n${chunk.text}`}`);
			},
		});
		registerTools(pi, manager);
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
		pi.sendMessage({ customType: MONITOR, content: [{ type: "text", text }], display: true }, { deliverAs: "steer" });
	});

	pi.on("session_shutdown", () => {
		pending = undefined;
		const current = manager;
		manager = undefined;
		return current?.shutdown();
	});

	pi.registerCommand("monitors", {
		description: "List running monitors; /monitors stop picks one to stop",
		handler: async (args, ctx) => {
			const current = manager;
			const runs = current?.list();
			if (!runs?.length) return ctx.ui.notify("No monitors running", "info");
			const now = Date.now();
			const choices = runs.map((run) => {
				const age = now - run.startedAt;
				return `${run.id} · ${age < 60_000 ? `${Math.round(age / 1000)}s` : `${Math.round(age / 60_000)}m`} · ${run.command.split("\n")[0].slice(0, 80)}`;
			});
			if (args.trim() !== "stop") return ctx.ui.notify(choices.join("\n"), "info");
			const choice = await ctx.ui.select("Stop monitor", choices);
			const picked = choice && runs[choices.indexOf(choice)];
			if (picked) await current?.stop(picked.id);
		},
	});
}
