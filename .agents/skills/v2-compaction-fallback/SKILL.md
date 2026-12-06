---
name: v2-compaction-fallback
description: Use when changing or debugging OpenCode V2 compaction fallback, temporary child sessions, snapshot cloning, or compaction integration coverage.
---

# V2 compaction fallback

## Mental model

Compaction is intercepted in `v2-compaction.ts`; it is not replayed as an ordinary prompt. Each attempt runs in a temporary child with the saved system, messages, and options, with tools removed. Only a validated summary is returned to the parent compaction hook. `v2.ts` owns installation, chain selection, TTFT/cancellation, and event routing.

## Entry points

- `v2.ts`: setup gate, chain resolution, hook registration, and event stream.
- `v2-compaction.ts`: child lifecycle, snapshots, retries, TTFT, and request sanitization.
- `v2-compaction.test.ts`: lifecycle and clone regressions.
- `v2.integration.ts`: real-host compaction scenarios and parentless-child cleanup.

## Invariants and pitfalls

- `compaction_fallback` defaults to `false`; v1 ignores it. Compaction integration scenarios must opt in explicitly.
- Children must be parentless. Finished native children can be reported to their parent and wake an extra turn. While running, a child may briefly appear as a top-level session.
- Cleanup checks must filter by `metadata.compaction` or the child title, not `parentID`.
- Do not use plain `structuredClone` for request snapshots: it strips `Media.Asset` prototypes. Clone arrays, plain objects, and mutable built-ins; reconstruct only recognized `Asset` instances; copy recognized `Message` instances as data shells; share unknown classes by identity to preserve private slots.
- Preserve runtime-only `Media.Asset.headers`; `toJSON()` omits them.
- Snapshot before the first `await`, and give each child request a fresh clone.
- Keep tools absent from child context and HTTP payloads. Never send the ordinary fallback continuation prompt during compaction.
