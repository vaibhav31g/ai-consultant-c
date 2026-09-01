/**
 * Open-ended user requirements for the shopping agent.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS REPLACED `SystemState`
 * ---------------------------------------------------------------------------
 * The original design carried a fixed slot object (budget / screen / ram / gpu /
 * cpu / size / storage / os / brand / productType / useCase / extras). Anything
 * a shopper said that did not fit one of those keys was silently dropped:
 * "quiet under load", "runs Solidworks", "survives a full lecture day",
 * "doesn't look like a gaming laptop", "good Linux support". Those are exactly
 * the requirements that decide whether a recommendation is right.
 *
 * The replacement has NO fixed key list. The model names each constraint itself
 * (`label`), states it in the shopper's own terms (`value`), and marks whether
 * it is a deal-breaker or a preference (`importance`). New kinds of requirement
 * need no code change.
 *
 * ---------------------------------------------------------------------------
 * WHERE CONSTRAINTS GO (hard vs soft routing)
 * ---------------------------------------------------------------------------
 * HARD constraints shape the SEARCH. `applyHardConstraintsToKeywords` folds them
 * into the keyword string handed to the scraper — but only for the few things
 * `services/scraper/main.py:_build_query_profile` genuinely enforces: the budget
 * window (`_extract_budget_window` → 110% hard cap), the OLED must-have, the RTX
 * must-have, and laptop product-type detection. Everything else would just be
 * noise in an Amazon query, so it is deliberately not injected there.
 *
 * SOFT constraints shape the ORDERING. `buildRerankIntent` turns the full
 * requirement set into a prioritized free-form brief for
 * `api/rerank/service.ts:rerankProducts`, which previously received the last few
 * raw user turns. The rerank signature is unchanged — `intent` is still
 * free-form text, because the reranker's whole point is that it interprets
 * language rather than reading a schema.
 *
 * ---------------------------------------------------------------------------
 * FAILURE BEHAVIOUR
 * ---------------------------------------------------------------------------
 * `deriveUserRequirements` never throws and never rejects. Missing API key,
 * model error, timeout or malformed output all yield a fallback whose summary is
 * the raw recent conversation text — i.e. exactly the behaviour that existed
 * before this module, so a dead model degrades the routing instead of the turn.
 *
 * Model output is validated with hand-written `isX` guards (repo convention —
 * no zod, no new dependencies) even though a JSON schema was sent.
 */

import { google } from "@ai-sdk/google";
import { generateObject, jsonSchema } from "ai";

import type { AmazonScrapeResult, ChatMessage } from "./types";

/* ------------------------------------------------------------------ */
/* The constraint model                                                */
/* ------------------------------------------------------------------ */

export type ConstraintImportance = "hard" | "soft";

export type UserConstraint = {
  /** What dimension this is about, named by the model. e.g. "fan noise". */
  label: string;
  /** What the shopper requires on that dimension, in their terms. */
  value: string;
  /** "hard" = deal-breaker, "soft" = preference used for ordering. */
  importance: ConstraintImportance;
  /** 0-1: how sure we are the shopper actually said or meant this. */
  confidence?: number;
};

export type UserRequirements = {
  constraints: UserConstraint[];
  /** One-paragraph restatement of what this shopper is after. */
  summary: string;
};

export const isConstraintImportance = (value: unknown): value is ConstraintImportance =>
  value === "hard" || value === "soft";

export const isUserConstraint = (value: unknown): value is UserConstraint => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const candidate = value as Partial<UserConstraint>;

  return (
    typeof candidate.label === "string" &&
    candidate.label.trim().length > 0 &&
    typeof candidate.value === "string" &&
    candidate.value.trim().length > 0 &&
    isConstraintImportance(candidate.importance) &&
    (candidate.confidence === undefined ||
      (typeof candidate.confidence === "number" && Number.isFinite(candidate.confidence)))
  );
};

export const isUserRequirements = (value: unknown): value is UserRequirements => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const candidate = value as Partial<UserRequirements>;

  return (
    typeof candidate.summary === "string" &&
    Array.isArray(candidate.constraints) &&
    candidate.constraints.every(isUserConstraint)
  );
};

