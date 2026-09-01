from __future__ import annotations

import sys
import unittest
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[2]
SCRAPER_ROOT = REPO_ROOT / "services" / "scraper"
if str(SCRAPER_ROOT) not in sys.path:
    sys.path.insert(0, str(SCRAPER_ROOT))

import security  # noqa: E402


class FakeClock:
    """Deterministic monotonic clock so window expiry is tested, not slept through."""

    def __init__(self, start: float = 1000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class TokenCheckTests(unittest.TestCase):
    def test_auth_disabled_when_env_var_unset(self):
        self.assertIsNone(security.read_expected_token({}))

    def test_auth_disabled_when_env_var_blank(self):
        # A blank value must mean "open", never "the empty string is the password".
        self.assertIsNone(security.read_expected_token({"SCRAPER_API_TOKEN": "   "}))

    def test_token_is_read_and_trimmed(self):
        self.assertEqual(
            security.read_expected_token({"SCRAPER_API_TOKEN": "  s3cret \n"}),
            "s3cret",
        )

    def test_no_expected_token_allows_everything(self):
        self.assertTrue(security.is_authorized(None, None))
        self.assertTrue(security.is_authorized(None, "anything"))
        self.assertTrue(security.is_authorized("", "anything"))

    def test_matching_token_is_authorized(self):
        self.assertTrue(security.is_authorized("s3cret", "s3cret"))
        self.assertTrue(security.is_authorized("s3cret", "  s3cret  "))

    def test_missing_or_wrong_token_is_rejected(self):
        self.assertFalse(security.is_authorized("s3cret", None))
        self.assertFalse(security.is_authorized("s3cret", ""))
        self.assertFalse(security.is_authorized("s3cret", "wrong"))
        self.assertFalse(security.is_authorized("s3cret", "s3cre"))
        self.assertFalse(security.is_authorized("s3cret", "s3crets"))


class RateLimiterTests(unittest.TestCase):
    def test_allows_up_to_the_limit_then_blocks(self):
        clock = FakeClock()
        limiter = security.SlidingWindowRateLimiter(3, 60.0, clock)

        decisions = [limiter.check("1.2.3.4") for _ in range(3)]
        self.assertTrue(all(d.allowed for d in decisions))
        self.assertEqual([d.remaining for d in decisions], [2, 1, 0])

        blocked = limiter.check("1.2.3.4")
        self.assertFalse(blocked.allowed)
        self.assertEqual(blocked.remaining, 0)
        self.assertEqual(blocked.limit, 3)

    def test_blocked_request_reports_retry_after(self):
        clock = FakeClock()
        limiter = security.SlidingWindowRateLimiter(2, 60.0, clock)

        limiter.check("ip")
        clock.advance(10)
        limiter.check("ip")

        blocked = limiter.check("ip")
        self.assertFalse(blocked.allowed)
        # The oldest hit was 10s ago, so the window frees up in 50s.
        self.assertAlmostEqual(blocked.retry_after, 50.0, places=3)

    def test_window_slides_so_old_hits_stop_counting(self):
        clock = FakeClock()
        limiter = security.SlidingWindowRateLimiter(2, 60.0, clock)

        limiter.check("ip")
        limiter.check("ip")
        self.assertFalse(limiter.check("ip").allowed)

        clock.advance(61)
        self.assertTrue(limiter.check("ip").allowed)

    def test_blocked_requests_do_not_extend_the_window(self):
        clock = FakeClock()
        limiter = security.SlidingWindowRateLimiter(1, 10.0, clock)

        self.assertTrue(limiter.check("ip").allowed)
        clock.advance(5)
        self.assertFalse(limiter.check("ip").allowed)
        clock.advance(6)
        # The rejected hit at t+5 must not have been recorded, or this would fail.
        self.assertTrue(limiter.check("ip").allowed)

    def test_buckets_are_per_key(self):
        clock = FakeClock()
        limiter = security.SlidingWindowRateLimiter(1, 60.0, clock)

        self.assertTrue(limiter.check("a").allowed)
        self.assertTrue(limiter.check("b").allowed)
        self.assertFalse(limiter.check("a").allowed)

    def test_reset_clears_a_single_key(self):
        limiter = security.SlidingWindowRateLimiter(1, 60.0, FakeClock())

        limiter.check("a")
        limiter.check("b")
        limiter.reset("a")

        self.assertTrue(limiter.check("a").allowed)
        self.assertFalse(limiter.check("b").allowed)

    def test_degenerate_settings_are_clamped_not_crashed(self):
        limiter = security.SlidingWindowRateLimiter(0, 0.0, FakeClock())
        self.assertGreaterEqual(limiter.max_requests, 1)
        self.assertGreater(limiter.window_seconds, 0)


class RateLimitSettingsTests(unittest.TestCase):
    def test_defaults_when_unset(self):
        self.assertEqual(
            security.read_rate_limit_settings({}),
            (
                security.DEFAULT_RATE_LIMIT_REQUESTS,
                security.DEFAULT_RATE_LIMIT_WINDOW_SECONDS,
            ),
        )

    def test_reads_configured_values(self):
        settings = security.read_rate_limit_settings(
            {
                "SCRAPER_RATE_LIMIT_REQUESTS": "10",
                "SCRAPER_RATE_LIMIT_WINDOW_SECONDS": "5",
            }
        )
        self.assertEqual(settings, (10, 5.0))

    def test_garbage_and_non_positive_values_fall_back(self):
        for value in ("abc", "", "0", "-4"):
            requests, _ = security.read_rate_limit_settings(
                {"SCRAPER_RATE_LIMIT_REQUESTS": value}
            )
            self.assertEqual(requests, security.DEFAULT_RATE_LIMIT_REQUESTS)

    def test_health_is_exempt(self):
        self.assertTrue(security.is_rate_limit_exempt("/health"))
        self.assertTrue(security.is_rate_limit_exempt("/health/"))
        self.assertFalse(security.is_rate_limit_exempt("/scrape"))
        self.assertFalse(security.is_rate_limit_exempt("/api/verify-sentiment"))


class OriginAndClientKeyTests(unittest.TestCase):
    def test_default_origins(self):
        self.assertEqual(
            list(security.read_allowed_origins({})),
            list(security.DEFAULT_ALLOWED_ORIGINS),
        )

    def test_comma_separated_origins_are_parsed_and_normalized(self):
        origins = security.read_allowed_origins(
            {"SCRAPER_ALLOWED_ORIGINS": " https://a.example/ , https://b.example ,, "}
        )
        self.assertEqual(list(origins), ["https://a.example", "https://b.example"])

    def test_blank_origins_fall_back_to_defaults(self):
        self.assertEqual(
            list(security.read_allowed_origins({"SCRAPER_ALLOWED_ORIGINS": "  "})),
            list(security.DEFAULT_ALLOWED_ORIGINS),
        )

    def test_forwarded_for_is_ignored_unless_trusted(self):
        self.assertEqual(
            security.client_key("10.0.0.1", "1.1.1.1", trust_forwarded=False),
            "10.0.0.1",
        )

    def test_forwarded_for_uses_first_hop_when_trusted(self):
        self.assertEqual(
            security.client_key("10.0.0.1", "1.1.1.1, 2.2.2.2", trust_forwarded=True),
            "1.1.1.1",
        )

    def test_unknown_client_still_gets_a_bucket(self):
        self.assertEqual(security.client_key(None), "unknown")

    def test_trust_forwarded_flag_parsing(self):
        self.assertFalse(security.read_trust_forwarded_for({}))
        self.assertFalse(security.read_trust_forwarded_for({"SCRAPER_TRUST_FORWARDED_FOR": "no"}))
        for value in ("1", "true", "TRUE", "yes", "on"):
            self.assertTrue(
                security.read_trust_forwarded_for({"SCRAPER_TRUST_FORWARDED_FOR": value})
            )


if __name__ == "__main__":
    unittest.main()
