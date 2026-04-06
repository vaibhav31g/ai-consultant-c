from __future__ import annotations

import asyncio
import json
import logging
import math
import re
import time
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from tempfile import gettempdir
from typing import Any, Dict, List, Optional, Pattern, Tuple
from urllib.parse import quote_plus

logger = logging.getLogger(__name__)

_REDDIT_CACHE_FILE = Path(gettempdir()) / "scrapler_reddit_sentiment_cache.json"
_REDDIT_CACHE_TTL = 60 * 60  # 1 hour
_REDDIT_CACHE_MAX = 100
_REDDIT_CACHE_LOCK = asyncio.Lock()

import httpx
from bs4 import BeautifulSoup
from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel
from scrapling.fetchers import StealthyFetcher

reddit_router = APIRouter()

REDDIT_BASE_URL = "https://old.reddit.com"
NO_REDDIT_SIGNAL_MESSAGE = "No significant community issues reported yet."
REDDIT_TOKEN_PATTERN = re.compile(r"[a-z0-9][a-z0-9.+/#-]*", re.IGNORECASE)
REDDIT_BROWSER_HEADERS = {
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Cache-Control": "no-cache",
    "Pragma": "no-cache",
    "Sec-CH-UA": '"Chromium";v="122", "Not(A:Brand";v="24", "Google Chrome";v="122"',
    "Sec-CH-UA-Mobile": "?0",
    "Sec-CH-UA-Platform": '"macOS"',
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Upgrade-Insecure-Requests": "1",
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
    ),
}
REDDIT_JSON_HEADERS = {
    **REDDIT_BROWSER_HEADERS,
    "Accept": "application/json,text/plain,*/*",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
}
KNOWN_BRANDS = {
    "acer",
    "alienware",
    "apple",
    "asus",
    "dell",
    "gigabyte",
    "hp",
    "lenovo",
    "msi",
    "razer",
    "samsung",
}
BRAND_SUBREDDITS: Dict[str, str] = {
    "acer": "AcerNitro",
    "alienware": "Alienware",
    "asus": "ASUSROG",
    "hp": "HPOmen",
    "lenovo": "LenovoLegion",
    "msi": "MSILaptops",
    "razer": "razer",
}
REDDIT_MODEL_DROP_TOKENS = {
    "amazon",
    "bundle",
    "computer",
    "desktop",
    "fhd",
    "gaming",
    "geforce",
    "inch",
    "inches",
    "laptop",
    "new",
    "notebook",
    "pc",
    "qhd",
    "screen",
    "series",
    "wqxga",
}
REDDIT_MODEL_STOP_PATTERN = re.compile(
    r"^(?:rtx|gtx|intel|amd|nvidia|geforce|core|ryzen|windows|ssd|ram|ddr\d|wi-?fi|bluetooth|"
    r"ips|oled|mini-?led|uhd|qhd|fhd|\d{2,3}hz|\d+(?:gb|tb)|backlit|rgb)$",
    re.IGNORECASE,
)
REDDIT_MODEL_TRAILING_NOISE_PATTERN = re.compile(
    r"\b(?:rtx|gtx|intel|amd|nvidia|geforce|core|ryzen|windows|ssd|ram|ddr\d|"
    r"\d{2,3}hz|\d+(?:gb|tb)|fhd|qhd|wqxga|ips|oled|mini-?led)\b",
    re.IGNORECASE,
)
REDDIT_COMPLAINT_PATTERNS: Dict[str, Pattern[str]] = {
    "Overheating / high temps": re.compile(
        r"\b(overheat(?:ing)?|hot\b|high temps?|thermal throttling|runs warm)\b",
        re.IGNORECASE,
    ),
    "Fan noise / coil whine": re.compile(
        r"\b(fan noise|loud fans?|coil whine|whining noise|high-pitched)\b",
        re.IGNORECASE,
    ),
    "Battery life concerns": re.compile(
        r"\b(battery life|battery drain|dies fast|poor battery|low battery)\b",
        re.IGNORECASE,
    ),
    "Build quality / reliability": re.compile(
        r"\b(build quality|qc issues?|quality control|broke|broken|defect|rma)\b",
        re.IGNORECASE,
    ),
    "Software / driver issues": re.compile(
        r"\b(driver issues?|drivers? crash|firmware|bios issue|software bug)\b",
        re.IGNORECASE,
    ),
    "Display issues": re.compile(
        r"\b(screen bleed|dead pixels?|flicker|ghosting|dim display|display issue)\b",
        re.IGNORECASE,
    ),
}
REDDIT_PRAISE_PATTERNS: Dict[str, Pattern[str]] = {
    "gaming performance": re.compile(
        r"\b(performance|fps|fast|smooth|powerful|runs games well|great for gaming)\b",
        re.IGNORECASE,
    ),
    "display quality": re.compile(
        r"\b(display|screen|panel|oled|bright|brightness|colors?|colour|colour accuracy)\b",
        re.IGNORECASE,
    ),
    "build quality": re.compile(
        r"\b(build quality|solid build|premium|sturdy|well built)\b",
        re.IGNORECASE,
    ),
    "thermals": re.compile(
        r"\b(thermals?|temps?|temperature|cooler than expected|runs cool)\b",
        re.IGNORECASE,
    ),
    "value": re.compile(
        r"\b(value|worth it|good deal|price to performance|bang for the buck)\b",
        re.IGNORECASE,
    ),
}
POSITIVE_TONE_PATTERN = re.compile(
    r"\b(great|excellent|solid|love|recommend|worth it|reliable|fast|smooth|happy)\b",
    re.IGNORECASE,
)
NEGATIVE_TONE_PATTERN = re.compile(
    r"\b(bad|terrible|awful|avoid|regret|return(?:ed)?|problem|issue|bug|stutter|lag|noisy)\b",
    re.IGNORECASE,
)
ACCESSORY_POST_PATTERN = re.compile(
    r"\b(case|sleeve|charger|dock|stand|skin|keyboard|mouse|bag|adapter)\b",
    re.IGNORECASE,
)
COMPARISON_POST_PATTERN = re.compile(
    r"\b(vs\.?|versus|compare|comparison|which should i buy|or should i get)\b",
    re.IGNORECASE,
)


