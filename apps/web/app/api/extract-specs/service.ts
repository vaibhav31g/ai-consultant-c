import { google } from "@ai-sdk/google";
import { generateObject, jsonSchema } from "ai";

/**
 * AI-interpreted spec extraction.
 *
 * The scraper's regex pass is the fast path; it resolves what today's hardware
 * naming allows and reports whatever it could not resolve in `missing_spec_fields`
 * plus a bounded `detail_text` slice of the product page. This module hands that
 * evidence to Gemini in ONE batched call so the system keeps working when new
 * GPU/CPU generations ship and the regexes stop matching.
 *
 * It never throws: on any failure the regex-derived values are returned unchanged.
 */

export type ProductForExtraction = {
  asin: string;
  title: string;
  detail_text?: string | null;
  missing_spec_fields?: string[] | null;
  specs?: Record<string, unknown> | null;
};

export type EnrichedSpecs = {
  asin: string;
  gpu_model: string | null;
  /** Interpreted relative performance tier, 0-100. Reasoned about, not looked up. */
  gpu_tier: number | null;
  cpu_model: string | null;
  cpu_tier: number | null;
  ram_gb: number | null;
  storage_gb: number | null;
  panel_type: string | null;
  refresh_hz: number | null;
  screen_size_in: number | null;
  weight_kg: number | null;
  battery_wh: number | null;
  /** 0-1. How well the merged record is resolved. */
  confidence: number;
  source: "regex" | "ai" | "mixed";
};

const MODEL_ID = "gemini-2.5-flash";
const MAX_BATCH_PRODUCTS = 24;
const MAX_DETAIL_TEXT_CHARS = 1200;

const AI_SPEC_FIELDS = [
  "gpu_model",
  "gpu_tier",
  "cpu_model",
  "cpu_tier",
  "ram_gb",
  "storage_gb",
  "panel_type",
  "refresh_hz",
  "screen_size_in",
  "weight_kg",
  "battery_wh",
] as const;

const CONFIDENCE_FIELDS = [
  "gpu_model",
  "cpu_model",
  "ram_gb",
  "storage_gb",
  "panel_type",
  "refresh_hz",
  "screen_size_in",
] as const;

type AiSpecRecord = {
  asin: string;
  gpu_model: string | null;
  gpu_tier: number | null;
  cpu_model: string | null;
  cpu_tier: number | null;
  ram_gb: number | null;
  storage_gb: number | null;
  panel_type: string | null;
  refresh_hz: number | null;
  screen_size_in: number | null;
  weight_kg: number | null;
  battery_wh: number | null;
  confidence: number | null;
};

/* ---------------------------------------------------------------- guards -- */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

const isNullableNumber = (value: unknown): value is number | null =>
  value === null || (typeof value === "number" && Number.isFinite(value));

export const isProductForExtraction = (value: unknown): value is ProductForExtraction => {
  if (!isRecord(value)) {
    return false;
  }

  if (typeof value.asin !== "string" || typeof value.title !== "string") {
    return false;
  }

  if (value.detail_text !== undefined && !isNullableString(value.detail_text)) {
    return false;
  }

  if (
    value.missing_spec_fields !== undefined &&
    value.missing_spec_fields !== null &&
    !(
      Array.isArray(value.missing_spec_fields) &&
      value.missing_spec_fields.every((entry) => typeof entry === "string")
    )
  ) {
    return false;
  }

  if (
    value.specs !== undefined &&
    value.specs !== null &&
    !isRecord(value.specs)
  ) {
    return false;
  }

  return true;
};

export const isProductForExtractionArray = (
  value: unknown,
): value is ProductForExtraction[] =>
  Array.isArray(value) && value.every(isProductForExtraction);

const isAiSpecRecord = (value: unknown): value is AiSpecRecord => {
  if (!isRecord(value) || typeof value.asin !== "string") {
    return false;
  }

  for (const field of AI_SPEC_FIELDS) {
    const entry = value[field];
    if (entry === undefined) {
      continue;
    }
    const stringField = field === "gpu_model" || field === "cpu_model" || field === "panel_type";
    if (stringField ? !isNullableString(entry) : !isNullableNumber(entry)) {
      return false;
    }
  }

  return value.confidence === undefined || isNullableNumber(value.confidence);
};

