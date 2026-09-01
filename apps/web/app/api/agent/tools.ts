import { jsonSchema, tool } from "ai";

import { enrichSpecsWithAI, type EnrichedSpecs } from "../extract-specs/service";
import { rerankProducts, type RerankCandidate } from "../rerank/service";
import { scraperHeaders, scraperUrl } from "../scraper-client";
import { getYouTubeReviewSummary } from "../youtube-review/service";
import type { SummarizedYouTubeReviewResponse } from "../youtube-review/service";
import {
  REVIEW_TIMEOUT_MS,
  SEARCH_TIMEOUT_MS,
  clampSearchLimit,
  isCompareProductsInput,
  isGetReviewSignalsInput,
  isRefineSearchInput,
  isSearchProductsInput,
  isToolErrorResult,
  runWithTimeout,
  toolError,
  type ToolResultCache,
  type UsageBudget,
} from "./guardrails";
import {
  applyHardConstraintsToKeywords,
  buildRerankIntent,
  type RequirementsHandle,
} from "./requirements";
import type { TraceRecorder } from "./trace";
import {
  isRedditSentimentResponse,
  isScrapeApiResponse,
  readErrorMessage,
  safeParseJson,
  type AmazonScrapeResult,
  type RedditSentimentResponse,
} from "./types";

const DEFAULT_SCRAPE_LIMIT = 48;
/** How many products we hand back to the model per search (token control). */
const MAX_PRODUCTS_TO_MODEL = 20;
const MAX_TITLE_CHARS = 120;

/* ------------------------------------------------------------------ */
/* Model-name sanitization (ported from the previous client pipeline)   */
/* ------------------------------------------------------------------ */

const REVIEW_SPEC_STOP_PATTERN =
  /^(?:rtx|gtx|intel|amd|nvidia|geforce|core|ryzen|windows|ssd|ram|ddr\d|wi-?fi|bluetooth|ips|oled|mini-?led|uhd|qhd|fhd|wqxga|\d{2,3}hz|\d+(?:gb|tb)|backlit|rgb|\d{3,4}p)$/i;

const REVIEW_DROP_TOKENS = new Set([
  "amazon", "bundle", "computer", "desktop", "fhd", "gaming", "geforce",
  "inch", "inches", "laptop", "new", "notebook", "pc", "qhd", "screen",
  "series", "wqxga", "with", "for", "the", "and",
]);

