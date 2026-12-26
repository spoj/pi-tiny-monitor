import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { MonitorManager } from "../src/manager.ts";

// Exercise the real run bookkeeping without launching 128 Node processes in CI.
vi.mock("../src/process.mjs", () => ({
	spawnMonitoredShell: () => ({ child: new EventEmitter(), stop: async () => {} }),
}));

it("allows 128 active monitors, rejects the 129th and reuses a freed slot", async () => {
	const manager = new MonitorManager({ onCountChange: () => {}, onOutput: () => {} });
	const logs: string[] = [];
	function start() {
		const run = manager.run({ shell: { shell: "test", args: [] }, command: "test", cwd: process.cwd() });
		logs.push(run.logPath);
		return run;
	}

	try {
		const runs = Array.from({ length: 128 }, start);
		expect(manager.list()).toHaveLength(128);
		expect(start).toThrow("Maximum of 128 monitors already running");

		await manager.stop(runs[0].id);
		start();
		expect(manager.list()).toHaveLength(128);
	} finally {
		await manager.shutdown();
		for (const log of logs) rmSync(log, { force: true });
	}
});
