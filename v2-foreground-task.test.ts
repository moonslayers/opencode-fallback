import { afterEach, describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { installV2ForegroundTaskFallback } from "./v2-foreground-task"

function fixture(options: {
	background?: boolean
	throwNative?: boolean
	owned?: boolean
	aborted?: boolean
	fallbackResult?: string
	permissionAssert?: boolean
	appVersion?: string
	childParentID?: string
	childMetadata?: Record<string, unknown>
	childArchived?: boolean
	archiveUnsupported?: boolean
	nativeBackgroundResult?: boolean
} = {}) {
	const progress: unknown[] = []
	const calls: string[] = []
	const sessionCalls: string[] = []
	const nativeInputs: any[] = []
	const synthetic: any[] = []
	const originalResult = {
		output: { sessionID: "child", status: "completed", output: "native result" },
		content: '<subagent sessionID="child" state="completed">\nnative result\n</subagent>',
		metadata: { sessionID: "child", status: "completed" },
	}
	const runningResult = {
		output: { sessionID: "child", status: "running", output: "" },
		content: '<subagent sessionID="child" state="running">\nRunning in background.\n</subagent>',
		metadata: { sessionID: "child", status: "running" },
	}
	const abort = new AbortController()
	if (options.aborted) abort.abort()
	let wrappedExecute: ((input: any, context: any) => Promise<unknown>) | undefined
	const native = {
		id: "subagent",
		name: "subagent",
		description: "Native subagent",
		input: {},
		output: {},
		async execute(input: any, context: any) {
			nativeInputs.push(input)
			await context.progress({ sessionID: "child", status: "running" })
			if (options.nativeBackgroundResult) return runningResult
			if (options.throwNative) throw new Error("Native subagent failed (sessionID: child)")
			return originalResult
		},
	}
	const model = { providerID: "provider", id: "primary" }
	const child = () => ({
		id: "child",
		parentID: options.childParentID,
		agent: "build",
		model,
		metadata: options.childMetadata,
		time: { archived: options.childArchived ? Date.now() : undefined },
	})
	const ctx = {
		app: { version: options.appVersion ?? "2.4.4" },
		location: { directory: "/tmp/foreground-task-test" },
		...(options.permissionAssert ? { permission: { assert: async () => { sessionCalls.push("permission") } } } : {}),
		tool: {
			async transform(callback: (editor: any) => void) {
				callback({
					list: () => [native],
					update(id: string, update: (tool: any) => void) {
						if (id !== "subagent") return
						const tool = { ...native }
						update(tool)
						wrappedExecute = tool.execute
					},
				})
				return { dispose: async () => {} }
			},
		},
		model: { list: async () => ({ data: [{ providerID: "provider", modelID: "primary", enabled: true, variants: [] }] }) },
		agent: { get: async () => ({ data: { id: "build", mode: "subagent", model, request: {} } }) },
		session: {
			async get({ sessionID }: { sessionID: string }) {
				sessionCalls.push(`get:${sessionID}`)
				return sessionID === "parent"
					? { id: "parent", agent: "build", model, metadata: {}, permissions: [] }
					: child()
			},
			async create() {
				sessionCalls.push("create")
				return child()
			},
			async update(input: { sessionID: string; archived?: boolean }) {
				sessionCalls.push(`update:${input.sessionID}:${String(input.archived)}`)
				if (input.archived && !options.archiveUnsupported) options.childArchived = true
			},
			async remove({ sessionID }: { sessionID: string }) { sessionCalls.push(`remove:${sessionID}`) },
			async switchAgent({ sessionID }: { sessionID: string }) { sessionCalls.push(`switchAgent:${sessionID}`) },
			async switchModel({ sessionID }: { sessionID: string }) { sessionCalls.push(`switchModel:${sessionID}`) },
			async prompt({ sessionID }: { sessionID: string }) { sessionCalls.push(`prompt:${sessionID}`) },
			async context() { return [{ type: "assistant", content: [{ type: "text", text: "RECOVERED_CHILD_RESULT" }] }] },
			async synthetic(input: any) { synthetic.push(input) },
			async interrupt(input: { sessionID: string }) {
				sessionCalls.push(`interrupt:${input.sessionID}`)
				return { interrupted: true }
			},
		},
	} as unknown as Plugin.Context
	const install = installV2ForegroundTaskFallback(ctx, {
		cancelFallback(sessionID) { calls.push(`cancel:${sessionID}`) },
		ownsFallback(sessionID) { calls.push(`owns:${sessionID}`); return options.owned ?? false },
		async waitForFallback(sessionID, signal) {
			calls.push(`wait:${sessionID}:${signal.aborted}`)
			return options.fallbackResult
		},
	})
	const context = {
		sessionID: "parent",
		agent: "build",
		messageID: "message",
		id: "tool",
		signal: abort.signal,
		async progress(value: unknown) { progress.push(value) },
	}
	return {
		calls, progress, originalResult, context, sessionCalls, nativeInputs, synthetic,
		async execute(input: any = {}) {
			const registration = await install
			if (!wrappedExecute) throw new Error("native subagent was not wrapped")
			return wrappedExecute(input, context)
		},
		async dispose() { await (await install).dispose() },
	}
}

const fixtures: Array<Awaited<ReturnType<typeof fixture>>> = []
afterEach(async () => {
	for (const fixture of fixtures.splice(0)) await fixture.dispose()
})

async function setup(options: Parameters<typeof fixture>[0] = {}) {
	const value = fixture(options)
	fixtures.push(value)
	return value
}

async function until(predicate: () => boolean, description: string, timeout = 1200) {
	const deadline = Date.now() + timeout
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`)
		await Bun.sleep(5)
	}
}

describe("v2 native foreground subagent fallback result delivery", () => {
	test("leaves successful foreground native executions untouched", async () => {
		const f = await setup()
		expect(await f.execute({})).toBe(f.originalResult)
		expect(f.calls).toEqual([])
		expect(f.progress).toEqual([{ sessionID: "child", status: "running" }])
	})

	test("keeps native child sessions when plugin-owned background execution is available", async () => {
		const f = await setup({ permissionAssert: true })
		expect(await f.execute({})).toBe(f.originalResult)
		expect(f.calls).toEqual([])
	})

	test("recovers the native child result only when the v2 owner confirms fallback success", async () => {
		const f = await setup({ throwNative: true, owned: true, fallbackResult: "recovered answer" })
		expect(await f.execute()).toEqual({
			output: { sessionID: "child", status: "completed", output: "recovered answer" },
			content: '<subagent sessionID="child" state="completed">\nrecovered answer\n</subagent>',
			metadata: { sessionID: "child", status: "completed" },
		})
		expect(f.calls).toEqual(["owns:child", "wait:child:false"])
	})

	test("preserves native errors when the child is not owned or fallback has no result", async () => {
		for (const options of [{ owned: false }, { owned: true }]) {
			const f = await setup({ throwNative: true, ...options })
			await expect(f.execute()).rejects.toThrow("Native subagent failed")
		}
	})

	test("does not start fallback recovery after native cancellation", async () => {
		const f = await setup({ throwNative: true, owned: false, fallbackResult: "must not use", aborted: true })
		await expect(f.execute()).rejects.toThrow("Native subagent failed")
		expect(f.calls).toEqual(["owns:child"])
	})

	test("stops an owned child when the parent is cancelled instead of leaving it running", async () => {
		const f = await setup({ throwNative: true, owned: true, fallbackResult: "must not use", aborted: true })
		await expect(f.execute()).rejects.toThrow("Native subagent failed")
		expect(f.calls).toEqual(["owns:child", "cancel:child"])
		expect(f.sessionCalls).toContain("interrupt:child")
	})

	test("reads completed assistant text from the supported session context API", async () => {
		const { readV2ForegroundSubagentOutput } = await import("./v2-foreground-task")
		const ctx = {
			session: {
				async context() {
					return [
						{ type: "assistant", error: { message: "old failure" }, content: [{ type: "text", text: "old" }] },
						{ type: "assistant", content: [{ type: "reasoning", text: "private" }, { type: "text", text: "final answer" }] },
					]
				},
			},
		} as any
		expect(await readV2ForegroundSubagentOutput(ctx, "child")).toBe("final answer")
	})
})

describe("v2 background subagent delivery ownership", () => {
	test("archives a new plugin-owned child and delivers one synthetic outcome", async () => {
		const f = await setup({ permissionAssert: true, appVersion: "v2.4.4", fallbackResult: "recovered answer" })
		const result = await f.execute({ agent: "build", description: "task", prompt: "work", background: true }) as any
		expect(result.output.status).toBe("running")
		await until(() => f.synthetic.length === 1, "synthetic outcome")
		expect(f.sessionCalls).toContain("create")
		expect(f.sessionCalls).toContain("update:child:true")
		expect(f.sessionCalls).toContain("prompt:child")
		expect(f.synthetic).toHaveLength(1)
		expect(f.synthetic[0].text).toContain('state="completed"')
	})

	test("keeps native delivery when resuming a parented child in the background", async () => {
		const f = await setup({ permissionAssert: true, childParentID: "parent", nativeBackgroundResult: true })
		const result = await f.execute({ agent: "build", description: "task", prompt: "work", sessionID: "child", background: true }) as any
		expect(result.output.status).toBe("running")
		expect(f.nativeInputs).toHaveLength(1)
		expect(f.nativeInputs[0].background).toBe(false)
		expect(f.nativeInputs[0].sessionID).toBe("child")
		await Bun.sleep(20)
		expect(f.sessionCalls).not.toContain("create")
		expect(f.sessionCalls).not.toContain("update:child:true")
		expect(f.sessionCalls).not.toContain("prompt:child")
		expect(f.synthetic).toHaveLength(0)
	})

	test("keeps plugin delivery when resuming a parentless owned child", async () => {
		const f = await setup({
			permissionAssert: true,
			fallbackResult: "recovered answer",
			childArchived: true,
			childMetadata: { "opencode-fallback.foreground-subagent": { foreground: true, parentID: "parent", depth: 1, agent: "build" } },
		})
		const result = await f.execute({ agent: "build", description: "task", prompt: "work", sessionID: "child", background: true }) as any
		expect(result.output.status).toBe("running")
		await until(() => f.synthetic.length === 1, "synthetic outcome")
		expect(f.nativeInputs).toHaveLength(0)
		expect(f.sessionCalls).not.toContain("create")
		expect(f.sessionCalls).toContain("prompt:child")
		expect(f.synthetic).toHaveLength(1)
	})

	test("re-archives a parentless owned child before resuming it", async () => {
		const f = await setup({
			permissionAssert: true,
			fallbackResult: "recovered answer",
			childMetadata: { "opencode-fallback.foreground-subagent": { foreground: true, parentID: "parent", depth: 1, agent: "build" } },
		})
		const result = await f.execute({ agent: "build", description: "task", prompt: "work", sessionID: "child", background: true }) as any
		expect(result.output.status).toBe("running")
		await until(() => f.synthetic.length === 1, "synthetic outcome")
		expect(f.sessionCalls).toContain("update:child:true")
		expect(f.sessionCalls).toContain("prompt:child")
	})

	test("uses native background behavior on hosts without archived session support", async () => {
		const f = await setup({ permissionAssert: true, appVersion: "2.0.27", nativeBackgroundResult: true })
		const result = await f.execute({ agent: "build", description: "task", prompt: "work", background: true }) as any
		expect(result.output.status).toBe("running")
		expect(f.nativeInputs).toHaveLength(1)
		expect(f.sessionCalls).not.toContain("create")
		expect(f.sessionCalls).not.toContain("update:child:true")
		await Bun.sleep(20)
		expect(f.synthetic).toHaveLength(0)
	})

	test("removes a new child if the host silently refuses to archive it", async () => {
		const f = await setup({ permissionAssert: true, archiveUnsupported: true, fallbackResult: "recovered answer" })
		await expect(f.execute({ agent: "build", description: "task", prompt: "work", background: true })).rejects.toThrow("did not archive")
		expect(f.sessionCalls).toContain("remove:child")
		expect(f.sessionCalls).not.toContain("prompt:child")
	})
})