export const sanitizeModelName = (title: string): string => {
  const cleaned = title
    .replace(/[[\]()|,:]+/g, " ")
    .replace(/["'`]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const tokens = cleaned.split(" ");
  const kept: string[] = [];

  for (const raw of tokens) {
    const bare = raw.replace(/^[.,]+|[.,]+$/g, "");
    const lower = bare.toLowerCase();
    if (!lower) continue;
    if (REVIEW_SPEC_STOP_PATTERN.test(lower)) break;
    if (REVIEW_DROP_TOKENS.has(lower)) continue;
    if (/^\d+(?:gb|tb)$/i.test(lower)) break;
    if (/^\d{2,3}hz$/i.test(lower)) break;
    if (/^\d{3,4}p$/i.test(lower)) break;
    if (kept.some((k) => k.toLowerCase() === lower)) continue;
    kept.push(bare);
    if (kept.length >= 6) break;
  }

  const result = kept.join(" ").trim();
  return result.slice(0, 150) || title.slice(0, 150);
};

/* ------------------------------------------------------------------ */
/* 75% YouTube / 25% Reddit blend (unchanged weighting)                 */
/* ------------------------------------------------------------------ */

const clampSentimentScore = (value: number): number =>
  Math.max(1, Math.min(10, Math.round(value)));

const hasUsableRedditSignal = (signal: RedditSentimentResponse): boolean =>
  signal.has_signal ||
  Boolean(signal.summary_paragraph?.trim()) ||
  signal.top_complaints.length > 0 ||
  signal.matched_posts >= 2;

const hasUsableYouTubeSignal = (signal: SummarizedYouTubeReviewResponse): boolean =>
  signal.has_signal &&
  Boolean(signal.reviewer_consensus?.trim()) &&
  Boolean(signal.specific_flaw?.trim());

export const computeBlendedSentimentScore = (
  reddit: RedditSentimentResponse | null,
  youtube: SummarizedYouTubeReviewResponse | null,
): number | null => {
  const redditScore =
    reddit && hasUsableRedditSignal(reddit)
      ? clampSentimentScore(reddit.sentiment_score)
      : null;
  const youtubeScore =
    youtube && hasUsableYouTubeSignal(youtube)
      ? clampSentimentScore(youtube.reviewer_sentiment_score ?? 6)
      : null;

  if (youtubeScore !== null && redditScore !== null) {
    // 75% YouTube / 25% Reddit — must stay in sync with the UI blend.
    return clampSentimentScore(youtubeScore * 0.75 + redditScore * 0.25);
  }

  return youtubeScore ?? redditScore;
};

/* ------------------------------------------------------------------ */
/* Session state (one instance per HTTP request)                        */
/* ------------------------------------------------------------------ */

export type AgentSession = {
  /** Every product seen this request (plus products carried in from the client). */
  productsByAsin: Map<string, AmazonScrapeResult>;
  /** Most recent search result set, in ranked order. */
  lastSearch: AmazonScrapeResult[];
  lastKeywords: string | null;
  /** How many searches ran this request. Part of the one-probe bookkeeping. */
  searchCount: number;
  /** True once a search has run — the probe is definitively over. */
  hasSearched: () => boolean;
};

export const createAgentSession = (knownProducts: AmazonScrapeResult[]): AgentSession => {
  const productsByAsin = new Map<string, AmazonScrapeResult>();

  for (const product of knownProducts) {
    productsByAsin.set(product.asin.toUpperCase(), product);
  }

  const session: AgentSession = {
    productsByAsin,
    lastSearch: knownProducts.slice(),
    lastKeywords: null,
    searchCount: 0,
    hasSearched: () => session.searchCount > 0,
  };

  return session;
};

/* ------------------------------------------------------------------ */
/* Compaction helpers                                                   */
/* ------------------------------------------------------------------ */

const compactSpecs = (specs: Record<string, unknown> | null | undefined) => {
  if (!specs || typeof specs !== "object") {
    return undefined;
  }

  const compact: Record<string, string | number | boolean> = {};

  for (const [key, value] of Object.entries(specs)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) compact[key] = trimmed.slice(0, 60);
      continue;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      compact[key] = value;
    }
  }

  return Object.keys(compact).length > 0 ? compact : undefined;
};

const toModelProduct = (product: AmazonScrapeResult) => ({
  asin: product.asin,
  title: product.title.slice(0, MAX_TITLE_CHARS),
  price: product.price,
  specs: compactSpecs({ ...(product.specs ?? {}), ...(product.ai_specs ?? {}) }),
  fit_score: product.ai_score ?? undefined,
  fit_reason: product.ai_reason ?? undefined,
  tradeoff: product.ai_tradeoff ?? undefined,
});

/* ------------------------------------------------------------------ */
/* Scraper calls                                                        */
/* ------------------------------------------------------------------ */

const fetchProducts = async (
  keywords: string,
  limit: number,
  signal: AbortSignal,
): Promise<AmazonScrapeResult[]> => {
  const params = new URLSearchParams({ keywords, limit: String(limit) });
  const response = await fetch(scraperUrl("/scrape", params), {
    cache: "no-store",
    headers: scraperHeaders(),
    signal,
  });
  const payload = await safeParseJson(response);

  if (!response.ok) {
    throw new Error(readErrorMessage(payload, "Scraper API request failed."));
  }

  if (!isScrapeApiResponse(payload)) {
    throw new Error("Scraper API returned an invalid response.");
  }

  return payload.data;
};

const fetchRedditSentiment = async (
  modelName: string,
  signal: AbortSignal,
): Promise<RedditSentimentResponse> => {
  const params = new URLSearchParams({ model_name: modelName });
  const response = await fetch(scraperUrl("/api/verify-sentiment", params), {
    cache: "no-store",
    headers: scraperHeaders(),
    signal,
  });
  const payload = await safeParseJson(response);

  if (!response.ok) {
    throw new Error(readErrorMessage(payload, "Failed to verify Reddit sentiment."));
  }

  if (!isRedditSentimentResponse(payload)) {
    throw new Error("Reddit sentiment API returned an invalid response.");
  }

  return payload;
};

/* ------------------------------------------------------------------ */
/* Product matching for review lookups                                  */
/* ------------------------------------------------------------------ */

const tokenize = (value: string): string[] =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 1);

