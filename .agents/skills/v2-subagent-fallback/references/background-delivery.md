# Background delivery ownership

## Decision table

| Call shape | Execution owner | Final delivery |
|---|---|---|
| Any `background: true` call | OpenCode native subagent job (child keeps `parentID`) | One native `<background-result>` |
| Resume a native child with `parentID` | OpenCode native subagent job | One native `<background-result>` |
| Host without native background support | OpenCode native subagent job | Native delivery |

Ownership is read from the existing child's `parentID`: a child that retains `parentID` executes and delivers natively, and it is never reparented or archived to force plugin delivery, because archiving does not suppress the host's background-result report. If reading `parentID` fails or is ambiguous, the native default applies (fail closed): treat the child as native and never synthesize an outcome for it.

## Execution and result flow

- All subagents retain `parentID` and use native execution.
- No parentless children are created; no archival for subagents.
- Intermediate host error/cancelled reports are rewritten in the model context while fallback is active.
- There is a single final native background-result delivery; no synthetic delivery for native children.

## Preserved behavior

Permission assertions, agent validation, model overrides, inherited permissions, nesting depth, cancellation, and completed tool results remain part of the subagent contract. Delivery ownership must not bypass them.

## Pitfalls

- Do not archive a native resumed child and assume that removes duplicate delivery; `parentID` controls host reporting.
- Do not schedule both native and synthetic delivery for the same call.
- Do not treat a successful `session.update` response as proof that the field was persisted.