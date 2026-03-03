import { google } from "@ai-sdk/google";
import { generateText } from "ai";

type KeywordsRequestBody = {
  userMessage: string;
  recentMessages?: { role: "user" | "assistant"; content: string }[];
};

const isValidBody = (value: unknown): value is KeywordsRequestBody => {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.userMessage === "string" && v.userMessage.trim().length > 0;
};

const KEYWORDS_SYSTEM = `You turn messy, detailed user requests into 3–4 (more words if needed for all the specifications , try not to go above 7 words) effective Amazon search keywords.

Rules:
- Remove conversational filler: "I want", "Can you find", "Looking for", etc.
- Remove budget/price info (we handle that later when recommending).
- Keep technical specs: OLED, RTX 4080, 32GB, mechanical keyboard, etc.
- Output ONLY the keywords, separated by spaces. Nothing else—no quotes, bullets, or explanation.`;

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

    const { userMessage, recentMessages = [] } = body;
    const context =
      recentMessages.length > 0
        ? "\nRecent conversation (use for context):\n" +
          recentMessages
            .slice(-6)
            .map((m) => `${m.role}: ${m.content}`)
            .join("\n")
        : "";

    const { text } = await generateText({
      model: google("gemini-2.5-flash"),
      temperature: 0.1,
      system: KEYWORDS_SYSTEM,
      prompt: `User request${context ? " (with context)" : ""}:\n${userMessage.trim()}\n\nOutput 3–4(more words if needed for all the specifications , try not to go above 7 words) keywords only:`,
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
