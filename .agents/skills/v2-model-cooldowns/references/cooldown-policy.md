# Cooldown policy

`quota-policy.ts` decides how long a model cools down; `error-classifier.ts` decides whether an error is quota/rate-limit shaped. Both are pure.

## Qualifying errors

Only quota/rate-limit failures create a global cooldown. `resolveQuotaCooldownMs` returns `undefined` otherwise:

- HTTP 429, from `statusCode`, `status`, `data.statusCode`, or a status pattern in the message.
- Quota/rate-limit text: `rate limit`, `too many requests`, `quota`, `usage limit`, `resource exhausted`, requests/tokens per minute, insufficient quota/credits/funds/balance, billing hard limit.
- A matching error name (`rateLimit`, `quota`, `tooManyRequests`, `resourceExhausted`).

A 503 with `Retry-After`, an auth error, or a generic message never cools down, even when reset headers are present.

## Duration priority

1. Provider reset signal, from headers collected off the error, its `response`, `data`, nested `error`/`cause`, and the correlated header source: `retry-after`/`x-retry-after`, then `retry-after-ms`/`x-retry-after-ms`, then reset headers (`anthropic-ratelimit-*-reset`, `x-ratelimit-reset*`, `x-rate-limit-reset*`, `x-quota-reset*`).
2. Explicit duration in error text or response body (`try again in 20 minutes`, `retry_after: 90`).
3. Five hours when the text names a 5-hour quota window.
4. `rate_limit_cooldown_seconds` (default 3600 s, one hour) for any other quota/rate-limit failure.

Numeric reset values are epoch ms at ≥1e12, epoch seconds at ≥1e9, otherwise seconds from now. Durations and HTTP dates are also accepted.

## Generic cooldown configuration

`rate_limit_cooldown_seconds` only replaces the final fallback in the priority list. It does not replace `cooldown_seconds`, which still governs the session-local cooldown for ordinary failures; when a session cooldown and a global one both apply, the later expiry wins. Steps 1–3 keep priority, and the five-hour quota is not configurable. Inline plugin options override the standalone config file, and V1 ignores the option.

## Explicit-duration scoring

Each duration match is scored by nearby words: reset/retry/wait/cooldown/available/expires/until raise it; `window`, `period`, `interval`, `per`, `every` lower it. Negative-score candidates are discarded, then highest score wins, ties by longest duration. This keeps a rolling-window length from becoming the cooldown.

## Correlated quota signal

The `http.response` hook stores headers only for primary traffic on the tracked session and current model, and only when a header name matches retry/reset/quota. The signal is keyed by session + kind + model, consumed once, and discarded after 10 seconds. Headers can arrive before the failing response surfaces; a stale signal must not steer a later request. The hook never reads `response.body`, which may stream indefinitely. The correlated headers are applied last, so they win over header copies embedded in the error.

## Provider-wide limits

`isProviderWideRateLimitError` is deliberately narrow: a named model limit (`rate limit for X`) is not provider-wide, and only a workspace input-tokens-per-minute message is. When true, candidate selection skips every model on the failing provider.

## Pitfalls

- Reset headers from title/generate requests, another session, or another model must not set this cooldown; the signal key enforces it.
- `retry-after` is seconds or an HTTP date; `retry-after-ms` is milliseconds. Do not mix them.
- Do not treat every retryable error as a quota error: only the classifier above persists a global cooldown.
- Error-body extraction stops at depth 4 and only descends through `response`, `data`, and `error`.

## Invariants

- Duration resolution is pure and deterministic with an injected clock.
- A resolved duration is always positive; zero or negative values are rejected.