class RedditSentimentResponse(BaseModel):
    top_complaints: List[str]
    community_verdict: str
    sentiment_score: int
    has_signal: bool
    matched_posts: int
    summary_paragraph: Optional[str] = None
    matched_model: Optional[str] = None
    matched_subreddits: List[str] = []
    top_post_url: Optional[str] = None


@dataclass(frozen=True)
class RedditProductContext:
    original_query: str
    sanitized_model: str
    brand: Optional[str]
    search_tokens: Tuple[str, ...]
    required_tokens: Tuple[str, ...]
    subreddit_targets: Tuple[str, ...]
    exact_phrase_pattern: Pattern[str]


def _clean_text(value: Optional[str]) -> str:
    if not value:
        return ""
    return " ".join(value.split()).strip()


def _tokenize(value: str) -> List[str]:
    return [token.lower() for token in REDDIT_TOKEN_PATTERN.findall(value.lower())]


def sanitize_model_for_reddit(model_name: str) -> str:
    cleaned = _clean_text(model_name)
    if not cleaned:
        return ""

    cleaned = re.sub(r"[\[\]()|,:]+", " ", cleaned)
    cleaned = re.sub(r"[\"'`]", "", cleaned)
    cleaned = _clean_text(cleaned)

    tokens = cleaned.split()
    kept: List[str] = []

    for token in tokens:
        bare = token.strip().strip(".").strip(",")
        normalized = bare.lower()
        if not normalized:
            continue

        if REDDIT_MODEL_STOP_PATTERN.match(normalized):
            break
        if normalized in REDDIT_MODEL_DROP_TOKENS:
            continue
        if re.fullmatch(r"\d+(?:gb|tb)", normalized):
            break
        if re.fullmatch(r"\d{2,3}hz", normalized):
            break
        if re.fullmatch(r"\d{3,4}p", normalized):
            break

        pretty = bare
        if re.fullmatch(r"\d{2}(?:\.\d)?", normalized):
            pretty = normalized.split(".")[0]
        if pretty.lower() in {existing.lower() for existing in kept}:
            continue
        kept.append(pretty)

        if len(kept) >= 6:
            break

    if not kept:
        fallback = re.sub(REDDIT_MODEL_TRAILING_NOISE_PATTERN, " ", cleaned)
        fallback_tokens = [token for token in fallback.split() if token.lower() not in REDDIT_MODEL_DROP_TOKENS]
        kept = fallback_tokens[:6]

    return _clean_text(" ".join(kept))


def _detect_brand(tokens: Tuple[str, ...]) -> Optional[str]:
    for token in tokens:
        if token in KNOWN_BRANDS:
            return token
    return None


def _build_subreddit_targets(context_query: str, brand: Optional[str]) -> Tuple[str, ...]:
    subreddits: List[str] = ["GamingLaptops", "laptops"]
    if brand and brand in BRAND_SUBREDDITS:
        subreddits.append(BRAND_SUBREDDITS[brand])

    deduped: List[str] = []
    seen: set[str] = set()
    for subreddit in subreddits:
        key = subreddit.lower()
        if key in seen:
            continue
        seen.add(key)
        deduped.append(subreddit)
    return tuple(deduped)


