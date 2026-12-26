import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { Effect } from "effect"
import { createDaemonManager, type DaemonManager, type DaemonStatus } from "./daemon.js"
import { MOTEL_VERSION } from "./registry.js"

export const LAUNCH_AGENT_LABEL = "dev.motel.local-server"
export const LAUNCH_AGENT_INSTANCE_ID = "launchd-user-agent"

export type LaunchAgentSpec = {
	readonly label: string
	readonly domain: string
	readonly target: string
	readonly plistPath: string
	readonly workingDirectory: string
	readonly logPath: string
	readonly programArguments: readonly string[]
	readonly environment: Readonly<Record<string, string>>
	readonly runAtLoad: true
	readonly keepAlive: true
	readonly processType: "Interactive"
}

type PlistObject = Readonly<Record<string, unknown>>

export type LaunchAgentInspection =
	| { readonly kind: "missing" }
	| { readonly kind: "malformed"; readonly message: string }
	| { readonly kind: "valid"; readonly value: PlistObject }

export type LaunchAgentComparison =
	| { readonly kind: "equivalent" }
	| { readonly kind: "divergent"; readonly fields: readonly string[] }
	| { readonly kind: "malformed"; readonly message: string }

export type CommandResult = {
	readonly exitCode: number
	readonly stdout: string
	readonly stderr: string
}

export type LaunchAgentOperations = {
	readonly platform: NodeJS.Platform
	readonly exists: (file: string) => Promise<boolean>
	readonly readFile: (file: string) => Promise<string>
	readonly mkdir: (directory: string) => Promise<void>
	readonly writeFile: (file: string, contents: string) => Promise<void>
	readonly rename: (from: string, to: string) => Promise<void>
	readonly unlink: (file: string) => Promise<void>
	readonly run: (command: string, args: readonly string[]) => Promise<CommandResult>
	readonly getDaemonStatus: () => Promise<DaemonStatus>
	/** Stops the verified managed daemon that serves this service's port and database. */
	readonly stopDetachedDaemon: () => Promise<unknown>
	readonly probeDaemonIngest: () => Promise<boolean>
	readonly version: string
}

export class LaunchAgentError extends Error {
	readonly _tag = "LaunchAgentError"
}

const xmlEscape = (value: string) => value
	.replaceAll("&", "&amp;")
	.replaceAll("<", "&lt;")
	.replaceAll(">", "&gt;")
	.replaceAll('"', "&quot;")
	.replaceAll("'", "&apos;")

const xmlString = (value: string) => `<string>${xmlEscape(value)}</string>`

const xmlArray = (values: readonly string[]) => `<array>\n${values.map((value) => `      ${xmlString(value)}`).join("\n")}\n    </array>`

const xmlEnvironment = (environment: Readonly<Record<string, string>>) => `<dict>\n${Object.entries(environment).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `      <key>${xmlEscape(key)}</key>\n      ${xmlString(value)}`).join("\n")}\n    </dict>`

/** Retention knobs read by `src/config.ts`. The service gets them only when set, so unset keys keep config defaults. */
export const LAUNCH_AGENT_RETENTION_KEYS = [
	"MOTEL_OTEL_MAX_DB_SIZE_MB",
	"MOTEL_OTEL_RETENTION_HOURS",
	"MOTEL_OTEL_RETENTION_INTERVAL_SECONDS",
	"MOTEL_OTEL_RETENTION_LOG_BATCH",
	"MOTEL_OTEL_RETENTION_ROW_BATCH",
	"MOTEL_OTEL_RETENTION_TRACE_BATCH",
] as const

const isRetentionKey = (key: string) => (LAUNCH_AGENT_RETENTION_KEYS as readonly string[]).includes(key)

const retentionEnvironment = (environment: NodeJS.ProcessEnv) => Object.fromEntries(
	LAUNCH_AGENT_RETENTION_KEYS.flatMap((key) => {
		const value = environment[key]?.trim()
		return value ? [[key, value]] : []
	}),
)

