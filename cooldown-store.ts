/**
 * Global, cross-process cooldown store for fallback models.
 *
 * Cooldowns are keyed by the canonical `provider/model` reference: variants
 * such as `provider/model#high` share one entry. The backing file lives at
 * `$HOME/.config/opencode/opencode-fallback-cooldowns.json` and is written
 * atomically under an exclusive lockfile, so concurrent OpenCode instances
 * and projects observe each other's updates without losing entries.
 *
 * Only cooldown metadata is persisted (expiry + reason). Session bookkeeping
 * such as attempt counts or fallback indexes stays in memory.
 */

import {
	chmodSync,
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { homedir } from "node:os"
import { randomBytes } from "node:crypto"
import { logInfo } from "./logger"

export interface CooldownEntry {
	/** Epoch milliseconds after which this cooldown no longer applies. */
	expiresAt: number
	/** Human-readable cause, e.g. a provider error or rate-limit notice. */
	reason?: string
}

export interface CooldownSnapshot {
	/** Canonical `provider/model` key -> live (non-expired) entry. */
	entries: Record<string, CooldownEntry>
	/** Absolute path of the backing JSON file. */
	filePath: string
	/** Epoch milliseconds used to filter expired entries. */
	readAt: number
}

export interface CooldownStoreOptions {
	/** Override the backing file (tests, embedding). Defaults to the global path. */
	filePath?: string
	/** Clock override, mainly for deterministic expiry tests. */
	now?: () => number
	/** Give up waiting for the lock after this many milliseconds. */
	lockTimeoutMs?: number
	/** Treat a lockfile older than this as abandoned. */
	lockStaleMs?: number
	/** Delay between lock acquisition attempts. */
	lockRetryMs?: number
	/** Receives corruption/lock/write diagnostics. Defaults to the plugin logger. */
	onDiagnostic?: (message: string, context?: Record<string, unknown>) => void
}

export interface CooldownRecordInput {
	/** Absolute expiry timestamp in epoch milliseconds. Wins over `ttlMs`. */
	expiresAt?: number
	/** Relative time-to-live in milliseconds, measured from `now`. */
	ttlMs?: number
	/** Cause stored alongside the expiry. */
	reason?: string
}

interface ResolvedOptions {
	filePath: string
	now: () => number
	lockTimeoutMs: number
	lockStaleMs: number
	lockRetryMs: number
	onDiagnostic: (message: string, context?: Record<string, unknown>) => void
}

interface LockOutcome<T> {
	entries: Record<string, CooldownEntry>
	result: T
	changed: boolean
}

const STORE_VERSION = 1
const LOCK_SUFFIX = ".lock"
const DEFAULT_LOCK_TIMEOUT_MS = 5_000
const DEFAULT_LOCK_STALE_MS = 30_000
const DEFAULT_LOCK_RETRY_MS = 10

/** Absolute path of the global cooldown store, resolved from HOME at call time. */
export function cooldownStorePath(): string {
	const home = process.env.HOME || homedir()
	return join(home, ".config", "opencode", "opencode-fallback-cooldowns.json")
}

/**
 * Collapse a model reference to its canonical `provider/model` key.
 * `provider/model#high`, `provider/model#default` and `provider/model` all
 * map to `provider/model`.
 */
export function canonicalizeModelKey(model: string): string {
	const trimmed = model.trim()
	if (!trimmed) return ""
	const hash = trimmed.indexOf("#")
	return (hash === -1 ? trimmed : trimmed.slice(0, hash)).trim()
}

/** Read a snapshot of live cooldowns. Missing/corrupt files read as empty. */
export function readCooldownSnapshot(options: CooldownStoreOptions = {}): CooldownSnapshot {
	const opts = resolveOptions(options)
	const readAt = opts.now()
	const entries: Record<string, CooldownEntry> = {}
	for (const [key, entry] of Object.entries(readStoreFile(opts))) {
		if (entry.expiresAt > readAt) entries[key] = { ...entry }
	}
	return { entries, filePath: opts.filePath, readAt }
}

/** Return the live cooldown for a model, if any. */
export function getCooldown(model: string, options: CooldownStoreOptions = {}): CooldownEntry | undefined {
	const key = canonicalizeModelKey(model)
	if (!key) return undefined
	return readCooldownSnapshot(options).entries[key]
}

/** Whether a model (any variant) is currently cooling down. */
export function isModelCoolingDown(model: string, options: CooldownStoreOptions = {}): boolean {
	return getCooldown(model, options) !== undefined
}

/**
 * Record or refresh a cooldown for a model. Expired entries are pruned in the
 * same locked write; a record whose expiry is not in the future is ignored
 * without writing. Returns the stored entry, or undefined on invalid input
 * or when the lock/write fails (diagnostics are emitted instead of throwing).
 */
export function recordCooldown(
	model: string,
	input: CooldownRecordInput = {},
	options: CooldownStoreOptions = {}
): CooldownEntry | undefined {
	const opts = resolveOptions(options)
	const key = canonicalizeModelKey(model)
	if (!key) {
		diagnose(opts, "Ignoring cooldown for empty model reference", {})
		return undefined
	}

	const now = opts.now()
	const expiresAt = input.expiresAt ?? (input.ttlMs !== undefined ? now + input.ttlMs : undefined)
	if (expiresAt === undefined || !Number.isFinite(expiresAt)) {
		diagnose(opts, "Ignoring cooldown without a valid expiresAt/ttlMs", { model, key })
		return undefined
	}
	if (expiresAt <= now) {
		diagnose(opts, "Ignoring already-expired cooldown", { model, key, expiresAt })
		return undefined
	}
	if (!isSafeEntryKey(key)) {
		diagnose(opts, "Ignoring cooldown for unsafe model key", { model, key })
		return undefined
	}

	const entry: CooldownEntry = {
		expiresAt,
		...(input.reason ? { reason: input.reason } : {}),
	}

	return withStoreLock(opts, (entries) => {
		const { live } = partitionExpired(entries, now)
		live[key] = entry
		return { entries: live, result: entry, changed: true }
	})
}

/**
 * Remove cooldowns for one or more models (variants included). Other models
 * are preserved. Returns the canonical keys that were actually removed.
 */
export function clearCooldowns(
	models: string | string[],
	options: CooldownStoreOptions = {}
): string[] {
	const opts = resolveOptions(options)
	const keys = new Set(
		(Array.isArray(models) ? models : [models]).map(canonicalizeModelKey).filter(Boolean)
	)
	if (keys.size === 0) return []

	const now = opts.now()
	return withStoreLock(opts, (entries) => {
		const { live, expired } = partitionExpired(entries, now)
		const removed: string[] = []
		for (const key of keys) {
			if (!isSafeEntryKey(key)) continue
			if (Object.hasOwn(live, key)) {
				delete live[key]
				removed.push(key)
			}
		}
		return {
			entries: live,
			result: removed,
			changed: removed.length > 0 || expired.length > 0,
		}
	}) ?? []
}

/** Drop expired entries from disk. Returns the canonical keys that were pruned. */
export function pruneExpiredCooldowns(options: CooldownStoreOptions = {}): string[] {
	const opts = resolveOptions(options)
	const now = opts.now()
	return withStoreLock(opts, (entries) => {
		const { live, expired } = partitionExpired(entries, now)
		return { entries: live, result: expired, changed: expired.length > 0 }
	}) ?? []
}

function resolveOptions(options: CooldownStoreOptions): ResolvedOptions {
	return {
		filePath: options.filePath ?? cooldownStorePath(),
		now: options.now ?? Date.now,
		lockTimeoutMs: options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
		lockStaleMs: options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
		lockRetryMs: options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS,
		onDiagnostic: options.onDiagnostic ?? ((message, context) => logInfo(message, context)),
	}
}

function partitionExpired(
	entries: Record<string, CooldownEntry>,
	now: number
): { live: Record<string, CooldownEntry>; expired: string[] } {
	const live: Record<string, CooldownEntry> = {}
	const expired: string[] = []
	for (const [key, entry] of Object.entries(entries)) {
		if (entry.expiresAt > now) live[key] = entry
		else expired.push(key)
	}
	return { live, expired }
}

function readStoreFile(opts: ResolvedOptions): Record<string, CooldownEntry> {
	let raw: string
	try {
		raw = readFileSync(opts.filePath, "utf8")
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			diagnose(opts, "Failed to read cooldown store", {
				file: opts.filePath,
				error: String(error),
			})
		}
		return {}
	}
	if (!raw.trim()) return {}

	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch (error) {
		diagnose(opts, "Ignoring corrupt cooldown store", {
			file: opts.filePath,
			error: String(error),
		})
		return {}
	}

	return parseStore(parsed, opts)
}

