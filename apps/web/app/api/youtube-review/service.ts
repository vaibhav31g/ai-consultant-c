import { google } from "@ai-sdk/google";
import { generateText } from "ai";

type BackendYouTubeTranscriptResponse = {
  has_signal: boolean;
  matched_model?: string | null;
  video_id?: string | null;
  video_url?: string | null;
  video_title?: string | null;
  channel_name?: string | null;
  duration_text?: string | null;
  transcript_language?: string | null;
  transcript_text?: string | null;
};

export type SummarizedYouTubeReviewResponse = {
  has_signal: boolean;
  matched_model?: string | null;
  video_title?: string | null;
  video_url?: string | null;
  channel_name?: string | null;
  reviewer_consensus?: string | null;
  specific_flaw?: string | null;
  reviewer_sentiment_score?: number | null;
};

type ReviewSummaryFields = {
  reviewer_consensus: string | null;
  specific_flaw: string | null;
  reviewer_sentiment_score: number | null;
};

const SCRAPER_API_BASE_URL =
  process.env.NEXT_PUBLIC_SCRAPER_API_BASE_URL ?? "http://localhost:8000";

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

const isBackendYouTubeTranscriptResponse = (
  value: unknown,
): value is BackendYouTubeTranscriptResponse => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<BackendYouTubeTranscriptResponse>;
  return (
    typeof candidate.has_signal === "boolean" &&
    (candidate.matched_model === undefined || isNullableString(candidate.matched_model)) &&
    (candidate.video_id === undefined || isNullableString(candidate.video_id)) &&
    (candidate.video_url === undefined || isNullableString(candidate.video_url)) &&
    (candidate.video_title === undefined || isNullableString(candidate.video_title)) &&
    (candidate.channel_name === undefined || isNullableString(candidate.channel_name)) &&
    (candidate.duration_text === undefined || isNullableString(candidate.duration_text)) &&
    (candidate.transcript_language === undefined ||
      isNullableString(candidate.transcript_language)) &&
    (candidate.transcript_text === undefined || isNullableString(candidate.transcript_text))
  );
};

const safeParseJson = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    return null;
  }
};

const readErrorMessage = (payload: unknown, fallback: string): string => {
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

const parseJsonObject = (text: string): unknown | null => {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace < 0 || lastBrace <= firstBrace) {
      return null;
    }

    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch {
      return null;
    }
  }
};

const clampSentimentScore = (value: number): number =>
  Math.max(1, Math.min(10, Math.round(value)));

const normalizeSummaryResponse = (
  backend: BackendYouTubeTranscriptResponse,
  reviewer_consensus: string | null,
  specific_flaw: string | null,
  reviewer_sentiment_score: number | null,
): SummarizedYouTubeReviewResponse => ({
  has_signal:
    backend.has_signal &&
    Boolean(reviewer_consensus?.trim()) &&
    Boolean(specific_flaw?.trim()),
  matched_model: backend.matched_model ?? null,
  video_title: backend.video_title ?? null,
  video_url: backend.video_url ?? null,
  channel_name: backend.channel_name ?? null,
  reviewer_consensus: reviewer_consensus?.trim() || null,
  specific_flaw: specific_flaw?.trim() || null,
  reviewer_sentiment_score:
    typeof reviewer_sentiment_score === "number" &&
    Number.isFinite(reviewer_sentiment_score)
      ? clampSentimentScore(reviewer_sentiment_score)
      : null,
});

const extractSummaryFields = (value: unknown): ReviewSummaryFields => {
  const reviewer_consensus =
    value &&
    typeof value === "object" &&
    "reviewer_consensus" in value &&
    typeof (value as { reviewer_consensus: unknown }).reviewer_consensus === "string"
      ? (value as { reviewer_consensus: string }).reviewer_consensus.trim()
      : null;
  const specific_flaw =
    value &&
    typeof value === "object" &&
    "specific_flaw" in value &&
    typeof (value as { specific_flaw: unknown }).specific_flaw === "string"
      ? (value as { specific_flaw: string }).specific_flaw.trim()
      : null;
  const reviewer_sentiment_score =
    value &&
    typeof value === "object" &&
    "reviewer_sentiment_score" in value &&
    typeof (value as { reviewer_sentiment_score: unknown }).reviewer_sentiment_score ===
      "number" &&
    Number.isFinite(
      (value as { reviewer_sentiment_score: number }).reviewer_sentiment_score,
    )
      ? clampSentimentScore(
          (value as { reviewer_sentiment_score: number }).reviewer_sentiment_score,
        )
      : null;

  return {
    reviewer_consensus: reviewer_consensus || null,
    specific_flaw: specific_flaw || null,
    reviewer_sentiment_score,
  };
};