export const buildLaunchAgentSpec = (options: { readonly home?: string; readonly stateDirectory?: string; readonly environment?: NodeJS.ProcessEnv } = {}): LaunchAgentSpec => {
	const home = options.home ?? os.homedir()
	const workingDirectory = options.stateDirectory ?? path.join(home, ".local", "state", "motel")
	const bunDirectory = path.join(home, ".bun", "bin")
	const label = LAUNCH_AGENT_LABEL
	return {
		label,
		domain: `gui/${process.getuid?.() ?? 0}`,
		target: `gui/${process.getuid?.() ?? 0}/${label}`,
		plistPath: path.join(home, "Library", "LaunchAgents", `${label}.plist`),
		workingDirectory,
		logPath: path.join(workingDirectory, "launchd.log"),
		programArguments: [path.join(bunDirectory, "bun"), path.join(bunDirectory, "motel"), "server"],
		environment: {
			HOME: home,
			MOTEL_DAEMON_INSTANCE_ID: LAUNCH_AGENT_INSTANCE_ID,
			MOTEL_OTEL_BASE_URL: "http://127.0.0.1:27686",
			MOTEL_OTEL_DB_PATH: path.join(workingDirectory, "telemetry.sqlite"),
			MOTEL_OTEL_HOST: "127.0.0.1",
			MOTEL_OTEL_PORT: "27686",
			MOTEL_OTEL_QUERY_URL: "http://127.0.0.1:27686",
			MOTEL_RUNTIME_DIR: workingDirectory,
			PATH: `${bunDirectory}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
			...retentionEnvironment(options.environment ?? process.env),
		},
		runAtLoad: true,
		keepAlive: true,
		// Other processes wait for this server: a `Background` job is throttled to
		// the lowest CPU and disk priority, and a busy Mac then stalls every export.
		processType: "Interactive",
	}
}

/** A custom runtime is an isolated daemon and must never control the global LaunchAgent. */
export type LaunchAgentRuntimeOptions = {
	readonly runtimeDirectory?: string
	readonly databasePath?: string
	readonly baseUrl?: string
	readonly queryUrl?: string
	readonly host?: string
	readonly port?: number
	readonly stateHome?: string
	readonly environment?: NodeJS.ProcessEnv
}

const positivePort = (value: string | undefined, defaultValue: number) => {
	const parsed = Number.parseInt(value ?? "", 10)
	return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue
}

const normalizedUrl = (value: string) => {
	const url = new URL(value)
	return `${url.protocol}//${url.host}`
}

/**
 * Only the exact global daemon identity may control the global LaunchAgent.
 * Any explicit state, database, URL, host, or port override is an isolated daemon.
 */
export const usesLaunchAgentRuntime = (options: LaunchAgentRuntimeOptions = {}): boolean => {
	const environment = options.environment ?? process.env
	const spec = buildLaunchAgentSpec()
	const stateHome = options.stateHome ?? (environment.XDG_STATE_HOME?.trim() || path.join(os.homedir(), ".local", "state"))
	const runtimeDirectory = options.runtimeDirectory ?? (environment.MOTEL_RUNTIME_DIR?.trim() || path.join(stateHome, "motel"))
	const databasePath = options.databasePath ?? (environment.MOTEL_OTEL_DB_PATH?.trim() || path.join(runtimeDirectory, "telemetry.sqlite"))
	const baseUrl = options.baseUrl ?? (environment.MOTEL_OTEL_BASE_URL?.trim() || options.queryUrl || environment.MOTEL_OTEL_QUERY_URL?.trim() || "http://127.0.0.1:27686")
	const base = new URL(baseUrl)
	const host = options.host ?? (environment.MOTEL_OTEL_HOST?.trim() || base.hostname)
	const port = options.port ?? positivePort(environment.MOTEL_OTEL_PORT, positivePort(base.port, 80))
	return path.resolve(runtimeDirectory) === path.resolve(spec.workingDirectory)
		&& path.resolve(databasePath) === path.resolve(spec.environment.MOTEL_OTEL_DB_PATH)
		&& normalizedUrl(baseUrl) === normalizedUrl(spec.environment.MOTEL_OTEL_BASE_URL)
		&& normalizedUrl(options.queryUrl ?? (environment.MOTEL_OTEL_QUERY_URL?.trim() || baseUrl)) === normalizedUrl(spec.environment.MOTEL_OTEL_QUERY_URL)
		&& host === spec.environment.MOTEL_OTEL_HOST
		&& port === Number(spec.environment.MOTEL_OTEL_PORT)
}

export const renderLaunchAgentPlist = (spec: LaunchAgentSpec) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${xmlString(spec.label)}
  <key>ProgramArguments</key>
  ${xmlArray(spec.programArguments)}
  <key>WorkingDirectory</key>
  ${xmlString(spec.workingDirectory)}
  <key>EnvironmentVariables</key>
  ${xmlEnvironment(spec.environment)}
  <key>StandardOutPath</key>
  ${xmlString(spec.logPath)}
  <key>StandardErrorPath</key>
  ${xmlString(spec.logPath)}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  ${xmlString(spec.processType)}
</dict>
</plist>
`

const asRecord = (value: unknown): PlistObject | null =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? value as PlistObject : null

export const inspectLaunchAgentJson = (source: string): LaunchAgentInspection => {
	try {
		const parsed = JSON.parse(source) as unknown
		const value = asRecord(parsed)
		return value === null ? { kind: "malformed", message: "plist must be a dictionary." } : { kind: "valid", value }
	} catch (error) {
		return { kind: "malformed", message: error instanceof Error ? error.message : String(error) }
	}
}

const sameStringArray = (actual: unknown, expected: readonly string[]) =>
	Array.isArray(actual) && actual.length === expected.length && actual.every((value, index) => value === expected[index])

export const compareLaunchAgent = (inspection: LaunchAgentInspection, spec: LaunchAgentSpec): LaunchAgentComparison => {
	if (inspection.kind === "missing") return { kind: "divergent", fields: ["plist"] }
	if (inspection.kind === "malformed") return inspection
	const value = inspection.value
	const fields: string[] = []
	if (value.Label !== spec.label) fields.push("Label")
	if (!sameStringArray(value.ProgramArguments, spec.programArguments)) fields.push("ProgramArguments")
	if (value.WorkingDirectory !== spec.workingDirectory) fields.push("WorkingDirectory")
	if (value.StandardOutPath !== spec.logPath) fields.push("StandardOutPath")
	if (value.StandardErrorPath !== spec.logPath) fields.push("StandardErrorPath")
	if (value.RunAtLoad !== true) fields.push("RunAtLoad")
	if (value.KeepAlive !== true) fields.push("KeepAlive")
	if (value.ProcessType !== spec.processType) fields.push("ProcessType")
	const environment = asRecord(value.EnvironmentVariables)
	const expectedEnvironment = Object.entries(spec.environment)
	if (environment === null || expectedEnvironment.some(([key, expected]) => !isRetentionKey(key) && environment[key] !== expected)) fields.push("EnvironmentVariables")
	// Retention keys absent from the spec were not requested, so an installed value is accepted as is.
	if (environment !== null) {
		for (const [key, expected] of expectedEnvironment) {
			if (isRetentionKey(key) && environment[key] !== expected) fields.push(`EnvironmentVariables.${key}`)
		}
	}
	return fields.length === 0 ? { kind: "equivalent" } : { kind: "divergent", fields }
}

const defaultOperations = (spec: LaunchAgentSpec): LaunchAgentOperations => {
	// The service's own server, whatever isolated one the caller's environment selects.
	const daemon = createDaemonManager({
		runtimeDir: spec.environment.MOTEL_RUNTIME_DIR,
		databasePath: spec.environment.MOTEL_OTEL_DB_PATH,
		host: spec.environment.MOTEL_OTEL_HOST,
		port: Number(spec.environment.MOTEL_OTEL_PORT),
	})
	const probeDaemonIngest = async () => {
		try {
			const post = (path: string) => fetch(`http://127.0.0.1:27686${path}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
				signal: AbortSignal.timeout(3_000),
			})
			const [traces, logs] = await Promise.all([post("/v1/traces"), post("/v1/logs")])
			return traces.ok && logs.ok
		} catch {
			return false
		}
	}
	return {
		exists: async (file) => fs.access(file).then(() => true).catch(() => false),
		readFile: (file) => fs.readFile(file, "utf8"),
		mkdir: (directory) => fs.mkdir(directory, { recursive: true }).then(() => undefined),
		writeFile: (file, contents) => fs.writeFile(file, contents, "utf8"),
		rename: fs.rename,
		unlink: (file) => fs.rm(file, { force: true }),
		run: async (command, args) => {
			const process = Bun.spawn({ cmd: [command, ...args], stdout: "pipe", stderr: "pipe" })
			const [exitCode, stdout, stderr] = await Promise.all([process.exited, new Response(process.stdout).text(), new Response(process.stderr).text()])
			return { exitCode, stdout, stderr }
		},
		getDaemonStatus: () => Effect.runPromise(daemon.getStatus),
		stopDetachedDaemon: () => Effect.runPromise(daemon.stop),
		probeDaemonIngest,
		version: MOTEL_VERSION,
		platform: process.platform,
	}
}