const matchSessionProduct = (
  session: AgentSession,
  modelName: string,
): AmazonScrapeResult | null => {
  const direct = session.productsByAsin.get(modelName.trim().toUpperCase());
  if (direct) {
    return direct;
  }

  const queryTokens = new Set(tokenize(modelName));
  if (queryTokens.size === 0) {
    return null;
  }

  let best: { product: AmazonScrapeResult; score: number } | null = null;

  for (const product of session.productsByAsin.values()) {
    const titleTokens = new Set(tokenize(product.title));
    let overlap = 0;
    for (const token of queryTokens) {
      if (titleTokens.has(token)) overlap += 1;
    }

    if (overlap > 0 && (!best || overlap > best.score)) {
      best = { product, score: overlap };
    }
  }

  return best && best.score >= 2 ? best.product : null;
};

/* ------------------------------------------------------------------ */
/* Deterministic keyword relaxation for refine_search                   */
/* ------------------------------------------------------------------ */

const relaxKeywords = (previous: string): string => {
  const withoutBudget = previous
    .replace(/\b(?:under|below|less than|around|about|up to)\s*\$?\d[\d,.]*\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  const tokens = (withoutBudget || previous).split(/\s+/).filter(Boolean);
  const relaxed = tokens.length > 4 ? tokens.slice(0, tokens.length - 1) : tokens;

  return relaxed.join(" ").trim() || previous.trim();
};

/* ------------------------------------------------------------------ */
/* Tool definitions                                                     */
/* ------------------------------------------------------------------ */

/**
 * Client-facing progress events. These are written to the UI message stream as
 * custom `data-*` parts so the browser gets full-fidelity records (and live step
 * labels) without spending model tokens on them.
 */
export type AgentEvent =
  | { kind: "activity"; phase: AgentActivityPhase; label: string }
  | { kind: "products"; keywords: string; products: AmazonScrapeResult[] }
  | {
      kind: "review";
      asin: string | null;
      title: string;
      reddit: RedditSentimentResponse | null;
      youtube: SummarizedYouTubeReviewResponse | null;
    };

export type AgentActivityPhase =
  | "thinking"
  | "keywords"
  | "scraping"
  | "reviews"
  | "consulting";

export type AgentEmitter = (event: AgentEvent) => void;

type ToolDeps = {
  /**
   * In-flight open-ended requirement extraction. Awaited inside the tools, which
   * cannot run before the model's first step has finished — by then the parallel
   * extraction has had that whole step to complete.
   */
  requirements: RequirementsHandle;
  /** The user's own recent words: rerank grounding and every fallback path. */
  rawUserText: string;
  session: AgentSession;
  cache: ToolResultCache;
  budget: UsageBudget;
  emit: AgentEmitter;
  /** Per-request observability sink. See `trace.ts`. */
  trace: TraceRecorder;
};

const budgetGuard = (budget: UsageBudget, trace: TraceRecorder) => {
  if (!budget.isExceeded()) {
    return null;
  }

  trace.markBudgetExceeded();

  return toolError(
    "budget_exceeded",
    "This request has exhausted its token budget.",
    "Stop calling tools and answer now with the information you already gathered.",
  );
};

/* ------------------------------------------------------------------ */
/* Tracing helpers                                                      */
/* ------------------------------------------------------------------ */

const MAX_TRACED_ARG_CHARS = 80;

/** Compact, loggable view of the arguments the model supplied. */
const traceArgs = (input: unknown): Record<string, string | number> => {
  if (!input || typeof input !== "object") {
    return {};
  }

  const args: Record<string, string | number> = {};

  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      args[key] = value;
    } else if (typeof value === "string") {
      args[key] = value.slice(0, MAX_TRACED_ARG_CHARS);
    } else if (Array.isArray(value)) {
      args[key] = value
        .filter((item): item is string => typeof item === "string")
        .join("|")
        .slice(0, MAX_TRACED_ARG_CHARS);
    }
  }

  return args;
};

