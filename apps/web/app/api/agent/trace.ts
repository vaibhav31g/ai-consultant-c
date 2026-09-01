/**
 * In-memory request tracing for the agent loop.
 *
 * The interesting failure modes of a tool-calling agent are invisible from the
 * outside: how many steps it took, which tools it called and in what order, how
 * long each one blocked, whether the AI spec-extractor or reranker quietly
 * degraded to their deterministic fallbacks, and what the turn cost in tokens.
 * This records all of that per request so `GET /api/debug/trace` can answer
 * "what did the agent actually do?" without a database.
 *
 * Bounded ring buffer, process-local, dependency-free. Traces are lost on
 * restart and are not shared between serverless instances — that is the
 * accepted trade-off for having zero infrastructure.
 */

/** How many finished requests we keep. Oldest is dropped first. */
export const TRACE_BUFFER_SIZE = 50;

/**
 * Published Gemini 2.5 Flash list prices, USD per 1M tokens, hardcoded as of
 * the last time they were checked. Cost figures in a trace are an ESTIMATE
 * derived from these constants and the SDK's reported token counts — they are
 * not billing data, and they go stale when Google changes prices.
 */
export const COST_PER_1M_INPUT_TOKENS_USD = 0.3;
export const COST_PER_1M_OUTPUT_TOKENS_USD = 2.5;

export type TraceToolCall = {
  /** 1-based order within the request. */
  seq: number;
  tool: string;
  /** Redacted/compacted view of the model's arguments. */
  args: Record<string, string | number>;
  ok: boolean;
  durationMs: number;
  /** Structured error code when the tool returned `{ ok: false }`. */
  errorCode?: string;
  errorMessage?: string;
  /** Short human-readable outcome, e.g. "18 products". */
  note?: string;
};

export type TraceDegradation = {
  /**
   * True when the AI reranker fell back to the scraper's own ordering (missing
   * key, model error, timeout, or unusable output). Detected exactly: the
   * fallback path is the only one that returns a null score for every product.
   */
  rerank: boolean;
  /**
   * True when the AI spec-extractor contributed no values at all despite the
   * scraper reporting missing spec fields. Inferred from the merged `source`
   * markers rather than instrumented inside the service, so it can read as
   * false when regex happened to cover everything.
   */
  specExtraction: boolean;
};

export type TraceUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
};

export type TraceStatus = "running" | "ok" | "error" | "aborted";

export type AgentTrace = {
  id: string;
  startedAt: string;
  status: TraceStatus;
  /** Wall-clock ms from request entry to stream completion. */
  totalMs: number | null;
  /** Model steps completed (each step is one model call plus its tool results). */
  steps: number;
  /** True when the first step was pinned to search_products by the probe rule. */
  forcedFirstSearch: boolean;
  toolCalls: TraceToolCall[];
  usage: TraceUsage;
  degraded: TraceDegradation;
  /** True once the per-request token budget cut tools off. */
  budgetExceeded: boolean;
  error: string | null;
};

/* ------------------------------------------------------------------ */
/* Ring buffer                                                          */
/* ------------------------------------------------------------------ */

/*
 * Held on globalThis, not in a module-level `const`.
 *
 * Next.js bundles each route handler separately, so `/api/agent` and
 * `/api/debug/trace` would otherwise each get their OWN instance of this module
 * and the debug endpoint would report an empty buffer forever. (Observed
 * exactly that before this change.) A global keyed by symbol is the same
 * pattern used for singleton DB clients in Next.
 */
type TraceStore = { buffer: AgentTrace[]; sequence: number };

const STORE_KEY = Symbol.for("ai-consultant.agent-trace-store");

const store: TraceStore = ((globalThis as Record<symbol, unknown>)[STORE_KEY] ??= {
  buffer: [],
  sequence: 0,
}) as TraceStore;

const buffer = store.buffer;

const estimateCostUsd = (inputTokens: number, outputTokens: number): number => {
  const cost =
    (inputTokens / 1_000_000) * COST_PER_1M_INPUT_TOKENS_USD +
    (outputTokens / 1_000_000) * COST_PER_1M_OUTPUT_TOKENS_USD;

  return Math.round(cost * 1_000_000) / 1_000_000;
};

