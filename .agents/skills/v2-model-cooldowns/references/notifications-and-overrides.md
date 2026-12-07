# Notifications and overrides

`v2-notifications.ts` emits the RPC event, `fallback-rpc.ts` defines its schema and display text, `tui.ts` renders it, and `v2.ts` decides when to emit and how to treat selection events.

## RPC notification

The event is `notification` on RPC `opencode-fallback`. Cooldown fields (`nextAvailableAt`, `nextAvailableModel`, `blockedModels`) are included only on exhaustion; ordinary fallback notifications omit them so the payload stays byte-identical. `notify_on_fallback: false` registers a no-op notifier: no event is emitted, but exhaustion state and retry suppression still apply.

`reportCooldownExhausted` dedupes by request token (`cooldownRequestID`, else `requestToken`), because planning at retry, step failure, and execution failure can observe the same exhaustion. Delivery failures are logged and swallowed.

## Where notices surface

- Main session: RPC/TUI toast with the next availability, next model, and blocked models; the conversation is untouched and the turn still ends in the host's failure.
- Subagent: the host's single terminal `<background-result ... state="error">` notice is enriched in place with `[Model cooldown active]` and the same wait text. Never append a second notice; skip if the marker is already present.
- Foreground child coordination: `cooldownFailure` surfaces the same message when no recovered output exists.

The TUI presents a cooldown toast but does not queue it for restore, since the native error toast follows `execution.failed` and would duplicate it.

## Manual selection override

`session.model.selected` has no origin. `switchModelInternal` first pushes a marker `{sessionID, canonical model, at}`; the handler consumes a matching marker and keeps cooldowns. Without a marker it clears the canonical key (all variants) and refreshes the snapshot. Markers expire after 10 seconds and are removed if the switch throws, so a lost event cannot mask a later manual choice forever.

Do not widen the marker TTL to "fix" a race: it directly increases the window in which a real manual selection is ignored.

## Pitfalls

- Do not clear cooldowns for internal fallback or recovery switches.
- Do not add the toast or RPC payload to `context.messages`.
- Do not dedupe notices by text; use request/notice identity.
- The enriched subagent notice is the host's notice, not a new delivery.

## Invariants

- Notifications never reject the fallback flow.
- One cooldown notice per request, and one terminal notice per child delivery.
- A manual selection affects exactly one canonical model key.
