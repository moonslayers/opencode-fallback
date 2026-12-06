# Background delivery ownership

## Decision table

| Call shape | Execution owner | Final delivery |
|---|---|---|
| New `background: true` call on a supported host | Plugin-owned parentless child | One synthetic `<subagent>` |
| Resume a plugin-owned parentless child | Plugin-owned child | One synthetic `<subagent>` |
| Resume a native child with `parentID` | OpenCode native subagent job | One native `<background-result>` |
| Host without archived-session support | OpenCode native subagent job | Native delivery |

`shouldUseNativeBackground` uses the existing child's `parentID` as the ownership signal. A native child is not reparented or archived to force plugin delivery, because archiving does not suppress the host's background-result report.

## Owned child archival

`archiveOwnedChild` uses a narrow compatibility type for `session.update({ archived: true })`, then reads the session back and requires `time.archived`. If the update is rejected or silently ignored, the incomplete child is removed before the prompt starts. A resumed parentless owned child is re-archived if necessary.

The host capability gate keeps older hosts on native background behavior instead of attempting an owned child that cannot be hidden from main-session history.

## Execution and result flow

- `runOwnedBackgroundSubagent` creates or resumes the parentless child, reports progress, prompts it, waits for fallback, and returns a completed native-shaped result.
- `startBackgroundSubagent` hands off as soon as the child session is reported and schedules final delivery.
- `finalOutcome` returns no plugin delivery when the native run reports `status: "running"`, because the host owns that job's notification.
- Plugin-owned runs return a completed result, so the plugin sends one synthetic outcome with a stable per-call ID.

## Preserved behavior

Permission assertions, agent validation, model overrides, inherited permissions, nesting depth, cancellation, and completed tool results remain part of the subagent contract. Delivery ownership must not bypass them.

## Pitfalls

- Do not archive a native resumed child and assume that removes duplicate delivery; `parentID` controls host reporting.
- Do not schedule both native and synthetic delivery for the same call.
- Do not treat a successful `session.update` response as proof that the field was persisted.
- Do not create an owned child before knowing the host can archive it.
