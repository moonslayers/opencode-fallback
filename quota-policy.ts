import { extractErrorName, extractStatusCode, getErrorMessage } from "./error-classifier"
import { FIVE_HOUR_QUOTA_COOLDOWN_MS, RATE_LIMIT_COOLDOWN_MS } from "./constants"

/**
 * Headers may arrive as a Fetch `Headers` instance, a `Map`, entry tuples, or
 * a plain record. Keys are matched case-insensitively.
 */
export type QuotaHeaderSource =
	| Headers
	| Map<string, string>
	| Iterable<readonly [string, string]>
	| Record<string, string | number | readonly string[] | undefined>

export interface QuotaCooldownOptions {
	/** Response headers from the failed provider call, when available. */
	headers?: QuotaHeaderSource
	/** Clock override so the policy stays deterministic in tests. */
	now?: number
	/** Generic rate-limit/quota cooldown in milliseconds. Non-finite or
	 *  non-positive values fall back to the built-in one-hour default. */
	rateLimitCooldownMs?: number
}

const RETRY_AFTER_HEADERS = ["retry-after", "x-retry-after"] as const
const RETRY_AFTER_MS_HEADERS = ["retry-after-ms", "x-retry-after-ms"] as const
const RESET_HEADERS = [
	"anthropic-ratelimit-requests-reset",
	"anthropic-ratelimit-tokens-reset",
	"anthropic-ratelimit-input-tokens-reset",
	"anthropic-ratelimit-output-tokens-reset",
	"x-ratelimit-reset-requests",
	"x-ratelimit-reset-tokens",
	"x-ratelimit-reset",
	"x-rate-limit-reset",
	"ratelimit-reset",
	"rate-limit-reset",
	"x-ratelimit-reset-after",
	"x-rate-limit-reset-after",
	"x-quota-reset",
	"x-quota-reset-after",
] as const

const QUOTA_OR_RATE_LIMIT_PATTERN =
	/\b(?:rate[\s_-]?limit|too[\s_-]?many[\s_-]?requests|quota|usage[\s_-]?limit|resource[\s_-]?exhausted|requests?\s+per\s+minute|tokens?\s+per\s+minute|insufficient[\s_-]?(?:quota|credits?|funds?|balance)|credit\s+balance\s+too\s+low|billing\s+hard\s+limit)/i

const QUOTA_OR_RATE_LIMIT_NAME_PATTERN = /rate.?limit|quota|too.?many.?requests|resource.?exhausted/i

const FIVE_HOUR_QUOTA_PATTERN = /\b(?:5|five)[\s_-]*(?:hours?|hrs?|h)(?![a-z])/i

const DURATION_UNIT_MS: Record<string, number> = {
	milliseconds: 1,
	millisecond: 1,
	msecs: 1,
	msec: 1,
	ms: 1,
	seconds: 1_000,
	second: 1_000,
	secs: 1_000,
	sec: 1_000,
	s: 1_000,
	minutes: 60_000,
	minute: 60_000,
	mins: 60_000,
	min: 60_000,
	m: 60_000,
	hours: 3_600_000,
	hour: 3_600_000,
	hrs: 3_600_000,
	hr: 3_600_000,
	h: 3_600_000,
}

const DURATION_PATTERN =
	/(\d+(?:\.\d+)?)\s*[-_]?\s*(milliseconds|millisecond|msecs|msec|ms|seconds|second|secs|sec|s|minutes|minute|mins|min|m|hours|hour|hrs|hr|h)(?![a-z])/gi

const DURATION_FIELD_PATTERN =
	/["']?(retry[_-]?after|reset[_-]?after|retry[_-]?delay|reset[_-]?in)(?:_?(ms|milliseconds?|seconds?|secs?|s))?["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)/gi

interface DurationCandidate {
	durationMs: number
	score: number
}

function getObjectRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined
}

function positiveMs(value: number): number | undefined {
	return Number.isFinite(value) && value > 0 ? Math.round(value) : undefined
}

/**
 * Normalize the configured generic rate-limit cooldown, in seconds, to
 * milliseconds. Only finite positive numbers are accepted; anything else
 * (unset, zero, negative, NaN, Infinity, non-numeric) keeps the default.
 */
export function resolveRateLimitCooldownMs(seconds: unknown): number {
	if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
		return RATE_LIMIT_COOLDOWN_MS
	}
	return Math.round(seconds * 1_000)
}

function safeJson(value: unknown): string {
	try {
		return JSON.stringify(value) ?? ""
	} catch {
		return ""
	}
}

