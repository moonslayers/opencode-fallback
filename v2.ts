import type { Plugin } from "@opencode/plugin"
import { setTimeout as sleep } from "node:timers/promises"
import type { OpenCodeEvent } from "@opencode/client"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import type { FallbackCooldownInfo, FallbackPlan, FallbackPluginConfig, FallbackState, GlobalCooldownSnapshot } from "./types"
import { DEFAULT_CONFIG, PLUGIN_NAME } from "./constants"
import { loadPluginConfig } from "./plugin-config"
import { mergeAgentConfigs, normalizeFallbackModelsField, readFallbackModels } from "./config-reader"
import { createFallbackState, planFallback, commitFallback, isModelInCooldown, selectFallbackCandidate } from "./fallback-state"
import {
	canonicalizeModelKey,
	clearCooldowns,
	readCooldownSnapshot,
	recordCooldown,
	type CooldownSnapshot,
} from "./cooldown-store"
import { resolveQuotaCooldownMs, resolveRateLimitCooldownMs, type QuotaHeaderSource } from "./quota-policy"
import { getErrorMessage, isRetryableError, isProviderWideRateLimitError } from "./error-classifier"
import { FALLBACK_CONTINUATION_PROMPT } from "./continuation-prompt"
import { logInfo, logError } from "./logger"
import { installV2ForegroundTaskFallback, readV2ForegroundSubagentOutput } from "./v2-foreground-task"
import { registerFallbackNotifications } from "./v2-notifications"
import { installV2CompactionFallback, type V2CompactionFallback } from "./v2-compaction"
import { BACKGROUND_RUNTIME } from "./v2-background-task"

declare const __FALLBACK_BUILD_ID__: string | undefined
export const V2_RUNTIME = Object.freeze({
	revision: "native-subagent-notices-v6",
	moduleID: crypto.randomUUID(),
	buildID: typeof __FALLBACK_BUILD_ID__ === "string" ? __FALLBACK_BUILD_ID__ : "source",
})

/** Explicit plugin options override legacy fallback settings in OpenCode's agents. */
export interface V2FallbackConfig extends FallbackPluginConfig {
	agents?: Record<string, { fallback_models?: string | string[] }>
	/** Global cooldown in seconds for a generic rate-limit/quota failure with
	 *  no provider reset signal, explicit duration, or 5-hour quota match.
	 *  Invalid values fall back to 3600. */
	rate_limit_cooldown_seconds?: number
}

type ModelRef = Parameters<Plugin.Context["session"]["switchModel"]>[0]["model"]
type SessionState = {
	fallback: FallbackState
	agent: string
	messageID?: string
	requestToken?: symbol
	requestStartedAt?: number
	timer?: ReturnType<typeof setTimeout>
	pending?: FallbackPlan
	pendingBlockedProvider?: string
	pendingReady?: boolean
	pendingInterrupt?: boolean
	dispatch?: Promise<void>
	cancelled: boolean
	parentCancelled?: boolean
	expectedInterrupts: number
	active: boolean
	awaitingExecution: boolean
	recoveryFailed?: boolean
	ownedExecution?: boolean
	terminalOutcome?: "succeeded" | "failed" | "interrupted"
	requestKind?: SessionHooks["model.request"]["kind"]
	/** Identifies the request whose quota failure was already persisted. */
	cooldownRequestID?: symbol
	cooldownRecordedToken?: symbol
	/** Request whose cooldown exhaustion was already surfaced through RPC. */
	cooldownNotifiedToken?: symbol
	/** Set when verified candidates exist but every one is cooling down. */
	cooldownExhausted?: CooldownFailure
	lastAccess: number
}

type SubagentTerminal = {
	outcome: "succeeded" | "failed" | "interrupted"
	at: number
	requestStartedAt?: number
}
type SubagentNotice = {
	key: string
	parentSessionID: string
	childSessionID: string
	notice: string
	status: "retrying" | "stale" | "final"
	requestStartedAt?: number
	createdAt?: number
}

/**
 * Header reset signals are only useful for the request that produced them.
 * The response headers are delivered before the failing response surfaces, so
 * 10s already covers event-stream skew; a longer window would let a late
 * signal from an earlier request steer a later one with the same key.
 */
const QUOTA_SIGNAL_TTL_MS = 10_000
const COOLDOWN_NOTICE_MARKER = "[Model cooldown active]"
/**
 * How long an expected internal model switch stays correlated. 10s covers the
 * host's selection-event backlog; extending it widens the window where a lost
 * event could mask a later manual selection. The host emits
 * `session.model.selected` without an origin, so an uncorrelated marker must
 * expire instead of being treated as internal forever.
 */
const MODEL_SWITCH_MARKER_TTL_MS = 10_000

type ModelSwitchMarker = { sessionID: string; model: string; at: number }

type QuotaSignal = { headers: QuotaHeaderSource; at: number }
type CooldownFailure = FallbackCooldownInfo & { message: string }

function cooldownFailureMessage(info: FallbackCooldownInfo): string {
	const when = Number.isFinite(info.nextAvailableAt) ? new Date(info.nextAvailableAt).toISOString() : "unknown"
	const next = info.nextAvailableModel ? ` Next available model: ${info.nextAvailableModel}.` : ""
	const blocked = info.blockedModels.length ? ` Blocked: ${info.blockedModels.join(", ")}.` : ""
	return `No fallback model available: every verified candidate is cooling down until ${when}.${next}${blocked}`
}

function quotaSignalKey(sessionID: string, kind: string, model: string): string {
	return `${sessionID}\u0000${kind}\u0000${model}`
}

function hasQuotaResetHeader(headers: unknown): boolean {
	if (!headers) return false
	if (typeof Headers !== "undefined" && headers instanceof Headers) {
		return [...headers.keys()].some((name) => /retry[-_]?after|reset|quota/i.test(name))
	}
	if (headers instanceof Map) {
		return [...headers.keys()].some((name) => /retry[-_]?after|reset|quota/i.test(String(name)))
	}
	if (typeof headers === "object" && Symbol.iterator in headers) {
		for (const entry of headers as Iterable<readonly [string, unknown]>) {
			if (/retry[-_]?after|reset|quota/i.test(String(entry[0]))) return true
		}
		return false
	}
	if (typeof headers === "object") {
		return Object.keys(headers as Record<string, unknown>).some((name) => /retry[-_]?after|reset|quota/i.test(name))
	}
	return false
}

