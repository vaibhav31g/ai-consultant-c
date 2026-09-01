/**
 * AI relevance reranking for scraped laptop candidates.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS EXISTS: the deterministic / AI split
 * ---------------------------------------------------------------------------
 * Ranking is two layers, and they are deliberately not the same kind of code.
 *
 * DETERMINISTIC (stays in `services/scraper/main.py`, upstream of this file):
 *   - budget hard cap (reject above 110% of budget)
 *   - ASIN dedupe and product-family dedupe
 *   - explicit must-have constraint filters (OLED / RTX)
 *   - accessory / non-laptop rejection
 * These are *safety*. They are cheap, auditable, and must never be delegated to
 * a model: showing a $2,400 machine to someone with a $900 budget, or listing a
 * laptop sleeve as a laptop, is a bug no amount of model quality excuses.
 *
 * AI-JUDGED (this file):
 *   - relevance *ordering* of whatever survived the deterministic filters, plus
 *     a per-product `reason` and honest `tradeoff`.
 * This replaces hand-tuned numeric scoring (GPU tier weights, budget-zone
 * bonuses, gaming-signal boosts). Those constants encoded a snapshot of today's
 * hardware and went stale on every product generation — a new GPU tier needed a
 * code change to rank correctly. The model is asked to reason about relative
 * capability *from the model names themselves*, so the ordering keeps working
 * as hardware moves without anyone editing a tier table.
 *
 * The contract is: filters can reject, the model can only reorder. A bad model
 * response degrades the ordering; it can never surface an out-of-budget or
 * out-of-constraint product, because those were already gone.
 *
 * ---------------------------------------------------------------------------
 * FAILURE BEHAVIOUR
 * ---------------------------------------------------------------------------
 * `rerankProducts` never throws and never rejects. Model error, timeout, or
 * malformed output all yield the input order unchanged with null scores. It is
 * called from inside an agent tool, where an exception would kill the whole
 * user request; a degraded ordering is always better than a dead turn.
 *
 * Model output is validated with hand-written `isX` guards (repo convention —
 * no zod, no new dependencies), even though a JSON schema was sent: schema
 * adherence is a provider best-effort, not a guarantee.
 */

import { google } from "@ai-sdk/google";
import { generateObject, jsonSchema } from "ai";

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

export type RerankCandidateSpecs = Record<string, string | number | boolean>;

export type RerankCandidate = {
  asin: string;
  title: string;
  price?: string | null;
  specs?: RerankCandidateSpecs | null;
};

export type RerankInput = {
  /**
   * The user's full stated intent in their own words — the conversational
   * requirements, not a slot object. Free-form text; the model does the
   * interpreting.
   */
  intent: string;
  /** Candidates that already survived the deterministic filters. */
  candidates: RerankCandidate[];
};

export type RerankedProduct = {
  asin: string;
  /** 0-100 relevance for THIS user's intent, or null when AI judgment was unavailable. */
  score: number | null;
  /** One short sentence on why it fits this user, or null on degradation. */
  reason: string | null;
  /** The honest downside, or null on degradation. */
  tradeoff: string | null;
  /** 1-based position in the returned ordering. Always present. */
  rank: number;
};

/* ------------------------------------------------------------------ */
/* Tunables                                                            */
/* ------------------------------------------------------------------ */

const RERANK_MODEL = "gemini-2.5-flash";
export const RERANK_TIMEOUT_MS = 25_000;
/** One batched call covers this many candidates. Never loop per product. */
export const MAX_RERANK_CANDIDATES = 30;
const MAX_TITLE_CHARS = 180;
const MAX_INTENT_CHARS = 4_000;
const MAX_SPEC_ENTRIES = 14;
const MAX_SPEC_VALUE_CHARS = 80;
const MAX_REASON_CHARS = 240;

/* ------------------------------------------------------------------ */
/* Model output shape + hand-written guards                            */
/* ------------------------------------------------------------------ */

