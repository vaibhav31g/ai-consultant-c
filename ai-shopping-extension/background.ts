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
  
  // THE FIX: Aggressive Human Spoofing Headers
  const response = await fetch(url, {
    method: "GET",
    credentials: "include", // Use the browser's cookies to prove you are human
    headers: {
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      "Cache-Control": "max-age=0",
      "Sec-Ch-Ua": '"Chromium";v="122", "Not(A:Brand";v="24", "Google Chrome";v="122"',
      "Sec-Ch-Ua-Mobile": "?0",
      "Sec-Ch-Ua-Platform": '"macOS"',
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "same-origin",
      "Sec-Fetch-User": "?1",
      "Upgrade-Insecure-Requests": "1"
    }
  })

  if (!response.ok) {
    throw new Error(`Amazon request failed with ${response.status}`)
  }

  const html = await response.text()
  console.log("RAW HTML SNIPPET:", html.substring(0, 1500));
  
  // Quick debugging log so you can see if Amazon still sent a CAPTCHA
  if (html.includes("To discuss automated access to Amazon data please contact")) {
     console.error("🚨 AMAZON CAPTCHA TRIGGERED IN BACKGROUND WORKER");
     throw new Error("Amazon blocked the request with a CAPTCHA.");
  }

  const results = parseAmazonSearchHtml(html)

  if (results.length === 0) {
    throw new Error("No Amazon products could be parsed from the response")
  }

  return results
}
