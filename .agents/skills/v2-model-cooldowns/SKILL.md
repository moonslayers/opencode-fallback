---
name: v2-model-cooldowns
description: Use when changing or debugging OpenCode V2 model cooldowns, quota/rate-limit persistence, pre-dispatch model selection, or cooldown exhaustion notifications in this repository.
---

# V2 model cooldowns

## Mental model

Two layers answer different questions. Per-session `FallbackState` (`fallback-state.ts`) holds chain order, failed models, and attempt counts; the global persistent store (`cooldown-store.ts`) holds model health (expiry and reason) shared by every agent, session, instance, and project. The host creates and chooses the child session, and the `prompt` hook is the last pre-dispatch point: cooldown intervention there must act on the existing session, with a verified inventory.

## Rules

- V2 only. The global store is wired through `v2.ts`; V1 keeps its in-session cooldown.
- Never intervene without a verifiable model inventory. Untrusted inventory keeps native retry and emits no cooldown notice.
- Switch models only through `switchModelInternal`, which marks the expected selection event as internal.
- Preserve the host session: never create or reparent it, keep `parentID` and history, and send the continuation prompt once, never the original task again.
- UI/RPC notices stay out of `context.messages`.
- A manual selection clears only the selected canonical `provider/model`, variants included; internal switches never clear cooldowns.

## Policy and current behavior

Duration priority: provider reset signal > explicit duration > identified 5-hour quota > generic rate limit (`rate_limit_cooldown_seconds`, default 3600 s).

- `rate_limit_cooldown_seconds` only sets the generic duration; it does not replace session-local `cooldown_seconds`, and the 5-hour quota stays fixed.
- Cooled initial model with a fresh candidate: switch before the first call, without recording a cooldown or consuming an attempt.
- Every verified candidate cooled: the current model gets one attempt; on failure native retry is suppressed and one terminal notice reports the wait.

## Route

| Read when | File |
|---|---|
| Resolving a cooldown duration, parsing reset headers, or correlating a quota signal | `references/cooldown-policy.md` |
| Changing the store file, locking, corruption handling, or cross-instance visibility | `references/persistent-store.md` |
| Changing candidate selection, the pre-dispatch guard, retry suppression, dispatch, or prompt recovery | `references/dispatch-lifecycle.md` |
| Changing cooldown toasts, terminal notice text, or manual-selection overrides | `references/notifications-and-overrides.md` |
