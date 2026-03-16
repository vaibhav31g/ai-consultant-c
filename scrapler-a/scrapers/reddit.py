from __future__ import annotations

import asyncio
import math
import re
from collections import Counter
from typing import Any
from urllib.parse import quote_plus

import httpx
from bs4 import BeautifulSoup
from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel
from scrapling.fetchers import StealthyFetcher

reddit_router = APIRouter()

REDDIT_BASE_URL = "https://www.reddit.com"
NO_REDDIT_SIGNAL_MESSAGE = "No significant community issues reported yet."
REDDIT_TOKEN_PATTERN = re.compile(r"[a-z0-9][a-z0-9.+/#-]*", re.IGNORECASE)
REDDIT_QUERY_STOPWORDS = {
    "a",
    "an",
    "and",
    "best",
    "for",
    "gaming",
    "gb",
    "inch",
    "inches",
    "laptop",
    "new",
    "of",
    "pc",
    "review",
    "the",
    "vs",
    "with",
}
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
REDDIT_COMPLAINT_PATTERNS: dict[str, re.Pattern[str]] = {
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
POSITIVE_TONE_PATTERN = re.compile(
    r"\b(great|excellent|solid|love|recommend|worth it|reliable|fast|smooth|happy)\b",
    re.IGNORECASE,
)
NEGATIVE_TONE_PATTERN = re.compile(
    r"\b(bad|terrible|awful|avoid|regret|return(?:ed)?|problem|issue|bug|stutter|lag|noisy)\b",
    re.IGNORECASE,
)


class RedditSentimentResponse(BaseModel):
    top_complaints: list[str]
    community_verdict: str
    sentiment_score: int
    has_signal: bool
    matched_posts: int


def _clean_text(value: str | None) -> str:
    if not value:
        return ""
    return " ".join(value.split()).strip()


def _tokenize(value: str) -> list[str]:
    return [token.lower() for token in REDDIT_TOKEN_PATTERN.findall(value.lower())]


def _build_reddit_query_candidates(model_query: str) -> list[str]:
    cleaned = _clean_text(model_query)
    if not cleaned:
        return []

    tokens = _tokenize(cleaned)
    focused_tokens = [
        token for token in tokens if token not in REDDIT_QUERY_STOPWORDS and len(token) > 1
    ]
    focused = " ".join(focused_tokens[:7]).strip()
    broad = " ".join(tokens[:8]).strip()

    candidates = [
        f'{cleaned} issues OR review OR "worth it" OR thermals OR battery',
    ]
    if focused:
        candidates.append(f'{focused} issues OR review OR owners')
    if broad and broad != focused:
        candidates.append(f'{broad} review OR issues')

    deduped: list[str] = []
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


def _parse_reddit_number(raw: str | None) -> int:
    text = _clean_text(raw).lower().replace(",", "")
    if not text:
        return 0

    text = text.replace("points", "").replace("point", "").replace("comments", "").replace("comment", "").strip()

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


def _extract_reddit_posts_from_html(html: str) -> list[dict[str, Any]]:
    if not html.strip():
        return []

    soup = BeautifulSoup(html, "html.parser")
    posts: list[dict[str, Any]] = []
    seen_urls: set[str] = set()

    def push_post(title: str, href: str, score_hint: str = "", comments_hint: str = "") -> None:
        normalized_title = _clean_text(title)
        url = _to_absolute_reddit_url(href)
        if not normalized_title or not url:
            return
        if "/comments/" not in url:
            return
        if url in seen_urls:
            return

        post = {
            "title": normalized_title,
            "url": url,
            "score": _parse_reddit_number(score_hint),
            "comment_count": _parse_reddit_number(comments_hint),
        }
        seen_urls.add(url)
        posts.append(post)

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
        push_post(title, href, score_hint, comments_hint)
        if len(posts) >= 7:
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
            meta_text = _clean_text(container.get_text(" ", strip=True))
            title = _clean_text(title_el.get_text(" ", strip=True) if title_el else "")
            href = _clean_text(link_el.get("href", "") if link_el else "")

            score_hint = ""
            comments_hint = ""
            score_match = re.search(r"(\d+(?:\.\d+)?[km]?)\s*(?:upvotes?|points?)\b", meta_text, re.IGNORECASE)
            comments_match = re.search(r"(\d+(?:\.\d+)?[km]?)\s*comments?\b", meta_text, re.IGNORECASE)
            if score_match:
                score_hint = score_match.group(1)
            if comments_match:
                comments_hint = comments_match.group(1)

            push_post(title, href, score_hint, comments_hint)
            if len(posts) >= 7:
                break

    posts.sort(key=lambda item: (item["score"], item["comment_count"]), reverse=True)
    return posts[:7]


def _extract_reddit_posts_from_json(payload: Any) -> list[dict[str, Any]]:
    if not isinstance(payload, dict):
        return []

    data = payload.get("data")
    if not isinstance(data, dict):
        return []

    children = data.get("children")
    if not isinstance(children, list):
        return []

    posts: list[dict[str, Any]] = []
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
        if "/comments/" not in url:
            continue
        if url in seen_urls:
            continue

        score = int(child_data.get("score") or 0)
        comment_count = int(child_data.get("num_comments") or 0)

        posts.append(
            {
                "title": title,
                "url": url,
                "score": max(0, score),
                "comment_count": max(0, comment_count),
            }
        )
        seen_urls.add(url)

        if len(posts) >= 9:
            break

    posts.sort(key=lambda item: (item["score"], item["comment_count"]), reverse=True)
    return posts[:7]


def _extract_thread_comments_from_json(payload: Any, limit: int = 12) -> list[str]:
    comments: list[str] = []
    seen: set[str] = set()

    def add_comment(raw_text: str | None) -> None:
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


def _extract_thread_comments_from_html(html: str, limit: int = 10) -> list[str]:
    if not html.strip():
        return []

    soup = BeautifulSoup(html, "html.parser")
    comments: list[str] = []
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

    return comments[:limit]


def _extract_top_complaints(texts: list[str]) -> list[str]:
    corpus = " ".join(texts)
    if not corpus.strip():
        return []

    matches: Counter[str] = Counter()
    for complaint, pattern in REDDIT_COMPLAINT_PATTERNS.items():
        count = len(pattern.findall(corpus))
        if count > 0:
            matches[complaint] = count

    return [complaint for complaint, _ in matches.most_common(3)]


def _compute_sentiment_score(posts: list[dict[str, Any]], texts: list[str]) -> int:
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


def _build_community_verdict(complaints: list[str], sentiment_score: int) -> str:
    if not complaints:
        return NO_REDDIT_SIGNAL_MESSAGE

    if sentiment_score >= 7:
        return f"Generally recommended by Reddit users, but watch out for {complaints[0].lower()}."
    if sentiment_score <= 4:
        return f"Community feedback leans cautious due to recurring {complaints[0].lower()} concerns."
    return f"Mixed community sentiment: solid value for many, with repeated complaints about {complaints[0].lower()}."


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


async def _fetch_json(url: str, headers: dict[str, str]) -> Any:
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


def _build_reddit_signal_response(
    posts: list[dict[str, Any]], corpus_texts: list[str]
) -> RedditSentimentResponse:
    complaints = _extract_top_complaints(corpus_texts)
    sentiment_score = _compute_sentiment_score(posts, corpus_texts)

    top_engagement = sum(
        int(post.get("score", 0) or 0) + int(post.get("comment_count", 0) or 0)
        for post in posts[:3]
    )
    title_count = min(len(posts), 7)
    comment_count = max(0, len(corpus_texts) - title_count)
    has_signal = bool(complaints) or comment_count >= 3 or top_engagement >= 40

    if not has_signal:
        return RedditSentimentResponse(
            top_complaints=[],
            community_verdict=NO_REDDIT_SIGNAL_MESSAGE,
            sentiment_score=0,
            has_signal=False,
            matched_posts=len(posts),
        )

    verdict = _build_community_verdict(complaints, sentiment_score)
    return RedditSentimentResponse(
        top_complaints=complaints,
        community_verdict=verdict,
        sentiment_score=sentiment_score,
        has_signal=True,
        matched_posts=len(posts),
    )


@reddit_router.get("/api/verify-sentiment", response_model=RedditSentimentResponse)
async def verify_reddit_sentiment(
    model_name: str = Query(..., min_length=2, max_length=200),
) -> RedditSentimentResponse:
    query = model_name.strip()
    if not query:
        raise HTTPException(status_code=400, detail="model_name cannot be empty")

    posts: list[dict[str, Any]] = []
    for reddit_query in _build_reddit_query_candidates(query):
        json_search_url = (
            f"{REDDIT_BASE_URL}/search.json?q={quote_plus(reddit_query)}&sort=relevance&t=year&limit=12"
        )
        try:
            payload = await _fetch_json(json_search_url, REDDIT_JSON_HEADERS)
            posts = _extract_reddit_posts_from_json(payload)
        except Exception:
            posts = []

        if posts:
            break

        html_search_url = f"{REDDIT_BASE_URL}/search/?q={quote_plus(reddit_query)}&sort=relevance&t=year"
        search_html = ""
        try:
            search_html = await _fetch_raw_html(html_search_url, REDDIT_BROWSER_HEADERS)
        except Exception:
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
            except Exception:
                search_html = ""

        posts = _extract_reddit_posts_from_html(search_html)
        if posts:
            break

    if not posts:
        return RedditSentimentResponse(
            top_complaints=[],
            community_verdict=NO_REDDIT_SIGNAL_MESSAGE,
            sentiment_score=0,
            has_signal=False,
            matched_posts=0,
        )

    async def fetch_comments_for_post(post: dict[str, Any]) -> list[str]:
        post_url = _clean_text(post.get("url", ""))
        if not post_url:
            return []

        json_thread_url = f"{post_url.rstrip('/')}.json?sort=top&limit=12"
        try:
            payload = await _fetch_json(json_thread_url, REDDIT_JSON_HEADERS)
            comments = _extract_thread_comments_from_json(payload, limit=12)
            if comments:
                return comments
        except Exception:
            pass

        try:
            thread_html = await _fetch_raw_html(post_url, REDDIT_BROWSER_HEADERS)
            comments = _extract_thread_comments_from_html(thread_html, limit=12)
            if comments:
                return comments
        except Exception:
            pass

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
            return _extract_thread_comments_from_html(thread_html, limit=12)
        except Exception:
            return []

    top_posts = posts[:3]
    comments_by_post = await asyncio.gather(
        *(fetch_comments_for_post(post) for post in top_posts),
        return_exceptions=True,
    )
    comments: list[str] = []
    for batch in comments_by_post:
        if isinstance(batch, Exception):
            continue
        comments.extend(batch[:8])

    corpus_texts = [post["title"] for post in posts[:7]] + comments[:24]
    return _build_reddit_signal_response(posts, corpus_texts)