/* ------------------------------------------------------------------ */
/* Tunables                                                            */
/* ------------------------------------------------------------------ */

const REQUIREMENTS_MODEL = "gemini-2.5-flash";
/** Deliberately short: this runs beside the agent's first step, never after it. */
export const REQUIREMENTS_TIMEOUT_MS = 12_000;
/** How much conversation the extractor reads. */
const MAX_EXTRACTION_MESSAGES = 12;
const MAX_TRANSCRIPT_CHARS = 6_000;
export const MAX_CONSTRAINTS = 12;
const MAX_LABEL_CHARS = 60;
const MAX_VALUE_CHARS = 160;
const MAX_SUMMARY_CHARS = 600;
/** Constraints below this are treated as guesses and are never used for routing. */
export const MIN_ROUTING_CONFIDENCE = 0.5;

/* ------------------------------------------------------------------ */
/* Normalisation                                                       */
/* ------------------------------------------------------------------ */

const trimTo = (value: string, max: number): string => {
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1).trimEnd()}…` : trimmed;
};

const clampConfidence = (value: number | undefined): number | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(0, Math.min(1, value));
};

/** Dedupe by label, cap the list, and normalise text. Order-preserving. */
const normalizeConstraints = (constraints: UserConstraint[]): UserConstraint[] => {
  const seen = new Set<string>();
  const cleaned: UserConstraint[] = [];

  for (const constraint of constraints) {
    const label = trimTo(constraint.label, MAX_LABEL_CHARS);
    const value = trimTo(constraint.value, MAX_VALUE_CHARS);
    if (!label || !value) continue;

    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const confidence = clampConfidence(constraint.confidence);

    cleaned.push(
      confidence === undefined
        ? { label, value, importance: constraint.importance }
        : { label, value, importance: constraint.importance, confidence },
    );

    if (cleaned.length >= MAX_CONSTRAINTS) break;
  }

  return cleaned;
};

/** Constraints confident enough to actually route on. */
const routable = (
  requirements: UserRequirements,
  importance: ConstraintImportance,
): UserConstraint[] =>
  requirements.constraints.filter(
    (constraint) =>
      constraint.importance === importance &&
      (constraint.confidence ?? 1) >= MIN_ROUTING_CONFIDENCE,
  );

export const hardConstraints = (requirements: UserRequirements): UserConstraint[] =>
  routable(requirements, "hard");

export const softConstraints = (requirements: UserRequirements): UserConstraint[] =>
  routable(requirements, "soft");

/* ------------------------------------------------------------------ */
/* Conversation text                                                   */
/* ------------------------------------------------------------------ */

export const recentUserText = (messages: ChatMessage[], turns = 4): string =>
  messages
    .filter((message) => message.role === "user")
    .slice(-turns)
    .map((message) => message.content.trim())
    .filter(Boolean)
    .join("\n");

const buildTranscript = (messages: ChatMessage[]): string =>
  messages
    .slice(-MAX_EXTRACTION_MESSAGES)
    .map((message) => `${message.role === "user" ? "Shopper" : "Consultant"}: ${message.content.trim()}`)
    .filter((line) => line.trim().length > 0)
    .join("\n")
    .slice(-MAX_TRANSCRIPT_CHARS);

/* ------------------------------------------------------------------ */
/* Degradation path                                                    */
/* ------------------------------------------------------------------ */

/**
 * What every failure mode returns: no structured constraints, and the shopper's
 * own recent words as the summary. Downstream consumers fall back to raw
 * conversation text, which is what they used before this module existed.
 */
export const fallbackRequirements = (messages: ChatMessage[]): UserRequirements => ({
  constraints: [],
  summary: trimTo(recentUserText(messages), MAX_SUMMARY_CHARS),
});

/* ------------------------------------------------------------------ */
/* Extraction                                                          */
/* ------------------------------------------------------------------ */

const SYSTEM_PROMPT = `You extract a shopper's requirements from a laptop-shopping conversation.