const required = async (operations: LaunchAgentOperations, command: string, args: readonly string[]) => {
	const result = await operations.run(command, args)
	if (result.exitCode !== 0) throw new LaunchAgentError(`${command} ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`}`)
	return result
}

const optional = async (operations: LaunchAgentOperations, command: string, args: readonly string[]) => operations.run(command, args)

const readInspection = async (operations: LaunchAgentOperations, spec: LaunchAgentSpec): Promise<LaunchAgentInspection> => {
	if (!await operations.exists(spec.plistPath)) return { kind: "missing" }
	const result = await optional(operations, "plutil", ["-convert", "json", "-o", "-", spec.plistPath])
	if (result.exitCode !== 0) return { kind: "malformed", message: result.stderr.trim() || result.stdout.trim() || "plutil could not parse the plist." }
	return inspectLaunchAgentJson(result.stdout)
}

/** Carries installed retention values forward unless the install environment sets them. */
const withInstalledRetention = (spec: LaunchAgentSpec, inspection: LaunchAgentInspection): LaunchAgentSpec => {
	const installed = inspection.kind === "valid" ? asRecord(inspection.value.EnvironmentVariables) : null
	if (installed === null) return spec
	const carried = Object.fromEntries(LAUNCH_AGENT_RETENTION_KEYS.flatMap((key) => {
		const value = installed[key]
		return typeof value === "string" && !(key in spec.environment) ? [[key, value]] : []
	}))
	return { ...spec, environment: { ...spec.environment, ...carried } }
}

const requireValidRetention = (spec: LaunchAgentSpec) => {
	const invalid = LAUNCH_AGENT_RETENTION_KEYS.filter((key) => key in spec.environment && !/^[1-9]\d*$/.test(spec.environment[key]!))
	if (invalid.length > 0) throw new LaunchAgentError(`Cannot install Motel service: ${invalid.join(", ")} must be a positive integer.`)
}

const writeAtomically = async (operations: LaunchAgentOperations, spec: LaunchAgentSpec) => {
	const directory = path.dirname(spec.plistPath)
	const temporary = path.join(directory, `.${spec.label}.${crypto.randomUUID()}.plist`)
	await operations.mkdir(directory)
	try {
		await operations.writeFile(temporary, renderLaunchAgentPlist(spec))
		await operations.rename(temporary, spec.plistPath)
	} catch (error) {
		await operations.unlink(temporary).catch(() => undefined)
		throw error
	}
}

export type LaunchAgentStatus = {
	readonly installed: boolean
	readonly configuration: "missing" | "equivalent" | "divergent" | "malformed"
	readonly configurationDetails: readonly string[]
	readonly manager: "loaded" | "not-loaded" | "unknown"
	readonly running: boolean
	readonly health: DaemonStatus
	readonly registryIdentity: "verified" | "unverified" | "missing"
	readonly version: { readonly cli: string; readonly server: string | null; readonly drift: boolean | null }
}

const launchctlState = (result: CommandResult): LaunchAgentStatus["manager"] => {
	if (result.exitCode === 0) return "loaded"
	if (result.exitCode === 113 || /\bESRCH\b|Could not find service|No such process/i.test(`${result.stdout}\n${result.stderr}`)) return "not-loaded"
	return "unknown"
}

const requireKnownLaunchctlState = (state: LaunchAgentStatus["manager"]) => {
	if (state === "unknown") throw new LaunchAgentError("Unable to determine Motel LaunchAgent state from launchctl. Refusing to mutate the service until `motel service status` can inspect it reliably.")
	return state
}

export type LaunchAgentManager = {
	readonly available: boolean
	readonly inspect: Effect.Effect<LaunchAgentInspection, LaunchAgentError>
	readonly status: Effect.Effect<LaunchAgentStatus, LaunchAgentError>
	readonly install: (replace: boolean) => Effect.Effect<LaunchAgentStatus, LaunchAgentError>
	readonly uninstall: Effect.Effect<{ readonly removed: boolean }, LaunchAgentError>
	readonly start: Effect.Effect<LaunchAgentStatus, LaunchAgentError>
	readonly stop: Effect.Effect<LaunchAgentStatus, LaunchAgentError>
	readonly restart: Effect.Effect<LaunchAgentStatus, LaunchAgentError>
}

export const createLaunchAgentManager = (spec = buildLaunchAgentSpec(), supplied?: LaunchAgentOperations): LaunchAgentManager => {
	// Never merged over the defaults: an operation missing from a test double must fail,
	// not act on this machine's shared service.
	const operations = supplied ?? defaultOperations(spec)
	const available = operations.platform === "darwin"
	const macOnly = <A>(effect: Effect.Effect<A, LaunchAgentError>) =>
		available ? effect : Effect.fail(new LaunchAgentError("Motel service management is available only on macOS LaunchAgent hosts."))
	const requireExecutables = async () => {
		for (const executable of spec.programArguments.slice(0, 2)) {
			if (!await operations.exists(executable)) {
				throw new LaunchAgentError(
					`Cannot install Motel service: required executable is missing at ${executable}. Install Bun at ~/.bun/bin/bun and run \`bun link\` from the maintained Motel checkout so ~/.bun/bin/motel exists.`,
				)
			}
		}
	}
	const waitForReady = async () => {
		const deadline = Date.now() + 30_000
		while (Date.now() < deadline) {
			const health = await operations.getDaemonStatus()
			// Another server on the port would leave launchd's own restarting forever behind it.
			if (health.running && health.managed && health.instanceId === LAUNCH_AGENT_INSTANCE_ID && await operations.probeDaemonIngest()) return health
			await Bun.sleep(100)
		}
		throw new LaunchAgentError("Motel LaunchAgent did not become ingest-ready within 30 seconds.")
	}
	/** Health answers before the store has opened, and a long write can hold exports back: neither is a reason to give up at once. */
	const waitForIngest = async (serving: DaemonStatus) => {
		const deadline = Date.now() + 30_000
		let health = serving
		while (!await operations.probeDaemonIngest()) {
			if (health.readiness?.state === "failed") throw new LaunchAgentError(`Motel (PID ${health.pid}) can no longer accept telemetry. Its process was preserved; run \`motel restart\` to replace it.`)
			if (Date.now() > deadline) throw new LaunchAgentError(`Motel (PID ${health.pid}) is too busy to accept telemetry. Its process was preserved; try again.`)
			await Bun.sleep(100)
			health = await operations.getDaemonStatus()
		}
	}
	const readyStatus = async () => {
		await waitForReady()
		return Effect.runPromise(status)
	}
	const inspect = Effect.tryPromise({ try: () => readInspection(operations, spec), catch: (error) => error instanceof LaunchAgentError ? error : new LaunchAgentError(error instanceof Error ? error.message : String(error)) })
	const status = Effect.tryPromise({
		try: async (): Promise<LaunchAgentStatus> => {
			const inspection = await readInspection(operations, spec)
			const comparison = compareLaunchAgent(inspection, spec)
			const managerResult = await optional(operations, "launchctl", ["print", spec.target])
			const health = await operations.getDaemonStatus()
			return {
				installed: comparison.kind === "equivalent",
				configuration: inspection.kind === "missing" ? "missing" : comparison.kind,
				configurationDetails: comparison.kind === "divergent" ? comparison.fields : comparison.kind === "malformed" ? [comparison.message] : [],
				manager: launchctlState(managerResult),
				running: health.running,
				health,
				registryIdentity: health.registryPid === null ? "missing" : health.managed ? "verified" : "unverified",
				version: { cli: operations.version, server: health.version, drift: health.version === null ? null : health.version !== operations.version },
			}
		},
		catch: (error) => error instanceof LaunchAgentError ? error : new LaunchAgentError(error instanceof Error ? error.message : String(error)),
	})
	/** The listener is exclusive, so a job started beside another server could never bind. Call only while no job is loaded. */
	const clearPort = async () => {
		const health = await operations.getDaemonStatus()
		if (health.running && health.managed) await operations.stopDetachedDaemon()
		else if (health.unresponsive || health.service !== null) {
			throw new LaunchAgentError(`Cannot start the Motel service while another server holds its port. ${health.reason ?? `Stop PID ${health.pid} first.`}`)
		}
	}
	/** `bootout` can return while the server is still finishing its writes, and launchd refuses to load the job again until it exits. */
	const bootout = async () => {
		await required(operations, "launchctl", ["bootout", spec.target])
		const deadline = Date.now() + 30_000
		while (launchctlState(await optional(operations, "launchctl", ["print", spec.target])) !== "not-loaded") {
			if (Date.now() > deadline) throw new LaunchAgentError("Motel's LaunchAgent job did not exit within 30 seconds of being booted out. Run the command again.")
			await Bun.sleep(100)
		}
	}
	const install = (replace: boolean) => Effect.tryPromise({
		try: async () => {
			requireValidRetention(spec)
			const inspection = await readInspection(operations, spec)
			const target = withInstalledRetention(spec, inspection)
			const comparison = compareLaunchAgent(inspection, target)
			if (comparison.kind === "malformed" && !replace) throw new LaunchAgentError(`Existing service plist is malformed: ${comparison.message}. Re-run with --replace to replace it.`)
			if (comparison.kind === "divergent" && inspection.kind !== "missing" && !replace) throw new LaunchAgentError(`Existing service plist diverges in ${comparison.fields.join(", ")}. Re-run with --replace to replace it.`)
			const manager = requireKnownLaunchctlState(launchctlState(await optional(operations, "launchctl", ["print", spec.target])))
			if (comparison.kind === "equivalent") {
				if (manager === "loaded") {
					const current = await Effect.runPromise(status)
					if (current.running && current.health.managed && current.health.instanceId !== LAUNCH_AGENT_INSTANCE_ID) {
						throw new LaunchAgentError(`The Motel service is loaded, but another daemon (PID ${current.health.pid}) serves its port. Run \`motel restart\` to hand the port over.`)
					}
					return current
				}
				await requireExecutables()
				await clearPort()
				await required(operations, "launchctl", ["bootstrap", spec.domain, spec.plistPath])
				await required(operations, "launchctl", ["enable", spec.target])
				await required(operations, "launchctl", ["kickstart", "-k", spec.target])
				return readyStatus()
			}
			await requireExecutables()
			if (manager === "loaded" && !replace) throw new LaunchAgentError("Motel has a loaded LaunchAgent job that does not match the requested install state. Re-run with --replace to boot it out before installing.")
			if (manager === "loaded") await bootout()
			await clearPort()
			await operations.mkdir(spec.workingDirectory)
			await writeAtomically(operations, target)
			await required(operations, "launchctl", ["bootstrap", spec.domain, spec.plistPath])
			await required(operations, "launchctl", ["enable", spec.target])
			await required(operations, "launchctl", ["kickstart", "-k", spec.target])
			return readyStatus()
		},
		catch: (error) => error instanceof LaunchAgentError ? error : new LaunchAgentError(error instanceof Error ? error.message : String(error)),
	})
	const start = Effect.tryPromise({
		try: async () => {
			const manager = requireKnownLaunchctlState(launchctlState(await optional(operations, "launchctl", ["print", spec.target])))
			// Other projects export to this server, so starting never replaces one that is
			// alive. Drift in the definition or a stall is for `restart` or `service install`.
			const health = await operations.getDaemonStatus()
			if (health.running && health.managed) {
				await waitForIngest(health)
				return Effect.runPromise(status)
			}
			if (health.unresponsive) throw new LaunchAgentError(health.reason ?? "Motel is not answering. Its process was preserved.")
			const inspection = await readInspection(operations, spec)
			if (compareLaunchAgent(inspection, spec).kind !== "equivalent") throw new LaunchAgentError("Cannot start an absent, malformed, or divergent Motel service.")
			if (manager === "not-loaded") await required(operations, "launchctl", ["bootstrap", spec.domain, spec.plistPath])
			// Without `-k`, a job that is running but has not bound its port yet keeps starting.
			await required(operations, "launchctl", ["kickstart", spec.target])
			return readyStatus()
		},
		catch: (error) => error instanceof LaunchAgentError ? error : new LaunchAgentError(error instanceof Error ? error.message : String(error)),
	})
	const stop = Effect.tryPromise({
		try: async () => {
			const inspection = await readInspection(operations, spec)
			if (compareLaunchAgent(inspection, spec).kind !== "equivalent") throw new LaunchAgentError("Cannot stop an absent, malformed, or divergent Motel service.")
			const manager = requireKnownLaunchctlState(launchctlState(await optional(operations, "launchctl", ["print", spec.target])))
			if (manager === "loaded") await bootout()
			return Effect.runPromise(status)
		},
		catch: (error) => error instanceof LaunchAgentError ? error : new LaunchAgentError(error instanceof Error ? error.message : String(error)),
	})
	const restart = Effect.tryPromise({
		try: async () => {
			const inspection = await readInspection(operations, spec)
			if (compareLaunchAgent(inspection, spec).kind !== "equivalent") throw new LaunchAgentError("Cannot restart an absent, malformed, or divergent Motel service.")
			const manager = requireKnownLaunchctlState(launchctlState(await optional(operations, "launchctl", ["print", spec.target])))
			if (manager === "not-loaded") {
				await clearPort()
				await required(operations, "launchctl", ["bootstrap", spec.domain, spec.plistPath])
			} else {
				// Releases with a shared listener let a detached daemon run beside the job.
				const health = await operations.getDaemonStatus()
				if (health.running && health.managed && health.instanceId !== LAUNCH_AGENT_INSTANCE_ID) await operations.stopDetachedDaemon()
			}
			await required(operations, "launchctl", ["kickstart", "-k", spec.target])
			return readyStatus()
		},
		catch: (error) => error instanceof LaunchAgentError ? error : new LaunchAgentError(error instanceof Error ? error.message : String(error)),
	})
	const uninstall = Effect.tryPromise({
		try: async () => {
			const hasPlist = await operations.exists(spec.plistPath)
			const manager = requireKnownLaunchctlState(launchctlState(await optional(operations, "launchctl", ["print", spec.target])))
			if (manager === "loaded") await bootout()
			if (hasPlist) {
				await operations.unlink(spec.plistPath)
				return { removed: true }
			}
			return { removed: manager === "loaded" }
		},
		catch: (error) => error instanceof LaunchAgentError ? error : new LaunchAgentError(error instanceof Error ? error.message : String(error)),
	})
	return {
		available,
		inspect: macOnly(inspect),
		status: macOnly(status),
		install: (replace) => macOnly(install(replace)),
		uninstall: macOnly(uninstall),
		start: macOnly(start),
		stop: macOnly(stop),
		restart: macOnly(restart),
	}
}

