---
name: v2-subagent-fallback
description: Use when debugging or changing OpenCode V2 subagent fallback notices, native background-result delivery, or plugin-owned background child archival in this repository.
---

# V2 subagent fallback

## Mental model

Normal subagents keep OpenCode's native child sessions and `parentID`. The plugin leaves execution native and rewrites intermediate `<background-result kind="subagent" state="error">` notices in the parent's model context while fallback is pending. Notice state belongs to a message and child request, not to the child forever: resuming a child must not resurrect old retry errors.

Background delivery has two owners. New plugin-owned children are parentless and archived, so the plugin sends one synthetic `<subagent>` outcome. Resuming a native parented child keeps host-owned `<background-result>` delivery; the plugin must not send a second outcome.

## Entry points

- `v2.ts`: session events, notice lifecycle, and context rewriting.
- `v2-foreground-task.ts`: tool wrapping, delivery ownership, and archived child creation.
- `v2-background-task.ts`: handoff, recovery, and final delivery.
- `v2.integration.ts`: real-host assertions for foreground, background, resume, reload, and cancellation.

## Rules

- Never infer success from `session.idle`; use terminal execution events or a verified session outcome.
- Never deduplicate by notice text across child requests.
- Never synthetic-deliver the outcome of a native parented child.
- Verify persisted archive state; an accepted update call is not proof.

## Route

| Read when | File |
|---|---|
| Changing retry notices, stale suppression, duplicate handling, or terminal event tracking | `references/notice-lifecycle.md` |
| Changing background execution, native resume, permissions, model selection, or archival | `references/background-delivery.md` |
| Changing real-host assertions, notification envelopes, reload, or cancellation behavior | `references/host-integration.md` |
