import type { PlasmoCSConfig } from "plasmo"

import type {
  BackgroundScrapeResponse,
  ScrapeErrorPageMessage,
  ScrapeSuccessPageMessage
} from "~/lib/message-types"
import { isStartScrapePageMessage } from "~/lib/message-types"

export const config: PlasmoCSConfig = {
  // Inject only into your app pages. Add your production domain when ready.
  matches: [
    "http://localhost:3000/*"
    // "https://your-production-domain.com/*"
  ],
  all_frames: false,
  run_at: "document_start"
}

// Content script bridge:
// Page (Next.js) -> window.postMessage -> Content Script -> chrome.runtime.sendMessage
// -> Background Worker -> scrape + parse -> Content Script -> window.postMessage -> Page

window.addEventListener("message", (event: MessageEvent) => {
  // Ignore messages from iframes/other contexts. We only trust the same window.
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

    const successPayload: ScrapeSuccessPageMessage = {
      type: "SCRAPE_SUCCESS",
      data: response.data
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