/* --------------------------------------------------- regex-value parsing -- */

const readSpecString = (specs: Record<string, unknown> | null | undefined, key: string): string | null => {
  const value = specs?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
};

const firstNumber = (value: string | null): number | null => {
  if (!value) {
    return null;
  }
  const match = value.match(/-?\d+(?:\.\d+)?/);
  if (!match) {
    return null;
  }
  const parsed = Number.parseFloat(match[0]);
  return Number.isFinite(parsed) ? parsed : null;
};

const parseStorageGb = (value: string | null): number | null => {
  const amount = firstNumber(value);
  if (amount === null || !value) {
    return null;
  }
  return /tb/i.test(value) ? Math.round(amount * 1024) : Math.round(amount);
};

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value));

const roundTo = (value: number, decimals: number): number => {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
};

/** Regex-only baseline built from the scraper's `specs` object. */
const baselineFromRegex = (product: ProductForExtraction): EnrichedSpecs => {
  const specs = product.specs ?? null;
  const ramGb = firstNumber(readSpecString(specs, "ram"));
  const storageGb = parseStorageGb(readSpecString(specs, "storage"));
  const refreshHz = firstNumber(readSpecString(specs, "refresh_rate"));
  const screenSizeIn = firstNumber(readSpecString(specs, "size"));

  const baseline: EnrichedSpecs = {
    asin: product.asin,
    gpu_model: readSpecString(specs, "gpu_model"),
    gpu_tier: null,
    cpu_model: readSpecString(specs, "cpu"),
    cpu_tier: null,
    ram_gb: ramGb === null ? null : Math.round(ramGb),
    storage_gb: storageGb,
    panel_type: readSpecString(specs, "display_type"),
    refresh_hz: refreshHz === null ? null : Math.round(refreshHz),
    screen_size_in: screenSizeIn,
    weight_kg: null,
    battery_wh: null,
    confidence: 0,
    source: "regex",
  };

  return { ...baseline, confidence: computeConfidence(baseline) };
};

const computeConfidence = (specs: EnrichedSpecs): number => {
  const resolved = CONFIDENCE_FIELDS.filter((field) => specs[field] !== null).length;
  return roundTo(resolved / CONFIDENCE_FIELDS.length, 3);
};

/* ------------------------------------------------------------- prompting -- */

const truncate = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;

const describeProduct = (product: ProductForExtraction, index: number): string => {
  const specs = product.specs ?? null;
  const resolvedPairs = ["gpu_model", "cpu", "ram", "storage", "display_type", "refresh_rate", "size"]
    .map((key) => {
      const value = readSpecString(specs, key);
      return value ? `${key}=${value}` : null;
    })
    .filter((entry): entry is string => entry !== null);

  const missing = (product.missing_spec_fields ?? []).join(", ") || "none reported";
  const detail = truncate((product.detail_text ?? "").trim(), MAX_DETAIL_TEXT_CHARS);

  return [
    `#${index + 1} asin=${product.asin}`,
    `title: ${truncate(product.title.trim(), 300)}`,
    `regex already resolved: ${resolvedPairs.length ? resolvedPairs.join("; ") : "nothing"}`,
    `regex failed to resolve: ${missing}`,
    `page text: ${detail || "(none)"}`,
  ].join("\n");
};

