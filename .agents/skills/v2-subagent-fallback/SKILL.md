---
name: v2-subagent-fallback
description: Use when debugging or changing OpenCode V2 subagent fallback notices, notice lifecycle, and native background-result delivery in this repository.
---

# V2 subagent fallback

## Mental model

All subagents retain OpenCode's native child sessions and `parentID`; the plugin never creates parentless children. Execution stays native. While fallback is pending, the plugin only rewrites the intermediate `<background-result kind="subagent" state="error">` notice in the parent's model context. Final delivery is the host's single native `<background-result>`: there is never synthetic delivery for a native parented child, and a synthetic `<subagent>` outcome is defensive and only possible for a confirmed parentless legacy child.

Notice state belongs to a message and child request, not to the child forever: resuming a child must not resurrect old retry errors. Because the child keeps `parentID`, the host owns terminal delivery and the plugin's notice rewrite needs no ownership of the session.

## Entry points

- `v2.ts`: session events, notice lifecycle, and context rewriting.
- `v2-foreground-task.ts`: tool wrapping and native delivery ownership.
- `v2-background-task.ts`: handoff, recovery, and final delivery.
- `v2.integration.ts`: real-host assertions for foreground, background, resume, reload, and cancellation.

## Rules

- Never infer success from `session.idle`; use terminal execution events or a verified session outcome.
- Never deduplicate by notice text across child requests.
- Never synthetic-deliver the outcome of a native parented child.
- Verify persisted state; an accepted update call is not proof of what was written.

## Route

| Read when | File |
|---|---|
| Changing retry notices, stale suppression, duplicate handling, terminal event tracking, or post-reload activity inference | `references/notice-lifecycle.md` |
| Changing background execution, native resume, permissions, model selection, or archival | `references/background-delivery.md` |
| Changing real-host assertions, notification envelopes, reload, or cancellation behavior | `references/host-integration.md` |
