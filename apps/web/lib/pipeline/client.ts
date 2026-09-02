import "server-only";

import { readErrorMessage, safeParseJson } from "../http";
import { pipelineHeaders, pipelineUrl } from "./config";
import {
  isRedditSentimentResponse,
  isScrapeApiResponse,
  isYouTubeTranscriptResponse,
  type AmazonScrapeResult,
  type RedditSentimentResponse,
  type YouTubeTranscriptResponse,
} from "./types";

export class PipelineError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "PipelineError";
    this.status = status;
  }
}

type PipelineRequestOptions = {
  signal?: AbortSignal;
};

const getJson = async (path: string, params: URLSearchParams, signal?: AbortSignal) => {
  const response = await fetch(pipelineUrl(path, params), {
    cache: "no-store",
    headers: pipelineHeaders(),
    signal,
  });
  const payload = await safeParseJson(response);
  return { response, payload };
};

/** Ranked, deterministically filtered Amazon.ca candidates. */
export const scrapeProducts = async (
  keywords: string,
  limit: number,
  options: PipelineRequestOptions = {},
): Promise<AmazonScrapeResult[]> => {
  const params = new URLSearchParams({ keywords, limit: String(limit) });
  const { response, payload } = await getJson("/scrape", params, options.signal);

  if (!response.ok) {
    throw new PipelineError(
      readErrorMessage(payload, "Data pipeline scrape request failed."),
      response.status,
    );
  }

  if (!isScrapeApiResponse(payload)) {
    throw new PipelineError("Data pipeline returned an invalid scrape response.", 502);
  }

  return payload.data;
};

/** Reddit owner-sentiment signal for one product name. */
export const getRedditSentiment = async (
  modelName: string,
  options: PipelineRequestOptions = {},
): Promise<RedditSentimentResponse> => {
  const params = new URLSearchParams({ model_name: modelName });
  const { response, payload } = await getJson(
    "/api/verify-sentiment",
    params,
    options.signal,
  );

  if (!response.ok) {
    throw new PipelineError(
      readErrorMessage(payload, "Failed to verify Reddit sentiment."),
      response.status,
    );
  }

  if (!isRedditSentimentResponse(payload)) {
    throw new PipelineError("Reddit sentiment API returned an invalid response.", 502);
  }

  return payload;
};

/** YouTube review transcript for one product name. No LLM work happens here. */
export const getYouTubeTranscript = async (
  modelName: string,
  options: PipelineRequestOptions = {},
): Promise<YouTubeTranscriptResponse> => {
  const params = new URLSearchParams({ model_name: modelName });
  const { response, payload } = await getJson(
    "/api/verify-youtube",
    params,
    options.signal,
  );

  if (!response.ok) {
    throw new PipelineError(
      readErrorMessage(payload, "Failed to fetch YouTube review transcript."),
      response.status,
    );
  }

  if (!isYouTubeTranscriptResponse(payload)) {
    throw new PipelineError("YouTube transcript API returned an invalid response.", 502);
  }

  return payload;
};