def _build_required_tokens(tokens: Tuple[str, ...], brand: Optional[str]) -> Tuple[str, ...]:
    required = [
        token
        for token in tokens
        if token != brand and (len(token) >= 3 or any(character.isdigit() for character in token))
    ]
    if not required:
        required = [token for token in tokens if token != brand]
    return tuple(required[:4])


def _build_exact_phrase_pattern(sanitized_model: str) -> Pattern[str]:
    escaped = re.escape(sanitized_model)
    return re.compile(rf"\b{escaped}\b", re.IGNORECASE)


def _build_product_context(model_name: str) -> RedditProductContext:
    sanitized_model = sanitize_model_for_reddit(model_name)
    tokens = tuple(_tokenize(sanitized_model))
    brand = _detect_brand(tokens)
    search_tokens = tuple(token for token in tokens if token not in {"gaming", "laptop"})
    required_tokens = _build_required_tokens(search_tokens, brand)
    subreddit_targets = _build_subreddit_targets(model_name, brand)
    return RedditProductContext(
        original_query=model_name,
        sanitized_model=sanitized_model or _clean_text(model_name),
        brand=brand,
        search_tokens=search_tokens,
        required_tokens=required_tokens,
        subreddit_targets=subreddit_targets,
        exact_phrase_pattern=_build_exact_phrase_pattern(sanitized_model or _clean_text(model_name)),
    )


def _build_reddit_query_candidates(context: RedditProductContext) -> List[str]:
    if not context.sanitized_model:
        return []

    subreddits = " OR ".join(f"subreddit:{subreddit}" for subreddit in context.subreddit_targets)
    focused_model = " ".join(context.required_tokens[:3]).strip() or context.sanitized_model
    candidates = [
        f'("{context.sanitized_model}" OR "{focused_model}") (issues OR review OR owners OR thermals) ({subreddits})',
        f'"{context.sanitized_model}" ("worth it" OR owners OR review) ({subreddits})',
        f'{focused_model} issues OR review ({subreddits})',
    ]

    deduped: List[str] = []
    seen: set[str] = set()
    for candidate in candidates:
        normalized = candidate.lower().strip()
        if not normalized or normalized in seen:
            continue
        seen.add(normalized)
        deduped.append(candidate)
    return deduped[:3]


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


def _to_absolute_reddit_url(href: str) -> str:
    clean_href = _clean_text(href)
    if not clean_href:
        return ""
    if clean_href.startswith("http://") or clean_href.startswith("https://"):
        return clean_href
    if clean_href.startswith("/"):
        return f"{REDDIT_BASE_URL}{clean_href}"
    return f"{REDDIT_BASE_URL}/{clean_href.lstrip('/')}"


def _extract_subreddit_from_url(url: str) -> Optional[str]:
    match = re.search(r"/r/([^/]+)/", url, re.IGNORECASE)
    return match.group(1) if match else None


def _parse_reddit_number(raw: Optional[str]) -> int:
    text = _clean_text(raw).lower().replace(",", "")
    if not text:
        return 0

    text = (
        text.replace("points", "")
        .replace("point", "")
        .replace("comments", "")
        .replace("comment", "")
        .strip()
    )

    multiplier = 1.0
    if text.endswith("k"):
        multiplier = 1_000.0
        text = text[:-1]
    elif text.endswith("m"):
        multiplier = 1_000_000.0
        text = text[:-1]

    try:
        return max(0, int(float(text) * multiplier))
    except ValueError:
        digits = re.sub(r"[^\d]", "", text)
        return int(digits) if digits else 0


