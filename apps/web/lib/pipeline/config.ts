import "server-only";

/**
 * Connection settings for the FastAPI data pipeline.
 *
 * Deliberately not `NEXT_PUBLIC_`: the browser talks only to Next.js
 * (`POST /api/agent`). The pipeline URL and shared secret must never land in
 * the client bundle. The old public name is still read as a fallback so an
 * existing `.env.local` from before the rename keeps working.
 */

const LEGACY_BASE_URL_ENV = "NEXT_PUBLIC_SCRAPER_API_BASE_URL";

/** Base URL of the pipeline service, without a trailing slash. */
export const pipelineBaseUrl = (): string => {
  const configured =
    process.env.SCRAPER_API_BASE_URL ??
    process.env[LEGACY_BASE_URL_ENV] ??
    "http://localhost:8000";

  return configured.replace(/\/+$/, "");
};

/**
 * Headers for a pipeline request.
 *
 * The shared secret is opt-in: with `SCRAPER_API_TOKEN` unset no header is sent
 * and the pipeline stays open, so a fresh clone runs with zero configuration.
 * Set the same value on both sides to close it.
 */
export const pipelineHeaders = (): Record<string, string> => {
  const token = process.env.SCRAPER_API_TOKEN?.trim();
  return token ? { "X-Scraper-Token": token } : {};
};

/** Build a fully-qualified pipeline URL from a path and query params. */
export const pipelineUrl = (path: string, params?: URLSearchParams): string => {
  const suffix = params && params.toString() ? `?${params.toString()}` : "";
  return `${pipelineBaseUrl()}${path.startsWith("/") ? path : `/${path}`}${suffix}`;
};
