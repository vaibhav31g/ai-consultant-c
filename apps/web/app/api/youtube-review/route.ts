import { getYouTubeReviewSummary } from "./service";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const modelName = searchParams.get("model_name")?.trim() ?? "";

    const result = await getYouTubeReviewSummary(modelName);

    if (!result.ok) {
      return Response.json({ error: result.error }, { status: result.status });
    }

    return Response.json(result.data);
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Failed to summarize YouTube review signal.";

    return Response.json({ error: message }, { status: 500 });
  }
}
