import { describe, expect, test } from "bun:test"
import { resolveQuotaCooldownMs, resolveRateLimitCooldownMs } from "./quota-policy"
import { FIVE_HOUR_QUOTA_COOLDOWN_MS, RATE_LIMIT_COOLDOWN_MS } from "./constants"

const NOW = Date.parse("2026-01-01T00:00:00Z")
const rateLimited = { statusCode: 429, message: "Too many requests" }

describe("resolveQuotaCooldownMs", () => {
	describe("#given Retry-After headers", () => {
		test("#then parses delay seconds", () => {
			expect(
				resolveQuotaCooldownMs(rateLimited, { headers: { "retry-after": "120" }, now: NOW })
			).toBe(120_000)
		})

		test("#then parses an HTTP date", () => {
			expect(
				resolveQuotaCooldownMs(rateLimited, {
					headers: { "Retry-After": "Thu, 01 Jan 2026 00:30:00 GMT" },
					now: NOW,
				})
			).toBe(30 * 60_000)
		})

		test("#then reads headers from a Headers instance case-insensitively", () => {
			const headers = new Headers({ "Retry-After": "90" })
			expect(resolveQuotaCooldownMs(rateLimited, { headers, now: NOW })).toBe(90_000)
		})

		test("#then reads headers from a Map", () => {
			const headers = new Map([["RETRY-AFTER", "45"]])
			expect(resolveQuotaCooldownMs(rateLimited, { headers, now: NOW })).toBe(45_000)
		})

		test("#then prefers Retry-After over a duration in the message", () => {
			const error = { statusCode: 429, message: "Rate limit exceeded, resets in 2 hours" }
			expect(
				resolveQuotaCooldownMs(error, { headers: { "retry-after": "120" }, now: NOW })
			).toBe(120_000)
		})

		test("#then reads Retry-After embedded in the error", () => {
			expect(
				resolveQuotaCooldownMs(
					{ statusCode: 429, headers: { "retry-after": "60" } },
					{ now: NOW }
				)
			).toBe(60_000)
		})

		test("#then reads Retry-After from nested response headers", () => {
			expect(
				resolveQuotaCooldownMs(
					{ statusCode: 429, response: { headers: { "retry-after": "30" } } },
					{ now: NOW }
				)
			).toBe(30_000)
		})
	})

	describe("#given provider reset headers", () => {
		test("#then parses an Anthropic RFC 3339 reset", () => {
			expect(
				resolveQuotaCooldownMs(rateLimited, {
					headers: { "anthropic-ratelimit-requests-reset": "2026-01-01T02:00:00Z" },
					now: NOW,
				})
			).toBe(2 * 60 * 60_000)
		})

		test("#then parses an OpenAI duration reset", () => {
			expect(
				resolveQuotaCooldownMs(rateLimited, {
					headers: { "x-ratelimit-reset-tokens": "6m0s" },
					now: NOW,
				})
			).toBe(6 * 60_000)
		})

		test("#then parses an epoch-seconds reset", () => {
			expect(
				resolveQuotaCooldownMs(rateLimited, {
					headers: { "x-ratelimit-reset": "1700000300" },
					now: 1_700_000_000_000,
				})
			).toBe(300_000)
		})

		test("#then ignores an unparseable header and uses the message", () => {
			expect(
				resolveQuotaCooldownMs(
					{ statusCode: 429, message: "Quota exceeded; resets in 10 minutes" },
					{ headers: { "retry-after": "not-a-date" }, now: NOW }
				)
			).toBe(10 * 60_000)
		})
	})

	describe("#given explicit durations in text or body", () => {
		test("#then parses hours from the message", () => {
			expect(
				resolveQuotaCooldownMs({
					statusCode: 429,
					message: "Rate limit exceeded. Resets in 2 hours.",
				})
			).toBe(2 * 60 * 60_000)
		})

		test("#then parses seconds from a response body", () => {
			const error = {
				statusCode: 429,
				responseBody: JSON.stringify({
					error: { message: "Quota exceeded; try again in 45 seconds." },
				}),
			}
			expect(resolveQuotaCooldownMs(error)).toBe(45_000)
		})

		test("#then sums compound hour and minute durations", () => {
			expect(
				resolveQuotaCooldownMs({
					statusCode: 429,
					message: "Quota protection: quota resets in 11h 1m",
				})
			).toBe(11 * 60 * 60_000 + 60_000)
		})

		test("#then reads a numeric retry_after field from a body object", () => {
			expect(
				resolveQuotaCooldownMs({ statusCode: 429, responseBody: { retry_after: 90 } })
			).toBe(90_000)
		})

		test("#then ignores a per-minute window duration", () => {
			expect(
				resolveQuotaCooldownMs({
					statusCode: 429,
					message: "Rate limit: 100 requests per minute",
				})
			).toBe(RATE_LIMIT_COOLDOWN_MS)
		})

		test("#then prefers the retry delay over a 5-hour window length", () => {
			expect(
				resolveQuotaCooldownMs({
					statusCode: 429,
					message: "5-hour window limit reached. Retry in 30 seconds.",
				})
			).toBe(30_000)
		})
	})

	describe("#given quota classes without a reset signal", () => {
		test("#then uses five hours for an identified 5-hour quota", () => {
			expect(
				resolveQuotaCooldownMs({
					statusCode: 429,
					message: "Claude five_hour_limit reached",
				})
			).toBe(FIVE_HOUR_QUOTA_COOLDOWN_MS)
		})

		test("#then uses one hour for a generic rate limit", () => {
			expect(resolveQuotaCooldownMs(rateLimited)).toBe(RATE_LIMIT_COOLDOWN_MS)
		})

		test("#then uses one hour for quota text without a status", () => {
			expect(resolveQuotaCooldownMs({ message: "API quota exceeded" })).toBe(
				RATE_LIMIT_COOLDOWN_MS
			)
		})
	})

	describe("#given errors unrelated to quota or rate limits", () => {
		test("#then returns no cooldown for a server error even with Retry-After", () => {
			expect(
				resolveQuotaCooldownMs(
					{ statusCode: 500, message: "Internal server error" },
					{ headers: { "retry-after": "30" }, now: NOW }
				)
			).toBeUndefined()
		})

		test("#then returns no cooldown for service unavailable", () => {
			expect(
				resolveQuotaCooldownMs({ statusCode: 503, message: "Service unavailable" })
			).toBeUndefined()
		})

		test("#then returns no cooldown for an auth error", () => {
			expect(
				resolveQuotaCooldownMs(
					{ statusCode: 401, message: "Unauthorized" },
					{ headers: { "retry-after": "30" }, now: NOW }
				)
			).toBeUndefined()
		})

		test("#then returns no cooldown for a generic error", () => {
			expect(resolveQuotaCooldownMs({ message: "Something went wrong" })).toBeUndefined()
		})
	})
})

