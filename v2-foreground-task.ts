import type { Plugin } from "@opencode/plugin"
import type { Registration } from "@opencode/plugin/promise/registration"
import { readSubagentDepth } from "./config-reader"
import { logError } from "./logger"
import {
	createBackgroundLease,
	readV2ForegroundSubagentOutput,
	startBackgroundSubagent,
	type NativeTool,
	type NativeToolContext,
	type NativeToolResult,
} from "./v2-background-task"

export { readV2ForegroundSubagentOutput } from "./v2-background-task"


type ModelRef = { providerID: string; id: string; variant?: string }
type SubagentInput = {
	agent: string
	description: string
	prompt: string
	model?: string
	sessionID?: string
	/** Return a running result immediately and deliver one final notification. */
	background?: boolean
}
type ForegroundMetadata = { foreground: true; parentID: string; depth: number; agent: string }
type PermissionAssert = (input: {
	sessionID: string
	agent?: string
	action: string
	resources: string[]
	save?: string[]
	metadata?: Record<string, unknown>
	source?: { type: "tool"; messageID: string; id: string }
}) => Promise<void>

/**
 * The V2 plugin owns retry/fallback state. Normal calls keep OpenCode's native
 * child sessions; v2.ts rewrites their intermediate error notices. New explicit
 * background calls use a parentless, archived child and one final notification;
 * resuming a native child keeps the host's native delivery ownership.
 */
export interface V2ForegroundTaskFallback {
	/** True for a tracked child eligible for or already running fallback. */
	ownsFallback(sessionID: string): boolean
	/** True after an observed user interruption, rather than an owned TTFT interrupt. */
	isCancelled?(sessionID: string): boolean
	/** Cancel the plugin-owned hand-off synchronously, even while the child is idle. */
	cancelFallback(sessionID: string): void
	/** Resolves after the child reaches its final outcome; returns recovered text when available. */
	waitForFallback(sessionID: string, signal: AbortSignal, notBeforeMs?: number): Promise<string | undefined>
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function foregroundMetadata(value: unknown): ForegroundMetadata | undefined {
	if (!isRecord(value) || value.foreground !== true || typeof value.parentID !== "string" ||
		typeof value.depth !== "number" || typeof value.agent !== "string") return
	return value as unknown as ForegroundMetadata
}

function parseModel(value: string): ModelRef {
	const slash = value.indexOf("/")
	if (slash < 1 || slash === value.length - 1) throw new Error(`Invalid model "${value}". Use "providerID/modelID" or "providerID/modelID#variant".`)
	const [id, variant] = value.slice(slash + 1).split("#")
	if (!id) throw new Error(`Invalid model "${value}". Use "providerID/modelID" or "providerID/modelID#variant".`)
	return { providerID: value.slice(0, slash), id, ...(variant ? { variant } : {}) }
}

function sameModel(a: ModelRef, b: ModelRef): boolean {
	return a.providerID === b.providerID && a.id === b.id && (a.variant ?? "default") === (b.variant ?? "default")
}

/** OpenCode 2.4.4 added Session.Info.time.archived and session.update.archived. */
function supportsArchivedSessions(version: unknown): boolean {
	if (typeof version !== "string") return false
	const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version)
	if (!match) return false
	const major = Number(match[1])
	const minor = Number(match[2])
	const patch = Number(match[3])
	return major > 2 || (major === 2 && (minor > 4 || (minor === 4 && patch >= 4)))
}

type ArchiveSessionUpdate = { sessionID: string; archived: true }

async function removeIncompleteChild(ctx: Plugin.Context, sessionID: string) {
	try { await ctx.session.remove({ sessionID }) } catch (error) {
		logError("V2 incomplete subagent cleanup failed", { sessionID, error: String(error) })
	}
}

/**
 * `archived` is missing from the older generated SessionUpdateInput even though
 * supported hosts accept it. Keep the compatibility cast narrow and verify the
 * persisted result so an old SDK cannot silently leave a main-session child.
 */
async function archiveOwnedChild(ctx: Plugin.Context, sessionID: string) {
	const update = ctx.session.update as unknown as (input: ArchiveSessionUpdate) => Promise<void>
	try {
		await update({ sessionID, archived: true })
		const info = await ctx.session.get({ sessionID })
		if (!info.time?.archived) throw new Error("OpenCode did not archive the plugin-owned subagent session")
	} catch (error) {
		await removeIncompleteChild(ctx, sessionID)
		throw error
	}
}

async function shouldUseNativeBackground(ctx: Plugin.Context, input: SubagentInput): Promise<boolean> {
	if (!input.sessionID) return false
	try {
		const child = await ctx.session.get({ sessionID: input.sessionID })
		// A native child already has host-owned background-result delivery. A
		// plugin-owned child is parentless and keeps plugin-owned delivery.
		return Boolean(child.parentID)
	} catch {
		// Let the native tool produce its normal ownership/not-found error.
		return true
	}
}

async function parentDepth(ctx: Plugin.Context, sessionID: string): Promise<number> {
	let current = await ctx.session.get({ sessionID })
	const seen = new Set<string>()
	for (;;) {
		if (seen.has(current.id)) throw new Error("Session parent chain contains a cycle")
		seen.add(current.id)
		if (!current.parentID) return 0
		current = await ctx.session.get({ sessionID: current.parentID })
	}
}