export type RerankModelItem = {
  asin: string;
  score: number;
  reason: string;
  tradeoff: string;
};

export type RerankModelOutput = {
  rankings: RerankModelItem[];
};

export const isRerankModelItem = (value: unknown): value is RerankModelItem => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const candidate = value as Partial<RerankModelItem>;

  return (
    typeof candidate.asin === "string" &&
    candidate.asin.trim().length > 0 &&
    typeof candidate.score === "number" &&
    Number.isFinite(candidate.score) &&
    typeof candidate.reason === "string" &&
    typeof candidate.tradeoff === "string"
  );
};

export const isRerankModelOutput = (value: unknown): value is RerankModelOutput => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const candidate = value as Partial<RerankModelOutput>;

  return Array.isArray(candidate.rankings) && candidate.rankings.every(isRerankModelItem);
};

export const isRerankCandidate = (value: unknown): value is RerankCandidate => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const candidate = value as Partial<RerankCandidate>;

  if (typeof candidate.asin !== "string" || candidate.asin.trim().length === 0) {
    return false;
  }

  if (typeof candidate.title !== "string") {
    return false;
  }

  if (
    candidate.price !== undefined &&
    candidate.price !== null &&
    typeof candidate.price !== "string"
  ) {
    return false;
  }

  if (candidate.specs !== undefined && candidate.specs !== null) {
    if (typeof candidate.specs !== "object" || Array.isArray(candidate.specs)) {
      return false;
    }

    for (const specValue of Object.values(candidate.specs as Record<string, unknown>)) {
      const kind = typeof specValue;
      if (kind !== "string" && kind !== "number" && kind !== "boolean") {
        return false;
      }
    }
  }

  return true;
};

export const isRerankInput = (value: unknown): value is RerankInput => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const candidate = value as Partial<RerankInput>;

  return (
    typeof candidate.intent === "string" &&
    Array.isArray(candidate.candidates) &&
    candidate.candidates.every(isRerankCandidate)
  );
};

/* ------------------------------------------------------------------ */
/* Normalisation helpers                                               */
/* ------------------------------------------------------------------ */

const clampScore = (score: number): number =>
  Math.max(0, Math.min(100, Math.round(score)));

const trimText = (value: string, max: number): string | null => {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.length > max ? `${trimmed.slice(0, max - 1).trimEnd()}…` : trimmed;
};

const describeSpecs = (specs: RerankCandidateSpecs | null | undefined): string => {
  if (!specs) {
    return "no structured specs";
  }

  const parts: string[] = [];

  for (const [key, value] of Object.entries(specs)) {
    if (parts.length >= MAX_SPEC_ENTRIES) break;
    const text = String(value).trim();
    if (!text) continue;
    parts.push(`${key}: ${text.slice(0, MAX_SPEC_VALUE_CHARS)}`);
  }

  return parts.length > 0 ? parts.join("; ") : "no structured specs";
};

/** Drop duplicate ASINs and cap the batch. Deterministic, order-preserving. */
const prepareCandidates = (candidates: RerankCandidate[]): RerankCandidate[] => {
  const seen = new Set<string>();
  const prepared: RerankCandidate[] = [];

  for (const candidate of candidates) {
    const asin = candidate.asin.trim();
    if (!asin || seen.has(asin)) continue;
    seen.add(asin);
    prepared.push(candidate);
    if (prepared.length >= MAX_RERANK_CANDIDATES) break;
  }

  return prepared;
};

/* ------------------------------------------------------------------ */
/* Degradation path                                                    */
/* ------------------------------------------------------------------ */

/**
 * Input order, unchanged, with null AI fields. Used for every failure mode:
 * missing API key, model error, timeout, malformed or unusable output.
 */
