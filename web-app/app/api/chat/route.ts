import { google } from "@ai-sdk/google";
import { streamText } from "ai";

type AmazonScrapeResult = {
  asin: string;
  title: string;
  price: string;
  url: string;
};

type ChatRequestBody = {
  query: string;
  scrapedData: AmazonScrapeResult[];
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

const isValidBody = (value: unknown): value is ChatRequestBody => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<ChatRequestBody>;

  return (
    typeof candidate.query === "string" &&
    candidate.query.trim().length > 0 &&
    Array.isArray(candidate.scrapedData) &&
    candidate.scrapedData.every(isAmazonScrapeResult)
  );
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
          error: "Invalid request body. Expected { query: string, scrapedData: AmazonScrapeResult[] }.",
        },
        { status: 400 },
      );
    }

    const sanitizedQuery = body.query.trim();
    const scrapedData = body.scrapedData;

    const result = streamText({
      model: google("gemini-2.5-flash"),
      temperature: 0.25,
      system: [
        "You are a brutally honest tech consultant.",
        "Be concise, practical, and decisive.",
        "Analyze the provided scraped Amazon JSON and pick ONE best option for the user's request.",
        "If all options are bad fits, say so plainly and choose the least-bad option.",
        "Use markdown output only.",
        "Do not invent specs that are not present in the scraped data.",
        "Do not output raw source URLs from the scraped JSON.",
        "You must include exactly one affiliate link line for the recommended product using this exact format (replace {ASIN} only):",
        "[View on Amazon]   -    (https://amazon.ca/dp/{ASIN}?tag=vaibhavtech-20)",
      ].join(" "),
      prompt: [
        `User query: ${sanitizedQuery}`,
        "",
        "Scraped Amazon JSON:",
        JSON.stringify(scrapedData, null, 2),
        "",
        "Output requirements:",
        "- Keep it concise (roughly 6-12 lines).",
        "- Start with a clear recommendation headline.",
        "- Mention why it wins (price/value/fit) using only available data.",
        "- Mention one caveat.",
        "- Include the exact affiliate link line with the selected ASIN.",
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