def _extract_reddit_posts_from_html(html: str) -> List[Dict[str, Any]]:
    if not html.strip():
        return []

    soup = BeautifulSoup(html, "html.parser")
    posts: List[Dict[str, Any]] = []
    seen_urls: set[str] = set()

    def push_post(
        title: str,
        href: str,
        score_hint: str = "",
        comments_hint: str = "",
        subreddit_hint: str = "",
    ) -> None:
        normalized_title = _clean_text(title)
        url = _to_absolute_reddit_url(href)
        if not normalized_title or not url or "/comments/" not in url or url in seen_urls:
            return

        subreddit = _clean_text(subreddit_hint) or _extract_subreddit_from_url(url) or ""
        posts.append(
            {
                "title": normalized_title,
                "url": url,
                "score": _parse_reddit_number(score_hint),
                "comment_count": _parse_reddit_number(comments_hint),
                "subreddit": subreddit,
            }
        )
        seen_urls.add(url)

    for post in soup.select("shreddit-post"):
        title = (
            post.get("post-title")
            or post.get("title")
            or post.get("content-title")
            or _clean_text(post.get_text(" ", strip=True))
        )
        href = post.get("permalink") or post.get("content-href") or post.get("href") or ""
        score_hint = post.get("score") or post.get("score-value") or post.get("upvotes") or ""
        comments_hint = post.get("comment-count") or post.get("comments-count") or ""
        subreddit_hint = (
            post.get("subreddit-prefixed-name")
            or post.get("subreddit-name")
            or post.get("community-name")
            or ""
        )
        push_post(title, href, score_hint, comments_hint, subreddit_hint)
        if len(posts) >= 8:
            break

    if len(posts) < 5:
        containers = soup.select(
            "div[data-testid='post-container'], article[data-testid='post-container'], faceplate-tracker[data-testid='post-container']"
        )
        for container in containers:
            title_el = (
                container.select_one("h3")
                or container.select_one("a[data-testid='post-title']")
                or container.select_one("a[data-click-id='body']")
            )
            link_el = (
                container.select_one("a[data-testid='post-title'][href]")
                or container.select_one("a[data-click-id='body'][href]")
                or container.select_one("a[href*='/comments/']")
            )
            subreddit_el = container.select_one("a[href^='/r/']")
            meta_text = _clean_text(container.get_text(" ", strip=True))
            title = _clean_text(title_el.get_text(" ", strip=True) if title_el else "")
            href = _clean_text(link_el.get("href", "") if link_el else "")
            subreddit_hint = _clean_text(subreddit_el.get_text(" ", strip=True) if subreddit_el else "")

            score_hint = ""
            comments_hint = ""
            score_match = re.search(
                r"(\d+(?:\.\d+)?[km]?)\s*(?:upvotes?|points?)\b",
                meta_text,
                re.IGNORECASE,
            )
            comments_match = re.search(
                r"(\d+(?:\.\d+)?[km]?)\s*comments?\b",
                meta_text,
                re.IGNORECASE,
            )
            if score_match:
                score_hint = score_match.group(1)
            if comments_match:
                comments_hint = comments_match.group(1)

            push_post(title, href, score_hint, comments_hint, subreddit_hint)
            if len(posts) >= 8:
                break

    if len(posts) < 5:
        for result_link in soup.select("div.search-result-link, div.search-result"):
            title_el = result_link.select_one("a.search-title")
            if not title_el:
                title_el = result_link.select_one("a.may-blank[href*='/comments/']")
            if not title_el:
                continue

            title = _clean_text(title_el.get_text(" ", strip=True))
            href = title_el.get("href", "")

            score_el = result_link.select_one("span.search-score")
            score_hint = _clean_text(score_el.get_text(" ", strip=True)) if score_el else ""

            comments_el = result_link.select_one("a.search-comments")
            comments_hint = _clean_text(comments_el.get_text(" ", strip=True)) if comments_el else ""

            subreddit_el = result_link.select_one("a.search-subreddit-link")
            subreddit_hint = _clean_text(subreddit_el.get_text(" ", strip=True)) if subreddit_el else ""

            push_post(title, href, score_hint, comments_hint, subreddit_hint)
            if len(posts) >= 8:
                break

    if len(posts) < 5:
        for thing in soup.select("div.thing[data-fullname]"):
            title_el = thing.select_one("a.title, a.search-title, a.may-blank[href*='/comments/']")
            if not title_el:
                continue

            title = _clean_text(title_el.get_text(" ", strip=True))
            href = title_el.get("href", "")

            score_el = thing.select_one("span.search-score, div.score, span.score")
            score_hint = _clean_text(score_el.get_text(" ", strip=True)) if score_el else ""

            comments_el = thing.select_one("a.comments, a.search-comments, a.bylink")
            comments_hint = _clean_text(comments_el.get_text(" ", strip=True)) if comments_el else ""

            subreddit_el = thing.select_one("a.search-subreddit-link, a[href^='/r/']")
            subreddit_hint = _clean_text(subreddit_el.get_text(" ", strip=True)) if subreddit_el else ""

            push_post(title, href, score_hint, comments_hint, subreddit_hint)
            if len(posts) >= 8:
                break

    if len(posts) < 5:
        for link in soup.select("a[href*='/comments/']"):
            href = link.get("href", "")
            if "/comments/" not in href:
                continue
            title = _clean_text(link.get_text(" ", strip=True))
            if not title or len(title) < 8:
                continue
            push_post(title, href)
            if len(posts) >= 8:
                break

    posts.sort(key=lambda item: (item["score"], item["comment_count"]), reverse=True)
    return posts[:8]


