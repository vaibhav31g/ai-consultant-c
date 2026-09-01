"""Opt-in edge protection for the scraper service.

The scraper talks to Amazon, Reddit and YouTube on every miss, so an open
endpoint is an open proxy that burns someone else's rate limits. Two controls
live here, both deliberately dependency-free (no Redis, no slowapi):

* a shared-secret header check between the web app and this service, and
* an in-process per-IP sliding-window rate limiter.

Both are **opt-in by default**: with no environment variables set the service
behaves exactly as it did before, so ``npm run dev`` and a fresh clone work with
zero configuration. Set ``SCRAPER_API_TOKEN`` to close the door.
"""

from __future__ import annotations

import hmac
import os
import threading
import time
from collections import deque
from dataclasses import dataclass
from typing import Callable, Deque, Dict, Mapping, Optional, Sequence, Tuple

TOKEN_ENV_VAR = "SCRAPER_API_TOKEN"
TOKEN_HEADER = "x-scraper-token"

RATE_LIMIT_REQUESTS_ENV_VAR = "SCRAPER_RATE_LIMIT_REQUESTS"
RATE_LIMIT_WINDOW_ENV_VAR = "SCRAPER_RATE_LIMIT_WINDOW_SECONDS"
ALLOWED_ORIGINS_ENV_VAR = "SCRAPER_ALLOWED_ORIGINS"
TRUST_FORWARDED_FOR_ENV_VAR = "SCRAPER_TRUST_FORWARDED_FOR"

# Generous on purpose: one shopping turn is ~1 scrape plus up to 3 Reddit and 3
# YouTube lookups, so a normal user is nowhere near this. It exists to stop a
# script, not a person.
DEFAULT_RATE_LIMIT_REQUESTS = 120
DEFAULT_RATE_LIMIT_WINDOW_SECONDS = 60.0

DEFAULT_ALLOWED_ORIGINS: Tuple[str, ...] = (
    "http://localhost:3000",
    "http://127.0.0.1:3000",
)

# Liveness must stay reachable: Docker's healthcheck and the compose dependency
# both poll it, and neither carries the shared secret.
EXEMPT_PATHS = frozenset({"/health"})


# --------------------------------------------------------------------------- #
# Shared-secret check                                                          #
# --------------------------------------------------------------------------- #


def read_expected_token(env: Optional[Mapping[str, str]] = None) -> Optional[str]:
    """The configured shared secret, or ``None`` when auth is disabled.

    An unset *or blank* variable means "stay open" — a blank value must never be
    read as "the empty string is the password".
    """

    source = os.environ if env is None else env
    raw = (source.get(TOKEN_ENV_VAR) or "").strip()
    return raw or None


def is_authorized(expected: Optional[str], provided: Optional[str]) -> bool:
    """Constant-time comparison of the presented token against the expected one."""

    if not expected:
        return True
    if not provided:
        return False
    return hmac.compare_digest(expected, provided.strip())


# --------------------------------------------------------------------------- #
# Per-IP sliding-window rate limiter                                           #
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class RateLimitDecision:
    allowed: bool
    remaining: int
    retry_after: float
    limit: int
    window_seconds: float


