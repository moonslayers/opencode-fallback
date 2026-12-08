# opencode-runtime-fallback

Automatic model fallback plugin for [OpenCode](https://github.com/sst/opencode). When a model API call fails, the plugin transparently switches to the next model in a configured fallback chain and replays the request — no manual intervention required.

> **Fork notice:** this is a maintained fork of
> [`youngbinkim0/opencode-fallback`](https://github.com/youngbinkim0/opencode-fallback)
> (upstream `0.3.1`), maintained here as
> [`moonslayers/opencode-fallback`](https://github.com/moonslayers/opencode-fallback)
> (currently `0.5.0`). It is a drop-in replacement under the same
> `opencode-runtime-fallback` package name. The section below lists what
> this fork adds or changes relative to upstream.
>
> **Nota del fork (ES):** este es un fork mantenido de
> [`youngbinkim0/opencode-fallback`](https://github.com/youngbinkim0/opencode-fallback)
> (upstream `0.3.1`), mantenido aquí como
> [`moonslayers/opencode-fallback`](https://github.com/moonslayers/opencode-fallback)
> (actualmente `0.5.0`). Es un reemplazo directo con el mismo nombre de
> paquete `opencode-runtime-fallback`. La sección siguiente detalla lo que
> este fork añade o cambia respecto al original.

## Fork differences vs upstream / Diferencias respecto al upstream

- **Integrated pending upstream fixes (PRs [#14](https://github.com/youngbinkim0/opencode-fallback/pull/14), [#15](https://github.com/youngbinkim0/opencode-fallback/pull/15), [#16](https://github.com/youngbinkim0/opencode-fallback/pull/16)):**
  request snapshots keep message objects/attachment instances intact,
  compaction fallback is opt-in via `compaction_fallback: false` by default,
  and compaction children are created without a parent link so they don't wake
  the parent session.
- **V2 persistent global quota cooldowns (fork-only, new in `0.5.0`):**
  quota/rate-limit failures (429 / quota text) are stored in
  `~/.config/opencode/opencode-fallback-cooldowns.json`, shared across agents,
  sessions, instances, and projects. Duration resolves from provider reset
  headers → explicit duration in the error → 5h for five-hour-window quota →
  generic (default 1h, configurable via `rate_limit_cooldown_seconds`). See
  `cooldown-store.ts` / `quota-policy.ts` and
  “V2 global quota cooldowns” below. Upstream only has session-local cooldown.
- **Native subagent fallback lifecycle (V2 rewritten):**
  normal and background calls keep OpenCode's native child sessions and
  `parentID` — no parentless children, nothing archived, no synthetic
  delivery. Intermediate host errors are rewritten as fallback-in-progress
  notices and stale duplicates after recovery are omitted; the real error
  passes through only when the chain is exhausted. Background outcome is the
  host's single native `<background-result>` (`--background-exhausted` /
  `--native-cancel` terminals, 30s observation across reloads). Setting
  `foreground_task_fallback: false` keeps raw native notices. See “V2 behavior”.
- **Compaction hardening:** snapshot isolation, hung-attempt interruption,
  model-specific compaction options/output limits, `compaction`-specific chain
  precedence, and no continuation prompt or model/agent switch for compaction.
- **Wider validation and tooling:** validated against OpenCode
  **v2.0.27, v2.0.28, and v2.4.4** (upstream documents only v2.0.27/28), plus
  new `--foreground-cascade`, `--native-exhausted`, `--background-resume`,
  and `--shared-cooldown` integration scenarios, `AGENTS.md`, and
  `.agents/skills/` (`v2-compaction-fallback`, `v2-model-cooldowns`,
  `v2-subagent-fallback`).

## Features

- **Automatic fallback** — detects rate limits, quota errors, model-not-found, and other retryable failures and switches models immediately
- **Per-agent chains** — each agent can have its own ordered list of fallback models
- **Global fallback chain** — a single shared chain for agents that don't define their own
- **TTFT timeout** — aborts models that produce no tokens within a configurable window; models that are actively streaming are never interrupted
- **Cooldown & auto-recovery** — failed models enter cooldown; on v2, quota/rate-limit cooldowns persist across agents, sessions, and projects, and the plugin automatically switches back to the primary once it recovers
- **Custom retryable patterns** — extend the built-in error matching with your own regex patterns
- **Toast notifications** — optional UI feedback when models are switched, with a v2 CLI companion
- **Compaction fallback** — retries summary generation on backup models without duplicating the original task

---

## Installation

```bash
npm install opencode-runtime-fallback
```

Then add the plugin to your `opencode.json`:

```json
{
  "plugins": ["opencode-runtime-fallback"]
}
```

Version 0.3 supports **OpenCode v2** and **OpenCode v1.18.29+** through
the same package. On v1, use `"plugin"` instead of `"plugins"`.
For older v1 hosts, stay on plugin version 0.2.6 or load the legacy
`dist/v1.js` entry directly. Quit and restart OpenCode after updating.

## OpenCode v2 configuration

V2 uses a domain-based plugin API and a new session/event protocol. The plugin
uses v2 request hooks, interrupts, model selection, and prompt admission to
continue the existing conversation on a backup model. Completed tool results
remain in history; the original task is not sent again.

Configure a global chain and per-agent overrides in **plugin options**:

```json
{
  "plugins": [
    {
      "package": "opencode-runtime-fallback",
      "options": {
        "fallback_models": ["openai/gpt-5.4"],
        "timeout_seconds": 30,
        "agents": {
          "build": {
            "fallback_models": ["anthropic/claude-sonnet-4-6", "openai/gpt-5.4#high"]
          }
        }
      }
    }
  ]
}
```

The same options, including `agents`, can go in `opencode-fallback.jsonc` at
the paths below. Inline plugin options override file settings. Non-empty
per-agent chains take precedence over the global chain. V2 model references
support `provider/model#variant`.

Existing v1 `agent.<name>.fallback_models` settings in `opencode.json` or
`opencode.jsonc` also work on v2, as does `fallback_models` in Markdown agent
frontmatter. OpenCode resolves global/project/environment configuration and
the plugin reads the resolved agent's request body before each model request.
There is no need to move your chains into a separate file. Explicit plugin
agent options (including standalone plugin-file settings) override legacy
agent settings; an empty per-agent chain uses the global chain. Non-empty per-agent chains take
precedence over the global chain. As on v1, an opted-in agent's configured
primary model is included as a recovery candidate after a manual model switch.

For a local checkout on v2, configure the package directory, not a built file:

```jsonc
"plugins": ["/absolute/path/to/opencode-fallback"]
```

V2 supports `opencode reload` and watches local plugin directories. Check the
`V2 fallback plugin initialized` log after a change: `runtime` and
`backgroundRuntime` record the imported implementation revisions and module IDs,
`runtime.buildID` identifies a compiled build (or `source`), and `generationID`
identifies each setup. A new setup alone does not prove dependencies were
re-imported. Cold restart (`opencode service restart`) clears module caches but
also loses this plugin's in-memory background delivery jobs; restart when idle.

### V2 behavior

- Retryable provider failures select the next available model after the failed
  execution settles. Before recovery takes ownership, an unavailable fallback
  preserves the host's retry policy. Once an owned chain or attempt budget is
  exhausted, retryable errors end with a final failure instead of another native
  retry loop on the last model.
- Fallback entries are checked against OpenCode's enabled model inventory before
  they can take over. Unknown or disabled entries are skipped; if none remain,
  the host's native retry policy is left intact.
- TTFT starts before model dispatch, including streams that never produce their
  first frame. Text, reasoning, or tool activity cancels the timer. Each later
  model request gets a fresh window.
- Cooldowns and maximum fallback attempts apply; later user turns can recover
  to the original model. Manual model selections are respected.
- Normal subagent calls keep OpenCode's native child sessions and `parentID`, so
  they do not appear as main sessions in history. With
  `foreground_task_fallback` enabled (the default), the plugin rewrites an
  intermediate native error notice in the parent's model context into a
  fallback-in-progress notice: the orchestrator is told the child is still
  running and must not launch a replacement. Duplicate stale error notices after
  a successful fallback are omitted. If the last model fails and no fallback
  remains, the real error passes through unchanged.
- Explicit background calls (`background: true`) return a native-shaped running
  result immediately, so the parent turn finishes and accepts new prompts while
  the child is pending. All background subagents retain `parentID` and use
  native execution; no parentless background children are created and none are
  archived. The host emits a
  single final native `<background-result>` delivery. While fallback is active,
  intermediate host error/cancelled reports are rewritten in the model context.
  There is no synthetic delivery for native children. If reading `parentID` fails
  or is ambiguous, the child is treated as native to avoid duplicates. When
  the chain is exhausted, the child delivers one error outcome
  (`--background-exhausted`). A user interruption delivers one cancelled outcome
  (`--native-cancel`). Pending delivery can rebind across an in-process reload; it
  waits for an active plugin binding and has no durable ledger across cold
  restarts. When a reloaded generation does not own the child, an unchanged idle
  failure/interruption is observed for 30 seconds before being reported, to allow
  an admitted continuation to start.
- Set `foreground_task_fallback: false` to retain raw OpenCode native subagent
  notices. The plugin still performs session-level model fallback, but the parent
  sees every native background-result, including intermediate failed attempts.
- When `compaction_fallback` is enabled, compaction uses a dedicated summary hook.
  Attempts run in temporary native child sessions with the saved structured history, system instructions, and
  request options for the original model; fallback models use their native
  compaction-agent options and output limits. Tools are disabled. Hung attempts are interrupted before
  advancing the chain, and children are removed afterwards. Children are created
  without a parent link so they cannot wake the parent session; while a compaction
  is running, a child may briefly appear as a top-level session in session lists.
  The parent model and agent stay selected, and no continuation prompt is appended
  for compaction. `compaction`-specific chains take precedence over the parent agent's chain.
- Without an available compaction fallback, native retries and slow streaming
  requests are preserved. Title and transient generation retain native retries.
- `notify_on_fallback` publishes typed server events to the automatically loaded
  `./tui` companion, which displays CLI toasts. Notifications are never added to
  the model conversation. Desktop notifications and sounds are opt-in below.
- Unloading cancels event subscriptions and timers and disposes registrations.
  Stream loss or unload abandons plugin-owned compaction attempts and leaves
  native summary generation available; a user interrupt cancels the compaction.

Validated against **OpenCode v2.0.27, v2.0.28, and v2.4.4** using local mock providers for a 429
after a completed tool call, primary and backup streams with no first token,
legacy `opencode.jsonc` and Markdown agent chains, parent-visible foreground subagent
results, compaction timeout cascades and cancellation, cross-protocol compaction
fallback with model-specific output limits, compaction-specific legacy
chains, RPC delivery, and toast rendering in the real CLI. The following legacy
agent examples work on both hosts.

The remaining v2 accounting limitation is compaction cost attribution: its
summary-result API accepts token usage but cannot report a different model or
cost. Successful-attempt tokens are returned, and metadata records the actual
model. Removed temporary children do not retain attempt costs in session usage;
returned tokens may be priced against the original compaction model by the host.
Provider-specific
state is retained only when the original model produced the summary.

### V2 global quota cooldowns

V2 keeps quota and rate-limit cooldowns in a persistent store instead of only
in session memory. The store is shared by every agent, session, OpenCode
instance, and project on the machine, so a quota failure seen in one project
makes that model unavailable elsewhere immediately. Cooldowns are keyed by the
canonical `provider/model`: variants such as `provider/model#high` and
`provider/model#default` share one entry. Only the expiry and reason are
persisted; attempt counts and chain positions stay in the session.

The backing file is
`~/.config/opencode/opencode-fallback-cooldowns.json`. It is written
atomically under an exclusive lock, so concurrent instances and projects can
update it without losing entries.

Only quota/rate-limit failures (HTTP 429, quota/rate-limit error text, or a
matching error name) create a global cooldown. Its duration is resolved in
this order:

1. Provider reset signal: `Retry-After`/`x-retry-after`, then
   `retry-after-ms`/`x-retry-after-ms`, then reset headers such as
   `anthropic-ratelimit-*-reset`, `x-ratelimit-reset*`,
   `x-rate-limit-reset*`, and `x-quota-reset*`.
2. An explicit duration in the error text or response body (for example
   "try again in 20 minutes").
3. Five hours when the error identifies a quota tied to a five-hour window.
4. `rate_limit_cooldown_seconds` (default 3600 seconds, one hour) for a
   generic rate limit or quota error with no reset signal.

`cooldown_seconds` still controls the session-local cooldown used for
ordinary failures; when a session cooldown and a global one both apply, the
later expiry wins. `rate_limit_cooldown_seconds` only changes the generic
global duration in step 4: it never overrides a reset signal, an explicit
duration, or the five-hour quota, and the five-hour quota itself is not
configurable. Set it in the plugin's inline `options` or in the standalone
config file; inline options override file settings. V1 ignores it.

```json
{
  "plugins": [{
    "package": "opencode-runtime-fallback",
    "options": { "rate_limit_cooldown_seconds": 3600 }
  }]
}
```

If every verified fallback candidate is cooling down, V2 owns the exhaustion
and stops the host's native retry for that turn instead of starting another
backoff loop on the last model. For subagents, the single terminal notice is
annotated with `[Model cooldown active]` plus the next availability time, the
next available model, and the blocked models; foreground child coordination
surfaces the same wait message. In the main session, the plugin publishes an
RPC/TUI notification (a toast when notifications are enabled) with the same
next availability time, next available model, and blocked models; the notice is
never added to the model conversation, and the turn still ends with the host's
final failure.

Manually selecting a model clears that model's cooldown, including all of its
variants, and leaves other models' cooldowns intact. Internal fallback and
recovery switches do not clear cooldowns.

This store is V2-only. V1 keeps its existing in-session cooldown behavior, and
V2 compaction or auxiliary requests do not write global cooldowns.

A missing, empty, corrupt, or malformed cooldown file is treated as having no
entries; invalid entries are ignored individually while valid ones are kept.
Diagnostics such as `Ignoring corrupt cooldown store` are written to the plugin
log at `~/.config/opencode/opencode-fallback.log`.

### V2 notification options

The CLI companion defaults to toasts. These options belong in the plugin's
inline `options` (standalone server config files do not configure CLI options):

```json
{
  "plugins": [{
    "package": "opencode-runtime-fallback",
    "options": {
      "notify_on_fallback": true,
      "notify_toast": true,
      "notify_desktop": false,
      "notify_sound": false
    }
  }]
}
```

Desktop and sound alerts are requested while the terminal is blurred and respect
OpenCode's attention settings. Terminals must report focus changes. Setting
`notify_on_fallback: false` on the server suppresses all fallback events.

---

## Setting Up Fallback Models

Add `fallback_models` to any agent in `opencode.json`:

```json
{
  "agent": {
    "coder": {
      "model": "anthropic/claude-opus-4-6",
      "fallback_models": [
        "openai/gpt-5.4",
        "kimi-for-coding/k2p5"
      ]
    }
  }
}
```

When `anthropic/claude-opus-4-6` hits a rate limit or quota error, the plugin automatically retries with `openai/gpt-5.4`, then `kimi-for-coding/k2p5` if that also fails.

A single string is accepted too:

```json
"fallback_models": "openai/gpt-4o"
```

---

## Plugin Config File

Create a config file to control plugin behaviour. The plugin looks for config in these locations in order — first match wins:

| Path | Scope |
|------|-------|
| `.opencode/opencode-fallback.jsonc` | Current project |
| `.opencode/opencode-fallback.json` | Current project |
| `~/.config/opencode/opencode-fallback.jsonc` | All projects (global) |
| `~/.config/opencode/opencode-fallback.json` | All projects (global) |

`.jsonc` files support `//` line comments.

### Full Config Reference

All fields are optional — omit any you want to keep at the default.

```jsonc
{
  // Master switch — set to false to disable the plugin entirely.
  // Default: true
  "enabled": true,

  // HTTP status codes that trigger a fallback to the next model.
  // Default: [429, 500, 502, 503, 504]
  "retry_on_errors": [429, 500, 502, 503, 504],

  // Extra regex patterns matched case-insensitively against error messages.
  // These add to the built-in patterns (rate limit, quota exceeded, etc.).
  // Each string is compiled as a regex. Invalid patterns are silently skipped.
  // Default: []
  // Example: ["billing\\s+suspended", "entity was not found"]
  "retryable_error_patterns": [],

  // Maximum number of fallback models to try before giving up.
  // Default: 10
  "max_fallback_attempts": 10,

  // How long (seconds) a failed model stays in its session-local cooldown
  // before it can be used again. During cooldown the model is skipped in the
  // chain. V2 quota/rate-limit failures also use a persistent global cooldown
  // shared across projects (see "V2 global quota cooldowns").
  // Default: 60
  "cooldown_seconds": 60,

  // V2 only: how long (seconds) a model stays in the persistent global
  // cooldown after a generic rate-limit/quota error with no reset signal.
  // Does not replace cooldown_seconds. Retry-After/reset headers, an explicit
  // duration in the error, and an identified five-hour quota keep priority.
  // Default: 3600 (1 hour)
  "rate_limit_cooldown_seconds": 3600,

  // Time-to-first-token timeout in seconds. If the model produces no output
  // within this window it is aborted and the next fallback is tried.
  // Once the model starts streaming the timeout is cancelled — streaming
  // models are never interrupted.
  // Set to 0 to disable timeouts entirely.
  // Default: 30
  "timeout_seconds": 30,

  // Show a toast notification in the UI when the plugin switches models
  // or exhausts the fallback chain.
  // Default: true
  "notify_on_fallback": true,

  // Global fallback chain. Used by agents that don't define their own
  // fallback_models in opencode.json.
  // Accepts a string (single model) or an array of strings.
  // Default: []
  "fallback_models": [],

  // Rewrite intermediate native subagent errors as fallback-in-progress notices
  // and omit stale duplicates after recovery. Final model failures pass through.
  // Normal and background calls keep native child sessions with their parentID;
  // background children are not archived. Set false for raw native notices.
  // Default: true.
  "foreground_task_fallback": true,

  // V2 only: allow compaction to fall back to other models. When false,
  // compaction stays on the running model and native retries are preserved.
  // V1 ignores this option and keeps its legacy compaction fallback behavior.
  // Default: false. Set true to opt in to compaction fallback.
  "compaction_fallback": false
}
```

### Per-Agent vs Global Chain

`fallback_models` can be defined in two places:

1. **Per-agent** — inside the agent block in `opencode.json` (highest priority)
2. **Global** — in the plugin config file above (used as fallback when no per-agent list is set)

A non-empty per-agent list always wins. If an agent defines its own non-empty list, the global list is ignored entirely for that agent. An empty list falls back to the global chain.

```
opencode.json agent.fallback_models   ← takes priority
opencode-fallback.jsonc fallback_models  ← used if no per-agent list
(nothing)                                ← error passes through to user
```

### Agents defined in Markdown

Markdown-defined agents use the same fallback mechanism as JSON-defined
agents. No linking step is needed: OpenCode loads the agent, and the plugin
resolves its fallback chain by agent name.

For example, define `.opencode/agents/custom-review.md`:

```markdown
---
description: Review code changes
mode: subagent
model: anthropic/claude-sonnet-4-6
---
Review the changes and report actionable findings.
```

Then add a per-agent chain under that same name in `opencode.json`:

```json
{
  "agent": {
    "custom-review": {
      "fallback_models": ["openai/gpt-5.4"]
    }
  }
}
```

The Markdown prompt remains the agent's instructions; it does not override
fallback selection. A non-empty per-agent JSON chain takes precedence over
the plugin's global chain. Without one, the global chain applies. Put
`fallback_models` in JSON as shown: Markdown frontmatter handling varies
between OpenCode versions. This configuration is verified with local mock
providers on OpenCode 1.18.35.

---

## How It Works

### Foreground subagents that enter provider retry

OpenCode's native task tool can throw `Task cancelled` when its child is
aborted. On the normal tool path, `tool.execute.after` is only called after a
successful return, so it cannot reliably replace that cancellation with a
fallback result. The plugin therefore uses its own foreground task loop by
default (verified against OpenCode 1.18.35's tool registry/lifecycle).

No extra flag is required. Configure your fallback chain as usual, for example
in `opencode-fallback.jsonc`:

```jsonc
{
  "fallback_models": ["openai/gpt-5.4"]
}
```

The plugin registers a replacement `task` tool. The parent awaits a single
promise throughout the handoff: a retry signal selects a fallback, the loop
aborts and awaits its own child prompt, then synchronously prompts the same
child on the fallback with a short continuation. The original task is sent
once; retries retain the session history and completed tool results instead
of appending another copy of the task. Only the final answer is returned to
the parent. If a transport failure happened before OpenCode saved the task,
the retry sends the original instructions until their presence in history is
confirmed.
Workspace-wide rate-limit errors skip other models on the blocked provider.
If no suitable fallback exists, provider retries continue on the original
request. Real user cancellation still stops the task.

The replacement supports foreground tasks and `task_id` continuation, inherits
parent session restrictions, and uses the selected agent's permissions.
It does not support native background jobs or promotion. Prompts are sent as
text; the native task tool's `@file` expansion is not replicated. Slash-command
subtasks that invoke OpenCode's built-in task directly are not replaced.
Set `"foreground_task_fallback": false` to use OpenCode's native task tool;
native foreground child retries then remain attached to the provider.
Quit and restart OpenCode after changing the option or updating the plugin;
already-running native tasks cannot be transferred into this loop.

The regression harness runs against the installed OpenCode binary with local
mock providers: `bun run test:integration`.
It verifies that a rate-limited child switches providers, the task remains
`completed`, and the parent receives the backup answer without `Task cancelled`.

```
Primary model fails (rate limit, quota, model not found, …)
  └─▶ Abort the in-flight request
  └─▶ Continue the existing session with fallback_models[0]
        └─▶ If that also fails → fallback_models[1] → …
              └─▶ All fallbacks exhausted → surface error to user
```

**TTFT timeout** — each assistant request gets a fresh first-token window, including later turns, requests after tool calls, and auto-compaction that starts mid-turn. Repeated updates for the same message do not reset that window. If no token arrives by the deadline the model is considered hung and the next fallback is tried. Actively streaming models are never interrupted.

**Cooldown & auto-recovery** — failed models enter cooldown. On the next prompt the plugin checks whether the primary model's cooldown has expired and, if so, automatically switches back.

**Retry continuation** — automatic retries add a short continuation message
to the same session. The fallback model receives the original instructions,
conversation history, and completed tool results without another copy of the
full task prompt. Existing history still contributes to the model's input
context; this avoids prompt duplication rather than removing that history.

**Compaction-aware fallback on v1** — when `/compact` fails, the plugin detects
`agent: "compaction"` and retries via `session.summarize`, since compaction
messages cannot be replayed with `promptAsync`. Fallback models are resolved
per-agent or from the global chain. Successful `session.compacted` events
clear fallback tracking state.

Configure a compaction-specific chain on either host. On v1, leave
`agent.compaction.model` unset for model switching:

```json
{
  "agent": {
    "compaction": {
      "fallback_models": ["openai/gpt-5.4", "anthropic/claude-sonnet-4-6"]
    }
  }
}
```

OpenCode v1 prefers a pinned `agent.compaction.model` over the model sent to
`session.summarize`. When that pin prevents the requested fallback, the
plugin logs an actionable error, shows a toast if notifications are enabled,
and skips re-dispatch rather than repeatedly running the failed model.
It does not change your agent's pinned model. Remove the pin and restart
OpenCode v1 to enable compaction model switching. V2 uses summary injection
and supports a pinned initial compaction model without changing the pin.

---

## Built-in Error Patterns

These errors trigger fallback automatically without any configuration:

| Error type | Trigger |
|------------|---------|
| Rate limit | HTTP 429, "rate limit", "too many requests" |
| Quota | "quota exceeded", "quota protection", "usage limit reached", "credit balance too low" |
| Service unavailable | HTTP 503/529, "service unavailable", "overloaded", "temporarily unavailable" |
| Server error | HTTP 500, 502, 504 |
| Model not found | "model not found", "model not supported", "model is not available" |
| Missing API key | API key not configured for the provider |

Add your own via `retryable_error_patterns` in the config file.

---

## Development

```bash
bun install        # install deps
bun test           # run tests
bun run build      # compile to dist/
bun run typecheck  # type check without emitting
bun run test:integration # local mock providers against installed OpenCode
bun run test:integration:v2 # requires a v2 binary; includes compaction, notifications, and real CLI checks
```

If your default binary is v1, set `OPENCODE_V2_BIN` to a v2 binary path for
`test:integration:v2`. Each host harness uses an isolated temporary configuration
and local providers. Unit tests exercise both implementations.

Additional host regressions: `bun run foreground-task.integration.ts --model-scoped`,
`--markdown-global`, `--markdown-json`, and `--main-session`. The V2
`--foreground-task`, `--foreground-cascade`, and `--native-exhausted` scenarios
assert that retry notices do not relaunch the child, native `parentID` is kept,
and the final model failure still reaches the parent. `--background-resume`
asserts that resuming a native child keeps host-owned delivery and produces one
final notification. These cases verify continuation without duplicating the
original task and preservation of completed tool results.

## License

MIT
