import type {
	FallbackState,
	FallbackResult,
	FallbackPluginConfig,
	FallbackPlan,
	FallbackPlanFailure,
	FallbackCooldownInfo,
	GlobalCooldownSnapshot,
} from "./types"
import { canonicalizeModelKey } from "./cooldown-store"
import { logInfo } from "./logger"

export interface FallbackStateSnapshot {
	currentModel: string
	fallbackIndex: number
	failedModels: Map<string, number>
	attemptCount: number
	pendingFallbackModel?: string
}

export function snapshotFallbackState(state: FallbackState): FallbackStateSnapshot {
	return {
		currentModel: state.currentModel,
		fallbackIndex: state.fallbackIndex,
		failedModels: new Map(state.failedModels),
		attemptCount: state.attemptCount,
		pendingFallbackModel: state.pendingFallbackModel,
	}
}

export function restoreFallbackState(
	state: FallbackState,
	snapshot: FallbackStateSnapshot
): void {
	state.currentModel = snapshot.currentModel
	state.fallbackIndex = snapshot.fallbackIndex
	state.failedModels = new Map(snapshot.failedModels)
	state.attemptCount = snapshot.attemptCount
	state.pendingFallbackModel = snapshot.pendingFallbackModel
}

export function createFallbackState(originalModel: string): FallbackState {
	return {
		originalModel,
		currentModel: originalModel,
		fallbackIndex: -1,
		failedModels: new Map<string, number>(),
		attemptCount: 0,
		pendingFallbackModel: undefined,
	}
}

/** Canonical `provider/model` key -> latest epoch-ms timestamp. */
type CooldownIndex = Map<string, number>

function indexSessionCooldowns(state: FallbackState): CooldownIndex {
	const index: CooldownIndex = new Map()
	for (const [model, failedAt] of state.failedModels) {
		const key = canonicalizeModelKey(model)
		if (!key || !Number.isFinite(failedAt)) continue
		const existing = index.get(key)
		if (existing === undefined || failedAt > existing) index.set(key, failedAt)
	}
	return index
}

function indexGlobalCooldowns(snapshot?: GlobalCooldownSnapshot): CooldownIndex {
	const index: CooldownIndex = new Map()
	if (!snapshot) return index
	for (const [model, entry] of Object.entries(snapshot.entries)) {
		const key = canonicalizeModelKey(model)
		if (!key || !entry || !Number.isFinite(entry.expiresAt)) continue
		const existing = index.get(key)
		if (existing === undefined || entry.expiresAt > existing) index.set(key, entry.expiresAt)
	}
	return index
}

/**
 * Effective epoch-ms expiry for a model across session and global cooldowns.
 * Returns undefined when neither source blocks it. When both block, the later
 * expiry wins because the model becomes available only once both clear.
 * Variants share entries through canonical `provider/model` keys.
 */
export function modelCooldownExpiry(
	model: string,
	state: FallbackState,
	cooldownSeconds: number,
	globalCooldowns?: GlobalCooldownSnapshot,
	now: number = Date.now(),
): number | undefined {
	const key = canonicalizeModelKey(model)
	if (!key) return undefined

	const failedAt = indexSessionCooldowns(state).get(key)
	const sessionExpiry = failedAt === undefined ? undefined : failedAt + cooldownSeconds * 1000
	const globalExpiry = indexGlobalCooldowns(globalCooldowns).get(key)

	const active = [sessionExpiry, globalExpiry].filter(
		(expiry): expiry is number => expiry !== undefined && expiry > now
	)
	if (active.length === 0) return undefined
	return Math.max(...active)
}

export function isModelInCooldown(
	model: string,
	state: FallbackState,
	cooldownSeconds: number,
	globalCooldowns?: GlobalCooldownSnapshot
): boolean {
	return modelCooldownExpiry(model, state, cooldownSeconds, globalCooldowns) !== undefined
}

export interface FallbackCandidateSelection {
	/** First selectable candidate, when one exists. */
	model?: string
	/** Present when every remaining candidate was blocked by a cooldown. */
	cooldown?: FallbackCooldownInfo
}

/**
 * Pure candidate scan over the remaining fallback chain. Session-local
 * cooldowns and an already-loaded global snapshot are combined by canonical
 * key; neither source is mutated.
 */
export function selectFallbackCandidate(
	state: FallbackState,
	fallbackModels: string[],
	cooldownSeconds: number,
	blockedProvider?: string,
	globalCooldowns?: GlobalCooldownSnapshot,
	now: number = Date.now()
): FallbackCandidateSelection {
	const sessionCooldowns = indexSessionCooldowns(state)
	const globalCooldownIndex = indexGlobalCooldowns(globalCooldowns)
	const blocked = new Map<string, number>()

	const cooldownExpiry = (key: string): number | undefined => {
		const failedAt = sessionCooldowns.get(key)
		const sessionExpiry = failedAt === undefined ? undefined : failedAt + cooldownSeconds * 1000
		const globalExpiry = globalCooldownIndex.get(key)
		const active = [sessionExpiry, globalExpiry].filter(
			(expiry): expiry is number => expiry !== undefined && expiry > now
		)
		if (active.length === 0) return undefined
		return Math.max(...active)
	}

	for (let i = state.fallbackIndex + 1; i < fallbackModels.length; i++) {
		const candidate = fallbackModels[i]
		// Never select the model that is currently failing — that would
		// create an infinite retry loop.
		if (candidate === state.currentModel) {
			logInfo(`Skipping fallback model identical to current: ${candidate} (index ${i})`)
			continue
		}
		if (blockedProvider && candidate.split("/")[0] === blockedProvider) {
			logInfo(`Skipping fallback model on rate-limited provider: ${candidate}`)
			continue
		}

		const key = canonicalizeModelKey(candidate)
		const expiry = cooldownExpiry(key)
		if (expiry === undefined) return { model: candidate }

		const existing = blocked.get(key)
		if (existing === undefined || expiry < existing) blocked.set(key, expiry)
		logInfo(
			`Skipping fallback model in cooldown: ${candidate} (index ${i}, until ${new Date(expiry).toISOString()})`
		)
	}

	if (blocked.size === 0) return {}

	let nextAvailableAt = Number.POSITIVE_INFINITY
	let nextAvailableModel: string | undefined
	for (const [key, expiry] of blocked) {
		if (
			expiry < nextAvailableAt ||
			(expiry === nextAvailableAt && nextAvailableModel !== undefined && key < nextAvailableModel)
		) {
			nextAvailableAt = expiry
			nextAvailableModel = key
		}
	}

	return {
		cooldown: {
			nextAvailableAt,
			...(nextAvailableModel ? { nextAvailableModel } : {}),
			blockedModels: [...blocked.keys()].sort(),
		},
	}
}

