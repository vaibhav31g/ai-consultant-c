import { google } from "@ai-sdk/google";
import { generateText } from "ai";

type TurnIntent = "INTENT_SEARCH" | "INTENT_INTERVIEW" | "INTENT_ANALYZE";

type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

type AmazonScrapeResult = {
  asin: string;
  title: string;
  price: string;
  url: string;
};

type SystemState = {
  budget: string | null;
  screen: string | null;
  ram: string | null;
  size: string | null;
  storage: string | null;
  productType: string | null;
  useCase: string | null;
  brand: string | null;
  gpu: string | null;
  cpu: string | null;
  os: string | null;
  extras: string[];
};

type AssistantTurnRequestBody = {
  userMessage: string;
  recentMessages?: ChatMessage[];
  systemState?: Partial<SystemState>;
  candidateProducts?: AmazonScrapeResult[];
};

type AssistantTurnResponse = {
  intent: TurnIntent;
  shouldStartSearch: boolean;
  assistantMessage: string;
  updatedSystemState: SystemState;
  queryForKeywords: string | null;
};

type MissingField = "budget" | "cpu" | "gpu_or_screen";

const DEFAULT_SYSTEM_STATE: SystemState = {
  budget: null,
  screen: null,
  ram: null,
  size: null,
  storage: null,
  productType: null,
  useCase: null,
  brand: null,
  gpu: null,
  cpu: null,
  os: null,
  extras: [],
};

