# Host integration contracts

## Notification envelopes

OpenCode uses `<background-result kind="subagent" ...>` for native child outcomes. The plugin uses `<subagent ...>` for its own background outcomes and recovered foreground tool results. Both can carry `running`, `completed`, `error`, or `cancelled` states.

The integration helper `subagentDeliveries` reads both transcript and inbox, parses both envelope kinds, and deduplicates by synthetic item ID. Assertions must count both kinds or a duplicate plugin delivery can hide behind a native one.

## Foreground assertions

The native foreground scenarios verify that:

- the child retains the parent's `parentID`;
- the child does not appear in the main-session list;
- intermediate failures are rewritten to fallback-in-progress;
- the orchestrator never emits the duplicate relaunch tool call;
- an exhausted chain delivers exactly one real terminal error;
- the original task appears once and completed tool results survive continuation.

A TTFT-interrupted primary emits a cancellation notice rather than a retryable error, so foreground assertions must not require a fallback-in-progress error notice for that path.

## Native background assertions

Background scenarios verify the child retains `parentID`, no plugin-created parentless child appears, and exactly one native `<background-result>` delivery. Exhaustion and cancellation each deliver one final native outcome. The "no synthetic `<subagent>`" assertion applies to these native parented scenarios; a synthetic `<subagent>` can only appear for a confirmed parentless legacy child.

## Native resume assertions

The native-resume scenario first creates a normal native child, then resumes that exact session with background execution. It verifies retained `parentID`, no duplicate relaunch, one native `<background-result>`, and no plugin `<subagent>` duplicate for the resumed call.

## Reload and cancellation

In-process reload rebinds pending plugin deliveries to the newest active lease. Cold restart loses in-memory delivery jobs. Unowned failed or interrupted children use an unchanged-outcome grace window so an admitted continuation is not reported prematurely. Native cancellation must still produce one cancelled outcome without carrying a stale child answer.

## Pitfalls

- Do not count only `<subagent>` envelopes when validating native resume.
- Do not infer child ownership from archive state; use `parentID` and plugin metadata.
- Do not assume historical child outcomes belong to the latest call; scope resume assertions to the resumed description or request.
- Keep real-host assertions aligned with package scenarios so every advertised scenario is executable.
