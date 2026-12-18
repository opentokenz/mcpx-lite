# Release candidate checklist

This checklist distinguishes local engineering verification from actual deployment and acceptance.

## Local candidate

- [x] `pnpm typecheck`
- [x] `pnpm build:macos:arm64`
- [x] `MCPX_LITE_BINARY="$PWD/dist/mcpx-lite-macos-arm64" pnpm test` — 385 passed, 12 skipped on this Mac
- [x] Real process, loopback HTTP disconnect, deduplication, crash recovery, busy stop/restart and approval tests
- [x] Real 101 MiB observation follower benchmark (191ms P95, previous O6 measurement)
- [x] TTY semantic ANSI and narrow width tests; plain/JSON output regression
- [ ] Three comparable performance runs including disk logging and a live follower
- [x] Real 120/270/300-second tasks against the packaged local loopback HTTP endpoint (`MCPX_LITE_BINARY="$PWD/dist/mcpx-lite-macos-arm64" pnpm exec tsx bench/long-tasks.ts`)
- [x] Actual ChatGPT bridge with refreshed managed Shell schema: 120/270/300s jobs, same-ID result reuse and cancel
- [x] Production HTTP client disconnect, then recovery via ChatGPT (one side effect); shared Tunnel not interrupted
- [x] Candidate text-field fix via real remote downstream MCP bridge
- [x] Installed field-fix candidate and verified direct ChatGPT read/skills/output after upgrade (PID 16083)
- [ ] Whole-Tunnel disconnect/reconnect in an independent test environment
- [ ] Actual Linux and Windows target execution; existing Windows CI retained
- [x] Dual CLI profiles: no MCPX_LITE_* overrides, isolated packaged init/start/doctor/logs/restart/stop
- [x] Optional OAuth: SDK authorization-code/PKCE, refresh, local revoke, source and packaged macOS ARM64 HTTP tests (including canonical HTTPS reverse-proxy simulation)
- [ ] Real ChatGPT and Gemini OAuth over cloudflared HTTPS; actual browser consent, client registration, token refresh/revocation and approval interaction; native Linux/Windows OAuth
- [x] Isolated 45-second soak smoke test (22 cycles, no failures)
- [ ] 24-hour soak, storage retention decision and observed resource plateau (`MCPX_LITE_BINARY="$PWD/dist/mcpx-lite-macos-arm64" pnpm exec tsx bench/soak.ts`)

## Deployment (explicit operator approval)

1. Record live PID, existing executable path, current home, listener port, launcher/service configuration and candidate SHA-256. Inspect the current Runtime and tunnel. Old Runtime has no live status endpoint; verify its active operations through the existing operator workflow rather than assume idle.
2. Back up installed executable and configuration/state privately; preserve prompts and historical logs. Do not copy live secrets into public logs. Keep external tunnel independent of the Runtime/terminal process lifecycle.
3. Run the candidate on an isolated home and port before touching the live service. Do not run install or stop the live service from an unapproved development task.
4. With approval and idle confirmation, stop only the registered old service, atomically install the verified executable, start with the recorded configuration, and verify doctor, report, observation, managed shell run/status/wait, approval flow, and refreshed remote tool schema. Keep old executable and configuration for rollback.
5. Rollback requires another idle stop, restoring the old binary/config, and restarting. It cannot undo completed external side effects or recreate killed shell processes. Preserve new operation metadata and logs; uncertain operations must not be replayed.
6. Confirm the live client actually receives responses and can recover an operation after disconnect. HTTP finish alone is not end-to-end delivery confirmation.
