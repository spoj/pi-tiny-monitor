import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const KILL_GRACE_MS = 1_000;
const RUN_VARIABLE = "PI_TINY_MONITOR_RUN";
let watchdog;
const watched = new Map();

function processGone(target) {
	try {
		process.kill(target, 0);
		return false;
	} catch (error) {
		return error.code !== "EPERM";
	}
}

async function collectTargets(pids, groups, sessions) {
	const stdout = await new Promise((resolve) => {
		execFile("ps", ["-A", "-o", "pid=,ppid=,pgid=,sess="], (_error, out) => resolve(out));
	});
	const rows = stdout.trim().split("\n").filter(Boolean).map((line) => line.trim().split(/\s+/));
	let size = 0;
	while (pids.size + groups.size + sessions.size !== size) {
		size = pids.size + groups.size + sessions.size;
		for (const [pidText, ppidText, pgidText, sess] of rows) {
			const pid = Number(pidText), ppid = Number(ppidText), pgid = Number(pgidText);
			if (pids.has(pid) || pids.has(ppid) || groups.has(pgid) || sessions.has(sess)) {
				pids.add(pid);
				groups.add(pgid);
				if (sess && sess !== "0" && sess !== "-") sessions.add(sess);
			}
		}
	}
	return [...Array.from(groups, (group) => -group), ...pids];
}

function terminate(targets, signal) {
	for (const target of targets) {
		try {
			process.kill(target, signal);
		} catch {}
	}
}

export async function stopTree({ pid, id, shell }) {
	if (process.platform === "win32") {
		// When Git Bash's forked child execs another MSYS program, as for npx's script, the new process's Windows parent exits at once,
		// so taskkill /t cannot reach it. MSYS's /proc still lists it, with the run's environment and its Windows pid.
		const scan = `for d in /proc/[0-9]*; do while IFS= read -r -d '' v; do [[ $v == ${RUN_VARIABLE}=${id} ]] && { read -r w < "$d/winpid"; echo "$w"; break; }; done < "$d/environ"; done 2>/dev/null`;
		const found = await new Promise((resolve) => {
			execFile(shell, ["-c", scan], { windowsHide: true }, (_error, stdout) => resolve(stdout.split(/\s+/).filter(Boolean)));
		});
		await new Promise((resolve) => {
			execFile(
				join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
				["/f", "/t", ...[String(pid), ...found].flatMap((each) => ["/pid", each])],
				{ windowsHide: true },
				() => resolve(),
			);
		});
		return;
	}

	const pids = new Set([pid]);
	const groups = new Set([pid]);
	const sessions = new Set([String(pid)]);
	let targets = await collectTargets(pids, groups, sessions);
	if (targets.every(processGone)) return;
	terminate(targets, "SIGTERM");
	const startedAt = Date.now();
	while (true) {
		if (targets.every(processGone)) {
			targets = await collectTargets(pids, groups, sessions);
			if (targets.every(processGone)) return;
			terminate(targets, "SIGTERM");
		}
		if (Date.now() - startedAt >= KILL_GRACE_MS) {
			terminate(await collectTargets(pids, groups, sessions), "SIGKILL");
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

function ensureWatchdog() {
	if (watchdog) return watchdog;
	const child = spawn(process.execPath, [fileURLToPath(new URL("./watchdog.mjs", import.meta.url))], {
		stdio: ["pipe", "ignore", "ignore"],
		// On Windows, Node's job object ends attached children when Pi exits.
		detached: true,
		windowsHide: true,
		// Pi's standalone Bun build runs Pi itself unless told to act as Bun; Node ignores this.
		env: { ...process.env, BUN_BE_BUN: "1" },
	});
	const clear = () => { if (watchdog === child) watchdog = undefined; };
	child.on("error", clear);
	child.once("exit", clear);
	child.stdin.on("error", () => {});
	if (child.pid === undefined) return;
	child.unref();
	watchdog = child;
	for (const run of watched.values()) child.stdin.write(`${JSON.stringify(run)}\n`);
	return child;
}

/** @param {{ shell: string, args: string[], id: string, cwd: string, env?: NodeJS.ProcessEnv, stdin?: string, log: number }} options */
export function spawnMonitoredShell({ shell, args, id, cwd, env, stdin, log }) {
	const child = spawn(shell, args, {
		cwd,
		env: { ...process.env, ...env, [RUN_VARIABLE]: id },
		stdio: [stdin === undefined ? "ignore" : "pipe", log, log],
		detached: process.platform !== "win32",
		windowsHide: true,
	});
	// Failed spawns have no pid and still emit error; don't let that unhandled event crash Pi.
	child.on("error", () => {});
	if (child.pid === undefined) throw new Error(`Could not start ${shell}`);

	const run = { pid: child.pid, id, shell };
	const existing = watchdog;
	watched.set(run.pid, run);
	if (existing) existing.stdin.write(`${JSON.stringify(run)}\n`);
	else ensureWatchdog();
	if (stdin !== undefined) {
		child.stdin.on("error", () => {});
		child.stdin.end(stdin);
	}

	return {
		child,
		async stop() {
			child.stdin?.destroy();
			await stopTree(run);
			if (!watched.delete(run.pid)) return;
			const line = `${JSON.stringify({ pid: run.pid })}\n`;
			if (watched.size) watchdog?.stdin.write(line);
			else if (watchdog) {
				const current = watchdog;
				watchdog = undefined;
				current.stdin.end(line);
			}
		},
	};
}
