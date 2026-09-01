/** Shared wire types for the agent route, validated with hand-written guards. */

export type AmazonScrapeResult = {
  asin: string;
  title: string;
  price: string;
  url: string;
  specs?: Record<string, unknown> | null;
  match_flags?: Record<string, unknown> | null;
  fallback_level?: string | null;
  /* Phase 2: raw detail evidence + regex coverage signals from the scraper. */
  detail_text?: string | null;
  missing_spec_fields?: string[] | null;
  specs_confidence?: number | null;
  /* Phase 2/3: AI-interpreted specs and AI relevance judgment, attached in tools.ts. */
  ai_specs?: Record<string, unknown> | null;
  ai_score?: number | null;
  ai_reason?: string | null;
  ai_tradeoff?: string | null;
};

export type ScrapeApiResponse = {
  data: AmazonScrapeResult[];
};

export type RedditSentimentResponse = {
  top_complaints: string[];
  community_verdict: string;
  sentiment_score: number;
  has_signal: boolean;
  matched_posts: number;
  summary_paragraph?: string | null;
  matched_model?: string | null;
  matched_subreddits?: string[];
  top_post_url?: string | null;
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

const isOptionalRecord = (value: unknown): value is Record<string, unknown> | null | undefined =>
  value === undefined || value === null || (typeof value === "object" && !Array.isArray(value));

export const isAmazonScrapeResult = (value: unknown): value is AmazonScrapeResult => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<AmazonScrapeResult>;

  return (
    typeof candidate.asin === "string" &&
    typeof candidate.title === "string" &&
    typeof candidate.price === "string" &&
    typeof candidate.url === "string" &&
    isOptionalRecord(candidate.specs) &&
    isOptionalRecord(candidate.match_flags) &&
    (candidate.fallback_level === undefined ||
      candidate.fallback_level === null ||
      typeof candidate.fallback_level === "string")
  );
};

export const isScrapeApiResponse = (value: unknown): value is ScrapeApiResponse => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<ScrapeApiResponse>;

  return Array.isArray(candidate.data) && candidate.data.every(isAmazonScrapeResult);
};

export const isRedditSentimentResponse = (
  value: unknown,
): value is RedditSentimentResponse => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<RedditSentimentResponse>;

  return (
    Array.isArray(candidate.top_complaints) &&
    candidate.top_complaints.every((item) => typeof item === "string") &&
    typeof candidate.community_verdict === "string" &&
    typeof candidate.sentiment_score === "number" &&
    Number.isFinite(candidate.sentiment_score) &&
    typeof candidate.has_signal === "boolean" &&
    typeof candidate.matched_posts === "number" &&
    Number.isFinite(candidate.matched_posts)
  );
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

export const safeParseJson = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    return null;
  }
};

export const readErrorMessage = (payload: unknown, fallback: string): string => {
  if (
    payload &&
    typeof payload === "object" &&
    "error" in payload &&
    typeof (payload as { error: unknown }).error === "string"
  ) {
    return (payload as { error: string }).error;
  }

  if (
    payload &&
    typeof payload === "object" &&
    "detail" in payload &&
    typeof (payload as { detail: unknown }).detail === "string"
  ) {
    return (payload as { detail: string }).detail;
  }

  return fallback;
};