def _extract_reddit_posts_from_json(payload: Any) -> List[Dict[str, Any]]:
    if not isinstance(payload, dict):
        return []

    data = payload.get("data")
    if not isinstance(data, dict):
        return []

    children = data.get("children")
    if not isinstance(children, list):
        return []

    posts: List[Dict[str, Any]] = []
    seen_urls: set[str] = set()

    for child in children:
        if not isinstance(child, dict):
            continue
        child_data = child.get("data")
        if not isinstance(child_data, dict):
            continue

        title = _clean_text(child_data.get("title"))
        permalink = _clean_text(child_data.get("permalink"))
        if not title or not permalink:
            continue

        url = _to_absolute_reddit_url(permalink)
        if "/comments/" not in url or url in seen_urls:
            continue

        posts.append(
            {
                "title": title,
                "url": url,
                "score": max(0, int(child_data.get("score") or 0)),
                "comment_count": max(0, int(child_data.get("num_comments") or 0)),
                "subreddit": _clean_text(child_data.get("subreddit")),
            }
        )
        seen_urls.add(url)

        if len(posts) >= 10:
            break

    posts.sort(key=lambda item: (item["score"], item["comment_count"]), reverse=True)
    return posts[:8]


def _extract_thread_comments_from_json(payload: Any, limit: int = 12) -> List[str]:
    comments: List[str] = []
    seen: set[str] = set()

    def add_comment(raw_text: Optional[str]) -> None:
        text = _clean_text(raw_text)
        if len(text) < 20:
            return
        lowered = text.lower()
        if lowered in seen:
            return
        seen.add(lowered)
        comments.append(text)

    def walk(node: Any) -> None:
        if len(comments) >= limit:
            return

        if isinstance(node, list):
            for item in node:
                walk(item)
                if len(comments) >= limit:
                    return
            return

        if not isinstance(node, dict):
            return

        kind = node.get("kind")
        data = node.get("data")
        if isinstance(data, dict):
            if kind == "t1":
                add_comment(data.get("body"))
                replies = data.get("replies")
                if isinstance(replies, dict):
                    walk(replies)

            children = data.get("children")
            if isinstance(children, list):
                walk(children)

    walk(payload)
    return comments[:limit]


def _extract_thread_comments_from_html(html: str, limit: int = 10) -> List[str]:
    if not html.strip():
        return []

    soup = BeautifulSoup(html, "html.parser")
    comments: List[str] = []
    seen: set[str] = set()

    def add_comment(raw_text: str) -> None:
        text = _clean_text(raw_text)
        if len(text) < 20:
            return
        lowered = text.lower()
        if lowered in seen:
            return
        seen.add(lowered)
        comments.append(text)

    for element in soup.select("shreddit-comment"):
        candidate = (
            element.get("body")
            or element.get("comment-body")
            or element.get("content")
            or element.get_text(" ", strip=True)
        )
        add_comment(candidate)
        if len(comments) >= limit:
            return comments[:limit]

    fallback_nodes = soup.select(
        "div[data-testid='comment'] div[style*='max-height'], div[data-testid='comment'] p, div.Comment p"
    )
    for node in fallback_nodes:
        add_comment(node.get_text(" ", strip=True))
        if len(comments) >= limit:
            break

    if len(comments) < limit:
        for comment_div in soup.select("div.comment div.md, div.thing.comment div.md"):
            add_comment(comment_div.get_text(" ", strip=True))
            if len(comments) >= limit:
                break

    if len(comments) < limit:
        for entry_div in soup.select("div.entry div.md"):
            add_comment(entry_div.get_text(" ", strip=True))
            if len(comments) >= limit:
                break

    return comments[:limit]


def _extract_top_complaints(texts: List[str]) -> List[str]:
    corpus = " ".join(texts)
    if not corpus.strip():
        return []

    matches: Counter[str] = Counter()
    for complaint, pattern in REDDIT_COMPLAINT_PATTERNS.items():
        count = len(pattern.findall(corpus))
        if count > 0:
            matches[complaint] = count

    return [complaint for complaint, _ in matches.most_common(3)]


def _extract_top_praises(texts: List[str]) -> List[str]:
    corpus = " ".join(texts)
    if not corpus.strip():
        return []

    matches: Counter[str] = Counter()
    for praise, pattern in REDDIT_PRAISE_PATTERNS.items():
        count = len(pattern.findall(corpus))
        if count > 0:
            matches[praise] = count

    return [praise for praise, _ in matches.most_common(2)]