const ANALYZE_REQUEST_PATTERN =
  /\b(compare|comparison|which (?:is|one is|one's|one) better|which (?:is|one is|one) best|versus|vs\.?|between these|between them|of these|among these|first one|second one|third one|tell me more about the (?:first|second|third)|rank them|pick a winner)\b/i;
const SEARCH_REQUEST_PATTERN =
  /\b(find|search|look for|show me|recommend|buy|get me|shop|options|need a|need an|i need|i want)\b/i;
const EXPLICIT_SEARCH_PATTERN =
  /\b(search|start search|look for it|look it up|find it now|go search|run search|scrape|start scraping)\b/i;
const PRODUCT_PATTERN =
  /\b(laptop|notebook|monitor|tv|keyboard|mouse|earbuds?|headphones?|tablet|phone|ssd|router|printer|camera|speaker|microphone|gpu|graphics card|cpu|pc|desktop)\b/i;
const SPEC_SIGNAL_PATTERN =
  /\b(ryzen|intel|core i[3579]|rtx|gtx|oled|mini-?led|ips|32gb|16gb|64gb|1tb|2tb|ssd|inch|inches|budget|under \$?\d{2,5}|\$?\d{2,5})\b/i;
const CASUAL_PATTERN = /^\s*(thanks|thank you|thx|cool|ok|okay|got it|sounds good|nice)\s*[.!]?\s*$/i;

const ORCHESTRATOR_SYSTEM_PROMPT = [
  "You are the intent router and profile updater for a shopping assistant.",
  "Output STRICT JSON only. No markdown, no commentary.",
  "Always update the profile state from the user's latest message.",
  "Return this exact JSON shape:",
  '{"intent":"INTENT_SEARCH|INTENT_INTERVIEW|INTENT_ANALYZE","assistantMessage":"string","updatedSystemState":{"budget":string|null,"screen":string|null,"ram":string|null,"size":string|null,"storage":string|null,"productType":string|null,"useCase":string|null,"brand":string|null,"gpu":string|null,"cpu":string|null,"os":string|null,"extras":string[]},"queryForKeywords":string|null}.',
  "Classification rules:",
  "- INTENT_SEARCH: user provided new specs or constraints to find products.",
  "- INTENT_INTERVIEW: user wants a product but still lacks key specs.",
  "- INTENT_ANALYZE: user asks to compare/evaluate products already in context.",
  "Behavior rules:",
  "- Never ask permission to start search when specs are clear.",
  "- If the user explicitly asks to search now, trigger INTENT_SEARCH using known profile data.",
  "- For INTENT_INTERVIEW, ask one targeted question for one missing field only.",
  "- For INTENT_SEARCH, build queryForKeywords from profile + latest message.",
  "- For INTENT_ANALYZE, assistantMessage should be a short transition only.",
].join(" ");

const toOptionalTrimmedString = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const normalizeExtras = (value: unknown, fallback: string[] = []): string[] => {
  if (value === null) {
    return [];
  }

  if (!Array.isArray(value)) {
    return [...fallback];
  }

  const unique = new Set<string>();

  for (const item of value) {
    if (typeof item !== "string") {
      continue;
    }

    const trimmed = item.trim();
    if (!trimmed) {
      continue;
    }

    unique.add(trimmed);
  }

  return [...unique].slice(0, 12);
};

const mergeSystemState = (base: SystemState, patch: unknown): SystemState => {
  if (!patch || typeof patch !== "object") {
    return { ...base, extras: [...base.extras] };
  }

  const raw = patch as Record<string, unknown>;

  const pickField = (key: keyof Omit<SystemState, "extras">): string | null => {
    if (!(key in raw)) {
      return base[key];
    }

    if (raw[key] === null) {
      return null;
    }

    const next = toOptionalTrimmedString(raw[key]);
    return next ?? base[key];
  };

  const extras =
    "extras" in raw ? normalizeExtras(raw.extras, base.extras) : [...base.extras];

  return {
    budget: pickField("budget"),
    screen: pickField("screen"),
    ram: pickField("ram"),
    size: pickField("size"),
    storage: pickField("storage"),
    productType: pickField("productType"),
    useCase: pickField("useCase"),
    brand: pickField("brand"),
    gpu: pickField("gpu"),
    cpu: pickField("cpu"),
    os: pickField("os"),
    extras,
  };
};

const isChatMessage = (value: unknown): value is ChatMessage =>
  value !== null &&
  typeof value === "object" &&
  ((value as ChatMessage).role === "user" ||
    (value as ChatMessage).role === "assistant") &&
  typeof (value as ChatMessage).content === "string";

const isAmazonScrapeResult = (value: unknown): value is AmazonScrapeResult => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<AmazonScrapeResult>;
  return (
    typeof candidate.asin === "string" &&
    typeof candidate.title === "string" &&
    typeof candidate.price === "string" &&
    typeof candidate.url === "string"
  );
};

const isValidBody = (value: unknown): value is AssistantTurnRequestBody => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<AssistantTurnRequestBody>;

  if (
    typeof candidate.userMessage !== "string" ||
    candidate.userMessage.trim().length === 0
  ) {
    return false;
  }

  if (
    candidate.recentMessages !== undefined &&
    (!Array.isArray(candidate.recentMessages) ||
      !candidate.recentMessages.every(isChatMessage))
  ) {
    return false;
  }

  if (
    candidate.systemState !== undefined &&
    (candidate.systemState === null || typeof candidate.systemState !== "object")
  ) {
    return false;
  }

  if (
    candidate.candidateProducts !== undefined &&
    (!Array.isArray(candidate.candidateProducts) ||
      !candidate.candidateProducts.every(isAmazonScrapeResult))
  ) {
    return false;
  }

  return true;
};

const parseJsonObject = (text: string): unknown | null => {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch ? fencedMatch[1].trim() : trimmed;

  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");

    if (start === -1 || end <= start) {
      return null;
    }

    try {
      return JSON.parse(candidate.slice(start, end + 1));
    } catch {
      return null;
    }
  }
};

const hasProfileField = (value: string | null): boolean =>
  typeof value === "string" && value.trim().length > 0;

const hasAnyConstraint = (state: SystemState): boolean =>
  hasProfileField(state.budget) ||
  hasProfileField(state.cpu) ||
  hasProfileField(state.gpu) ||
  hasProfileField(state.screen) ||
  hasProfileField(state.ram) ||
  hasProfileField(state.storage) ||
  hasProfileField(state.size) ||
  hasProfileField(state.useCase) ||
  hasProfileField(state.brand) ||
  hasProfileField(state.os) ||
  state.extras.length > 0;

const getMissingProfileFields = (state: SystemState): MissingField[] => {
  const missing: MissingField[] = [];

  if (!hasProfileField(state.budget)) {
    missing.push("budget");
  }

  if (!hasProfileField(state.cpu)) {
    missing.push("cpu");
  }

  if (!hasProfileField(state.gpu) && !hasProfileField(state.screen)) {
    missing.push("gpu_or_screen");
  }

  return missing;
};

