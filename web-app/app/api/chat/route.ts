import { google } from "@ai-sdk/google";
import { streamText } from "ai";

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

type ChatRequestBody = {
  query: string;
  scrapedData: AmazonScrapeResult[];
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

const isChatMessage = (v: unknown): v is ChatMessage =>
  v !== null &&
  typeof v === "object" &&
  typeof (v as ChatMessage).role === "string" &&
  ((v as ChatMessage).role === "user" || (v as ChatMessage).role === "assistant") &&
  typeof (v as ChatMessage).content === "string";

const isValidBody = (value: unknown): value is ChatRequestBody => {
  if (!value || typeof value !== "object") return false;
  const c = value as Partial<ChatRequestBody>;
  if (typeof c.query !== "string" || c.query.trim().length === 0) return false;
  if (!Array.isArray(c.scrapedData) || !c.scrapedData.every(isAmazonScrapeResult))
    return false;
  if (c.messages !== undefined) {
    if (!Array.isArray(c.messages) || !c.messages.every(isChatMessage)) return false;
  }
  if (
    c.systemState !== undefined &&
    (c.systemState === null || typeof c.systemState !== "object")
  ) {
    return false;
  }
  return true;
};

const buildStateBlock = (systemState: ChatRequestBody["systemState"]): string => {
  if (!systemState || typeof systemState !== "object") {
    return "";
  }

  const lines: string[] = [];
  const pushIfValue = (label: string, value: unknown) => {
    if (typeof value !== "string") {
      return;
    }
    const trimmed = value.trim();
    if (!trimmed) {
      return;
    }
    lines.push(`${label}: ${trimmed}`);
  };

  pushIfValue("productType", systemState.productType);
  pushIfValue("useCase", systemState.useCase);
  pushIfValue("budget", systemState.budget);
  pushIfValue("screen", systemState.screen);
  pushIfValue("ram", systemState.ram);
  pushIfValue("storage", systemState.storage);
  pushIfValue("size", systemState.size);
  pushIfValue("gpu", systemState.gpu);
  pushIfValue("cpu", systemState.cpu);
  pushIfValue("os", systemState.os);
  pushIfValue("brand", systemState.brand);

  if (Array.isArray(systemState.extras)) {
    const extras = systemState.extras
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

  return `\n\nKnown preference state (apply these unless user changed them):\n${lines.join("\n")}`;
};

export async function POST(request: Request) {
  try {
    if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
      return Response.json(
        {
          error: "Missing GOOGLE_GENERATIVE_AI_API_KEY.",
        },
        { status: 500 },
      );
    }

    const body: unknown = await request.json();

    if (!isValidBody(body)) {
      return Response.json(
        {
          error: "Invalid request body. Expected { query: string, scrapedData: AmazonScrapeResult[], messages?: ChatMessage[] }.",
        },
        { status: 400 },
      );
    }

    const sanitizedQuery = body.query.trim();
    const scrapedData = body.scrapedData;
    const messages = body.messages ?? [];
    const stateBlock = buildStateBlock(body.systemState);

    const contextBlock =
      messages.length > 0
        ? `\n\nConversation history (use for context—earlier questions, budget, preferences):\n${messages
            .map((m) => `${m.role}: ${m.content}`)
            .join("\n")}`
        : "";

    const result = streamText({
      model: google("gemini-2.5-flash"),
      temperature: 0.45,
      system: [
        "You are a sharp, helpful tech consultant with confident tech-bro energy.",
        "Sound casual and human, not stiff or robotic.",
        "Use the full conversation context so your answers stay relevant and coherent.",
        "Analyze the provided scraped Amazon JSON and pick Three best options for the user's request.",
        "If all options are bad fits, say so plainly and choose the least-bad option.",
        "Use markdown only. Be concise (roughly 6–12 lines per product).",
        "MAXIMIZE THE BUDGET. If the user has $2,000, prioritize strongest specs close to that budget, not cheap under-specced picks.",
        "Prefer modern hardware generations by default. Treat older GPU generations (including RTX 40-series and below) as lower priority unless user explicitly asks for them or budget forces it.",
        "Do not turn this into an interview; only ask follow-up questions if absolutely necessary.",
        "Do not invent specs that are not present in the scraped data.",
        "Never recommend duplicate laptop families. If two listings are the same base model with only differences in RAM, storage, CPU, GPU tier, seller bundle text, or punctuation, treat them as one laptop and pick only the single best variant.",
        "Do not output raw source URLs from the scraped JSON.",
        "Find the price of the product.",
        "You must include affiliate link line for all the recommended product. Use this EXACT format with no space or colon between the bracket and parenthesis (replace {ASIN} only): [View on Amazon](https://amazon.ca/dp/{ASIN})",
      ].join(" "),
      prompt: [
        `User query: ${sanitizedQuery}${contextBlock}${stateBlock}`,
        "",
        "Scraped Amazon JSON:",
        JSON.stringify(scrapedData, null, 2),
        "",
        "Output requirements:",
        "- Keep it concise (roughly 6-12 lines) per product recommendation.",
        "- Start with a clear recommendation headline.",
        "- Mention why it wins (price/value/fit) using only available data. Also menyion the price of the product in the output.",
        "- Mention one caveat.",
        "- Do not recommend two variants of the same base laptop family. If duplicates appear in the scraped data, keep only the strongest single variant.",
        "- Include exactly one line in this form for every recommended product (no space or colon between ] and (): [View on Amazon](https://amazon.ca/dp/{ASIN}) with the chosen product's ASIN.",
      ].join("\n"),
    });

    return result.toTextStreamResponse({
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
      },
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unexpected error while generating recommendation.";

    return Response.json(
      {
        error: message,
      },
      { status: 500 },
    );
  }
}
