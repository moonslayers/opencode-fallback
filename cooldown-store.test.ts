import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
	canonicalizeModelKey,
	clearCooldowns,
	cooldownStorePath,
	getCooldown,
	isModelCoolingDown,
	pruneExpiredCooldowns,
	readCooldownSnapshot,
	recordCooldown,
} from "./cooldown-store"

let root: string
let file: string

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "opencode-cooldowns-"))
	file = join(root, "opencode", "opencode-fallback-cooldowns.json")
})

afterEach(() => {
	rmSync(root, { recursive: true, force: true })
})

function readJson(path: string): any {
	return JSON.parse(readFileSync(path, "utf8"))
}

describe("canonicalizeModelKey", () => {
	test("strips variant suffixes so all variants share one key", () => {
		expect(canonicalizeModelKey("anthropic/claude-sonnet-4#high")).toBe("anthropic/claude-sonnet-4")
		expect(canonicalizeModelKey("anthropic/claude-sonnet-4#low")).toBe("anthropic/claude-sonnet-4")
		expect(canonicalizeModelKey("anthropic/claude-sonnet-4#default")).toBe("anthropic/claude-sonnet-4")
		expect(canonicalizeModelKey("anthropic/claude-sonnet-4")).toBe("anthropic/claude-sonnet-4")
	})

	test("trims surrounding whitespace and handles empty input", () => {
		expect(canonicalizeModelKey("  provider/model  ")).toBe("provider/model")
		expect(canonicalizeModelKey("")).toBe("")
		expect(canonicalizeModelKey("   ")).toBe("")
	})
})

describe("cooldownStorePath", () => {
	test("resolves from HOME at call time", () => {
		const previous = process.env.HOME
		process.env.HOME = root
		try {
			expect(cooldownStorePath()).toBe(
				join(root, ".config", "opencode", "opencode-fallback-cooldowns.json")
			)
		} finally {
			if (previous === undefined) delete process.env.HOME
			else process.env.HOME = previous
		}
	})
})

describe("recordCooldown / readCooldownSnapshot", () => {
	test("persists expiry and reason as inspectable JSON", () => {
		const entry = recordCooldown("provider/model", { ttlMs: 60_000, reason: "429 rate limit" }, { filePath: file })
		expect(entry?.reason).toBe("429 rate limit")

		const raw = readJson(file)
		expect(raw.version).toBe(1)
		expect(typeof raw.updatedAt).toBe("string")
		expect(Object.keys(raw.cooldowns)).toEqual(["provider/model"])
		expect(Object.keys(raw.cooldowns["provider/model"]).sort()).toEqual(["expiresAt", "reason"])
		expect(JSON.stringify(raw)).not.toContain("attemptCount")
		expect(JSON.stringify(raw)).not.toContain("fallbackIndex")

		const snapshot = readCooldownSnapshot({ filePath: file })
		expect(snapshot.filePath).toBe(file)
		expect(snapshot.entries["provider/model"]?.reason).toBe("429 rate limit")
		expect(isModelCoolingDown("provider/model", { filePath: file })).toBe(true)
	})

	test("accepts an absolute expiresAt and rejects records without expiry", () => {
		const entry = recordCooldown("provider/model", { expiresAt: Date.now() + 60_000 }, { filePath: file })
		expect(entry?.expiresAt).toBeGreaterThan(Date.now())

		const diagnostics: string[] = []
		const invalid = recordCooldown("provider/model", {}, { filePath: file, onDiagnostic: (m) => diagnostics.push(m) })
		expect(invalid).toBeUndefined()
		expect(diagnostics.length).toBe(1)
	})

	test("ignores already-expired records without writing", () => {
		let now = 10_000
		const clock = () => now
		const diagnostics: string[] = []
		const options = { filePath: file, now: clock, onDiagnostic: (message: string) => diagnostics.push(message) }

		expect(recordCooldown("provider/past", { expiresAt: now - 1 }, options)).toBeUndefined()
		expect(recordCooldown("provider/edge", { ttlMs: 0 }, options)).toBeUndefined()
		expect(recordCooldown("provider/negative", { ttlMs: -5_000 }, options)).toBeUndefined()
		expect(existsSync(file)).toBe(false)
		expect(diagnostics.length).toBe(3)

		recordCooldown("provider/live", { ttlMs: 60_000 }, options)
		expect(recordCooldown("provider/live", { expiresAt: now }, options)).toBeUndefined()
		expect(getCooldown("provider/live", options)?.expiresAt).toBe(now + 60_000)
		expect(Object.keys(readJson(file).cooldowns)).toEqual(["provider/live"])
	})

	test("keeps only live entries in the snapshot but leaves pruning explicit", () => {
		let now = 1_000_000
		const clock = () => now
		recordCooldown("provider/short", { ttlMs: 1_000 }, { filePath: file, now: clock })
		recordCooldown("provider/long", { ttlMs: 10_000 }, { filePath: file, now: clock })

		now += 2_000
		const snapshot = readCooldownSnapshot({ filePath: file, now: clock })
		expect(Object.keys(snapshot.entries)).toEqual(["provider/long"])
		expect(Object.keys(readJson(file).cooldowns).sort()).toEqual(["provider/long", "provider/short"])
	})

	test("missing file reads as empty without diagnostics", () => {
		const diagnostics: string[] = []
		const snapshot = readCooldownSnapshot({ filePath: file, onDiagnostic: (m) => diagnostics.push(m) })
		expect(snapshot.entries).toEqual({})
		expect(diagnostics).toEqual([])
		expect(isModelCoolingDown("provider/model", { filePath: file })).toBe(false)
	})
})

