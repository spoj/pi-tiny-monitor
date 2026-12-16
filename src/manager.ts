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
};

type RunRecord = RunSnapshot & {
	process: ChildProcess;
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

	run(options: { argv: string[]; command: string; cwd: string; stdin?: string; env?: NodeJS.ProcessEnv }): RunSnapshot {
		if (this.shuttingDown) throw new Error("Monitor session has shut down");
		const { argv } = options;
		if (this.runs.size >= MAX_MONITORS) {
			throw new Error(`Maximum of ${MAX_MONITORS} monitors already running`);
		}
		const id = `run-${randomBytes(5).toString("hex")}`;
		const logPath = join(tmpdir(), `pi-${id}.log`);
		const log = openSync(logPath, "wx", 0o600);
		let child: ChildProcess;
		try {
			child = spawn(argv[0], argv.slice(1), {
				cwd: options.cwd,
				env: { ...process.env, ...options.env, [RUN_VARIABLE]: id },
				stdio: [options.stdin === undefined ? "ignore" : "pipe", log, log],
				detached: process.platform !== "win32",
				windowsHide: true,
			});
		} finally {
			closeSync(log);
		}
		// A failed start leaves pid unset and still emits "error", which would crash Pi if unhandled.
		child.on("error", () => {});
		if (child.pid === undefined) {
			rmSync(logPath);
			throw new Error(`Could not start ${argv[0]}`);
		}
		watchProcess(child, id);
		if (options.stdin !== undefined) {
			child.stdin!.on("error", () => {});
			child.stdin!.end(options.stdin);
		}

		const file = openSync(logPath, "r");
		let offset = 0;
		const readOutput = () => {
			const end = fstatSync(file).size;
			if (end < offset) offset = 0;
			const size = end - offset;
			if (size === 0) return;
			const buffer = Buffer.alloc(Math.min(size, 50 * 1024 + 1));
			const length = readSync(file, buffer, 0, buffer.length, offset);
			offset += length;
			run.output.append(buffer.subarray(0, length));
		};
		const run: RunRecord = {
			id, command: options.command, logPath, status: "running", startedAt: Date.now(), process: child,
			outputFile: file, readOutput, outputTimer: setInterval(readOutput, 100),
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
			void this.finish(run, code === 0 ? "completed" : "failed");
		});
		this.runs.set(id, run);
		this.options.onUpdate();
		return this.snapshot(run);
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
			await stopProcessTree(run.process, run.id);
			run.readOutput?.();
			const chunk = run.output.finish();
			run.status = status;
			this.runs.delete(run.id);
			closeSync(run.outputFile);
			if (!this.shuttingDown && (run.status !== "stopped" || chunk?.text)) {
				this.options.onOutput(this.snapshot(run), {
					text: "", startsWithContinuation: false, endsWithPartialLine: false, ...chunk, streamEnded: run.status !== "stopped",
				});
			}
			this.options.onUpdate();
		});
		return run.finishing;
	}

	private snapshot(run: RunRecord): RunSnapshot {
		const { id, command, logPath, status, startedAt, exitCode, signal } = run;
		return { id, command, logPath, status, startedAt, exitCode, signal };
	}
}
