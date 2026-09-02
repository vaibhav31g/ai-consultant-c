/**
 * Wire types for the FastAPI data pipeline.
 *
 * These match the Pydantic models in `services/scraper`. They are the only
 * types the Next.js app is allowed to assume about pipeline JSON. AI-enriched
 * fields (ai_specs, ai_score, …) are added later in the agent layer and must
 * not be treated as something the pipeline returns.
 *
 * This file has no env reads and no fetch — the chat UI may import the types
 * and guards. HTTP calls live in `client.ts`, which is server-only.
 */

const isOptionalRecord = (
  value: unknown,
): value is Record<string, unknown> | null | undefined =>
  value === undefined ||
  value === null ||
  (typeof value === "object" && !Array.isArray(value));

const isNullableString = (value: unknown): value is string | null | undefined =>
  value === undefined || value === null || typeof value === "string";

/** One Amazon.ca listing as returned by `GET /scrape`. */
export type AmazonScrapeResult = {
  asin: string;
  title: string;
  price: string;
  url: string;
  specs?: Record<string, unknown> | null;
  match_flags?: Record<string, unknown> | null;
  score_breakdown?: Record<string, unknown> | null;
  fallback_level?: string | null;
  detail_text?: string | null;
  missing_spec_fields?: string[] | null;
  specs_confidence?: number | null;
};

export type ScrapeApiResponse = {
  data: AmazonScrapeResult[];
  debug?: Record<string, unknown> | null;
};

/** `GET /api/verify-sentiment`. */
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

/** `GET /api/verify-youtube`. Raw transcript — summarization happens in Next.js. */
export type YouTubeTranscriptResponse = {
  has_signal: boolean;
  matched_model?: string | null;
  video_id?: string | null;
  video_url?: string | null;
  video_title?: string | null;
  channel_name?: string | null;
  duration_text?: string | null;
  transcript_language?: string | null;
  transcript_text?: string | null;
  debug_code?: string | null;
};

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
    isOptionalRecord(candidate.score_breakdown) &&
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

export const isYouTubeTranscriptResponse = (
  value: unknown,
): value is YouTubeTranscriptResponse => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<YouTubeTranscriptResponse>;

  return (
    typeof candidate.has_signal === "boolean" &&
    isNullableString(candidate.matched_model) &&
    isNullableString(candidate.video_id) &&
    isNullableString(candidate.video_url) &&
    isNullableString(candidate.video_title) &&
    isNullableString(candidate.channel_name) &&
    isNullableString(candidate.duration_text) &&
    isNullableString(candidate.transcript_language) &&
    isNullableString(candidate.transcript_text) &&
    isNullableString(candidate.debug_code)
  );
};
