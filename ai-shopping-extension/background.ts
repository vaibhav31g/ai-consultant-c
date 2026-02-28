import type {
  BackgroundScrapeRequest,
  BackgroundScrapeResponse
} from "~/lib/message-types"
import { isStartScrapePageMessage } from "~/lib/message-types"

// Background service worker:
// - receives a scrape command from the content script
// - fetches Amazon search HTML with native fetch() & human headers
// - returns RAW HTML to the content script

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
      .then((htmlData) => {
        sendResponse({
          ok: true,
          data: htmlData as any // Passing string instead of array, ignoring type for the bridge
        })
      })
      .catch((error: unknown) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : "Unknown scraping error"
        })
      })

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
    credentials: "include", 
    headers: {
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      "Cache-Control": "max-age=0",
      "Sec-Ch-Ua": '"Chromium";v="122", "Not(A:Brand";v="24", "Google Chrome";v="122"',
      "Sec-Ch-Ua-Mobile": "?0",
      "Sec-Ch-Ua-Platform": '"macOS"',
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "same-origin",
      "Upgrade-Insecure-Requests": "1"
    }
  })

  if (!response.ok) {
    throw new Error(`Amazon request failed with ${response.status}`)
  }

  const html = await response.text()

  if (html.includes("To discuss automated access to Amazon data please contact")) {
     throw new Error("Amazon blocked the request with a CAPTCHA.");
  }

  // We DO NOT parse here anymore. We return the raw string.
  return html
}