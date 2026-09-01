import {
  enrichSpecsWithAI,
  isProductForExtractionArray,
  type ProductForExtraction,
} from "./service";

const MAX_PRODUCTS = 24;

const readProducts = (body: unknown): ProductForExtraction[] | null => {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return null;
  }

  const candidate = (body as { products?: unknown }).products;
  if (!isProductForExtractionArray(candidate)) {
    return null;
  }

  return candidate.slice(0, MAX_PRODUCTS);
};

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => null);
    const products = readProducts(body);

    if (!products) {
      return Response.json(
        {
          error:
            "Request body must be { products: [{ asin, title, detail_text?, missing_spec_fields?, specs? }] }.",
        },
        { status: 400 },
      );
    }

    const data = await enrichSpecsWithAI(products);

    return Response.json({ data });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to extract specs.";

    return Response.json({ error: message }, { status: 500 });
  }
}
