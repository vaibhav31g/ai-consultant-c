from __future__ import annotations

import asyncio
import json
import re
import time
from dataclasses import dataclass
from html import unescape
from pathlib import Path
from tempfile import gettempdir
from typing import Any, Dict, Iterable, List, Optional
from urllib.parse import quote_plus

import httpx
from bs4 import BeautifulSoup
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from scrapling.fetchers import StealthyFetcher

import security
from scrapers.reddit import reddit_router
from scrapers.youtube import youtube_router

PAGE_SIZE = 48
MAX_SEARCH_PAGES = 2
MAX_QUERY_VARIANTS = 4
DETAIL_ENRICHMENT_LIMIT = 18
SEARCH_CONCURRENCY = 4
DETAIL_CONCURRENCY = 6
CAPTCHA_BLOCK_MARKER = "To discuss automated access to Amazon data please contact"
ASIN_PATTERN = re.compile(r"^[A-Z0-9]{10}$")
AMAZON_CA_BASE_URL = "https://www.amazon.ca"
TOKEN_PATTERN = re.compile(r"[a-z0-9][a-z0-9.+/#-]*", re.IGNORECASE)
PRICE_VALUE_PATTERN = re.compile(r"(\d[\d,]*(?:\.\d{1,2})?)")
BUDGET_CONTEXT_PATTERN = re.compile(
    r"(?:under|below|less than|at most|max(?:imum)?|up to|around|about|approx(?:imately)?)"
    r"\s*(?:c\$|\$|cad\s*)?\s*([0-9]+(?:,[0-9]{3})*(?:\.\d+)?\s*k?|[0-9]+(?:\.\d+)?k)",
    re.IGNORECASE,
)
BUDGET_CURRENCY_PATTERN = re.compile(
    r"(?:c\$|\$|cad\s*)([0-9]+(?:,[0-9]{3})*(?:\.\d+)?\s*k?|[0-9]+(?:\.\d+)?k)",
    re.IGNORECASE,
)
BUDGET_LOOSE_CAD_PATTERN = re.compile(
    r"\b([0-9]+(?:,[0-9]{3})*(?:\.\d+)?\s*k?|[0-9]+(?:\.\d+)?k)\s*cad\b",
    re.IGNORECASE,
)
CURRENCY_HINT_PATTERN = re.compile(r"\b(cad|c\$|dollars?)\b", re.IGNORECASE)
RTX_PATTERN = re.compile(r"\b(?:geforce\s*)?rtx\s*(\d{4})\b", re.IGNORECASE)
NON_RTX_GPU_PATTERN = re.compile(
    r"\b(arc graphics|intel arc|intel graphics|iris xe|integrated graphics|radeon graphics)\b",
    re.IGNORECASE,
)
OLED_PATTERN = re.compile(r"\boled\b", re.IGNORECASE)
NON_OLED_PATTERN = re.compile(r"\b(ips|lcd|tn|va|mini-led)\b", re.IGNORECASE)
RAM_PATTERN = re.compile(r"\b(\d{2,3})\s*gb\b(?:\s*(?:ram|memory))?", re.IGNORECASE)
STORAGE_PATTERN = re.compile(
    r"\b((?:\d+(?:\.\d+)?)\s*tb|\d{3,4}\s*gb)\b(?:\s*(?:ssd|storage))?",
    re.IGNORECASE,
)
SIZE_PATTERN = re.compile(r"\b(\d{2}(?:\.\d)?)\s*(?:inch|inches|\")\b", re.IGNORECASE)
REFRESH_PATTERN = re.compile(r"\b(\d{2,3})\s*hz\b", re.IGNORECASE)
CPU_PATTERN = re.compile(
    r"\b(core\s+ultra\s*\d|core\s+i[3579][-\s]?\d{0,5}|ryzen\s*(?:ai\s*)?\d{3,4}[a-z]*|apple\s+m[1-4])\b",
    re.IGNORECASE,
)
LAPTOP_PATTERN = re.compile(r"\b(laptop|notebook)\b", re.IGNORECASE)
DETAIL_TEXT_MAX_CHARS = 1200
EXPECTED_SPEC_FIELDS: tuple[str, ...] = (
    "gpu_model",
    "cpu",
    "ram",
    "storage",
    "size",
    "refresh_rate",
    "display_type",
)
GAMING_SIGNAL_PATTERN = re.compile(
    r"\b(gaming|rog|legion|omen|strix|predator|blade|zephyrus|raider|nitro|tuf|aorus|victus)\b",
    re.IGNORECASE,
)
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
PRODUCT_FAMILY_STOPWORDS = {
    "amd",
    "backlit",
    "bundle",
    "computer",
    "ddr4",
    "ddr5",
    "desktop",
    "display",
    "dock",
    "docking",
    "for",
    "geforce",
    "gaming",
    "gen",
    "graphics",
    "hub",
    "inch",
    "inches",
    "intel",
    "keyboard",
    "laptop",
    "latest",
    "led",
    "memory",
    "monitor",
    "mouse",
    "new",
    "newest",
    "notebook",
    "nvidia",
    "oled",
    "pc",
    "portable",
    "prebuilt",
    "processor",
    "refurbished",
    "renewed",
    "rgb",
    "screen",
    "ssd",
    "station",
    "storage",
    "webcam",
    "windows",
    "with",
}
PRODUCT_FAMILY_BOUNDARY_TOKENS = {
    "amd",
    "core",
    "ddr4",
    "ddr5",
    "fhd",
    "gaming",
    "geforce",
    "gtx",
    "hz",
    "intel",
    "ips",
    "laptop",
    "lcd",
    "notebook",
    "nvidia",
    "oled",
    "qhd",
    "ram",
    "rtx",
    "ryzen",
    "screen",
    "ssd",
    "storage",
    "tb",
    "uhd",
    "ultra",
    "va",
    "wqhd",
    "wqxga",
    "windows",
    "with",
}
QUERY_STOPWORDS = {
    "a",
    "an",
    "and",
    "any",
    "best",
    "buy",
    "by",
    "cad",
    "c$",
    "dollar",
    "dollars",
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
    "up",
    "want",
    "with",
}
CACHE_FILE = Path(gettempdir()) / "scrapler_amazon_ca_cache.json"
CACHE_TTL_SECONDS = 60 * 60 * 6
MAX_CACHE_ENTRIES = 350
CACHE_ENTRY_VERSION = 7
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
    specs: Optional[Dict[str, Any]] = None
    detail_text: Optional[str] = None
    missing_spec_fields: Optional[List[str]] = None
    specs_confidence: Optional[float] = None
    match_flags: Optional[Dict[str, Any]] = None
    score_breakdown: Optional[Dict[str, Any]] = None
    fallback_level: Optional[str] = None