There is NO fixed list of fields. You name each constraint yourself. If the shopper cares about it, it becomes a constraint — fan noise, a specific application they must run, battery lasting a full day of classes, looking professional rather than gamer-ish, Linux driver support, weight in a backpack, a port they need, a brand they refuse. Do not force what they said into hardware categories, and do not drop something because it has no obvious spec equivalent.

For each constraint:
- label: a short noun phrase naming the dimension, e.g. "budget", "fan noise", "Solidworks performance", "battery life", "aesthetic".
- value: what they actually require on that dimension, in their own terms, e.g. "must stay quiet under sustained load", "under $1500 CAD", "should not look like a gaming laptop".
- importance: "hard" if it is a deal-breaker they stated as a requirement (a budget cap, a must-have spec or port, an OS they must run, an application they must be able to use). "soft" if it is a preference, a lean, or a nice-to-have. When in doubt, use "soft" — a wrongly-hard constraint throws away good products.
- confidence: 0-1, how sure you are the shopper actually said or meant this. Something stated outright is near 1.0. Something you inferred from their use case is 0.4-0.6. Never above 0.5 for anything they did not raise themselves.

Rules:
- Extract ONLY what is supported by the conversation. Never invent a budget, a spec, or a preference the shopper never expressed.
- If the shopper explicitly said they have no preference on something, do not record a constraint for it.
- Keep budgets phrased with their number and currency intact, e.g. "around $2000", "under 1500 CAD".
- summary: one short paragraph describing who this shopper is and what they need, written so someone ranking products could use it directly. If almost nothing is known, say so plainly.
- At most ${MAX_CONSTRAINTS} constraints. Merge near-duplicates.`;

const REQUIREMENTS_SCHEMA = jsonSchema<unknown>({
  type: "object",
  properties: {
    summary: {
      type: "string",
      description:
        "One short paragraph describing this shopper and what they need. Plainly say so if little is known.",
    },
    constraints: {
      type: "array",
      description: "Every requirement the shopper expressed. No fixed field list.",
      items: {
        type: "object",
        properties: {
          label: {
            type: "string",
            description: 'Short noun phrase naming the dimension, e.g. "fan noise".',
          },
          value: {
            type: "string",
            description: "What the shopper requires on that dimension, in their own terms.",
          },
          importance: {
            type: "string",
            enum: ["hard", "soft"],
            description: '"hard" for a stated deal-breaker, "soft" for a preference.',
          },
          confidence: {
            type: "number",
            description: "0-1: how sure you are the shopper actually said or meant this.",
          },
        },
        required: ["label", "value", "importance", "confidence"],
        additionalProperties: false,
      },
    },
  },
  required: ["summary", "constraints"],
  additionalProperties: false,
});

/**
 * Derive open-ended requirements from the conversation.
 *
 * ONE batched call for the whole conversation — never one call per turn or per
 * constraint. Never throws: any failure returns `fallbackRequirements`.
 */
export async function deriveUserRequirements(
  messages: ChatMessage[],
): Promise<UserRequirements> {
  try {
    const transcript = buildTranscript(messages);

    if (!transcript.trim()) {
      return fallbackRequirements(messages);
    }

    if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
      return fallbackRequirements(messages);
    }

    const result = await generateObject({
      model: google(REQUIREMENTS_MODEL),
      schema: REQUIREMENTS_SCHEMA,
      schemaName: "user_requirements",
      schemaDescription: "Open-ended requirements extracted from a shopping conversation.",
      system: SYSTEM_PROMPT,
      prompt: `Conversation so far:\n"""\n${transcript}\n"""\n\nExtract this shopper's requirements.`,
      temperature: 0,
      maxRetries: 1,
      abortSignal: AbortSignal.timeout(REQUIREMENTS_TIMEOUT_MS),
    });

    if (!isUserRequirements(result.object)) {
      return fallbackRequirements(messages);
    }

    const constraints = normalizeConstraints(result.object.constraints);
    const summary =
      trimTo(result.object.summary, MAX_SUMMARY_CHARS) ||
      trimTo(recentUserText(messages), MAX_SUMMARY_CHARS);

    return { constraints, summary };
  } catch {
    // Model error, timeout, abort, provider misconfiguration — degrade, never throw.
    return fallbackRequirements(messages);
  }
}