def _compute_sentiment_score(posts: List[Dict[str, Any]], texts: List[str]) -> int:
    if not posts:
        return 5

    top_post = posts[0]
    top_score = int(top_post.get("score", 0) or 0)
    comment_count = int(top_post.get("comment_count", 0) or 0)

    corpus = " ".join(texts)
    positive_hits = len(POSITIVE_TONE_PATTERN.findall(corpus))
    negative_hits = len(NEGATIVE_TONE_PATTERN.findall(corpus))
    tone = (positive_hits - negative_hits) / max(1, positive_hits + negative_hits)

    engagement_boost = min(2.5, math.log10(top_score + 1))
    discussion_boost = min(1.5, math.log10(comment_count + 1))
    tone_adjustment = max(-2.5, min(2.5, tone * 3.0))

    raw_score = 5.0 + engagement_boost + discussion_boost + tone_adjustment
    return int(max(1, min(10, round(raw_score))))


def _build_community_verdict(complaints: List[str], sentiment_score: int) -> str:
    if not complaints:
        return NO_REDDIT_SIGNAL_MESSAGE

    if sentiment_score >= 7:
        return f"Generally recommended by Reddit users, but watch out for {complaints[0].lower()}."
    if sentiment_score <= 4:
        return f"Community feedback leans cautious due to recurring {complaints[0].lower()} concerns."
    return f"Mixed community sentiment: solid value for many, with repeated complaints about {complaints[0].lower()}."


def _build_summary_paragraph(
    context: RedditProductContext,
    praises: List[str],
    complaints: List[str],
    sentiment_score: int,
) -> Optional[str]:
    if not praises and not complaints:
        return None

    model = context.sanitized_model
    praise_clause = ""
    complaint_clause = ""

    if praises:
        if len(praises) > 1:
            praise_clause = f"especially for {praises[0]} and {praises[1]}"
        else:
            praise_clause = f"especially for {praises[0]}"

    if complaints:
        complaint_clause = f"The main watch-out is {complaints[0].lower()}."

    if sentiment_score >= 7:
        first_sentence = f"Reddit chatter on the {model} is generally positive"
        if praise_clause:
            first_sentence += f", {praise_clause}"
        first_sentence += "."
    elif sentiment_score <= 4:
        first_sentence = f"Reddit feedback on the {model} leans cautious"
        if complaints:
            first_sentence += f", mostly because of {complaints[0].lower()}"
        first_sentence += "."
    else:
        first_sentence = f"Reddit feedback on the {model} is mixed"
        if praise_clause:
            first_sentence += f", with owners still calling out {praises[0]}"
        first_sentence += "."

    if complaint_clause:
        return f"{first_sentence} {complaint_clause}"

    if praises:
        return f"{first_sentence} Owners most often point to {praises[0]} as the reason it stands out."

    return first_sentence


async def _fetch_raw_html(url: str, headers: Dict[str, str]) -> str:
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


async def _fetch_json(url: str, headers: Dict[str, str]) -> Any:
    timeout = httpx.Timeout(30.0, connect=20.0)
    async with httpx.AsyncClient(
        follow_redirects=True,
        timeout=timeout,
        headers=headers,
    ) as client:
        response = await client.get(url)
        if response.status_code != 200:
            raise RuntimeError(f"Request failed with {response.status_code}")
        return response.json()


def _score_post_match(post: Dict[str, Any], context: RedditProductContext) -> float:
    title = _clean_text(str(post.get("title", "")))
    if not title:
        return -1.0

    title_lower = title.lower()
    if ACCESSORY_POST_PATTERN.search(title_lower):
        return -1.0
    if COMPARISON_POST_PATTERN.search(title_lower):
        return -1.0

    title_tokens = set(_tokenize(title_lower))
    matched_search = sum(1 for token in context.search_tokens if token in title_tokens)
    matched_required = sum(1 for token in context.required_tokens if token in title_tokens)
    search_coverage = matched_search / max(len(context.search_tokens), 1)
    required_coverage = matched_required / max(len(context.required_tokens), 1)

    minimum_required_matches = 1 if len(context.required_tokens) <= 2 else 2
    if context.required_tokens and matched_required < minimum_required_matches:
        return -1.0
    if search_coverage < 0.55 and not context.exact_phrase_pattern.search(title_lower):
        return -1.0

    score = search_coverage * 100.0
    score += required_coverage * 70.0

    if context.exact_phrase_pattern.search(title_lower):
        score += 45.0

    subreddit = _clean_text(str(post.get("subreddit", "")))
    subreddit_lower = subreddit.lower()
    if subreddit_lower == "gaminglaptops":
        score += 20.0
    elif subreddit_lower == "laptops":
        score += 14.0
    elif subreddit_lower and subreddit_lower in {name.lower() for name in context.subreddit_targets}:
        score += 18.0

    score += min(18.0, math.log10(int(post.get("score", 0) or 0) + 1) * 8.0)
    score += min(12.0, math.log10(int(post.get("comment_count", 0) or 0) + 1) * 6.0)
    return score