class ScrapeResponse(BaseModel):
    data: List[AmazonScrapeResult]
    debug: Optional[Dict[str, Any]] = None


app = FastAPI(
    title="Shopping data pipeline",
    description=(
        "Deterministic Amazon.ca, Reddit, and YouTube data plane. The Next.js "
        "app (apps/web) is the only intended client — the browser never calls "
        "this service. No LLM calls happen here."
    ),
    version="2.0.0",
)

_rate_limit_requests, _rate_limit_window = security.read_rate_limit_settings()
_rate_limiter = security.SlidingWindowRateLimiter(
    max_requests=_rate_limit_requests,
    window_seconds=_rate_limit_window,
)
_trust_forwarded_for = security.read_trust_forwarded_for()


@app.middleware("http")
async def guard_requests(request: Request, call_next):
    """Shared-secret check + per-IP rate limit.

    Registered BEFORE the CORS middleware is added so CORS stays the outermost
    layer — otherwise a 401/429 from here would come back without CORS headers
    and a browser would report it as a network error instead of a 401.

    Preflight requests skip both checks: a browser cannot attach the custom
    token header to an OPTIONS probe, and rejecting it would break CORS itself.
    """

    if request.method == "OPTIONS" or security.is_rate_limit_exempt(request.url.path):
        return await call_next(request)

    # Rate limit BEFORE the token check, so a rejected request still consumes
    # the bucket and the shared secret cannot be brute-forced for free.
    decision = _rate_limiter.check(
        security.client_key(
            request.client.host if request.client else None,
            request.headers.get("x-forwarded-for"),
            trust_forwarded=_trust_forwarded_for,
        )
    )

    if not decision.allowed:
        return JSONResponse(
            status_code=429,
            content={
                "detail": (
                    f"Rate limit exceeded: {decision.limit} requests per "
                    f"{int(decision.window_seconds)}s."
                )
            },
            headers={
                "Retry-After": str(max(1, int(decision.retry_after) + 1)),
                "X-RateLimit-Limit": str(decision.limit),
                "X-RateLimit-Remaining": "0",
            },
        )

    expected_token = security.read_expected_token()
    if expected_token is not None:
        provided = request.headers.get(security.TOKEN_HEADER)
        if not security.is_authorized(expected_token, provided):
            return JSONResponse(
                status_code=401,
                content={"detail": "Missing or invalid scraper API token."},
                headers={
                    "X-RateLimit-Limit": str(decision.limit),
                    "X-RateLimit-Remaining": str(decision.remaining),
                },
            )

    response = await call_next(request)
    response.headers["X-RateLimit-Limit"] = str(decision.limit)
    response.headers["X-RateLimit-Remaining"] = str(decision.remaining)
    return response


