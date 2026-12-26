import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { createDaemonManager, type DaemonManager, type DaemonStatus } from "./daemon.js"
import {
	buildLaunchAgentSpec,
	compareLaunchAgent,
	createLaunchAgentManager,
	createMotelLifecycle,
	inspectLaunchAgentJson,
	LAUNCH_AGENT_INSTANCE_ID,
	LAUNCH_AGENT_RETENTION_KEYS,
	renderLaunchAgentPlist,
	usesLaunchAgentRuntime,
	type LaunchAgentManager,
	type LaunchAgentOperations,
	type LaunchAgentSpec,
} from "./launchAgent.js"

const spec = buildLaunchAgentSpec({ home: "/Users/motel-test", environment: {} })

const retentionSpec = (environment: NodeJS.ProcessEnv) => buildLaunchAgentSpec({ home: "/Users/motel-test", environment })

// Reads EnvironmentVariables back out of a rendered plist so installs round-trip through the harness.
const renderedEnvironment = (xml: string) => Object.fromEntries(
	[...xml.split("<key>EnvironmentVariables</key>")[1]!.split("</dict>")[0]!.matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g)]
		.map(([, key, value]) => [key!, value!]),
)

const plistValue = () => ({
	Label: spec.label,
	ProgramArguments: [...spec.programArguments],
	WorkingDirectory: spec.workingDirectory,
	EnvironmentVariables: { ...spec.environment },
	StandardOutPath: spec.logPath,
	StandardErrorPath: spec.logPath,
	RunAtLoad: true,
	KeepAlive: true,
	ProcessType: "Interactive",
})

const daemonStatus = (overrides: Partial<DaemonStatus> = {}): DaemonStatus => ({
	running: true,
	managed: true,
	service: "motel-local-server",
	pid: 123,
	instanceId: LAUNCH_AGENT_INSTANCE_ID,
	url: "http://127.0.0.1:27686",
	databasePath: `${spec.workingDirectory}/telemetry.sqlite`,
	workdir: spec.workingDirectory,
	startedAt: "2026-07-23T00:00:00.000Z",
	version: "0.2.6",
	sameWorkdir: true,
	reason: null,
	logPath: `${spec.workingDirectory}/daemon.log`,
	lockPath: `${spec.workingDirectory}/daemon.lock`,
	registryPid: 123,
	...overrides,
})

const stoppedStatus = daemonStatus({ running: false, managed: false, service: null, pid: null, registryPid: null })
const detachedStatus = daemonStatus({ pid: 456, registryPid: 456, instanceId: "detached" })

const makeHarness = (options: { readonly spec?: LaunchAgentSpec; readonly installed?: boolean; readonly missingExecutables?: readonly string[]; readonly plist?: Record<string, unknown>; readonly plutilExitCode?: number; readonly launchctlPrintExitCode?: number; readonly launchctlPrintStderr?: string; readonly bootoutExitCode?: number; readonly health?: DaemonStatus; readonly healthAfterKickstart?: DaemonStatus; readonly readyAfter?: number; readonly healthAfterBootout?: DaemonStatus; readonly exitsAfterPrints?: number } = {}) => {
	let installed = options.installed ?? false
	let plist = options.plist ?? plistValue()
	let launchctlPrintExitCode = options.launchctlPrintExitCode ?? 113
	const calls: Array<readonly string[]> = []
	const fileEvents: string[] = []
	let health = options.health ?? daemonStatus()
	let probeCalls = 0
	let printsUntilExit: number | null = null
	const files = new Map<string, string>()
	const operations: LaunchAgentOperations = {
		platform: "darwin",
		exists: async (file) => file === spec.plistPath ? installed : !options.missingExecutables?.includes(file),
		readFile: async (file) => files.get(file) ?? "",
		mkdir: async () => {},
		writeFile: async (file, contents) => { fileEvents.push("write"); files.set(file, contents) },
		rename: async (from, to) => {
			fileEvents.push("rename")
			if (to === spec.plistPath) {
				installed = true
				plist = { ...plistValue(), EnvironmentVariables: renderedEnvironment(files.get(from) ?? "") }
				files.set(to, files.get(from) ?? "")
			}
		},
		unlink: async (file) => { fileEvents.push("unlink"); if (file === spec.plistPath) installed = false; files.delete(file) },
		run: async (command, args) => {
			calls.push([command, ...args])
			if (command === "plutil") return { exitCode: options.plutilExitCode ?? 0, stdout: JSON.stringify(plist), stderr: "invalid plist" }
			if (command === "launchctl" && args[0] === "print" && printsUntilExit !== null && printsUntilExit-- <= 0) {
				launchctlPrintExitCode = 113
				printsUntilExit = null
			}
			if (command === "launchctl" && args[0] === "print") return { exitCode: launchctlPrintExitCode, stdout: "", stderr: options.launchctlPrintStderr ?? (launchctlPrintExitCode === 113 ? "Could not find service" : "") }
			if (command === "launchctl" && args[0] === "bootout") {
				const exitCode = options.bootoutExitCode ?? 0
				if (exitCode === 0) {
					printsUntilExit = options.exitsAfterPrints ?? 0
					health = options.healthAfterBootout ?? stoppedStatus
				}
				return { exitCode, stdout: "", stderr: "could not boot out" }
			}
			if (command === "launchctl" && args[0] === "bootstrap") launchctlPrintExitCode = 0
			if (command === "launchctl" && args[0] === "kickstart") health = options.healthAfterKickstart ?? daemonStatus()
			return { exitCode: 0, stdout: "", stderr: "" }
		},
		getDaemonStatus: async () => health,
		stopDetachedDaemon: async () => { calls.push(["motel", "stop"]); health = stoppedStatus },
		probeDaemonIngest: async () => ++probeCalls > (options.readyAfter ?? 0),
		version: "0.2.6",
	}
	return { calls, fileEvents, get probeCalls() { return probeCalls }, get written() { return files.get(spec.plistPath) }, manager: createLaunchAgentManager(options.spec ?? spec, operations) }
}