const buildTargetedQuestion = (missingField: MissingField, state: SystemState): string => {
  const product = hasProfileField(state.productType) ? state.productType : "device";

  if (missingField === "budget") {
    return `What's your max budget for this ${product}?`;
  }

  if (missingField === "cpu") {
    return `What CPU tier do you want for this ${product} (for example i7/Ryzen 7 or better)?`;
  }

  return `Do you care more about GPU power or display quality for this ${product}, and what's your minimum (for example RTX 4070 or OLED)?`;
};

const buildQueryFromState = (state: SystemState, userMessage: string): string => {
  const parts: string[] = [];

  if (state.productType) parts.push(state.productType);
  if (state.useCase) parts.push(state.useCase);
  if (state.cpu) parts.push(state.cpu);
  if (state.gpu) parts.push(state.gpu);
  if (state.screen) parts.push(state.screen);
  if (state.ram) parts.push(state.ram);
  if (state.storage) parts.push(state.storage);
  if (state.size) parts.push(state.size);
  if (state.os) parts.push(state.os);
  if (state.brand) parts.push(state.brand);
  if (state.budget) {
    const normalizedBudget = state.budget;
    const needsPrefix = !/(under|below|less than|<=|<)/i.test(normalizedBudget);
    parts.push(needsPrefix ? `under ${normalizedBudget}` : normalizedBudget);
  }

  for (const extra of state.extras.slice(0, 4)) {
    parts.push(extra);
  }

  const query = parts.join(" ").trim();
  return query || userMessage.trim();
};

const inferIntent = ({
  userMessage,
  hasProductsInContext,
}: {
  userMessage: string;
  hasProductsInContext: boolean;
}): TurnIntent => {
  if (hasProductsInContext && ANALYZE_REQUEST_PATTERN.test(userMessage)) {
    return "INTENT_ANALYZE";
  }

  if (SEARCH_REQUEST_PATTERN.test(userMessage) || PRODUCT_PATTERN.test(userMessage)) {
    return "INTENT_SEARCH";
  }

  return "INTENT_INTERVIEW";
};

