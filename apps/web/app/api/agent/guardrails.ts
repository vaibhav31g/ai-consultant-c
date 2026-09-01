/**
 * Request-scoped guardrails for the tool-calling agent loop.
 *
 * Everything here is deliberately dependency-free and hand-rolled so it matches
 * the repo convention of hand-written `isX` type guards (no zod / schema libs).
 */

/** Hard ceiling on agent steps. After this the loop stops and must answer in text. */
export const MAX_AGENT_STEPS = 8;

/**
 * Soft token budget for a single request, accumulated across every step.
 * When exceeded we stop offering tools and force a final text answer.
 */
export const TOKEN_BUDGET_PER_REQUEST = 120_000;

/** Per-tool wall-clock timeouts. */
export const SEARCH_TIMEOUT_MS = 30_000;
export const REVIEW_TIMEOUT_MS = 20_000;

/* ------------------------------------------------------------------ */
/* Structured tool errors (never thrown — always returned to the model) */
/* ------------------------------------------------------------------ */

export type ToolErrorCode =
  | "invalid_input"
  | "timeout"
  | "upstream_error"
  | "no_data"
  | "budget_exceeded";

export type ToolErrorResult = {
  ok: false;
  error: {
    code: ToolErrorCode;
    message: string;
    hint?: string;
  };
};

export const isToolErrorResult = (value: unknown): value is ToolErrorResult =>
  value !== null &&
  typeof value === "object" &&
  (value as { ok?: unknown }).ok === false &&
  typeof (value as { error?: unknown }).error === "object";

export const toolError = (
  code: ToolErrorCode,
  message: string,
  hint?: string,
): ToolErrorResult => ({
  ok: false,
  error: hint ? { code, message, hint } : { code, message },
});

/* ------------------------------------------------------------------ */
/* Token / cost budget                                                  */
/* ------------------------------------------------------------------ */

export type StepUsage = {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  totalTokens?: number | undefined;
};

export type UsageBudget = {
  /** Accumulate usage reported for a finished step. */
  record: (usage: StepUsage | undefined) => void;
  /** Total tokens consumed so far in this request. */
  used: () => number;
  /** True once the request has burned through its budget. */
  isExceeded: () => boolean;
};

export const createUsageBudget = (
  limit: number = TOKEN_BUDGET_PER_REQUEST,
): UsageBudget => {
  let total = 0;

  return {
    record: (usage) => {
      if (!usage) {
        return;
      }

      const explicitTotal =
        typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens)
          ? usage.totalTokens
          : null;

      if (explicitTotal !== null) {
        total += explicitTotal;
        return;
      }

      const input =
        typeof usage.inputTokens === "number" && Number.isFinite(usage.inputTokens)
          ? usage.inputTokens
          : 0;
      const output =
        typeof usage.outputTokens === "number" && Number.isFinite(usage.outputTokens)
          ? usage.outputTokens
          : 0;

      total += input + output;
    },
    used: () => total,
    isExceeded: () => total >= limit,
  };
};

/* ------------------------------------------------------------------ */
/* Per-tool timeout with graceful degradation                           */
/* ------------------------------------------------------------------ */

/**
 * Runs `work` with a wall-clock timeout. The returned promise never rejects:
 * failures and timeouts become structured `ToolErrorResult`s that the model can
 * read and react to.
 */
export const runWithTimeout = async <T>(
  label: string,
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T | ToolErrorResult> => {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await work(controller.signal);
  } catch (error) {
    if (timedOut) {
      return toolError(
        "timeout",
        `${label} timed out after ${Math.round(timeoutMs / 1000)}s.`,
        "Continue with whatever information you already have; do not retry this exact call.",
      );
    }

    const message =
      error instanceof Error ? error.message : `${label} failed unexpectedly.`;
    return toolError("upstream_error", message, "Work with the data you already have.");
  } finally {
    clearTimeout(timer);
  }
};

/* ------------------------------------------------------------------ */
/* Duplicate-call suppression                                           */
/* ------------------------------------------------------------------ */

export type ToolResultCache = {
  /** Stable key for a tool invocation. */
  key: (toolName: string, input: unknown) => string;
  get: (key: string) => unknown | undefined;
  has: (key: string) => boolean;
  set: (key: string, value: unknown) => void;
};

const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }

  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([entryKey, entryValue]) => `${JSON.stringify(entryKey)}:${stableStringify(entryValue)}`);

  return `{${entries.join(",")}}`;
};

export const createToolResultCache = (): ToolResultCache => {
  const store = new Map<string, unknown>();

  return {
    key: (toolName, input) => `${toolName}:${stableStringify(input)}`,
    get: (key) => store.get(key),
    has: (key) => store.has(key),
    set: (key, value) => {
      store.set(key, value);
    },
  };
};

/* ------------------------------------------------------------------ */
/* Hand-written input type guards                                       */
/* ------------------------------------------------------------------ */

export type SearchProductsInput = {
  keywords: string;
  limit?: number;
};

export type GetReviewSignalsInput = {
  model_name: string;
};

export type CompareProductsInput = {
  asins: string[];
  criteria?: string;
};

export type RefineSearchInput = {
  previous_keywords: string;
  reason: string;
  new_keywords?: string;
};

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const isOptionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === "string";

export const isSearchProductsInput = (value: unknown): value is SearchProductsInput => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<SearchProductsInput>;

  return (
    isNonEmptyString(candidate.keywords) &&
    (candidate.limit === undefined ||
      (typeof candidate.limit === "number" && Number.isFinite(candidate.limit)))
  );
};

export const isGetReviewSignalsInput = (
  value: unknown,
): value is GetReviewSignalsInput => {
  if (!value || typeof value !== "object") {
    return false;
  }

  return isNonEmptyString((value as Partial<GetReviewSignalsInput>).model_name);
};

export const isCompareProductsInput = (
  value: unknown,
): value is CompareProductsInput => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<CompareProductsInput>;

  return (
    Array.isArray(candidate.asins) &&
    candidate.asins.length > 0 &&
    candidate.asins.every(isNonEmptyString) &&
    isOptionalString(candidate.criteria)
  );
};

export const isRefineSearchInput = (value: unknown): value is RefineSearchInput => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<RefineSearchInput>;

  return (
    isNonEmptyString(candidate.previous_keywords) &&
    isNonEmptyString(candidate.reason) &&
    isOptionalString(candidate.new_keywords)
  );
};

/** Clamps a model-supplied `limit` into a sane scrape page size. */
export const clampSearchLimit = (limit: number | undefined, fallback: number): number => {
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    return fallback;
  }

  return Math.max(8, Math.min(60, Math.round(limit)));
};
