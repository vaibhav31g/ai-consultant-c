import { google } from "@ai-sdk/google";
import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  stepCountIs,
  streamText,
  type ModelMessage,
  type UIMessage,
} from "ai";

import {
  MAX_AGENT_STEPS,
  createToolResultCache,
  createUsageBudget,
} from "./guardrails";
import {
  AGENT_SYSTEM_PROMPT,
  buildKnownProductsBlock,
  buildProbeDirectiveBlock,
  buildRequirementsBlock,
} from "./prompt";
import {
  assessProbeState,
  createRequirementsHandle,
  deriveUserRequirements,
  fallbackRequirements,
  recentUserText,
} from "./requirements";
import { createAgentSession, createAgentTools, type AgentEvent } from "./tools";
import { startTrace } from "./trace";
import { isAgentRequestBody } from "./types";

export const maxDuration = 120;

/** How much conversation history we replay into the model. */
const MAX_HISTORY_MESSAGES = 12;

/**
 * Custom data parts emitted alongside the model text so the client can drive its
 * existing loading UI and product state without paying model tokens for it.
 */
type AgentUIMessage = UIMessage<never, { agent: AgentEvent }>;

export async function POST(request: Request) {
  try {
    if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
      return Response.json(
        { error: "Missing GOOGLE_GENERATIVE_AI_API_KEY." },
        { status: 500 },
      );
    }

    const body: unknown = await request.json();

    if (!isAgentRequestBody(body)) {
      return Response.json(
        {
          error:
            "Invalid body. Expected { messages: ChatMessage[], knownProducts?: AmazonScrapeResult[] }.",
        },
        { status: 400 },
      );
    }

    const knownProducts = body.knownProducts ?? [];

    const history = body.messages
      .slice(-MAX_HISTORY_MESSAGES)
      .filter((message) => message.content.trim().length > 0);

    const messages: ModelMessage[] = history.map((message) => ({
      role: message.role,
      content: message.content,
    }));

    if (messages.length === 0) {
      return Response.json({ error: "No usable messages provided." }, { status: 400 });
    }

    /*
     * The one-probe guarantee, recomputed deterministically from history. This
     * is the code half — `prepareStep` below pins the first step to
     * search_products once the probe is spent, so "at most one clarifying
     * question" cannot be talked out of by the model.
     */
    const probe = assessProbeState(history, knownProducts);

    const baseSystem = [
      AGENT_SYSTEM_PROMPT,
      buildKnownProductsBlock(knownProducts),
      buildProbeDirectiveBlock(probe),
    ]
      .filter(Boolean)
      .join("");

    /*
     * Open-ended requirement extraction. Started HERE, not awaited: it runs
     * beside the agent's first model step rather than in front of it, so the
     * user never waits on a serial round-trip. Consumers are the tool layer
     * (which cannot run before the first step finishes, so the value is there
     * by then) and later-step prompt assembly, which only reads it if resolved.
     */
    const requirementsFallback = fallbackRequirements(history);
    const requirements = createRequirementsHandle(
      deriveUserRequirements(history),
      requirementsFallback,
    );

    /* Raw user words: the reranker's grounding text and every fallback path. */
    const rawUserText = recentUserText(history);

    /* In-memory observability; readable at GET /api/debug/trace. */
    const trace = startTrace();

    const stream = createUIMessageStream<AgentUIMessage>({
      execute: ({ writer }) => {
        const session = createAgentSession(knownProducts);
        const cache = createToolResultCache();
        const budget = createUsageBudget();
        const tools = createAgentTools({
          requirements,
          rawUserText,
          session,
          cache,
          budget,
          trace,
          emit: (event) => {
            writer.write({ type: "data-agent", data: event, transient: true });
          },
        });

        const result = streamText({
          model: google("gemini-2.5-flash"),
          temperature: 0.45,
          system: baseSystem,
          messages,
          tools,
          // Hard step ceiling: after this the loop stops and the model's text stands.
          stopWhen: stepCountIs(MAX_AGENT_STEPS),
          prepareStep: ({ stepNumber }) => {
            const isFinalStep = stepNumber >= MAX_AGENT_STEPS - 1;

            // Force a text-only answer on the last allowed step, or once the
            // per-request token budget has been spent.
            if (isFinalStep || budget.isExceeded()) {
              return { activeTools: [], toolChoice: "none" };
            }

            /*
             * Non-blocking read: on step 0 the extraction is usually still in
             * flight and this is null, which is fine — the raw conversation is
             * already in `messages`. From step 1 on it is resolved and the
             * structured block joins the system prompt.
             */
            const resolved = requirements.peek();
            const system = resolved
              ? `${baseSystem}${buildRequirementsBlock(resolved)}`
              : undefined;

            /*
             * THE ONE-PROBE GUARANTEE. The clarifying question is already spent
             * and there is enough signal to search, so the first step is pinned
             * to search_products. The model cannot answer with another question
             * because it is not being allowed to produce text on this step.
             */
            if (stepNumber === 0 && probe.mustSearchNow && !session.hasSearched()) {
              trace.markForcedFirstSearch();
              return {
                ...(system ? { system } : {}),
                toolChoice: { type: "tool" as const, toolName: "search_products" as const },
              };
            }

            return system ? { system } : undefined;
          },
          onStepFinish: ({ usage }) => {
            budget.record(usage);
            trace.step(usage);
          },
          onFinish: () => {
            trace.finish("ok");
          },
          onAbort: () => {
            trace.finish("aborted");
          },
          onError: ({ error }) => {
            console.error("[agent] stream error:", error);
            trace.finish(
              "error",
              error instanceof Error ? error.message : String(error),
            );
          },
        });

        writer.merge(result.toUIMessageStream<AgentUIMessage>({ sendReasoning: false }));
      },
      onError: (error) => {
        const message =
          error instanceof Error ? error.message : "The agent hit an unexpected error.";
        trace.finish("error", message);
        return message;
      },
    });

    return createUIMessageStreamResponse({ stream });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to run the shopping agent.";

    return Response.json({ error: message }, { status: 500 });
  }
}
