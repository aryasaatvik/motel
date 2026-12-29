# AGENTS.md

## Commands
- Install deps: `bun install`
- Run the TUI: `bun run dev` or `bun run start` (auto-ensures a managed
  OTLP daemon is running in the background so traces ingest while the TUI
  is up)
- Start the background daemon only: `bun run daemon` (same as `motel start`)
- Stop the managed daemon: `bun run stop`
- Daemon status JSON: `bun run status`
- Restart the managed daemon only: `bun run restart`
- Run the local server in the foreground (no daemon, no TUI): `bun run server`
- Run tests: `bun run test`
- Query services via CLI: `motel services`
- Query traces via CLI: `motel traces <service> [limit]`
- Query a span via CLI: `motel span <span-id>`
- Query spans for one trace: `motel trace-spans <trace-id>`
- Search spans via CLI: `motel search-spans [service] [operation] [parent=<operation>] [attr.key=value ...]`
- Search traces via CLI: `motel search-traces [service] [operation] [attr.key=value ...]`
- Query trace stats via CLI: `motel trace-stats <groupBy> <agg> [service] [attr.key=value ...]`
- Query logs via CLI: `motel logs <service>`
- Search logs via CLI: `motel search-logs [service] [body] [attr.key=value ...]`
- Query log stats via CLI: `motel log-stats <groupBy> [service] [attr.key=value ...]`
- Query logs for one trace: `motel trace-logs <trace-id>`
- Query logs for one span: `motel span-logs <span-id>`
- Query facets via CLI: `motel facets <traces|logs> <field>`
- Print Effect setup instructions: `bun run instructions`
- Build the web UI: `bun run build:web`
- Dev the web UI (with hot reload): `bun run dev:web`
- Typecheck the root package: `bun run typecheck` (`tsconfig.json` covers `src/` only)
- Typecheck the web UI: `bun run typecheck:web` (`web/tsconfig.json`)
- Effect LSP diagnostics over the whole project: `bun run effect:check`
- Development gate: `bun run verify` (root and web typechecks, Effect LSP diagnostics, tests)
- Release gate: `bun run release:check` (`bun run verify`, then `bun run package:check`)
- Effect LSP interactive setup wizard: `bunx effect-language-service setup`

## Release Strategy
- npm package: `@aryasaatvik/motel`
- Releases are run by the default `dev` branch GitHub Action with Tegami and npm trusted publishing; local sessions only prepare or verify releases.
- Tags are versioned as `vX.Y.Z`; list them with `git tag --sort=-version:refname`.
- Add user-facing release notes under `.tegami/` and commit them with the implementation they describe.
- `bun run release:version` consumes pending entries, updates the package version and changelog, writes the publish lock, and opens or updates `tegami/version-packages` against `dev`.
- After the version pull request is merged, the `publish.yml` workflow runs the release checks, then `tegami ci` publishes through npm OIDC, pushes the matching `v<version>` tag, and creates the GitHub Release.
- The npm trusted publisher is `aryasaatvik/motel` + `publish.yml` with no environment; no `NPM_TOKEN` or npm stage publishing is used.
- See `docs/release.md` for the workflow and verification procedure.
- Publishing does not install or restart the machine-global Motel service; that cutover is a separate operation.

## Effect LSP
The repo is wired up with `@effect/language-service` as a `tsconfig.json` `plugins` entry. Editors that pick up the TypeScript workspace plugin (Zed, VSCode, Cursor, NVim via vtsls) will surface Effect-specific diagnostics, quick fixes, and refactors inline. In Zed this requires selecting the workspace TypeScript version — it does so automatically when `node_modules/typescript` is present.

## Verification
- `bun run verify` is the standard gate before a push, and CI runs it on every pull request. It
  changes no tracked files. Use the narrower commands for focused iteration.
- There is no `check` script. `bun check` is Bun's native type checker and does not replace `verify`.
- `bun run typecheck` typechecks the root package only. `web/` has its own `web/tsconfig.json`, so
  UI changes also need `bun run typecheck:web`.
- `verify` leaves out the web build, which CI runs separately, and `bun run package:check`, which
  builds the web UI and installs the packed npm artifact into a temporary prefix.