const coerceModelDecision = ({
  raw,
  userMessage,
  currentState,
  hasProductsInContext,
}: {
  raw: unknown;
  userMessage: string;
  currentState: SystemState;
  hasProductsInContext: boolean;
}): AssistantTurnResponse => {
  const parsed = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};

  const inferredIntent = inferIntent({ userMessage, hasProductsInContext });
  let intent: TurnIntent =
    parsed.intent === "INTENT_SEARCH" ||
    parsed.intent === "INTENT_INTERVIEW" ||
    parsed.intent === "INTENT_ANALYZE"
      ? parsed.intent
      : inferredIntent;

  const updatedSystemState = mergeSystemState(
    currentState,
    parsed.updatedSystemState ?? null,
  );

  const missingFields = getMissingProfileFields(updatedSystemState);
  const profileComplete = missingFields.length === 0;
  const isCasualMessage = CASUAL_PATTERN.test(userMessage.trim());
  const hasSearchSignal =
    SEARCH_REQUEST_PATTERN.test(userMessage) ||
    PRODUCT_PATTERN.test(userMessage) ||
    SPEC_SIGNAL_PATTERN.test(userMessage);
  const explicitlyAskedToSearch = EXPLICIT_SEARCH_PATTERN.test(userMessage);
  const hasProductContext =
    hasProfileField(updatedSystemState.productType) || PRODUCT_PATTERN.test(userMessage);
  const queryForKeywordsRaw =
    typeof parsed.queryForKeywords === "string" && parsed.queryForKeywords.trim()
      ? parsed.queryForKeywords.trim()
      : null;
  const assistantMessage =
    typeof parsed.assistantMessage === "string" ? parsed.assistantMessage.trim() : "";

  if (hasProductsInContext && ANALYZE_REQUEST_PATTERN.test(userMessage)) {
    intent = "INTENT_ANALYZE";
  }

  if (intent === "INTENT_ANALYZE") {
    if (!hasProductsInContext) {
      return {
        intent: "INTENT_INTERVIEW",
        shouldStartSearch: false,
        assistantMessage:
          "I can do the head-to-head once we have products on the table. Give me your budget, CPU target, and GPU or screen priority so I can pull contenders.",
        updatedSystemState,
        queryForKeywords: null,
      };
    }

    return {
      intent,
      shouldStartSearch: false,
      assistantMessage: assistantMessage || "Here is the deal.",
      updatedSystemState,
      queryForKeywords: null,
    };
  }

  if (explicitlyAskedToSearch && hasProductContext && hasAnyConstraint(updatedSystemState)) {
    return {
      intent: "INTENT_SEARCH",
      shouldStartSearch: true,
      assistantMessage: assistantMessage || "Starting the scrape with your current specs.",
      updatedSystemState,
      queryForKeywords:
        queryForKeywordsRaw || buildQueryFromState(updatedSystemState, userMessage),
    };
  }

  if (profileComplete && !isCasualMessage && (intent === "INTENT_SEARCH" || hasSearchSignal)) {
    return {
      intent: "INTENT_SEARCH",
      shouldStartSearch: true,
      assistantMessage: assistantMessage || "Specs are clear. Pulling the best options now.",
      updatedSystemState,
      queryForKeywords:
        queryForKeywordsRaw || buildQueryFromState(updatedSystemState, userMessage),
    };
  }

  if (profileComplete) {
    return {
      intent: "INTENT_INTERVIEW",
      shouldStartSearch: false,
      assistantMessage:
        assistantMessage ||
        "I have your profile locked in. If you want a fresh pull, add any new spec and I will run it.",
      updatedSystemState,
      queryForKeywords: null,
    };
  }

  if (isCasualMessage && !SEARCH_REQUEST_PATTERN.test(userMessage)) {
    return {
      intent: "INTENT_INTERVIEW",
      shouldStartSearch: false,
      assistantMessage:
        assistantMessage ||
        "Anytime. When you're ready, send your budget, CPU target, and GPU or screen preference.",
      updatedSystemState,
      queryForKeywords: null,
    };
  }

  const targetedQuestion = buildTargetedQuestion(missingFields[0], updatedSystemState);

  return {
    intent: "INTENT_INTERVIEW",
    shouldStartSearch: false,
    assistantMessage: targetedQuestion,
    updatedSystemState,
    queryForKeywords: null,
  };
};

export async function POST(request: Request) {
  try {
    if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
      return Response.json(
        { error: "Missing GOOGLE_GENERATIVE_AI_API_KEY." },
        { status: 500 },
      );
    }

    const body: unknown = await request.json();

    if (!isValidBody(body)) {
      return Response.json(
        {
          error:
            "Invalid body. Expected { userMessage: string, recentMessages?: ChatMessage[], systemState?: object, candidateProducts?: AmazonScrapeResult[] }.",
        },
        { status: 400 },
      );
    }

    const userMessage = body.userMessage.trim();
    const recentMessages = (body.recentMessages ?? []).slice(-10);
    const candidateProducts = body.candidateProducts ?? [];
    const hasProductsInContext = candidateProducts.length > 0;
    const currentState = mergeSystemState(DEFAULT_SYSTEM_STATE, body.systemState ?? null);

    const { text } = await generateText({
      model: google("gemini-2.5-flash"),
      temperature: 0.1,
      system: ORCHESTRATOR_SYSTEM_PROMPT,
      prompt: [
        `Current profile:\n${JSON.stringify(currentState, null, 2)}`,
        "",
        "Recent conversation:",
        recentMessages.length > 0
          ? recentMessages.map((m) => `${m.role}: ${m.content}`).join("\n")
          : "(none)",
        "",
        "Products already in context:",
        hasProductsInContext
          ? candidateProducts
              .slice(0, 3)
              .map((p) => `- ${p.title} (${p.asin}) ${p.price}`)
              .join("\n")
          : "(none)",
        "",
        `Current user message:\n${userMessage}`,
      ].join("\n"),
    });

    const parsed = parseJsonObject(text);
    const decision = coerceModelDecision({
      raw: parsed,
      userMessage,
      currentState,
      hasProductsInContext,
    });

    return Response.json(decision);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to process assistant turn.";

    return Response.json({ error: message }, { status: 500 });
  }
}