function collectBodyText(
	value: unknown,
	out: string[],
	depth: number,
	seen: Set<unknown>
): void {
	if (depth > 4 || value === null || value === undefined) return
	if (typeof value === "string") {
		out.push(value)
		return
	}
	if (typeof value !== "object") return
	if (seen.has(value)) return
	seen.add(value)

	const record = value as Record<string, unknown>
	for (const [key, child] of Object.entries(record)) {
		const normalized = key.toLowerCase()
		if (normalized === "responsebody" || normalized === "body") {
			out.push(typeof child === "string" ? child : safeJson(child))
		} else if (normalized === "response" || normalized === "data" || normalized === "error") {
			collectBodyText(child, out, depth + 1, seen)
		}
	}
}

function collectErrorText(error: unknown): string {
	const chunks: string[] = []
	const message = getErrorMessage(error)
	if (message) chunks.push(message)
	collectBodyText(error, chunks, 0, new Set())
	return chunks.join("\n")
}

function isQuotaOrRateLimitError(error: unknown, text: string): boolean {
	if (extractStatusCode(error) === 429) return true
	if (QUOTA_OR_RATE_LIMIT_PATTERN.test(text)) return true
	const name = extractErrorName(error)
	return name ? QUOTA_OR_RATE_LIMIT_NAME_PATTERN.test(name) : false
}

function applyHeaderSource(target: Map<string, string>, source: unknown): void {
	if (source === null || source === undefined) return

	if (typeof Headers !== "undefined" && source instanceof Headers) {
		source.forEach((value, key) => target.set(key.toLowerCase(), value))
		return
	}
	if (source instanceof Map) {
		for (const [key, value] of source) target.set(String(key).toLowerCase(), String(value))
		return
	}
	if (Array.isArray(source)) {
		for (const entry of source) {
			if (!Array.isArray(entry) || entry.length < 2) continue
			target.set(String(entry[0]).toLowerCase(), String(entry[1]))
		}
		return
	}
	if (typeof source === "object" && Symbol.iterator in source) {
		for (const entry of source as Iterable<readonly [string, string]>) {
			target.set(String(entry[0]).toLowerCase(), String(entry[1]))
		}
		return
	}
	if (typeof source === "object") {
		for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
			if (value === null || value === undefined) continue
			const values = Array.isArray(value) ? value : [value]
			target.set(key.toLowerCase(), values.map((item) => String(item)).join(", "))
		}
	}
}

function collectHeaders(error: unknown, explicit?: QuotaHeaderSource): Map<string, string> {
	const headers = new Map<string, string>()
	const record = getObjectRecord(error)

	applyHeaderSource(headers, record?.headers)
	applyHeaderSource(headers, getObjectRecord(record?.response)?.headers)
	const data = getObjectRecord(record?.data)
	applyHeaderSource(headers, data?.headers)
	applyHeaderSource(headers, getObjectRecord(data?.response)?.headers)
	applyHeaderSource(headers, getObjectRecord(record?.error)?.headers)
	applyHeaderSource(headers, getObjectRecord(record?.cause)?.headers)
	applyHeaderSource(headers, explicit)

	return headers
}

function parseDurationExpression(value: string): number | undefined {
	let total = 0
	let matched = false
	for (const match of value.matchAll(DURATION_PATTERN)) {
		const unit = match[2].toLowerCase()
		const factor = DURATION_UNIT_MS[unit]
		const amount = Number(match[1])
		if (!factor || !Number.isFinite(amount) || amount <= 0) continue
		total += amount * factor
		matched = true
	}
	return matched ? positiveMs(total) : undefined
}

function parseRetryAfter(value: string, now: number): number | undefined {
	const trimmed = value.trim()
	if (!trimmed) return undefined

	if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
		return positiveMs(Number(trimmed) * 1_000)
	}

	const date = Date.parse(trimmed)
	if (!Number.isNaN(date)) return positiveMs(date - now)

	return parseResetValue(trimmed, now)
}

function parseResetValue(value: string, now: number): number | undefined {
	const trimmed = value.trim()
	if (!trimmed) return undefined

	if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
		const numeric = Number(trimmed)
		if (numeric >= 1_000_000_000_000) return positiveMs(numeric - now)
		if (numeric >= 1_000_000_000) return positiveMs(numeric * 1_000 - now)
		return positiveMs(numeric * 1_000)
	}

	const duration = parseDurationExpression(trimmed)
	if (duration !== undefined) return duration

	const date = Date.parse(trimmed)
	if (!Number.isNaN(date)) return positiveMs(date - now)

	return undefined
}

function resolveRetryAfter(headers: Map<string, string>, now: number): number | undefined {
	for (const name of RETRY_AFTER_HEADERS) {
		const value = headers.get(name)
		if (value === undefined) continue
		const parsed = parseRetryAfter(value, now)
		if (parsed !== undefined) return parsed
	}
	for (const name of RETRY_AFTER_MS_HEADERS) {
		const value = headers.get(name)
		if (value === undefined) continue
		const parsed = positiveMs(Number(value.trim()))
		if (parsed !== undefined) return parsed
	}
	return undefined
}

