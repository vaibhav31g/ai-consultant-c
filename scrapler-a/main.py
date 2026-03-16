from __future__ import annotations

import asyncio
import json
import re
import time
from dataclasses import dataclass
from html import unescape
from pathlib import Path
from tempfile import gettempdir
from typing import Any, Iterable, List
from urllib.parse import quote_plus

import httpx
from bs4 import BeautifulSoup
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from scrapling.fetchers import StealthyFetcher
from scrapers.reddit import reddit_router

PAGE_SIZE = 48
CAPTCHA_BLOCK_MARKER = "To discuss automated access to Amazon data please contact"
ASIN_PATTERN = re.compile(r"^[A-Z0-9]{10}$")
AMAZON_CA_BASE_URL = "https://www.amazon.ca"
TOKEN_PATTERN = re.compile(r"[a-z0-9][a-z0-9.+/#-]*", re.IGNORECASE)
PRICE_VALUE_PATTERN = re.compile(r"(\d[\d,]*(?:\.\d{1,2})?)")
BUDGET_CAP_PATTERN = re.compile(
    r"(?:under|below|less than|at most|max|maximum|up to)\s*\$?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)",
    re.IGNORECASE,
)
CACHE_FILE = Path(gettempdir()) / "scrapler_amazon_ca_cache.json"
CACHE_TTL_SECONDS = 60 * 60 * 6
MAX_CACHE_ENTRIES = 350
CACHE_ENTRY_VERSION = 2
BUDGET_BAND_LOWER_MULTIPLIER = 0.85
BUDGET_BAND_UPPER_MULTIPLIER = 1.15
QUERY_STOPWORDS = {
    "a",
    "an",
    "and",
    "any",
    "best",
    "buy",
    "for",
    "from",
    "get",
    "i",
    "in",
    "is",
    "it",
    "looking",
    "me",
    "need",
    "new",
    "of",
    "on",
    "or",
    "please",
    "recommend",
    "search",
    "show",
    "that",
    "the",
    "to",
    "under",
    "want",
    "with",
}
ACCESSORY_HINTS = {
    "adapter",
    "bag",
    "cable",
    "case",
    "charger",
    "cover",
    "dock",
    "headphones",
    "holder",
    "mount",
    "protector",
    "skin",
    "sleeve",
    "stand",
    "sticker",
}
OLD_GPU_SERIES_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"\brtx\s*40(?:50|60|70|80|90)\b", re.IGNORECASE),
    re.compile(r"\brtx\s*30(?:50|60|70|80|90)\b", re.IGNORECASE),
    re.compile(r"\bgtx\s*\d{3,4}\b", re.IGNORECASE),
)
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
_CACHE_LOCK = asyncio.Lock()


class AmazonScrapeResult(BaseModel):
    asin: str
    title: str
    price: str
    url: str


class ScrapeResponse(BaseModel):
    data: List[AmazonScrapeResult]