function parseStore(value: unknown, opts: ResolvedOptions): Record<string, CooldownEntry> {
	if (!isRecord(value)) {
		diagnose(opts, "Ignoring malformed cooldown store", { file: opts.filePath })
		return {}
	}
	const rawEntries = value.cooldowns
	if (!isRecord(rawEntries)) {
		diagnose(opts, "Ignoring cooldown store without a cooldowns object", { file: opts.filePath })
		return {}
	}

	const entries: Record<string, CooldownEntry> = {}
	for (const [rawKey, rawEntry] of Object.entries(rawEntries)) {
		const key = canonicalizeModelKey(rawKey)
		const entry = parseEntry(rawEntry)
		if (!key || !entry || !isSafeEntryKey(key)) {
			diagnose(opts, "Ignoring invalid cooldown entry", { file: opts.filePath, key: rawKey })
			continue
		}
		const existing = entries[key]
		if (!existing || entry.expiresAt > existing.expiresAt) entries[key] = entry
	}
	return entries
}

function parseEntry(value: unknown): CooldownEntry | undefined {
	if (!isRecord(value)) return undefined
	const expiresAt = value.expiresAt
	if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return undefined
	const reason = typeof value.reason === "string" && value.reason ? value.reason : undefined
	return { expiresAt, ...(reason ? { reason } : {}) }
}

