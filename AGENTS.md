# AGENTS.md

## Toolchain and verification

- Use Bun for repository scripts and tests: `bun install`, `bun run typecheck`, `bun test`. Both `bun.lock` and `package-lock.json` are tracked; the v2 integration harness also invokes npm internally.
- Focused tests: `bun test v2.test.ts` or `bun test -t "test name"`. Unit tests are colocated `*.test.ts`; `*.integration.ts` files are standalone real-host harnesses, not part of `bun test`.
- `bun run build` wipes and rebuilds `dist/`, then emits declarations. Package exports and host harnesses load built output, so build before invoking an integration script directly; the `test:integration*` package scripts already do this.
- No lint, formatter, or CI workflow is configured. `index.js` and `tui.js` are tracked wrappers around `dist/`; edit TypeScript sources rather than generated output or wrappers.

## Real-host integration tests

- `bun run test:integration` is v1-only and hardcodes `opencode` from `PATH`; it needs a v1 host at least 1.18.29 and has no binary override.
- `bun run test:integration:v2` requires a v2 host. If the default binary is not v2, use `OPENCODE_V2_BIN=/path/to/opencode-v2 bun run test:integration:v2`. This suite is long and runs `npm pack`/`npm install` against the publishable tarball.
- Both harnesses isolate home/config/temp directories and use local mock providers: no provider credentials or billable model calls are needed.
- Focused examples: `bun run build && bun run v2.integration.ts --compaction --hung-primary`; for v1, `bun run build && bun run foreground-task.integration.ts --model-scoped`.
- When debugging v2 reloads, compare `runtime.buildID` in the `V2 fallback plugin initialized` log; `generationID` only proves a new setup. Cold restart clears module caches but loses in-memory background delivery jobs.

## Architecture and invariants

- This is one flat Bun TypeScript package. `index.ts` exports the v2 plugin object; its `server` method lazy-loads `v1.ts` for v1 >= 1.18.29. Older v1 hosts use `dist/v1.js`.
- `v1.ts` composes event/message hooks and shared retry helpers. `v2.ts` owns session hooks and the event stream; `v2-*.ts` contain compaction, foreground/background subagent, and notification adapters. `tui.ts` is the CLI notification companion. Shared policy lives in `fallback-state.ts`, `error-classifier.ts`, `config-reader.ts`, and `plugin-config.ts`.
- Config accepts both `agent` and `agents` maps, with singular fields overriding plural fields. Explicit plugin options override file settings; non-empty per-agent chains override the global chain, while empty chains use the global chain. V2 reads legacy agent fields from the resolved `agent.request.body` after host config/Markdown processing.
- Standalone config lookup checks project `.opencode/opencode-fallback.jsonc`, then project `.json`, then `$HOME/.config/opencode/opencode-fallback.jsonc`, then `.json`. It does not use `XDG_CONFIG_HOME`.
- Fallback continuation must preserve session history and completed tool results without sending the original task twice. Regression tests assert exactly one original-task copy.
- TTFT starts before dispatch/first frame; text, reasoning, or tool activity cancels it, and repeated updates for the same message must not reset it.
- V2 may only take over with host-enabled inventory candidates; when none are available, preserve native retry behavior. V2 compaction runs in temporary child sessions with tools disabled, not through ordinary prompt continuation.
- Notifications are UI/RPC events and must never be added to the model conversation.