describe("LaunchAgent specification", () => {
	test("renders the locked per-user contract with XML-safe values", () => {
		const rendered = renderLaunchAgentPlist({ ...spec, label: "dev.motel<&\"'" })
		expect(rendered).toContain("dev.motel&lt;&amp;&quot;&apos;")
		expect(rendered).toContain(`<key>RunAtLoad</key>\n  <true/>`)
		expect(rendered).toContain(`<key>KeepAlive</key>\n  <true/>`)
		expect(spec.programArguments).toEqual(["/Users/motel-test/.bun/bin/bun", "/Users/motel-test/.bun/bin/motel", "server"])
		expect(spec.environment.MOTEL_DAEMON_INSTANCE_ID).toBe("launchd-user-agent")
		expect(spec.environment.MOTEL_RUNTIME_DIR).toBe("/Users/motel-test/.local/state/motel")
	})

	test("compares structural plist JSON and ignores formatting or unrelated keys", () => {
		const parsed = inspectLaunchAgentJson(JSON.stringify({ ...plistValue(), Comment: "formatting is not configuration" }))
		expect(compareLaunchAgent(parsed, spec)).toEqual({ kind: "equivalent" })
		const divergent = inspectLaunchAgentJson(JSON.stringify({ ...plistValue(), KeepAlive: false }))
		expect(compareLaunchAgent(divergent, spec)).toEqual({ kind: "divergent", fields: ["KeepAlive"] })
		expect(compareLaunchAgent(inspectLaunchAgentJson("not json"), spec).kind).toBe("malformed")
	})
})