export function findNextAvailableFallback(
	state: FallbackState,
	fallbackModels: string[],
	cooldownSeconds: number,
	blockedProvider?: string,
	globalCooldowns?: GlobalCooldownSnapshot,
	now?: number
): string | undefined {
	return selectFallbackCandidate(
		state,
		fallbackModels,
		cooldownSeconds,
		blockedProvider,
		globalCooldowns,
		now
	).model
}

function applyFallbackPlan(
	state: FallbackState,
	plan: FallbackPlan,
	pendingFallbackModel?: string
): void {
	state.fallbackIndex = plan.newFallbackIndex
	state.failedModels.set(plan.failedModel, Date.now())
	state.attemptCount++
	state.currentModel = plan.newModel
	state.pendingFallbackModel = pendingFallbackModel
}

export function prepareFallback(
	sessionID: string,
	state: FallbackState,
	fallbackModels: string[],
	config: Required<FallbackPluginConfig>,
	blockedProvider?: string,
	globalCooldowns?: GlobalCooldownSnapshot,
	now?: number
): FallbackResult {
	const plan = planFallback(
		sessionID,
		state,
		fallbackModels,
		config,
		blockedProvider,
		globalCooldowns,
		now
	)
	if (!plan.success) {
		return plan
	}

	applyFallbackPlan(state, plan, plan.newModel)
	return { success: true, newModel: plan.newModel }
}

/**
 * Phase 1: Determine the next fallback model WITHOUT mutating state.
 * Returns a plan that can be committed later via commitFallback().
 */
export function planFallback(
	sessionID: string,
	state: FallbackState,
	fallbackModels: string[],
	config: Required<FallbackPluginConfig>,
	blockedProvider?: string,
	globalCooldowns?: GlobalCooldownSnapshot,
	now: number = Date.now()
): FallbackPlan | FallbackPlanFailure {
	if (state.attemptCount >= config.max_fallback_attempts) {
		logInfo(`Max fallback attempts reached for session ${sessionID} (${state.attemptCount})`)
		return {
			success: false,
			error: "Max fallback attempts reached",
			maxAttemptsReached: true,
		}
	}

	const selection = selectFallbackCandidate(
		state,
		fallbackModels,
		config.cooldown_seconds,
		blockedProvider,
		globalCooldowns,
		now
	)
	const nextModel = selection.model

	if (!nextModel) {
		logInfo(`No available fallback models for session ${sessionID}`)
		return {
			success: false,
			error: selection.cooldown
				? `No available fallback models (next available at ${new Date(selection.cooldown.nextAvailableAt).toISOString()})`
				: "No available fallback models (all in cooldown or exhausted)",
			...(selection.cooldown ? { cooldown: selection.cooldown } : {}),
		}
	}

	logInfo(
		`Planned fallback for session ${sessionID}: ${state.currentModel} -> ${nextModel} (will be attempt ${state.attemptCount + 1})`
	)

	return {
		success: true,
		newModel: nextModel,
		failedModel: state.currentModel,
		newFallbackIndex: fallbackModels.indexOf(nextModel),
	}
}

/**
 * Phase 2: Commit a planned fallback to state. Call this AFTER the replay
 * dispatch to promptAsync succeeds, so state only advances when the new
 * model is actually being called.
 *
 * Idempotent: if the state already shows this plan's model (i.e. another
 * handler already committed the same plan), this is a no-op and returns false.
 */
export function commitFallback(
	state: FallbackState,
	plan: FallbackPlan,
): boolean {
	// Reject stale or already-committed plans. A plan is only valid if the state
	// still reflects the model that originally failed when the plan was created.
	if (state.currentModel !== plan.failedModel) {
		return false
	}

	applyFallbackPlan(state, plan)
	return true
}

export function recoverToOriginal(
	state: FallbackState,
	cooldownSeconds: number,
	globalCooldowns?: GlobalCooldownSnapshot,
	now: number = Date.now()
): boolean {
	if (state.currentModel === state.originalModel) return false
	if (modelCooldownExpiry(state.originalModel, state, cooldownSeconds, globalCooldowns, now) !== undefined) {
		return false
	}

	state.currentModel = state.originalModel
	state.fallbackIndex = -1
	state.attemptCount = 0
	state.pendingFallbackModel = undefined

	return true
}