def _rank_reddit_posts(posts: List[Dict[str, Any]], context: RedditProductContext) -> List[Dict[str, Any]]:
    ranked_rows: List[Tuple[float, Dict[str, Any]]] = []
    for post in posts:
        match_score = _score_post_match(post, context)
        if match_score < 0:
            continue
        ranked_rows.append((match_score, {**post, "match_score": round(match_score, 2)}))

    ranked_rows.sort(
        key=lambda row: (
            -row[0],
            -int(row[1].get("score", 0) or 0),
            -int(row[1].get("comment_count", 0) or 0),
            row[1].get("title", "").lower(),
        )
    )
    return [row[1] for row in ranked_rows[:5]]


def _build_reddit_signal_response(
    context: RedditProductContext,
    posts: List[Dict[str, Any]],
    corpus_texts: List[str],
) -> RedditSentimentResponse:
    complaints = _extract_top_complaints(corpus_texts)
    praises = _extract_top_praises(corpus_texts)
    sentiment_score = _compute_sentiment_score(posts, corpus_texts)

    matched_subreddits = [
        subreddit
        for subreddit in dict.fromkeys(
            _clean_text(str(post.get("subreddit", ""))) for post in posts if _clean_text(str(post.get("subreddit", "")))
        )
    ]
    top_post_url = _clean_text(str(posts[0].get("url", ""))) if posts else None

    verdict = _build_community_verdict(complaints, sentiment_score)
    summary_paragraph = _build_summary_paragraph(context, praises, complaints, sentiment_score)

    top_engagement = sum(
        int(post.get("score", 0) or 0) + int(post.get("comment_count", 0) or 0)
        for post in posts[:3]
    )
    comment_count = max(0, len(corpus_texts) - min(len(posts), 5))
    high_confidence_post = bool(posts and float(posts[0].get("match_score", 0.0) or 0.0) >= 50.0)
    has_signal = high_confidence_post and (
        bool(complaints)
        or bool(praises)
        or comment_count >= 3
        or top_engagement >= 45
    )

    return RedditSentimentResponse(
        top_complaints=complaints,
        community_verdict=verdict,
        sentiment_score=sentiment_score,
        has_signal=has_signal,
        matched_posts=len(posts),
        summary_paragraph=summary_paragraph,
        matched_model=context.sanitized_model,
        matched_subreddits=matched_subreddits,
        top_post_url=top_post_url or None,
    )


def _normalize_reddit_cache_key(value: str) -> str:
    return " ".join(value.lower().split())


def _load_reddit_cache() -> Dict[str, Any]:
    if not _REDDIT_CACHE_FILE.exists():
        return {}
    try:
        raw = json.loads(_REDDIT_CACHE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}
    return raw if isinstance(raw, dict) else {}


def _save_reddit_cache(cache_data: Dict[str, Any]) -> None:
    try:
        _REDDIT_CACHE_FILE.write_text(
            json.dumps(cache_data, ensure_ascii=True, separators=(",", ":")),
            encoding="utf-8",
        )
    except Exception:
        return


def _get_cached_reddit_response(cache_key: str) -> Optional["RedditSentimentResponse"]:
    cache_data = _load_reddit_cache()
    entry = cache_data.get(cache_key)
    if not isinstance(entry, dict):
        return None
    created_at = entry.get("created_at")
    if not isinstance(created_at, (int, float)):
        return None
    if time.time() - float(created_at) > _REDDIT_CACHE_TTL:
        return None
    data = entry.get("data")
    if not isinstance(data, dict):
        return None
    try:
        return RedditSentimentResponse(**data)
    except Exception:
        return None


def _store_reddit_cache(cache_key: str, response: "RedditSentimentResponse") -> None:
    cache_data = _load_reddit_cache()
    cache_data[cache_key] = {
        "created_at": time.time(),
        "data": response.model_dump(),
    }
    if len(cache_data) > _REDDIT_CACHE_MAX:
        sorted_entries = sorted(
            cache_data.items(),
            key=lambda e: float(e[1].get("created_at", 0.0))
            if isinstance(e[1], dict)
            else 0.0,
        )
        for stale_key, _ in sorted_entries[: len(cache_data) - _REDDIT_CACHE_MAX]:
            cache_data.pop(stale_key, None)
    _save_reddit_cache(cache_data)


