import { google } from "@ai-sdk/google";
import { generateText } from "ai";

type TurnIntent = "SEARCH" | "CHAT";
type SearchReadiness = "NOT_READY" | "READY_NEEDS_PERMISSION" | "READY_AUTO";

type ChatMessage = {
  role: "user" | "assistant";
  content: string;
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
};

type AssistantTurnResponse = {
  intent: TurnIntent;
  readiness: SearchReadiness;
  shouldStartSearch: boolean;
  assistantMessage: string;
  updatedSystemState: SystemState;
  queryForKeywords: string | null;
};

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

const SEARCH_REQUEST_PATTERN =
  /\b(find|search|look for|show me|recommend|buy|get me|shop|options|compare)\b/i;
const SEARCH_CONFIRMATION_PATTERN =
  /^(yes|yeah|yep|sure|go ahead|do it|start|start search|run it|please do)$/i;
const SEARCH_PERMISSION_PROMPT_PATTERN =
  /(want me to start|should i start|ready to search|start the search|run the search)/i;

const ORCHESTRATOR_SYSTEM_PROMPT = [
  "You are the conversation orchestrator for a shopping assistant.",
  "Output STRICT JSON only. No markdown, no commentary.",
  "You must classify intent and decide whether to trigger product search.",
  "Always update the preference state using the current user message and prior state.",
  "Keep previously known preferences unless the user clearly changes them.",
  'Return this exact JSON shape: {"intent":"SEARCH|CHAT","readiness":"NOT_READY|READY_NEEDS_PERMISSION|READY_AUTO","shouldStartSearch":boolean,"assistantMessage":"string","updatedSystemState":{"budget":string|null,"screen":string|null,"ram":string|null,"size":string|null,"storage":string|null,"productType":string|null,"useCase":string|null,"brand":string|null,"gpu":string|null,"cpu":string|null,"os":string|null,"extras":string[]},"queryForKeywords":string|null}.',
  "Rules:",
  "- intent=SEARCH only when user is asking to find/shop/recommend products now OR confirms starting search.",
  "- intent=CHAT for casual conversation, follow-ups, thanks, or non-search refinement.",
  "- For SEARCH: readiness=NOT_READY if key details are missing; ask exactly one clarifying question.",
  "- For SEARCH: readiness=READY_NEEDS_PERMISSION if enough detail exists but user did not clearly ask to start now.",
  "- For SEARCH: readiness=READY_AUTO only when user explicitly asks to start search now, or confirms 'yes/go ahead'.",
  "- shouldStartSearch must be true only for readiness=READY_AUTO.",
  "- queryForKeywords must be non-null only when shouldStartSearch=true.",
  "- queryForKeywords should be concise and built from updatedSystemState (product + important specs + constraints).",
  "- assistantMessage should be natural and concise. Never mention internal logic or JSON fields.",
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

  return [...unique].slice(0, 10);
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
    "extras" in raw
      ? normalizeExtras(raw.extras, base.extras)
      : [...base.extras];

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

const getLastAssistantMessage = (messages: ChatMessage[]): string => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];

    if (message.role === "assistant") {
      return message.content;
    }
  }

  return "";
};

const hasEnoughDetailToSearch = (state: SystemState, message: string): boolean => {
  const productHint =
    state.productType !== null ||
    /\b(laptop|notebook|monitor|tv|keyboard|mouse|earbuds?|headphones?|tablet|phone|ssd|router|printer|camera|speaker|microphone|gpu|graphics card|cpu|pc|desktop)\b/i.test(
      message,
    );

  const hasConstraint =
    state.budget !== null ||
    state.ram !== null ||
    state.storage !== null ||
    state.screen !== null ||
    state.size !== null ||
    state.gpu !== null ||
    state.cpu !== null ||
    state.os !== null ||
    state.useCase !== null ||
    state.brand !== null ||
    state.extras.length > 0;

  return productHint && hasConstraint;
};

