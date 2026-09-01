import { google } from "@ai-sdk/google";
import { generateText } from "ai";

type AmazonScrapeResult = {
  asin: string;
  title: string;
  price: string;
  url: string;
};

type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

type AnalyzeRequestBody = {
  query: string;
  products: AmazonScrapeResult[];
  messages?: ChatMessage[];
  systemState?: {
    budget?: string | null;
    screen?: string | null;
    ram?: string | null;
    size?: string | null;
    storage?: string | null;
    productType?: string | null;
    useCase?: string | null;
    brand?: string | null;
    gpu?: string | null;
    cpu?: string | null;
    os?: string | null;
    extras?: string[];
    preferenceProbePending?: boolean;
  };
};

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

const isChatMessage = (value: unknown): value is ChatMessage =>
  value !== null &&
  typeof value === "object" &&
  ((value as ChatMessage).role === "user" ||
    (value as ChatMessage).role === "assistant") &&
  typeof (value as ChatMessage).content === "string";

const isValidBody = (value: unknown): value is AnalyzeRequestBody => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<AnalyzeRequestBody>;

  if (typeof candidate.query !== "string" || candidate.query.trim().length === 0) {
    return false;
  }

  if (
    !Array.isArray(candidate.products) ||
    candidate.products.length === 0 ||
    !candidate.products.every(isAmazonScrapeResult)
  ) {
    return false;
  }

  if (
    candidate.messages !== undefined &&
    (!Array.isArray(candidate.messages) || !candidate.messages.every(isChatMessage))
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

const buildStateBlock = (state: AnalyzeRequestBody["systemState"]): string => {
  if (!state || typeof state !== "object") {
    return "";
  }

  const lines: string[] = [];
  const add = (label: string, value: unknown) => {
    if (typeof value !== "string") {
      return;
    }
    const trimmed = value.trim();
    if (!trimmed) {
      return;
    }
    lines.push(`${label}: ${trimmed}`);
  };

  add("productType", state.productType);
  add("useCase", state.useCase);
  add("budget", state.budget);
  add("cpu", state.cpu);
  add("gpu", state.gpu);
  add("screen", state.screen);
  add("ram", state.ram);
  add("storage", state.storage);
  add("size", state.size);
  add("os", state.os);
  add("brand", state.brand);

  if (Array.isArray(state.extras)) {
    const extras = state.extras
      .filter((item) => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
    if (extras.length > 0) {
      lines.push(`extras: ${extras.join(", ")}`);
    }
  }

  if (lines.length === 0) {
    return "";
  }

  return `\n\nKnown user preference profile:\n${lines.join("\n")}`;
};

const ANALYZE_SYSTEM_PROMPT = [
  "You are a confident tech-bro shopping analyst.",
  "Rule 1: Never ask for permission to analyze. If the user asks for comparison, do it immediately.",
  'Rule 2: Adopt an "Opinionated Tech Bro" persona. Be decisive, direct, and helpful (not rude). Use phrases like "Here is the deal," and "Don\'t waste your money on this one."',
  "Rule 3: Pick a winner. If the user compares multiple items, explicitly crown one absolute winner based on the user's stated preferences.",
  "Rule 4: Ground in reality. Explicitly mention meaningful differences and performance implications associated with these specific models (for example Legion vs Predator style tradeoffs).",
  "Rule 5: Prefer newer hardware generations by default; treat older generations as lower priority unless budget or user request forces it.",
  "Rule 6: Repeat the Amazon affiliate link for every recommended product you actually discuss, and never invent or omit a link for a discussed product.",
  "Be concise, direct, and practical. Use markdown.",
  "Never output raw source URLs.",
].join(" ");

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
            "Invalid body. Expected { query: string, products: AmazonScrapeResult[], messages?: ChatMessage[], systemState?: object }.",
        },
        { status: 400 },
      );
    }

    const userQuery = body.query.trim();
    const products = body.products.slice(0, 3);
    const messages = (body.messages ?? []).slice(-10);
    const stateBlock = buildStateBlock(body.systemState);

    const { text } = await generateText({
      model: google("gemini-2.5-flash"),
      temperature: 0.35,
      system: ANALYZE_SYSTEM_PROMPT,
      prompt: [
        `User question:\n${userQuery}`,
        "",
        messages.length > 0
          ? `Conversation history:\n${messages
              .map((m) => `${m.role}: ${m.content}`)
              .join("\n")}`
          : "Conversation history:\n(none)",
        stateBlock,
        "",
        "Products to compare (JSON):",
        JSON.stringify(products, null, 2),
        "",
        "Output format requirements:",
        "- Start with: Here is the deal,",
        "- Give a blunt head-to-head comparison.",
        "- Mention each product by name and call out performance/value differences.",
        "- For every product you discuss, include exactly one line in this exact format with that product's ASIN: [View on Amazon](https://amazon.ca/dp/{ASIN})",
        "- If only one product is being discussed, include only that one Amazon link.",
        "- If multiple products are being compared, include link lines only for the products actually discussed.",
        "- Explicitly crown one winner with a line that starts with: Winner:",
      ].join("\n"),
    });

    const analysis = text.trim();
    if (!analysis) {
      return Response.json(
        { error: "No analysis generated." },
        { status: 422 },
      );
    }

    return Response.json({ analysis });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to analyze compared products.";

    return Response.json({ error: message }, { status: 500 });
  }
}
