import type { PlasmoCSConfig } from "plasmo"

import type {
  BackgroundScrapeResponse,
  ScrapeErrorPageMessage,
  ScrapeSuccessPageMessage
} from "~/lib/message-types"
import { isStartScrapePageMessage } from "~/lib/message-types"
import { parseAmazonSearchHtml } from "~/lib/amazon-parser" // <-- ADDED IMPORT

export const config: PlasmoCSConfig = {
  matches: ["http://localhost:3000/*"],
  all_frames: false,
  run_at: "document_start"
}

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window) {
    return
  }

  if (!isStartScrapePageMessage(event.data)) {
    return
  }

  void forwardScrapeRequest(event.data.query)
})

const forwardScrapeRequest = async (query: string) => {
  try {
    const response = await sendMessageToBackground({
      type: "START_SCRAPE",
      query
    })

    if (response.ok === false) {
      throw new Error(response.error)
    }

    // --- THE PARSER SHIFT IS HERE ---
    // The background script just handed us raw HTML. 
    // We parse it here in the browser where DOMParser exists!
    const rawHtml = response.data as unknown as string;
    const parsedData = parseAmazonSearchHtml(rawHtml);

    if (parsedData.length === 0) {
       throw new Error("No Amazon products could be parsed from the raw HTML.");
    }

    const successPayload: ScrapeSuccessPageMessage = {
      type: "SCRAPE_SUCCESS",
      data: parsedData // Hand the clean, extracted JSON to Next.js
    }

    window.postMessage(successPayload, window.location.origin)
  } catch (error: unknown) {
    const errorPayload: ScrapeErrorPageMessage = {
      type: "SCRAPE_ERROR",
      error: error instanceof Error ? error.message : "Unknown scrape error"
    }

    window.postMessage(errorPayload, window.location.origin)
  }
}

const sendMessageToBackground = (
  message: { type: "START_SCRAPE"; query: string }
): Promise<BackgroundScrapeResponse> =>
  new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response?: BackgroundScrapeResponse) => {
      const runtimeError = chrome.runtime.lastError

      if (runtimeError) {
        reject(new Error(runtimeError.message))
        return
      }

      if (!response) {
        reject(new Error("No response received from background worker"))
        return
      }

      resolve(response)
    })
  })