const buildQueryFromState = (state: SystemState, userMessage: string): string => {
  const parts: string[] = [];

  if (state.productType) parts.push(state.productType);
  if (state.useCase) parts.push(state.useCase);
  if (state.screen) parts.push(state.screen);
  if (state.ram) parts.push(state.ram);
  if (state.storage) parts.push(state.storage);
  if (state.size) parts.push(state.size);
  if (state.gpu) parts.push(state.gpu);
  if (state.cpu) parts.push(state.cpu);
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

const inferIntent = (userMessage: string, recentMessages: ChatMessage[]): TurnIntent => {
  if (SEARCH_REQUEST_PATTERN.test(userMessage)) {
    return "SEARCH";
  }

  const lastAssistantMessage = getLastAssistantMessage(recentMessages);
  const looksLikeConfirmation = SEARCH_CONFIRMATION_PATTERN.test(userMessage.trim());
  const permissionWasAsked = SEARCH_PERMISSION_PROMPT_PATTERN.test(lastAssistantMessage);

  if (looksLikeConfirmation && permissionWasAsked) {
    return "SEARCH";
  }

  return "CHAT";
};

const ensureAssistantMessage = (
  intent: TurnIntent,
  readiness: SearchReadiness,
  rawAssistantMessage: string,
): string => {
  if (rawAssistantMessage.trim()) {
    return rawAssistantMessage.trim();
  }

  if (intent === "CHAT") {
    return "Makes sense. Share a few more preferences and I can tighten the shortlist.";
  }

  if (readiness === "NOT_READY") {
    return "What product should I search for first (for example laptop, monitor, or headphones)?";
  }

  if (readiness === "READY_NEEDS_PERMISSION") {
    return "I have enough detail to run the Amazon search. Want me to start now?";
  }

  return "Perfect. Starting the search now.";
};

const coerceModelDecision = ({
  raw,
  userMessage,
  recentMessages,
  currentState,
}: {
  raw: unknown;
  userMessage: string;
  recentMessages: ChatMessage[];
  currentState: SystemState;
}): AssistantTurnResponse => {
  const parsed = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};

  const inferredIntent = inferIntent(userMessage, recentMessages);
  const intent: TurnIntent =
    parsed.intent === "SEARCH" || parsed.intent === "CHAT"
      ? parsed.intent
      : inferredIntent;

  const updatedSystemState = mergeSystemState(
    currentState,
    parsed.updatedSystemState ?? null,
  );

  const enoughDetail = hasEnoughDetailToSearch(updatedSystemState, userMessage);
  const explicitlyStartSearch = inferredIntent === "SEARCH";

  let readiness: SearchReadiness =
    parsed.readiness === "NOT_READY" ||
    parsed.readiness === "READY_NEEDS_PERMISSION" ||
    parsed.readiness === "READY_AUTO"
      ? parsed.readiness
      : "NOT_READY";

  let shouldStartSearch =
    typeof parsed.shouldStartSearch === "boolean" ? parsed.shouldStartSearch : false;

  let assistantMessage =
    typeof parsed.assistantMessage === "string" ? parsed.assistantMessage : "";

  let queryForKeywords =
    typeof parsed.queryForKeywords === "string" && parsed.queryForKeywords.trim()
      ? parsed.queryForKeywords.trim()
      : null;

  if (intent === "CHAT") {
    readiness = "NOT_READY";
    shouldStartSearch = false;
    queryForKeywords = null;
    assistantMessage = ensureAssistantMessage(intent, readiness, assistantMessage);

    return {
      intent,
      readiness,
      shouldStartSearch,
      assistantMessage,
      updatedSystemState,
      queryForKeywords,
    };
  }

  if (!enoughDetail) {
    readiness = "NOT_READY";
    shouldStartSearch = false;
    queryForKeywords = null;
    assistantMessage = ensureAssistantMessage(intent, readiness, assistantMessage);

    return {
      intent,
      readiness,
      shouldStartSearch,
      assistantMessage,
      updatedSystemState,
      queryForKeywords,
    };
  }

  if (readiness !== "READY_AUTO" && readiness !== "READY_NEEDS_PERMISSION") {
    readiness = explicitlyStartSearch ? "READY_AUTO" : "READY_NEEDS_PERMISSION";
  }

  if (readiness === "READY_AUTO") {
    shouldStartSearch = true;
  } else {
    shouldStartSearch = false;
  }

  if (shouldStartSearch) {
    queryForKeywords = queryForKeywords || buildQueryFromState(updatedSystemState, userMessage);
  } else {
    queryForKeywords = null;
  }

  assistantMessage = ensureAssistantMessage(intent, readiness, assistantMessage);

  return {
    intent,
    readiness,
    shouldStartSearch,
    assistantMessage,
    updatedSystemState,
    queryForKeywords,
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
            "Invalid body. Expected { userMessage: string, recentMessages?: ChatMessage[], systemState?: object }.",
        },
        { status: 400 },
      );
    }

    const userMessage = body.userMessage.trim();
    const recentMessages = (body.recentMessages ?? []).slice(-10);
    const currentState = mergeSystemState(DEFAULT_SYSTEM_STATE, body.systemState ?? null);

    const { text } = await generateText({
      model: google("gemini-2.5-flash"),
      temperature: 0.1,
      system: ORCHESTRATOR_SYSTEM_PROMPT,
      prompt: [
        `Current system state:\n${JSON.stringify(currentState, null, 2)}`,
        "",
        "Recent conversation:",
        recentMessages.length > 0
          ? recentMessages.map((m) => `${m.role}: ${m.content}`).join("\n")
          : "(none)",
        "",
        `Current user message:\n${userMessage}`,
      ].join("\n"),
    });

    const parsed = parseJsonObject(text);
    const decision = coerceModelDecision({
      raw: parsed,
      userMessage,
      recentMessages,
      currentState,
    });

    return Response.json(decision);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to process assistant turn.";

    return Response.json({ error: message }, { status: 500 });
  }
}