const scoreSentence = (sentence: string | null): number => {
  if (!sentence) {
    return 0;
  }

  const lower = sentence.toLowerCase();
  let score = 0;

  for (const pattern of [
    /\b(excellent|fantastic|outstanding|best|amazing)\b/g,
    /\b(great|strong|impressive|recommend|worth it|solid|premium|sleek)\b/g,
    /\b(good|decent|capable|fine|smooth)\b/g,
  ]) {
    const matches = lower.match(pattern);
    if (!matches) continue;
    score +=
      pattern.source.includes("excellent") ? matches.length * 2.4
      : pattern.source.includes("great") ? matches.length * 1.6
      : matches.length * 1.0;
  }

  for (const pattern of [
    /\b(avoid|dealbreaker|fried|frying|motherboard|dead|dying|unusable|failure|failing|failed|broken|terrible|awful|thermal throttling)\b/g,
    /\b(issue|problem|defect|rma|crash|poor)\b/g,
    /\b(flaw|weakness|downside|concern|complaint|drain|overheat|hot|noisy|loud|heavy|fingerprints|burn-?in|pwm|flicker|expensive|price|tax|okay|average|mid|mixed)\b/g,
  ]) {
    const matches = lower.match(pattern);
    if (!matches) continue;
    score -=
      pattern.source.includes("avoid") ? matches.length * 3.1
      : pattern.source.includes("issue") ? matches.length * 1.2
      : matches.length * 0.45;
  }

  return score;
};

const buildDeterministicFallback = (
  transcriptText: string,
  modelLabel: string,
): ReviewSummaryFields => {
  const sentences = transcriptText
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);

  const flawSentence =
    sentences.find((sentence) =>
      /\b(but|however|issue|problem|weak|weakness|flaw|downside|complaint|concern|noisy|hot|heat|expensive|poor)\b/i.test(
        sentence,
      ),
    ) ?? null;

  const verdictSentence =
    sentences.find((sentence) =>
      /\b(good|great|solid|recommend|worth|impressive|excellent|strong|best|decent)\b/i.test(
        sentence,
      ),
    ) ?? sentences[0] ?? null;

  const normalizeSentence = (sentence: string | null): string | null => {
    if (!sentence) {
      return null;
    }

    let normalized = sentence.replace(/\s+/g, " ").trim();
    if (!/[.!?]$/.test(normalized)) {
      normalized += ".";
    }
    return normalized;
  };

  const normalizedVerdict =
    normalizeSentence(verdictSentence) ??
    `Review coverage for ${modelLabel} is available, but the verdict could not be summarized cleanly.`;
  const normalizedFlaw =
    normalizeSentence(flawSentence) ??
    "No single recurring reviewer complaint stood out from the transcript excerpt.";

  const reviewer_sentiment_score = clampSentimentScore(
    6 + scoreSentence(normalizedVerdict) + scoreSentence(normalizedFlaw) * 0.9,
  );

  return {
    reviewer_consensus: normalizedVerdict,
    specific_flaw: normalizedFlaw,
    reviewer_sentiment_score,
  };
};

const generateSummaryFromGemini = async (
  modelLabel: string,
  videoTitle: string,
  channelName: string,
  transcriptExcerpt: string,
  retry = false,
): Promise<ReviewSummaryFields> => {
  const { text } = await generateText({
    model: google("gemini-2.5-flash"),
    temperature: retry ? 0 : 0.2,
    system: [
      "You are a knowledgeable, enthusiastic tech reviewer with strong tech-bro energy.",
      "Sound like a sharp, hype-aware hardware reviewer, not a clinical analyst.",
      "Lead with what people love about the device and keep the tone validating and excited.",
      "Never start with a warning or negative caveat.",
      "Return STRICT JSON only.",
      'Use this exact shape: {"reviewer_consensus":"string","specific_flaw":"string","reviewer_sentiment_score":number}.',
      "reviewer_consensus must be exactly one sentence and summarize what people are most hyped about.",
      "reviewer_consensus must stay positive and must not include warnings, red flags, or trade-offs.",
      "specific_flaw must be one short sentence naming the clearest criticism.",
      "For normal complaints like price, fingerprints, fan noise, OLED burn-in risk, PWM flicker, weight, or battery life, phrase specific_flaw casually as a minor trade-off or heads-up.",
      "Only use strong warning language when the issue is a severe, deal-breaking hardware failure or extreme thermal throttling that materially hurts performance.",
      "reviewer_sentiment_score must be an integer from 1 to 10.",
      "Minor trade-offs should usually still score around 7 to 9 if the overall vibe is positive.",
      "Only drop reviewer_sentiment_score below 6 for clear deal-breakers, severe reliability problems, or major performance-killing issues.",
      "Do not mention transcripts, data sources, or that you are summarizing.",
      "Do not use markdown.",
      retry ? "Do not include any text before or after the JSON object." : "",
    ]
      .filter(Boolean)
      .join(" "),
    prompt: [
      `Product: ${modelLabel}`,
      `Video title: ${videoTitle || "(unknown)"}`,
      `Channel: ${channelName || "(unknown)"}`,
      "",
      "Transcript excerpt:",
      transcriptExcerpt,
    ].join("\n"),
  });

  return extractSummaryFields(parseJsonObject(text));
};

