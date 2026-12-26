import * as NodeSdk from "@effect/opentelemetry/NodeSdk"
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs"
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace"
import { Layer, ManagedRuntime } from "effect"
import { config } from "./config.js"
import { TelemetryStoreLive } from "./services/TelemetryStore.js"

import { TelemetryQueryLive } from "./services/TelemetryQuery.js"

const telemetryLayer = NodeSdk.layer(() => ({
	spanProcessor: new SimpleSpanProcessor({
		exporter: new OTLPTraceExporter({
			url: config.otel.exporterUrl,
		}),
	}),
	logRecordProcessor: new SimpleLogRecordProcessor({
		exporter: new OTLPLogExporter({
			url: config.otel.logsExporterUrl,
		}),
	}),
	loggerMergeWithExisting: false,
	resource: {
		serviceName: config.otel.serviceName,
		attributes: {
			"deployment.environment.name": "local",
			"service.instance.id": "motel.local",
		},
	},
}))

// TUI-side runtime is readonly — a daemon/worker writer owns the DB
// lock while ingests are in flight, and trying to grab the write lock
// for schema init on startup causes "database is locked" on bun dev.
const QueryRuntimeLive = config.otel.enabled ? Layer.mergeAll(TelemetryQueryLive, telemetryLayer) : TelemetryQueryLive

export const queryRuntime = ManagedRuntime.make(QueryRuntimeLive)
// `storeRuntime` is the full writer runtime, exposed for the telemetry
// test suite (and any future tooling that needs the ingest side). The
// TUI itself only consumes `queryRuntime`, which is readonly.
export const storeRuntime = ManagedRuntime.make(TelemetryStoreLive)
