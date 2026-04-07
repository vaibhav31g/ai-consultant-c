from __future__ import annotations

import asyncio
import json
import logging
import math
import re
import time
from dataclasses import dataclass
from pathlib import Path
from tempfile import gettempdir
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple
from urllib.parse import quote_plus

import httpx
from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel

from scrapers.reddit import sanitize_model_for_reddit

try:
    from youtube_transcript_api import YouTubeTranscriptApi
except Exception:  # pragma: no cover - import guard for environments missing optional deps
    YouTubeTranscriptApi = None


logger = logging.getLogger(__name__)

youtube_router = APIRouter()

_YOUTUBE_CACHE_FILE = Path(gettempdir()) / "scrapler_youtube_review_cache.json"
_YOUTUBE_CACHE_TTL = 60 * 60 * 6
_YOUTUBE_CACHE_MAX = 100
_YOUTUBE_CACHE_LOCK = asyncio.Lock()

_YOUTUBE_TOKEN_PATTERN = re.compile(r"[a-z0-9][a-z0-9.+/#-]*", re.IGNORECASE)
_YOUTUBE_REVIEW_PATTERN = re.compile(
    r"\b(review|reviewed|owners?|owner review|thoughts|impressions|after \d+ months?)\b",
    re.IGNORECASE,
)
_YOUTUBE_SHORTS_PATTERN = re.compile(r"\bshorts?\b", re.IGNORECASE)
_YOUTUBE_BENCHMARK_PATTERN = re.compile(
    r"\b(benchmark|fps test|gaming test|gameplay test|test in \d+ games)\b",
    re.IGNORECASE,
)
_YOUTUBE_LANGUAGE_PRIORITY = ("en", "en-US", "en-GB", "en-CA")
_YOUTUBE_SEARCH_MARKERS = (
    "var ytInitialData = ",
    "window['ytInitialData'] = ",
    'window["ytInitialData"] = ',
    "ytInitialData = ",
)
_YOUTUBE_BROWSER_HEADERS = {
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


class YouTubeTranscriptResponse(BaseModel):
    has_signal: bool
    matched_model: Optional[str] = None
    video_id: Optional[str] = None
    video_url: Optional[str] = None
    video_title: Optional[str] = None
    channel_name: Optional[str] = None
    duration_text: Optional[str] = None
    transcript_language: Optional[str] = None
    transcript_text: Optional[str] = None
    debug_code: Optional[str] = None


@dataclass(frozen=True)
class YouTubeSearchContext:
    original_query: str
    sanitized_model: str
    search_tokens: Tuple[str, ...]
    required_tokens: Tuple[str, ...]
    exact_phrase_pattern: re.Pattern[str]


@dataclass(frozen=True)
class YouTubeVideoCandidate:
    video_id: str
    video_url: str
    title: str
    channel_name: str
    duration_text: str
    duration_seconds: Optional[int]


def _clean_text(value: Optional[str]) -> str:
    if not value:
        return ""
    return " ".join(str(value).split()).strip()


def _tokenize(value: str) -> List[str]:
    return [token.lower() for token in _YOUTUBE_TOKEN_PATTERN.findall(value.lower())]


def _build_required_tokens(tokens: Tuple[str, ...]) -> Tuple[str, ...]:
    required = [
        token
        for token in tokens
        if token not in {"gaming", "laptop", "notebook", "review"}
        and (len(token) >= 3 or any(character.isdigit() for character in token))
    ]
    if not required:
        required = [token for token in tokens if token not in {"review"}]
    return tuple(required[:4])


def _build_youtube_search_context(model_name: str) -> YouTubeSearchContext:
    sanitized_model = sanitize_model_for_reddit(model_name) or _clean_text(model_name)
    tokens = tuple(_tokenize(sanitized_model))
    required_tokens = _build_required_tokens(tokens)
    return YouTubeSearchContext(
        original_query=model_name,
        sanitized_model=sanitized_model,
        search_tokens=tokens,
        required_tokens=required_tokens,
        exact_phrase_pattern=re.compile(rf"\b{re.escape(sanitized_model)}\b", re.IGNORECASE),
    )


def _duration_to_seconds(duration_text: str) -> Optional[int]:
    cleaned = _clean_text(duration_text)
    if not cleaned:
        return None
    if cleaned.lower() in {"live", "upcoming"}:
        return None

    parts = cleaned.split(":")
    if not all(part.isdigit() for part in parts):
        return None

    total = 0
    for part in parts:
        total = (total * 60) + int(part)
    return total


def _normalize_candidate(raw: Dict[str, Any]) -> Optional[YouTubeVideoCandidate]:
    if not isinstance(raw, dict):
        return None

    video_id = _clean_text(raw.get("id"))
    title = _clean_text(raw.get("title"))
    link = _clean_text(raw.get("link")) or (f"https://www.youtube.com/watch?v={video_id}" if video_id else "")
    channel = raw.get("channel")
    if isinstance(channel, dict):
        channel_name = _clean_text(channel.get("name"))
    else:
        channel_name = _clean_text(channel)
    duration_text = _clean_text(raw.get("duration"))

    if not video_id or not title or not link:
        return None

    return YouTubeVideoCandidate(
        video_id=video_id,
        video_url=link,
        title=title,
        channel_name=channel_name,
        duration_text=duration_text,
        duration_seconds=_duration_to_seconds(duration_text),
    )


def _score_candidate(candidate: YouTubeVideoCandidate, context: YouTubeSearchContext) -> float:
    title = candidate.title.lower()
    if _YOUTUBE_SHORTS_PATTERN.search(title):
        return -1.0

    duration_seconds = candidate.duration_seconds
    if duration_seconds is not None and duration_seconds < 240:
        return -1.0

    title_tokens = set(_tokenize(title))
    matched_search = sum(1 for token in context.search_tokens if token in title_tokens)
    matched_required = sum(1 for token in context.required_tokens if token in title_tokens)
    search_coverage = matched_search / max(len(context.search_tokens), 1)
    required_coverage = matched_required / max(len(context.required_tokens), 1)

    if context.required_tokens and matched_required == 0:
        return -1.0
    if search_coverage < 0.45 and not context.exact_phrase_pattern.search(title):
        return -1.0

    score = search_coverage * 110.0
    score += required_coverage * 90.0

    if context.exact_phrase_pattern.search(title):
        score += 60.0
    if _YOUTUBE_REVIEW_PATTERN.search(title):
        score += 20.0
    if _YOUTUBE_BENCHMARK_PATTERN.search(title):
        score -= 18.0

    if duration_seconds is not None:
        if 360 <= duration_seconds <= 2_400:
            score += 14.0
        elif duration_seconds > 5_400:
            score -= 8.0
        score += min(6.0, math.log10(max(duration_seconds, 1)))

    if candidate.channel_name:
        score += 4.0

    return score


def _rank_youtube_candidates(
    raw_candidates: Sequence[Dict[str, Any]],
    context: YouTubeSearchContext,
) -> List[YouTubeVideoCandidate]:
    scored_rows: List[Tuple[float, YouTubeVideoCandidate]] = []
    for raw in raw_candidates:
        candidate = _normalize_candidate(raw)
        if candidate is None:
            continue
        score = _score_candidate(candidate, context)
        if score < 0:
            continue
        scored_rows.append((score, candidate))

    scored_rows.sort(
        key=lambda row: (
            -row[0],
            -(row[1].duration_seconds or 0),
            row[1].title.lower(),
        )
    )
    return [row[1] for row in scored_rows[:5]]


def _coerce_transcript_segments(payload: Any) -> List[Dict[str, Any]]:
    if payload is None:
        return []
    if isinstance(payload, list):
        return [segment for segment in payload if isinstance(segment, dict)]

    iterable: Optional[Iterable[Any]] = None
    if hasattr(payload, "to_raw_data") and callable(payload.to_raw_data):
        try:
            raw_data = payload.to_raw_data()
        except Exception:
            raw_data = None
        if isinstance(raw_data, list):
            return [segment for segment in raw_data if isinstance(segment, dict)]

    if hasattr(payload, "snippets"):
        iterable = getattr(payload, "snippets", None)
    elif hasattr(payload, "__iter__"):
        iterable = payload

    if iterable is None:
        return []

    normalized: List[Dict[str, Any]] = []
    for item in iterable:
        if isinstance(item, dict):
            normalized.append(item)
            continue

        text = _clean_text(getattr(item, "text", None))
        start = getattr(item, "start", None)
        duration = getattr(item, "duration", None)
        if text:
            normalized.append({"text": text, "start": start, "duration": duration})

    return normalized


def _flatten_transcript_entries(entries: Sequence[Dict[str, Any]]) -> str:
    fragments: List[str] = []
    last_fragment = ""

    for entry in entries:
        text = _clean_text(entry.get("text") if isinstance(entry, dict) else None)
        if not text:
            continue
        if re.fullmatch(r"\[[^\]]+\]", text):
            continue
        if text == last_fragment:
            continue
        fragments.append(text)
        last_fragment = text

    transcript = " ".join(fragments)
    transcript = re.sub(r"\s+", " ", transcript).strip()
    return transcript


def _extract_text_from_renderer(value: Any) -> str:
    if isinstance(value, str):
        return _clean_text(value)
    if not isinstance(value, dict):
        return ""

    simple_text = value.get("simpleText")
    if isinstance(simple_text, str):
        return _clean_text(simple_text)

    runs = value.get("runs")
    if not isinstance(runs, list):
        return ""

    return _clean_text("".join(str(run.get("text", "")) for run in runs if isinstance(run, dict)))


def _extract_balanced_json_block(text: str, start_index: int) -> Optional[str]:
    depth = 0
    in_string = False
    escaped = False

    for index in range(start_index, len(text)):
        character = text[index]

        if in_string:
            if escaped:
                escaped = False
            elif character == "\\":
                escaped = True
            elif character == '"':
                in_string = False
            continue

        if character == '"':
            in_string = True
            continue
        if character == "{":
            depth += 1
            continue
        if character == "}":
            depth -= 1
            if depth == 0:
                return text[start_index : index + 1]

    return None


def _extract_yt_initial_data(html: str) -> Dict[str, Any]:
    for marker in _YOUTUBE_SEARCH_MARKERS:
        marker_index = html.find(marker)
        if marker_index < 0:
            continue

        object_start = html.find("{", marker_index + len(marker))
        if object_start < 0:
            continue

        json_blob = _extract_balanced_json_block(html, object_start)
        if not json_blob:
            continue

        try:
            payload = json.loads(json_blob)
        except json.JSONDecodeError:
            continue

        if isinstance(payload, dict):
            return payload

    raise RuntimeError("ytInitialData not found in YouTube search response")


def _iter_video_renderers(node: Any) -> Iterable[Dict[str, Any]]:
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "videoRenderer" and isinstance(value, dict):
                yield value
                continue
            yield from _iter_video_renderers(value)
        return

    if isinstance(node, list):
        for item in node:
            yield from _iter_video_renderers(item)


def _parse_video_renderer(renderer: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    video_id = _clean_text(renderer.get("videoId"))
    title = _extract_text_from_renderer(renderer.get("title"))
    if not video_id or not title:
        return None

    channel_name = (
        _extract_text_from_renderer(renderer.get("ownerText"))
        or _extract_text_from_renderer(renderer.get("longBylineText"))
        or _extract_text_from_renderer(renderer.get("shortBylineText"))
    )
    duration_text = _extract_text_from_renderer(renderer.get("lengthText"))

    if not duration_text:
        overlays = renderer.get("thumbnailOverlays")
        if isinstance(overlays, list):
            for overlay in overlays:
                if not isinstance(overlay, dict):
                    continue
                overlay_renderer = overlay.get("thumbnailOverlayTimeStatusRenderer")
                if isinstance(overlay_renderer, dict):
                    duration_text = _extract_text_from_renderer(overlay_renderer.get("text"))
                    if duration_text:
                        break

    return {
        "id": video_id,
        "title": title,
        "duration": duration_text,
        "link": f"https://www.youtube.com/watch?v={video_id}",
        "channel": {"name": channel_name},
    }


def _extract_youtube_candidates_from_html(html: str, limit: int = 6) -> List[Dict[str, Any]]:
    payload = _extract_yt_initial_data(html)
    candidates: List[Dict[str, Any]] = []
    seen_ids: set[str] = set()

    for renderer in _iter_video_renderers(payload):
        candidate = _parse_video_renderer(renderer)
        if candidate is None:
            continue

        video_id = _clean_text(candidate.get("id"))
        if not video_id or video_id in seen_ids:
            continue

        seen_ids.add(video_id)
        candidates.append(candidate)
        if len(candidates) >= limit:
            break

    return candidates


def _fetch_youtube_search_html(search_query: str) -> str:
    url = f"https://www.youtube.com/results?search_query={quote_plus(search_query)}&hl=en&gl=US"
    timeout = httpx.Timeout(20.0, connect=10.0)
    response = httpx.get(
        url,
        headers=_YOUTUBE_BROWSER_HEADERS,
        timeout=timeout,
        follow_redirects=True,
        cookies={"CONSENT": "YES+1"},
    )
    if response.status_code != 200:
        raise RuntimeError(f"YouTube search request failed with {response.status_code}")
    if not response.text.strip():
        raise RuntimeError("YouTube search returned an empty response body")
    return response.text


def _fetch_youtube_candidates_sync(search_query: str, limit: int = 6) -> List[Dict[str, Any]]:
    html = _fetch_youtube_search_html(search_query)
    return _extract_youtube_candidates_from_html(html, limit=limit)


async def _fetch_youtube_candidates(search_query: str, limit: int = 6) -> List[Dict[str, Any]]:
    return await asyncio.to_thread(_fetch_youtube_candidates_sync, search_query, limit)


def _fetch_transcript_sync(video_id: str) -> Tuple[str, str]:
    if YouTubeTranscriptApi is None:
        raise RuntimeError("youtube-transcript-api is not installed")

    if hasattr(YouTubeTranscriptApi, "get_transcript"):
        entries = YouTubeTranscriptApi.get_transcript(video_id, languages=list(_YOUTUBE_LANGUAGE_PRIORITY))
        transcript = _flatten_transcript_entries(_coerce_transcript_segments(entries))
        return transcript, "en"

    api = YouTubeTranscriptApi() if callable(YouTubeTranscriptApi) else YouTubeTranscriptApi

    if hasattr(api, "fetch"):
        fetched = api.fetch(video_id, languages=list(_YOUTUBE_LANGUAGE_PRIORITY), preserve_formatting=False)
        transcript = _flatten_transcript_entries(_coerce_transcript_segments(fetched))
        language_code = _clean_text(getattr(fetched, "language_code", None) or getattr(fetched, "language", None)) or "en"
        return transcript, language_code

    transcript_list = None
    if hasattr(api, "list") and callable(api.list):
        transcript_list = api.list(video_id)
    elif hasattr(api, "list_transcripts") and callable(api.list_transcripts):
        transcript_list = api.list_transcripts(video_id)

    if transcript_list is None:
        raise RuntimeError("Unsupported youtube-transcript-api version")

    transcript = transcript_list.find_transcript(list(_YOUTUBE_LANGUAGE_PRIORITY))
    entries = transcript.fetch()
    transcript_text = _flatten_transcript_entries(_coerce_transcript_segments(entries))
    language_code = _clean_text(
        getattr(transcript, "language_code", None) or getattr(transcript, "language", None)
    ) or "en"
    return transcript_text, language_code


async def _fetch_english_transcript(video_id: str) -> Tuple[str, str]:
    return await asyncio.to_thread(_fetch_transcript_sync, video_id)


def _normalize_youtube_cache_key(value: str) -> str:
    return " ".join(value.lower().split())


def _load_youtube_cache() -> Dict[str, Any]:
    if not _YOUTUBE_CACHE_FILE.exists():
        return {}
    try:
        raw = json.loads(_YOUTUBE_CACHE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}
    return raw if isinstance(raw, dict) else {}


def _save_youtube_cache(cache_data: Dict[str, Any]) -> None:
    try:
        _YOUTUBE_CACHE_FILE.write_text(
            json.dumps(cache_data, ensure_ascii=True, separators=(",", ":")),
            encoding="utf-8",
        )
    except Exception:
        return


def _get_cached_youtube_response(cache_key: str) -> Optional[YouTubeTranscriptResponse]:
    cache_data = _load_youtube_cache()
    entry = cache_data.get(cache_key)
    if not isinstance(entry, dict):
        return None
    created_at = entry.get("created_at")
    if not isinstance(created_at, (int, float)):
        return None
    if time.time() - float(created_at) > _YOUTUBE_CACHE_TTL:
        return None
    data = entry.get("data")
    if not isinstance(data, dict):
        return None
    try:
        return YouTubeTranscriptResponse(**data)
    except Exception:
        return None


def _store_youtube_cache(cache_key: str, response: YouTubeTranscriptResponse) -> None:
    if not response.has_signal or not _clean_text(response.transcript_text):
        return

    cache_data = _load_youtube_cache()
    cache_data[cache_key] = {
        "created_at": time.time(),
        "data": response.model_dump(),
    }
    if len(cache_data) > _YOUTUBE_CACHE_MAX:
        sorted_entries = sorted(
            cache_data.items(),
            key=lambda e: float(e[1].get("created_at", 0.0))
            if isinstance(e[1], dict)
            else 0.0,
        )
        for stale_key, _ in sorted_entries[: len(cache_data) - _YOUTUBE_CACHE_MAX]:
            cache_data.pop(stale_key, None)
    _save_youtube_cache(cache_data)


def _build_no_signal_response(
    context: YouTubeSearchContext,
    candidate: Optional[YouTubeVideoCandidate] = None,
    debug_code: Optional[str] = None,
) -> YouTubeTranscriptResponse:
    return YouTubeTranscriptResponse(
        has_signal=False,
        matched_model=context.sanitized_model,
        video_id=candidate.video_id if candidate else None,
        video_url=candidate.video_url if candidate else None,
        video_title=candidate.title if candidate else None,
        channel_name=candidate.channel_name if candidate else None,
        duration_text=candidate.duration_text if candidate else None,
        transcript_language=None,
        transcript_text=None,
        debug_code=debug_code,
    )


@youtube_router.get("/api/verify-youtube", response_model=YouTubeTranscriptResponse)
async def verify_youtube_transcript(
    model_name: str = Query(..., min_length=2, max_length=200),
) -> YouTubeTranscriptResponse:
    query = model_name.strip()
    if not query:
        raise HTTPException(status_code=400, detail="model_name cannot be empty")

    cache_key = _normalize_youtube_cache_key(query)
    async with _YOUTUBE_CACHE_LOCK:
        cached_response = _get_cached_youtube_response(cache_key)
    if cached_response is not None:
        logger.info("YouTube cache hit for %r", cache_key)
        return cached_response

    context = _build_youtube_search_context(query)

    try:
        raw_candidates = await _fetch_youtube_candidates(f"{context.sanitized_model} review", limit=6)
    except Exception as exc:
        logger.warning("YouTube search failed for %r: %s", context.sanitized_model, exc)
        raise HTTPException(status_code=503, detail="Failed to search YouTube review videos.") from exc

    ranked_candidates = _rank_youtube_candidates(raw_candidates, context)
    if not ranked_candidates:
        logger.info("YouTube search returned no usable candidates for %r", context.sanitized_model)
        return _build_no_signal_response(context, debug_code="no_results")

    last_candidate: Optional[YouTubeVideoCandidate] = None
    for candidate in ranked_candidates:
        last_candidate = candidate
        try:
            transcript_text, transcript_language = await _fetch_english_transcript(candidate.video_id)
        except Exception as exc:
            logger.info(
                "YouTube transcript unavailable for %s (%s): %s",
                candidate.video_id,
                candidate.title,
                exc,
            )
            continue

        if not transcript_text:
            logger.info(
                "YouTube transcript empty for %s (%s)",
                candidate.video_id,
                candidate.title,
            )
            continue

        response = YouTubeTranscriptResponse(
            has_signal=True,
            matched_model=context.sanitized_model,
            video_id=candidate.video_id,
            video_url=candidate.video_url,
            video_title=candidate.title,
            channel_name=candidate.channel_name,
            duration_text=candidate.duration_text,
            transcript_language=transcript_language,
            transcript_text=transcript_text,
        )
        async with _YOUTUBE_CACHE_LOCK:
            _store_youtube_cache(cache_key, response)
        return response

    return _build_no_signal_response(context, last_candidate, debug_code="no_transcript")
