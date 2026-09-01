import { google } from "@ai-sdk/google";
import { generateText } from "ai";

type KeywordsRequestBody = {
  userMessage: string;
  recentMessages?: { role: "user" | "assistant"; content: string }[];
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

const isValidBody = (value: unknown): value is KeywordsRequestBody => {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.userMessage === "string" && v.userMessage.trim().length > 0;
};

const KEYWORDS_SYSTEM = `You turn messy, detailed user requests into concise, effective Amazon search keywords.

Rules:
- Remove conversational filler: "I want", "Can you find", "Looking for", etc.
- Keep important constraints and specs when available: budget, OLED, RTX 4080, 32GB, 16-inch, etc.
- Prefer a focused keyword string (roughly 4-10 terms).
- Keep budget intent explicit using terms like "under $X" or "around $X" when a budget is provided.
- Prefer modern/current-generation hardware terms unless the user explicitly asks for older generations.
- Output ONLY the keywords, separated by spaces. Nothing else—no quotes, bullets, or explanation.`;

const buildStateContext = (
  systemState: KeywordsRequestBody["systemState"],
): string => {
  if (!systemState || typeof systemState !== "object") {
    return "";
  }

  const parts: string[] = [];

  const pushIfString = (label: string, value: unknown) => {
    if (typeof value !== "string") {
      return;
    }

    const trimmed = value.trim();
    if (!trimmed) {
      return;
    }

    parts.push(`${label}: ${trimmed}`);
  };

  pushIfString("productType", systemState.productType);
  pushIfString("useCase", systemState.useCase);
  pushIfString("budget", systemState.budget);
  pushIfString("screen", systemState.screen);
  pushIfString("ram", systemState.ram);
  pushIfString("storage", systemState.storage);
  pushIfString("size", systemState.size);
  pushIfString("gpu", systemState.gpu);
  pushIfString("cpu", systemState.cpu);
  pushIfString("os", systemState.os);
  pushIfString("brand", systemState.brand);

  if (Array.isArray(systemState.extras)) {
    const extras = systemState.extras
      .filter((item) => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);

    if (extras.length > 0) {
      parts.push(`extras: ${extras.join(", ")}`);
    }
  }

  if (parts.length === 0) {
    return "";
  }

  return "\nKnown preference state:\n" + parts.join("\n");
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
        { error: "Invalid body. Expected { userMessage: string }." },
        { status: 400 },
      );
    }

    const { userMessage, recentMessages = [], systemState } = body;
    const context =
      recentMessages.length > 0
        ? "\nRecent conversation (use for context):\n" +
          recentMessages
            .slice(-6)
            .map((m) => `${m.role}: ${m.content}`)
            .join("\n")
        : "";
    const stateContext = buildStateContext(systemState);

    const { text } = await generateText({
      model: google("gemini-2.5-flash"),
      temperature: 0.1,
      system: KEYWORDS_SYSTEM,
      prompt: `User request${context ? " (with context)" : ""}:\n${userMessage.trim()}${context}${stateContext}\n\nOutput focused keyword string only:`,
    });

    const keywords = text.trim().replace(/\s+/g, " ");
    if (!keywords) {
      return Response.json(
        { error: "Could not extract keywords." },
        { status: 422 },
      );
    }

    return Response.json({ keywords });
  } catch (error) {
    const msg =
      error instanceof Error ? error.message : "Failed to extract keywords.";
    return Response.json({ error: msg }, { status: 500 });
  }
}