function withStoreLock<T>(
	opts: ResolvedOptions,
	action: (entries: Record<string, CooldownEntry>) => LockOutcome<T>
): T | undefined {
	let releaseLock: (() => void) | undefined
	try {
		releaseLock = acquireStoreLock(opts)
		const outcome = action(readStoreFile(opts))
		if (outcome.changed) writeStoreFile(opts, outcome.entries)
		return outcome.result
	} catch (error) {
		diagnose(opts, "Cooldown store operation failed", {
			file: opts.filePath,
			error: String(error),
		})
		return undefined
	} finally {
		releaseLock?.()
	}
}

function acquireStoreLock(opts: ResolvedOptions): () => void {
	const lockPath = `${opts.filePath}${LOCK_SUFFIX}`
	mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })

	const token = `${process.pid}-${randomBytes(8).toString("hex")}`
	const deadline = Date.now() + opts.lockTimeoutMs

	for (;;) {
		try {
			const fd = openSync(lockPath, "wx", 0o600)
			try {
				writeFileSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }))
				fsyncSync(fd)
			} finally {
				closeSync(fd)
			}
			return () => releaseStoreLock(lockPath, token)
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error
			if (recoverStaleLock(lockPath, opts)) continue
			if (Date.now() >= deadline) {
				throw new Error(`Timed out waiting for cooldown store lock: ${lockPath}`)
			}
			sleepSync(opts.lockRetryMs)
		}
	}
}

function recoverStaleLock(lockPath: string, opts: ResolvedOptions): boolean {
	let mtimeMs: number
	try {
		mtimeMs = statSync(lockPath).mtimeMs
	} catch {
		// Someone else removed it; retry immediately.
		return true
	}

	if (Date.now() - mtimeMs > opts.lockStaleMs) {
		removeFile(lockPath)
		return true
	}

	const ownerPid = readLockPid(lockPath)
	if (ownerPid !== undefined && ownerPid !== process.pid && !isProcessAlive(ownerPid)) {
		removeFile(lockPath)
		return true
	}
	return false
}

function readLockPid(lockPath: string): number | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"))
		if (isRecord(parsed) && typeof parsed.pid === "number" && Number.isInteger(parsed.pid)) {
			return parsed.pid
		}
	} catch {
		// Unreadable/corrupt lock: fall back to mtime-based staleness.
	}
	return undefined
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		return errorCode(error) !== "ESRCH"
	}
}

function releaseStoreLock(lockPath: string, token: string): void {
	try {
		const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"))
		if (isRecord(parsed) && parsed.token === token) unlinkSync(lockPath)
	} catch {
		// Already gone or superseded by stale-lock recovery.
	}
}

function writeStoreFile(opts: ResolvedOptions, entries: Record<string, CooldownEntry>): void {
	const payload = {
		version: STORE_VERSION,
		updatedAt: new Date(opts.now()).toISOString(),
		cooldowns: sortEntries(entries),
	}
	const directory = dirname(opts.filePath)
	mkdirSync(directory, { recursive: true, mode: 0o700 })

	const tempPath = join(
		directory,
		`.${basename(opts.filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
	)

	try {
		const fd = openSync(tempPath, "wx", 0o600)
		try {
			writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`)
			fsyncSync(fd)
		} finally {
			closeSync(fd)
		}
		renameSync(tempPath, opts.filePath)
		try {
			chmodSync(opts.filePath, 0o600)
		} catch {
			// Best effort: some filesystems do not support chmod.
		}
		fsyncDirectory(directory)
	} catch (error) {
		removeFile(tempPath)
		throw error
	}
}

function fsyncDirectory(directory: string): void {
	try {
		const fd = openSync(directory, "r")
		try {
			fsyncSync(fd)
		} finally {
			closeSync(fd)
		}
	} catch {
		// Directory fsync is unsupported on some platforms/filesystems.
	}
}

function sortEntries(entries: Record<string, CooldownEntry>): Record<string, CooldownEntry> {
	return Object.fromEntries(
		Object.entries(entries).sort(([left], [right]) => left.localeCompare(right))
	)
}

function sleepSync(ms: number): void {
	if (ms <= 0) return
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
	} catch {
		const end = Date.now() + ms
		while (Date.now() < end) {
			// Busy-wait fallback for runtimes that reject Atomics.wait.
		}
	}
}

function removeFile(path: string): void {
	try {
		unlinkSync(path)
	} catch {
		// Nothing to remove.
	}
}

function errorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null || !("code" in error)) return undefined
	const code = (error as { code?: unknown }).code
	return typeof code === "string" ? code : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** File-controlled keys must never mutate object prototypes. */
function isSafeEntryKey(key: string): boolean {
	return key !== "__proto__" && key !== "constructor" && key !== "prototype"
}

function diagnose(
	opts: ResolvedOptions,
	message: string,
	context: Record<string, unknown>
): void {
	try {
		opts.onDiagnostic(message, context)
	} catch {
		// Diagnostics must never break the fallback flow.
	}
}