export const fallbackRanking = (candidates: RerankCandidate[]): RerankedProduct[] =>
  candidates.map((candidate, index) => ({
    asin: candidate.asin,
    score: null,
    reason: null,
    tradeoff: null,
    rank: index + 1,
  }));

/**
 * Merge validated model output onto the candidate list.
 *
 * Exported so the degradation path can be exercised without a live model call.
 * Returns `null` when the raw output is unusable, so the caller falls back.
 *
 * - Unknown ASINs in the model output are ignored (the model cannot inject
 *   products; it can only reorder the ones the filters allowed through).
 * - Candidates the model omitted or scored badly-typed keep their relative
 *   input order and are appended after the scored ones with null fields.
 * - Ties break on original input index, so the result is stable.
 */
export const mergeModelRanking = (
  candidates: RerankCandidate[],
  rawOutput: unknown,
): RerankedProduct[] | null => {
  if (!isRerankModelOutput(rawOutput)) {
    return null;
  }

  const byAsin = new Map<string, RerankModelItem>();
  for (const item of rawOutput.rankings) {
    const asin = item.asin.trim();
    if (!asin || byAsin.has(asin)) continue;
    byAsin.set(asin, item);
  }

  const scored: Array<{ product: RerankedProduct; index: number; score: number }> = [];
  const unscored: Array<{ product: RerankedProduct; index: number }> = [];

  candidates.forEach((candidate, index) => {
    const match = byAsin.get(candidate.asin.trim());

    if (!match) {
      unscored.push({
        product: {
          asin: candidate.asin,
          score: null,
          reason: null,
          tradeoff: null,
          rank: 0,
        },
        index,
      });
      return;
    }

    const score = clampScore(match.score);

    scored.push({
      product: {
        asin: candidate.asin,
        score,
        reason: trimText(match.reason, MAX_REASON_CHARS),
        tradeoff: trimText(match.tradeoff, MAX_REASON_CHARS),
        rank: 0,
      },
      index,
      score,
    });
  });

  // The model returned nothing that matches any surviving candidate — that is
  // not a usable ranking, so let the caller degrade instead.
  if (scored.length === 0) {
    return null;
  }

  scored.sort((a, b) => (b.score === a.score ? a.index - b.index : b.score - a.score));
  unscored.sort((a, b) => a.index - b.index);

  return [...scored.map((entry) => entry.product), ...unscored.map((entry) => entry.product)].map(
    (product, position) => ({ ...product, rank: position + 1 }),
  );
};

/* ------------------------------------------------------------------ */
/* Prompt                                                              */
/* ------------------------------------------------------------------ */

const SYSTEM_PROMPT = `You are the relevance judge for a laptop shopping assistant.

Every candidate you are shown has ALREADY passed deterministic safety filters: it is inside the shopper's budget cap, it is a laptop (not an accessory), it satisfies any explicit must-have constraint, and duplicates are removed. Your ONLY job is to order them by how well they serve this specific shopper, and to explain each one honestly.

How to judge hardware:
- Reason about the CPU, GPU, display and storage from the model names and numbers themselves. Read the naming conventions — vendor, generation/series digits, tier suffixes, wattage or memory figures — and infer relative capability from them.
- Do NOT rely on a memorised list of "good" parts. Hardware you have never seen before must still be placed sensibly by reading its name against its siblings in the same list. A newer generation number generally outranks an older one at the same tier; a higher tier within a generation generally outranks a lower one.
- Judge parts RELATIVE TO THE OTHER CANDIDATES and to what this shopper actually said they need. A modest GPU is excellent for a shopper who only writes documents and terrible for one who renders video.
- Specs the shopper never asked about should barely move the score. Do not reward raw numbers for their own sake.
- When specs are missing or unknown for a candidate, do not invent them: score it on what is actually known and say plainly in the tradeoff that the detail is unconfirmed.

Scoring:
- score is 0-100 for THIS shopper's stated intent. Use the range: a genuinely great fit is 85+, a workable compromise sits near 50-70, a poor match is below 40. Do not cluster everything together.

Writing reason and tradeoff:
- reason: ONE short sentence, grounded in this product's actual specs and this shopper's actual words. Name the concrete part or figure that earns its place.
- tradeoff: the honest downside of choosing this one — the weakest spec, the compromise versus cheaper or dearer options in the list, or an unconfirmed detail. Every product has one; never write that there is no downside.
- No marketing language, no filler, no repeating the title back. If two products get near-identical sentences you have not done the work.

Return exactly one entry for every ASIN you were given, using the ASIN strings verbatim.`;