/* ------------------------------------------------------------------ */
/* Non-blocking handle                                                 */
/* ------------------------------------------------------------------ */

export type RequirementsHandle = {
  /** The resolved requirements, or null while the extraction is still running. */
  peek: () => UserRequirements | null;
  /** Await the extraction. Never rejects. */
  get: () => Promise<UserRequirements>;
};

/**
 * Wraps the in-flight extraction so prompt assembly can read it without blocking
 * (`peek`) while the tool layer, which runs strictly later, can await it (`get`).
 */
export const createRequirementsHandle = (
  pending: Promise<UserRequirements>,
  fallback: UserRequirements,
): RequirementsHandle => {
  let settled: UserRequirements | null = null;

  const tracked = pending
    .then((value) => {
      settled = value;
      return value;
    })
    .catch(() => {
      settled = fallback;
      return fallback;
    });

  return {
    peek: () => settled,
    get: () => tracked,
  };
};

/* ------------------------------------------------------------------ */
/* Routing: SOFT constraints → the reranker                            */
/* ------------------------------------------------------------------ */

const MAX_INTENT_CHARS = 3_500;

/**
 * A prioritized, structured brief for `rerankProducts`. Still free-form text —
 * the reranker's job is to interpret language, and its signature is unchanged.
 *
 * Hard constraints are listed too (the reranker should not put a product that
 * merely scraped through above one that actually satisfies them), but the soft
 * block is the part that only exists here: those preferences reach nothing else
 * in the pipeline.
 */
export const buildRerankIntent = (
  requirements: UserRequirements,
  rawUserText: string,
): string => {
  const hard = hardConstraints(requirements);
  const soft = softConstraints(requirements);
  const sections: string[] = [];

  if (requirements.summary.trim()) {
    sections.push(`Who this shopper is:\n${requirements.summary.trim()}`);
  }

  if (hard.length > 0) {
    sections.push(
      [
        "Must-haves (a product that fails one of these should rank last, not first):",
        ...hard.map((constraint) => `- ${constraint.label}: ${constraint.value}`),
      ].join("\n"),
    );
  }

  if (soft.length > 0) {
    sections.push(
      [
        "Preferences (use these to separate products that all clear the must-haves):",
        ...soft.map((constraint) => `- ${constraint.label}: ${constraint.value}`),
      ].join("\n"),
    );
  }

  const raw = rawUserText.trim();
  if (raw) {
    sections.push(`The shopper's own recent words:\n${raw}`);
  }

  const intent = sections.join("\n\n").trim();

  // No structured requirements survived — fall back to exactly what the
  // reranker received before this module existed.
  return (intent || raw).slice(0, MAX_INTENT_CHARS);
};

/* ------------------------------------------------------------------ */
/* Routing: HARD constraints → the scraper query                       */
/* ------------------------------------------------------------------ */

/*
 * These mirror `services/scraper/main.py`. Only constraints the scraper
 * genuinely acts on are injected into the query — anything else is noise in an
 * Amazon search string and can cost real matches.
 */
const SCRAPER_BUDGET_CONTEXT_PATTERN =
  /(?:under|below|less than|at most|max(?:imum)?|up to|around|about|approx(?:imately)?)\s*(?:c\$|\$|cad\s*)?\s*(?:[0-9]+(?:,[0-9]{3})*(?:\.\d+)?\s*k?|[0-9]+(?:\.\d+)?k)/i;
const SCRAPER_BUDGET_CURRENCY_PATTERN =
  /(?:c\$|\$|cad\s*)(?:[0-9]+(?:,[0-9]{3})*(?:\.\d+)?\s*k?|[0-9]+(?:\.\d+)?k)/i;
const SCRAPER_BUDGET_LOOSE_CAD_PATTERN =
  /\b(?:[0-9]+(?:,[0-9]{3})*(?:\.\d+)?\s*k?|[0-9]+(?:\.\d+)?k)\s*cad\b/i;

