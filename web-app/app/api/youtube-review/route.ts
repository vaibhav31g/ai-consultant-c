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

type SummarizedYouTubeReviewResponse = {
  has_signal: boolean;
  matched_model?: string | null;
  video_title?: string | null;
  video_url?: string | null;
  channel_name?: string | null;
  reviewer_consensus?: string | null;
  specific_flaw?: string | null;
};

type ReviewSummaryFields = {
  reviewer_consensus: string | null;
  specific_flaw: string | null;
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

const normalizeSummaryResponse = (
  backend: BackendYouTubeTranscriptResponse,
  reviewer_consensus: string | null,
  specific_flaw: string | null,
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

  return {
    reviewer_consensus: reviewer_consensus || null,
    specific_flaw: specific_flaw || null,
  };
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

  return {
    reviewer_consensus:
      normalizeSentence(verdictSentence) ??
      `Review coverage for ${modelLabel} is available, but the verdict could not be summarized cleanly.`,
    specific_flaw:
      normalizeSentence(flawSentence) ??
      "No single recurring reviewer complaint stood out from the transcript excerpt.",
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
      "You are a blunt, expert tech analyst.",
      "Return STRICT JSON only.",
      'Use this exact shape: {"reviewer_consensus":"string","specific_flaw":"string"}.',
      "reviewer_consensus must be exactly one sentence and summarize the reviewer's verdict.",
      "specific_flaw must be one short sentence naming the clearest criticism.",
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

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const modelName = searchParams.get("model_name")?.trim();

    if (!modelName) {
      return Response.json(
        { error: "Missing model_name query parameter." },
        { status: 400 },
      );
    }

    const base = SCRAPER_API_BASE_URL.replace(/\/+$/, "");
    const params = new URLSearchParams({ model_name: modelName });
    const backendResponse = await fetch(
      `${base}/api/verify-youtube?${params.toString()}`,
      { cache: "no-store" },
    );
    const backendPayload = await safeParseJson(backendResponse);

    if (!backendResponse.ok) {
      return Response.json(
        {
          error: readErrorMessage(
            backendPayload,
            "Failed to fetch YouTube review transcript.",
          ),
        },
        { status: backendResponse.status },
      );
    }

    if (!isBackendYouTubeTranscriptResponse(backendPayload)) {
      return Response.json(
        { error: "YouTube transcript API returned an invalid response." },
        { status: 502 },
      );
    }

    if (!backendPayload.has_signal || !backendPayload.transcript_text?.trim()) {
      return Response.json(
        normalizeSummaryResponse(backendPayload, null, null),
      );
    }

    if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
      return Response.json(
        { error: "Missing GOOGLE_GENERATIVE_AI_API_KEY." },
        { status: 500 },
      );
    }

    const transcriptExcerpt = backendPayload.transcript_text.trim().slice(0, 14000);
    const modelLabel = backendPayload.matched_model ?? modelName;

    let { reviewer_consensus, specific_flaw } = await generateSummaryFromGemini(
      modelLabel,
      backendPayload.video_title ?? "",
      backendPayload.channel_name ?? "",
      transcriptExcerpt,
    );

    if (!reviewer_consensus || !specific_flaw) {
      const retrySummary = await generateSummaryFromGemini(
        modelLabel,
        backendPayload.video_title ?? "",
        backendPayload.channel_name ?? "",
        transcriptExcerpt,
        true,
      );
      reviewer_consensus = retrySummary.reviewer_consensus;
      specific_flaw = retrySummary.specific_flaw;
    }

    if (!reviewer_consensus || !specific_flaw) {
      const fallback = buildDeterministicFallback(transcriptExcerpt, modelLabel);
      reviewer_consensus = reviewer_consensus ?? fallback.reviewer_consensus;
      specific_flaw = specific_flaw ?? fallback.specific_flaw;
    }

    return Response.json(
      normalizeSummaryResponse(backendPayload, reviewer_consensus, specific_flaw),
    );
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Failed to summarize YouTube review signal.";

    return Response.json({ error: message }, { status: 500 });
  }
}