describe("variant sharing", () => {
	test("records and clears every variant through the canonical key", () => {
		recordCooldown("provider/model#high", { ttlMs: 60_000, reason: "timeout" }, { filePath: file })

		expect(getCooldown("provider/model#low", { filePath: file })?.reason).toBe("timeout")
		expect(Object.keys(readJson(file).cooldowns)).toEqual(["provider/model"])

		expect(clearCooldowns("provider/model#default", { filePath: file })).toEqual(["provider/model"])
		expect(readCooldownSnapshot({ filePath: file }).entries).toEqual({})
	})

	test("merges duplicate variant keys already on disk, keeping the later expiry", () => {
		mkdirSync(dirname(file), { recursive: true })
		writeFileSync(file, JSON.stringify({
			version: 1,
			cooldowns: {
				"provider/model#high": { expiresAt: 2_000 },
				"provider/model#low": { expiresAt: 1_000 },
			},
		}))

		const entries = readCooldownSnapshot({ filePath: file, now: () => 0 }).entries
		expect(entries["provider/model"]?.expiresAt).toBe(2_000)
	})
})

describe("clearCooldowns", () => {
	test("removes only the requested model", () => {
		recordCooldown("provider/alpha", { ttlMs: 60_000 }, { filePath: file })
		recordCooldown("provider/beta", { ttlMs: 60_000 }, { filePath: file })

		expect(clearCooldowns("provider/alpha", { filePath: file })).toEqual(["provider/alpha"])
		const entries = readCooldownSnapshot({ filePath: file }).entries
		expect(Object.keys(entries)).toEqual(["provider/beta"])
	})

	test("accepts a list and reports only present keys", () => {
		recordCooldown("provider/alpha", { ttlMs: 60_000 }, { filePath: file })
		const removed = clearCooldowns(["provider/alpha", "provider/missing"], { filePath: file })
		expect(removed).toEqual(["provider/alpha"])
	})
})

describe("pruneExpiredCooldowns", () => {
	test("drops only expired entries from disk", () => {
		let now = 5_000
		const clock = () => now
		recordCooldown("provider/expired", { ttlMs: 100 }, { filePath: file, now: clock })
		recordCooldown("provider/live", { ttlMs: 10_000 }, { filePath: file, now: clock })

		now += 1_000
		expect(pruneExpiredCooldowns({ filePath: file, now: clock })).toEqual(["provider/expired"])
		expect(Object.keys(readJson(file).cooldowns)).toEqual(["provider/live"])
	})

	test("a new record prunes expired siblings in the same write", () => {
		let now = 5_000
		const clock = () => now
		recordCooldown("provider/old", { ttlMs: 100 }, { filePath: file, now: clock })
		now += 1_000
		recordCooldown("provider/new", { ttlMs: 10_000 }, { filePath: file, now: clock })

		expect(Object.keys(readJson(file).cooldowns)).toEqual(["provider/new"])
	})
})

describe("corrupt and malformed files", () => {
	test("corrupt JSON yields an empty snapshot plus a diagnostic", () => {
		mkdirSync(dirname(file), { recursive: true })
		writeFileSync(file, "{ this is not json")

		const diagnostics: string[] = []
		const snapshot = readCooldownSnapshot({
			filePath: file,
			onDiagnostic: (message) => diagnostics.push(message),
		})
		expect(snapshot.entries).toEqual({})
		expect(diagnostics.some((message) => message.includes("corrupt"))).toBe(true)
	})

	test("a record after corruption rewrites a valid file", () => {
		mkdirSync(dirname(file), { recursive: true })
		writeFileSync(file, "garbage")

		const diagnostics: string[] = []
		recordCooldown("provider/model", { ttlMs: 60_000 }, { filePath: file, onDiagnostic: (m) => diagnostics.push(m) })
		expect(diagnostics.length).toBeGreaterThan(0)
		expect(Object.keys(readJson(file).cooldowns)).toEqual(["provider/model"])
	})

	test("prototype-polluting keys are ignored", () => {
		mkdirSync(dirname(file), { recursive: true })
		writeFileSync(file, `{
			"version": 1,
			"cooldowns": {
				"__proto__": { "expiresAt": ${Date.now() + 60_000} },
				"provider/valid": { "expiresAt": ${Date.now() + 60_000} }
			}
		}`)

		const diagnostics: string[] = []
		const entries = readCooldownSnapshot({
			filePath: file,
			onDiagnostic: (message) => diagnostics.push(message),
		}).entries
		expect(Object.keys(entries)).toEqual(["provider/valid"])
		expect(({} as Record<string, unknown>).expiresAt).toBeUndefined()
		expect(diagnostics.length).toBe(1)
	})

	test("invalid entries are skipped without dropping valid ones", () => {
		mkdirSync(dirname(file), { recursive: true })
		writeFileSync(file, JSON.stringify({
			version: 1,
			cooldowns: {
				"provider/valid": { expiresAt: Date.now() + 60_000 },
				"provider/broken": { reason: "no expiry" },
				"#variant-only": { expiresAt: Date.now() + 60_000 },
			},
		}))

		const diagnostics: string[] = []
		const entries = readCooldownSnapshot({
			filePath: file,
			onDiagnostic: (message) => diagnostics.push(message),
		}).entries
		expect(Object.keys(entries)).toEqual(["provider/valid"])
		expect(diagnostics.length).toBe(2)
	})
})

