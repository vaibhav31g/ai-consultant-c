from __future__ import annotations

import asyncio
import re
from html import unescape
from typing import Any, Iterable, List
from urllib.parse import quote_plus

import httpx
from bs4 import BeautifulSoup
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from scrapling.fetchers import StealthyFetcher

PAGE_SIZE = 48
CAPTCHA_BLOCK_MARKER = "To discuss automated access to Amazon data please contact"
ASIN_PATTERN = re.compile(r"^[A-Z0-9]{10}$")
AMAZON_CA_BASE_URL = "https://www.amazon.ca"
AMAZON_BROWSER_HEADERS = {
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Cache-Control": "max-age=0",
    "Sec-CH-UA": '"Chromium";v="122", "Not(A:Brand";v="24", "Google Chrome";v="122"',
    "Sec-CH-UA-Mobile": "?0",
    "Sec-CH-UA-Platform": '"macOS"',
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "same-origin",
    "Upgrade-Insecure-Requests": "1",
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
    ),
}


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


def _parse_with_soup(html: str) -> list[AmazonScrapeResult]:
    if not html.strip():
        return []

    soup = BeautifulSoup(html, "html.parser")
    cards = soup.select('[data-component-type="s-search-result"][data-asin]')
    parsed: list[AmazonScrapeResult] = []

    for card in cards:
        asin = _clean_text(card.get("data-asin", "")).upper()
        if not _is_valid_asin(asin):
            continue

        title_el = card.select_one("h2 a span") or card.select_one("h2 span")
        title = _clean_text(title_el.get_text(" ", strip=True) if title_el else "")

        offscreen_el = card.select_one(".a-price .a-offscreen")
        whole_el = card.select_one(".a-price .a-price-whole")
        fraction_el = card.select_one(".a-price .a-price-fraction")

        offscreen_price = _clean_text(offscreen_el.get_text(" ", strip=True) if offscreen_el else "")
        whole = _clean_text(whole_el.get_text(" ", strip=True) if whole_el else "")
        fraction = _clean_text(fraction_el.get_text(" ", strip=True) if fraction_el else "")
        price = _normalize_price(offscreen_price, whole, fraction)

        href_el = card.select_one("h2 a") or card.select_one("a.a-link-normal.s-no-outline")
        raw_href = _clean_text(href_el.get("href", "") if href_el else "")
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


async def _fetch_raw_html_with_browser_headers(search_url: str) -> str:
    timeout = httpx.Timeout(30.0, connect=20.0)
    async with httpx.AsyncClient(
        follow_redirects=True,
        timeout=timeout,
        headers=AMAZON_BROWSER_HEADERS,
    ) as client:
        response = await client.get(search_url)
        if response.status_code != 200:
            raise RuntimeError(f"Amazon request failed with {response.status_code}")
        return response.text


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
    search_url = f"{AMAZON_CA_BASE_URL}/s?k={encoded}"

    browser_fetch_error: Exception | None = None
    html = ""
    try:
        html = await _fetch_raw_html_with_browser_headers(search_url)
    except Exception as error:
        browser_fetch_error = error

    if html and CAPTCHA_BLOCK_MARKER in html:
        raise HTTPException(status_code=429, detail="Amazon blocked the request with a CAPTCHA.")

    if html:
        dom_results = _parse_with_soup(html)
        if dom_results:
            regex_results = _parse_with_regex(html) if len(dom_results) < PAGE_SIZE else []
            merged = _dedupe_by_asin([*dom_results, *regex_results])
            return ScrapeResponse(data=merged[:limit])

        regex_results = _parse_with_regex(html)
        if regex_results:
            return ScrapeResponse(data=regex_results[:limit])

    stealth_fetch_error: Exception | None = None
    try:
        # Keep browser automation fallback for extra resilience when direct HTTP
        # fetch is blocked or Amazon serves sparse markup.
        page = await asyncio.to_thread(
            StealthyFetcher.fetch,
            search_url,
            headless=True,
            network_idle=False,
            wait=1500,
            timeout=90_000,
            block_images=True,
            disable_resources=True,
        )
    except Exception as error:
        stealth_fetch_error = error
        page = None

    if page is not None:
        fallback_html = _get_page_html(page)
        if fallback_html and CAPTCHA_BLOCK_MARKER in fallback_html:
            raise HTTPException(status_code=429, detail="Amazon blocked the request with a CAPTCHA.")

        dom_results = _parse_with_selectors(page)
        if dom_results:
            regex_results = _parse_with_regex(fallback_html) if fallback_html and len(dom_results) < PAGE_SIZE else []
            merged = _dedupe_by_asin([*dom_results, *regex_results])
            return ScrapeResponse(data=merged[:limit])

        if fallback_html:
            regex_results = _parse_with_regex(fallback_html)
            if regex_results:
                return ScrapeResponse(data=regex_results[:limit])

    if browser_fetch_error and stealth_fetch_error:
        raise HTTPException(
            status_code=502,
            detail=f"Scraper fetch failed: browser={browser_fetch_error}; stealth={stealth_fetch_error}",
        )

    if browser_fetch_error:
        raise HTTPException(status_code=502, detail=f"Scraper fetch failed: {browser_fetch_error}")

    if stealth_fetch_error:
        raise HTTPException(status_code=502, detail=f"Scraper fetch failed: {stealth_fetch_error}")

    return ScrapeResponse(data=[])