/** Turn a tool result into the ok/error + one-line note the trace records. */
const traceOutcome = (
  result: unknown,
): { ok: boolean; errorCode?: string; errorMessage?: string; note?: string } => {
  if (isToolErrorResult(result)) {
    return {
      ok: false,
      errorCode: result.error.code,
      errorMessage: result.error.message,
    };
  }

  if (!result || typeof result !== "object") {
    return { ok: true };
  }

  const record = result as Record<string, unknown>;

  // refine_search wraps the inner search result — describe that instead.
  if ("result" in record) {
    const inner = traceOutcome(record.result);
    return {
      ...inner,
      note: [
        typeof record.refined_to === "string" ? `→ "${record.refined_to}"` : null,
        inner.note,
      ]
        .filter(Boolean)
        .join(" "),
    };
  }

  if (typeof record.total_found === "number") {
    return { ok: true, note: `${record.total_found} products` };
  }

  if (typeof record.blended_sentiment_score === "number" || "has_signal" in record) {
    const score = record.blended_sentiment_score;
    return {
      ok: true,
      note:
        typeof score === "number"
          ? `blended score ${score}/10`
          : "no review signal",
    };
  }

  if (Array.isArray(record.products)) {
    return { ok: true, note: `${record.products.length} products` };
  }

  return { ok: true };
};

/* ------------------------------------------------------------------ */
/* AI interpretation layer (Phase 2 + 3)                                */
/*                                                                      */
/* The scraper still owns the deterministic half of ranking — budget    */
/* hard cap, ASIN/product-family dedupe, must-have constraint filters,  */
/* accessory rejection. Those are safety and stay in Python.            */
/*                                                                      */
/* What runs here is the judgment half: AI fills spec fields the        */
/* scraper's regexes could not resolve (so new hardware generations do  */
/* not silently produce nulls), then an AI reranker orders the          */
/* survivors against the user's actual stated needs. Both degrade to    */
/* the scraper's own output and never throw.                            */
/* ------------------------------------------------------------------ */

/** Products we bother spending model tokens interpreting. */
const MAX_AI_JUDGED_PRODUCTS = 24;

const toAiSpecs = (enriched: EnrichedSpecs): Record<string, unknown> => {
  const specs: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(enriched)) {
    if (key === "asin" || key === "source") continue;
    if (value !== null && value !== undefined) {
      specs[key] = value;
    }
  }

  return specs;
};

/**
 * Enrich specs, then rerank. Runs outside the search timeout on purpose: both
 * calls self-limit and self-degrade, and stacking them inside the 30s scrape
 * budget would make a slow model look like a scraper failure.
 */
const applyAiJudgment = async (
  products: AmazonScrapeResult[],
  intent: string,
  emit: AgentEmitter,
  trace: TraceRecorder,
): Promise<AmazonScrapeResult[]> => {
  if (products.length === 0) {
    return products;
  }

  const judged = products.slice(0, MAX_AI_JUDGED_PRODUCTS);
  const remainder = products.slice(MAX_AI_JUDGED_PRODUCTS);

  emit({
    kind: "activity",
    phase: "consulting",
    label: `Interpreting specs on ${judged.length} product${judged.length === 1 ? "" : "s"}`,
  });

  const enriched = await enrichSpecsWithAI(
    judged.map((product) => ({
      asin: product.asin,
      title: product.title,
      detail_text: product.detail_text ?? null,
      missing_spec_fields: product.missing_spec_fields ?? null,
      specs: product.specs ?? null,
    })),
  );

  const enrichedByAsin = new Map(
    enriched.map((entry) => [entry.asin.toUpperCase(), entry]),
  );

  /*
   * Degradation signal for the trace. `source` is "regex" only when the AI pass
   * contributed nothing to that product, so zero non-regex entries while the
   * scraper reported gaps means the extractor fell back. Inferred rather than
   * instrumented, so it stays false when regex genuinely covered everything.
   */
  const hadSpecGaps = judged.some(
    (product) => (product.missing_spec_fields ?? []).length > 0,
  );
  if (hadSpecGaps && !enriched.some((entry) => entry.source !== "regex")) {
    trace.markDegraded("specExtraction");
  }

  const withSpecs = judged.map((product) => {
    const match = enrichedByAsin.get(product.asin.toUpperCase());
    return match ? { ...product, ai_specs: toAiSpecs(match) } : product;
  });

  emit({
    kind: "activity",
    phase: "consulting",
    label: "Ranking candidates against your requirements",
  });

  const candidates: RerankCandidate[] = withSpecs.map((product) => ({
    asin: product.asin,
    title: product.title,
    price: product.price,
    specs: compactSpecs({ ...(product.specs ?? {}), ...(product.ai_specs ?? {}) }) ?? null,
  }));

  const ranked = await rerankProducts({ intent, candidates });

  /*
   * `fallbackRanking` is the only path that returns a null score for every
   * entry, so this detects reranker degradation exactly (missing key, model
   * error, timeout, or unusable output).
   */
  if (ranked.length > 1 && ranked.every((entry) => entry.score === null)) {
    trace.markDegraded("rerank");
  }

  const byAsin = new Map(
    withSpecs.map((product) => [product.asin.toUpperCase(), product]),
  );
  const reordered: AmazonScrapeResult[] = [];

  for (const entry of ranked) {
    const product = byAsin.get(entry.asin.toUpperCase());
    if (!product) continue;
    byAsin.delete(entry.asin.toUpperCase());
    reordered.push({
      ...product,
      ai_score: entry.score,
      ai_reason: entry.reason,
      ai_tradeoff: entry.tradeoff,
    });
  }

  // Anything the reranker dropped keeps its original relative order.
  for (const product of withSpecs) {
    if (byAsin.has(product.asin.toUpperCase())) {
      reordered.push(product);
    }
  }

  return [...reordered, ...remainder];
};

