# Changelog

## [0.4.1]

- Respawn the crash watchdog if it exits unexpectedly and re-register surviving runs. Handle stopping runs cleanly when the watchdog is already gone.

## [0.4.0]

- **Breaking:** Removed the `pi-tiny-monitor:run` extension event and its direct argv, raw output, and run-handle API. The `monitor` and `monitor_stop` tools and `/monitors` are unchanged. If you use `pi-tiny-monitor-sub` 0.4.x, update it to 0.5.0 or later before updating this package.

## [0.3.0]

- Let trusted extensions start session-owned monitors over `pi-tiny-monitor:run` with direct argv and a handle for stopping or awaiting exit.

## [0.2.3]

- Allow 128 active monitors per session instead of eight. Use longer run IDs to reduce log name collisions.

## [0.2.2]

- Include Pi-managed binaries on the shell PATH. Reject late calls after session shutdown and share cleanup across simultaneous stops.

## [0.2.1]

- Run monitors with the active session's shell settings and overrides. Call both monitor tools directly, outside codemode.
- Clear queued output between sessions and strip terminal control strings from live output.

## [0.2.0]

- Use Pi's shell transport on Windows so long and multiline Git Bash commands run intact. Requires Pi 1.8 or newer.
- Pass the active session, model and thinking level to each command, matching the bash tool.
