import type { Plugin } from "@opencode/plugin"
import { setTimeout as sleep } from "node:timers/promises"
import type { OpenCodeEvent } from "@opencode/client"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import type { FallbackPlan, FallbackPluginConfig, FallbackState } from "./types"
import { DEFAULT_CONFIG, PLUGIN_NAME } from "./constants"
import { loadPluginConfig } from "./plugin-config"
import { mergeAgentConfigs, normalizeFallbackModelsField, readFallbackModels } from "./config-reader"
import { createFallbackState, planFallback, commitFallback, isModelInCooldown } from "./fallback-state"
import { isRetryableError, isProviderWideRateLimitError } from "./error-classifier"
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
	const plan = (sessionID: string, state: SessionState, error: unknown, timeout = false) => {
		if (disposed || state.cancelled || !streamHealthy) return
		if (state.requestKind !== "primary") return
		if (!timeout && !isRetryableError(error, config.retry_on_errors, config.retryable_error_patterns)) return
		if (state.pending) return state.pending
		const blockedProvider = isProviderWideRateLimitError(error) ? state.fallback.currentModel.split("/")[0] : undefined
		const result = planFallback(sessionID, state.fallback, chain(state.agent), config, blockedProvider)
		if (!result.success) return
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
				const refreshed = planFallback(sessionID, state.fallback, chain(state.agent), config, state.pendingBlockedProvider)
				if (!refreshed.success) {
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
			await ctx.session.switchModel({ sessionID, model: parseModelRef(pending.newModel) }, { signal: controller.signal })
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
		state.requestKind = "primary"
		state.requestStartedAt = Date.now()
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
		// Steer/queue admission can happen while a model is still running.
		// Recovery belongs to the next user turn, not the active request.
		if (!state || state.active || state.dispatch) return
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
			if (original !== state.fallback.currentModel && !isModelInCooldown(original, state.fallback, config.cooldown_seconds)) {
				await ctx.session.switchModel({ sessionID: event.sessionID, model: parseModelRef(original) })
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
