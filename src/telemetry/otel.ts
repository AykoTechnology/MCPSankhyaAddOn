import { context, metrics, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
} from "@opentelemetry/sdk-metrics";
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  SimpleSpanProcessor,
  type SpanExporter,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from "@opentelemetry/sdk-trace";

import { resetInstruments } from "./instruments.js";

export interface OtelConfig {
  /** OTLP/HTTP base URL of the collector. Unset = telemetry stays a no-op. */
  endpoint: string | undefined;
  serviceName: string;
  environment: string;
  /** Fraction of root traces to record (0..1). Children follow their parent. */
  sampleRatio: number;
  metricIntervalMs: number;
}

export interface OtelHandle {
  enabled: boolean;
  /** Exports pending spans and metrics now (tests, graceful shutdown). */
  flush: () => Promise<void>;
  /** Flushes and stops the exporters. Safe to call when disabled. */
  shutdown: () => Promise<void>;
}

export interface OtelOverrides {
  spanExporter?: SpanExporter;
  metricExporter?: PushMetricExporter;
  /** Tests: export spans immediately instead of batching. */
  synchronous?: boolean;
}

const DISABLED: OtelHandle = {
  enabled: false,
  flush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};

/**
 * Starts tracing and metrics when an OTLP endpoint is configured. Exporters carry operational
 * numbers only (see instruments.ts); there is deliberately no `/metrics` endpoint to expose.
 */
export function startOtel(config: OtelConfig, overrides: OtelOverrides = {}): OtelHandle {
  if (!config.endpoint && !overrides.spanExporter && !overrides.metricExporter) return DISABLED;

  const resource = resourceFromAttributes({
    "service.name": config.serviceName,
    "deployment.environment.name": config.environment,
  });
  const base = config.endpoint?.replace(/\/+$/, "");

  const spanExporter =
    overrides.spanExporter ??
    (base ? new OTLPTraceExporter({ url: `${base}/v1/traces` }) : undefined);
  const metricExporter =
    overrides.metricExporter ??
    (base ? new OTLPMetricExporter({ url: `${base}/v1/metrics` }) : undefined);

  const contextManager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(contextManager);

  const tracerProvider = new TracerProvider({
    resource,
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(config.sampleRatio) }),
    spanProcessors: spanExporter
      ? [
          overrides.synchronous
            ? new SimpleSpanProcessor({ exporter: spanExporter })
            : new BatchSpanProcessor({ exporter: spanExporter }),
        ]
      : [],
  });
  trace.setGlobalTracerProvider(tracerProvider);

  const meterProvider = new MeterProvider({
    resource,
    readers: metricExporter
      ? [
          new PeriodicExportingMetricReader({
            exporter: metricExporter,
            exportIntervalMillis: config.metricIntervalMs,
          }),
        ]
      : [],
  });
  metrics.setGlobalMeterProvider(meterProvider);
  resetInstruments();

  return {
    enabled: true,
    async flush() {
      await Promise.allSettled([tracerProvider.forceFlush(), meterProvider.forceFlush()]);
    },
    async shutdown() {
      await Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown()]);
      contextManager.disable();
      trace.disable();
      metrics.disable();
      resetInstruments();
      context.disable();
    },
  };
}