- `bun run release:check` adds `package:check` to `verify`. Use it for release work.
- The repo has no lint or format tooling, matching upstream.
- For runtime verification, start the TUI or server once, then query `http://127.0.0.1:27686/api/services`, `http://127.0.0.1:27686/api/spans/<span-id>`, `http://127.0.0.1:27686/openapi.json`, and `motel logs motel-otel-tui`.
- For span-centric debugging, use `http://127.0.0.1:27686/api/spans/search?...`, `http://127.0.0.1:27686/api/spans/<span-id>/logs`, and `http://127.0.0.1:27686/api/traces/<trace-id>/spans`.

## API Notes
- List and search endpoints return a `meta` object with `limit`, `lookback`, `returned`, `truncated`, and `nextCursor`.
- `/api/traces` and `/api/traces/search` return summaries by default. Use `/api/traces/<trace-id>` for the full trace tree.
- `/api/logs` and `/api/logs/search` support `severity` (e.g. `?severity=ERROR`), case-insensitive body search, and `attrContains.<key>=<substring>` for substring search inside attribute values.
- `/api/spans/search` supports `traceId` to scope to one trace, `attr.<key>=<value>` for exact match, and `attrContains.<key>=<substring>` for case-insensitive substring search inside attribute values.
- `/api/ai/calls` searches AI SDK calls (streamText, generateText, etc.) with first-class filters for `model`, `provider`, `sessionId`, `functionId`, `operation`, `status`, `text` (cross-field search), and returns compact summaries with previews and token usage.
- `/api/ai/calls/<span-id>` returns the full detail of a single AI call including complete prompt messages, response text, tool calls, timing, and correlated logs.
- `/api/ai/stats` aggregates AI call statistics by `provider`, `model`, `functionId`, `sessionId`, or `status` with aggregations: `count`, `avg_duration`, `p95_duration`, `total_input_tokens`, `total_output_tokens`.
- `/api/facets?type=traces&field=attribute_keys&service=<svc>` lists span-attribute keys for a service, ranked by discriminating power (keys with many distinct values first). Pair with `field=attribute_values&key=<key>` to list values for a specific key. Used by the TUI `f` attribute filter.
- `/api/docs` lists available documentation; `/api/docs/debug` and `/api/docs/effect` return the full skill content.

## Architecture
- `src/index.tsx` creates the OpenTUI renderer and mounts the app.
- `src/App.tsx` composes the top-level screen: header, footer, and the
  drill-in workspace. Heavy logic is delegated to the modules below.
- `src/ui/app/useTraceScreenData.ts` owns the atoms and data-loading
  effects for traces, logs, services, and cache warming.
- `src/ui/app/useAppLayout.ts` is the single source for layout math
  (pane widths, body lines, viewport rows, drill-in level).
- `src/ui/app/TraceWorkspace.tsx` renders the drill-in state machine:
  L0 (trace list), L1 (waterfall), L2 (span detail), plus the service
  logs side mode. When drilled in the list is hidden entirely and the
  detail pane(s) expand to fill.
- `src/ui/app/TraceListPane.tsx` hosts the trace list: header + optional
  filter bar + virtual-windowed body (no opentui scrollbox — that had a
  race with Yoga layout timing).
- `src/ui/TraceList.tsx` exports `TraceListHeader` (the `TRACES 100 · ...`
  strip) and `TraceListBody` (virtual-windowed rows with mouse-wheel
  scrolling). The body owns its own scrollOffset state, preserves the
  selected row's visual position across auto-refresh shifts, and snaps
  the window to follow selection that moves off-screen.
- `src/ui/Waterfall.tsx` renders the waterfall timeline with a
  virtualised scroll viewport; `src/ui/waterfallNav.ts` is the pure
  collapse/expand/walk resolver (unit-tested).
- `src/ui/TraceDetailsPane.tsx` is the L1 body: header + waterfall.
- `src/ui/SpanDetailPane.tsx` is the L2 body; renders
  `src/ui/SpanDetail.tsx` below a header that owns the span identity.
- `src/ui/useKeyboardNav.ts` centralises the keyboard handlers and
  cross-pane navigation state transitions.
