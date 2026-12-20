import { randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUN_VARIABLE, stopProcessTree, watchProcess } from "./process.mjs";
import { LiveOutput, type LiveChunk } from "./live-output.ts";

const MAX_MONITORS = 128;

export type RunStatus = "running" | "completed" | "failed" | "stopped";

export type RunSnapshot = {
	id: string;
	command: string;
	logPath: string;
	status: RunStatus;
	startedAt: number;
	exitCode?: number;
	signal?: NodeJS.Signals;
	sessionShutdown?: true;
};

export type RunHandle = {
	id: string;
	stop(): Promise<void>;
	done: Promise<RunSnapshot>;
};

export type RunOptions = {
	argv: string[]; command: string; cwd: string; env?: NodeJS.ProcessEnv;
	onData?: (data: Buffer) => void;
};
type SpawnOptions = RunOptions & { stdin?: string };

type RunRecord = RunSnapshot & {
	process: ChildProcess;
	windowsShell?: string;
	done: Promise<RunSnapshot>;
	resolveDone: (snapshot: RunSnapshot) => void;
	output: LiveOutput;
	outputFile: number;
	outputTimer: NodeJS.Timeout;
	readOutput?: () => void;
	finishing?: Promise<void>;
};

type ManagerOptions = {
	onUpdate: () => void;
	onOutput: (run: RunSnapshot, chunk: LiveChunk & { streamEnded?: boolean }) => void;
};

export class MonitorManager {
	// Running runs only; a run leaves when it finishes.
	private readonly runs = new Map<string, RunRecord>();
	private readonly options: ManagerOptions;
	private shuttingDown = false;

	constructor(options: ManagerOptions) {
		this.options = options;
	}

	list(): RunSnapshot[] {
		return Array.from(this.runs.values(), (run) => this.snapshot(run));
	}

	run(options: SpawnOptions): RunSnapshot {
		// The model tool passes its resolved shell, which the watchdog can use to find MSYS descendants.
		return this.snapshot(this.startRun(options, options.argv[0]));
	}

	start(options: RunOptions): RunHandle {
		const run = this.startRun(options);
		return {
			id: run.id,
			done: run.done,
			stop: async () => {
				if (this.runs.get(run.id) === run) await this.finish(run, "stopped");
			},
		};
	}

	private startRun(options: SpawnOptions, windowsShell?: string): RunRecord {
		if (this.shuttingDown) throw new Error("Monitor session has shut down");
		const { argv } = options;
		if (this.runs.size >= MAX_MONITORS) {
			throw new Error(`Maximum of ${MAX_MONITORS} monitors already running`);
		}
		const id = `run-${randomBytes(5).toString("hex")}`;
		const logPath = join(tmpdir(), `pi-${id}.log`);
		const log = openSync(logPath, "wx", 0o600);
		let file: number | undefined;
		let child: ChildProcess;
		try {
			file = openSync(logPath, "r");
			child = spawn(argv[0], argv.slice(1), {
				cwd: options.cwd,
				env: { ...process.env, ...options.env, [RUN_VARIABLE]: id },
				stdio: [options.stdin === undefined ? "ignore" : "pipe", log, log],
				detached: process.platform !== "win32",
				windowsHide: true,
			});
			// A failed start leaves pid unset and still emits "error", which would crash Pi if unhandled.
			child.on("error", () => {});
			if (child.pid === undefined) throw new Error(`Could not start ${argv[0]}`);
		} catch (error) {
			if (file !== undefined) closeSync(file);
			closeSync(log);
			rmSync(logPath, { force: true });
			throw error;
		}
		closeSync(log);
		watchProcess(child, id, windowsShell);
		if (options.stdin !== undefined) {
			child.stdin!.on("error", () => {});
			child.stdin!.end(options.stdin);
		}

		const outputFile = file;
		let offset = 0;
		const readOutput = () => {
			const end = fstatSync(outputFile).size;
			if (end < offset) offset = 0;
			const size = end - offset;
			if (size === 0) return;
			do {
				const buffer = Buffer.alloc(Math.min(end - offset, 50 * 1024 + 1));
				const length = readSync(outputFile, buffer, 0, buffer.length, offset);
				if (!length) break;
				offset += length;
				const data = buffer.subarray(0, length);
				if (!options.onData) return run.output.append(data);
				if (!this.shuttingDown) {
					try { options.onData(data); }
					catch (error) { console.error(`Monitor ${id} output handler failed:`, error); }
				}
			} while (offset < end && run.finishing);
		};
		let resolveDone!: RunRecord["resolveDone"];
		const done = new Promise<RunSnapshot>((resolve) => { resolveDone = resolve; });
		const run: RunRecord = {
			id, command: options.command, logPath, status: "running", startedAt: Date.now(), process: child, windowsShell,
			done, resolveDone, outputFile, readOutput, outputTimer: setInterval(readOutput, 100),
			output: new LiveOutput((chunk) => {
				if (chunk.suppressed) {
					clearInterval(run.outputTimer);
					run.readOutput = undefined;
				}
				if (!this.shuttingDown) this.options.onOutput(this.snapshot(run), chunk);
			}),
		};
		child.once("exit", (code, signal) => {
			if (run.finishing) return;
			run.exitCode = code ?? undefined;
			run.signal = signal ?? undefined;
			void this.finish(run, code === 0 ? "completed" : "failed").catch((error) => console.error(`Monitor ${id} cleanup failed:`, error));
		});
		this.runs.set(id, run);
		this.options.onUpdate();
		return run;
	}

	async stop(id: string): Promise<void> {
		const run = this.runs.get(id);
		if (!run) throw new Error(`${id} is not running`);
		await this.finish(run, "stopped");
	}

	async shutdown(): Promise<void> {
		this.shuttingDown = true;
		await Promise.all(Array.from(this.runs.values(), (run) => this.finish(run, "stopped")));
	}

	private finish(run: RunRecord, status: RunStatus): Promise<void> {
		if (run.finishing) return run.finishing;
		clearInterval(run.outputTimer);
		run.finishing = Promise.resolve().then(async () => {
			try {
				await stopProcessTree(run.process, run.id, run.windowsShell);
				run.readOutput?.();
			} finally {
				let chunk: LiveChunk | undefined;
				try {
					chunk = run.output.finish();
				} finally {
					run.status = status;
					this.runs.delete(run.id);
					const final = this.snapshot(run);
					if (this.shuttingDown) final.sessionShutdown = true;
					run.resolveDone(final);
					closeSync(run.outputFile);
				}
				if (!this.shuttingDown && (status !== "stopped" || chunk?.text)) {
					this.options.onOutput(this.snapshot(run), {
						text: "", startsWithContinuation: false, endsWithPartialLine: false, ...chunk, streamEnded: status !== "stopped",
					});
				}
				this.options.onUpdate();
			}
		});
		return run.finishing;
	}

	private snapshot(run: RunRecord): RunSnapshot {
		const { id, command, logPath, status, startedAt, exitCode, signal } = run;
		return { id, command, logPath, status, startedAt, exitCode, signal };
	}
}
