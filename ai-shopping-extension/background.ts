import { parseAmazonSearchHtml } from "~/lib/amazon-parser"
import type {
  BackgroundScrapeRequest,
  BackgroundScrapeResponse
} from "~/lib/message-types"
import { isStartScrapePageMessage } from "~/lib/message-types"

// Background service worker:
// - receives a scrape command from the content script
// - fetches Amazon search HTML with native fetch()
// - parses the top product cards
// - returns structured JSON to the content script

chrome.runtime.onMessage.addListener(
  (
    message: BackgroundScrapeRequest,
    _sender,
    sendResponse: (response: BackgroundScrapeResponse) => void
  ) => {
    if (!isStartScrapePageMessage(message)) {
      return
    }

    void handleScrape(message.query)
      .then((data) => {
        sendResponse({
          ok: true,
          data
        })
      })
      .catch((error: unknown) => {
        const message =
          error instanceof Error ? error.message : "Unknown scraping error"

        sendResponse({
          ok: false,
          error: message
        })
      })

    // Tell Chrome we will reply asynchronously after fetch() completes.
    return true
  }
)

const handleScrape = async (query: string) => {
  const trimmedQuery = query.trim()

  if (!trimmedQuery) {
    throw new Error("Query is empty")
  }

  const url = `https://www.amazon.ca/s?k=${encodeURIComponent(trimmedQuery)}`
  const response = await fetch(url, {
    method: "GET",
    credentials: "omit",
    redirect: "follow"
  })

  if (!response.ok) {
    throw new Error(`Amazon request failed with ${response.status}`)
  }

  const html = await response.text()
  const results = parseAmazonSearchHtml(html)

  if (results.length === 0) {
    throw new Error("No Amazon products could be parsed from the response")
  }

  return results
}
