import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import piTinyMonitor, { type MonitorRunRequest } from "../src/index.ts";

const cleanups: Array<() => Promise<void>> = [];

function setup() {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-tiny-monitor-api-")));
	const pi = { on: vi.fn(), events: createEventBus(), registerTool: vi.fn(), registerCommand: vi.fn(), sendMessage: vi.fn() };
	const ctx = { cwd, ui: { setStatus: vi.fn() } };
	piTinyMonitor(pi as never);
	const event = (name: string) => pi.on.mock.calls.find(([type]) => type === name)![1];
	const start = (mode = "tui", reason = "startup") => event("session_start")({ reason }, { ...ctx, mode });
	const shutdown = (reason = "quit") => event("session_shutdown")({ reason }, ctx);
	const logs = new Set<string>();
	const request = (opts: Partial<MonitorRunRequest> = {}) => {
		const onStart = vi.fn<MonitorRunRequest["onStart"]>((handle) => {
			void handle.done.then(({ logPath }) => logs.add(logPath));
		});
		const onError = vi.fn<MonitorRunRequest["onError"]>();
		pi.events.emit("pi-tiny-monitor:run", {
			argv: [process.execPath, "-e", "setInterval(() => {}, 500)"], command: "test job", cwd, onStart, onError, ...opts,
		});
		return { onStart, onError };
	};
	const text = () => pi.sendMessage.mock.calls.flatMap(([msg]) => msg.content.map((block: { text: string }) => block.text)).join("\n");
	cleanups.push(async () => {
		try {
			await shutdown();
		} finally {
			for (const log of logs) rmSync(log, { force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	});
	return { pi, cwd, start, shutdown, request, text };
}

afterEach(async () => {
	vi.unstubAllEnvs();
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

it("starts argv synchronously and delivers sanitized live output and a final snapshot", async () => {
	const { cwd, start, request, text } = setup();
	await start();
	vi.stubEnv("PI_TEST_INHERITED", "kept");
	vi.stubEnv("PI_TEST_OVERRIDE", "original");
	const literal = "a b \" & $SHELL; α";
	const script = [
		"const fs = require('node:fs');",
		"const value = JSON.stringify([process.cwd(), process.env.PI_TEST_INHERITED, process.env.PI_TEST_OVERRIDE, process.argv[1]]);",
		"console.log('\\x1b[31m' + value + '\\x1b[0m');",
		"const timer = setInterval(() => { if (fs.existsSync('release')) clearInterval(timer); }, 25);",
	].join(" ");
	const { onStart, onError } = request({ argv: [process.execPath, "-e", script, literal], env: { PI_TEST_OVERRIDE: "override" } });
	expect(onStart).toHaveBeenCalledOnce();
	expect(onError).not.toHaveBeenCalled();
	const handle = onStart.mock.calls[0][0];
	const payload = JSON.stringify([cwd, "kept", "override", literal]);
	await vi.waitFor(() => expect(text()).toBe(`[${handle.id}]\n${payload}\n`), { timeout: 5_000 });
	writeFileSync(join(cwd, "release"), "");
	const done = await handle.done;
	expect(done).toMatchObject({ id: handle.id, command: "test job", status: "completed", exitCode: 0 });
	expect(readFileSync(done.logPath, "utf8")).toContain(`\x1b[31m${payload}\x1b[0m`);
	expect(text()).toContain(`[${handle.id} · status: completed · exit code: 0 · log: ${done.logPath}]`);
	await handle.stop();
}, 10_000);

it("returns startup errors synchronously and reports a subprocess exit failure through done", async () => {
	const { cwd, start, request, text } = setup();
	await start("rpc");
	for (const options of [
		{ argv: [] },
		{ argv: [join(cwd, "missing-executable")] },
		{ cwd: join(cwd, "missing-directory") },
		{ argv: [process.execPath, "invalid\0arg"] },
	]) {
		const { onStart, onError } = request(options);
		expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(Error));
		expect(onStart).not.toHaveBeenCalled();
	}
	expect(text()).toBe("");
	const { onStart, onError } = request({ argv: [process.execPath, "-e", "process.exit(23)"] });
	expect(onStart).toHaveBeenCalledOnce();
	expect(onError).not.toHaveBeenCalled();
	const handle = onStart.mock.calls[0][0];
	await expect(handle.done).resolves.toMatchObject({ id: handle.id, status: "failed", exitCode: 23 });
	expect(text()).toContain("status: failed · exit code: 23");
});

it("can hand raw chunks to an extension without flooding the agent or losing later output", async () => {
	const { start, request, text } = setup();
	await start();
	const chunks: Buffer[] = [];
	const { onStart } = request({
		argv: [process.execPath, "-e", "process.stdout.write('a'.repeat(120000)+'end')"],
		onData: data => chunks.push(data),
	});
	await onStart.mock.calls[0][0].done;
	const output = Buffer.concat(chunks).toString();
	expect(output.length).toBe(120003);
	expect(output.endsWith("end")).toBe(true);
	expect(text()).toContain("status: completed");
	expect(text()).not.toContain("aaaa");
});

it("shares stop and ownership with the existing model tool", async () => {
	const { pi, start, request, text } = setup();
	await start();
	const { onStart } = request();
	const handle = onStart.mock.calls[0][0];
	const stopTool = pi.registerTool.mock.calls.find(([tool]) => tool.name === "monitor_stop")![0];
	await Promise.all([stopTool.execute("call", { id: handle.id }), handle.stop(), handle.stop()]);
	await expect(handle.done).resolves.toMatchObject({ id: handle.id, status: "stopped" });
	expect(text()).toBe("");
	await handle.stop();
	await expect(stopTool.execute("call", { id: handle.id })).rejects.toThrow("not running");
});

it("listens only during supported sessions and removes the old listener before reload cleanup", async () => {
	const { start, shutdown, request, text } = setup();
	function expectNoListener() {
		const { onStart, onError } = request();
		expect(onStart).not.toHaveBeenCalled();
		expect(onError).not.toHaveBeenCalled();
	}
	expectNoListener();
	for (const mode of ["print", "json"]) {
		await start(mode);
		expectNoListener();
		await shutdown();
	}
	await start();
	const first = request().onStart.mock.calls[0][0];
	const reloading = shutdown("reload");
	expectNoListener();
	await reloading;
	await expect(first.done).resolves.toMatchObject({ id: first.id, status: "stopped", sessionShutdown: true });
	await first.stop();
	await start("tui", "reload");
	const { onStart, onError } = request();
	expect(onStart).toHaveBeenCalledOnce();
	expect(onError).not.toHaveBeenCalled();
	const second = onStart.mock.calls[0][0];
	await shutdown();
	await expect(second.done).resolves.toMatchObject({ id: second.id, status: "stopped" });
	expectNoListener();
	expect(text()).toBe("");
});
