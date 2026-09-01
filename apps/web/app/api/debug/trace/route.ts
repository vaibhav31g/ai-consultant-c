import {
  COST_PER_1M_INPUT_TOKENS_USD,
  COST_PER_1M_OUTPUT_TOKENS_USD,
  TRACE_BUFFER_SIZE,
  readTraces,
  renderTracesAsText,
  summarizeTraces,
} from "../../agent/trace";

/**
 * Read-only view of the agent's in-memory trace ring buffer.
 *
 *   GET /api/debug/trace              JSON, newest request first
 *   GET /api/debug/trace?format=text  plain text, the terminal-friendly view
 *   GET /api/debug/trace?limit=5      only the most recent N requests
 *
 * Availability: open in development, hidden in production unless
 * `ENABLE_AGENT_TRACE` is truthy. It exposes user search keywords and token
 * spend, so it must not be reachable by default on a deployed instance.
 */

export const dynamic = "force-dynamic";

const TRACE_FLAG_VALUES = new Set(["1", "true", "yes", "on"]);

const isTraceEnabled = (): boolean => {
  const flag = process.env.ENABLE_AGENT_TRACE?.trim().toLowerCase();

  if (flag !== undefined && flag.length > 0) {
    return TRACE_FLAG_VALUES.has(flag);
  }

  return process.env.NODE_ENV !== "production";
};

export async function GET(request: Request) {
  if (!isTraceEnabled()) {
    // 404, not 403: in production this endpoint should not appear to exist.
    return Response.json({ error: "Not found." }, { status: 404 });
  }

  const url = new URL(request.url);
  const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const limit = Number.isFinite(rawLimit) ? rawLimit : TRACE_BUFFER_SIZE;

  const traces = readTraces(limit);

  if (url.searchParams.get("format") === "text") {
    return new Response(renderTracesAsText(traces), {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  return Response.json(
    {
      buffer_size: TRACE_BUFFER_SIZE,
      cost_model: {
        note: "Estimate only. Published Gemini 2.5 Flash list prices, USD per 1M tokens. Not billing data.",
        input_per_1m_usd: COST_PER_1M_INPUT_TOKENS_USD,
        output_per_1m_usd: COST_PER_1M_OUTPUT_TOKENS_USD,
      },
      summary: summarizeTraces(traces),
      traces,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