const OLED_PATTERN = /\boled\b/i;
const RTX_PATTERN = /\b(?:geforce\s*)?rtx\s*(\d{4})\b/i;
const BARE_RTX_PATTERN = /\brtx\b/i;
const LAPTOP_PATTERN = /\b(?:laptop|notebook)\b/i;
const BUDGET_LABEL_PATTERN = /\b(?:budget|price|spend|cost|afford)\b/i;
const AMOUNT_PATTERN = /(?:c\$|\$|cad\s*)?\s*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)\s*(k\b)?/gi;
const BUDGET_PREPOSITION_PATTERN =
  /\b(under|below|less than|at most|maximum|max|up to|around|about|approximately)\b/i;

/** True when the scraper's `_extract_budget_window` would find a number here. */
export const hasScraperReadableBudget = (text: string): boolean =>
  SCRAPER_BUDGET_CONTEXT_PATTERN.test(text) ||
  SCRAPER_BUDGET_CURRENCY_PATTERN.test(text) ||
  SCRAPER_BUDGET_LOOSE_CAD_PATTERN.test(text);

/**
 * Largest plausible money amount in a constraint value. For a range
 * ("between $1200 and $1500") the cap is the one that matters.
 */
export const parseBudgetAmount = (text: string): number | null => {
  let best: number | null = null;

  AMOUNT_PATTERN.lastIndex = 0;
  let match = AMOUNT_PATTERN.exec(text);

  while (match) {
    const raw = Number.parseFloat(match[1].replace(/,/g, ""));
    if (Number.isFinite(raw)) {
      const amount = match[2] ? raw * 1000 : raw;
      // Below this it is an inch count, a RAM figure or a year, not a budget.
      if (amount >= 100 && amount <= 100_000 && (best === null || amount > best)) {
        best = amount;
      }
    }
    match = AMOUNT_PATTERN.exec(text);
  }

  return best;
};

const formatBudgetPhrase = (constraintValue: string, amount: number): string => {
  const preposition = BUDGET_PREPOSITION_PATTERN.exec(constraintValue)?.[1]?.toLowerCase();
  const word =
    preposition === "around" || preposition === "about" || preposition === "approximately"
      ? "around"
      : "under";
  const rounded = Number.isInteger(amount) ? String(amount) : amount.toFixed(2);

  return `${word} $${rounded}`;
};

const isBudgetConstraint = (constraint: UserConstraint): boolean =>
  BUDGET_LABEL_PATTERN.test(constraint.label) || BUDGET_LABEL_PATTERN.test(constraint.value);

/**
 * Fold hard constraints into the keyword string the scraper receives.
 *
 * Only the constraints `_build_query_profile` actually parses are injected:
 * the budget window (which drives the 110% hard cap), the OLED must-have, the
 * RTX must-have, and laptop product-type detection. The model's own keywords
 * always win — this only fills in what it left out, so a hard budget cannot be
 * lost between the conversation and the scraper.
 */
export const applyHardConstraintsToKeywords = (
  keywords: string,
  requirements: UserRequirements,
): string => {
  const base = keywords.trim();
  const hard = hardConstraints(requirements);

  if (hard.length === 0) {
    return base;
  }

  const additions: string[] = [];
  const seen = () => `${base} ${additions.join(" ")}`;

  for (const constraint of hard) {
    if (isBudgetConstraint(constraint) && !hasScraperReadableBudget(seen())) {
      const amount = parseBudgetAmount(constraint.value);
      if (amount !== null) {
        additions.push(formatBudgetPhrase(constraint.value, amount));
      }
    }

    const text = `${constraint.label} ${constraint.value}`;

    if (OLED_PATTERN.test(text) && !OLED_PATTERN.test(seen())) {
      additions.push("OLED");
    }

    const rtx = RTX_PATTERN.exec(text);
    if (rtx && !RTX_PATTERN.test(seen())) {
      additions.push(`RTX ${rtx[1]}`);
    } else if (!rtx && BARE_RTX_PATTERN.test(text) && !BARE_RTX_PATTERN.test(seen())) {
      additions.push("RTX");
    }

    if (LAPTOP_PATTERN.test(text) && !LAPTOP_PATTERN.test(seen())) {
      additions.push("laptop");
    }
  }

  return additions.length > 0 ? `${base} ${additions.join(" ")}`.trim() : base;
};

