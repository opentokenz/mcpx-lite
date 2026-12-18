# AGENTS.md — mcpx-lite development guide

## Product boundaries

- mcpx-lite is a model-free MCP Runtime operating the real machine under the service user's permissions. Do not add an Agent Loop, claim a sandbox, or imply that workspace paths or OAuth scopes restrict OS capabilities.
- Keep the core independent of transport providers. OpenAI tunnel-client and cloudflared are external processes; do not embed their lifecycle in the Runtime.
- Read the nearest AGENTS.md, current implementation, relevant skills and [decision records](docs/decision-memory/DECISIONS.md) before editing. Follow existing conventions; make the smallest adequate change. Ask before introducing new dependencies or workflows.
- Prefer clear normal flows, validate external data at the boundary, extract helpers only for reuse or meaningful complexity, and comment non-obvious constraints. Do not edit generated artifacts; change sources and regenerate.

## Runtime and authorization

- Default profile: loopback 29090, ~/.mcpx-lite; OAuth profile: --oauth, loopback 29091, ~/.mcpx-lite-oauth. Both may run independently. --auth oauth is a compatibility alias. Keep common usage free of required environment variables.
- Preserve existing static Bearer behavior. OAuth uses Better Auth / MCP plugin and SQLite; use SDK protocol implementation rather than custom token issuance or PKCE. DCR accepts client-provided HTTPS redirects without an operator allowlist; keep SDK client-to-redirect binding, PKCE, a single locally initialized owner, explicit consent, audience/scope validation and immediate client-disable enforcement. Explain that an administrator can authorize a malicious registered client. Never expose an unprotected MCP endpoint through a public tunnel. OAuth home must fail closed if started without OAuth.
- Authentication and operation approval are independent. Preserve approval token/decision semantics; never bypass gates or infer authorization from --no-approval. Explain destructive operations, impact and recovery before requesting confirmation.
- Do not publish secrets, owner passwords, OAuth storage, tokens, tunnel credentials, private configuration or raw sensitive outputs. Test credentials must be ephemeral fixtures; never copy production credentials into tests or repository files.
- `MCPX_LITE_OAUTH_PASSWORD` is optional local owner-password input for `oauth init` and OAuth Runtime startup. Startup compares via SDK (Better Auth) before listening: same password preserves sessions; different password updates the hash and revokes old native browser sessions while preserving registered clients. Never print or retain it in logs; clear it from `process.env` after reading and explicitly filter it from Shell/PowerShell child environments (Bun may keep the exec-time env visible to same-user system tools).

## Tool contracts and observability

- Preserve session/tool schema and compatibility deliberately. Update prompts.json, schema descriptions, README and tests together for user-visible changes. Business text fields are fileText, skillText and outputText; do not reintroduce ambiguous top-level content fields.
- For complex work report intent before the first work batch, meaningful progress every 30–60 seconds, blockers and verified completion in the user's language. Do not expose hidden reasoning or manufacture progress.
- Managed Shell: generate operationId before submission, recover with the original ID, and never automatically replay an uncertain side effect. Distinguish running, succeeded, failed, cancelled, timed_out and unknown. Retain bounded output and durable metadata; do not promise output persistence after restart.
- Keep observations optional: MCPX_LITE_OBS=off must not persist observations or reports. Keep report text complete when enabled, redact known secrets, bound ordinary previews, preserve historical logs and do not automatically delete history. A transport disconnect is not a failed execution.
- Maintain private state permissions, real status/doctor diagnostics and idle-only CLI stop/restart. Never stop or replace a live Runtime or Tunnel during development.

## Development and verification

- Use Node.js 24+, pnpm and Bun with the committed lockfile. Test the real implementation with minimal mocks. Use Bash on macOS/Linux and native Windows PowerShell 5.1 on Windows.
- Run pnpm typecheck, pnpm test and git diff --check. For Runtime changes build a candidate with pnpm build:macos:arm64 on this Mac; run packaged tests with MCPX_LITE_BINARY pointing to the candidate.
- Use isolated temporary homes and ports for all integration and performance tests. For OAuth, run test/oauth.test.ts against source and the packaged binary (MCPX_LITE_OAUTH_PACKAGED); also test a canonical HTTPS origin over loopback. Include unauthorized access, registration, PKCE, consent, refresh, revocation and fail-closed behavior.
- Use bench/performance.ts, bench/observation.ts, bench/long-tasks.ts and bench/soak.ts as appropriate; consult the release checklist for actual acceptance criteria. Local proxy simulation is not public ChatGPT OAuth acceptance. Cross-platform builds are not native-platform tests.
- Keep README, decision records and release checklist accurate; distinguish implemented, locally tested, remotely verified and deployed. Do not claim a 24-hour soak or full tunnel recovery without evidence.

## Git and release

- Inspect git status, branch and diff before editing or staging. Preserve unrelated user changes; do not commit credentials, local state, build outputs or private machine paths unnecessarily.
- Commit/push only when requested or otherwise explicitly authorized; use ordinary fast-forward pushes, never force-push or rewrite history without separate approval.
- Deploy only with explicit operator approval. Record current configuration, confirm idle, back up privately, atomically install a verified candidate, retain rollback capability and verify actual remote responses. Follow [release checklist](docs/release-checklist.md).