export type TraceRecorder = {
  readonly id: string;
  /** Record one finished tool invocation. */
  tool: (entry: Omit<TraceToolCall, "seq">) => void;
  /** Record a completed model step and its reported usage. */
  step: (usage: {
    inputTokens?: number | undefined;
    outputTokens?: number | undefined;
    totalTokens?: number | undefined;
  } | undefined) => void;
  /** Note that the probe rule pinned step 0 to search_products. */
  markForcedFirstSearch: () => void;
  /** Note that the token budget cut tools off. */
  markBudgetExceeded: () => void;
  /** Note that an AI judgment layer degraded to its deterministic fallback. */
  markDegraded: (layer: keyof TraceDegradation) => void;
  /** Close the trace out. Safe to call more than once; the first call wins. */
  finish: (status: Exclude<TraceStatus, "running">, error?: string) => void;
};

/**
 * Start a trace. The record is pushed into the buffer immediately and mutated
 * in place, so an in-flight request is visible as `status: "running"` rather
 * than appearing only after it completes.
 */
export const startTrace = (): TraceRecorder => {
  store.sequence += 1;
  const startedAtMs = Date.now();

  const trace: AgentTrace = {
    id: `t${startedAtMs.toString(36)}-${store.sequence.toString(36)}`,
    startedAt: new Date(startedAtMs).toISOString(),
    status: "running",
    totalMs: null,
    steps: 0,
    forcedFirstSearch: false,
    toolCalls: [],
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
    },
    degraded: { rerank: false, specExtraction: false },
    budgetExceeded: false,
    error: null,
  };

  buffer.push(trace);
  while (buffer.length > TRACE_BUFFER_SIZE) {
    buffer.shift();
  }

  return {
    id: trace.id,
    tool: (entry) => {
      trace.toolCalls.push({ seq: trace.toolCalls.length + 1, ...entry });
    },
    step: (usage) => {
      trace.steps += 1;

      if (!usage) {
        return;
      }

      const input = Number.isFinite(usage.inputTokens) ? Number(usage.inputTokens) : 0;
      const output = Number.isFinite(usage.outputTokens) ? Number(usage.outputTokens) : 0;
      const total = Number.isFinite(usage.totalTokens)
        ? Number(usage.totalTokens)
        : input + output;

      trace.usage.inputTokens += input;
      trace.usage.outputTokens += output;
      trace.usage.totalTokens += total;
      trace.usage.estimatedCostUsd = estimateCostUsd(
        trace.usage.inputTokens,
        trace.usage.outputTokens,
      );
    },
    markForcedFirstSearch: () => {
      trace.forcedFirstSearch = true;
    },
    markBudgetExceeded: () => {
      trace.budgetExceeded = true;
    },
    markDegraded: (layer) => {
      trace.degraded[layer] = true;
    },
    finish: (status, error) => {
      if (trace.status !== "running") {
        return;
      }
      trace.status = status;
      trace.totalMs = Date.now() - startedAtMs;
      trace.error = error ?? null;
    },
  };
};

/** Newest first. Returns copies, so a reader cannot mutate live traces. */
export const readTraces = (limit: number = TRACE_BUFFER_SIZE): AgentTrace[] =>
  buffer
    .slice(-Math.max(1, Math.min(TRACE_BUFFER_SIZE, Math.trunc(limit))))
    .reverse()
    .map((trace) => ({
      ...trace,
      toolCalls: trace.toolCalls.map((call) => ({ ...call })),
      usage: { ...trace.usage },
      degraded: { ...trace.degraded },
    }));

/** Test/dev helper: drop every recorded trace. */
export const clearTraces = (): void => {
  buffer.length = 0;
};

/* ------------------------------------------------------------------ */
/* Rendering                                                            */
/* ------------------------------------------------------------------ */

