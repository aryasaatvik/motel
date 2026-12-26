---
packages:
  "@aryasaatvik/motel": minor
---

## Keep one listener and keep it responsive

- A second server can no longer bind an address that is already in use and take over its exports without an error. It fails to start instead.
- `motel start` launches a server only when nothing listens on the port. It returns a healthy server as it is, where it used to restart one that runs as the macOS service, and it reports a server that accepts connections without answering as unresponsive and leaves it alone.
- `motel start` refuses to open a database that another managed server on a different port is writing.
- `motel service install` stops a detached server before the service takes over its port, and reports success only when the service itself is answering. It installs nothing while a server it cannot identify holds the port.
- The macOS service runs at normal priority instead of as a throttled background job. Run `motel service install --replace` once to update an installed service. Until then `motel start` keeps using the running server, and `motel stop` and `motel restart` refuse.
- Commits rarely run a write-ahead log checkpoint themselves. On a 4 GB store at its size limit, the 95th percentile for writing 20 spans fell from about 195 ms to under 90 ms.

## Require Effect 4.2 and OpenTelemetry 3

New installs of earlier versions fail with a missing `@opentelemetry/sdk-trace` module, because current `@effect/opentelemetry` releases need OpenTelemetry 3. Motel now depends on those versions directly.