- `src/motel.ts` composes and runs the public Effect command tree; `src/cli.ts` exports typed telemetry query leaves and handlers.
- `src/runtime.ts` wires the Effect runtime and OTEL trace + log exporters.
- `src/localServer.ts` starts the local Bun OTLP/query server.
- `src/httpApi.ts` defines the typed Effect HttpApi surface and OpenAPI spec for the local server.
- `src/httpListPolicy.ts` owns pure HTTP list/search parameter decoding, bounds, cursors, and pagination metadata shaping.
- `src/server.ts` runs the local server without the TUI.
- `src/instructions.ts` contains the copied setup instructions for other Effect apps.
- `src/services/TelemetryStore.ts` persists traces and logs in SQLite and exposes indexed queries through writer and read-only service identifiers.
- `src/services/TelemetryQuery.ts` schedules read-only store calls through a bounded queue and a disposable subprocess containing `src/services/telemetryQueryWorker.ts`. Deadlines and cancellation terminate that process to release synchronous SQLite readers; the HTTP server and TUI share this architecture.
- `src/config.ts` is the source of truth for ports and env-driven OTEL settings.
- `web/` is a Vite + React SPA for the browser-based UI (Tailwind CSS, `@effect/atom-react`, `AtomHttpApi`).
- `web/src/api.ts` creates the typed `AtomHttpApi.Service` client from `src/httpApi.ts`.
- `web/src/pages/` contains route pages: TracesPage, TraceDetailPage, LogsPage, AiCallsPage.
- `web/src/components/` contains Waterfall and SpanDetail components.
- The server in `src/localServer.ts` serves `web/dist/` as static files with SPA fallback for non-API routes.

## Tests
- `bun run test` runs the suite. The boundaries worth knowing:
  - End-to-end store and protocol: OTLP payloads ingested into SQLite and queried back.
  - Pure logic: waterfall navigation, filtering, cached loading, HTTP parameter policy, and
    LaunchAgent spec generation.
  - Runtime and lifecycle contracts: query scheduling, retention, startup readiness, daemon and
    LaunchAgent management, HTTP routes, and the CLI command tree.
  - `src/ui/*.repro.test.ts` drive the real TUI under `tuistory` to reproduce regressions, using
    deterministic traces seeded into SQLite by child processes. They are reported as skipped
    when `tuistory` is absent, so a green run with skips does not prove the TUI paths ran.

## Effect Observability Guidance
- Inspect the target repo’s existing Effect runtime and observability wiring before adding anything new.
- Prefer the repo’s existing Effect-native observability APIs if available.
- If `effect/observability` is already the best fit, prefer it over adding `@effect/opentelemetry`.
- Only add new OpenTelemetry SDK packages when the repo already uses them or they are clearly required.
- Merge telemetry into the main runtime once, not per-feature.
- Prefer structured log annotations so fields like `sessionID`, `modelID`, `providerID`, and `tool` are queryable.

## Local OTEL Ports
- Local API / UI base: `http://127.0.0.1:27686`
- OTLP HTTP traces: `http://127.0.0.1:27686/v1/traces`
- OTLP HTTP logs: `http://127.0.0.1:27686/v1/logs`
- Health: `http://127.0.0.1:27686/api/health`

