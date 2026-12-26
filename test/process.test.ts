import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const cp = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
vi.mock("node:child_process", () => cp);

type FakeProc = EventEmitter & { pid: number; stdin: PassThrough; unref: ReturnType<typeof vi.fn> };

function fakeProc(pid: number): FakeProc {
	return Object.assign(new EventEmitter(), { pid, stdin: new PassThrough(), unref: vi.fn() });
}

function lines(stream: PassThrough): unknown[] {
	const chunks: Buffer[] = [];
	let chunk: Buffer | null;
	while ((chunk = stream.read() as Buffer | null) !== null) chunks.push(chunk);
	return Buffer.concat(chunks).toString("utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.resetAllMocks();
});

describe("watchdog lifecycle", () => {
	it("respawns an exited watchdog and re-registers surviving runs", async () => {
		vi.spyOn(process, "kill").mockImplementation(() => {
			throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
		});
		cp.execFile.mockImplementation((_cmd: string, _args: string[], optsOrDone: unknown, maybeDone?: unknown) => {
			const done = (typeof optsOrDone === "function" ? optsOrDone : maybeDone) as (err: null, out: string) => void;
			done(null, "");
		});

		let nextPid = 1000;
		const watchdogs: FakeProc[] = [];
		cp.spawn.mockImplementation((_cmd: string, args: string[]) => {
			const proc = fakeProc(++nextPid);
			if (args.some((arg) => arg.endsWith("watchdog.mjs"))) watchdogs.push(proc);
			return proc;
		});

		const { spawnMonitoredShell } = await import("../src/process.mjs");
		const first = spawnMonitoredShell({ shell: "sh", args: ["-c", "a"], id: "run-1", cwd: "/tmp", log: 1 });
		expect(watchdogs).toHaveLength(1);
		expect(lines(watchdogs[0].stdin)).toEqual([{ pid: first.child.pid, id: "run-1", shell: "sh" }]);

		// Simulate the watchdog dying while run-1 is still active.
		watchdogs[0].emit("exit", 1, null);

		const second = spawnMonitoredShell({ shell: "sh", args: ["-c", "b"], id: "run-2", cwd: "/tmp", log: 1 });
		expect(watchdogs).toHaveLength(2);
		expect(lines(watchdogs[1].stdin)).toEqual([
			{ pid: first.child.pid, id: "run-1", shell: "sh" },
			{ pid: second.child.pid, id: "run-2", shell: "sh" },
		]);

		await first.stop();
		expect(lines(watchdogs[1].stdin)).toEqual([{ pid: first.child.pid }]);
		expect(watchdogs[1].stdin.writableEnded).toBe(false);

		// Stopping twice is a no-op; stopping the last active run closes the watchdog.
		await first.stop();
		await second.stop();
		expect(lines(watchdogs[1].stdin)).toEqual([{ pid: second.child.pid }]);
		expect(watchdogs[1].stdin.writableEnded).toBe(true);

		// Stopping a run after the watchdog has already exited does not throw.
		const third = spawnMonitoredShell({ shell: "sh", args: ["-c", "c"], id: "run-3", cwd: "/tmp", log: 1 });
		expect(watchdogs).toHaveLength(3);
		watchdogs[2].emit("exit", 1, null);
		await expect(third.stop()).resolves.toBeUndefined();
	});
});