export const isInstalledLaunchAgent = (manager = createLaunchAgentManager()) => manager.status.pipe(Effect.map((status) => status.installed))

export type MotelLifecycle = {
	readonly start: Effect.Effect<DaemonStatus | LaunchAgentStatus, unknown, never>
	readonly status: Effect.Effect<DaemonStatus | LaunchAgentStatus, unknown, never>
	readonly stop: Effect.Effect<DaemonStatus | LaunchAgentStatus, unknown, never>
	readonly restart: Effect.Effect<DaemonStatus | LaunchAgentStatus, unknown, never>
}

/**
 * Routes the public daemon lifecycle before it reaches the detached manager.
 * A KeepAlive-managed launchd child is never directly signalled by Motel.
 */
export const createMotelLifecycle = (options: { readonly service?: LaunchAgentManager; readonly daemon?: DaemonManager } & LaunchAgentRuntimeOptions = {}): MotelLifecycle => {
	const service = options.service ?? createLaunchAgentManager()
	const daemon = options.daemon ?? createDaemonManager()
	const serviceEnabled = service.available && usesLaunchAgentRuntime(options)
	const route = (
		status: LaunchAgentStatus,
		supervised: Effect.Effect<DaemonStatus | LaunchAgentStatus, unknown, never>,
		detached: Effect.Effect<DaemonStatus | LaunchAgentStatus, unknown, never>,
	) => {
		if (status.manager === "unknown") return Effect.fail(new LaunchAgentError("Unable to determine Motel LaunchAgent state. Refusing detached lifecycle routing until `motel service status` can inspect it reliably."))
		if (status.configuration === "missing" && status.manager === "not-loaded") return detached
		if (!status.installed) {
			return Effect.fail(new LaunchAgentError(
				status.manager === "loaded"
					? "Motel has a loaded LaunchAgent that does not match the expected service definition. Run `motel service uninstall` or repair it with `motel service install --replace`."
					: "Motel has a present LaunchAgent definition that does not match the expected service contract. Inspect `motel service status` and use `motel service install --replace` if replacement is intended.",
			))
		}
		return supervised
	}
	return {
		status: serviceEnabled
			? service.status.pipe(Effect.flatMap((status): Effect.Effect<DaemonStatus | LaunchAgentStatus, unknown, never> => {
				if (status.manager === "unknown") return Effect.fail(new LaunchAgentError("Unable to determine Motel LaunchAgent state. Refusing detached lifecycle routing until `motel service status` can inspect it reliably."))
				return status.configuration === "missing" && status.manager === "not-loaded" ? daemon.getStatus : Effect.succeed(status)
			})) as Effect.Effect<DaemonStatus | LaunchAgentStatus, unknown, never>
			: daemon.getStatus,
		start: serviceEnabled
			? service.status.pipe(Effect.flatMap((status): Effect.Effect<DaemonStatus | LaunchAgentStatus, unknown, never> => 
				// A healthy server is usable whatever its installed definition says, e.g. after an upgrade.
				status.manager !== "unknown" && status.health.running && status.health.managed && status.configuration !== "missing"
					? service.start
					: route(status, service.start, daemon.ensure))) as Effect.Effect<DaemonStatus | LaunchAgentStatus, unknown, never>
			: daemon.ensure,
		stop: serviceEnabled
			? service.status.pipe(Effect.flatMap((status): Effect.Effect<DaemonStatus | LaunchAgentStatus, unknown, never> =>
				route(status, status.manager === "loaded" ? service.stop : daemon.stop, daemon.stop),
			)) as Effect.Effect<DaemonStatus | LaunchAgentStatus, unknown, never>
			: daemon.stop,
		restart: serviceEnabled
			? service.status.pipe(Effect.flatMap((status): Effect.Effect<DaemonStatus | LaunchAgentStatus, unknown, never> => route(status, service.restart, Effect.gen(function*() {
			yield* daemon.stop
			return yield* daemon.ensure
		})))) as Effect.Effect<DaemonStatus | LaunchAgentStatus, unknown, never>
			: Effect.gen(function*() {
				yield* daemon.stop
				return yield* daemon.ensure
			}),
	}
}