class SlidingWindowRateLimiter:
    """In-memory sliding-window counter keyed by client IP.

    Deliberately process-local: this is a single-process portfolio service, and
    a shared store would add an infrastructure dependency for no real gain. It
    means limits are per worker, which is documented rather than hidden.
    """

    def __init__(
        self,
        max_requests: int = DEFAULT_RATE_LIMIT_REQUESTS,
        window_seconds: float = DEFAULT_RATE_LIMIT_WINDOW_SECONDS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.max_requests = max(1, int(max_requests))
        self.window_seconds = max(0.001, float(window_seconds))
        self._clock = clock
        self._hits: Dict[str, Deque[float]] = {}
        self._lock = threading.Lock()

    @property
    def enabled(self) -> bool:
        return True

    def check(self, key: str) -> RateLimitDecision:
        """Record a hit for ``key`` and report whether it is allowed."""

        now = self._clock()
        cutoff = now - self.window_seconds

        with self._lock:
            hits = self._hits.get(key)
            if hits is None:
                hits = deque()
                self._hits[key] = hits

            while hits and hits[0] <= cutoff:
                hits.popleft()

            if len(hits) >= self.max_requests:
                retry_after = max(0.0, hits[0] + self.window_seconds - now)
                return RateLimitDecision(
                    allowed=False,
                    remaining=0,
                    retry_after=round(retry_after, 3),
                    limit=self.max_requests,
                    window_seconds=self.window_seconds,
                )

            hits.append(now)
            remaining = self.max_requests - len(hits)

            # Opportunistic sweep so idle clients do not leak buckets forever.
            if len(self._hits) > 1024:
                self._sweep_locked(cutoff)

            return RateLimitDecision(
                allowed=True,
                remaining=remaining,
                retry_after=0.0,
                limit=self.max_requests,
                window_seconds=self.window_seconds,
            )

    def reset(self, key: Optional[str] = None) -> None:
        with self._lock:
            if key is None:
                self._hits.clear()
            else:
                self._hits.pop(key, None)

    def _sweep_locked(self, cutoff: float) -> None:
        stale = [key for key, hits in self._hits.items() if not hits or hits[-1] <= cutoff]
        for key in stale:
            del self._hits[key]


def read_rate_limit_settings(
    env: Optional[Mapping[str, str]] = None,
) -> Tuple[int, float]:
    """``(max_requests, window_seconds)`` from the environment, with defaults.

    Unparseable or non-positive values fall back to the defaults rather than
    crashing the service on a typo.
    """

    source = os.environ if env is None else env

    try:
        requests = int(str(source.get(RATE_LIMIT_REQUESTS_ENV_VAR, "")).strip())
    except (TypeError, ValueError):
        requests = DEFAULT_RATE_LIMIT_REQUESTS
    if requests <= 0:
        requests = DEFAULT_RATE_LIMIT_REQUESTS

    try:
        window = float(str(source.get(RATE_LIMIT_WINDOW_ENV_VAR, "")).strip())
    except (TypeError, ValueError):
        window = DEFAULT_RATE_LIMIT_WINDOW_SECONDS
    if window <= 0:
        window = DEFAULT_RATE_LIMIT_WINDOW_SECONDS

    return requests, window


def is_rate_limit_exempt(path: str) -> bool:
    return path.rstrip("/") in {p.rstrip("/") for p in EXEMPT_PATHS} or path in EXEMPT_PATHS


# --------------------------------------------------------------------------- #
# CORS                                                                         #
# --------------------------------------------------------------------------- #


def read_allowed_origins(
    env: Optional[Mapping[str, str]] = None,
) -> Sequence[str]:
    """Comma-separated ``SCRAPER_ALLOWED_ORIGINS``, defaulting to localhost:3000."""

    source = os.environ if env is None else env
    raw = (source.get(ALLOWED_ORIGINS_ENV_VAR) or "").strip()

    if not raw:
        return list(DEFAULT_ALLOWED_ORIGINS)

    origins = [item.strip().rstrip("/") for item in raw.split(",")]
    cleaned = [origin for origin in origins if origin]

    return cleaned or list(DEFAULT_ALLOWED_ORIGINS)


# --------------------------------------------------------------------------- #
# Client identification                                                        #
# --------------------------------------------------------------------------- #


def read_trust_forwarded_for(env: Optional[Mapping[str, str]] = None) -> bool:
    """True only when the deployment declares it sits behind a trusted proxy."""

    source = os.environ if env is None else env
    raw = (source.get(TRUST_FORWARDED_FOR_ENV_VAR) or "").strip().lower()
    return raw in {"1", "true", "yes", "on"}


def client_key(
    client_host: Optional[str],
    forwarded_for: Optional[str] = None,
    trust_forwarded: bool = False,
) -> str:
    """Rate-limit bucket key for a request.

    ``X-Forwarded-For`` is only honoured when the deployment explicitly says it
    is behind a trusted proxy — otherwise any client could mint unlimited
    buckets by making the header up.
    """

    if trust_forwarded and forwarded_for:
        first = forwarded_for.split(",")[0].strip()
        if first:
            return first

    return client_host or "unknown"
