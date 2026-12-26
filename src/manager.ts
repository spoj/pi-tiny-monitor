import { randomBytes } from "node:crypto";
import { closeSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SHELL_COMMAND_ENV_VAR, type getShellConfig } from "@earendil-works/pi-coding-agent";
import { spawnMonitoredShell } from "./process.mjs";
import { LiveOutput, type LiveChunk } from "./live-output.ts";

const MAX_MONITORS = 128;

type RunInfo = Readonly<{ id: string; command: string; logPath: string; startedAt: number }>;
type Exit = { code: number | null; signal: NodeJS.Signals | null };

type ShellCommand = {
	command: string;
	cwd: string;
	shell: ReturnType<typeof getShellConfig>;
	prefix?: string;
	env?: NodeJS.ProcessEnv;
};

type ManagerOptions = {
	onCountChange: (active: number) => void;
	onOutput: (run: RunInfo, chunk: LiveChunk, exit?: Exit) => void;
};

export class MonitorManager {
	private readonly runs = new Map<string, { info: RunInfo; stop: () => Promise<void> }>();
	private readonly options: ManagerOptions;
	private shuttingDown = false;

	constructor(options: ManagerOptions) {
		this.options = options;
	}

	list(): RunInfo[] {
		return Array.from(this.runs.values(), ({ info }) => info);
	}

	run({ command, cwd, shell, prefix, env }: ShellCommand): RunInfo {
		if (this.shuttingDown) throw new Error("Monitor session has shut down");
		if (this.runs.size >= MAX_MONITORS) throw new Error(`Maximum of ${MAX_MONITORS} monitors already running`);

		const script = prefix ? `${prefix}\n${command}` : command;
		const args = [...shell.args];
		let stdin: string | undefined;
		if (shell.commandTransport === "env") env = { ...env, [SHELL_COMMAND_ENV_VAR]: script };
		else if (shell.commandTransport === "stdin") stdin = script;
		else args.push(script);

		const id = `run-${randomBytes(5).toString("hex")}`;
		const logPath = join(tmpdir(), `pi-${id}.log`);
		const log = openSync(logPath, "wx", 0o600);
		let outputFile: number | undefined;
		let watched: ReturnType<typeof spawnMonitoredShell>;
		try {
			outputFile = openSync(logPath, "r");
			watched = spawnMonitoredShell({ shell: shell.shell, args, id, cwd, env, stdin, log });
		} catch (error) {
			if (outputFile !== undefined) closeSync(outputFile);
			closeSync(log);
			rmSync(logPath, { force: true });
			throw error;
		}
		closeSync(log);

		const info = { id, command, logPath, startedAt: Date.now() };
		const drain = LiveOutput.follow(outputFile, (chunk) => {
			if (!this.shuttingDown) this.options.onOutput(info, chunk);
		});

		let finishing: Promise<void> | undefined;
		const finish = (exit?: Exit) => finishing ??= watched.stop().finally(() => {
			this.runs.delete(id);
			const chunk = drain();
			if (!this.shuttingDown && (exit || chunk?.text)) {
				this.options.onOutput(info, chunk ?? { text: "", startsWithContinuation: false, endsWithPartialLine: false }, exit);
			}
			this.options.onCountChange(this.runs.size);
		});
		watched.child.once("exit", (code, signal) => {
			if (finishing) return;
			void finish({ code, signal }).catch((error) => console.error(`Monitor ${id} cleanup failed:`, error));
		});
		this.runs.set(id, { info, stop: finish });
		this.options.onCountChange(this.runs.size);
		return info;
	}

	async stop(id: string): Promise<void> {
		const run = this.runs.get(id);
		if (!run) throw new Error(`${id} is not running`);
		await run.stop();
	}

	async shutdown(): Promise<void> {
		this.shuttingDown = true;
		await Promise.all(Array.from(this.runs.values(), (run) => run.stop()));
	}
}
