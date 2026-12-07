# Notice lifecycle

## State model

`v2.ts` tracks two related structures:

- `subagentNotices` keyed by parent session, stable message identity, part, and notice offset. Each record moves through `retrying`, `stale`, and `final`.
- `subagentTerminals` keyed by child session. It preserves terminal event timestamps and the child request that produced them.

A notice first seen during an admitted fallback is `retrying`. A terminal success, failure, or interruption supersedes intermediate notices from that request and marks them `stale`. The terminal notice itself remains `final` and passes through unchanged.

## Event ordering

- `session.step.failed` can admit a fallback before execution settles.
- `session.execution.failed` either dispatches the next model or records a terminal failure.
- `session.execution.succeeded` records a terminal success.
- `session.execution.interrupted` records a user interruption; plugin-owned TTFT interrupts are excluded by `expectedInterrupts`.
- `session.idle` only settles activity. It is not evidence of success and must not mark a child recovered.

Terminal events are recorded only for primary requests so title, generation, or compaction traffic cannot mutate subagent notice state.

## Rewrite decisions

1. An intermediate `error` or `cancelled` notice for a retrying child becomes `state="running"` with a no-relaunch instruction; only the terminal notice keeps its own state.
2. A stale notice becomes a short placeholder.
3. A final notice passes through unchanged.
4. An exact duplicate final notice is omitted only when it belongs to the same delivery scope and child request.

`requestStartedAt` separates repeated use of the same child. `deliveryScope` separates explicit parent turns. Stable message IDs and parent-session timestamps distinguish old intermediate notices from a later terminal notice; message/part position is only a fallback when IDs are absent.

## Reload inference

After a reload that loses in-memory notice state, infer child activity from session metadata instead of assuming a terminal outcome: the child is busy when `busy` is defined and (`idle` is absent or `busy` > `idle`), and any other shape counts as idle. If `session.get` fails or times out, fail open and leave the notice as-is rather than hiding or inventing a result.

## Pitfalls

- Do not clear stale records when a child starts another request.
- Do not use one history-wide `Set<string>` for duplicate detection.
- Do not treat `session.idle` after `session.execution.failed` as recovery.
- Keep notice keys scoped by parent session to avoid collisions when message IDs are unavailable.

## Regression coverage

The focused cases in `v2.test.ts` cover idle-after-failure, child reuse after recovery, identical final failures from separate child requests, same-request duplicate final notices, disabled rewriting, and stale omission. The exhausted real-host scenario verifies that only the final error reaches the parent.