/* ------------------------------------------------------------------ */
/* The one-probe guarantee (deterministic — no model involved)          */
/* ------------------------------------------------------------------ */

/*
 * The pre-agent pipeline enforced this with a `preferenceProbePending` flag on
 * `SystemState`: the agent got exactly ONE clarifying question, then it had to
 * search. Removing SystemState left that guarantee to the prompt alone, which is
 * a request, not a guarantee — the model could interview forever.
 *
 * It is recomputed here from conversation history on every request (the route is
 * stateless), and enforced in `route.ts` by pinning `toolChoice` to
 * `search_products` on the first step. A forced tool call is not something the
 * model can talk its way out of.
 */

const PRODUCT_NOUN_PATTERN =
  /\b(laptop|notebook|macbook|chromebook|ultrabook|computer|pc|workstation|gaming rig)\b/i;
const SPEC_SIGNAL_PATTERN =
  /\b(rtx|gtx|oled|ips|nvidia|amd|intel|ryzen|snapdragon|core\s*(?:i[3579]|ultra)|\d{1,2}\s*gb|\d{1,2}\s*tb|ssd|ram|\d{2}\s*(?:inch|")|\d{3,4}\s*hz|windows|linux|macos|touchscreen|battery|lightweight)\b/i;
const NO_PREFERENCE_PATTERN =
  /\b(no preference|whatever|doesn'?t matter|does not matter|you (?:choose|pick|decide)|just search|search now|show me|surprise me|anything)\b/i;
const AMAZON_LINK_PATTERN = /amazon\.ca\/dp\//i;

export type ProbeState = {
  /** Clarifying questions the assistant already asked before any search. */
  questionsAsked: number;
  /** Whether this conversation has already produced product recommendations. */
  hasSearched: boolean;
  /** Whether the conversation carries enough signal to run a search at all. */
  hasSearchableSignal: boolean;
  /** The agent may still ask its single clarifying question. */
  probeAllowed: boolean;
  /** The probe is spent and there is enough to go on — searching is mandatory. */
  mustSearchNow: boolean;
};

/**
 * Deterministic read of where this conversation is in the "one probe, then
 * search" flow. Uses only the replayed history and the products the client
 * carried in, so it survives the route being stateless.
 */
export const assessProbeState = (
  messages: ChatMessage[],
  knownProducts: AmazonScrapeResult[],
): ProbeState => {
  let questionsAsked = 0;
  let hasSearched = knownProducts.length > 0;

  for (const message of messages) {
    if (message.role !== "assistant") continue;

    if (AMAZON_LINK_PATTERN.test(message.content)) {
      // Products were delivered: everything before this was the interview, and
      // follow-up turns are conversation, not interviewing.
      hasSearched = true;
      continue;
    }

    if (message.content.includes("?")) {
      questionsAsked += 1;
    }
  }

  const userText = messages
    .filter((message) => message.role === "user")
    .map((message) => message.content)
    .join(" ");

  const hasSearchableSignal =
    PRODUCT_NOUN_PATTERN.test(userText) ||
    SPEC_SIGNAL_PATTERN.test(userText) ||
    hasScraperReadableBudget(userText);

  const lastMessage = messages[messages.length - 1];
  const userSpokeLast = lastMessage?.role === "user";
  const userWaivedPreferences = NO_PREFERENCE_PATTERN.test(lastMessage?.content ?? "");

  const mustSearchNow =
    !hasSearched &&
    userSpokeLast &&
    hasSearchableSignal &&
    (questionsAsked >= 1 || userWaivedPreferences);

  return {
    questionsAsked,
    hasSearched,
    hasSearchableSignal,
    probeAllowed: !hasSearched && questionsAsked === 0,
    mustSearchNow,
  };
};