describe("LaunchAgent retention settings", () => {
	test("passes set retention knobs through and leaves unset ones to config defaults", () => {
		const configured = retentionSpec({
			MOTEL_OTEL_MAX_DB_SIZE_MB: " 4096 ",
			MOTEL_OTEL_RETENTION_HOURS: "72",
			MOTEL_OTEL_RETENTION_LOG_BATCH: "",
			MOTEL_OTEL_QUERY_CAPACITY: "16",
		})
		expect(Object.keys(configured.environment).filter((key) => (LAUNCH_AGENT_RETENTION_KEYS as readonly string[]).includes(key))).toEqual(["MOTEL_OTEL_MAX_DB_SIZE_MB", "MOTEL_OTEL_RETENTION_HOURS"])
		expect(configured.environment.MOTEL_OTEL_MAX_DB_SIZE_MB).toBe("4096")
		expect(configured.environment.MOTEL_OTEL_QUERY_CAPACITY).toBeUndefined()
		expect(renderLaunchAgentPlist(configured)).toContain("<key>MOTEL_OTEL_MAX_DB_SIZE_MB</key>\n      <string>4096</string>")
	})

	test("covers every retention knob read by config", async () => {
		const source = await Bun.file(new URL("./config.ts", import.meta.url)).text()
		const configured = [...source.matchAll(/process\.env\.(MOTEL_OTEL_(?:RETENTION_[A-Z_]+|MAX_DB_SIZE_MB))/g)].map(([, key]) => key)
		expect<string[]>([...LAUNCH_AGENT_RETENTION_KEYS].sort()).toEqual([...new Set(configured)].sort())
	})

	test("reports requested retention values that the installed plist lacks or contradicts", () => {
		const requested = retentionSpec({ MOTEL_OTEL_MAX_DB_SIZE_MB: "4096", MOTEL_OTEL_RETENTION_HOURS: "72" })
		const installed = inspectLaunchAgentJson(JSON.stringify({ ...plistValue(), EnvironmentVariables: { ...spec.environment, MOTEL_OTEL_MAX_DB_SIZE_MB: "2048" } }))
		expect(compareLaunchAgent(installed, requested)).toEqual({
			kind: "divergent",
			fields: ["EnvironmentVariables.MOTEL_OTEL_MAX_DB_SIZE_MB", "EnvironmentVariables.MOTEL_OTEL_RETENTION_HOURS"],
		})
	})

	test("accepts installed retention values the caller did not request", () => {
		const installed = inspectLaunchAgentJson(JSON.stringify({ ...plistValue(), EnvironmentVariables: { ...spec.environment, MOTEL_OTEL_MAX_DB_SIZE_MB: "4096" } }))
		expect(compareLaunchAgent(installed, spec)).toEqual({ kind: "equivalent" })
	})

	test("status reports a retention mismatch as configuration drift", async () => {
		const requested = retentionSpec({ MOTEL_OTEL_MAX_DB_SIZE_MB: "4096" })
		const harness = makeHarness({ spec: requested, installed: true, launchctlPrintExitCode: 0 })
		const status = await Effect.runPromise(harness.manager.status)
		expect(status.installed).toBe(false)
		expect(status.configuration).toBe("divergent")
		expect(status.configurationDetails).toEqual(["EnvironmentVariables.MOTEL_OTEL_MAX_DB_SIZE_MB"])
	})

	test("install writes retention values set in the install environment", async () => {
		const harness = makeHarness({ spec: retentionSpec({ MOTEL_OTEL_MAX_DB_SIZE_MB: "4096", MOTEL_OTEL_RETENTION_HOURS: "72" }) })
		const status = await Effect.runPromise(harness.manager.install(false))
		expect(status.installed).toBe(true)
		expect(renderedEnvironment(harness.written!)).toMatchObject({ MOTEL_OTEL_MAX_DB_SIZE_MB: "4096", MOTEL_OTEL_RETENTION_HOURS: "72" })
	})

	test("replacing a divergent plist keeps installed retention values the environment does not set", async () => {
		const harness = makeHarness({
			installed: true,
			launchctlPrintExitCode: 0,
			plist: { ...plistValue(), ProcessType: "Background", EnvironmentVariables: { ...spec.environment, MOTEL_OTEL_MAX_DB_SIZE_MB: "4096", MOTEL_OTEL_RETENTION_HOURS: "72" } },
		})
		await Effect.runPromise(harness.manager.install(true))
		expect(renderedEnvironment(harness.written!)).toMatchObject({ MOTEL_OTEL_MAX_DB_SIZE_MB: "4096", MOTEL_OTEL_RETENTION_HOURS: "72" })
	})

	test("an install-time value replaces the installed one only with replace", async () => {
		const plist = { ...plistValue(), EnvironmentVariables: { ...spec.environment, MOTEL_OTEL_MAX_DB_SIZE_MB: "4096" } }
		const refused = makeHarness({ spec: retentionSpec({ MOTEL_OTEL_MAX_DB_SIZE_MB: "8192" }), installed: true, launchctlPrintExitCode: 0, plist })
		await expect(Effect.runPromise(refused.manager.install(false))).rejects.toThrow("EnvironmentVariables.MOTEL_OTEL_MAX_DB_SIZE_MB")
		expect(refused.fileEvents).toEqual([])
		const replaced = makeHarness({ spec: retentionSpec({ MOTEL_OTEL_MAX_DB_SIZE_MB: "8192" }), installed: true, launchctlPrintExitCode: 0, plist })
		await Effect.runPromise(replaced.manager.install(true))
		expect(renderedEnvironment(replaced.written!).MOTEL_OTEL_MAX_DB_SIZE_MB).toBe("8192")
	})

	test("an equivalent install with no retention environment leaves the installed values untouched", async () => {
		const harness = makeHarness({ installed: true, launchctlPrintExitCode: 0, plist: { ...plistValue(), EnvironmentVariables: { ...spec.environment, MOTEL_OTEL_MAX_DB_SIZE_MB: "4096" } } })
		await Effect.runPromise(harness.manager.install(false))
		expect(harness.fileEvents).toEqual([])
	})

	test("rejects a non-integer retention value before touching launchd", async () => {
		const harness = makeHarness({ spec: retentionSpec({ MOTEL_OTEL_MAX_DB_SIZE_MB: "4gb" }) })
		await expect(Effect.runPromise(harness.manager.install(false))).rejects.toThrow("MOTEL_OTEL_MAX_DB_SIZE_MB must be a positive integer")
		expect(harness.calls).toEqual([])
		expect(harness.fileEvents).toEqual([])
	})
})