export function parseModelRef(value: string): ModelRef {
	const slash = value.indexOf("/")
	if (slash < 1 || slash === value.length - 1) throw new Error(`Invalid fallback model: ${value}`)
	const [id, variant] = value.slice(slash + 1).split("#")
	if (!id) throw new Error(`Invalid fallback model: ${value}`)
	return { providerID: value.slice(0, slash), id, ...(variant ? { variant } : {}) }
}

function modelName(model: ModelRef): string {
	// V2 resolves an omitted variant to "default" before invoking hooks.
	// Treat those references as the same model to preserve chain/cooldown state.
	return `${model.providerID}/${model.id}${model.variant && model.variant !== "default" ? `#${model.variant}` : ""}`
}

async function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) throw signal.reason
	let abort!: () => void
	try {
		return await Promise.race([promise, new Promise<never>((_, reject) => {
			abort = () => reject(signal.reason)
			signal.addEventListener("abort", abort, { once: true })
		})])
	} finally {
		signal.removeEventListener("abort", abort)
	}
}

export async function setupV2(ctx: Plugin.Context) {
	const file = loadPluginConfig<V2FallbackConfig>(ctx.location.directory)
	const options = ctx.options as V2FallbackConfig
	const config = { ...DEFAULT_CONFIG, ...file, ...options }
	if (!config.enabled) return
	// Invalid or unset values normalize to the one-hour default here so the
	// quota policy only ever sees a usable millisecond duration.
	const rateLimitCooldownMs = resolveRateLimitCooldownMs(config.rate_limit_cooldown_seconds)
	const agents = { ...file.agents, ...options.agents }
	const resolvedAgents: Record<string, unknown> = {}
	const normalizeModels = (value: unknown) => normalizeFallbackModelsField(value).map((model) => modelName(parseModelRef(model)))
	const globalModels = normalizeModels(config.fallback_models)
	// Fail at load time rather than stopping a provider's retry for an invalid ref.
	for (const model of [...globalModels, ...Object.values(agents).flatMap((agent) => normalizeFallbackModelsField(agent.fallback_models))]) {
		parseModelRef(model)
	}
	const states = new Map<string, SessionState>()
	const subagentNotices = new Map<string, SubagentNotice>()
	const subagentTerminals = new Map<string, SubagentTerminal[]>()
	const controller = new AbortController()
	const registrations: Array<{ dispose(): Promise<void> }> = []
	let disposed = false
	let streamHealthy = true
	let compaction: V2CompactionFallback | undefined
	// "provider/model" → variant IDs for enabled models. undefined means the
	// inventory is untrusted, so no candidate is verified and native retry is kept.
	let inventory: Map<string, Set<string>> | undefined
	let inventoryUpdatedAt = 0
	let inventoryRequest: Promise<void> | undefined
	// The cooldown file is global to all OpenCode instances and projects. Read it
	// once at setup, then refresh before each decision so other instances' writes
	// are observed immediately.
	let cooldowns: CooldownSnapshot = readCooldownSnapshot()
	const quotaSignals = new Map<string, QuotaSignal>()
	const refreshCooldowns = (): GlobalCooldownSnapshot => {
		cooldowns = readCooldownSnapshot()
		return cooldowns
	}
	// Internal switches and manual selections share `switchModel`, and the host
	// selection event carries no origin. Mark each expected transition first so
	// its event is consumed instead of clearing a cooldown as a manual choice.
	const expectedModelSwitches: ModelSwitchMarker[] = []
	const pruneModelSwitchMarkers = (now = Date.now()) => {
		for (let index = expectedModelSwitches.length - 1; index >= 0; index--) {
			const marker = expectedModelSwitches[index]
			const age = now - marker.at
			if (age <= MODEL_SWITCH_MARKER_TTL_MS) continue
			expectedModelSwitches.splice(index, 1)
			// Pruning runs on every lookup, but each marker is appended once and
			// removed here, so this diagnostic is emitted at most once per marker.
			logInfo("V2 internal model switch marker expired", {
				sessionID: marker.sessionID, model: marker.model, ageMs: age,
			})
		}
	}
	const findModelSwitchMarker = (sessionID: string, model: ModelRef) => {
		pruneModelSwitchMarkers()
		const key = canonicalizeModelKey(modelName(model))
		return expectedModelSwitches.findIndex((marker) => marker.sessionID === sessionID && marker.model === key)
	}
	const consumeModelSwitchMarker = (sessionID: string, model: ModelRef) => {
		const index = findModelSwitchMarker(sessionID, model)
		if (index === -1) return false
		expectedModelSwitches.splice(index, 1)
		return true
	}
	const switchModelInternal = async (
		sessionID: string,
		model: ModelRef,
		options?: Parameters<Plugin.Context["session"]["switchModel"]>[1]
	) => {
		pruneModelSwitchMarkers()
		expectedModelSwitches.push({ sessionID, model: canonicalizeModelKey(modelName(model)), at: Date.now() })
		try {
			await ctx.session.switchModel({ sessionID, model }, options)
		} catch (error) {
			// No transition happened: never let its marker swallow a later manual selection.
			const index = findModelSwitchMarker(sessionID, model)
			if (index !== -1) expectedModelSwitches.splice(index, 1)
			throw error
		}
	}
	const takeQuotaSignal = (sessionID: string, kind: string, model: string): QuotaHeaderSource | undefined => {
		const key = quotaSignalKey(sessionID, kind, model)
		const signal = quotaSignals.get(key)
		if (!signal) return undefined
		quotaSignals.delete(key)
		const age = Date.now() - signal.at
		if (age <= QUOTA_SIGNAL_TTL_MS) return signal.headers
		// Outside the window the signal belongs to an earlier request: never
		// apply it to this one.
		logInfo("V2 quota signal expired", { sessionID, kind, model, ageMs: age })
		return undefined
	}
	const recordQuotaFailure = (sessionID: string, state: SessionState, error: unknown) => {
		if (!state.cooldownRequestID || state.cooldownRecordedToken === state.cooldownRequestID) return
		const model = state.fallback.currentModel
		if (!canonicalizeModelKey(model)) return
		const headers = takeQuotaSignal(sessionID, state.requestKind ?? "primary", model)
		const ttlMs = resolveQuotaCooldownMs(error, { headers, rateLimitCooldownMs })
		if (ttlMs === undefined) return
		state.cooldownRecordedToken = state.cooldownRequestID
		const reason = getErrorMessage(error).slice(0, 500) || "quota/rate-limit failure"
		const entry = recordCooldown(model, { ttlMs, reason })
		logInfo("V2 quota cooldown recorded", {
			sessionID, model, expiresAt: entry?.expiresAt, reason,
		})
	}
	const refreshInventory = async (force = false) => {
		const ttl = inventory ? 30_000 : 5_000
		if (!force && inventoryUpdatedAt > 0 && Date.now() - inventoryUpdatedAt < ttl) return
		if (inventoryRequest) return inventoryRequest
		const request = (async () => {
			try {
				const lookupSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
				const { data } = await withSignal(ctx.model.list({ location: { directory: ctx.location.directory } }), lookupSignal)
				inventory = new Map(data.filter((model) => model.enabled).map((model) => [
					`${model.providerID}/${model.modelID}`,
					new Set(model.variants.map((variant) => variant.id)),
				]))
			} catch (error) {
				inventory = undefined
				logError("V2 model inventory unavailable", { error: String(error) })
			} finally {
				inventoryUpdatedAt = Date.now()
			}
		})()
		inventoryRequest = request
		try {
			await request
		} finally {
			if (inventoryRequest === request) inventoryRequest = undefined
		}
	}
	const available = (name: string) => {
		if (!inventory) return false
		const { providerID, id, variant } = parseModelRef(name)
		const variants = inventory.get(`${providerID}/${id}`)
		return variants !== undefined && (!variant || variant === "default" || variants.has(variant))
	}
	const resolveAgentFallback = async (agentID: string) => {
		await refreshInventory()
		try {
			const lookupSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
			const { data: agent } = await withSignal(ctx.agent.get({ agentID, location: { directory: ctx.location.directory } }), lookupSignal)
			const models = normalizeFallbackModelsField(agent.request.body?.fallback_models).flatMap((model) => {
				try { return [modelName(parseModelRef(model))] } catch (error) {
					logError("V2 invalid legacy fallback model ignored", { agent: agentID, model, error: String(error) })
					return []
				}
			})
			const value = { model: agent.model && modelName(agent.model), fallback_models: models }
			if (JSON.stringify(resolvedAgents[agentID]) !== JSON.stringify(value)) {
				resolvedAgents[agentID] = value
				logInfo("V2 agent fallback configuration loaded", { directory: ctx.location.directory, agent: agentID, ...value })
			}
		} catch (error) {
			logError("V2 agent fallback configuration unavailable", { agent: agentID, error: String(error) })
		}
	}
	const notifications = await registerFallbackNotifications(ctx, config)
	registrations.push(notifications)
	const configuredChain = (agent: string) => {
		const merged = mergeAgentConfigs(resolvedAgents, agents)
		const models = normalizeModels(readFallbackModels(agent, merged))
		if (!models.length) return globalModels
		const primary = (merged?.[agent] as { model?: string } | undefined)?.model
		// Match v1: an opted-in agent can recover its configured primary when
		// the user manually selected a backup before the failure.
		if (primary && !models.includes(primary)) models.unshift(primary)
		return models
	}
	// Only host-listed candidates may suppress native retry or be switched to.
	const chain = (agent: string) => configuredChain(agent).filter(available)
	const clearTimer = (state: SessionState) => {
		clearTimeout(state.timer)
		state.timer = undefined
	}
	const clearPending = (state: SessionState) => {
		state.pending = undefined
		state.pendingBlockedProvider = undefined
	}
	const track = (sessionID: string, agent: string, model: ModelRef) => {
		const name = modelName(model)
		let state = states.get(sessionID)
		if (!state || (!state.pending && state.fallback.currentModel !== name)) {
			if (state) clearTimer(state)
			state = { fallback: createFallbackState(name), agent, cancelled: false, expectedInterrupts: 0, active: false, awaitingExecution: false, lastAccess: Date.now() }
			states.set(sessionID, state)
		}
		state.agent = agent
		state.lastAccess = Date.now()
		return state
	}
	const markSubagentNotices = (sessionID: string, status: SubagentNotice["status"]) => {
		for (const notice of subagentNotices.values()) {
			if (notice.childSessionID === sessionID && notice.status === "retrying") notice.status = status
		}
	}
	const recordSubagentTerminal = (sessionID: string, outcome: SubagentTerminal["outcome"], at: number) => {
		const state = states.get(sessionID)
		const terminals = subagentTerminals.get(sessionID) ?? []
		terminals.push({ outcome, at, requestStartedAt: state?.requestStartedAt })
		subagentTerminals.set(sessionID, terminals)
		if (state) state.terminalOutcome = outcome
		// A terminal result supersedes every intermediate error from that request.
		// Keep the records themselves so later child requests cannot resurrect them.
		markSubagentNotices(sessionID, "stale")
	}
	const latestSubagentTerminal = (sessionID: string) => subagentTerminals.get(sessionID)?.at(-1)
	const readSessionInfo = async (sessionID: string) => {
		const lookupSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
		return withSignal(ctx.session.get({ sessionID }), lookupSignal)
	}
	const preDispatchGuards = new Set<string>()
	/**
	 * Preventive pre-dispatch guard for brand-new sessions, native subagents
	 * included: when the model the host is about to run is globally cooling
	 * down, move to a verified inventory candidate before prompt admission.
	 * This is not a failure, so it records no cooldown and consumes no
	 * fallback attempt; originalModel stays the cooled model for later
	 * recovery. No candidate or no trusted inventory keeps native behavior.
	 */
	const guardCooldownBeforeDispatch = async (sessionID: string) => {
		if (!Object.keys(refreshCooldowns().entries).length) return
		if (preDispatchGuards.has(sessionID)) return
		preDispatchGuards.add(sessionID)
		try {
			let current: Awaited<ReturnType<Plugin.Context["session"]["get"]>>
			try {
				current = await readSessionInfo(sessionID)
			} catch (error) {
				logError("V2 pre-dispatch cooldown lookup failed", { sessionID, error: String(error) })
				return
			}
			if (disposed || !current.model) return
			const initialModel = modelName(current.model)
			if (!cooldowns.entries[canonicalizeModelKey(initialModel)]) return
			const agent = current.agent
			if (!agent) return
			await resolveAgentFallback(agent)
			if (disposed || states.has(sessionID)) return
			const candidates = chain(agent)
			if (!candidates.length) return
			// Inventory refresh can take long enough for the cooldown to expire
			// or a manual selection to clear it: never switch on a stale read.
			const snapshot = refreshCooldowns()
			if (!snapshot.entries[canonicalizeModelKey(initialModel)]) return
			const selection = selectFallbackCandidate(
				createFallbackState(initialModel), candidates, config.cooldown_seconds, undefined, snapshot
			)
			if (!selection.model) return
			try {
				// The internal marker keeps the host's selection event from
				// clearing the cooldown as if the user had chosen the model.
				await switchModelInternal(sessionID, parseModelRef(selection.model), { signal: controller.signal })
			} catch (error) {
				logError("V2 pre-dispatch model switch failed", {
					sessionID, from: initialModel, to: selection.model, error: String(error),
				})
				return
			}
			if (disposed || states.has(sessionID)) return
			const fallback = createFallbackState(initialModel)
			fallback.currentModel = selection.model
			fallback.fallbackIndex = candidates.indexOf(selection.model)
			states.set(sessionID, {
				fallback, agent, cancelled: false, expectedInterrupts: 0,
				active: false, awaitingExecution: false, lastAccess: Date.now(),
			})
			logInfo("V2 pre-dispatch model switch", { sessionID, from: initialModel, to: selection.model })
		} finally {
			preDispatchGuards.delete(sessionID)
		}
	}
	/**
	 * Surface a cooldown wait once per request. plan(), the dispatch refresh,
	 * retry and execution.failed can all observe the same exhaustion, so the
	 * request token is the dedupe key. Delivery is UI-only (RPC), never model
	 * context. The registered notifier is a no-op when notify_on_fallback is off.
	 */
	const reportCooldownExhausted = (sessionID: string, state: SessionState, info: FallbackCooldownInfo) => {
		state.cooldownExhausted = { ...info, message: cooldownFailureMessage(info) }
		const token = state.cooldownRequestID ?? state.requestToken
		if (!token || state.cooldownNotifiedToken === token) return
		state.cooldownNotifiedToken = token
		void notifications.notify({
			sessionID,
			from: state.fallback.currentModel,
			to: info.nextAvailableModel ?? state.fallback.currentModel,
			kind: "primary",
			nextAvailableAt: info.nextAvailableAt,
			...(info.nextAvailableModel ? { nextAvailableModel: info.nextAvailableModel } : {}),
			blockedModels: info.blockedModels,
		})
	}
	const plan = (sessionID: string, state: SessionState, error: unknown, timeout = false) => {
		if (disposed || state.cancelled || !streamHealthy) return
		if (state.requestKind !== "primary") return
		if (!timeout) recordQuotaFailure(sessionID, state, error)
		if (!timeout && !isRetryableError(error, config.retry_on_errors, config.retryable_error_patterns)) return
		if (state.pending) return state.pending
		const fallbackChain = chain(state.agent)
		const blockedProvider = isProviderWideRateLimitError(error) ? state.fallback.currentModel.split("/")[0] : undefined
		const result = planFallback(
			sessionID, state.fallback, fallbackChain, config, blockedProvider, refreshCooldowns()
		)
		if (!result.success) {
			// Verified candidates exist but are all cooling down: own the terminal
			// failure instead of starting another native backoff. An untrusted or
			// empty inventory never suppresses native retry.
			if (result.cooldown && fallbackChain.length > 0) {
				reportCooldownExhausted(sessionID, state, result.cooldown)
				logInfo("V2 cooldown exhausted all verified fallbacks", { sessionID, ...result.cooldown })
			} else state.cooldownExhausted = undefined
			return
		}
		state.cooldownExhausted = undefined
		state.pending = result
		state.pendingBlockedProvider = blockedProvider
		clearTimer(state)
		return result
	}
	const dispatch = (sessionID: string, state: SessionState, interrupt = false) => {
		if (!state.pending || state.cancelled || disposed) return
		state.pendingReady = true
		state.pendingInterrupt ||= interrupt
		if (state.dispatch) return
		let pending = state.pending
		state.recoveryFailed = false
		const shouldInterrupt = state.pendingInterrupt
		state.pendingReady = false
		state.pendingInterrupt = false
		// Never await session.wait from a hook or the event consumer: the host
		// must finish the failed execution and the stream must keep draining.
		state.dispatch = (async () => {
			if (shouldInterrupt) {
				state.expectedInterrupts++
				try {
					const result = await ctx.session.interrupt({ sessionID, resume: false }, { signal: controller.signal })
					if (!result.interrupted) state.expectedInterrupts = Math.max(0, state.expectedInterrupts - 1)
				} catch (error) {
					state.expectedInterrupts = Math.max(0, state.expectedInterrupts - 1)
					throw error
				}
			}
			await ctx.session.wait({ sessionID }, { signal: controller.signal })
			if (disposed || state.cancelled || state.pending !== pending) return
			if (state.requestKind !== "primary") { clearPending(state); return }
			// Recheck immediately before persisting: the host model inventory may have
			// changed since the synchronous retry hook admitted this candidate.
			await refreshInventory(true)
			if (disposed || state.cancelled || state.pending !== pending) return
			if (state.requestKind !== "primary") { clearPending(state); return }
			if (!available(pending.newModel)) {
				const fallbackChain = chain(state.agent)
				const refreshed = planFallback(
					sessionID, state.fallback, fallbackChain, config, state.pendingBlockedProvider, refreshCooldowns()
				)
				if (!refreshed.success) {
					if (refreshed.cooldown && fallbackChain.length > 0) {
						reportCooldownExhausted(sessionID, state, refreshed.cooldown)
					}
					clearPending(state)
					state.active = false
					state.awaitingExecution = false
					state.recoveryFailed = true
					markSubagentNotices(sessionID, "final")
					return
				}
				pending = refreshed
				state.pending = refreshed
			}
			await switchModelInternal(sessionID, parseModelRef(pending.newModel), { signal: controller.signal })
			if (disposed || state.cancelled || state.pending !== pending) return
			// Commit before prompt admission: new step events can arrive before
			// the admission promise returns, and must see the selected model.
			commitFallback(state.fallback, pending)
			state.ownedExecution = true
			clearPending(state)
			state.messageID = undefined
			state.active = false
			state.requestToken = undefined
			state.awaitingExecution = true
			state.requestStartedAt = Date.now()
			await ctx.session.prompt({ sessionID, text: FALLBACK_CONTINUATION_PROMPT, resume: true,
				metadata: { [PLUGIN_NAME]: true } }, { signal: controller.signal })
			// A parent's first interrupt may have raced with prompt admission.
			// Once admission resolves, cancel the now-existing execution again.
			if (state.cancelled || state.parentCancelled) {
				await withSignal(ctx.session.interrupt({ sessionID, resume: false }), controller.signal)
				return
			}
			logInfo("V2 fallback dispatched", { sessionID, from: pending.failedModel, model: pending.newModel })
			void notifications.notify({ sessionID, from: pending.failedModel, to: pending.newModel, kind: "primary" })
		})().catch((error) => {
			if (!disposed) logError("V2 fallback dispatch failed", { sessionID, error: String(error) })
			if (!state.pending || state.pending === pending) {
				clearPending(state)
				state.active = false
				state.awaitingExecution = false
				state.recoveryFailed = true
				markSubagentNotices(sessionID, "final")
			}
		}).finally(() => {
			state.dispatch = undefined
			if (state.pendingReady) dispatch(sessionID, state, state.pendingInterrupt)
		})
	}
	const startRequest = (sessionID: string, state: SessionState) => {
		clearTimer(state)
		state.messageID = undefined
		state.cancelled = false
		state.active = true
		state.awaitingExecution = false
		state.recoveryFailed = false
		state.terminalOutcome = undefined
		state.cooldownExhausted = undefined
		state.requestKind = "primary"
		state.requestStartedAt = Date.now()
		state.cooldownRequestID = Symbol("quota-request")
		const token = Symbol("request")
		state.requestToken = token
		if (config.timeout_seconds <= 0 || !chain(state.agent).length) return
		state.timer = setTimeout(() => {
			if (state.requestToken !== token || state.cancelled) return
			logInfo("V2 first-token window expired", { sessionID, messageID: state.messageID })
			if (plan(sessionID, state, undefined, true)) dispatch(sessionID, state, true)
		}, config.timeout_seconds * 1000)
		state.timer.unref()
	}
	const retryingSubagent = (state: SessionState | undefined) => Boolean(state && !state.cancelled && !state.recoveryFailed && !state.terminalOutcome &&
		(state.pending || state.dispatch || state.awaitingExecution || (state.active && state.fallback.attemptCount > 0)))
	const errorNoticePattern = /<background-result\b(?=[^>]*\bkind="subagent")(?=[^>]*\bstate="(error|cancelled)")[^>]*>[\s\S]*?<\/background-result>/g
	const errorNoticeTestPattern = /<background-result\b(?=[^>]*\bkind="subagent")(?=[^>]*\bstate="(error|cancelled)")[^>]*>[\s\S]*?<\/background-result>/
	const anyNoticePattern = /<background-result\b[^>]*>[\s\S]*?<\/background-result>/g
	const staleNoticeText = "[Stale fallback notice omitted: a later subagent outcome supersedes this retry.]"
	const messageKey = (message: SessionHooks["context"]["messages"][number], index: number) =>
		typeof message.id === "string" && message.id ? `id:${message.id}` : `index:${index}`
	const textWithoutNotices = (text: string) => text.replace(anyNoticePattern, "").trim()
	const hasNonNoticeContent = (message: SessionHooks["context"]["messages"][number]) => {
		if (typeof message.content === "string") return Boolean(textWithoutNotices(message.content))
		if (!Array.isArray(message.content)) return true
		return message.content.some((part) => part?.type !== "text" || typeof part.text !== "string" || Boolean(textWithoutNotices(part.text)))
	}
	const readParentMessageTimes = async (parentSessionID: string) => {
		const times = new Map<string, number>()
		try {
			const lookupSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
			const history = await withSignal(ctx.session.context({ sessionID: parentSessionID }), lookupSignal)
			for (const message of history) {
				if (message.id && message.time?.created !== undefined) times.set(message.id, message.time.created)
			}
		} catch (error) {
			logError("V2 subagent notice history read failed", { sessionID: parentSessionID, error: String(error) })
		}
		return times
	}
	const rewriteFallbackText = async (
		text: string,
		parentSessionID: string,
		noticeKeyPrefix: string,
		messageID: string | undefined,
		messageTimes: Map<string, number>,
		deliveryScope: string,
		finalSeen: Set<string>,
		childInfo: Map<string, Awaited<ReturnType<Plugin.Context["session"]["get"]>> | null>,
	): Promise<string> => {
		let result = ""
		let cursor = 0
		for (const match of text.matchAll(errorNoticePattern)) {
			result += text.slice(cursor, match.index)
			cursor = match.index! + match[0].length
			const notice = match[0]
			const childSessionID = /\bsessionID="([^"]+)"/.exec(notice)?.[1]
			if (!childSessionID) { result += notice; continue }
			const key = `${parentSessionID}:${noticeKeyPrefix}:${match.index}`
			const state = states.get(childSessionID)
			const createdAt = messageID ? messageTimes.get(messageID) : undefined
			let record = subagentNotices.get(key)
			if (!record) {
				record = { key, parentSessionID, childSessionID, notice, status: "final", requestStartedAt: state?.requestStartedAt, createdAt }
				subagentNotices.set(key, record)
			} else {
				record.requestStartedAt ??= state?.requestStartedAt
				record.createdAt ??= createdAt
			}
			const omitStale = () => {
				record!.status = "stale"
				result += staleNoticeText
				logInfo("V2 stale subagent error notice omitted", { parentSessionID, childSessionID })
			}
			if (record.status === "stale") {
				omitStale()
				continue
			}
			if (retryingSubagent(state)) {
				record.status = "retrying"
				record.requestStartedAt = state!.requestStartedAt
				const from = state!.pending?.failedModel
				const to = state!.pending?.newModel ?? state!.fallback.currentModel
				result += notice
					.replace(/\bstate="(error|cancelled)"/, 'state="running"')
					.replace(/>[\s\S]*?(<\/background-result>)$/, `>\nModel fallback in progress${from ? ` (${from} -> ${to})` : `; retrying with ${to}`}. The subagent is still running. Do not launch a replacement or repeat its task; wait for the final result.\n$1`)
				logInfo("V2 subagent fallback notice rewritten", { parentSessionID, childSessionID, from, to })
				continue
			}
			const terminal = latestSubagentTerminal(childSessionID)
			if (terminal && createdAt !== undefined && createdAt < terminal.at) {
				omitStale()
				continue
			}
			if (record.status === "retrying") {
				const requestTerminal = subagentTerminals.get(childSessionID)?.find((entry) => entry.requestStartedAt === record.requestStartedAt)
				if (requestTerminal || state?.terminalOutcome === "succeeded") {
					omitStale()
					continue
				}
				if (state?.terminalOutcome === "failed" || state?.terminalOutcome === "interrupted") {
					record.status = "final"
				} else {
					let info = childInfo.get(childSessionID)
					if (info === undefined) {
						try {
							info = await readSessionInfo(childSessionID)
						} catch (error) {
							logError("V2 subagent notice state read failed", { sessionID: childSessionID, error: String(error) })
							info = null
						}
						childInfo.set(childSessionID, info)
					}
					if (info?.outcome === "succeeded") {
						omitStale()
						continue
					}
					if (info?.outcome === "failed" || info?.outcome === "interrupted") record.status = "final"
					else {
						// Fail open when the host cannot prove a terminal outcome. Hiding a
						// final error is worse than briefly showing an old retry notice.
						result += notice
						continue
					}
				}
			}
			if (state?.terminalOutcome === "succeeded" && createdAt === undefined) {
				omitStale()
				continue
			}
			if (!state && !terminal) {
				let info = childInfo.get(childSessionID)
				if (info === undefined) {
					try {
						info = await readSessionInfo(childSessionID)
					} catch (error) {
						logError("V2 subagent notice state read failed", { sessionID: childSessionID, error: String(error) })
						info = null
					}
					childInfo.set(childSessionID, info)
				}
				const busy = (info as any)?.time?.busy
				const idle = info?.time?.idle
				const active = busy !== undefined && (idle === undefined || busy > idle)
				if (active) {
					result += notice
						.replace(/\bstate="(error|cancelled)"/, 'state="running"')
						.replace(/>[\s\S]*?(<\/background-result>)$/, `>\nModel fallback in progress. The subagent is still running. Do not launch a replacement or repeat its task; wait for the final result.\n$1`)
					logInfo("V2 subagent fallback notice rewritten", { parentSessionID, childSessionID })
					continue
				}
				if (info?.outcome === "succeeded") {
					omitStale()
					continue
				}
			}
			const deliveryKey = `${deliveryScope}:${childSessionID}:${record.requestStartedAt ?? state?.requestStartedAt ?? "unknown"}:${notice}`
			if (finalSeen.has(deliveryKey)) {
				result += "[Duplicate subagent notice omitted.]"
				continue
			}
			finalSeen.add(deliveryKey)
			if (state?.cooldownExhausted && !notice.includes(COOLDOWN_NOTICE_MARKER)) {
				// Keep the host's single terminal notice; only enrich its text with
				// the cooldown wait. Never add a second delivery.
				const suffix = `\n${COOLDOWN_NOTICE_MARKER} ${state.cooldownExhausted.message}\n`
				result += notice.replace(/(<\/background-result>)$/, `${suffix}$1`)
				logInfo("V2 terminal subagent notice includes cooldown wait", { parentSessionID, childSessionID })
				continue
			}
			result += notice
		}
		return result + text.slice(cursor)
	}
	const rewriteFallbackNotices = async (messages: SessionHooks["context"]["messages"], parentSessionID: string) => {
		const hasErrorNotice = messages.some((message) => {
			if (message.role !== "user" && message.role !== "tool") return false
			if (typeof message.content === "string") return errorNoticeTestPattern.test(message.content)
			return Array.isArray(message.content) && message.content.some((part) => part?.type === "text" && typeof part.text === "string" && errorNoticeTestPattern.test(part.text))
		})
		if (!hasErrorNotice) return
		const messageTimes = await readParentMessageTimes(parentSessionID)
		const finalSeen = new Set<string>()
		const childInfo = new Map<string, Awaited<ReturnType<Plugin.Context["session"]["get"]>> | null>()
		let deliveryScope = "initial"
		for (const [messageIndex, message] of messages.entries()) {
			if (message.role !== "user" && message.role !== "tool") continue
			const key = messageKey(message, messageIndex)
			if (hasNonNoticeContent(message)) deliveryScope = key
			if (typeof message.content === "string") {
				const rewritten = await rewriteFallbackText(message.content, parentSessionID, key, message.id, messageTimes, deliveryScope, finalSeen, childInfo)
				if (rewritten !== message.content) (message as { content: unknown }).content = rewritten
				continue
			}
			if (!Array.isArray(message.content)) continue
			for (const [partIndex, part] of message.content.entries()) {
				if (part?.type !== "text" || typeof part.text !== "string") continue
				const rewritten = await rewriteFallbackText(part.text, parentSessionID, `${key}:part:${partIndex}`, message.id, messageTimes, deliveryScope, finalSeen, childInfo)
				if (rewritten !== part.text) part.text = rewritten
			}
		}
	}

	const retry = (event: SessionHooks["retry"]) => {
		const state = states.get(event.sessionID)
		if (!state || state.requestKind !== "primary" || state.agent !== event.agent || state.fallback.currentModel !== modelName(event.model)) return
		if (plan(event.sessionID, state, event.error)) event.decision = { retry: false }
		else if (state.cooldownExhausted) event.decision = { retry: false }
		else if (!disposed && !state.cancelled && streamHealthy && state.ownedExecution &&
			isRetryableError(event.error, config.retry_on_errors, config.retryable_error_patterns)) {
			// Once recovery owns this turn, exhaustion must reach the host's final
			// failure instead of starting another native backoff loop on the last model.
			// The execution.failed event remains authoritative for final delivery.
			event.decision = { retry: false }
		}
	}
	const prompt = async (event: SessionHooks["prompt"]) => {
		if (event.metadata?.[PLUGIN_NAME]) return
		const state = states.get(event.sessionID)
		if (state) state.parentCancelled = false
		// Brand-new sessions (including native subagents) have no state yet:
		// switch away from a globally cooled initial model before the host
		// admits the prompt. Without a verified candidate nothing changes.
		if (!state) {
			await guardCooldownBeforeDispatch(event.sessionID)
			return
		}
		// Steer/queue admission can happen while a model is still running.
		// Recovery belongs to the next user turn, not the active request.
		if (state.active || state.dispatch) return
		try {
			clearTimer(state)
			clearPending(state)
			state.cancelled = false
			state.parentCancelled = false
			state.lastAccess = Date.now()
			const current = await ctx.session.get({ sessionID: event.sessionID })
			if (current.model && modelName(current.model) !== state.fallback.currentModel) {
				states.delete(event.sessionID)
				return
			}
			const original = state.fallback.originalModel
			if (original !== state.fallback.currentModel &&
				!isModelInCooldown(original, state.fallback, config.cooldown_seconds, refreshCooldowns())) {
				await switchModelInternal(event.sessionID, parseModelRef(original))
				state.fallback = createFallbackState(original)
			} else {
				state.fallback.attemptCount = 0
				state.fallback.fallbackIndex = -1
			}
		} catch (error) {
			logError("V2 cooldown recovery failed", { sessionID: event.sessionID, error: String(error) })
		}
	}
	const handleEvent = (event: OpenCodeEvent) => {
		if (event.location && (event.location.directory !== ctx.location.directory ||
			("workspaceID" in event.location && event.location.workspaceID !== ctx.location.workspaceID))) return
		if (event.type === "model.updated" || event.type === "provider.updated") {
			void refreshInventory(true)
			return
		}
		compaction?.handleEvent(event)
		const data = event.data
		if (!("sessionID" in data)) return
		const sessionID = data.sessionID
		if (compaction?.isInternal(sessionID)) return
		if (event.type === "session.model.selected") {
			// An expected internal transition is not a user choice: keep cooldowns.
			if (consumeModelSwitchMarker(sessionID, event.data.model)) return
			const key = canonicalizeModelKey(modelName(event.data.model))
			if (!key) return
			// A manual selection (any variant of it) releases only that model.
			const cleared = clearCooldowns(key)
			if (cleared.length) {
				cooldowns = readCooldownSnapshot()
				logInfo("V2 manual model selection cleared cooldown", { sessionID, model: key, cleared })
			}
			return
		}
		if (event.type === "session.step.started") {
			if (!event.location && !states.has(sessionID)) return
			const state = track(sessionID, event.data.agent, event.data.model)
			if (state.messageID === event.data.assistantMessageID) return
			// Some hosts emit step.started only once the stream starts. Start
			// the deadline in the context hook so a stream with no first frame
			// cannot evade TTFT; bind its durable ID here without resetting it.
			if (!state.requestToken) startRequest(sessionID, state)
			state.messageID = event.data.assistantMessageID
			return
		}
		const state = states.get(sessionID)
		if (!state) return
		state.lastAccess = Date.now()
		if ("assistantMessageID" in data && data.assistantMessageID !== state.messageID) return
		if (event.type === "session.text.delta" || event.type === "session.reasoning.delta" || event.type === "session.tool.input.delta") {
			if (event.data.delta.length) clearTimer(state)
		} else if (event.type === "session.text.started" || event.type === "session.reasoning.started" ||
			event.type === "session.tool.input.started" || event.type === "session.tool.called" || event.type === "session.step.ended") {
			// Native hosts can publish a tool-input start without forwarding its
			// argument deltas. The start already proves model output has arrived;
			// TTFT must not interrupt the remainder of that healthy stream.
			clearTimer(state)
		} else if (event.type === "session.step.failed") {
			clearTimer(state)
			plan(sessionID, state, event.data.error)
		} else if (event.type === "session.execution.failed") {
			clearTimer(state)
			state.active = false
			state.awaitingExecution = false
			state.requestToken = undefined
			if (plan(sessionID, state, event.data.error)) dispatch(sessionID, state)
			else {
				state.ownedExecution = false
				if (!state.dispatch) {
					clearPending(state)
					if (state.requestKind === "primary") recordSubagentTerminal(sessionID, "failed", event.created)
				}
			}
		} else if (event.type === "session.execution.interrupted" || event.type === "session.deleted") {
			if (event.type === "session.execution.interrupted" && state.expectedInterrupts > 0) {
				state.expectedInterrupts--
				return
			}
			clearTimer(state)
			state.active = false
			state.cancelled = true
			state.ownedExecution = false
			state.awaitingExecution = false
			clearPending(state)
			state.pendingReady = false
			if (state.requestKind === "primary") recordSubagentTerminal(sessionID, "interrupted", event.created)
			if (event.type === "session.deleted") states.delete(sessionID)
		} else if (event.type === "session.idle" || event.type === "session.execution.succeeded") {
			// The old execution's idle can arrive after fallback admission.
			if (state.dispatch || state.awaitingExecution || (state.requestStartedAt !== undefined && event.created < state.requestStartedAt)) return
			clearTimer(state)
			state.active = false
			state.requestToken = undefined
			clearPending(state)
			state.pendingReady = false
			state.expectedInterrupts = 0
			state.ownedExecution = false
			if (event.type === "session.execution.succeeded" && state.requestKind === "primary") recordSubagentTerminal(sessionID, "succeeded", event.created)
		} else if (event.type === "session.compaction.failed") {
			// Compaction recovery injects a summary through its own hook;
			// never continue a failed compaction as an ordinary prompt.
			clearTimer(state)
			state.requestKind = "compaction"
			clearPending(state)
		}
	}
	try {
		if (config.compaction_fallback) {
			compaction = await installV2CompactionFallback(ctx, {
				config,
				childAgent: () => "compaction",
				streamHealthy: () => streamHealthy,
				chain: async (agent) => {
					await resolveAgentFallback("compaction")
					// V1 compaction-specific chains take precedence over the parent
					// agent. Explicit empty overrides still select the global chain.
					if (Object.hasOwn(agents, "compaction") || normalizeFallbackModelsField(readFallbackModels("compaction", resolvedAgents)).length) return chain("compaction")
					if (agent !== "compaction") await resolveAgentFallback(agent)
					return chain(agent)
				},
				notify: notifications.notify,
				clearMainTimer: (sessionID) => {
					const state = states.get(sessionID)
					if (state) { clearTimer(state); state.requestKind = "compaction" }
				},
			})
			registrations.push(compaction)
		}
		if (config.foreground_task_fallback) {
			registrations.push(await installV2ForegroundTaskFallback(ctx, {
				isCancelled: (sessionID) => states.get(sessionID)?.cancelled === true,
				cancelFallback: (sessionID) => {
					compaction?.cancel(sessionID)
					const state = states.get(sessionID)
					if (!state) return
					clearTimer(state)
					state.cancelled = true
					state.parentCancelled = true
					clearPending(state)
					state.pendingReady = false
					state.active = false
					state.awaitingExecution = false
					state.requestToken = undefined
				},
				ownsFallback: (sessionID) => {
					const state = states.get(sessionID)
					return Boolean(state && !state.cancelled && (state.pending || state.dispatch || state.fallback.attemptCount > 0 || (state.active && chain(state.agent).length)))
				},
				cooldownFailure: (sessionID) => states.get(sessionID)?.cooldownExhausted?.message,
				async waitForFallback(sessionID, signal, notBeforeMs) {
					const abort = AbortSignal.any([signal, controller.signal])
					while (!abort.aborted) {
						const state = states.get(sessionID)
						if (state?.cancelled || state?.recoveryFailed || disposed) return
						if (!state) {
							const current = await withSignal(ctx.session.get({ sessionID }), abort)
							if (current.outcome && current.time.idle !== undefined && current.time.idle >= (notBeforeMs ?? 0)) return
							try { await sleep(50, undefined, { signal: abort }) } catch { return }
							continue
						}
						// A follow-up can be admitted while the session still exposes the
						// previous outcome. Wait for the new context hook (or a new terminal
						// outcome) instead of returning that stale result to the parent.
						if (notBeforeMs !== undefined && !state.active && (state.requestStartedAt ?? 0) < notBeforeMs) {
							const current = await withSignal(ctx.session.get({ sessionID }), abort)
							if (current.outcome && current.time.idle !== undefined && current.time.idle >= notBeforeMs) return
							try { await sleep(50, undefined, { signal: abort }) } catch { return }
							continue
						}
						if (!state.pending && !state.dispatch && !state.awaitingExecution) {
							const current = await withSignal(ctx.session.get({ sessionID }), abort)
							// Check ownership again: another failure may have queued a
							// new continuation while this read was in flight.
							if (!state.pending && !state.dispatch && !state.awaitingExecution && !state.cancelled && !abort.aborted) {
								const hostIdle = current.time?.idle !== undefined && current.time.idle >= (state.requestStartedAt ?? 0)
								const terminal = hostIdle || (!state.active && current.time?.idle === undefined)
								if (state.fallback.attemptCount > 0 && current.outcome === "succeeded" && terminal) {
									return withSignal(readV2ForegroundSubagentOutput(ctx, sessionID), abort)
								}
								if (current.outcome && terminal) return
							}
						}
						try { await sleep(50, undefined, { signal: abort }) } catch { return }
					}
				},
			}))
		}
		registrations.push(await ctx.session.hook("context", async (event) => {
			if (disposed || compaction?.isInternal(event.sessionID)) return
			if (config.foreground_task_fallback) {
				try { await rewriteFallbackNotices(event.messages, event.sessionID) } catch (error) {
					logError("V2 subagent fallback notice rewrite failed", { sessionID: event.sessionID, error: String(error) })
				}
			}
			if (states.get(event.sessionID)?.parentCancelled) {
				void ctx.session.interrupt({ sessionID: event.sessionID, resume: false }).catch((error) => {
					if (!disposed) logError("V2 cancelled child interrupt failed", { sessionID: event.sessionID, error: String(error) })
				})
				return
			}
			const state = track(event.sessionID, event.agent, event.model)
			clearTimer(state)
			state.cancelled = false
			state.active = true
			state.awaitingExecution = false
			state.requestStartedAt = Date.now()
			const token = Symbol("context")
			state.requestToken = token
			// Fetch after host config/Markdown transforms have finished. V2 moves
			// legacy arbitrary agent fields into request.body; the resolved API
			// preserves OpenCode's project/global/env precedence and reloads.
			await resolveAgentFallback(event.agent)
			if (!disposed && !state.cancelled && states.get(event.sessionID) === state && state.requestToken === token) {
				startRequest(event.sessionID, state)
			}
		}))
		registrations.push(await ctx.session.hook("model.request", (event) => {
			const state = states.get(event.sessionID)
			if (state && event.kind === "compaction") {
				state.requestKind = "compaction"
				clearTimer(state)
				clearPending(state)
				return
			}
			if (state && state.fallback.currentModel === modelName(event.model)) {
				// Title/generate can run concurrently with the primary request.
				// Their arrival must not steal its retry ownership or TTFT window.
				if (state.active && event.kind !== "primary" && event.kind !== "compaction") return
				state.requestKind = event.kind
			}
		}))
		registrations.push(await ctx.session.hook("http.response", (event) => {
			// Only primary model traffic can drive this plugin's fallback. Title and
			// generate requests share the session but must never contribute headers.
			if (disposed || event.kind !== "primary") return
			const state = states.get(event.sessionID)
			const model = modelName(event.model)
			if (!state || state.fallback.currentModel !== model) return
			const headers = event.response?.headers
			if (!hasQuotaResetHeader(headers)) return
			// Header-only: never touch response.body, which may stream indefinitely.
			quotaSignals.set(quotaSignalKey(event.sessionID, event.kind, model), { headers, at: Date.now() })
		}))
		registrations.push(await ctx.session.hook("retry", retry))
		registrations.push(await ctx.session.hook("prompt", prompt))
	} catch (error) {
		await Promise.all(registrations.map((registration) => registration.dispose()))
		throw error
	}
	void (async () => {
		while (!disposed) {
			try {
				for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
					streamHealthy = true
					handleEvent(event)
				}
			} catch (error) {
				if (!disposed) logError("V2 fallback event subscription failed", { error: String(error) })
			}
			streamHealthy = false
			// Missing cancellation/progress events cannot leave a child generating.
			compaction?.cancelAll()
			for (const state of states.values()) {
				clearTimer(state)
				state.active = false
				state.awaitingExecution = false
				if (!state.dispatch) clearPending(state)
			}
			try { await sleep(1000, undefined, { signal: controller.signal }) } catch { break }
		}
	})()
	const cleanupInterval = setInterval(() => {
		const now = Date.now()
		const cutoff = now - QUOTA_SIGNAL_TTL_MS
		let expiredSignals = 0
		let oldestExpiredSignalMs = 0
		for (const [key, signal] of quotaSignals) {
			if (signal.at >= cutoff) continue
			quotaSignals.delete(key)
			expiredSignals++
			oldestExpiredSignalMs = Math.max(oldestExpiredSignalMs, now - signal.at)
		}
		// One aggregate line per cleanup cycle: individual signals can be many,
		// and each is already diagnosed when a request tries to consume it.
		if (expiredSignals) {
			logInfo("V2 expired quota signals discarded", { count: expiredSignals, oldestAgeMs: oldestExpiredSignalMs })
		}
		pruneModelSwitchMarkers(now)
		for (const [id, state] of states) {
			if (!state.active && !state.awaitingExecution && !state.dispatch && !state.timer && Date.now() - state.lastAccess > 30 * 60 * 1000) {
				states.delete(id)
				for (const [key, notice] of subagentNotices) {
					if (notice.parentSessionID === id) subagentNotices.delete(key)
				}
				if (![...subagentNotices.values()].some((notice) => notice.childSessionID === id)) subagentTerminals.delete(id)
			}
		}
	}, 5 * 60 * 1000)
	cleanupInterval.unref()
	logInfo("V2 fallback plugin initialized", {
		directory: ctx.location.directory, models: globalModels,
		runtime: V2_RUNTIME, backgroundRuntime: BACKGROUND_RUNTIME, generationID: crypto.randomUUID(),
	})
	return async () => {
		disposed = true
		controller.abort()
		clearInterval(cleanupInterval)
		for (const state of states.values()) { state.cancelled = true; clearTimer(state) }
		states.clear()
		subagentNotices.clear()
		subagentTerminals.clear()
		quotaSignals.clear()
		expectedModelSwitches.length = 0
		await Promise.all(registrations.map((registration) => registration.dispose()))
	}
}

const definition: Plugin.Plugin = { id: PLUGIN_NAME, setup: setupV2 }
export default {
	...definition,
	// V1 >=1.18.29 understands object entrypoints. Lazy import keeps its
	// runtime/schema helpers out of the V2 setup path.
	async server(...args: Parameters<typeof import("./v1").default>) {
		return (await import("./v1")).default(...args)
	},
}
