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
  buildSystemStateBlock,
} from "./prompt";
import { createAgentSession, createAgentTools, type AgentEvent } from "./tools";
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
            "Invalid body. Expected { messages: ChatMessage[], systemState?: object, knownProducts?: AmazonScrapeResult[] }.",
        },
        { status: 400 },
      );
    }

    const knownProducts = body.knownProducts ?? [];

    const system = [
      AGENT_SYSTEM_PROMPT,
      buildSystemStateBlock(body.systemState),
      buildKnownProductsBlock(knownProducts),
    ]
      .filter(Boolean)
      .join("");

    const messages: ModelMessage[] = body.messages
      .slice(-MAX_HISTORY_MESSAGES)
      .filter((message) => message.content.trim().length > 0)
      .map((message) => ({ role: message.role, content: message.content }));

    if (messages.length === 0) {
      return Response.json({ error: "No usable messages provided." }, { status: 400 });
    }

    /*
     * The reranker judges candidates against what the user actually said, in
     * their own words — not a rebuilt slot summary. Recent user turns carry the
     * requirements ("quiet", "runs Solidworks", "lasts a lecture day") that a
     * fixed schema would have dropped.
     */
    const userIntent = messages
      .filter((message) => message.role === "user")
      .slice(-4)
      .map((message) =>
        typeof message.content === "string" ? message.content : "",
      )
      .filter(Boolean)
      .join("\n");

    const stream = createUIMessageStream<AgentUIMessage>({
      execute: ({ writer }) => {
        const session = createAgentSession(knownProducts);
        const cache = createToolResultCache();
        const budget = createUsageBudget();
        const tools = createAgentTools({
          userIntent,
          session,
          cache,
          budget,
          emit: (event) => {
            writer.write({ type: "data-agent", data: event, transient: true });
          },
        });

        const result = streamText({
          model: google("gemini-2.5-flash"),
          temperature: 0.45,
          system,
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

            return undefined;
          },
          onStepFinish: ({ usage }) => {
            budget.record(usage);
          },
          onError: ({ error }) => {
            console.error("[agent] stream error:", error);
          },
        });

        writer.merge(result.toUIMessageStream<AgentUIMessage>({ sendReasoning: false }));
      },
      onError: (error) =>
        error instanceof Error ? error.message : "The agent hit an unexpected error.",
    });

    return createUIMessageStreamResponse({ stream });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to run the shopping agent.";

    return Response.json({ error: message }, { status: 500 });
  }
}