## Env Vars
Integer settings treat blank, non-numeric, and non-positive values as unset. `src/config.ts` resolves the base URL as `MOTEL_OTEL_BASE_URL`, then `MOTEL_OTEL_QUERY_URL`, then `MOTEL_OTEL_COLLECTOR_URL`, then `http://127.0.0.1:27686`. Host and port follow that URL unless set (`src/config.ts` uses port 80 when the URL has no port). The managed daemon in `src/daemon.ts` stops at `MOTEL_OTEL_QUERY_URL` and uses port 27686 when its URL has no port, then writes that listen address into the server's base URL, query URL, host, port, and exporter URLs. The server's database file is `MOTEL_OTEL_DB_PATH`, or `telemetry.sqlite` in the runtime directory, independent of the listen address.
- `MOTEL_OTEL_ENABLED`: defaults to `false`. Blank, `0`, `false`, `no`, and `off` stay off; any other value makes the TUI and CLI export motel's own traces and logs.
- `MOTEL_OTEL_SERVICE_NAME`: defaults to `motel-otel-tui`. A nonblank value is the exporter service name, the CLI default service, and the initial TUI service. Blank keeps the remembered TUI service.
- `MOTEL_OTEL_BASE_URL`: defaults to `http://127.0.0.1:27686`
- `MOTEL_OTEL_QUERY_URL`: base URL fallback when `MOTEL_OTEL_BASE_URL` is unset. The configured query URL is the resolved base URL.
- `MOTEL_OTEL_COLLECTOR_URL`: base URL fallback when both URLs above are unset. The managed daemon leaves it unused.
- `MOTEL_OTEL_HOST`: defaults to the base URL hostname (`127.0.0.1`)
- `MOTEL_OTEL_PORT`: defaults to the base URL port (`27686`; `80` from `src/config.ts` when the URL has no port)
- `MOTEL_OTEL_EXPORTER_URL`: defaults to the base URL plus `v1/traces`
- `MOTEL_OTEL_LOGS_EXPORTER_URL`: defaults to the base URL plus `v1/logs`
- `MOTEL_RUNTIME_DIR`: defaults to `${XDG_STATE_HOME:-~/.local/state}/motel` (default database, daemon log, lock, and instance registry; primarily overridden for isolated tests and custom managed instances)
- `MOTEL_OTEL_DB_PATH`: defaults to `$MOTEL_RUNTIME_DIR/telemetry.sqlite` (one shared DB per machine)
- `MOTEL_URL`: when set, the MCP client uses this base URL instead of the instance registry
- `MOTEL_OTEL_TRACE_LOOKBACK_MINUTES`: defaults to `1440` (24h) for service discovery and store queries that omit a lookback. HTTP list and search routes send their own `lookback` (default 60 minutes, maximum 1440).
- `MOTEL_OTEL_TRACE_LIMIT`: defaults to `100` for the TUI and CLI. HTTP list routes send their own `limit`.
- `MOTEL_OTEL_LOG_LIMIT`: defaults to `80` for TUI service logs, TUI trace logs, and CLI log commands. HTTP log routes send their own `limit`.
- `MOTEL_OTEL_RETENTION_HOURS`: defaults to `168` (7d)
- `MOTEL_OTEL_MAX_DB_SIZE_MB`: defaults to `1024` (active-data target, not a hard file cap)
- `MOTEL_OTEL_RETENTION_TRACE_BATCH`: defaults to `100` completed traces marked per cleanup pass
- `MOTEL_OTEL_RETENTION_LOG_BATCH`: defaults to `5000` logs marked per cleanup pass
- `MOTEL_OTEL_QUERY_CAPACITY`: defaults to `8` outstanding queries per runtime (maximum `64`)
- `MOTEL_OTEL_QUERY_DEADLINE_MS`: defaults to `5000` including queue and startup time (maximum `30000`)
- `MOTEL_OTEL_RETENTION_ROW_BATCH`: defaults to `1000` rows deleted per cleanup pass, split across traces and logs. Bounds row count, not the size of one field.
- `MOTEL_OTEL_RETENTION_INTERVAL_SECONDS`: defaults to `10` after an idle pass. Cleanup that is still making progress waits 100 ms.

## TUI Keys
- `?`: toggle shortcut help
- `j` / `k` or `up` / `down`: move trace or span selection
- `h` / `left`: collapse current span, or step to parent
- `l` / `right`: expand current span, or step to first child
- `ctrl-n` / `ctrl-p`: switch traces while staying in the details area
- `gg` / `home`: jump to the first trace or span
- `G` / `end`: jump to the last trace or span
- `ctrl-u` / `pageup`: page up
- `ctrl-d` / `pagedown`: page down
- `enter`: drill in one level (list → waterfall → span detail)
- `esc`: back out one level
- `tab`: toggle service logs view
- `[` / `]`: switch services
- `s`: cycle sort mode (recent → slowest → errors)
- `t`: cycle theme (motel-default → tokyo-night → catppuccin)
- `/`: enter filter mode.
  - **In the trace list (L0)** the input matches against the root operation name. Composable modifiers:
    - `:error` — restrict to traces with at least one failed span (client-side)
    - `:ai <query>` — FTS5-backed search against LLM prompt/response/tool content (`AI_FTS_KEYS`) across every span in the trace. Tokens are prefix-matched and implicitly AND'd. Debounced 250ms.
    - Modifiers compose: `/ :ai rate limit :error`
  - **In the waterfall (L1/L2)** the input runs a client-side substring match against each span's operation name and tag values. Non-matching spans are dimmed; the filter bar shows the live match count. `enter` commits (dim persists while you navigate); `esc` clears.
- `f`: open attribute filter picker (browse span-attribute keys → values for the current service; `backspace` walks back to keys; `esc` in the trace list clears the active filter)
- `a`: pause or resume auto-refresh
- `r`: refresh now
- `c`: copy setup instructions for another Effect app
- `o`: open selected trace in the browser
- `y`: copy selected trace or span id
- `q`: quit