describe("configurable generic rate-limit cooldown", () => {
	describe("#given the raw seconds setting", () => {
		test("#then uses the 3600-second default when unset", () => {
			expect(resolveRateLimitCooldownMs(undefined)).toBe(3_600_000)
			expect(resolveRateLimitCooldownMs(undefined)).toBe(RATE_LIMIT_COOLDOWN_MS)
		})

		test("#then accepts a finite positive override", () => {
			expect(resolveRateLimitCooldownMs(120)).toBe(120_000)
			expect(resolveRateLimitCooldownMs(0.5)).toBe(500)
		})

		test("#then falls back to the default for invalid values", () => {
			const invalid = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "60", null, {}]
			for (const value of invalid) {
				expect(resolveRateLimitCooldownMs(value)).toBe(RATE_LIMIT_COOLDOWN_MS)
			}
		})
	})

	describe("#given a configured generic cooldown", () => {
		test("#then the generic default uses the configured value", () => {
			expect(resolveQuotaCooldownMs(rateLimited, { rateLimitCooldownMs: 120_000 })).toBe(120_000)
		})

		test("#then an invalid configured value falls back to the default", () => {
			expect(resolveQuotaCooldownMs(rateLimited, { rateLimitCooldownMs: -1 })).toBe(
				RATE_LIMIT_COOLDOWN_MS
			)
			expect(resolveQuotaCooldownMs(rateLimited, { rateLimitCooldownMs: Number.NaN })).toBe(
				RATE_LIMIT_COOLDOWN_MS
			)
		})

		test("#then Retry-After keeps priority", () => {
			expect(
				resolveQuotaCooldownMs(rateLimited, {
					headers: { "retry-after": "30" },
					rateLimitCooldownMs: 120_000,
					now: NOW,
				})
			).toBe(30_000)
		})

		test("#then an explicit duration keeps priority", () => {
			expect(
				resolveQuotaCooldownMs(
					{ statusCode: 429, message: "Rate limit exceeded; retry in 20 seconds" },
					{ rateLimitCooldownMs: 120_000 }
				)
			).toBe(20_000)
		})

		test("#then an identified 5-hour quota keeps priority", () => {
			expect(
				resolveQuotaCooldownMs(
					{ statusCode: 429, message: "Claude five_hour_limit reached" },
					{ rateLimitCooldownMs: 120_000 }
				)
			).toBe(FIVE_HOUR_QUOTA_COOLDOWN_MS)
		})
	})
})
