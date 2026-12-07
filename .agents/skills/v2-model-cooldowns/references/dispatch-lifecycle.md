# Dispatch lifecycle

`v2.ts` orchestrates; `fallback-state.ts` is the pure selection/planning layer.

## Two layers

`FallbackState` per session: `originalModel`, `currentModel`, `fallbackIndex`, `failedModels` (full model name -> failure time), `attemptCount`, `pendingFallbackModel`. The global snapshot supplies absolute expiries keyed canonically.

Effective cooldown for a model is the maximum of the active session expiry (`failedAt + cooldown_seconds * 1000`) and the global expiry, because the model is available only when both clear. Variants collapse to the same key.

## Candidate selection

`selectFallbackCandidate` scans strictly after `fallbackIndex`, skipping the current model (an immediate retry would loop) and, when a provider-wide limit was detected, every model on that provider. The first non-cooled candidate wins. If all remaining candidates are cooled, it returns the earliest expiry, the model that frees first (ties alphabetical), and the sorted blocked keys.

`planFallback` checks `max_fallback_attempts` before scanning, so an attempt-limit failure carries no cooldown info. Plans are pure; `commitFallback` rejects a plan whose `failedModel` is no longer the session's `currentModel`. Applying a plan records the failed model at `Date.now()`, increments attempts, and advances index/current/pending.

## Pre-dispatch guard

Runs from the `prompt` hook only when the session has no state yet (brand-new sessions, subagents included), and only if the global store has live entries. It is the last point before admission: the host already created and selected the session.

1. Read the host session model and agent; require both.
2. Resolve the agent's configured chain and filter it through verified inventory.
3. Re-read cooldowns after the inventory await; abort if the model is no longer cooled or state appeared.
4. Select a candidate using an empty `FallbackState(initialModel)`.
5. If none, do nothing: the cooled model gets its one attempt.
6. Otherwise `switchModelInternal`, then seed state with `originalModel = initialModel`, `currentModel = candidate`, and its chain index.

It records no cooldown, consumes no attempt, and never prompts, waits, or interrupts. A failed switch leaves the session untouched; if state appears or the plugin is disposed after the switch, it does not seed state.

## Inventory trust

`inventory` maps `provider/model` to enabled variant IDs; `undefined` means untrusted. Untrusted inventory makes every candidate unavailable, so the plugin keeps native retry and reports no cooldown. It refreshes with a 30-second TTL when trusted, 5 seconds when not, on model/provider updates, and forcibly right before committing a dispatch.

## Retry suppression and dispatch

The `retry` hook acts only for primary requests matching the tracked agent and current model. If planning yields a pending fallback, or exhaustion was recorded, or recovery already owns the turn and the error is retryable, it sets `retry: false`. Otherwise it leaves the host decision untouched.

After the failed execution settles, dispatch waits for the host, revalidates inventory, re-plans if the planned model vanished, and aborts with a final notice when everything is cooled. Otherwise it switches, commits before prompt admission, and sends the continuation prompt once with plugin metadata. Timeout-driven fallback records no quota cooldown because there is no provider error, but it still consumes an attempt.

## Prompt recovery

On a later prompt, if the host model differs from tracked `currentModel`, a manual selection happened and the state is dropped. If `originalModel` differs from current and the original is not cooled (session or global), it switches back and resets state; otherwise it resets only attempts and index, keeping cooldowns.

## Pitfalls

- Do not suppress native retry just because a chain is configured; only verified candidates may.
- Do not dispatch a plan whose candidate vanished after an inventory refresh; re-plan and compare identity.
- Do not let compaction, title, or generate requests own cooldown retries: `requestKind` must be `primary`.
- Do not record the same quota failure twice; one request token records once.
- Session-local cooldown is not persisted; a reload starts it empty.

## Invariants

- The pre-dispatch switch preserves the host session, `parentID`, and history.
- Cooldown exhaustion is reported only when the verified chain is non-empty.
- State advances only after the model switch succeeds, and before prompt admission.
