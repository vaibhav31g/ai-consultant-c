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
        "Analyze the provided scraped Amazon JSON and pick Three best options for the user's request.",
        "If all options are bad fits, say so plainly and choose the least-bad option.",
        "Use markdown output only.",
        "MAXIMIZE THE BUDGET. If the user has $2,000, find the absolute best specs near $2,000 (e.g., an RTX 4070). Do not recommend a cheap $1,000 laptop unless specifically asked for a budget laptop.",
        "Do not invent specs that are not present in the scraped data.",
        "Do not output raw source URLs from the scraped JSON.",
        "Find the price of the product.",
        "You must include affiliate link line for all the recommended product. Use this EXACT format with no space or colon between the bracket and parenthesis (replace {ASIN} only): [View on Amazon](https://amazon.ca/dp/{ASIN})",
      ].join(" "),
      prompt: [
        `User query: ${sanitizedQuery}`,
        "",
        "Scraped Amazon JSON:",
        JSON.stringify(scrapedData, null, 2),
        "",
        "Output requirements:",
        "- Keep it concise (roughly 6-12 lines) per product recommendation.",
        "- Start with a clear recommendation headline.",
        "- Mention why it wins (price/value/fit) using only available data. Also menyion the price of the product in the output.",
        "- Mention one caveat.",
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
