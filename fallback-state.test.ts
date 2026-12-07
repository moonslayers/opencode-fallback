import { describe, test, expect } from "bun:test"
import {
	createFallbackState,
	isModelInCooldown,
	findNextAvailableFallback,
	prepareFallback,
	planFallback,
	commitFallback,
	selectFallbackCandidate,
	snapshotFallbackState,
	restoreFallbackState,
	recoverToOriginal,
} from "./fallback-state"
import { DEFAULT_CONFIG } from "./constants"
import type { FallbackState, GlobalCooldownSnapshot } from "./types"

function globalSnapshot(entries: Record<string, number>): GlobalCooldownSnapshot {
	return {
		entries: Object.fromEntries(
			Object.entries(entries).map(([model, expiresAt]) => [model, { expiresAt }])
		),
	}
}

function withFixedNow<T>(now: number, run: () => T): T {
	const original = Date.now
	Date.now = () => now
	try {
		return run()
	} finally {
		Date.now = original
	}
}

describe("fallback-state", () => {
	describe("#given createFallbackState", () => {
		describe("#when called with an original model", () => {
			test("#then initializes with correct defaults", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")

				expect(state.originalModel).toBe("anthropic/claude-opus-4-6")
				expect(state.currentModel).toBe("anthropic/claude-opus-4-6")
				expect(state.fallbackIndex).toBe(-1)
				expect(state.attemptCount).toBe(0)
				expect(state.failedModels.size).toBe(0)
				expect(state.pendingFallbackModel).toBeUndefined()
			})
		})
	})

	describe("#given isModelInCooldown", () => {
		describe("#when model failed recently within cooldown window", () => {
			test("#then returns true", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.failedModels.set("google/gemini-pro", Date.now())

				expect(isModelInCooldown("google/gemini-pro", state, 60)).toBe(true)
			})
		})

		describe("#when model failed long ago outside cooldown window", () => {
			test("#then returns false", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.failedModels.set("google/gemini-pro", Date.now() - 120_000)

				expect(isModelInCooldown("google/gemini-pro", state, 60)).toBe(false)
			})
		})

		describe("#when model has never failed", () => {
			test("#then returns false", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")

				expect(isModelInCooldown("google/gemini-pro", state, 60)).toBe(false)
			})
		})

		describe("#when cooldown boundary values are used", () => {
			test("#then zero and negative cooldowns never keep a model in cooldown", () => {
				const originalNow = Date.now
				Date.now = () => 10_000

				try {
					const state = createFallbackState("anthropic/claude-opus-4-6")
					state.failedModels.set("google/gemini-pro", 10_000)

					expect(isModelInCooldown("google/gemini-pro", state, 0)).toBe(false)
					expect(isModelInCooldown("google/gemini-pro", state, -5)).toBe(false)
				} finally {
					Date.now = originalNow
				}
			})

			test("#then exact cooldown expiry is treated as available", () => {
				const originalNow = Date.now
				Date.now = () => 70_000

				try {
					const state = createFallbackState("anthropic/claude-opus-4-6")
					state.failedModels.set("google/gemini-pro", 10_000)

					expect(isModelInCooldown("google/gemini-pro", state, 60)).toBe(false)
				} finally {
					Date.now = originalNow
				}
			})
		})
	})

	describe("#given findNextAvailableFallback", () => {
		describe("#when the fallback chain is empty", () => {
			test("#then returns undefined", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")

				expect(findNextAvailableFallback(state, [], 60)).toBeUndefined()
			})
		})

		describe("#when there are available fallback models", () => {
			test("#then returns the next model after current index", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.fallbackIndex = -1

				const fallbackModels = ["google/model-a", "openai/model-b", "github/model-c"]
				const result = findNextAvailableFallback(state, fallbackModels, 60)

				expect(result).toBe("google/model-a")
			})
		})

		describe("#when the provider has a workspace-wide rate limit", () => {
			test("#then skips models on that provider", () => {
				const state = createFallbackState("system.ai/databricks-claude-haiku-5-5")

				expect(
					findNextAvailableFallback(
						state,
						["system.ai/gpt-6-luna", "openai/gpt-6-luna"],
						60,
						"system.ai",
					)
				).toBe("openai/gpt-6-luna")
			})
		})

		describe("#when current model is at index 0", () => {
			test("#then returns the model at index 1", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.fallbackIndex = 0

				const fallbackModels = ["google/model-a", "openai/model-b", "github/model-c"]
				const result = findNextAvailableFallback(state, fallbackModels, 60)

				expect(result).toBe("openai/model-b")
			})
		})

		describe("#when next model is in cooldown", () => {
			test("#then skips it and returns the one after", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.fallbackIndex = -1
				state.failedModels.set("google/model-a", Date.now())

				const fallbackModels = ["google/model-a", "openai/model-b"]
				const result = findNextAvailableFallback(state, fallbackModels, 60)

				expect(result).toBe("openai/model-b")
			})
		})

		describe("#when all remaining models are in cooldown", () => {
			test("#then returns undefined", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.fallbackIndex = -1
				state.failedModels.set("google/model-a", Date.now())
				state.failedModels.set("openai/model-b", Date.now())

				const fallbackModels = ["google/model-a", "openai/model-b"]
				const result = findNextAvailableFallback(state, fallbackModels, 60)

				expect(result).toBeUndefined()
			})
		})

		describe("#when all models have been tried", () => {
			test("#then returns undefined", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.fallbackIndex = 2

				const fallbackModels = ["google/model-a", "openai/model-b", "github/model-c"]
				const result = findNextAvailableFallback(state, fallbackModels, 60)

				expect(result).toBeUndefined()
			})
		})

		describe("#when the next candidate is the same as currentModel", () => {
			test("#then skips it and returns the model after", () => {
				const state = createFallbackState("google/model-a")
				// currentModel was changed to google/model-a (e.g. by session.status creating state with agent model)
				state.currentModel = "google/model-a"
				state.fallbackIndex = -1

				const fallbackModels = ["google/model-a", "openai/model-b", "github/model-c"]
				const result = findNextAvailableFallback(state, fallbackModels, 60)

				expect(result).toBe("openai/model-b")
			})

			test("#then returns undefined if all candidates are the current model or in cooldown", () => {
				const state = createFallbackState("google/model-a")
				state.currentModel = "google/model-a"
				state.fallbackIndex = -1

				// Only fallback model is the same as currentModel
				const fallbackModels = ["google/model-a"]
				const result = findNextAvailableFallback(state, fallbackModels, 60)

				expect(result).toBeUndefined()
			})

			test("#then skips duplicate entries matching currentModel until a different model is found", () => {
				const state = createFallbackState("google/model-a")
				state.currentModel = "google/model-a"
				state.fallbackIndex = -1

				const fallbackModels = ["google/model-a", "google/model-a", "openai/model-b"]
				const result = findNextAvailableFallback(state, fallbackModels, 60)

				expect(result).toBe("openai/model-b")
			})
		})
	})

	describe("#given prepareFallback", () => {
		describe("#when there is an available fallback model", () => {
			test("#then advances to next model and returns success", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const fallbackModels = ["google/model-a", "openai/model-b"]

				const result = prepareFallback("session-1", state, fallbackModels, DEFAULT_CONFIG)

				expect(result.success).toBe(true)
				expect(result.newModel).toBe("google/model-a")
				expect(state.currentModel).toBe("google/model-a")
				expect(state.attemptCount).toBe(1)
				expect(state.failedModels.has("anthropic/claude-opus-4-6")).toBe(true)
				expect(state.pendingFallbackModel).toBe("google/model-a")
			})
		})

		describe("#when max attempts have been reached", () => {
			test("#then returns failure with maxAttemptsReached", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.attemptCount = DEFAULT_CONFIG.max_fallback_attempts

				const fallbackModels = ["google/model-a"]
				const result = prepareFallback("session-1", state, fallbackModels, DEFAULT_CONFIG)

				expect(result.success).toBe(false)
				expect(result.maxAttemptsReached).toBe(true)
				expect(result.error).toContain("Max fallback attempts")
			})
		})

		describe("#when attemptCount is one below the limit", () => {
			test("#then allows the final fallback attempt and lands exactly on the max", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.attemptCount = DEFAULT_CONFIG.max_fallback_attempts - 1
				const fallbackModels = ["google/model-a"]

				const result = prepareFallback("session-1", state, fallbackModels, DEFAULT_CONFIG)

				expect(result.success).toBe(true)
				expect(state.attemptCount).toBe(DEFAULT_CONFIG.max_fallback_attempts)
			})
		})

		describe("#when no available fallback models exist", () => {
			test("#then returns failure", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.fallbackIndex = 1
				state.failedModels.set("google/model-a", Date.now())
				state.failedModels.set("openai/model-b", Date.now())

				const fallbackModels = ["google/model-a", "openai/model-b"]
				const result = prepareFallback("session-1", state, fallbackModels, DEFAULT_CONFIG)

				expect(result.success).toBe(false)
				expect(result.error).toContain("No available fallback models")
			})

			test("#then leaves state unchanged on the failure path", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.fallbackIndex = 0
				state.attemptCount = 1
				state.pendingFallbackModel = "google/model-a"
				state.failedModels.set("google/model-a", Date.now())
				const snapshot = snapshotFallbackState(state)

				const fallbackModels = ["google/model-a"]
				const result = prepareFallback("session-1", state, fallbackModels, DEFAULT_CONFIG)

				expect(result.success).toBe(false)
				expect(snapshotFallbackState(state)).toEqual(snapshot)
			})
		})

		describe("#when called multiple times sequentially", () => {
			test("#then advances through the chain correctly", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const fallbackModels = ["google/model-a", "openai/model-b", "github/model-c"]

				const result1 = prepareFallback("session-1", state, fallbackModels, DEFAULT_CONFIG)
				expect(result1.success).toBe(true)
				expect(result1.newModel).toBe("google/model-a")
				expect(state.attemptCount).toBe(1)

				const result2 = prepareFallback("session-1", state, fallbackModels, DEFAULT_CONFIG)
				expect(result2.success).toBe(true)
				expect(result2.newModel).toBe("openai/model-b")
				expect(state.attemptCount).toBe(2)

				const result3 = prepareFallback("session-1", state, fallbackModels, DEFAULT_CONFIG)
				expect(result3.success).toBe(true)
				expect(result3.newModel).toBe("github/model-c")
				expect(state.attemptCount).toBe(3)
			})
		})

		describe("#when prepareFallback records failed model timestamps", () => {
			test("#then the previously current model is added to failedModels", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const fallbackModels = ["google/model-a", "openai/model-b"]

				prepareFallback("session-1", state, fallbackModels, DEFAULT_CONFIG)

				expect(state.failedModels.has("anthropic/claude-opus-4-6")).toBe(true)
				const timestamp = state.failedModels.get("anthropic/claude-opus-4-6")!
				expect(Date.now() - timestamp).toBeLessThan(1000)
			})
		})
	})

	describe("#given recoverToOriginal", () => {
		describe("#when currentModel equals originalModel", () => {
			test("#then returns false (no-op, already on primary)", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")

				const result = recoverToOriginal(state, 60)

				expect(result).toBe(false)
			})
		})

		describe("#when originalModel is still in cooldown", () => {
			test("#then returns false (too early to recover)", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.currentModel = "google/model-a"
				state.fallbackIndex = 0
				state.attemptCount = 1
				state.failedModels.set("anthropic/claude-opus-4-6", Date.now())

				const result = recoverToOriginal(state, 60)

				expect(result).toBe(false)
			})
		})

		describe("#when originalModel is NOT in cooldown and currentModel differs", () => {
			test("#then returns true", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.currentModel = "google/model-a"
				state.fallbackIndex = 0
				state.attemptCount = 1
				state.failedModels.set("anthropic/claude-opus-4-6", Date.now() - 120_000)

				const result = recoverToOriginal(state, 60)

				expect(result).toBe(true)
			})
		})

		describe("#when recovery succeeds", () => {
			test("#then state.currentModel is reset to originalModel", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.currentModel = "google/model-a"
				state.fallbackIndex = 0
				state.attemptCount = 1
				state.failedModels.set("anthropic/claude-opus-4-6", Date.now() - 120_000)

				recoverToOriginal(state, 60)

				expect(state.currentModel).toBe("anthropic/claude-opus-4-6")
			})

			test("#then state.fallbackIndex is reset to -1", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.currentModel = "google/model-a"
				state.fallbackIndex = 0
				state.attemptCount = 1
				state.failedModels.set("anthropic/claude-opus-4-6", Date.now() - 120_000)

				recoverToOriginal(state, 60)

				expect(state.fallbackIndex).toBe(-1)
			})

			test("#then state.attemptCount is reset to 0", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.currentModel = "google/model-a"
				state.fallbackIndex = 0
				state.attemptCount = 2
				state.failedModels.set("anthropic/claude-opus-4-6", Date.now() - 120_000)

				recoverToOriginal(state, 60)

				expect(state.attemptCount).toBe(0)
			})

			test("#then state.pendingFallbackModel is cleared", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.currentModel = "google/model-a"
				state.fallbackIndex = 0
				state.attemptCount = 1
				state.pendingFallbackModel = "google/model-a"
				state.failedModels.set("anthropic/claude-opus-4-6", Date.now() - 120_000)

				recoverToOriginal(state, 60)

				expect(state.pendingFallbackModel).toBeUndefined()
			})

			test("#then state.failedModels is preserved unchanged", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.currentModel = "google/model-a"
				state.fallbackIndex = 0
				state.attemptCount = 1
				const failedTimestamp = Date.now() - 120_000
				state.failedModels.set("anthropic/claude-opus-4-6", failedTimestamp)
				state.failedModels.set("openai/model-b", Date.now() - 90_000)

				recoverToOriginal(state, 60)

				expect(state.failedModels.size).toBe(2)
				expect(state.failedModels.get("anthropic/claude-opus-4-6")).toBe(failedTimestamp)
				expect(state.failedModels.has("openai/model-b")).toBe(true)
			})
		})

		describe("#when recovery fails (returns false)", () => {
			test("#then entire state object is unchanged", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.currentModel = "google/model-a"
				state.fallbackIndex = 0
				state.attemptCount = 1
				state.pendingFallbackModel = "google/model-a"
				const failedTimestamp = Date.now()
				state.failedModels.set("anthropic/claude-opus-4-6", failedTimestamp)

				// Snapshot the state before call
				const snapshotCurrentModel = state.currentModel
				const snapshotFallbackIndex = state.fallbackIndex
				const snapshotAttemptCount = state.attemptCount
				const snapshotPending = state.pendingFallbackModel
				const snapshotFailedModelsSize = state.failedModels.size

				const result = recoverToOriginal(state, 60)

				expect(result).toBe(false)
				expect(state.currentModel).toBe(snapshotCurrentModel)
				expect(state.fallbackIndex).toBe(snapshotFallbackIndex)
				expect(state.attemptCount).toBe(snapshotAttemptCount)
				expect(state.pendingFallbackModel).toBe(snapshotPending)
				expect(state.failedModels.size).toBe(snapshotFailedModelsSize)
				expect(state.failedModels.get("anthropic/claude-opus-4-6")).toBe(failedTimestamp)
			})
		})

		describe("#when originalModel is globally cooled down", () => {
			test("#then returns false even without a session cooldown", () => {
				const now = 1_000_000
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.currentModel = "google/model-a"
				state.fallbackIndex = 0
				state.attemptCount = 1
				const snapshot = globalSnapshot({ "anthropic/claude-opus-4-6": now + 30_000 })

				const result = recoverToOriginal(state, 60, snapshot, now)

				expect(result).toBe(false)
				expect(state.currentModel).toBe("google/model-a")
				expect(state.fallbackIndex).toBe(0)
				expect(state.attemptCount).toBe(1)
			})

			test("#then recovers once the global entry expires", () => {
				const now = 1_000_000
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.currentModel = "google/model-a"
				state.fallbackIndex = 0
				state.attemptCount = 1
				const snapshot = globalSnapshot({ "anthropic/claude-opus-4-6": now + 30_000 })

				const result = recoverToOriginal(state, 60, snapshot, now + 30_000)

				expect(result).toBe(true)
				expect(state.currentModel).toBe("anthropic/claude-opus-4-6")
			})

			test("#then a variant original shares the canonical global cooldown", () => {
				const now = 1_000_000
				const state = createFallbackState("google/model-a#high")
				state.currentModel = "openai/model-b"
				state.fallbackIndex = 0
				const snapshot = globalSnapshot({ "google/model-a": now + 30_000 })

				expect(recoverToOriginal(state, 60, snapshot, now)).toBe(false)
				expect(state.currentModel).toBe("openai/model-b")
			})

			test("#then a variant session cooldown also blocks recovery", () => {
				const now = 1_000_000
				const state = createFallbackState("google/model-a#high")
				state.currentModel = "openai/model-b"
				state.fallbackIndex = 0
				state.failedModels.set("google/model-a#low", now)

				expect(recoverToOriginal(state, 60, undefined, now)).toBe(false)
				expect(state.currentModel).toBe("openai/model-b")
			})
		})
	})

	describe("#given planFallback", () => {
		describe("#when there is an available fallback model", () => {
			test("#then returns a plan without mutating state", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const fallbackModels = ["google/model-a", "openai/model-b"]

				const plan = planFallback("ses_1", state, fallbackModels, DEFAULT_CONFIG)

				expect(plan.success).toBe(true)
				if (plan.success) {
					expect(plan.newModel).toBe("google/model-a")
					expect(plan.failedModel).toBe("anthropic/claude-opus-4-6")
					expect(plan.newFallbackIndex).toBe(0)
				}
				// State must NOT be mutated
				expect(state.currentModel).toBe("anthropic/claude-opus-4-6")
				expect(state.attemptCount).toBe(0)
				expect(state.failedModels.size).toBe(0)
				expect(state.fallbackIndex).toBe(-1)
			})
		})

		describe("#when the fallback chain is a single entry equal to currentModel", () => {
			test("#then returns failure without mutating state", () => {
				const state = createFallbackState("google/model-a")
				state.currentModel = "google/model-a"
				const snapshot = snapshotFallbackState(state)

				const plan = planFallback("ses_1", state, ["google/model-a"], DEFAULT_CONFIG)

				expect(plan.success).toBe(false)
				expect(snapshotFallbackState(state)).toEqual(snapshot)
			})
		})

		describe("#when max attempts have been reached", () => {
			test("#then returns failure with maxAttemptsReached", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.attemptCount = DEFAULT_CONFIG.max_fallback_attempts

				const plan = planFallback("ses_1", state, ["google/model-a"], DEFAULT_CONFIG)

				expect(plan.success).toBe(false)
				if (!plan.success) {
					expect(plan.maxAttemptsReached).toBe(true)
				}
			})

			test("#then also fails when attemptCount is already above the limit", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.attemptCount = DEFAULT_CONFIG.max_fallback_attempts + 1

				const plan = planFallback("ses_1", state, ["google/model-a"], DEFAULT_CONFIG)

				expect(plan.success).toBe(false)
				if (!plan.success) {
					expect(plan.maxAttemptsReached).toBe(true)
				}
			})
		})

		describe("#when no available fallback models exist", () => {
			test("#then returns failure", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.fallbackIndex = 1
				state.failedModels.set("google/model-a", Date.now())
				state.failedModels.set("openai/model-b", Date.now())

				const plan = planFallback("ses_1", state, ["google/model-a", "openai/model-b"], DEFAULT_CONFIG)

				expect(plan.success).toBe(false)
			})
		})

		describe("#when called twice without committing", () => {
			test("#then returns the same plan both times (state unchanged)", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const fallbackModels = ["google/model-a", "openai/model-b"]

				const plan1 = planFallback("ses_1", state, fallbackModels, DEFAULT_CONFIG)
				const plan2 = planFallback("ses_1", state, fallbackModels, DEFAULT_CONFIG)

				expect(plan1.success).toBe(true)
				expect(plan2.success).toBe(true)
				if (plan1.success && plan2.success) {
					expect(plan1.newModel).toBe(plan2.newModel)
					expect(plan1.failedModel).toBe(plan2.failedModel)
				}
				expect(state.pendingFallbackModel).toBeUndefined()
				expect(state.attemptCount).toBe(0)
			})
		})
	})

	describe("#given commitFallback", () => {
		describe("#when committing a valid plan", () => {
			test("#then updates state correctly and returns true", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const fallbackModels = ["google/model-a", "openai/model-b"]
				const plan = planFallback("ses_1", state, fallbackModels, DEFAULT_CONFIG)

				expect(plan.success).toBe(true)
				if (!plan.success) return

				const committed = commitFallback(state, plan)

				expect(committed).toBe(true)
				expect(state.currentModel).toBe("google/model-a")
				expect(state.attemptCount).toBe(1)
				expect(state.failedModels.has("anthropic/claude-opus-4-6")).toBe(true)
				expect(state.fallbackIndex).toBe(0)
				expect(state.pendingFallbackModel).toBeUndefined()
			})
		})

		describe("#when committing the same plan twice (idempotency)", () => {
			test("#then second commit returns false and state is unchanged", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const fallbackModels = ["google/model-a", "openai/model-b"]
				const plan = planFallback("ses_1", state, fallbackModels, DEFAULT_CONFIG)
				if (!plan.success) return

				const first = commitFallback(state, plan)
				expect(first).toBe(true)
				expect(state.attemptCount).toBe(1)

				const second = commitFallback(state, plan)
				expect(second).toBe(false)
				// attemptCount must NOT have incremented again
				expect(state.attemptCount).toBe(1)
				expect(state.currentModel).toBe("google/model-a")
			})
		})

		describe("#when committing a stale plan after a newer fallback already committed", () => {
			test("#then stale commit is ignored and newer state is preserved", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const fallbackModels = ["google/model-a", "openai/model-b", "github/model-c"]

				const plan1 = planFallback("ses_1", state, fallbackModels, DEFAULT_CONFIG)
				expect(plan1.success).toBe(true)
				if (!plan1.success) return

				expect(commitFallback(state, plan1)).toBe(true)
				expect(state.currentModel).toBe("google/model-a")

				const plan2 = planFallback("ses_1", state, fallbackModels, DEFAULT_CONFIG)
				expect(plan2.success).toBe(true)
				if (!plan2.success) return

				expect(commitFallback(state, plan2)).toBe(true)
				expect(state.currentModel).toBe("openai/model-b")
				expect(state.attemptCount).toBe(2)

				const staleCommit = commitFallback(state, plan1)

				expect(staleCommit).toBe(false)
				expect(state.currentModel).toBe("openai/model-b")
				expect(state.fallbackIndex).toBe(1)
				expect(state.attemptCount).toBe(2)
			})
		})

		describe("#when plan + commit are used to advance through chain", () => {
			test("#then each step advances correctly", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const fallbackModels = ["google/model-a", "openai/model-b", "github/model-c"]

				// Step 1
				const plan1 = planFallback("ses_1", state, fallbackModels, DEFAULT_CONFIG)
				expect(plan1.success).toBe(true)
				if (plan1.success) commitFallback(state, plan1)
				expect(state.currentModel).toBe("google/model-a")
				expect(state.attemptCount).toBe(1)

				// Step 2
				const plan2 = planFallback("ses_1", state, fallbackModels, DEFAULT_CONFIG)
				expect(plan2.success).toBe(true)
				if (plan2.success) {
					expect(plan2.failedModel).toBe("google/model-a")
					expect(plan2.newModel).toBe("openai/model-b")
					commitFallback(state, plan2)
				}
				expect(state.currentModel).toBe("openai/model-b")
				expect(state.attemptCount).toBe(2)

				// Step 3
				const plan3 = planFallback("ses_1", state, fallbackModels, DEFAULT_CONFIG)
				expect(plan3.success).toBe(true)
				if (plan3.success) {
					expect(plan3.newModel).toBe("github/model-c")
					commitFallback(state, plan3)
				}
				expect(state.attemptCount).toBe(3)
			})
		})
	})

	describe("#given global cooldowns", () => {
		describe("#when a fresh session plans against a global snapshot", () => {
			test("#then globally cooled models are skipped even with empty failedModels", () => {
				const now = 1_000_000
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const snapshot = globalSnapshot({ "google/model-a": now + 60_000 })

				withFixedNow(now, () => {
					expect(state.failedModels.size).toBe(0)
					expect(
						findNextAvailableFallback(
							state,
							["google/model-a", "openai/model-b"],
							60,
							undefined,
							snapshot
						)
					).toBe("openai/model-b")
				})
			})
		})

		describe("#when session and global cooldowns overlap", () => {
			test("#then both sources are combined without mutating either", () => {
				const now = 1_000_000
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.failedModels.set("google/model-a", now - 1_000)
				const snapshot = globalSnapshot({ "openai/model-b": now + 30_000 })
				const failedBefore = new Map(state.failedModels)
				const entriesBefore = structuredClone(snapshot.entries)

				withFixedNow(now, () => {
					expect(
						findNextAvailableFallback(
							state,
							["google/model-a", "openai/model-b", "github/model-c"],
							60,
							undefined,
							snapshot
						)
					).toBe("github/model-c")
				})

				expect(state.failedModels).toEqual(failedBefore)
				expect(snapshot.entries).toEqual(entriesBefore)
			})
		})

		describe("#when a variant is cooling down", () => {
			test("#then variants share the session cooldown via canonical key", () => {
				const now = 1_000_000
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.failedModels.set("google/model-a#low", now)

				withFixedNow(now, () => {
					expect(
						findNextAvailableFallback(state, ["google/model-a#high", "openai/model-b"], 60)
					).toBe("openai/model-b")
					expect(isModelInCooldown("google/model-a#high", state, 60)).toBe(true)
				})
			})

			test("#then variants share the global cooldown via canonical key", () => {
				const now = 1_000_000
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const snapshot = globalSnapshot({ "google/model-a": now + 30_000 })

				withFixedNow(now, () => {
					expect(
						findNextAvailableFallback(
							state,
							["google/model-a#high", "openai/model-b"],
							60,
							undefined,
							snapshot
						)
					).toBe("openai/model-b")
					expect(isModelInCooldown("google/model-a#high", state, 60, snapshot)).toBe(true)
				})
			})
		})

		describe("#when every remaining candidate is cooling down", () => {
			test("#then the selection reports the nearest structured expiry", () => {
				const now = 1_000_000
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const snapshot = globalSnapshot({
					"google/model-a": now + 30_000,
					"openai/model-b": now + 10_000,
				})

				withFixedNow(now, () => {
					const selection = selectFallbackCandidate(
						state,
						["google/model-a", "openai/model-b"],
						60,
						undefined,
						snapshot
					)

					expect(selection.model).toBeUndefined()
					expect(selection.cooldown).toEqual({
						nextAvailableAt: now + 10_000,
						nextAvailableModel: "openai/model-b",
						blockedModels: ["google/model-a", "openai/model-b"],
					})
				})
			})

			test("#then a model blocked in both sources becomes available at the later expiry", () => {
				const now = 1_000_000
				const state = createFallbackState("anthropic/claude-opus-4-6")
				// Session expiry is now + 60s; the global entry clears earlier.
				state.failedModels.set("google/model-a", now)
				const snapshot = globalSnapshot({
					"google/model-a": now + 10_000,
					"openai/model-b": now + 20_000,
				})

				withFixedNow(now, () => {
					const selection = selectFallbackCandidate(
						state,
						["google/model-a", "openai/model-b"],
						60,
						undefined,
						snapshot
					)

					// google/model-a is still blocked by its session cooldown until now + 60s,
					// so the nearest availability belongs to openai/model-b.
					expect(selection.cooldown?.nextAvailableAt).toBe(now + 20_000)
					expect(selection.cooldown?.nextAvailableModel).toBe("openai/model-b")
				})
			})
		})

		describe("#when planFallback runs with global cooldowns", () => {
			test("#then the failure carries the cooldown info and does not mutate state", () => {
				const now = 1_000_000
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const snapshot = globalSnapshot({ "google/model-a": now + 30_000 })
				const before = snapshotFallbackState(state)

				withFixedNow(now, () => {
					const plan = planFallback(
						"ses_1",
						state,
						["google/model-a"],
						DEFAULT_CONFIG,
						undefined,
						snapshot
					)

					expect(plan.success).toBe(false)
					if (!plan.success) {
						expect(plan.cooldown).toEqual({
							nextAvailableAt: now + 30_000,
							nextAvailableModel: "google/model-a",
							blockedModels: ["google/model-a"],
						})
						expect(plan.error).toContain("No available fallback models")
					}
				})

				expect(snapshotFallbackState(state)).toEqual(before)
			})

			test("#then max_fallback_attempts still wins over cooldown reporting", () => {
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.attemptCount = DEFAULT_CONFIG.max_fallback_attempts

				const plan = planFallback(
					"ses_1",
					state,
					["google/model-a"],
					DEFAULT_CONFIG,
					undefined,
					globalSnapshot({ "google/model-a": Date.now() + 30_000 })
				)

				expect(plan.success).toBe(false)
				if (!plan.success) {
					expect(plan.maxAttemptsReached).toBe(true)
					expect(plan.cooldown).toBeUndefined()
				}
			})

			test("#then a globally cooled model is not planned and plan/commit stays intact", () => {
				const now = 1_000_000
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const snapshot = globalSnapshot({ "google/model-a": now + 30_000 })

				withFixedNow(now, () => {
					const plan = planFallback(
						"ses_1",
						state,
						["google/model-a", "openai/model-b"],
						DEFAULT_CONFIG,
						undefined,
						snapshot
					)

					expect(plan.success).toBe(true)
					if (!plan.success) return
					expect(plan.newModel).toBe("openai/model-b")
					expect(commitFallback(state, plan)).toBe(true)
					expect(state.currentModel).toBe("openai/model-b")
					expect(state.fallbackIndex).toBe(1)
					expect(state.attemptCount).toBe(1)
				})
			})
		})

		describe("#when prepareFallback runs with global cooldowns", () => {
			test("#then forwards cooldown info on failure", () => {
				const now = 1_000_000
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const snapshot = globalSnapshot({ "google/model-a": now + 30_000 })

				withFixedNow(now, () => {
					const result = prepareFallback(
						"ses_1",
						state,
						["google/model-a"],
						DEFAULT_CONFIG,
						undefined,
						snapshot
					)

					expect(result.success).toBe(false)
					expect(result.cooldown?.nextAvailableAt).toBe(now + 30_000)
					expect(state.currentModel).toBe("anthropic/claude-opus-4-6")
				})
			})
		})

		describe("#when blockedProvider and current model exclusion are also active", () => {
			test("#then they are preserved alongside global cooldowns", () => {
				const now = 1_000_000
				const state = createFallbackState("openai/model-b")
				state.currentModel = "openai/model-b"
				const snapshot = globalSnapshot({ "github/model-c": now + 30_000 })

				withFixedNow(now, () => {
					expect(
						findNextAvailableFallback(
							state,
							[
								"openai/model-b",
								"system.ai/model-x",
								"github/model-c",
								"google/model-a",
							],
							60,
							"system.ai",
							snapshot
						)
					).toBe("google/model-a")
				})
			})
		})

		describe("#when a global entry already expired", () => {
			test("#then it no longer blocks the model", () => {
				const now = 1_000_000
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const snapshot = globalSnapshot({ "google/model-a": now - 1 })

				withFixedNow(now, () => {
					expect(
						findNextAvailableFallback(state, ["google/model-a"], 60, undefined, snapshot)
					).toBe("google/model-a")
				})
			})
		})
	})

	describe("#given an injected clock", () => {
		describe("#when selectFallbackCandidate receives now", () => {
			test("#then session cooldown is evaluated against the injected clock", () => {
				const failedAt = 1_000_000
				const state = createFallbackState("anthropic/claude-opus-4-6")
				state.failedModels.set("google/model-a", failedAt)

				expect(
					selectFallbackCandidate(state, ["google/model-a"], 60, undefined, undefined, failedAt + 59_999)
						.model
				).toBeUndefined()
				expect(
					selectFallbackCandidate(state, ["google/model-a"], 60, undefined, undefined, failedAt + 60_000)
						.model
				).toBe("google/model-a")
			})

			test("#then the global snapshot is evaluated against the injected clock", () => {
				const now = 1_000_000
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const snapshot = globalSnapshot({ "google/model-a#high": now + 10_000 })

				expect(
					selectFallbackCandidate(state, ["google/model-a#low"], 60, undefined, snapshot, now).model
				).toBeUndefined()
				expect(
					selectFallbackCandidate(state, ["google/model-a#low"], 60, undefined, snapshot, now + 10_000)
						.model
				).toBe("google/model-a#low")
			})
		})

		describe("#when planFallback receives now", () => {
			test("#then the injected clock decides global cooldown availability", () => {
				const now = 1_000_000
				const state = createFallbackState("anthropic/claude-opus-4-6")
				const snapshot = globalSnapshot({ "google/model-a": now + 10_000 })

				const blocked = planFallback(
					"ses_1",
					state,
					["google/model-a"],
					DEFAULT_CONFIG,
					undefined,
					snapshot,
					now
				)
				const available = planFallback(
					"ses_1",
					state,
					["google/model-a"],
					DEFAULT_CONFIG,
					undefined,
					snapshot,
					now + 10_000
				)

				expect(blocked.success).toBe(false)
				if (!blocked.success) {
					expect(blocked.cooldown?.nextAvailableAt).toBe(now + 10_000)
				}
				expect(available.success).toBe(true)
				expect(state.currentModel).toBe("anthropic/claude-opus-4-6")
				expect(state.attemptCount).toBe(0)
			})
		})
	})

	describe("#given snapshotFallbackState / restoreFallbackState", () => {
		test("#then snapshot captures and restore reverts state", () => {
			const state = createFallbackState("anthropic/claude-opus-4-6")
			state.currentModel = "google/model-a"
			state.fallbackIndex = 1
			state.attemptCount = 2
			state.failedModels.set("anthropic/claude-opus-4-6", 1000)
			state.pendingFallbackModel = "google/model-a"

			const snap = snapshotFallbackState(state)

			// Mutate state
			state.currentModel = "openai/model-b"
			state.fallbackIndex = 2
			state.attemptCount = 3
			state.failedModels.set("google/model-a", 2000)
			state.pendingFallbackModel = undefined

			restoreFallbackState(state, snap)

			expect(state.currentModel).toBe("google/model-a")
			expect(state.fallbackIndex).toBe(1)
			expect(state.attemptCount).toBe(2)
			expect(state.failedModels.size).toBe(1)
			expect(state.failedModels.has("anthropic/claude-opus-4-6")).toBe(true)
			expect(state.pendingFallbackModel).toBe("google/model-a")
		})
	})
})