app.add_middleware(
    CORSMiddleware,
    allow_origins=list(security.read_allowed_origins()),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.include_router(reddit_router)
app.include_router(youtube_router)


@dataclass(frozen=True)
class BudgetWindow:
    target_budget: float | None
    hard_cap: float | None
    raw_fragment: str | None


@dataclass(frozen=True)
class QueryProfile:
    phrase: str
    tokens: tuple[str, ...]
    core_tokens: tuple[str, ...]
    wants_accessories: bool
    wants_gaming: bool
    must_have_oled: bool
    must_have_rtx: bool
    target_budget: float | None
    hard_cap: float | None
    budget_fragment: str | None
    product_type: str | None

    @property
    def has_must_have_filters(self) -> bool:
        return self.must_have_oled or self.must_have_rtx


@dataclass
class CandidateEvaluation:
    item: AmazonScrapeResult
    price_value: float | None
    matched_count: int
    token_coverage: float
    budget_zone: str
    within_budget: bool
    within_hard_cap: bool
    matches_oled: bool | None
    matches_rtx: bool | None
    gaming_signal: bool
    gpu_model: str | None
    gpu_score: float
    explicit_mismatch: bool
    unknown_required_specs: int
    strict_match: bool
    selection_bucket: int
    score: float
    score_breakdown: dict[str, Any]
    fallback_level: str


def _clean_text(value: str | None) -> str:
    if not value:
        return ""
    return " ".join(value.split()).strip()


def _clean_html_text(value: str) -> str:
    return _clean_text(unescape(re.sub(r"<[^>]+>", " ", value)))


def _tokenize(value: str) -> list[str]:
    return [token.lower() for token in TOKEN_PATTERN.findall(value.lower())]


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


def _parse_price_value(value: str) -> float | None:
    cleaned = value.replace("\u00a0", " ")
    match = PRICE_VALUE_PATTERN.search(cleaned)
    if not match:
        return None
    try:
        return float(match.group(1).replace(",", ""))
    except ValueError:
        return None


def _build_canonical_amazon_url(raw_href: str, fallback_asin: str = "") -> str:
    href = raw_href or ""
    asin_from_href = (
        re.search(r"/(?:dp|gp/product)/([A-Z0-9]{10})", href, re.IGNORECASE)
        or re.search(r"([A-Z0-9]{10})", href, re.IGNORECASE)
    )
    asin = (asin_from_href.group(1) if asin_from_href else fallback_asin).upper()
    if not _is_valid_asin(asin):
        return ""
    return f"{AMAZON_CA_BASE_URL}/dp/{asin}"


def _dedupe_by_asin(items: Iterable[AmazonScrapeResult]) -> list[AmazonScrapeResult]:
    deduped: list[AmazonScrapeResult] = []
    seen: set[str] = set()
    for item in items:
        asin = item.asin.upper()
        if asin in seen:
            continue
        seen.add(asin)
        deduped.append(item)
    return deduped


def _storage_capacity_gb(value: str | None) -> float:
    if not value:
        return 0.0
    match = re.search(r"(\d+(?:\.\d+)?)\s*(tb|gb)", value, re.IGNORECASE)
    if not match:
        return 0.0
    amount = float(match.group(1))
    unit = match.group(2).lower()
    return amount * 1024.0 if unit == "tb" else amount


def _spec_value_score(item: AmazonScrapeResult) -> float:
    specs = item.specs or {}
    ram_value = 0.0
    refresh_value = 0.0
    ram_match = re.search(r"(\d{2,3})", str(specs.get("ram") or ""), re.IGNORECASE)
    refresh_match = re.search(r"(\d{2,3})", str(specs.get("refresh_rate") or ""), re.IGNORECASE)

    if ram_match:
        ram_value = float(ram_match.group(1))
    if refresh_match:
        refresh_value = float(refresh_match.group(1))

    score = _gpu_score_from_model(str(specs.get("gpu_model") or ""))
    score += ram_value * 1.5
    score += _storage_capacity_gb(str(specs.get("storage") or "")) / 128.0
    score += refresh_value / 20.0
    if str(specs.get("display_type") or "").upper() == "OLED":
        score += 8.0
    return round(score, 2)


def _is_product_family_noise_token(token: str) -> bool:
    if not token:
        return True
    if token in PRODUCT_FAMILY_STOPWORDS:
        return True
    if re.fullmatch(r"20\d{2}", token):
        return True
    if re.fullmatch(r"\d{3,}", token):
        return True
    if re.fullmatch(r"\d+(?:\.\d+)?(?:gb|tb|hz)", token):
        return True
    if re.fullmatch(r"(?:rtx|gtx|rx)\d{3,4}", token):
        return True
    if re.search(r"\d", token) and re.search(r"[a-z]", token) and len(token) > 5:
        return True
    return False


def _is_product_family_boundary_token(token: str) -> bool:
    if not token:
        return True
    if token in PRODUCT_FAMILY_BOUNDARY_TOKENS:
        return True
    if re.fullmatch(r"\d{2}\.\d+", token):
        return True
    if re.fullmatch(r"\d+(?:gb|tb|hz)", token):
        return True
    if re.fullmatch(r"(?:rtx|gtx|rx)\d{3,4}", token):
        return True
    if re.fullmatch(r"i[3579](?:[-/]?\d{3,5}[a-z]{0,3})?", token):
        return True
    if re.fullmatch(r"\d{3,5}(?:hx|hk|hs|h|u|g\d?|p|x)", token):
        return True
    return False


def _extract_product_family_tokens(value: str) -> list[str]:
    normalized = _clean_text(value.lower())
    normalized = re.sub(r"[\[\]\(\)\{\},;:/|+]", " ", normalized)

    tokens: list[str] = []
    seen: set[str] = set()
    for token in _tokenize(normalized):
        if tokens and _is_product_family_boundary_token(token):
            break
        if _is_product_family_noise_token(token):
            continue
        if token in seen:
            continue
        seen.add(token)
        tokens.append(token)
        if len(tokens) >= 6:
            break
    return tokens


def _build_product_family_key(item: AmazonScrapeResult) -> str:
    specs = item.specs or {}
    best_tokens: list[str] = []
    for source in (str(specs.get("detail_title") or ""), item.title):
        if not isinstance(source, str) or not source.strip():
            continue
        tokens = _extract_product_family_tokens(source)
        if len(tokens) >= 2:
            return "::".join(tokens[:6])
        if tokens and not best_tokens:
            best_tokens = tokens
    if best_tokens:
        return "::".join(best_tokens[:6])
    return item.asin.upper()


def _parse_budget_number(fragment: str) -> float | None:
    cleaned = fragment.lower().replace(",", "").replace("$", "").replace("cad", "").strip()
    cleaned = cleaned.replace(" ", "")
    if not cleaned:
        return None
    multiplier = 1.0
    if cleaned.endswith("k"):
        multiplier = 1000.0
        cleaned = cleaned[:-1]
    try:
        value = float(cleaned) * multiplier
    except ValueError:
        return None
    return value if value > 0 else None


def _extract_budget_window(query: str) -> BudgetWindow:
    phrase = _clean_text(query.lower())
    matches = [
        BUDGET_CONTEXT_PATTERN.search(phrase),
        BUDGET_CURRENCY_PATTERN.search(phrase),
        BUDGET_LOOSE_CAD_PATTERN.search(phrase),
    ]

    fragment = None
    for match in matches:
        if match:
            fragment = _clean_text(match.group(1))
            break

    if not fragment:
        return BudgetWindow(target_budget=None, hard_cap=None, raw_fragment=None)

    target_budget = _parse_budget_number(fragment)
    if target_budget is None:
        return BudgetWindow(target_budget=None, hard_cap=None, raw_fragment=fragment)

    hard_cap = round(target_budget * 1.10, 2)
    return BudgetWindow(
        target_budget=target_budget,
        hard_cap=hard_cap,
        raw_fragment=fragment,
    )


def _detect_product_type(query: str) -> str | None:
    if LAPTOP_PATTERN.search(query):
        return "laptop"
    return None


def _build_query_profile(query: str) -> QueryProfile:
    phrase = _clean_text(query.lower())
    all_tokens = _tokenize(phrase)
    budget_window = _extract_budget_window(phrase)
    budget_tokens: set[str] = set()

    if budget_window.raw_fragment:
        budget_tokens.update(_tokenize(budget_window.raw_fragment))
    if budget_window.target_budget is not None:
        target_budget = budget_window.target_budget
        budget_tokens.update(
            {
                str(int(target_budget)),
                ("{:.2f}".format(target_budget)).rstrip("0").rstrip("."),
                f"{target_budget / 1000:g}k",
            }
        )

    core_tokens = tuple(
        token
        for token in all_tokens
        if token not in QUERY_STOPWORDS
        and token not in budget_tokens
        and not CURRENCY_HINT_PATTERN.fullmatch(token)
    )
    if not core_tokens:
        core_tokens = tuple(token for token in all_tokens if token not in QUERY_STOPWORDS)[:8]

    return QueryProfile(
        phrase=phrase,
        tokens=tuple(all_tokens),
        core_tokens=core_tokens,
        wants_accessories=any(token in ACCESSORY_HINTS for token in all_tokens),
        wants_gaming="gaming" in all_tokens,
        must_have_oled=bool(OLED_PATTERN.search(phrase)),
        must_have_rtx=bool(RTX_PATTERN.search(phrase) or re.search(r"\brtx\b", phrase)),
        target_budget=budget_window.target_budget,
        hard_cap=budget_window.hard_cap,
        budget_fragment=budget_window.raw_fragment,
        product_type=_detect_product_type(phrase),
    )


def _build_query_variants(query: str, profile: QueryProfile) -> list[str]:
    variants: list[str] = []
    seen: set[str] = set()

    def push(candidate: str) -> None:
        normalized = " ".join(candidate.split()).strip()
        if not normalized:
            return
        key = normalized.lower()
        if key in seen:
            return
        seen.add(key)
        variants.append(normalized)

    push(query)

    base_parts: list[str] = []
    if profile.product_type:
        base_parts.append(profile.product_type)
    if profile.wants_gaming:
        base_parts.append("gaming")
    if profile.must_have_oled:
        base_parts.append("oled")
    if profile.must_have_rtx:
        base_parts.append("rtx")
    if profile.target_budget is not None:
        budget_label = int(profile.target_budget) if profile.target_budget.is_integer() else profile.target_budget
        base_parts.append(f"under {budget_label}")
    push(" ".join(base_parts))

    push(" ".join(token for token in profile.core_tokens if token not in {"cad", "dollar", "dollars"}))

    if profile.product_type:
        focused_parts = [profile.product_type]
        if profile.must_have_oled:
            focused_parts.append("oled")
        if profile.must_have_rtx:
            focused_parts.append("rtx")
        if profile.wants_gaming:
            focused_parts.append("gaming")
        push(" ".join(focused_parts))

    return variants[:MAX_QUERY_VARIANTS]


def _serialize_budget(value: float | None) -> float | None:
    if value is None:
        return None
    return round(value, 2)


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


def _extract_results_from_card_nodes(cards: Iterable[Any]) -> list[AmazonScrapeResult]:
    parsed: list[AmazonScrapeResult] = []

    for card in cards:
        asin = _clean_text(card.get("data-asin", "") if hasattr(card, "get") else "").upper()
        if not _is_valid_asin(asin):
            continue

        title = ""
        if hasattr(card, "select_one"):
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
        else:
            title = ""
            price = ""
            raw_href = ""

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

    return parsed


def _parse_with_soup(html: str) -> list[AmazonScrapeResult]:
    if not html.strip():
        return []
    soup = BeautifulSoup(html, "html.parser")
    cards = soup.select('[data-component-type="s-search-result"][data-asin]')
    return _dedupe_by_asin(_extract_results_from_card_nodes(cards))


def _parse_with_selectors(page: Any) -> list[AmazonScrapeResult]:
    cards = page.css('[data-component-type="s-search-result"][data-asin]')
    parsed: list[AmazonScrapeResult] = []
    for card in cards:
        asin = _clean_text(card.attrib.get("data-asin", "")).upper()
        if not _is_valid_asin(asin):
            continue

        title = _clean_text(card.css("h2 a span::text").get() or card.css("h2 span::text").get())
        offscreen_price = _clean_text(card.css(".a-price .a-offscreen::text").get())
        whole = _clean_text(card.css(".a-price .a-price-whole::text").get())
        fraction = _clean_text(card.css(".a-price .a-price-fraction::text").get())
        raw_href = _clean_text(
            card.css("h2 a::attr(href)").get()
            or card.css("a.a-link-normal.s-no-outline::attr(href)").get()
        )
        price = _normalize_price(offscreen_price, whole, fraction)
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


async def _fetch_raw_html_with_browser_headers(url: str) -> str:
    return await _fetch_raw_html(url, AMAZON_BROWSER_HEADERS)


async def _scrape_search_page(url: str) -> tuple[list[AmazonScrapeResult], str]:
    html = ""
    direct_error: Exception | None = None
    try:
        html = await _fetch_raw_html_with_browser_headers(url)
    except Exception as error:
        direct_error = error

    if html and CAPTCHA_BLOCK_MARKER in html:
        raise HTTPException(status_code=429, detail="Amazon blocked the request with a CAPTCHA.")

    if html:
        dom_results = _parse_with_soup(html)
        if dom_results:
            regex_results = _parse_with_regex(html) if len(dom_results) < PAGE_SIZE else []
            return (_dedupe_by_asin([*dom_results, *regex_results]), html)

        regex_results = _parse_with_regex(html)
        if regex_results:
            return (regex_results, html)

    try:
        page = await asyncio.to_thread(
            StealthyFetcher.fetch,
            url,
            headless=True,
            network_idle=False,
            wait=1500,
            timeout=90_000,
            block_images=True,
            disable_resources=True,
        )
    except Exception as error:
        if direct_error:
            raise HTTPException(
                status_code=502,
                detail=f"Scraper fetch failed: browser={direct_error}; stealth={error}",
            ) from error
        raise HTTPException(status_code=502, detail=f"Scraper fetch failed: {error}") from error

    fallback_html = _get_page_html(page)
    if fallback_html and CAPTCHA_BLOCK_MARKER in fallback_html:
        raise HTTPException(status_code=429, detail="Amazon blocked the request with a CAPTCHA.")

    dom_results = _parse_with_selectors(page)
    if dom_results:
        regex_results = _parse_with_regex(fallback_html) if fallback_html and len(dom_results) < PAGE_SIZE else []
        return (_dedupe_by_asin([*dom_results, *regex_results]), fallback_html)

    if fallback_html:
        regex_results = _parse_with_regex(fallback_html)
        if regex_results:
            return (regex_results, fallback_html)

    return ([], fallback_html or html)


def _extract_detail_table_pairs(soup: BeautifulSoup) -> dict[str, str]:
    pairs: dict[str, str] = {}
    selectors = [
        "#productDetails_techSpec_section_1 tr",
        "#technicalSpecifications_section_1 tr",
        "#productOverview_feature_div tr",
        "#productDetails_detailBullets_sections1 tr",
    ]

    for selector in selectors:
        for row in soup.select(selector):
            cells = row.find_all(["th", "td"])
            if len(cells) < 2:
                continue
            key = _clean_text(cells[0].get_text(" ", strip=True))
            value = _clean_text(cells[1].get_text(" ", strip=True))
            if key and value and key not in pairs:
                pairs[key] = value
    return pairs


def _extract_detail_text(soup: BeautifulSoup) -> tuple[str, list[str], dict[str, str]]:
    title = _clean_text(
        (soup.select_one("#productTitle") or soup.select_one("title")).get_text(" ", strip=True)
        if (soup.select_one("#productTitle") or soup.select_one("title"))
        else ""
    )
    bullet_nodes = soup.select("#feature-bullets li span.a-list-item, #feature-bullets li")
    bullets = [
        _clean_text(node.get_text(" ", strip=True))
        for node in bullet_nodes
        if _clean_text(node.get_text(" ", strip=True))
    ]
    pairs = _extract_detail_table_pairs(soup)
    return title, bullets[:16], pairs


def _extract_gpu_model(text: str) -> str | None:
    match = RTX_PATTERN.search(text)
    if match:
        return f"RTX {match.group(1)}"
    return None


def _gpu_score_from_model(model: str | None) -> float:
    if not model:
        return 0.0
    digits_match = re.search(r"(\d{4})", model)
    if not digits_match:
        return 0.0
    digits = int(digits_match.group(1))
    generation = digits // 100
    tier = digits % 100
    return (generation * 6.0) + tier


def _detect_oled_match(text: str) -> bool | None:
    if OLED_PATTERN.search(text):
        return True
    if NON_OLED_PATTERN.search(text):
        return False
    return None


def _detect_rtx_match(text: str) -> bool | None:
    if RTX_PATTERN.search(text):
        return True
    if NON_RTX_GPU_PATTERN.search(text):
        return False
    return None


def _extract_structured_specs(item: AmazonScrapeResult, detail_html: str | None) -> dict[str, Any]:
    title = item.title
    detail_title = ""
    bullets: list[str] = []
    table_pairs: dict[str, str] = {}

    if detail_html and detail_html.strip():
        soup = BeautifulSoup(detail_html, "html.parser")
        detail_title, bullets, table_pairs = _extract_detail_text(soup)

    combined_text = " ".join(
        part
        for part in [
            title,
            detail_title,
            " ".join(bullets),
            " ".join(f"{key} {value}" for key, value in table_pairs.items()),
        ]
        if part
    )

    gpu_model = _extract_gpu_model(combined_text)
    ram_match = RAM_PATTERN.search(combined_text)
    storage_match = STORAGE_PATTERN.search(combined_text)
    size_match = SIZE_PATTERN.search(combined_text)
    refresh_match = REFRESH_PATTERN.search(combined_text)
    cpu_match = CPU_PATTERN.search(combined_text)
    display_type = "OLED" if OLED_PATTERN.search(combined_text) else None

    return {
        "display_type": display_type,
        "gpu_model": gpu_model,
        "ram": ram_match.group(1).upper() + "GB" if ram_match else None,
        "storage": storage_match.group(1).upper().replace(" ", "") if storage_match else None,
        "size": size_match.group(1) + '"' if size_match else None,
        "refresh_rate": refresh_match.group(1) + "Hz" if refresh_match else None,
        "cpu": _clean_text(cpu_match.group(1)) if cpu_match else None,
        "detail_title": detail_title or None,
        "detail_bullets": bullets or None,
        "detail_pairs": table_pairs or None,
        "combined_text": combined_text,
        "detail_text": _build_detail_text(title, detail_title, bullets, table_pairs),
    }


def _build_detail_text(
    title: str,
    detail_title: str,
    bullets: Iterable[str],
    table_pairs: Dict[str, str],
    max_chars: int = DETAIL_TEXT_MAX_CHARS,
) -> str | None:
    """Token-bounded slice of the meaningful detail-page text for AI spec interpretation."""
    segments: list[str] = []
    seen: set[str] = set()

    for candidate in [detail_title or title]:
        cleaned = _clean_text(candidate)
        if cleaned:
            segments.append(cleaned)
            seen.add(cleaned.lower())

    for key, value in table_pairs.items():
        pair = _clean_text(f"{key}: {value}")
        if pair and pair.lower() not in seen:
            segments.append(pair)
            seen.add(pair.lower())

    for bullet in bullets:
        cleaned = _clean_text(str(bullet))
        if cleaned and cleaned.lower() not in seen:
            segments.append(cleaned)
            seen.add(cleaned.lower())

    if not segments:
        return None

    text = ""
    for segment in segments:
        candidate = segment if not text else f"{text} | {segment}"
        if len(candidate) > max_chars:
            break
        text = candidate

    if not text:
        text = segments[0][:max_chars]

    return text or None


def _missing_spec_fields(specs: Dict[str, Any]) -> list[str]:
    """Expected spec fields the deterministic regex pass failed to resolve."""
    missing: list[str] = []
    for field in EXPECTED_SPEC_FIELDS:
        value = specs.get(field)
        if value is None or (isinstance(value, str) and not value.strip()):
            missing.append(field)
    return missing


def _specs_confidence(missing_fields: Iterable[str]) -> float:
    total = len(EXPECTED_SPEC_FIELDS)
    if total == 0:
        return 1.0
    resolved = total - len([field for field in missing_fields if field in EXPECTED_SPEC_FIELDS])
    return round(max(resolved, 0) / total, 3)


def _apply_spec_extraction(item: AmazonScrapeResult, detail_html: str | None) -> AmazonScrapeResult:
    """Run the regex fast path and attach the AI-handoff signals to the item."""
    specs = _extract_structured_specs(item, detail_html)
    item.specs = {
        key: value
        for key, value in specs.items()
        if key not in ("combined_text", "detail_text") and value is not None
    }
    detail_text = specs.get("detail_text")
    item.detail_text = detail_text if isinstance(detail_text, str) and detail_text else None
    missing = _missing_spec_fields(item.specs)
    item.missing_spec_fields = missing
    item.specs_confidence = _specs_confidence(missing)
    item.match_flags = item.match_flags or {}
    return item


async def _fetch_detail_specs(item: AmazonScrapeResult, semaphore: asyncio.Semaphore) -> AmazonScrapeResult:
    async with semaphore:
        detail_html = ""
        try:
            detail_html = await _fetch_raw_html_with_browser_headers(item.url)
        except Exception:
            detail_html = ""

        return _apply_spec_extraction(item, detail_html)


async def _enrich_candidates(items: list[AmazonScrapeResult]) -> list[AmazonScrapeResult]:
    semaphore = asyncio.Semaphore(DETAIL_CONCURRENCY)
    tasks = [
        asyncio.create_task(_fetch_detail_specs(item, semaphore))
        for item in items[:DETAIL_ENRICHMENT_LIMIT]
    ]
    if tasks:
        enriched = await asyncio.gather(*tasks)
    else:
        enriched = []

    by_asin = {item.asin: item for item in enriched}
    merged: list[AmazonScrapeResult] = []
    for item in items:
        candidate = by_asin.get(item.asin)
        if candidate is None:
            # Not detail-enriched: still run the title-only regex pass so the
            # AI-handoff signals exist for every returned product.
            candidate = _apply_spec_extraction(item, None)
        merged.append(candidate)
    return merged


def _combine_candidate_text(item: AmazonScrapeResult) -> str:
    specs = item.specs or {}
    parts = [item.title]
    for key in ("display_type", "gpu_model", "ram", "storage", "size", "refresh_rate", "cpu", "detail_title"):
        value = specs.get(key)
        if isinstance(value, str) and value.strip():
            parts.append(value)
    detail_bullets = specs.get("detail_bullets")
    if isinstance(detail_bullets, list):
        parts.extend(str(bullet) for bullet in detail_bullets if str(bullet).strip())
    detail_pairs = specs.get("detail_pairs")
    if isinstance(detail_pairs, dict):
        parts.extend(
            f"{key} {value}"
            for key, value in detail_pairs.items()
            if str(key).strip() and str(value).strip()
        )
    return " ".join(parts)


def _build_match_flags(
    profile: QueryProfile,
    item: AmazonScrapeResult,
    combined_text: str,
    price_value: float | None,
) -> dict[str, Any]:
    matches_oled = _detect_oled_match(combined_text)
    matches_rtx = _detect_rtx_match(combined_text)
    gaming_signal = bool(GAMING_SIGNAL_PATTERN.search(combined_text))
    within_budget = (
        price_value is not None and profile.target_budget is not None and price_value <= profile.target_budget
    )
    within_hard_cap = (
        price_value is not None and profile.hard_cap is not None and price_value <= profile.hard_cap
    )

    if profile.target_budget is None or price_value is None:
        budget_zone = "unknown"
    elif price_value <= profile.target_budget:
        budget_zone = "in_budget"
    elif profile.hard_cap is not None and price_value <= profile.hard_cap:
        budget_zone = "stretch"
    else:
        budget_zone = "above_hard_cap"

    return {
        "matches_oled": matches_oled,
        "matches_rtx": matches_rtx,
        "gaming_signal": gaming_signal,
        "within_budget": within_budget,
        "within_hard_cap": within_hard_cap if profile.hard_cap is not None else None,
        "budget_zone": budget_zone,
        "price_value": price_value,
        "product_type": "laptop" if LAPTOP_PATTERN.search(combined_text) else None,
        "has_accessory_signal": bool(ACCESSORY_HINTS.intersection(set(_tokenize(item.title.lower())))),
    }


def _evaluate_candidate(item: AmazonScrapeResult, profile: QueryProfile) -> CandidateEvaluation:
    combined_text = _combine_candidate_text(item).lower()
    combined_tokens = set(_tokenize(combined_text))
    query_tokens = profile.core_tokens if profile.core_tokens else profile.tokens
    matched_tokens = [token for token in query_tokens if token in combined_tokens]
    matched_count = len(matched_tokens)
    token_coverage = matched_count / max(len(query_tokens), 1) if query_tokens else 0.0
    price_value = _parse_price_value(item.price)

    match_flags = _build_match_flags(profile, item, combined_text, price_value)
    matches_oled = match_flags["matches_oled"]
    matches_rtx = match_flags["matches_rtx"]
    gaming_signal = bool(match_flags["gaming_signal"])
    within_budget = bool(match_flags["within_budget"])
    within_hard_cap = bool(match_flags["within_hard_cap"]) if profile.hard_cap is not None else True
    budget_zone = str(match_flags["budget_zone"])
    has_accessory_signal = bool(match_flags["has_accessory_signal"])
    gpu_model = ((item.specs or {}).get("gpu_model") if item.specs else None) or _extract_gpu_model(combined_text)
    gpu_score = _gpu_score_from_model(str(gpu_model) if gpu_model else None)

    explicit_mismatch = False
    unknown_required_specs = 0
    if profile.must_have_oled:
        if matches_oled is False:
            explicit_mismatch = True
        elif matches_oled is None:
            unknown_required_specs += 1
    if profile.must_have_rtx:
        if matches_rtx is False:
            explicit_mismatch = True
        elif matches_rtx is None:
            unknown_required_specs += 1

    strict_match = not explicit_mismatch and unknown_required_specs == 0

    score = token_coverage * 100.0
    score += matched_count * 3.0

    if profile.wants_gaming and gaming_signal:
        score += 12.0
    elif profile.wants_gaming:
        score -= 4.0

    if gpu_score > 0:
        score += min(24.0, gpu_score / 8.0)

    if profile.must_have_oled and matches_oled is True:
        score += 18.0
    if profile.must_have_rtx and matches_rtx is True:
        score += 18.0

    if has_accessory_signal and not profile.wants_accessories:
        score -= 28.0

    if profile.target_budget is not None and price_value is not None:
        if within_budget:
            score += 10.0
            distance_ratio = abs(profile.target_budget - price_value) / max(profile.target_budget, 1.0)
            score += max(0.0, 10.0 - (distance_ratio * 20.0))
        elif budget_zone == "stretch":
            overshoot_ratio = (price_value - profile.target_budget) / max(profile.target_budget, 1.0)
            score -= 4.0 + (overshoot_ratio * 18.0)
        else:
            score -= 1000.0

    if explicit_mismatch:
        score -= 500.0
    elif unknown_required_specs > 0:
        score -= unknown_required_specs * 10.0

    if profile.has_must_have_filters:
        if strict_match and within_budget:
            selection_bucket = 0
        elif strict_match and budget_zone == "stretch":
            selection_bucket = 1
        elif not explicit_mismatch and unknown_required_specs > 0 and within_budget:
            selection_bucket = 2
        elif not explicit_mismatch and unknown_required_specs > 0 and budget_zone == "stretch":
            selection_bucket = 3
        else:
            selection_bucket = 6
    else:
        if within_budget:
            selection_bucket = 0
        elif budget_zone == "stretch":
            selection_bucket = 1
        else:
            selection_bucket = 6

    if explicit_mismatch:
        fallback_level = "constraint-mismatch"
    elif unknown_required_specs > 0:
        fallback_level = "unknown-specs"
    elif budget_zone == "stretch":
        fallback_level = "stretch-budget"
    else:
        fallback_level = "strict"

    score_breakdown = {
        "matched_tokens": matched_count,
        "token_coverage": round(token_coverage, 3),
        "gpu_score": round(gpu_score, 2),
        "budget_zone": budget_zone,
        "within_budget": within_budget,
        "within_hard_cap": within_hard_cap,
        "unknown_required_specs": unknown_required_specs,
        "strict_match": strict_match,
        "score": round(score, 2),
    }

    item.match_flags = {
        **match_flags,
        "strict_match": strict_match,
        "unknown_required_specs": unknown_required_specs,
        "explicit_mismatch": explicit_mismatch,
    }
    item.score_breakdown = score_breakdown
    item.fallback_level = fallback_level

    return CandidateEvaluation(
        item=item,
        price_value=price_value,
        matched_count=matched_count,
        token_coverage=token_coverage,
        budget_zone=budget_zone,
        within_budget=within_budget,
        within_hard_cap=within_hard_cap,
        matches_oled=matches_oled,
        matches_rtx=matches_rtx,
        gaming_signal=gaming_signal,
        gpu_model=str(gpu_model) if gpu_model else None,
        gpu_score=gpu_score,
        explicit_mismatch=explicit_mismatch,
        unknown_required_specs=unknown_required_specs,
        strict_match=strict_match,
        selection_bucket=selection_bucket,
        score=score,
        score_breakdown=score_breakdown,
        fallback_level=fallback_level,
    )


def _sort_key_for_candidate(candidate: CandidateEvaluation) -> tuple[Any, ...]:
    price_key = candidate.price_value if candidate.price_value is not None else float("inf")
    return (
        candidate.selection_bucket,
        -round(candidate.score, 3),
        -candidate.matched_count,
        -round(candidate.token_coverage, 3),
        price_key,
        candidate.item.title.lower(),
        candidate.item.asin,
    )


def _sort_key_for_family_candidate(
    candidate: CandidateEvaluation, profile: QueryProfile
) -> tuple[Any, ...]:
    price_key = candidate.price_value if candidate.price_value is not None else float("inf")
    if profile.target_budget is None:
        budget_rank = 0
        budget_price_key = 0.0
    elif candidate.price_value is None:
        budget_rank = 2
        budget_price_key = 0.0
    elif candidate.within_budget:
        budget_rank = 0
        budget_price_key = -candidate.price_value
    elif candidate.budget_zone == "stretch" and candidate.within_hard_cap:
        budget_rank = 1
        budget_price_key = -candidate.price_value
    else:
        budget_rank = 2
        budget_price_key = price_key

    return (
        candidate.selection_bucket,
        budget_rank,
        budget_price_key,
        -round(_spec_value_score(candidate.item), 3),
        -round(candidate.gpu_score, 3),
        -round(candidate.score, 3),
        -candidate.matched_count,
        price_key,
        candidate.item.title.lower(),
        candidate.item.asin,
    )


def _dedupe_by_product_family(
    items: Iterable[AmazonScrapeResult], profile: QueryProfile
) -> tuple[list[AmazonScrapeResult], dict[str, Any]]:
    unique_items = _dedupe_by_asin(items)
    grouped: dict[str, list[AmazonScrapeResult]] = {}
    for item in unique_items:
        grouped.setdefault(_build_product_family_key(item), []).append(item)

    deduped: list[AmazonScrapeResult] = []
    collapsed_groups: list[dict[str, Any]] = []
    for family_key, family_items in grouped.items():
        if len(family_items) == 1:
            deduped.append(family_items[0])
            continue

        evaluations = [_evaluate_candidate(item, profile) for item in family_items]
        winner = min(evaluations, key=lambda candidate: _sort_key_for_family_candidate(candidate, profile))
        deduped.append(winner.item)
        collapsed_groups.append(
            {
                "family_key": family_key,
                "selected_asin": winner.item.asin,
                "selected_price": winner.item.price,
                "collapsed_asins": [item.asin for item in family_items],
            }
        )

    return deduped, {
        "input_count": len(unique_items),
        "output_count": len(deduped),
        "collapsed_group_count": len(collapsed_groups),
        "collapsed_groups": collapsed_groups[:10],
    }


def _rank_results_for_query(
    query: str,
    items: Iterable[AmazonScrapeResult],
) -> tuple[list[AmazonScrapeResult], list[CandidateEvaluation], QueryProfile]:
    profile = _build_query_profile(query)
    evaluations = [_evaluate_candidate(item, profile) for item in _dedupe_by_asin(items)]

    ranked = [
        evaluation.item
        for evaluation in sorted(evaluations, key=_sort_key_for_candidate)
        if not evaluation.explicit_mismatch and (evaluation.within_hard_cap or profile.hard_cap is None)
    ]

    if not ranked:
        ranked = [
            evaluation.item
            for evaluation in sorted(evaluations, key=_sort_key_for_candidate)
            if not evaluation.explicit_mismatch
        ]

    return ranked, sorted(evaluations, key=_sort_key_for_candidate), profile


def _to_model_dump(item: AmazonScrapeResult) -> dict[str, Any]:
    if hasattr(item, "model_dump"):
        return item.model_dump(exclude_none=True)
    return item.dict(exclude_none=True)


def _normalize_query_for_cache(query: str) -> str:
    return " ".join(query.lower().split())


def _load_cache_map() -> dict[str, Any]:
    if not CACHE_FILE.exists():
        return {}
    try:
        raw = json.loads(CACHE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}
    return raw if isinstance(raw, dict) else {}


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


def _should_cache_results(profile: QueryProfile, evaluations: list[CandidateEvaluation]) -> bool:
    eligible = [evaluation for evaluation in evaluations if not evaluation.explicit_mismatch]
    if len(eligible) >= 3:
        return True
    if profile.has_must_have_filters and any(evaluation.strict_match for evaluation in eligible):
        return True
    return False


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


async def _scrape_query_variants(query: str, profile: QueryProfile) -> tuple[list[AmazonScrapeResult], dict[str, Any]]:
    variants = _build_query_variants(query, profile)
    semaphore = asyncio.Semaphore(SEARCH_CONCURRENCY)
    results: list[AmazonScrapeResult] = []
    debug_pages: list[dict[str, Any]] = []

    async def scrape_variant_page(variant: str, page_number: int) -> tuple[str, int, list[AmazonScrapeResult]]:
        encoded = quote_plus(variant)
        search_url = f"{AMAZON_CA_BASE_URL}/s?k={encoded}&page={page_number}"
        async with semaphore:
            page_results, _ = await _scrape_search_page(search_url)
        return variant, page_number, page_results

    tasks = [
        asyncio.create_task(scrape_variant_page(variant, page_number))
        for variant in variants
        for page_number in range(1, MAX_SEARCH_PAGES + 1)
    ]

    for variant, page_number, page_results in await asyncio.gather(*tasks):
        debug_pages.append(
            {
                "variant": variant,
                "page": page_number,
                "results": len(page_results),
            }
        )
        results.extend(page_results)

    return _dedupe_by_asin(results), {
        "variants": variants,
        "pages": debug_pages,
        "raw_candidate_count": len(_dedupe_by_asin(results)),
    }


def _build_debug_payload(
    profile: QueryProfile,
    retrieval_debug: dict[str, Any],
    evaluations: list[CandidateEvaluation],
    limit: int,
) -> dict[str, Any]:
    top_evaluations = evaluations[:limit]
    return {
        "query_profile": {
            "must_have_oled": profile.must_have_oled,
            "must_have_rtx": profile.must_have_rtx,
            "wants_gaming": profile.wants_gaming,
            "product_type": profile.product_type,
            "target_budget": _serialize_budget(profile.target_budget),
            "hard_cap": _serialize_budget(profile.hard_cap),
        },
        "retrieval": retrieval_debug,
        "top_candidates": [
            {
                "asin": evaluation.item.asin,
                "title": evaluation.item.title,
                "price": evaluation.item.price,
                "budget_zone": evaluation.budget_zone,
                "fallback_level": evaluation.fallback_level,
                "strict_match": evaluation.strict_match,
                "score_breakdown": evaluation.score_breakdown,
                "match_flags": evaluation.item.match_flags,
            }
            for evaluation in top_evaluations
        ],
    }


async def _finalize_scrape_results(
    query: str,
    items: list[AmazonScrapeResult],
    limit: int,
    debug_enabled: bool,
    retrieval_debug: dict[str, Any],
) -> ScrapeResponse:
    enriched_items = await _enrich_candidates(items)
    profile = _build_query_profile(query)
    family_deduped_items, family_dedup_debug = _dedupe_by_product_family(enriched_items, profile)
    ranked_items, evaluations, profile = _rank_results_for_query(query, family_deduped_items)
    limited_items = ranked_items[:limit]

    if limited_items and _should_cache_results(profile, evaluations):
        await _set_cached_results(query, ranked_items)

    response = ScrapeResponse(data=limited_items)
    if debug_enabled:
        response.debug = _build_debug_payload(
            profile,
            {
                **retrieval_debug,
                "family_dedup": family_dedup_debug,
            },
            evaluations,
            limit,
        )
    return response


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/scrape", response_model=ScrapeResponse)
async def scrape_amazon(
    keywords: str = Query(..., min_length=2, max_length=200),
    limit: int = Query(PAGE_SIZE, ge=1, le=PAGE_SIZE),
    refresh: bool = Query(False),
    debug: bool = Query(False),
) -> ScrapeResponse:
    query = keywords.strip()
    if not query:
        raise HTTPException(status_code=400, detail="keywords cannot be empty")

    if not refresh:
        cached = await _get_cached_results(query, limit)
        if cached is not None:
            response = ScrapeResponse(data=cached)
            if debug:
                ranked_items, evaluations, profile = _rank_results_for_query(query, cached)
                response.data = ranked_items[:limit]
                response.debug = _build_debug_payload(
                    profile,
                    {
                        "variants": ["cache-hit"],
                        "pages": [],
                        "raw_candidate_count": len(cached),
                    },
                    evaluations,
                    limit,
                )
            return response

    profile = _build_query_profile(query)
    scraped_items, retrieval_debug = await _scrape_query_variants(query, profile)
    if not scraped_items:
        return ScrapeResponse(
            data=[],
            debug=_build_debug_payload(profile, retrieval_debug, [], limit) if debug else None,
        )

    return await _finalize_scrape_results(
        query=query,
        items=scraped_items,
        limit=limit,
        debug_enabled=debug,
        retrieval_debug=retrieval_debug,
    )