const SYSTEM_PROMPT = [
  "You normalize laptop hardware specifications from raw Amazon product page text.",
  "A deterministic regex pass already ran. For each product you are told which fields it resolved and which it failed on.",
  "Interpret the fields the regex missed, and always reason out gpu_tier and cpu_tier.",
  "",
  "Rules:",
  "- Use ONLY the supplied title and page text. Never invent a spec that is not evidenced there. Unknown => null.",
  "- Do not contradict a field the regex already resolved unless the page text plainly shows it is wrong.",
  "- gpu_model / cpu_model: the canonical marketing name (e.g. 'RTX 4070 Laptop GPU', 'Ryzen 9 8945HS'). Integrated graphics count as a GPU.",
  "- gpu_tier and cpu_tier are 0-100 RELATIVE PERFORMANCE estimates you reason about from naming conventions",
  "  (vendor, generation number, series/segment digits, suffixes like HX/HS/U/Max/Ti). Do NOT rely on a memorized list:",
  "  hardware you have never seen must still be placed sensibly by extrapolating the naming scheme.",
  "  Anchors: integrated/entry graphics ~10-25, midrange discrete ~45-60, top mobile flagship ~90-100.",
  "  Same for CPUs: low-power efficiency chips low, high-core flagship mobile chips high.",
  "- ram_gb, storage_gb: integers in GB (1 TB = 1024 GB). Use system RAM and primary SSD capacity only.",
  "- panel_type: OLED, IPS, TN, VA, Mini-LED, LCD (best available label), else null.",
  "- refresh_hz, screen_size_in, weight_kg, battery_wh: numbers only, converted to those units.",
  "- confidence: 0-1, how well this product's specs are supported by the supplied text.",
  "- Return exactly one entry per supplied asin, in the same order.",
].join("\n");

type NullableJsonType = { type: ("string" | "number" | "null")[] };

const NULLABLE_STRING: NullableJsonType = { type: ["string", "null"] };
const NULLABLE_NUMBER: NullableJsonType = { type: ["number", "null"] };

const EXTRACTION_SCHEMA = jsonSchema<{ products: AiSpecRecord[] }>({
  type: "object",
  properties: {
    products: {
      type: "array",
      items: {
        type: "object",
        properties: {
          asin: { type: "string" },
          gpu_model: NULLABLE_STRING,
          gpu_tier: NULLABLE_NUMBER,
          cpu_model: NULLABLE_STRING,
          cpu_tier: NULLABLE_NUMBER,
          ram_gb: NULLABLE_NUMBER,
          storage_gb: NULLABLE_NUMBER,
          panel_type: NULLABLE_STRING,
          refresh_hz: NULLABLE_NUMBER,
          screen_size_in: NULLABLE_NUMBER,
          weight_kg: NULLABLE_NUMBER,
          battery_wh: NULLABLE_NUMBER,
          confidence: NULLABLE_NUMBER,
        },
        required: [
          "asin",
          "gpu_model",
          "gpu_tier",
          "cpu_model",
          "cpu_tier",
          "ram_gb",
          "storage_gb",
          "panel_type",
          "refresh_hz",
          "screen_size_in",
          "weight_kg",
          "battery_wh",
          "confidence",
        ],
        additionalProperties: false,
      },
    },
  },
  required: ["products"],
  additionalProperties: false,
});

/* ---------------------------------------------------------------- merging -- */

const pickString = (regexValue: string | null, aiValue: unknown): string | null => {
  if (regexValue) {
    return regexValue;
  }
  return typeof aiValue === "string" && aiValue.trim() ? aiValue.trim() : null;
};

const pickNumber = (
  regexValue: number | null,
  aiValue: unknown,
  min: number,
  max: number,
  decimals = 0,
): number | null => {
  if (regexValue !== null) {
    return regexValue;
  }
  if (typeof aiValue !== "number" || !Number.isFinite(aiValue)) {
    return null;
  }
  return roundTo(clamp(aiValue, min, max), decimals);
};