async function assertPermission(input: SubagentInput, context: NativeToolContext, assert: PermissionAssert) {
	const source = context.messageID && context.id ? { type: "tool" as const, messageID: context.messageID, id: context.id } : undefined
	await assert({
		sessionID: context.sessionID,
		...(context.agent ? { agent: context.agent } : {}),
		action: "subagent",
		resources: [input.agent],
		save: [input.agent],
		metadata: { description: input.description },
		...(source ? { source } : {}),
	})
}

async function resolveInitialModel(ctx: Plugin.Context, input: SubagentInput, agentModel: ModelRef | undefined, parentModel: ModelRef | undefined): Promise<ModelRef> {
	if (!input.model) {
		const model = agentModel ?? parentModel
		if (!model) throw new Error("Cannot resolve subagent model")
		return model
	}
	const model = parseModel(input.model)
	const { data } = await ctx.model.list({ location: { directory: ctx.location.directory } })
	const available = data.find((candidate) => candidate.enabled && candidate.providerID === model.providerID && candidate.modelID === model.id)
	if (!available) throw new Error(`Model "${input.model}" is not available. Use the models tool to see what is available.`)
	if (model.variant && !available.variants.some((variant) => variant.id === model.variant)) {
		throw new Error(`Variant "${model.variant}" is not available for "${model.providerID}/${model.id}".`)
	}
	return model
}

function completedResult(sessionID: string, output: string): NativeToolResult {
	return {
		output: { sessionID, status: "completed", output },
		content: `<subagent sessionID="${sessionID}" state="completed">\n${output}\n</subagent>`,
		metadata: { sessionID, status: "completed" },
	}
}

function interruptChild(ctx: Plugin.Context, sessionID: string) {
	void ctx.session.interrupt({ sessionID, resume: false }).catch((error) => {
		logError("V2 owned subagent interrupt failed", { sessionID, error: String(error) })
	})
}

/** Legacy path for hosts that still expose a blocking native subagent tool. */
async function runNativeForegroundSubagent(
	ctx: Plugin.Context,
	coordination: V2ForegroundTaskFallback,
	native: NativeTool,
	input: unknown,
	context: NativeToolContext,
): Promise<unknown> {
	let childSessionID: string | undefined
	const wrappedContext: NativeToolContext = {
		...context,
		async progress(update) {
			if (typeof update.sessionID === "string") childSessionID = update.sessionID
			await context.progress(update)
		},
	}
	try {
		return await native.execute(input, wrappedContext)
	} catch (error) {
		if (!childSessionID || !coordination.ownsFallback(childSessionID)) throw error
		const child = childSessionID
		const cancelChild = () => {
			coordination.cancelFallback(child)
			interruptChild(ctx, child)
		}
		if (context.signal.aborted) {
			cancelChild()
			throw error
		}
		let output: string | undefined
		context.signal.addEventListener("abort", cancelChild, { once: true })
		try {
			output = await coordination.waitForFallback(child, context.signal)
		} catch {
			throw error
		} finally {
			context.signal.removeEventListener("abort", cancelChild)
		}
		if (context.signal.aborted || !output?.trim()) throw error
		return completedResult(child, output)
	}
}

/**
 * Wrap OpenCode's native V2 `subagent` tool. Normal calls retain native child
 * sessions and result delivery. Explicit background calls return a native
 * running result and deliver one final notification after recovery.
 */
export async function installV2ForegroundTaskFallback(
	ctx: Plugin.Context,
	coordination: V2ForegroundTaskFallback,
): Promise<Registration> {
	let disposed = false
	const releaseLease = createBackgroundLease(ctx, coordination)
	const assert = (ctx.permission as unknown as { assert?: PermissionAssert } | undefined)?.assert
	const ownsBackground = false
	const registration = await ctx.tool.transform((editor) => {
		const nativeSubagent = editor.list().find((tool) => tool.name === "subagent" || tool.id === "subagent")
		if (!nativeSubagent) return
		editor.update(nativeSubagent.id, (tool) => {
			const native = tool as unknown as NativeTool
			const execute = native.execute
			if (ownsBackground) {
				tool.input = {
					type: "object",
					properties: {
						agent: { type: "string", description: "The type of specialized agent to use for this task." },
						description: { type: "string", description: "A short 3-5 word label for the task." },
						prompt: { type: "string", description: "The task for the subagent to perform." },
						model: { type: "string", description: "Optional providerID/modelID or providerID/modelID#variant override." },
						sessionID: { type: "string", description: "Continue an existing subagent conversation." },
						background: { type: "boolean", description: "Return immediately and receive one final notification." },
					},
					required: ["agent", "description", "prompt"],
					additionalProperties: false,
				} as never
				tool.output = {
					type: "object",
					properties: {
						sessionID: { type: "string" },
						status: { type: "string", enum: ["running", "completed"] },
						output: { type: "string" },
					},
					required: ["sessionID", "status", "output"],
					additionalProperties: false,
				} as never
				tool.description = "Run a subagent in its own child session. Retryable model failures are retried automatically; while retry continues, the parent receives a fallback-in-progress notice instead of a terminal error. Pass sessionID to continue an existing child conversation, or background: true to return immediately and receive one final notification. Resuming a native child keeps OpenCode's native notification delivery."
			}
			native.execute = async (input, context) => {
				const args = input as SubagentInput
				if (args?.background === true) {
					return startBackgroundSubagent(ctx, coordination, { execute }, input, context)
				}
				return runNativeForegroundSubagent(ctx, coordination, { execute }, input, context)
			}
		})
	})
	return {
		dispose: async () => {
			if (disposed) return
			disposed = true
			releaseLease()
			await registration.dispose()
		},
	}
}
