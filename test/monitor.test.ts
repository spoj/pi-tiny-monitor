import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from "@earendil-works/pi-coding-agent";
import { shellCommand } from "../src/index.ts";
import { MonitorManager, type RunSnapshot } from "../src/manager.ts";

type CapturedOutput = {
	run: RunSnapshot;
	chunk: {
		text: string;
		startsWithContinuation: boolean;
		endsWithPartialLine: boolean;
		suppressed?: boolean;
		streamEnded?: boolean;
	};
};

type Harness = {
	directory: string;
	manager: MonitorManager;
	outputs: CapturedOutput[];
	logs: Set<string>;
};

const harnesses: Harness[] = [];

function createHarness(): Harness {
	const directory = mkdtempSync(join(tmpdir(), "pi-tiny-monitor-run-"));
	const outputs: CapturedOutput[] = [];
	const logs = new Set<string>();
	const manager = new MonitorManager({
		// The manager forgets finished runs, so note each log while its run is listed.
		onUpdate: () => { for (const run of manager.list()) logs.add(run.logPath); },
		onOutput: (run, chunk) => outputs.push({ run, chunk }),
	});
	const harness = { directory, manager, outputs, logs };
	harnesses.push(harness);
	return harness;
}

let scripts = 0;

function start(harness: Harness, source: string, stdin?: string): RunSnapshot {
	// A script file keeps large sources off the command line, which Windows caps at 32,767 characters.
	const script = join(harness.directory, `script-${scripts++}.cjs`);
	writeFileSync(script, source);
	return harness.manager.run({ argv: [process.execPath, script], command: script, cwd: harness.directory, stdin });
}

function outputsFor(outputs: CapturedOutput[], id: string): CapturedOutput[] {
	return outputs.filter(({ run }) => run.id === id);
}