app = FastAPI(title="Amazon Scraper API", version="1.2.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000", "http://127.0.0.1:3000"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.include_router(reddit_router)


@dataclass(frozen=True)
class QueryProfile:
    phrase: str
    tokens: tuple[str, ...]
    core_tokens: tuple[str, ...]
    wants_accessories: bool
    budget_cap: float | None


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


def _tokenize(value: str) -> list[str]:
    return [token.lower() for token in TOKEN_PATTERN.findall(value.lower())]


def _parse_price_value(value: str) -> float | None:
    cleaned = value.replace("\u00a0", " ")
    match = PRICE_VALUE_PATTERN.search(cleaned)
    if not match:
        return None
    try:
        return float(match.group(1).replace(",", ""))
    except ValueError:
        return None


def _extract_budget_cap(query: str) -> float | None:
    match = BUDGET_CAP_PATTERN.search(query)
    if not match:
        return None
    try:
        budget = float(match.group(1).replace(",", ""))
    except ValueError:
        return None
    return budget if budget > 0 else None


def _build_query_profile(query: str) -> QueryProfile:
    phrase = _clean_text(query.lower())
    all_tokens = _tokenize(phrase)
    budget_cap = _extract_budget_cap(phrase)
    budget_tokens: set[str] = set()
    if budget_cap is not None:
        budget_tokens.add(str(int(budget_cap)))
        budget_tokens.add(("{:.2f}".format(budget_cap)).rstrip("0").rstrip("."))
    core_tokens = tuple(
        token
        for token in all_tokens
        if token not in QUERY_STOPWORDS and token not in budget_tokens
    )
    if not core_tokens:
        core_tokens = tuple(all_tokens[:6])
    wants_accessories = any(token in ACCESSORY_HINTS for token in all_tokens)
    return QueryProfile(
        phrase=phrase,
        tokens=tuple(all_tokens),
        core_tokens=core_tokens,
        wants_accessories=wants_accessories,
        budget_cap=budget_cap,
    )


def _mentions_legacy_gpu(text: str) -> bool:
    return any(pattern.search(text) for pattern in OLD_GPU_SERIES_PATTERNS)


def _compute_relevance_score(
    item: AmazonScrapeResult, profile: QueryProfile
) -> tuple[float, int, float, float | None]:
    title_lower = item.title.lower()
    title_tokens = set(_tokenize(title_lower))
    query_tokens = profile.core_tokens if profile.core_tokens else profile.tokens

    if not title_tokens or not query_tokens:
        return 0.0, 0, 0.0, _parse_price_value(item.price)

    matched_tokens = [token for token in query_tokens if token in title_tokens]
    matched_count = len(matched_tokens)
    coverage = matched_count / max(len(query_tokens), 1)
    score = coverage * 100.0

    if profile.phrase and profile.phrase in title_lower:
        score += 18.0

    for left, right in zip(query_tokens, query_tokens[1:]):
        if f"{left} {right}" in title_lower:
            score += 6.0

    for token in matched_tokens:
        if any(character.isdigit() for character in token):
            score += 4.5
        elif len(token) >= 5:
            score += 2.5
        else:
            score += 1.0

    has_accessory_signal = bool(ACCESSORY_HINTS.intersection(title_tokens))
    if has_accessory_signal and not profile.wants_accessories:
        score -= 22.0

    query_requests_legacy_gpu = _mentions_legacy_gpu(profile.phrase)
    title_has_legacy_gpu = _mentions_legacy_gpu(title_lower)
    if title_has_legacy_gpu and not query_requests_legacy_gpu:
        score -= 16.0

    if matched_count == 0:
        score -= 35.0
    elif coverage < 0.35:
        score -= 10.0

    price_value = _parse_price_value(item.price)
    if profile.budget_cap is not None and price_value is not None:
        lower_budget = profile.budget_cap * BUDGET_BAND_LOWER_MULTIPLIER
        upper_budget = profile.budget_cap * BUDGET_BAND_UPPER_MULTIPLIER

        if lower_budget <= price_value <= upper_budget:
            score += 14.0
        elif price_value < lower_budget:
            undershoot_ratio = (lower_budget - price_value) / max(lower_budget, 1.0)
            score -= min(18.0, 6.0 + (undershoot_ratio * 24.0))
        else:
            overshoot_ratio = (price_value - upper_budget) / max(upper_budget, 1.0)
            score -= min(28.0, 10.0 + (overshoot_ratio * 36.0))

    return score, matched_count, coverage, price_value


def _rank_results_for_query(query: str, items: Iterable[AmazonScrapeResult]) -> list[AmazonScrapeResult]:
    deduped = _dedupe_by_asin(items)
    if not deduped:
        return []

    profile = _build_query_profile(query)
    scored_rows: list[tuple[float, int, float, float, float, AmazonScrapeResult]] = []

    for item in deduped:
        score, matched_count, coverage, price_value = _compute_relevance_score(item, profile)
        budget_distance = (
            abs((profile.budget_cap or 0.0) - price_value)
            if profile.budget_cap is not None and price_value is not None
            else float("inf")
        )
        price_key = price_value if price_value is not None else float("inf")
        scored_rows.append((score, matched_count, coverage, budget_distance, price_key, item))

    scored_rows.sort(
        key=lambda row: (
            -row[0],
            -row[1],
            -row[2],
            row[3],
            row[4],
            row[5].asin,
            row[5].title.lower(),
        )
    )

    ranked_items = [row[5] for row in scored_rows]
    if profile.budget_cap is None:
        return ranked_items

    lower_budget = profile.budget_cap * BUDGET_BAND_LOWER_MULTIPLIER
    upper_budget = profile.budget_cap * BUDGET_BAND_UPPER_MULTIPLIER
    in_band = [
        item
        for item in ranked_items
        if (price := _parse_price_value(item.price)) is not None
        and lower_budget <= price <= upper_budget
    ]

    if len(in_band) >= 3:
        return in_band

    if in_band:
        relaxed_lower = profile.budget_cap * 0.8
        relaxed_upper = profile.budget_cap * 1.2
        relaxed = [
            item
            for item in ranked_items
            if (price := _parse_price_value(item.price)) is not None
            and relaxed_lower <= price <= relaxed_upper
        ]
        if relaxed:
            prioritized = _dedupe_by_asin([*in_band, *relaxed, *ranked_items])
            return prioritized

    return ranked_items


def _to_model_dump(item: AmazonScrapeResult) -> dict[str, str]:
    if hasattr(item, "model_dump"):
        return item.model_dump()  # pydantic v2
    return item.dict()  # pydantic v1


def _normalize_query_for_cache(query: str) -> str:
    return " ".join(query.lower().split())


def _load_cache_map() -> dict[str, Any]:
    if not CACHE_FILE.exists():
        return {}
    try:
        raw = json.loads(CACHE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}
    if not isinstance(raw, dict):
        return {}
    return raw


def _save_cache_map(cache_data: dict[str, Any]) -> None:
    try:
        CACHE_FILE.write_text(
            json.dumps(cache_data, ensure_ascii=True, separators=(",", ":")),
            encoding="utf-8",
        )
    except Exception:
        return


def _deserialize_cached_items(raw_items: Any) -> list[AmazonScrapeResult]:
    if not isinstance(raw_items, list):
        return []
    parsed: list[AmazonScrapeResult] = []
    for candidate in raw_items:
        if not isinstance(candidate, dict):
            continue
        try:
            parsed.append(AmazonScrapeResult(**candidate))
        except Exception:
            continue
    return _dedupe_by_asin(parsed)[:PAGE_SIZE]


async def _get_cached_results(query: str, limit: int) -> list[AmazonScrapeResult] | None:
    cache_key = _normalize_query_for_cache(query)
    if not cache_key:
        return None

    now = time.time()
    async with _CACHE_LOCK:
        cache_data = _load_cache_map()
        entry = cache_data.get(cache_key)
        if not isinstance(entry, dict):
            return None

        created_at = entry.get("created_at")
        if not isinstance(created_at, (int, float)):
            return None

        if entry.get("version") != CACHE_ENTRY_VERSION:
            cache_data.pop(cache_key, None)
            _save_cache_map(cache_data)
            return None

        if now - float(created_at) > CACHE_TTL_SECONDS:
            cache_data.pop(cache_key, None)
            _save_cache_map(cache_data)
            return None

        cached_items = _deserialize_cached_items(entry.get("data"))
        if not cached_items:
            cache_data.pop(cache_key, None)
            _save_cache_map(cache_data)
            return None

        return cached_items[:limit]


async def _set_cached_results(query: str, items: list[AmazonScrapeResult]) -> None:
    cache_key = _normalize_query_for_cache(query)
    if not cache_key or not items:
        return

    payload = [_to_model_dump(item) for item in items[:PAGE_SIZE]]
    now = time.time()

    async with _CACHE_LOCK:
        cache_data = _load_cache_map()
        cache_data[cache_key] = {
            "version": CACHE_ENTRY_VERSION,
            "created_at": now,
            "data": payload,
        }

        if len(cache_data) > MAX_CACHE_ENTRIES:
            sorted_entries = sorted(
                cache_data.items(),
                key=lambda entry: float(entry[1].get("created_at", 0.0))
                if isinstance(entry[1], dict)
                else 0.0,
            )
            for stale_key, _ in sorted_entries[: len(cache_data) - MAX_CACHE_ENTRIES]:
                cache_data.pop(stale_key, None)

        _save_cache_map(cache_data)


async def _finalize_scrape_results(
    query: str, items: Iterable[AmazonScrapeResult], limit: int
) -> ScrapeResponse | None:
    ranked = _rank_results_for_query(query, items)
    if not ranked:
        return None

    await _set_cached_results(query, ranked)
    return ScrapeResponse(data=ranked[:limit])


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


async def _fetch_raw_html(url: str, headers: dict[str, str]) -> str:
    timeout = httpx.Timeout(30.0, connect=20.0)
    async with httpx.AsyncClient(
        follow_redirects=True,
        timeout=timeout,
        headers=headers,
    ) as client:
        response = await client.get(url)
        if response.status_code != 200:
            raise RuntimeError(f"Request failed with {response.status_code}")
        return response.text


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
    return await _fetch_raw_html(search_url, AMAZON_BROWSER_HEADERS)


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
    refresh: bool = Query(False),
) -> ScrapeResponse:
    query = keywords.strip()
    if not query:
        raise HTTPException(status_code=400, detail="keywords cannot be empty")

    if not refresh:
        cached = await _get_cached_results(query, limit)
        if cached is not None:
            return ScrapeResponse(data=cached)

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
            response = await _finalize_scrape_results(query, [*dom_results, *regex_results], limit)
            if response is not None:
                return response

        regex_results = _parse_with_regex(html)
        if regex_results:
            response = await _finalize_scrape_results(query, regex_results, limit)
            if response is not None:
                return response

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
            response = await _finalize_scrape_results(query, [*dom_results, *regex_results], limit)
            if response is not None:
                return response

        if fallback_html:
            regex_results = _parse_with_regex(fallback_html)
            if regex_results:
                response = await _finalize_scrape_results(query, regex_results, limit)
                if response is not None:
                    return response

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