describe("locking", () => {
	test("recovers an abandoned lockfile by age", () => {
		mkdirSync(dirname(file), { recursive: true })
		const lockPath = `${file}.lock`
		writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "abandoned" }))
		const old = new Date(Date.now() - 60_000)
		utimesSync(lockPath, old, old)

		expect(recordCooldown("provider/model", { ttlMs: 60_000 }, { filePath: file })).toBeDefined()
		expect(existsSync(lockPath)).toBe(false)
	})

	test("recovers a lockfile owned by a dead process", () => {
		mkdirSync(dirname(file), { recursive: true })
		const lockPath = `${file}.lock`
		writeFileSync(lockPath, JSON.stringify({ pid: 2_147_483_647, token: "dead" }))

		expect(recordCooldown("provider/model", { ttlMs: 60_000 }, { filePath: file, lockStaleMs: 3_600_000 })).toBeDefined()
		expect(existsSync(lockPath)).toBe(false)
	})

	test("respects a live lock and reports a timeout without throwing", () => {
		mkdirSync(dirname(file), { recursive: true })
		const lockPath = `${file}.lock`
		writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "held" }))

		const diagnostics: string[] = []
		const result = recordCooldown("provider/model", { ttlMs: 60_000 }, {
			filePath: file,
			lockTimeoutMs: 40,
			lockStaleMs: 3_600_000,
			lockRetryMs: 5,
			onDiagnostic: (message) => diagnostics.push(message),
		})
		expect(result).toBeUndefined()
		expect(diagnostics.some((message) => message.includes("failed"))).toBe(true)
		expect(existsSync(lockPath)).toBe(true)
	})

	test("removes the lockfile after a successful write", () => {
		recordCooldown("provider/model", { ttlMs: 60_000 }, { filePath: file })
		expect(existsSync(`${file}.lock`)).toBe(false)
		expect(existsSync(file)).toBe(true)
	})
})

describe("permissions and atomic writes", () => {
	test("creates the store with owner-only permissions", () => {
		recordCooldown("provider/model", { ttlMs: 60_000 }, { filePath: file })
		expect(statSync(file).mode & 0o777).toBe(0o600)
		expect(statSync(dirname(file)).mode & 0o777).toBe(0o700)
	})

	test("leaves no temporary files behind", () => {
		recordCooldown("provider/model", { ttlMs: 60_000 }, { filePath: file })
		expect(readdirSync(dirname(file))).toEqual(["opencode-fallback-cooldowns.json"])
	})
})

describe("multi-instance concurrency", () => {
	test("concurrent processes merge updates and see each other's entries", async () => {
		const modulePath = join(import.meta.dir, "cooldown-store.ts")
		recordCooldown("seed/model", { ttlMs: 60_000, reason: "seed" }, { filePath: file })

		const script = (prefix: string) => `
import { recordCooldown, readCooldownSnapshot } from ${JSON.stringify(modulePath)}
const filePath = ${JSON.stringify(file)}
const prefix = ${JSON.stringify(prefix)}
const seed = readCooldownSnapshot({ filePath })
if (!seed.entries["seed/model"]) process.exit(3)
for (let i = 0; i < 5; i++) {
  const entry = recordCooldown(prefix + "/model-" + i, { ttlMs: 60000, reason: "concurrent" }, { filePath })
  if (!entry) process.exit(4)
}
const after = readCooldownSnapshot({ filePath })
if (!after.entries["seed/model"] || !after.entries[prefix + "/model-0"]) process.exit(5)
`

		const children = ["alpha", "beta", "gamma"].map((prefix) =>
			Bun.spawn(["bun", "-e", script(prefix)], {
				cwd: import.meta.dir,
				env: { ...process.env, HOME: root },
				stdout: "ignore",
				stderr: "ignore",
			})
		)
		const codes = await Promise.all(children.map((child) => child.exited))
		expect(codes).toEqual([0, 0, 0])

		const entries = Object.keys(readCooldownSnapshot({ filePath: file }).entries).sort()
		expect(entries.length).toBe(16)
		expect(entries).toContain("seed/model")
		for (const prefix of ["alpha", "beta", "gamma"]) {
			for (let i = 0; i < 5; i++) expect(entries).toContain(`${prefix}/model-${i}`)
		}
	})
})