const mergeRecord = (baseline: EnrichedSpecs, ai: AiSpecRecord | undefined): EnrichedSpecs => {
  if (!ai) {
    return baseline;
  }

  const merged: EnrichedSpecs = {
    asin: baseline.asin,
    gpu_model: pickString(baseline.gpu_model, ai.gpu_model),
    gpu_tier:
      typeof ai.gpu_tier === "number" && Number.isFinite(ai.gpu_tier)
        ? roundTo(clamp(ai.gpu_tier, 0, 100), 1)
        : null,
    cpu_model: pickString(baseline.cpu_model, ai.cpu_model),
    cpu_tier:
      typeof ai.cpu_tier === "number" && Number.isFinite(ai.cpu_tier)
        ? roundTo(clamp(ai.cpu_tier, 0, 100), 1)
        : null,
    ram_gb: pickNumber(baseline.ram_gb, ai.ram_gb, 1, 256),
    storage_gb: pickNumber(baseline.storage_gb, ai.storage_gb, 8, 32768),
    panel_type: pickString(baseline.panel_type, ai.panel_type),
    refresh_hz: pickNumber(baseline.refresh_hz, ai.refresh_hz, 30, 1000),
    screen_size_in: pickNumber(baseline.screen_size_in, ai.screen_size_in, 7, 24, 1),
    weight_kg: pickNumber(null, ai.weight_kg, 0.3, 10, 2),
    battery_wh: pickNumber(null, ai.battery_wh, 10, 200, 1),
    confidence: 0,
    source: "mixed",
  };

  const structural = computeConfidence(merged);
  const modelConfidence =
    typeof ai.confidence === "number" && Number.isFinite(ai.confidence)
      ? clamp(ai.confidence, 0, 1)
      : structural;

  const anyRegex = CONFIDENCE_FIELDS.some((field) => baseline[field] !== null);
  const anyAiOnly = CONFIDENCE_FIELDS.some(
    (field) => baseline[field] === null && merged[field] !== null,
  );

  return {
    ...merged,
    confidence: roundTo((structural + modelConfidence) / 2, 3),
    source: anyAiOnly ? (anyRegex ? "mixed" : "ai") : "regex",
  };
};

/* ---------------------------------------------------------------- public -- */

/**
 * Enrich scraped products with AI-interpreted specs in a single batched Gemini call.
 *
 * Never throws. On a missing API key, model error, or malformed output the
 * regex-derived values are returned unchanged (`source: "regex"`, `gpu_tier: null`).
 */
export async function enrichSpecsWithAI(
  products: ProductForExtraction[],
): Promise<EnrichedSpecs[]> {
  if (!Array.isArray(products) || products.length === 0) {
    return [];
  }

  const valid = products.filter(isProductForExtraction);
  const baselines = new Map<string, EnrichedSpecs>();
  for (const product of valid) {
    if (!baselines.has(product.asin)) {
      baselines.set(product.asin, baselineFromRegex(product));
    }
  }

  const fallback = (): EnrichedSpecs[] =>
    valid.map(
      (product) => baselines.get(product.asin) ?? baselineFromRegex(product),
    );

  if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
    return fallback();
  }

  // Only products that carry evidence are worth an AI pass.
  const candidates = valid
    .filter((product) => Boolean((product.detail_text ?? "").trim()) || Boolean(product.title.trim()))
    .slice(0, MAX_BATCH_PRODUCTS);

  if (candidates.length === 0) {
    return fallback();
  }

  let aiByAsin = new Map<string, AiSpecRecord>();

  try {
    const { object } = await generateObject({
      model: google(MODEL_ID),
      schema: EXTRACTION_SCHEMA,
      schemaName: "normalized_laptop_specs",
      schemaDescription: "Normalized, AI-interpreted laptop specifications per ASIN.",
      system: SYSTEM_PROMPT,
      temperature: 0,
      prompt: [
        `Normalize the specs for these ${candidates.length} products.`,
        "",
        candidates.map(describeProduct).join("\n\n"),
      ].join("\n"),
    });

    const rawProducts = isRecord(object) && Array.isArray(object.products) ? object.products : [];
    aiByAsin = new Map(
      rawProducts
        .filter(isAiSpecRecord)
        .map((record) => [record.asin, record] as const),
    );
  } catch {
    // Model unavailable / malformed output: degrade to the regex values.
    return fallback();
  }

  if (aiByAsin.size === 0) {
    return fallback();
  }

  return valid.map((product) => {
    const baseline = baselines.get(product.asin) ?? baselineFromRegex(product);
    return mergeRecord(baseline, aiByAsin.get(product.asin));
  });
}
