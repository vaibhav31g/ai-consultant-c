/**
 * Shared configuration for talking to the FastAPI scraper service.
 *
 * The variable is intentionally NOT `NEXT_PUBLIC_`: since the agent rewrite the
 * browser never calls the scraper directly — only server-side route handlers do
 * — so the base URL and the shared secret must never be inlined into the client
 * bundle. The old public name is still read as a fallback so an existing
 * `.env.local` from before the rename keeps working.
 */

const LEGACY_BASE_URL_ENV = "NEXT_PUBLIC_SCRAPER_API_BASE_URL";

/** Base URL of the scraper service, without a trailing slash. */
export const scraperBaseUrl = (): string => {
  const configured =
    process.env.SCRAPER_API_BASE_URL ??
    process.env[LEGACY_BASE_URL_ENV] ??
    "http://localhost:8000";

  return configured.replace(/\/+$/, "");
};

/**
 * Headers for a scraper request.
 *
 * The shared secret is opt-in: with `SCRAPER_API_TOKEN` unset no header is sent
 * and the scraper stays open, so a fresh clone runs with zero configuration.
 * Set the same value on both sides to close it.
 */
export const scraperHeaders = (): Record<string, string> => {
  const token = process.env.SCRAPER_API_TOKEN?.trim();
  return token ? { "X-Scraper-Token": token } : {};
};

/** Build a fully-qualified scraper URL from a path and query params. */
export const scraperUrl = (path: string, params?: URLSearchParams): string => {
  const suffix = params && params.toString() ? `?${params.toString()}` : "";
  return `${scraperBaseUrl()}${path.startsWith("/") ? path : `/${path}`}${suffix}`;
};
