import type { AmazonScrapeResult } from "~/lib/message-types"

// Amazon search HTML changes frequently. This parser intentionally uses a
// layered approach:
// 1) DOMParser path (cleaner and easier to maintain when available)
// 2) Regex fallback for environments where DOMParser is missing in the worker
// Both paths normalize output to a small stable shape.
// We scrape a full page of results; the Next.js app / AI picks the best 3.

/** Max items per page (Amazon typically shows ~48). Cap to avoid runaway parsing. */
const PAGE_SIZE = 48

export const parseAmazonSearchHtml = (html: string): AmazonScrapeResult[] => {
  const domResults = parseWithDomParser(html)

  if (domResults.length > 0) {
    // DOM got results; only use regex to fill gaps if we have few
    const regexResults =
      domResults.length < PAGE_SIZE ? parseWithRegex(html) : []
    const merged = dedupeByAsin([...domResults, ...regexResults])
    return merged.slice(0, PAGE_SIZE)
  }

  // No DOM results; rely on regex for the full page
  const regexResults = parseWithRegex(html)
  return dedupeByAsin(regexResults).slice(0, PAGE_SIZE)
}

const parseWithDomParser = (html: string): AmazonScrapeResult[] => {
  if (typeof DOMParser === "undefined") {
    return []
  }

  try {
    const doc = new DOMParser().parseFromString(html, "text/html")
    const cards = Array.from(
      doc.querySelectorAll<HTMLElement>(
        '[data-component-type="s-search-result"][data-asin]'
      )
    )

    const parsed: AmazonScrapeResult[] = []

    for (const card of cards) {
      const asin = (card.getAttribute("data-asin") || "").trim().toUpperCase()

      // Ignore empty placeholders and non-product rows.
      if (!isValidAsin(asin)) {
        continue
      }

      const title =
        card.querySelector("h2 a span")?.textContent?.trim() ||
        card.querySelector("h2 span")?.textContent?.trim() ||
        ""

      const offscreenPrice =
        card.querySelector(".a-price .a-offscreen")?.textContent?.trim() || ""

      const whole =
        card.querySelector(".a-price .a-price-whole")?.textContent?.trim() || ""
      const fraction =
        card.querySelector(".a-price .a-price-fraction")?.textContent?.trim() ||
        ""

      const price = normalizePrice(offscreenPrice, whole, fraction)

      const rawHref =
        card.querySelector("h2 a")?.getAttribute("href") ||
        card.querySelector("a.a-link-normal.s-no-outline")?.getAttribute(
          "href"
        ) ||
        ""

      const url = buildCanonicalAmazonUrl(rawHref, asin)

      if (!title || !price || !url) {
        continue
      }

      parsed.push({
        asin,
        title,
        price,
        url
      })

      if (parsed.length >= PAGE_SIZE) {
        break
      }
    }

    return dedupeByAsin(parsed)
  } catch {
    return []
  }
}

const parseWithRegex = (html: string): AmazonScrapeResult[] => {
  const results: AmazonScrapeResult[] = []

  // Pull search-result blocks. This is heuristic, but good enough for a
  // lightweight background scrape without a full browser automation stack.
  const cardRegex =
    /<div[^>]*data-component-type="s-search-result"[^>]*data-asin="([A-Z0-9]{10})"[^>]*>[\s\S]*?(?=<div[^>]*data-component-type="s-search-result"|$)/gi

  let match: RegExpExecArray | null

  while ((match = cardRegex.exec(html)) && results.length < PAGE_SIZE) {
    const asin = (match[1] || "").toUpperCase()
    const block = match[0]

    if (!isValidAsin(asin)) {
      continue
    }

    const linkMatch =
      block.match(/<h2[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>/i) ||
      block.match(/<a[^>]*href="([^"]*\/dp\/[A-Z0-9]{10}[^"]*)"[^>]*>/i)

    const rawTitle =
      block.match(/<h2[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/i)?.[1] ||
      block.match(/aria-label="([^"]+)"/i)?.[1] ||
      ""

    const offscreenPrice =
      block.match(
        /<span[^>]*class="[^"]*a-offscreen[^"]*"[^>]*>([^<]*\$[^<]*)<\/span>/i
      )?.[1] || ""

    const whole =
      block.match(/a-price-whole"[^>]*>([^<]+)</i)?.[1] || ""
    const fraction =
      block.match(/a-price-fraction"[^>]*>([^<]+)</i)?.[1] || ""

    const title = cleanText(rawTitle)
    const price = normalizePrice(cleanText(offscreenPrice), whole, fraction)
    const url = buildCanonicalAmazonUrl(linkMatch?.[1] || "", asin)

    if (!title || !price || !url) {
      continue
    }

    results.push({
      asin,
      title,
      price,
      url
    })
  }

  return dedupeByAsin(results)
}

const normalizePrice = (
  offscreenPrice: string,
  wholePart: string,
  fractionPart: string
): string => {
  if (offscreenPrice) {
    return cleanText(offscreenPrice)
  }

  const whole = wholePart.replace(/[^\d,]/g, "").trim()
  const fraction = fractionPart.replace(/[^\d]/g, "").trim()

  if (!whole) {
    return ""
  }

  return fraction ? `$${whole}.${fraction}` : `$${whole}`
}

export const buildCanonicalAmazonUrl = (
  rawHref: string,
  fallbackAsin?: string
): string => {
  // We only return a canonical /dp/:asin URL to avoid leaking Amazon tracking
  // query params like ?ref=... back to the host app.
  const asinFromHref =
    rawHref.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)?.[1]?.toUpperCase() ||
    rawHref.match(/([A-Z0-9]{10})/i)?.[1]?.toUpperCase()

  const asin = (asinFromHref || fallbackAsin || "").toUpperCase()

  if (!isValidAsin(asin)) {
    return ""
  }

  return `https://www.amazon.ca/dp/${asin}`
}

const dedupeByAsin = (items: AmazonScrapeResult[]): AmazonScrapeResult[] => {
  const seen = new Set<string>()

  return items.filter((item) => {
    if (seen.has(item.asin)) {
      return false
    }

    seen.add(item.asin)
    return true
  })
}

const isValidAsin = (value: string): boolean => /^[A-Z0-9]{10}$/.test(value)

const cleanText = (value: string): string =>
  decodeHtmlEntities(
    value
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  )

const decodeHtmlEntities = (value: string): string =>
  value.replace(
    /&(#x?[0-9a-f]+|amp|quot|apos|lt|gt|nbsp);/gi,
    (_match, entity: string) => {
      const normalized = entity.toLowerCase()

      if (normalized === "amp") return "&"
      if (normalized === "quot") return '"'
      if (normalized === "apos") return "'"
      if (normalized === "lt") return "<"
      if (normalized === "gt") return ">"
      if (normalized === "nbsp") return " "

      if (normalized.startsWith("#x")) {
        const codePoint = Number.parseInt(normalized.slice(2), 16)
        return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : ""
      }

      if (normalized.startsWith("#")) {
        const codePoint = Number.parseInt(normalized.slice(1), 10)
        return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : ""
      }

      return ""
    }
  )

