/**
 * POST /api/rerank
 *
 * Thin HTTP wrapper over `rerankProducts` in ./service. The agent imports the
 * function in-process; this route exists for direct calls and for testing the
 * ranking in isolation. See ./README.md for the deterministic-vs-AI split.
 *
 * Body: { intent: string, candidates: [{ asin, title, price?, specs? }] }
 * 200:  { data: [{ asin, score, reason, tradeoff, rank }] }
 *
 * The service degrades instead of failing, so a model outage still returns 200
 * with the input order and null scores.
 */

import { isRerankInput, rerankProducts } from "./service";

export async function POST(request: Request) {
  let body: unknown;

  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  if (!isRerankInput(body)) {
    return Response.json(
      {
        error:
          "Expected { intent: string, candidates: Array<{ asin: string, title: string, price?: string, specs?: object }> }.",
      },
      { status: 400 },
    );
  }

  const data = await rerankProducts(body);

  return Response.json({ data });
}
