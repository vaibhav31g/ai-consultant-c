from __future__ import annotations

import asyncio
import re
from html import unescape
from typing import Any, Iterable, List
from urllib.parse import quote_plus

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from scrapling.fetchers import StealthyFetcher

PAGE_SIZE = 48
CAPTCHA_BLOCK_MARKER = "To discuss automated access to Amazon data please contact"
ASIN_PATTERN = re.compile(r"^[A-Z0-9]{10}$")


class AmazonScrapeResult(BaseModel):
    asin: str
    title: str
    price: str
    url: str


class ScrapeResponse(BaseModel):
    data: List[AmazonScrapeResult]


app = FastAPI(title="Amazon Scraper API", version="1.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000", "http://127.0.0.1:3000"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _clean_text(value: str | None) -> str:
    if not value:
        return ""
    return " ".join(value.split()).strip()


def _is_valid_asin(value: str) -> bool:
    return bool(ASIN_PATTERN.fullmatch(value))


def _normalize_price(offscreen_price: str, whole_part: str, fraction_part: str) -> str:
    offscreen = _clean_text(offscreen_price)
    if offscreen:
        return offscreen

    whole = re.sub(r"[^\d,]", "", whole_part).strip()
    fraction = re.sub(r"[^\d]", "", fraction_part).strip()

    if not whole:
        return ""

    return f"${whole}.{fraction}" if fraction else f"${whole}"


def _build_canonical_amazon_url(raw_href: str, fallback_asin: str = "") -> str:
    href = raw_href or ""
    asin_from_href = (
        re.search(r"/(?:dp|gp/product)/([A-Z0-9]{10})", href, re.IGNORECASE)
        or re.search(r"([A-Z0-9]{10})", href, re.IGNORECASE)
    )
    asin = (asin_from_href.group(1) if asin_from_href else fallback_asin).upper()

    if not _is_valid_asin(asin):
        return ""

    return f"https://www.amazon.ca/dp/{asin}"


def _dedupe_by_asin(items: Iterable[AmazonScrapeResult]) -> list[AmazonScrapeResult]:
    deduped: list[AmazonScrapeResult] = []
    seen: set[str] = set()

    for item in items:
        if item.asin in seen:
            continue
        seen.add(item.asin)
        deduped.append(item)

    return deduped


def _get_page_html(page: Any) -> str:
    for attr in ("html", "html_content", "text", "body"):
        value = getattr(page, attr, None)
        if isinstance(value, str) and value.strip():
            return value
        if callable(value):
            try:
                resolved = value()
            except Exception:
                continue
            if isinstance(resolved, str) and resolved.strip():
                return resolved
    return ""


def _parse_with_selectors(page: Any) -> list[AmazonScrapeResult]:
    cards = page.css('[data-component-type="s-search-result"][data-asin]')
    parsed: list[AmazonScrapeResult] = []

    for card in cards:
        asin = _clean_text(card.attrib.get("data-asin", "")).upper()
        if not _is_valid_asin(asin):
            continue

        title = _clean_text(
            card.css("h2 a span::text").get() or card.css("h2 span::text").get()
        )

        offscreen_price = _clean_text(card.css(".a-price .a-offscreen::text").get())
        whole = _clean_text(card.css(".a-price .a-price-whole::text").get())
        fraction = _clean_text(card.css(".a-price .a-price-fraction::text").get())
        price = _normalize_price(offscreen_price, whole, fraction)

        raw_href = _clean_text(
            card.css("h2 a::attr(href)").get()
            or card.css("a.a-link-normal.s-no-outline::attr(href)").get()
        )
        url = _build_canonical_amazon_url(raw_href, asin)

        if not title or not price or not url:
            continue

        parsed.append(
            AmazonScrapeResult(
                asin=asin,
                title=title,
                price=price,
                url=url,
            )
        )

        if len(parsed) >= PAGE_SIZE:
            break

    return _dedupe_by_asin(parsed)


def _clean_html_text(value: str) -> str:
    return _clean_text(unescape(re.sub(r"<[^>]+>", " ", value)))


def _parse_with_regex(html: str) -> list[AmazonScrapeResult]:
    card_regex = re.compile(
        r'<div[^>]*data-component-type="s-search-result"[^>]*data-asin="([A-Z0-9]{10})"[^>]*>'
        r"[\s\S]*?(?=<div[^>]*data-component-type=\"s-search-result\"|$)",
        re.IGNORECASE,
    )
    results: list[AmazonScrapeResult] = []

    for match in card_regex.finditer(html):
        if len(results) >= PAGE_SIZE:
            break

        asin = (match.group(1) or "").upper()
        block = match.group(0)
        if not _is_valid_asin(asin):
            continue

        link_match = re.search(r'<h2[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>', block, re.IGNORECASE)
        if not link_match:
            link_match = re.search(
                r'<a[^>]*href="([^"]*\/dp\/[A-Z0-9]{10}[^"]*)"[^>]*>',
                block,
                re.IGNORECASE,
            )

        title_match = re.search(
            r"<h2[\s\S]*?<span[^>]*>([\s\S]*?)</span>",
            block,
            re.IGNORECASE,
        ) or re.search(r'aria-label="([^"]+)"', block, re.IGNORECASE)

        offscreen_match = re.search(
            r'<span[^>]*class="[^"]*a-offscreen[^"]*"[^>]*>([^<]*\$[^<]*)</span>',
            block,
            re.IGNORECASE,
        )
        whole_match = re.search(r'a-price-whole"[^>]*>([^<]+)<', block, re.IGNORECASE)
        fraction_match = re.search(r'a-price-fraction"[^>]*>([^<]+)<', block, re.IGNORECASE)

        title = _clean_html_text(title_match.group(1) if title_match else "")
        price = _normalize_price(
            _clean_html_text(offscreen_match.group(1) if offscreen_match else ""),
            whole_match.group(1) if whole_match else "",
            fraction_match.group(1) if fraction_match else "",
        )
        url = _build_canonical_amazon_url(link_match.group(1) if link_match else "", asin)

        if not title or not price or not url:
            continue

        results.append(
            AmazonScrapeResult(
                asin=asin,
                title=title,
                price=price,
                url=url,
            )
        )

    return _dedupe_by_asin(results)


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/scrape", response_model=ScrapeResponse)
async def scrape_amazon(
    keywords: str = Query(..., min_length=2, max_length=200),
    limit: int = Query(PAGE_SIZE, ge=1, le=PAGE_SIZE),
) -> ScrapeResponse:
    query = keywords.strip()
    if not query:
        raise HTTPException(status_code=400, detail="keywords cannot be empty")

    encoded = quote_plus(query)
    search_url = f"https://www.amazon.ca/s?k={encoded}"

    try:
        # Scrapling's StealthyFetcher uses Playwright sync APIs internally.
        # Run it in a worker thread to avoid "Sync API inside asyncio loop" errors.
        page = await asyncio.to_thread(
            StealthyFetcher.fetch,
            search_url,
            headless=True,
            # Amazon pages often keep making background requests, so waiting for
            # "network idle" can frequently hit Playwright's default 30s timeout.
            network_idle=False,
            wait=1500,
            timeout=90_000,
            block_images=True,
            disable_resources=True,
        )
    except Exception as error:
        raise HTTPException(
            status_code=502,
            detail=f"Scraper fetch failed: {error}",
        ) from error

    html = _get_page_html(page)
    if html and CAPTCHA_BLOCK_MARKER in html:
        raise HTTPException(status_code=429, detail="Amazon blocked the request with a CAPTCHA.")

    dom_results = _parse_with_selectors(page)

    if dom_results:
        regex_results = _parse_with_regex(html) if html and len(dom_results) < PAGE_SIZE else []
        merged = _dedupe_by_asin([*dom_results, *regex_results])
        return ScrapeResponse(data=merged[:limit])

    if html:
        regex_results = _parse_with_regex(html)
        return ScrapeResponse(data=regex_results[:limit])

    return ScrapeResponse(data=[])