describe("LaunchAgent lifecycle", () => {
	test("installs atomically and keeps an equivalent loaded service as a no-op", async () => {
		const harness = makeHarness({ health: stoppedStatus, healthAfterKickstart: daemonStatus() })
		const installed = await Effect.runPromise(harness.manager.install(false))
		expect(installed.installed).toBe(true)
		expect(harness.calls.filter(([command]) => command === "launchctl")).toEqual([
			["launchctl", "print", spec.target],
			["launchctl", "bootstrap", spec.domain, spec.plistPath],
			["launchctl", "enable", spec.target],
			["launchctl", "kickstart", "-k", spec.target],
			["launchctl", "print", spec.target],
		])
		harness.calls.length = 0
		await Effect.runPromise(harness.manager.install(false))
		expect(harness.calls.filter(([command, action]) => command === "launchctl" && action !== "print")).toEqual([])
	})

	test("reconciles an equivalent unloaded definition without rewriting it", async () => {
		const harness = makeHarness({ installed: true, launchctlPrintExitCode: 113 })
		await Effect.runPromise(harness.manager.install(false))
		expect(harness.calls.filter(([command]) => command === "launchctl")).toEqual([
			["launchctl", "print", spec.target],
			["launchctl", "bootstrap", spec.domain, spec.plistPath],
			["launchctl", "enable", spec.target],
			["launchctl", "kickstart", "-k", spec.target],
			["launchctl", "print", spec.target],
		])
		expect(harness.fileEvents).toEqual([])
	})

	test("refuses to load an equivalent definition when the linked executable is missing", async () => {
		const harness = makeHarness({
			installed: true,
			launchctlPrintExitCode: 113,
			missingExecutables: [spec.programArguments[1]!],
		})
		await expect(Effect.runPromise(harness.manager.install(false))).rejects.toThrow("bun link")
		expect(harness.calls).toEqual([
			["plutil", "-convert", "json", "-o", "-", spec.plistPath],
			["launchctl", "print", spec.target],
		])
		expect(harness.fileEvents).toEqual([])
	})

	test("refuses a divergent definition unless replace is explicit", async () => {
		const harness = makeHarness({ installed: true, plist: { ...plistValue(), ProcessType: "Background" }, launchctlPrintExitCode: 0 })
		await expect(Effect.runPromise(harness.manager.install(false))).rejects.toThrow("ProcessType")
		expect(harness.calls.filter(([command]) => command === "launchctl")).toEqual([])
		harness.calls.length = 0
		await Effect.runPromise(harness.manager.install(true))
		expect(harness.calls.filter(([command]) => command === "launchctl")).toEqual([
			["launchctl", "print", spec.target],
			["launchctl", "bootout", spec.target],
			["launchctl", "print", spec.target],
			["launchctl", "bootstrap", spec.domain, spec.plistPath],
			["launchctl", "enable", spec.target],
			["launchctl", "kickstart", "-k", spec.target],
			["launchctl", "print", spec.target],
		])
	})

	test("validates locked Bun and Motel executable paths before mutating the service", async () => {
		const harness = makeHarness({ missingExecutables: [spec.programArguments[1]!] })
		await expect(Effect.runPromise(harness.manager.install(false))).rejects.toThrow("bun link")
		expect(harness.fileEvents).toEqual([])
		expect(harness.calls).toEqual([["launchctl", "print", spec.target]])
	})

	test("reports a plutil parse failure as a malformed configuration diagnostic", async () => {
		const harness = makeHarness({ installed: true, plutilExitCode: 1, launchctlPrintExitCode: 113 })
		const status = await Effect.runPromise(harness.manager.status)
		expect(status.configuration).toBe("malformed")
		expect(status.configurationDetails).toEqual(["invalid plist"])
		expect(status.manager).toBe("not-loaded")
	})

	test("reports config, manager, health, registry, and version state without contaminating JSON", async () => {
		const harness = makeHarness({ installed: true, launchctlPrintExitCode: 113, health: daemonStatus({ managed: false, version: "0.2.5" }) })
		const status = await Effect.runPromise(harness.manager.status)
		expect(status).toMatchObject({
			installed: true,
			manager: "not-loaded",
			running: true,
			registryIdentity: "unverified",
			version: { cli: "0.2.6", server: "0.2.5", drift: true },
		})
	})

	test("uninstall only unloads and removes the plist", async () => {
		const harness = makeHarness({ installed: true, launchctlPrintExitCode: 0 })
		expect(await Effect.runPromise(harness.manager.uninstall)).toEqual({ removed: true })
		expect(harness.calls).toEqual([
			["launchctl", "print", spec.target],
			["launchctl", "bootout", spec.target],
			["launchctl", "print", spec.target],
		])
	})

	test("does not replace or remove a loaded job after bootout failure", async () => {
		const replacement = makeHarness({ installed: true, plist: { ...plistValue(), ProcessType: "Background" }, launchctlPrintExitCode: 0, bootoutExitCode: 1 })
		await expect(Effect.runPromise(replacement.manager.install(true))).rejects.toThrow("could not boot out")
		expect(replacement.fileEvents).toEqual([])

		const removal = makeHarness({ installed: true, launchctlPrintExitCode: 0, bootoutExitCode: 1 })
		await expect(Effect.runPromise(removal.manager.uninstall)).rejects.toThrow("could not boot out")
		expect(removal.fileEvents).toEqual([])
	})

	test("keeps uninstall a no-op when neither plist nor job is present", async () => {
		const harness = makeHarness({ installed: false, launchctlPrintExitCode: 113 })
		expect(await Effect.runPromise(harness.manager.uninstall)).toEqual({ removed: false })
		expect(harness.fileEvents).toEqual([])
	})

	test("bootstraps an unloaded service before restarting it", async () => {
		const harness = makeHarness({ installed: true, launchctlPrintExitCode: 113, readyAfter: 2 })
		await Effect.runPromise(harness.manager.restart)
		expect(harness.probeCalls).toBe(3)
		expect(harness.calls.filter(([command]) => command === "launchctl")).toEqual([
			["launchctl", "print", spec.target],
			["launchctl", "bootstrap", spec.domain, spec.plistPath],
			["launchctl", "kickstart", "-k", spec.target],
			["launchctl", "print", spec.target],
		])
	})

	test("stops a detached daemon before launchd's server needs the port", async () => {
		for (const installed of [false, true]) {
			const harness = makeHarness({ installed, launchctlPrintExitCode: 113, health: detachedStatus })
			await Effect.runPromise(harness.manager.install(false))
			const steps = harness.calls.map(([command, action]) => `${command} ${action}`)
			expect(steps.filter((step) => step === "motel stop")).toHaveLength(1)
			expect(steps.indexOf("motel stop")).toBeLessThan(steps.indexOf("launchctl bootstrap"))
		}
	})

	test("replaces a job that shared its port with a detached daemon", async () => {
		const outdated = { installed: true, plist: { ...plistValue(), ProcessType: "Background" }, launchctlPrintExitCode: 0 }
		const replaced = makeHarness({ ...outdated, healthAfterBootout: detachedStatus, exitsAfterPrints: 2 })
		expect((await Effect.runPromise(replaced.manager.install(true))).health.instanceId).toBe(LAUNCH_AGENT_INSTANCE_ID)
		// launchd refuses to load the job again until its old process has exited.
		expect(replaced.calls.map(([command, action]) => `${command} ${action}`).filter((step) => !step.startsWith("plutil"))).toEqual([
			"launchctl print", "launchctl bootout", "launchctl print", "launchctl print", "launchctl print",
			"motel stop", "launchctl bootstrap", "launchctl enable", "launchctl kickstart", "launchctl print",
		])

		const restarted = makeHarness({ installed: true, launchctlPrintExitCode: 0, health: detachedStatus })
		await Effect.runPromise(restarted.manager.restart)
		expect(restarted.calls.filter(([command]) => command === "motel")).toHaveLength(1)
		const own = makeHarness({ installed: true, launchctlPrintExitCode: 0 })
		await Effect.runPromise(own.manager.restart)
		expect(own.calls.filter(([command]) => command === "motel")).toEqual([])
	})

	test("installs nothing while a server it may not stop holds the port", async () => {
		for (const health of [
			{ ...stoppedStatus, unresponsive: true, reason: "Port 27686 accepts connections but did not answer." },
			daemonStatus({ managed: false, reason: "Responsive motel server is not an identity-verified managed daemon." }),
			daemonStatus({ running: false, managed: false, service: "other", reason: "Port 27686 is in use by other." }),
		]) {
			const harness = makeHarness({ health })
			await expect(Effect.runPromise(harness.manager.install(false))).rejects.toThrow(health.reason!)
			expect(harness.fileEvents).toEqual([])
			expect(harness.calls).toEqual([["launchctl", "print", spec.target]])
		}
	})

	test("starting waits for a busy server and reports a broken one, touching neither", async () => {
		const busy = makeHarness({ installed: true, launchctlPrintExitCode: 0, readyAfter: 2 })
		expect((await Effect.runPromise(busy.manager.start)).running).toBe(true)
		expect(busy.probeCalls).toBe(3)

		const broken = makeHarness({
			installed: true,
			launchctlPrintExitCode: 0,
			readyAfter: Infinity,
			health: daemonStatus({ readiness: { state: "failed", outstandingRequests: 0, outstandingBytes: 0, oldestRequestAgeMs: 0, lastCommitAt: null, committedRecords: 0, maintenance: null, checkpoint: null } }),
		})
		await expect(Effect.runPromise(broken.manager.start)).rejects.toThrow("motel restart")
		for (const { calls } of [busy, broken]) {
			expect(calls.filter(([command, action]) => command === "launchctl" && action !== "print")).toEqual([])
		}
	})

	test("does not call a loaded service installed while a detached daemon serves its port", async () => {
		const harness = makeHarness({ installed: true, launchctlPrintExitCode: 0, health: detachedStatus })
		await expect(Effect.runPromise(harness.manager.install(false))).rejects.toThrow("motel restart")
	})

	test("starting leaves a live server alone, even when its installed definition has drifted", async () => {
		for (const plist of [plistValue(), { ...plistValue(), ProcessType: "Background" }]) {
			const harness = makeHarness({ installed: true, plist, launchctlPrintExitCode: 0 })
			expect((await Effect.runPromise(harness.manager.start)).running).toBe(true)
			expect(harness.calls.filter(([command, action]) => command === "launchctl" && action !== "print")).toEqual([])
		}
		const stalled = makeHarness({ installed: true, launchctlPrintExitCode: 0, health: { ...stoppedStatus, unresponsive: true, reason: "Port 27686 accepts connections" } })
		await expect(Effect.runPromise(stalled.manager.start)).rejects.toThrow("accepts connections")
		expect(stalled.calls.filter(([command, action]) => command === "launchctl" && action !== "print")).toEqual([])
	})

	test("starting a loaded job that is not serving never kills it", async () => {
		const harness = makeHarness({ installed: true, launchctlPrintExitCode: 0, health: stoppedStatus, healthAfterKickstart: daemonStatus() })
		await Effect.runPromise(harness.manager.start)
		expect(harness.calls.filter(([command, action]) => command === "launchctl" && action !== "print")).toEqual([["launchctl", "kickstart", spec.target]])
	})

	test("uninstalls a loaded orphan job even when its plist is already absent", async () => {
		const harness = makeHarness({ installed: false, launchctlPrintExitCode: 0 })
		expect(await Effect.runPromise(harness.manager.uninstall)).toEqual({ removed: true })
		expect(harness.calls).toEqual([
			["launchctl", "print", spec.target],
			["launchctl", "bootout", spec.target],
			["launchctl", "print", spec.target],
		])
	})

	test("requires replace and bootout before overwriting a loaded orphan job", async () => {
		const harness = makeHarness({ installed: false, launchctlPrintExitCode: 0 })
		await expect(Effect.runPromise(harness.manager.install(false))).rejects.toThrow("--replace")
		expect(harness.fileEvents).toEqual([])
		harness.calls.length = 0
		await Effect.runPromise(harness.manager.install(true))
		expect(harness.calls.filter(([command]) => command === "launchctl")).toEqual([
			["launchctl", "print", spec.target],
			["launchctl", "bootout", spec.target],
			["launchctl", "print", spec.target],
			["launchctl", "bootstrap", spec.domain, spec.plistPath],
			["launchctl", "enable", spec.target],
			["launchctl", "kickstart", "-k", spec.target],
			["launchctl", "print", spec.target],
		])
	})

	test("reports unknown launchctl inspection and refuses mutation", async () => {
		const harness = makeHarness({ installed: true, plist: { ...plistValue(), ProcessType: "Background" }, launchctlPrintExitCode: 1, launchctlPrintStderr: "permission denied" })
		expect((await Effect.runPromise(harness.manager.status)).manager).toBe("unknown")
		await expect(Effect.runPromise(harness.manager.install(true))).rejects.toThrow("Unable to determine")
		expect(harness.fileEvents).toEqual([])

		const equivalent = makeHarness({ installed: true, launchctlPrintExitCode: 1, launchctlPrintStderr: "permission denied" })
		await expect(Effect.runPromise(equivalent.manager.start)).rejects.toThrow("Unable to determine")
		await expect(Effect.runPromise(equivalent.manager.stop)).rejects.toThrow("Unable to determine")
		await expect(Effect.runPromise(equivalent.manager.restart)).rejects.toThrow("Unable to determine")
		await expect(Effect.runPromise(equivalent.manager.uninstall)).rejects.toThrow("Unable to determine")
		expect(equivalent.fileEvents).toEqual([])
	})

	test("fails service commands on non-macOS without attempting launchctl", async () => {
		const harness = makeHarness()
		const linuxManager = createLaunchAgentManager(spec, {
			...({
				platform: "linux",
				exists: async () => false,
				readFile: async () => "",
				mkdir: async () => {},
				writeFile: async () => {},
				rename: async () => {},
				unlink: async () => {},
				run: async (command: string, args: readonly string[]) => {
					harness.calls.push([command, ...args])
					return { exitCode: 0, stdout: "", stderr: "" }
				},
				getDaemonStatus: async () => daemonStatus(),
				stopDetachedDaemon: async () => {},
				probeDaemonIngest: async () => true,
				version: "0.2.6",
			} satisfies LaunchAgentOperations),
		})
		await expect(Effect.runPromise(linuxManager.status)).rejects.toThrow("only on macOS")
		expect(harness.calls).toEqual([])
	})
})

