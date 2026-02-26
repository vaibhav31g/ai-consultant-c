// Shared message and data contracts used by the content script, service worker,
// and the host website via window.postMessage.

export type AmazonScrapeResult = {
  asin: string
  title: string
  price: string
  url: string
}

export type StartScrapePageMessage = {
  type: "START_SCRAPE"
  query: string
}

export type ScrapeSuccessPageMessage = {
  type: "SCRAPE_SUCCESS"
  data: AmazonScrapeResult[]
}

export type ScrapeErrorPageMessage = {
  type: "SCRAPE_ERROR"
  error: string
}

export type BackgroundScrapeRequest = {
  type: "START_SCRAPE"
  query: string
}

export type BackgroundScrapeResponse =
  | {
      ok: true
      data: AmazonScrapeResult[]
    }
  | {
      ok: false
      error: string
    }

export const isStartScrapePageMessage = (
  value: unknown
): value is StartScrapePageMessage => {
  if (!value || typeof value !== "object") {
    return false
  }

  const candidate = value as Partial<StartScrapePageMessage>

  return (
    candidate.type === "START_SCRAPE" &&
    typeof candidate.query === "string" &&
    candidate.query.trim().length > 0
  )
}