@reddit_router.get("/api/verify-sentiment", response_model=RedditSentimentResponse)
async def verify_reddit_sentiment(
    model_name: str = Query(..., min_length=2, max_length=200),
) -> RedditSentimentResponse:
    query = model_name.strip()
    if not query:
        raise HTTPException(status_code=400, detail="model_name cannot be empty")

    cache_key = _normalize_reddit_cache_key(query)
    async with _REDDIT_CACHE_LOCK:
        cached_response = _get_cached_reddit_response(cache_key)
    if cached_response is not None:
        logger.info("Reddit cache hit for %r", cache_key)
        return cached_response

    context = _build_product_context(query)
    posts: List[Dict[str, Any]] = []

    for reddit_query in _build_reddit_query_candidates(context):
        json_search_url = (
            f"{REDDIT_BASE_URL}/search.json?q={quote_plus(reddit_query)}&sort=relevance&t=year&limit=12"
        )
        try:
            payload = await _fetch_json(json_search_url, REDDIT_JSON_HEADERS)
            posts = _rank_reddit_posts(_extract_reddit_posts_from_json(payload), context)
        except Exception as exc:
            logger.warning("Reddit JSON search failed for %r: %s", reddit_query, exc)
            posts = []

        if posts:
            break

        html_search_url = f"{REDDIT_BASE_URL}/search/?q={quote_plus(reddit_query)}&sort=relevance&t=year"
        search_html = ""
        try:
            search_html = await _fetch_raw_html(html_search_url, REDDIT_BROWSER_HEADERS)
        except Exception as exc:
            logger.warning("Reddit HTML search failed for %r: %s", reddit_query, exc)
            try:
                page = await asyncio.to_thread(
                    StealthyFetcher.fetch,
                    html_search_url,
                    headless=True,
                    network_idle=False,
                    wait=2_000,
                    timeout=90_000,
                    block_images=True,
                    disable_resources=False,
                )
                search_html = _get_page_html(page)
                logger.info(
                    "StealthyFetcher search HTML (%d chars) preview: %.300s",
                    len(search_html),
                    search_html[:300].replace("\n", " "),
                )
            except Exception as stealth_exc:
                logger.warning("Reddit StealthyFetcher search failed for %r: %s", reddit_query, stealth_exc)
                search_html = ""

        raw_html_posts = _extract_reddit_posts_from_html(search_html)
        logger.info("HTML parser extracted %d raw posts for query %r", len(raw_html_posts), reddit_query)
        posts = _rank_reddit_posts(raw_html_posts, context)
        if posts:
            break

    if not posts:
        no_signal = RedditSentimentResponse(
            top_complaints=[],
            community_verdict=NO_REDDIT_SIGNAL_MESSAGE,
            sentiment_score=0,
            has_signal=False,
            matched_posts=0,
            summary_paragraph=None,
            matched_model=context.sanitized_model,
            matched_subreddits=[],
            top_post_url=None,
        )
        async with _REDDIT_CACHE_LOCK:
            _store_reddit_cache(cache_key, no_signal)
        return no_signal

    async def fetch_comments_for_post(post: Dict[str, Any]) -> List[str]:
        post_url = _clean_text(str(post.get("url", "")))
        if not post_url:
            return []

        json_thread_url = f"{post_url.rstrip('/')}.json?sort=top&limit=12"
        try:
            payload = await _fetch_json(json_thread_url, REDDIT_JSON_HEADERS)
            comments = _extract_thread_comments_from_json(payload, limit=12)
            if comments:
                return comments
        except Exception as exc:
            logger.warning("Reddit JSON comments failed for %s: %s", post_url, exc)

        try:
            thread_html = await _fetch_raw_html(post_url, REDDIT_BROWSER_HEADERS)
            comments = _extract_thread_comments_from_html(thread_html, limit=12)
            if comments:
                return comments
        except Exception as exc:
            logger.warning("Reddit HTML comments failed for %s: %s", post_url, exc)

        try:
            page = await asyncio.to_thread(
                StealthyFetcher.fetch,
                post_url,
                headless=True,
                network_idle=False,
                wait=2_000,
                timeout=90_000,
                block_images=True,
                disable_resources=False,
            )
            thread_html = _get_page_html(page)
            logger.info(
                "StealthyFetcher comments HTML (%d chars) preview: %.300s",
                len(thread_html),
                thread_html[:300].replace("\n", " "),
            )
            return _extract_thread_comments_from_html(thread_html, limit=12)
        except Exception as exc:
            logger.warning("Reddit StealthyFetcher comments failed for %s: %s", post_url, exc)
            return []

    top_posts = posts[:1]
    comments_by_post = await asyncio.gather(
        *(fetch_comments_for_post(post) for post in top_posts),
        return_exceptions=True,
    )
    comments: List[str] = []
    for batch in comments_by_post:
        if isinstance(batch, Exception):
            logger.warning("Comment fetch raised exception: %s", batch)
            continue
        comments.extend(batch[:8])

    corpus_texts = [str(post["title"]) for post in posts[:5]] + comments[:24]
    response = _build_reddit_signal_response(context, posts, corpus_texts)

    async with _REDDIT_CACHE_LOCK:
        _store_reddit_cache(cache_key, response)

    return response