function resolveResetHeader(headers: Map<string, string>, now: number): number | undefined {
	for (const name of RESET_HEADERS) {
		const value = headers.get(name)
		if (value === undefined) continue
		const parsed = parseResetValue(value, now)
		if (parsed !== undefined) return parsed
	}
	return undefined
}

function scoreDurationContext(text: string, start: number, end: number): number {
	const before = text.slice(Math.max(0, start - 48), start).slice(-32)
	const after = text.slice(end, end + 32)
	let score = 0

	if (
		/\b(?:resets?|retry|wait|cooldown|backoff|available|expires?|expiry|until)/i.test(before) ||
		/\btry\s+again\b/i.test(before)
	) {
		score += 3
	} else if (/\bin\s*$/i.test(before)) {
		score += 1
	}

	if (/^\s*(?:until|from\s+now|remaining|left|cooldown)/i.test(after)) score += 2
	if (/^\s*[-_ ]?(?:window|period|interval|bucket|rolling)\b/i.test(after)) score -= 3
	if (/(?:per|every|each|\/)\s*$/i.test(before)) score -= 3
	if (/\b(?:window|period|interval|bucket)\s*[:=]?\s*["']?\s*$/i.test(before)) score -= 3

	return score
}

function collectDurationCandidates(text: string): DurationCandidate[] {
	const candidates: DurationCandidate[] = []
	let group: { durationMs: number; start: number; end: number } | undefined

	const flush = () => {
		if (!group) return
		candidates.push({
			durationMs: group.durationMs,
			score: scoreDurationContext(text, group.start, group.end),
		})
		group = undefined
	}

	for (const match of text.matchAll(DURATION_PATTERN)) {
		const index = match.index ?? 0
		const unit = match[2].toLowerCase()
		const factor = DURATION_UNIT_MS[unit]
		const amount = Number(match[1])
		if (!factor || !Number.isFinite(amount) || amount <= 0) continue

		const durationMs = amount * factor
		const end = index + match[0].length
		if (group && /^[\s,;]*(?:and|y)?[\s,;]*$/i.test(text.slice(group.end, index))) {
			group.durationMs += durationMs
			group.end = end
		} else {
			flush()
			group = { durationMs, start: index, end }
		}
	}
	flush()

	for (const match of text.matchAll(DURATION_FIELD_PATTERN)) {
		const amount = Number(match[3])
		if (!Number.isFinite(amount) || amount <= 0) continue
		const suffix = match[2]?.toLowerCase()
		const factor = suffix?.startsWith("ms") || suffix?.startsWith("milli") ? 1 : 1_000
		const durationMs = amount * factor
		if (Number.isFinite(durationMs) && durationMs > 0) {
			candidates.push({ durationMs, score: 2 })
		}
	}

	return candidates
}

function bestExplicitDuration(text: string): number | undefined {
	const candidates = collectDurationCandidates(text).filter((candidate) => candidate.score >= 0)
	if (candidates.length === 0) return undefined

	candidates.sort((a, b) => b.score - a.score || b.durationMs - a.durationMs)
	return candidates[0].durationMs
}

/**
 * Resolve how long a provider should be cooled down after a quota or
 * rate-limit failure.
 *
 * Priority: Retry-After/reset headers, explicit duration in the error text or
 * response body, a 5-hour quota window, then the generic rate-limit cooldown
 * (configurable through `rateLimitCooldownMs`, one hour by default). Errors
 * unrelated to quota/rate limits return `undefined`.
 */
export function resolveQuotaCooldownMs(
	error: unknown,
	options: QuotaCooldownOptions = {}
): number | undefined {
	const now = options.now ?? Date.now()
	const genericCooldownMs =
		positiveMs(options.rateLimitCooldownMs ?? RATE_LIMIT_COOLDOWN_MS) ?? RATE_LIMIT_COOLDOWN_MS
	const text = collectErrorText(error)
	if (!isQuotaOrRateLimitError(error, text)) return undefined

	const headers = collectHeaders(error, options.headers)

	const retryAfter = resolveRetryAfter(headers, now)
	if (retryAfter !== undefined) return retryAfter

	const reset = resolveResetHeader(headers, now)
	if (reset !== undefined) return reset

	const explicit = bestExplicitDuration(text)
	if (explicit !== undefined) return explicit

	if (FIVE_HOUR_QUOTA_PATTERN.test(text)) return FIVE_HOUR_QUOTA_COOLDOWN_MS

	return genericCooldownMs
}