export type TraceSummary = {
  requests: number;
  toolCalls: number;
  failedToolCalls: number;
  totalTokens: number;
  estimatedCostUsd: number;
  medianLatencyMs: number | null;
};

export const summarizeTraces = (traces: AgentTrace[]): TraceSummary => {
  const latencies = traces
    .map((trace) => trace.totalMs)
    .filter((value): value is number => typeof value === "number")
    .sort((a, b) => a - b);

  const toolCalls = traces.reduce((sum, trace) => sum + trace.toolCalls.length, 0);
  const failedToolCalls = traces.reduce(
    (sum, trace) => sum + trace.toolCalls.filter((call) => !call.ok).length,
    0,
  );
  const totalTokens = traces.reduce((sum, trace) => sum + trace.usage.totalTokens, 0);
  const cost = traces.reduce((sum, trace) => sum + trace.usage.estimatedCostUsd, 0);

  return {
    requests: traces.length,
    toolCalls,
    failedToolCalls,
    totalTokens,
    estimatedCostUsd: Math.round(cost * 1_000_000) / 1_000_000,
    medianLatencyMs:
      latencies.length === 0 ? null : latencies[Math.floor(latencies.length / 2)],
  };
};

const formatArgs = (args: Record<string, string | number>): string => {
  const entries = Object.entries(args);
  return entries.length === 0
    ? ""
    : ` (${entries.map(([key, value]) => `${key}=${String(value)}`).join(", ")})`;
};

/** Plain-text rendering — this is the view you actually want in a terminal. */
export const renderTracesAsText = (traces: AgentTrace[]): string => {
  const summary = summarizeTraces(traces);
  const lines: string[] = [
    "AGENT TRACE — last " + String(traces.length) + " request(s), newest first",
    `tool calls: ${summary.toolCalls} (${summary.failedToolCalls} failed)  ` +
      `tokens: ${summary.totalTokens}  ` +
      `est. cost: $${summary.estimatedCostUsd.toFixed(6)}  ` +
      `median latency: ${summary.medianLatencyMs === null ? "n/a" : `${summary.medianLatencyMs}ms`}`,
    "cost is an estimate from published Gemini 2.5 Flash list prices, not billing data",
    "",
  ];

  if (traces.length === 0) {
    lines.push("(no requests recorded yet — send a message to /api/agent)");
    return lines.join("\n");
  }

  for (const trace of traces) {
    const degradedLayers = (Object.keys(trace.degraded) as Array<keyof TraceDegradation>)
      .filter((key) => trace.degraded[key])
      .join(", ");

    lines.push(
      `── ${trace.id}  ${trace.startedAt}  [${trace.status}]  ` +
        `${trace.totalMs === null ? "in flight" : `${trace.totalMs}ms`}  ` +
        `steps=${trace.steps}`,
    );
    lines.push(
      `   tokens in/out ${trace.usage.inputTokens}/${trace.usage.outputTokens} ` +
        `(est. $${trace.usage.estimatedCostUsd.toFixed(6)})` +
        (trace.forcedFirstSearch ? "  forced-first-search" : "") +
        (trace.budgetExceeded ? "  BUDGET-EXCEEDED" : "") +
        (degradedLayers ? `  degraded: ${degradedLayers}` : ""),
    );

    if (trace.toolCalls.length === 0) {
      lines.push(
        trace.status === "ok"
          ? "   (no tool calls — answered from the conversation alone)"
          : "   (no tool calls recorded)",
      );
    }

    for (const call of trace.toolCalls) {
      const status = call.ok ? "ok " : "ERR";
      const detail = call.ok
        ? call.note
          ? ` → ${call.note}`
          : ""
        : ` → ${call.errorCode ?? "error"}: ${call.errorMessage ?? "unknown"}`;

      lines.push(
        `   ${String(call.seq).padStart(2, " ")}. ${status} ` +
          `${call.tool}${formatArgs(call.args)} ` +
          `${call.durationMs}ms${detail}`,
      );
    }

    if (trace.error) {
      lines.push(`   error: ${trace.error}`);
    }

    lines.push("");
  }

  return lines.join("\n");
};
