# pi-tiny-monitor

A Pi package for session-owned background commands.

## Monitor tools

- `monitor({ command })` runs the command in the current Pi cwd with the active Pi profile's shell and command prefix, including trusted project settings and runtime overrides. It returns immediately with a run ID.
- `monitor_stop({ id })` stops a run and its process tree. Pending output is flushed, but an explicit stop does not send an exit wake-up.

Commands receive the current `PI_SESSION_ID`, `PI_SESSION_FILE` (when saved), `PI_PROVIDER`, `PI_MODEL` and `PI_REASONING_LEVEL`, just like Pi's bash tool. On Windows, Git Bash uses Pi's environment transport for long and multiline commands; legacy WSL uses stdin.

`/monitors` lists running monitors with their age and command, and `/monitors stop` picks one to stop.

Only the model can call these tools; Pi's codemode scripts cannot, because updates arrive as later messages rather than in the tool result. Print and JSON modes (`pi -p`, `--mode json`) don't get the tools at all: Pi exits once the agent finishes, which would stop monitors before they report.

Each run writes stdout and stderr to one log, `pi-run-<id>.log` in the OS temp directory (beside Pi's own `pi-bash-<id>.log` files), without a size cap. The process writes to the log's file descriptor directly and the manager reads the log about every 100 ms; there is no pipe, tee, or drain process.

Output is delivered in timed chunks, followed by one terminal update with status, exit information, and the log path. The first detected output starts a two-second timer; later writes do not reset it. Silent periods produce no updates. Chunks are not lines: a chunk can start in the middle of a line or end with a partial line. ANSI sequences and terminal controls are removed, preserving tabs and newlines. Updates use the compact form `[run-id]` followed by the sanitized chunk; relevant boundaries add `continues previous line` or `last line incomplete` inside the header.

Output is noisy-output safe:

- at most 50 KiB of raw bytes or decoded text per two-second batch;
- at most 500 visible newlines per ten seconds.

Exceeding either limit suppresses further updates, not the command. Full output remains in the log, and completion is still reported.

All ready updates share one pending steering message. Arrivals join that message until Pi begins delivering it; later arrivals start the next batch. An idle session wakes once for the pending batch. Human steering keeps its configured delivery mode: with `all`, the batch arrives together with queued human steering; with `one-at-a-time`, it takes its turn in the queue. Escape discards queued delivery as usual; future updates can wake the session again after it settles.

Stopping a run ends its process tree. On Unix that is every process linked to the run by parent, process group, or session, so commands that start their own groups, such as `timeout` or a child Pi's bash tool, are included; they get `SIGTERM`, then `SIGKILL` after one second. On Windows, `taskkill /t` ends the tree together with the Git Bash processes that carry the run's `PI_TINY_MONITOR_RUN` variable.

At most 128 monitors may be active in one session. Session shutdown, reload, and replacement stop owned runs silently. If Pi exits without shutting down, even by `SIGKILL`, a watchdog process that runs alongside active monitors stops them. On Windows, Node ends each run's shell together with Pi, which strands the native programs that shell started directly; the watchdog still stops the Git Bash processes that carry the run's variable and everything below them. Logs stay in the temp directory.

Compaction can summarize away the calls that started monitors, so after each compaction one message lists the monitors still running with their IDs, logs, and commands. During a run it arrives as steering; an idle session gets it appended without waking.

## Starting a monitor from another extension

In a running TUI or RPC session, a trusted extension can emit `pi-tiny-monitor:run`:

```ts
let replied = false;
pi.events.emit("pi-tiny-monitor:run", {
  argv: [process.execPath, "-e", "console.log('hello')"],
  command: "Example job",
  cwd: ctx.cwd,
  env: { JOB_MODE: "example" }, // Optional overrides to the inherited environment
  onStart(handle) {
    replied = true;
    ctx.ui.notify(`Started ${handle.id}`, "info");
  },
  onError(error) {
    replied = true;
    ctx.ui.notify(error.message, "error");
  },
});
if (!replied) ctx.ui.notify("Monitor is unavailable in this session", "warning");
```

`argv[0]` is the executable and the rest are literal arguments. `command` is a display label, never executed. This API does not use Pi's shell settings or inject its shell-tool environment. Use it from an active session (for example, in a command handler). Either `onStart(handle)` or `onError(error)` fires before `emit` returns, including if the executable cannot start. If the listener is absent (including print/JSON mode, before startup, or after shutdown), neither fires.

The handle has an `id`, `stop(): Promise<void>`, and `done: Promise<RunSnapshot>`. `done` resolves after exit or cleanup, including explicit stop and session shutdown. The final snapshot includes `id`, `command`, `logPath`, `startedAt` (epoch milliseconds), and `status` (`"completed"`, `"failed"`, or `"stopped"`), plus `exitCode` or `signal` when known. `stop()` waits for the same cleanup as `monitor_stop` and is safe to call again or after completion.

Pass an optional synchronous `onData(buffer)` to consume the raw combined stdout/stderr instead of sending live output to the agent. This bypasses the live-output sanitizer and flood limits: bound and sanitize anything you forward. Exit notifications still follow normal monitor rules. Session shutdown stops delivery and sets `sessionShutdown: true` on the final snapshot.

These runs use the same logs, default sanitized steering updates, process cleanup, and session limits as the monitor tools. On Windows, direct argv runs use `taskkill /t` for tree cleanup without the shell-specific Git Bash probe.

## Install

Requires Pi 1.8 or newer.

```bash
pi install git:github.com/spoj/pi-tiny-monitor
```

Or try it locally:

```bash
pi -e ./src/index.ts
```

## Development

```bash
npm ci
npm run check
```