async function waitFor(condition: () => boolean, timeout = 5_000): Promise<void> {
	const deadline = Date.now() + timeout;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

async function finish(harness: Harness, id: string, timeout = 5_000): Promise<RunSnapshot> {
	const ended = () => outputsFor(harness.outputs, id).find(({ chunk }) => chunk.streamEnded === true);
	await waitFor(() => ended() !== undefined, timeout);
	return ended()!.run;
}

async function expectNoFile(path: string, duration = 2_200): Promise<void> {
	const deadline = Date.now() + duration;
	while (Date.now() < deadline) {
		expect(existsSync(path)).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	expect(existsSync(path)).toBe(false);
}

afterEach(async () => {
	for (const harness of harnesses.splice(0)) {
		await harness.manager.shutdown();
		for (const log of harness.logs) rmSync(log, { force: true });
		rmSync(harness.directory, { recursive: true, force: true });
	}
});

describe("monitor runs", () => {
	it("keeps one exact log of stdout and stderr and streams both", async () => {
		const harness = createHarness();
		const stdout = `stdout-start\n${"s".repeat(20 * 1024)}stdout-tail\n`;
		const stderr = `stderr-start\n${"e".repeat(10 * 1024)}stderr-tail`;
		const started = await start(harness, `process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)});`);
		expect(started).toMatchObject({ status: "running" });
		const result = await finish(harness, started.id);
		const chunks = outputsFor(harness.outputs, started.id);

		expect(result).toMatchObject({ status: "completed", exitCode: 0 });
		expect(readFileSync(result.logPath)).toEqual(Buffer.from(stdout + stderr));
		expect(chunks.map(({ chunk }) => chunk.text).join("")).toBe(stdout + stderr);
		expect(chunks.at(-1)!.run).toMatchObject({ status: "completed", exitCode: 0 });
	});

	it.skipIf(process.platform === "win32")("keeps reading a log truncated under it", async () => {
		const harness = createHarness();
		const started = start(harness, "process.stdout.write('before\\n'); setTimeout(() => process.stdout.write('after\\n'), 1000);");
		await waitFor(() => readFileSync(started.logPath, "utf8") === "before\n");
		await new Promise((resolve) => setTimeout(resolve, 300));
		writeFileSync(started.logPath, "");
		await finish(harness, started.id);
		expect(outputsFor(harness.outputs, started.id).map(({ chunk }) => chunk.text).join("")).toContain("after");
	});

	it("wakes a silent natural exit with a final status chunk", async () => {
		const harness = createHarness();
		const started = await start(harness, "process.exit(0);");
		await finish(harness, started.id);
		const chunks = outputsFor(harness.outputs, started.id);

		expect(chunks).toHaveLength(1);
		expect(chunks[0].chunk).toMatchObject({
			text: "",
			startsWithContinuation: false,
			endsWithPartialLine: false,
			streamEnded: true,
		});
		expect(chunks[0].run).toMatchObject({ id: started.id, status: "completed", exitCode: 0 });
	});

	it.skipIf(process.platform === "win32")("reports a signal in the final status", async () => {
		const harness = createHarness();
		const started = await start(harness, "process.kill(process.pid, 'SIGTERM');");
		const result = await finish(harness, started.id);
		const chunks = outputsFor(harness.outputs, started.id);

		expect(result).toMatchObject({ status: "failed", signal: "SIGTERM" });
		expect(result.exitCode).toBeUndefined();
		expect(chunks).toHaveLength(1);
		expect(chunks[0].run).toMatchObject({ status: "failed", signal: "SIGTERM" });
	});

	it("keeps partial UTF-8 text and continuation flags across timed chunks", async () => {
		const harness = createHarness();
		const started = await start(harness, [
			"const first = Buffer.from('α\\nβ');",
			"process.stdout.write(first.subarray(0, 1));",
			"setTimeout(() => process.stdout.write(first.subarray(1)), 20);",
			"setTimeout(() => process.stdout.write('γ'), 1000);",
			"setTimeout(() => process.stdout.write('終\\n'), 2300);",
			"setTimeout(() => {}, 50);",
		].join(" "));
		const result = await finish(harness, started.id, 6_000);
		const chunks = outputsFor(harness.outputs, started.id);

		expect(result).toMatchObject({ status: "completed", exitCode: 0 });
		expect(chunks).toHaveLength(2);
		expect(chunks[0].chunk).toMatchObject({
			text: "α\nβγ",
			startsWithContinuation: false,
			endsWithPartialLine: true,
		});
		expect(chunks[0].chunk.streamEnded).not.toBe(true);
		expect(chunks[1].chunk).toMatchObject({
			text: "終\n",
			startsWithContinuation: true,
			endsWithPartialLine: false,
			streamEnded: true,
		});
	}, 10_000);

	it("does not cap one logical line across batches", async () => {
		const harness = createHarness();
		const first = "a".repeat(32 * 1024);
		const second = `${"b".repeat(32 * 1024 + 1)}\n`;
		const started = await start(harness, `process.stdout.write(${JSON.stringify(first)}); setTimeout(() => process.stdout.write(${JSON.stringify(second)}), 2500);`);
		const result = await finish(harness, started.id, 10_000);
		const chunks = outputsFor(harness.outputs, started.id);

		expect(readFileSync(result.logPath, "utf8")).toBe(first + second);
		expect(chunks.some(({ chunk }) => chunk.suppressed === true)).toBe(false);
		expect(chunks.map(({ chunk }) => chunk.text).join("")).toBe(first + second);
	}, 15_000);

	it("flushes pending output on stop without an exit wake", async () => {
		const harness = createHarness();
		const ready = join(harness.directory, "pending-ready");
		const started = await start(harness, [
			"const fs = require('node:fs');",
			`process.stdout.write('pending', () => fs.writeFileSync(${JSON.stringify(ready)}, 'ready'));`,
			"setInterval(() => {}, 1000);",
		].join(" "));
		await waitFor(() => existsSync(ready));
		await new Promise((resolve) => setImmediate(resolve));

		// Both callers wait for the same cleanup, including the last output flush.
		await Promise.all([harness.manager.stop(started.id), harness.manager.stop(started.id)]);
		const chunks = outputsFor(harness.outputs, started.id);
		expect(harness.manager.list()).toEqual([]);
		expect(chunks).toHaveLength(1);
		expect(chunks[0].chunk).toMatchObject({
			text: "pending",
			startsWithContinuation: false,
			endsWithPartialLine: true,
		});
		expect(chunks[0].chunk.streamEnded).not.toBe(true);
		await expect(harness.manager.stop(started.id)).rejects.toThrow("not running");
		await expect(harness.manager.stop("run-unknown")).rejects.toThrow("not running");
	});

	it("rejects late calls from a session that has shut down", async () => {
		const harness = createHarness();
		await harness.manager.shutdown();
		expect(() => start(harness, "")).toThrow(/shut down/);
		expect(harness.manager.list()).toEqual([]);
	});

	it("stays silent while shutting down", async () => {
		const harness = createHarness();
		const ready = join(harness.directory, "shutdown-ready");
		const started = await start(harness, [
			"const fs = require('node:fs');",
			`process.stdout.write('pending', () => fs.writeFileSync(${JSON.stringify(ready)}, 'ready'));`,
			"setInterval(() => {}, 1000);",
		].join(" "));
		await waitFor(() => existsSync(ready));
		await new Promise((resolve) => setImmediate(resolve));

		await harness.manager.shutdown();
		expect(harness.manager.list()).toEqual([]);
		expect(harness.outputs).toEqual([]);
	});

	it.each([
		{
			name: "a raw batch over 50 KiB",
			noise: "RAW-NOISE".repeat(6_000),
		},
		{
			name: "more than 500 newlines in ten seconds",
			noise: "LINE-NOISE\n".repeat(501),
		},
	])("suppresses $name without killing the command", async ({ noise }) => {
		const harness = createHarness();
		const ready = join(harness.directory, "noise-ready");
		const finished = join(harness.directory, "noise-finished");
		const started = await start(harness, [
			"const fs = require('node:fs');",
			`const noise = ${JSON.stringify(noise)};`,
			`process.stdout.write(noise, () => { fs.writeFileSync(${JSON.stringify(ready)}, 'ready'); setTimeout(() => { process.stderr.write('stderr-after\\n'); process.stdout.write('after-noise\\n', () => fs.writeFileSync(${JSON.stringify(finished)}, 'finished')); }, 2000); });`,
		].join(" "));

		await waitFor(() => existsSync(ready));
		await waitFor(() => outputsFor(harness.outputs, started.id).some(({ chunk }) => chunk.suppressed === true), 6_000);
		expect(harness.manager.list()).toMatchObject([{ id: started.id, status: "running" }]);
		const result = await finish(harness, started.id);
		const chunks = outputsFor(harness.outputs, started.id);

		expect(result).toMatchObject({ status: "completed", exitCode: 0 });
		expect(existsSync(finished)).toBe(true);
		expect(readFileSync(result.logPath, "utf8")).toBe(`${noise}stderr-after\nafter-noise\n`);
		expect(chunks.map(({ chunk }) => chunk.text).join("")).not.toContain("RAW-NOISE");
		expect(chunks.map(({ chunk }) => chunk.text).join("")).not.toContain("LINE-NOISE");
	}, 15_000);

	it("allows eight active monitors and rejects the ninth", async () => {
		const harness = createHarness();
		const runs = Array.from({ length: 8 }, () => start(harness, "setInterval(() => {}, 1000);"));

		expect(runs).toHaveLength(8);
		expect(harness.manager.list()).toHaveLength(8);
		expect(() => start(harness, "setInterval(() => {}, 1000);")).toThrow(/8/);
	});

	it("rejects a command that cannot start", async () => {
		const harness = createHarness();
		expect(() => harness.manager.run({ argv: [join(harness.directory, "missing-shell")], command: "missing-shell", cwd: harness.directory }))
			.toThrow("Could not start");
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(harness.manager.list()).toEqual([]);
	});

	it("kills descendants during shutdown, also behind a forked shell", async () => {
		const harness = createHarness();
		const childReady = join(harness.directory, "descendant-ready");
		const leaked = join(harness.directory, "descendant-leaked");
		const leaf = [
			"const fs = require('node:fs');",
			`fs.writeFileSync(${JSON.stringify(childReady)}, 'ready');`,
			"process.on('SIGTERM', () => {});",
			`setTimeout(() => fs.writeFileSync(${JSON.stringify(leaked)}, 'leaked'), 1500);`,
		].join(" ");
		const middle = [
			"const { spawn } = require('node:child_process');",
			`spawn(process.execPath, ['-e', ${JSON.stringify(leaf)}], { detached: true, stdio: 'inherit' }).unref();`,
			"setInterval(() => {}, 1000);",
		].join(" ");
		const parent = join(harness.directory, "parent.cjs");
		writeFileSync(parent, [
			"const { spawn } = require('node:child_process');",
			// Commands such as `timeout` and child `pi` bash tools put their work in new process groups.
			`spawn(process.execPath, ['-e', ${JSON.stringify(middle)}], { detached: true, stdio: 'inherit' }).unref();`,
			"setInterval(() => {}, 1000);",
		].join(" "));
		// On Windows, the background job's fork execs sh, another MSYS program, so sh's Windows parent exits at once and taskkill /t cannot reach it.
		const shell = getShellConfig();
		const command = `sh -c '"${process.execPath.replaceAll("\\", "/")}" "${parent.replaceAll("\\", "/")}"' & wait`;
		harness.manager.run({ ...shellCommand(shell, command), command, cwd: harness.directory });
		await waitFor(() => existsSync(childReady));

		await harness.manager.shutdown();
		await expectNoFile(leaked);
	}, 10_000);

	it("kills descendants when Pi is killed", async () => {
		const harness = createHarness();
		const childReady = join(harness.directory, "sigkill-ready");
		const leaked = join(harness.directory, "sigkill-leaked");
		const managerUrl = pathToFileURL(join(import.meta.dirname, "../src/manager.ts")).href;
		const child = [
			"const fs = require('node:fs');",
			`fs.writeFileSync(${JSON.stringify(childReady)}, 'ready');`,
			"process.on('SIGTERM', () => {});",
			`setTimeout(() => fs.writeFileSync(${JSON.stringify(leaked)}, 'leaked'), 1500);`,
		].join(" ");
		const parent = join(harness.directory, "sigkill-parent.cjs");
		writeFileSync(parent, `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { detached: true, stdio: 'ignore' }).unref(); setInterval(() => {}, 1000);`);
		// On Windows, Node's job object ends the run's shell along with Pi, so the watchdog reaches the rest through sh, which carries the run's variable.
		const shell = getShellConfig();
		const command = `sh -c '"${process.execPath.replaceAll("\\", "/")}" "${parent.replaceAll("\\", "/")}"' & wait`;
		const hostScript = join(harness.directory, "host.mjs");
		writeFileSync(hostScript, [
			`import { MonitorManager } from ${JSON.stringify(managerUrl)};`,
			"const manager = new MonitorManager({ onUpdate: () => {}, onOutput: () => {} });",
			`manager.run(${JSON.stringify({ ...shellCommand(shell, command), command, cwd: harness.directory })});`,
			"setInterval(() => {}, 1000);",
		].join("\n"));
		const host = spawn(process.execPath, [hostScript], { stdio: "ignore" });
		await waitFor(() => existsSync(childReady));

		host.kill("SIGKILL");
		await expectNoFile(leaked);
	}, 10_000);

	it("passes a long multiline command through the shell environment, not argv", async () => {
		const harness = createHarness();
		const command = `printf 'α終'\n# ${"x".repeat(10_000)}\nprintf done`;
		const args = ["-e", `process.stdout.write(JSON.stringify([process.argv.slice(1), process.env.${SHELL_COMMAND_ENV_VAR}, process.env.PI_MODEL, process.env.PI_SESSION_FILE]))`];
		const invocation = shellCommand({ shell: process.execPath, args, commandTransport: "env" }, command, {
			PI_MODEL: "selected-model", PI_SESSION_FILE: undefined,
		});
		const started = harness.manager.run({ ...invocation, command, cwd: harness.directory });
		const result = await finish(harness, started.id);
		expect(JSON.parse(readFileSync(result.logPath, "utf8"))).toEqual([[], command, "selected-model", null]);
	});

	it("keeps the command out of argv for stdin shells", () => {
		expect(shellCommand({ shell: "bash", args: ["-s"], commandTransport: "stdin" }, "pwd"))
			.toMatchObject({ argv: ["bash", "-s"], stdin: "pwd" });
		expect(shellCommand({ shell: "bash", args: ["-c"] }, "pwd").argv).toEqual(["bash", "-c", "pwd"]);
	});

	it("passes stdin and closes the stream", async () => {
		const harness = createHarness();
		const input = "stdin α終\n";
		const started = await start(harness, [
			"process.stdin.setEncoding('utf8');",
			"let input = '';",
			"process.stdin.on('data', chunk => input += chunk);",
			"process.stdin.on('end', () => process.stdout.write(input));",
		].join(" "), input);
		const result = await finish(harness, started.id);

		expect(result).toMatchObject({ status: "completed", exitCode: 0 });
		expect(readFileSync(result.logPath, "utf8")).toBe(input);
	});
});