const fakeService = (input: { readonly installed: boolean; readonly configuration?: "missing" | "equivalent" | "divergent" | "malformed"; readonly manager?: "loaded" | "not-loaded" | "unknown"; readonly health?: DaemonStatus }, events: string[]): LaunchAgentManager => {
	const status = Effect.succeed({
		installed: input.installed,
		configuration: input.configuration ?? "equivalent",
		configurationDetails: [],
		manager: input.manager ?? "loaded",
		running: (input.health ?? daemonStatus()).running,
		health: input.health ?? daemonStatus(),
		registryIdentity: "verified" as const,
		version: { cli: "0.2.6", server: "0.2.6", drift: false },
	})
	return {
		available: true,
		inspect: Effect.succeed({ kind: "missing" as const }),
		status,
		install: () => status,
		uninstall: Effect.succeed({ removed: true }),
		start: Effect.sync(() => { events.push("service:start"); return Effect.runSync(status) }),
		stop: Effect.sync(() => { events.push("service:stop"); return Effect.runSync(status) }),
		restart: Effect.sync(() => { events.push("service:restart"); return Effect.runSync(status) }),
	}
}

describe("supervisor-aware top-level lifecycle", () => {
	test("routes installed services to launchd actions rather than the detached manager", async () => {
		const events: string[] = []
		const daemon = {
			applyEnv: Effect.void,
			getStatus: Effect.sync(() => { events.push("daemon:status"); return daemonStatus() }),
			ensure: Effect.sync(() => { events.push("daemon:start"); return daemonStatus() }),
			stop: Effect.sync(() => { events.push("daemon:stop"); return daemonStatus() }),
		} satisfies DaemonManager
		const lifecycle = createMotelLifecycle({ service: fakeService({ installed: true, health: stoppedStatus }, events), daemon })
		await Effect.runPromise(lifecycle.start)
		await Effect.runPromise(lifecycle.stop)
		await Effect.runPromise(lifecycle.restart)
		expect(events).toEqual(["service:start", "service:stop", "service:restart"])
	})

	test("start returns a healthy server whose service definition predates this version", async () => {
		const events: string[] = []
		const daemon = {
			applyEnv: Effect.void,
			getStatus: Effect.succeed(daemonStatus()),
			ensure: Effect.sync(() => { events.push("daemon:start"); return daemonStatus() }),
			stop: Effect.sync(() => { events.push("daemon:stop"); return daemonStatus() }),
		} satisfies DaemonManager
		const outdated = { installed: false, configuration: "divergent" as const }
		const healthy = createMotelLifecycle({ service: fakeService(outdated, events), daemon })
		expect((await Effect.runPromise(healthy.start)).running).toBe(true)
		expect(events.splice(0)).toEqual(["service:start"])
		const stopped = createMotelLifecycle({ service: fakeService({ ...outdated, health: stoppedStatus }, events), daemon })
		await expect(Effect.runPromise(stopped.start)).rejects.toThrow("--replace")
		expect(events).toEqual([])
	})

	test("stops a detached daemon when an equivalent LaunchAgent definition is not loaded", async () => {
		const events: string[] = []
		const daemon = {
			applyEnv: Effect.void,
			getStatus: Effect.succeed(daemonStatus()),
			ensure: Effect.sync(() => { events.push("daemon:start"); return daemonStatus() }),
			stop: Effect.sync(() => { events.push("daemon:stop"); return daemonStatus({ running: false, pid: null, registryPid: null }) }),
		} satisfies DaemonManager
		const lifecycle = createMotelLifecycle({
			service: fakeService({ installed: true, manager: "not-loaded" }, events),
			daemon,
		})
		await Effect.runPromise(lifecycle.stop)
		expect(events).toEqual(["daemon:stop"])
	})

	test("keeps detached-manager lifecycle when no service definition is installed", async () => {
		const events: string[] = []
		const daemon = {
			applyEnv: Effect.void,
			getStatus: Effect.sync(() => { events.push("daemon:status"); return daemonStatus() }),
			ensure: Effect.sync(() => { events.push("daemon:start"); return daemonStatus() }),
			stop: Effect.sync(() => { events.push("daemon:stop"); return daemonStatus() }),
		} satisfies DaemonManager
		const lifecycle = createMotelLifecycle({ service: fakeService({ installed: false, configuration: "missing", manager: "not-loaded" }, events), daemon })
		await Effect.runPromise(lifecycle.restart)
		expect(events).toEqual(["daemon:stop", "daemon:start"])
	})

	test("never falls through to PID control for divergent definitions or loaded orphan jobs", async () => {
		for (const serviceState of [
			{ installed: false, configuration: "divergent" as const, manager: "not-loaded" as const },
			{ installed: false, configuration: "missing" as const, manager: "loaded" as const },
			{ installed: false, configuration: "missing" as const, manager: "unknown" as const },
		]) {
			const events: string[] = []
			const daemon = {
				applyEnv: Effect.void,
				getStatus: Effect.succeed(daemonStatus()),
				ensure: Effect.sync(() => { events.push("daemon:start"); return daemonStatus() }),
				stop: Effect.sync(() => { events.push("daemon:stop"); return daemonStatus() }),
			} satisfies DaemonManager
			const lifecycle = createMotelLifecycle({ service: fakeService(serviceState, events), daemon })
			await expect(Effect.runPromise(lifecycle.stop)).rejects.toThrow("LaunchAgent")
			expect(events).toEqual([])
		}
	})

	test("uses detached management for an explicitly isolated runtime without consulting the LaunchAgent", async () => {
		const events: string[] = []
		const daemon = {
			applyEnv: Effect.void,
			getStatus: Effect.succeed(daemonStatus()),
			ensure: Effect.sync(() => { events.push("daemon:start"); return daemonStatus() }),
			stop: Effect.sync(() => { events.push("daemon:stop"); return daemonStatus() }),
		} satisfies DaemonManager
		const lifecycle = createMotelLifecycle({
			service: fakeService({ installed: true }, events),
			daemon,
			runtimeDirectory: "/tmp/motel-release-isolation",
		})
		await Effect.runPromise(lifecycle.stop)
		expect(events).toEqual(["daemon:stop"])
		expect(usesLaunchAgentRuntime({ runtimeDirectory: "/tmp/motel-release-isolation" })).toBe(false)
	})

	test("uses detached management for every non-global effective daemon identity", () => {
		expect(usesLaunchAgentRuntime({ environment: {} })).toBe(true)
		for (const options of [
			{ stateHome: "/tmp/motel-xdg" },
			{ runtimeDirectory: "/tmp/motel-runtime" },
			{ databasePath: "/tmp/motel.sqlite" },
			{ baseUrl: "http://127.0.0.1:27687" },
			{ queryUrl: "http://127.0.0.1:27687" },
			{ host: "0.0.0.0" },
			{ port: 27687 },
		]) expect(usesLaunchAgentRuntime({ environment: {}, ...options })).toBe(false)
	})

	test("never consults the global LaunchAgent for a non-global top-level lifecycle identity", async () => {
		for (const options of [
			{ stateHome: "/tmp/motel-xdg" },
			{ databasePath: "/tmp/motel.sqlite" },
			{ baseUrl: "http://127.0.0.1:27687" },
			{ queryUrl: "http://127.0.0.1:27687" },
			{ host: "0.0.0.0" },
			{ port: 27687 },
		]) {
			const events: string[] = []
			const daemon = {
				applyEnv: Effect.void,
				getStatus: Effect.succeed(daemonStatus()),
				ensure: Effect.sync(() => { events.push("daemon:start"); return daemonStatus() }),
				stop: Effect.sync(() => { events.push("daemon:stop"); return daemonStatus() }),
			} satisfies DaemonManager
			const original = fakeService({ installed: true }, events)
			const service = {
				...original,
				status: Effect.sync(() => {
					events.push("service:status")
					return Effect.runSync(original.status)
				}),
			}
			await Effect.runPromise(createMotelLifecycle({ service, daemon, environment: {}, ...options }).stop)
			expect(events).toEqual(["daemon:stop"])
		}
	})

	test("uses the detached manager on a non-macOS host without consulting launchctl", async () => {
		const events: string[] = []
		const daemon = {
			applyEnv: Effect.void,
			getStatus: Effect.succeed(daemonStatus()),
			ensure: Effect.sync(() => { events.push("daemon:start"); return daemonStatus() }),
			stop: Effect.sync(() => { events.push("daemon:stop"); return daemonStatus() }),
		} satisfies DaemonManager
		const service = { ...fakeService({ installed: false, configuration: "missing", manager: "not-loaded" }, events), available: false }
		await Effect.runPromise(createMotelLifecycle({ service, daemon }).restart)
		expect(events).toEqual(["daemon:stop", "daemon:start"])
	})
})
