/**
 * Agent-route wire types. Pipeline (FastAPI) shapes live in
 * `lib/pipeline/types.ts`. This file is the Next.js conversation contract:
 * transcript + products already on screen, plus AI fields the agent attaches
 * after judgment — which the pipeline never returns.
 */

import {
  isAmazonScrapeResult,
  type AmazonScrapeResult as PipelineProduct,
} from "@/lib/pipeline/types";

export type {
  RedditSentimentResponse,
  ScrapeApiResponse,
} from "@/lib/pipeline/types";
export { isAmazonScrapeResult, isRedditSentimentResponse, isScrapeApiResponse } from "@/lib/pipeline/types";
export { readErrorMessage, safeParseJson } from "@/lib/http";

/** Pipeline listing plus optional AI judgment attached in `tools.ts`. */
export type AmazonScrapeResult = PipelineProduct & {
  ai_specs?: Record<string, unknown> | null;
  ai_score?: number | null;
  ai_reason?: string | null;
  ai_tradeoff?: string | null;
};

export type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

/**
 * Requirements are no longer carried on the wire. The old `systemState` slot
 * object was replaced by open-ended constraints derived server-side from the
 * conversation (`requirements.ts`), so the client sends only what it uniquely
 * knows: the transcript and the products already on screen.
 */
export type AgentRequestBody = {
  messages: ChatMessage[];
  knownProducts?: AmazonScrapeResult[];
};

export const isChatMessage = (value: unknown): value is ChatMessage => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<ChatMessage>;

  return (
    (candidate.role === "user" || candidate.role === "assistant") &&
    typeof candidate.content === "string"
  );
};

export const isAgentRequestBody = (value: unknown): value is AgentRequestBody => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<AgentRequestBody>;

  if (
    !Array.isArray(candidate.messages) ||
    candidate.messages.length === 0 ||
    !candidate.messages.every(isChatMessage)
  ) {
    return false;
  }

  if (
    candidate.knownProducts !== undefined &&
    (!Array.isArray(candidate.knownProducts) ||
      !candidate.knownProducts.every(isAmazonScrapeResult))
  ) {
    return false;
  }

  return true;
};