export const createAgentTools = ({
  requirements,
  rawUserText,
  session,
  cache,
  budget,
  emit,
  trace,
}: ToolDeps) => {
  /**
   * Wraps a tool body so every invocation lands in the request trace with its
   * duration and outcome. Wrapping the whole body (rather than instrumenting
   * each return path) means guard rejections and cache hits are recorded too.
   */
  const traced = async <T>(
    toolName: string,
    input: unknown,
    run: () => Promise<T>,
  ): Promise<T> => {
    const startedAt = Date.now();

    try {
      const result = await run();
      trace.tool({
        tool: toolName,
        args: traceArgs(input),
        durationMs: Date.now() - startedAt,
        ...traceOutcome(result),
      });
      return result;
    } catch (error) {
      trace.tool({
        tool: toolName,
        args: traceArgs(input),
        durationMs: Date.now() - startedAt,
        ok: false,
        errorCode: "exception",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };

  const runSearch = async (rawKeywords: string, rawLimit: number | undefined) => {
    /*
     * HARD constraints → the search itself. The scraper is the only place a
     * budget cap is actually enforced (110% hard cap in `_extract_budget_window`
     * / `_build_query_profile`), so a hard budget must survive the trip into the
     * keyword string even if the model forgot to phrase it. The model's own
     * keywords always win; this only fills gaps, and only for constraints the
     * scraper genuinely parses.
     */
    const resolved = await requirements.get();
    const keywords = applyHardConstraintsToKeywords(rawKeywords.trim(), resolved);
    const limit = clampSearchLimit(rawLimit, DEFAULT_SCRAPE_LIMIT);
    const cacheKey = cache.key("search_products", { keywords, limit });

    if (cache.has(cacheKey)) {
      return cache.get(cacheKey);
    }

    emit({
      kind: "activity",
      phase: "scraping",
      label: `Searching Amazon for "${keywords}"`,
    });

    const outcome = await runWithTimeout(
      "Amazon product search",
      SEARCH_TIMEOUT_MS,
      (signal) => fetchProducts(keywords, limit, signal),
    );

    if (isToolErrorResult(outcome)) {
      cache.set(cacheKey, outcome);
      emit({
        kind: "activity",
        phase: "consulting",
        label: outcome.error.message,
      });
      return outcome;
    }

    emit({
      kind: "activity",
      phase: "consulting",
      label: `Found ${outcome.length} product${outcome.length === 1 ? "" : "s"}`,
    });

    /*
     * SOFT constraints → the reranker. "Quiet under load", "doesn't look like a
     * gaming laptop", "good Linux support" reach nothing else in the pipeline:
     * they are not searchable Amazon terms and the scraper has no field for
     * them, so ordering is the only place they can be honoured.
     */
    const intent = buildRerankIntent(resolved, rawUserText) || keywords;
    const ranked = await applyAiJudgment(outcome, intent, emit, trace);

    for (const product of ranked) {
      session.productsByAsin.set(product.asin.toUpperCase(), product);
    }
    session.lastSearch = ranked;
    session.lastKeywords = keywords;
    session.searchCount += 1;

    emit({ kind: "products", keywords, products: ranked });

    const result =
      ranked.length === 0
        ? {
            ok: true as const,
            keywords,
            total_found: 0,
            products: [],
            note: "No products matched. Try refine_search with broader or different keywords.",
          }
        : {
            ok: true as const,
            keywords,
            total_found: ranked.length,
            products: ranked.slice(0, MAX_PRODUCTS_TO_MODEL).map(toModelProduct),
          };

    cache.set(cacheKey, result);
    return result;
  };

  return {
    search_products: tool({
      description:
        "Search Amazon.ca for products via the scraper service. Call this once you know what the user wants and at least one constraint (budget or a key spec). Returns a ranked, deduped candidate list.",
      inputSchema: jsonSchema<{ keywords: string; limit?: number }>({
        type: "object",
        properties: {
          keywords: {
            type: "string",
            description:
              "Focused Amazon search string, roughly 4-10 terms. Strip conversational filler. Keep constraints such as 'RTX 5080', 'OLED', '32GB', '16 inch', and budget phrased as 'under $2000'.",
          },
          limit: {
            type: "number",
            description: "Number of listings to scrape. Defaults to 48.",
          },
        },
        required: ["keywords"],
        additionalProperties: false,
      }),
      execute: (input: unknown) =>
        traced("search_products", input, async () => {
          const guard = budgetGuard(budget, trace);
          if (guard) return guard;

          if (!isSearchProductsInput(input)) {
            return toolError(
              "invalid_input",
              "search_products requires { keywords: string, limit?: number }.",
            );
          }

          return runSearch(input.keywords, input.limit);
        }),
    }),

    refine_search: tool({
      description:
        "Re-run the product search with better keywords when the previous search returned nothing useful, too few results, or off-target products. Prefer this over calling search_products again with near-identical keywords.",
      inputSchema: jsonSchema<{
        previous_keywords: string;
        reason: string;
        new_keywords?: string;
      }>({
        type: "object",
        properties: {
          previous_keywords: {
            type: "string",
            description: "The keyword string that produced weak results.",
          },
          reason: {
            type: "string",
            description: "Short explanation of why the previous results were weak.",
          },
          new_keywords: {
            type: "string",
            description:
              "The improved keyword string to try. If omitted, the server relaxes the previous keywords automatically.",
          },
        },
        required: ["previous_keywords", "reason"],
        additionalProperties: false,
      }),
      execute: (input: unknown) =>
        traced("refine_search", input, async () => {
          const guard = budgetGuard(budget, trace);
          if (guard) return guard;

          if (!isRefineSearchInput(input)) {
            return toolError(
              "invalid_input",
              "refine_search requires { previous_keywords: string, reason: string, new_keywords?: string }.",
            );
          }

          const nextKeywords =
            input.new_keywords?.trim() || relaxKeywords(input.previous_keywords);

          emit({
            kind: "activity",
            phase: "keywords",
            label: `Refining search: ${nextKeywords}`,
          });

          const result = await runSearch(nextKeywords, undefined);

          return {
            refined_from: input.previous_keywords.trim(),
            refined_reason: input.reason.trim(),
            refined_to: nextKeywords,
            result,
          };
        }),
    }),

    get_review_signals: tool({
      description:
        "Fetch real-world review signal for one specific product: Reddit owner sentiment plus a summarized YouTube reviewer verdict, combined into a blended sentiment score (75% YouTube / 25% Reddit). Call this for your top picks only. Never call it more than three times per turn.",
      inputSchema: jsonSchema<{ model_name: string }>({
        type: "object",
        properties: {
          model_name: {
            type: "string",
            description:
              "The product model name, e.g. 'Lenovo Legion Pro 7i'. Use the listing title; the server strips spec noise automatically.",
          },
        },
        required: ["model_name"],
        additionalProperties: false,
      }),
      execute: (input: unknown) =>
        traced("get_review_signals", input, async () => {
          const guard = budgetGuard(budget, trace);
          if (guard) return guard;

          if (!isGetReviewSignalsInput(input)) {
            return toolError(
              "invalid_input",
              "get_review_signals requires { model_name: string }.",
            );
          }

          const rawModelName = input.model_name.trim();
          const cacheKey = cache.key("get_review_signals", { model_name: rawModelName });

          if (cache.has(cacheKey)) {
            return cache.get(cacheKey);
          }

          const matchedProduct = matchSessionProduct(session, rawModelName);
          const sanitized = sanitizeModelName(matchedProduct?.title ?? rawModelName);

          emit({
            kind: "activity",
            phase: "reviews",
            label: `Checking Reddit + YouTube reviews for ${sanitized}`,
          });

          const [redditOutcome, youtubeOutcome] = await Promise.all([
            runWithTimeout("Reddit sentiment lookup", REVIEW_TIMEOUT_MS, (signal) =>
              fetchRedditSentiment(sanitized, signal),
            ),
            runWithTimeout("YouTube review lookup", REVIEW_TIMEOUT_MS, async (signal) => {
              const outcome = await getYouTubeReviewSummary(sanitized, { signal });
              if (!outcome.ok) {
                throw new Error(outcome.error);
              }
              return outcome.data;
            }),
          ]);

          const reddit = isToolErrorResult(redditOutcome) ? null : redditOutcome;
          const youtube = isToolErrorResult(youtubeOutcome) ? null : youtubeOutcome;

          const blended = computeBlendedSentimentScore(reddit, youtube);

          // Structured "no signal" response — never an error.
          const result = {
            ok: true as const,
            model_name: sanitized,
            matched_product: matchedProduct
              ? { asin: matchedProduct.asin, title: matchedProduct.title }
              : null,
            has_signal: blended !== null,
            blended_sentiment_score: blended,
            blend_weighting: "75% YouTube / 25% Reddit",
            reddit: reddit
              ? {
                  has_signal: reddit.has_signal,
                  sentiment_score: reddit.sentiment_score,
                  community_verdict: reddit.community_verdict,
                  top_complaints: reddit.top_complaints.slice(0, 3),
                  matched_posts: reddit.matched_posts,
                  summary_paragraph: reddit.summary_paragraph ?? null,
                  top_post_url: reddit.top_post_url ?? null,
                }
              : null,
            reddit_error: isToolErrorResult(redditOutcome) ? redditOutcome.error : null,
            youtube: youtube
              ? {
                  has_signal: youtube.has_signal,
                  reviewer_consensus: youtube.reviewer_consensus ?? null,
                  specific_flaw: youtube.specific_flaw ?? null,
                  reviewer_sentiment_score: youtube.reviewer_sentiment_score ?? null,
                  video_title: youtube.video_title ?? null,
                  video_url: youtube.video_url ?? null,
                  channel_name: youtube.channel_name ?? null,
                }
              : null,
            youtube_error: isToolErrorResult(youtubeOutcome)
              ? youtubeOutcome.error
              : null,
          };

          cache.set(cacheKey, result);

          emit({
            kind: "review",
            asin: matchedProduct?.asin ?? null,
            title: matchedProduct?.title ?? sanitized,
            reddit,
            youtube,
          });

          return result;
        }),
    }),

    compare_products: tool({
      description:
        "Retrieve the full stored records (title, price, structured specs, match flags) for specific ASINs already seen this session, so you can do a detailed head-to-head comparison.",
      inputSchema: jsonSchema<{ asins: string[]; criteria?: string }>({
        type: "object",
        properties: {
          asins: {
            type: "array",
            items: { type: "string" },
            description: "The ASINs to compare. 2-4 works best.",
          },
          criteria: {
            type: "string",
            description:
              "What matters most for this comparison, e.g. 'gaming performance and thermals'.",
          },
        },
        required: ["asins"],
        additionalProperties: false,
      }),
      execute: (input: unknown) =>
        traced("compare_products", input, async () => {
          const guard = budgetGuard(budget, trace);
          if (guard) return guard;

          if (!isCompareProductsInput(input)) {
            return toolError(
              "invalid_input",
              "compare_products requires { asins: string[], criteria?: string }.",
            );
          }

          emit({
            kind: "activity",
            phase: "consulting",
            label: `Comparing ${input.asins.length} product${input.asins.length === 1 ? "" : "s"}`,
          });

          const found: AmazonScrapeResult[] = [];
          const missing: string[] = [];

          for (const rawAsin of input.asins.slice(0, 6)) {
            const product = session.productsByAsin.get(rawAsin.trim().toUpperCase());
            if (product) {
              found.push(product);
            } else {
              missing.push(rawAsin);
            }
          }

          if (found.length === 0) {
            return toolError(
              "no_data",
              "None of those ASINs are in this session.",
              "Run search_products first, then compare ASINs from its results.",
            );
          }

          return {
            ok: true as const,
            criteria: input.criteria?.trim() || null,
            missing_asins: missing,
            products: found.map((product) => ({
              asin: product.asin,
              title: product.title,
              price: product.price,
              specs: compactSpecs(product.specs) ?? null,
              match_flags: product.match_flags ?? null,
              fallback_level: product.fallback_level ?? null,
            })),
          };
        }),
    }),
  };
};

export type AgentTools = ReturnType<typeof createAgentTools>;
