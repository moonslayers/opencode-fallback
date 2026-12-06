/**
 * Config reader for the standalone fallback plugin.
 *
 * Reads `fallback_models` from OpenCode's agent config section
 * (passed via the plugin config hook), NOT from oh-my-opencode.jsonc.
 */

import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { parse as parseJsonc } from "jsonc-parser"
import { logInfo } from "./logger"

type AgentRecord = Record<string, unknown>

const SESSION_ID_NOISE_WORDS = new Set(["ses", "work", "task", "session"])

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * OpenCode and plugins may expose agent definitions under either `agent` or
 * `agents`. Preserve both sources, with explicit singular entries overriding
 * fields for the same agent.
 */
export function mergeAgentConfigs(
	pluralAgents: unknown,
	singularAgent: unknown
): AgentRecord | undefined {
	const plural = isRecord(pluralAgents) ? pluralAgents : {}
	const singular = isRecord(singularAgent) ? singularAgent : {}
	const names = new Set([...Object.keys(plural), ...Object.keys(singular)])
	if (names.size === 0) return undefined

	const merged: AgentRecord = {}
	for (const name of names) {
		const pluralConfig = isRecord(plural[name]) ? plural[name] : undefined
		const singularConfig = isRecord(singular[name]) ? singular[name] : undefined
		if (pluralConfig && singularConfig) {
			merged[name] = { ...pluralConfig, ...singularConfig }
		} else {
			merged[name] = singularConfig ?? pluralConfig ?? singular[name] ?? plural[name]
		}
	}

	return merged
}

export function normalizeFallbackModelsField(
	value: unknown
): string[] {
	if (!value) return []
	if (typeof value === "string") return [value]
	if (Array.isArray(value)) {
		return value.filter((item): item is string => typeof item === "string")
	}
	return []
}

export function readFallbackModels(
	agentName: string,
	agents: AgentRecord | undefined
): string[] {
	if (!agents) return []

	const agentConfig = agents[agentName]
	if (!isRecord(agentConfig)) return []

	return normalizeFallbackModelsField(agentConfig.fallback_models)
}

export function resolveAgentForSession(
	sessionID: string,
	eventAgent?: string
): string | undefined {
	if (eventAgent && eventAgent.trim().length > 0) {
		return eventAgent.trim().toLowerCase()
	}

	const segments = sessionID.split(/[\s_\-/]+/).filter(Boolean)
	for (const segment of segments) {
		const candidate = segment.toLowerCase()
		const isAlphaOnly = /^[a-z][a-z-]*$/.test(candidate)
		if (candidate.length > 2 && isAlphaOnly && !SESSION_ID_NOISE_WORDS.has(candidate)) {
			return candidate
		}
	}

	return undefined
}

/**
 * Resolve OpenCode's experimental.subagent_depth using the same root-to-project
 * config order as the host. The plugin needs it because its parentless child
 * sessions cannot use the host's native parentID depth walk.
 */
export function readSubagentDepth(directory: string): number {
	const home = process.env.HOME || ""
	const configHome = process.env.XDG_CONFIG_HOME || (home ? join(home, ".config") : "")
	const files: string[] = []
	if (configHome) files.push(join(configHome, "opencode", "opencode.jsonc"), join(configHome, "opencode", "opencode.json"))
	const directories: string[] = []
	let current = resolve(directory)
	for (;;) {
		directories.push(current)
		const parent = dirname(current)
		if (parent === current) break
		current = parent
	}
	for (const dir of directories.reverse()) {
		files.push(
			join(dir, "opencode.jsonc"), join(dir, "opencode.json"),
			join(dir, ".opencode", "opencode.jsonc"), join(dir, ".opencode", "opencode.json"),
		)
	}
	let depth = 1
	for (const file of files) {
		if (!existsSync(file)) continue
		try {
			const config = parseJsonc(readFileSync(file, "utf-8")) as { experimental?: { subagent_depth?: unknown } } | undefined
			const value = config?.experimental?.subagent_depth
			if (typeof value === "number" && Number.isFinite(value) && value >= 0) depth = Math.floor(value)
		} catch (error) {
			logInfo("Failed to read OpenCode subagent depth", { file, error: String(error) })
		}
	}
	return depth
}

export function getFallbackModelsForSession(
	sessionID: string,
	eventAgent: string | undefined,
	agents: AgentRecord | undefined,
	globalFallbackModels?: string[]
): string[] {
	const resolvedAgent = resolveAgentForSession(sessionID, eventAgent)
	const agentConfig = resolvedAgent && agents ? agents[resolvedAgent] : undefined
	logInfo("Resolving session fallback configuration", {
		sessionID, eventAgent, resolvedAgent,
		agentFound: isRecord(agentConfig),
		configuredModel: isRecord(agentConfig) ? agentConfig.model : undefined,
		configuredFallbackModels: isRecord(agentConfig) ? agentConfig.fallback_models : undefined,
		globalFallbackModels,
	})

	// Tier 1: Per-agent fallback_models
	if (resolvedAgent && agents) {
		const models = readFallbackModels(resolvedAgent, agents)
		
		// Implicitly include the agent's configured primary model as a
		// last-resort fallback candidate — but only when fallback_models
		// was explicitly configured with entries.  If the user didn't set
		// fallback_models at all (or set it to []), we don't inject the
		// primary — they didn't opt into fallback for this agent.
		//
		// This handles the case where the user manually switches to a
		// fallback model and it later fails: the configured primary
		// becomes available as a recovery target instead of the chain
		// appearing exhausted.
		if (models.length > 0) {
			const agentConfig = agents[resolvedAgent]
			if (isRecord(agentConfig) && typeof agentConfig.model === "string") {
				const primaryModel = agentConfig.model
				if (!models.includes(primaryModel)) {
					models.unshift(primaryModel)
				}
			}
			return models
		}
	}

	// Tier 2: Global fallback_models from plugin config
	if (globalFallbackModels && globalFallbackModels.length > 0) {
		return globalFallbackModels
	}

	// Tier 3: No fallback
	return []
}
