# Persistent cooldown store

`cooldown-store.ts` owns the cross-process file; `v2.ts` re-reads a snapshot before each decision.

## File

`~/.config/opencode/opencode-fallback-cooldowns.json`, resolved from the home directory at call time and never cached at module load. Payload: `{ version, updatedAt, cooldowns: { "provider/model": { expiresAt, reason? } } }`. Only expiry and reason persist; attempt counts, chain index, and pending plans stay in memory per session.

## Canonical keys

`canonicalizeModelKey` trims and strips everything from `#`, so `provider/model`, `provider/model#high`, and `provider/model#default` share one entry. Reads and writes canonicalize; duplicate keys already on disk merge keeping the later expiry. Selecting any variant manually clears the shared entry.

## Locked atomic writes

Mutations are read-modify-write under an exclusive lockfile (`<file>.lock`, created `wx`, mode 0600, owner token `pid-random`). They write a temp file in the same directory, fsync it, rename over the target, chmod 0600, and best-effort fsync the directory; the directory is created 0700. The lock is released only if its token still matches.

A lock is recovered when its mtime is older than 30 seconds or its recorded owner process is dead. A live lock is respected: after a 5-second timeout the operation returns `undefined` and logs a diagnostic instead of throwing. Retry delay is 10ms.

## Reads, pruning, and corruption

- `readCooldownSnapshot` filters expired entries in memory but does not rewrite the file. `recordCooldown`, `clearCooldowns`, and `pruneExpiredCooldowns` hold the lock and prune expired siblings in the same write.
- `recordCooldown` ignores a missing/invalid expiry or an already-expired one without writing.
- Missing, empty, corrupt, or malformed files read as empty with a diagnostic; invalid entries are skipped individually while valid ones survive.
- Keys `__proto__`, `constructor`, and `prototype` are rejected so file content cannot pollute prototypes.
- Operation failures are diagnostics, never exceptions: the fallback flow continues.

## Pitfalls

- Do not cache the snapshot. Another instance or project may write at any moment; refresh before planning, guarding, and prompt recovery.
- Do not treat an accepted write call as proof: read the file back when the result matters.
- Do not hold the lock across an await; the store API is synchronous by design.
- Expiry values are absolute epoch ms. Session-local cooldowns are relative to the failure timestamp and are computed separately.

## Invariants

- Concurrent instances merge updates; entries are never lost to a stale read-modify-write outside the lock.
- Expired entries never block selection even if they remain on disk.