const buildUserPrompt = (intent: unknown, candidates: RerankCandidate[]): string => {
  const statedIntent =
    (typeof intent === "string" ? intent.trim().slice(0, MAX_INTENT_CHARS) : "") ||
    "(no stated requirements)";

  const lines = candidates.map((candidate, index) => {
    const title = candidate.title.trim().slice(0, MAX_TITLE_CHARS) || "(untitled)";
    const price = candidate.price?.trim() || "price unknown";
    return `${index + 1}. ASIN ${candidate.asin} | ${price} | ${title}\n   specs — ${describeSpecs(candidate.specs)}`;
  });

  return `Shopper's stated requirements, in their own words:
"""
${statedIntent}
"""

Candidates (${candidates.length}), in no meaningful order:
${lines.join("\n")}

Rank all ${candidates.length} of them.`;
};

const RERANK_SCHEMA = jsonSchema<unknown>({
  type: "object",
  properties: {
    rankings: {
      type: "array",
      description: "One entry per candidate ASIN, best fit first.",
      items: {
        type: "object",
        properties: {
          asin: {
            type: "string",
            description: "The candidate's ASIN, copied verbatim from the input.",
          },
          score: {
            type: "number",
            description: "0-100 relevance for this shopper's stated intent.",
          },
          reason: {
            type: "string",
            description:
              "One short sentence on why this fits THIS shopper, citing a concrete spec.",
          },
          tradeoff: {
            type: "string",
            description: "The honest downside of choosing this one.",
          },
        },
        required: ["asin", "score", "reason", "tradeoff"],
        additionalProperties: false,
      },
    },
  },
  required: ["rankings"],
  additionalProperties: false,
});

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

/**
 * Reorder deterministically-filtered candidates by AI relevance judgment.
 *
 * ONE batched model call for the whole list — never one call per product.
 * Never throws: any failure returns the input order with null scores.
 */
export async function rerankProducts(input: RerankInput): Promise<RerankedProduct[]> {
  let candidates: RerankCandidate[] = [];

  try {
    if (!input || typeof input !== "object" || !Array.isArray(input.candidates)) {
      return [];
    }

    // Be forgiving about a malformed caller: drop the candidates that fail the
    // guard rather than failing the whole batch.
    candidates = prepareCandidates(input.candidates.filter(isRerankCandidate));

    if (candidates.length === 0) {
      return [];
    }

    // Nothing to judge with — one candidate is already its own ordering.
    if (candidates.length === 1) {
      return fallbackRanking(candidates);
    }

    if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
      return fallbackRanking(candidates);
    }

    const result = await generateObject({
      model: google(RERANK_MODEL),
      schema: RERANK_SCHEMA,
      schemaName: "product_rankings",
      schemaDescription: "Relevance ranking of laptop candidates for one shopper.",
      system: SYSTEM_PROMPT,
      prompt: buildUserPrompt(input.intent, candidates),
      temperature: 0.2,
      maxRetries: 1,
      abortSignal: AbortSignal.timeout(RERANK_TIMEOUT_MS),
    });

    return mergeModelRanking(candidates, result.object) ?? fallbackRanking(candidates);
  } catch {
    // Model error, timeout, abort, provider misconfiguration — degrade, never throw.
    return fallbackRanking(candidates);
  }
}