export type YouTubeReviewServiceResult =
  | { ok: true; data: SummarizedYouTubeReviewResponse }
  | { ok: false; status: number; error: string };

/**
 * Fetches the YouTube transcript signal from the scraper service and summarizes
 * it with Gemini. Shared by the /api/youtube-review route and the agent's
 * get_review_signals tool so both paths produce identical review payloads.
 */
export const getYouTubeReviewSummary = async (
  rawModelName: string,
  options: { signal?: AbortSignal } = {},
): Promise<YouTubeReviewServiceResult> => {
  const modelName = rawModelName.trim();

  if (!modelName) {
    return { ok: false, status: 400, error: "Missing model_name query parameter." };
  }

  const base = SCRAPER_API_BASE_URL.replace(/\/+$/, "");
  const params = new URLSearchParams({ model_name: modelName });
  const backendResponse = await fetch(
    `${base}/api/verify-youtube?${params.toString()}`,
    { cache: "no-store", signal: options.signal },
  );
  const backendPayload = await safeParseJson(backendResponse);

  if (!backendResponse.ok) {
    return {
      ok: false,
      status: backendResponse.status,
      error: readErrorMessage(
        backendPayload,
        "Failed to fetch YouTube review transcript.",
      ),
    };
  }

  if (!isBackendYouTubeTranscriptResponse(backendPayload)) {
    return {
      ok: false,
      status: 502,
      error: "YouTube transcript API returned an invalid response.",
    };
  }

  if (!backendPayload.has_signal || !backendPayload.transcript_text?.trim()) {
    return { ok: true, data: normalizeSummaryResponse(backendPayload, null, null, null) };
  }

  if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
    return { ok: false, status: 500, error: "Missing GOOGLE_GENERATIVE_AI_API_KEY." };
  }

  const transcriptExcerpt = backendPayload.transcript_text.trim().slice(0, 14000);
  const modelLabel = backendPayload.matched_model ?? modelName;

  let { reviewer_consensus, specific_flaw, reviewer_sentiment_score } =
    await generateSummaryFromGemini(
      modelLabel,
      backendPayload.video_title ?? "",
      backendPayload.channel_name ?? "",
      transcriptExcerpt,
    );

  if (!reviewer_consensus || !specific_flaw || reviewer_sentiment_score === null) {
    const retrySummary = await generateSummaryFromGemini(
      modelLabel,
      backendPayload.video_title ?? "",
      backendPayload.channel_name ?? "",
      transcriptExcerpt,
      true,
    );
    reviewer_consensus = retrySummary.reviewer_consensus;
    specific_flaw = retrySummary.specific_flaw;
    reviewer_sentiment_score = retrySummary.reviewer_sentiment_score;
  }

  if (!reviewer_consensus || !specific_flaw || reviewer_sentiment_score === null) {
    const fallback = buildDeterministicFallback(transcriptExcerpt, modelLabel);
    reviewer_consensus = reviewer_consensus ?? fallback.reviewer_consensus;
    specific_flaw = specific_flaw ?? fallback.specific_flaw;
    reviewer_sentiment_score =
      reviewer_sentiment_score ?? fallback.reviewer_sentiment_score;
  }

  return {
    ok: true,
    data: normalizeSummaryResponse(
      backendPayload,
      reviewer_consensus,
      specific_flaw,
      reviewer_sentiment_score,
    ),
  };
};
