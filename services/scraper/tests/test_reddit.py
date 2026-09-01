from __future__ import annotations

import sys
import unittest
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[2]
SCRAPER_ROOT = REPO_ROOT / "services" / "scraper"
if str(SCRAPER_ROOT) not in sys.path:
    sys.path.insert(0, str(SCRAPER_ROOT))

from scrapers import reddit  # noqa: E402


class RedditSanitizationTests(unittest.TestCase):
    def test_sanitize_model_for_reddit_keeps_model_identity(self) -> None:
        title = (
            'MSI Katana 15 HX Gaming Laptop 15.6" FHD 144Hz '
            "Intel Core i9-14900HX RTX 5070 32GB RAM 1TB SSD"
        )

        sanitized = reddit.sanitize_model_for_reddit(title)

        self.assertEqual(sanitized, "MSI Katana 15 HX")

    def test_query_candidates_include_targeted_subreddits(self) -> None:
        context = reddit._build_product_context("MSI Katana 15 HX RTX 5070 gaming laptop")
        candidates = reddit._build_reddit_query_candidates(context)

        self.assertTrue(candidates)
        self.assertTrue(any("subreddit:GamingLaptops" in candidate for candidate in candidates))
        self.assertTrue(any("subreddit:laptops" in candidate for candidate in candidates))
        self.assertTrue(any("subreddit:MSILaptops" in candidate for candidate in candidates))


class RedditMatchingTests(unittest.TestCase):
    def test_rank_reddit_posts_prefers_exact_model_posts(self) -> None:
        context = reddit._build_product_context("MSI Katana 15 HX RTX 5070 gaming laptop")
        ranked = reddit._rank_reddit_posts(
            [
                {
                    "title": "MSI laptop issues lately?",
                    "url": "https://www.reddit.com/r/GamingLaptops/comments/1/a/",
                    "score": 55,
                    "comment_count": 24,
                    "subreddit": "GamingLaptops",
                },
                {
                    "title": "MSI Katana 15 HX review after 3 months",
                    "url": "https://www.reddit.com/r/GamingLaptops/comments/2/b/",
                    "score": 41,
                    "comment_count": 18,
                    "subreddit": "GamingLaptops",
                },
            ],
            context,
        )

        self.assertEqual(len(ranked), 1)
        self.assertEqual(ranked[0]["title"], "MSI Katana 15 HX review after 3 months")

    def test_rank_reddit_posts_filters_accessory_noise(self) -> None:
        context = reddit._build_product_context("ASUS ROG Zephyrus G16 gaming laptop")
        ranked = reddit._rank_reddit_posts(
            [
                {
                    "title": "Best sleeve for ASUS ROG Zephyrus G16",
                    "url": "https://www.reddit.com/r/laptops/comments/3/c/",
                    "score": 90,
                    "comment_count": 12,
                    "subreddit": "laptops",
                }
            ],
            context,
        )

        self.assertEqual(ranked, [])


class RedditSummaryTests(unittest.TestCase):
    def test_build_reddit_signal_response_returns_summary_for_strong_match(self) -> None:
        context = reddit._build_product_context("MSI Katana 15 HX gaming laptop")
        posts = [
            {
                "title": "MSI Katana 15 HX review after 2 months",
                "url": "https://www.reddit.com/r/GamingLaptops/comments/4/d/",
                "score": 120,
                "comment_count": 45,
                "subreddit": "GamingLaptops",
                "match_score": 144.0,
            }
        ]
        corpus = [
            "MSI Katana 15 HX review after 2 months",
            "Performance has been great and it runs games smoothly.",
            "Display is solid for the price, but fan noise is noticeable.",
            "I still think it is worth it for the value.",
        ]

        response = reddit._build_reddit_signal_response(context, posts, corpus)

        self.assertTrue(response.has_signal)
        self.assertIsNotNone(response.summary_paragraph)
        self.assertIn("MSI Katana 15 HX", response.summary_paragraph or "")

    def test_build_reddit_signal_response_suppresses_low_signal(self) -> None:
        context = reddit._build_product_context("Razer Blade 16 gaming laptop")
        posts = [
            {
                "title": "Razer Blade 16 owner thoughts",
                "url": "https://www.reddit.com/r/laptops/comments/5/e/",
                "score": 3,
                "comment_count": 1,
                "subreddit": "laptops",
                "match_score": 118.0,
            }
        ]
        corpus = ["Razer Blade 16 owner thoughts"]

        response = reddit._build_reddit_signal_response(context, posts, corpus)

        self.assertFalse(response.has_signal)
        self.assertIsNone(response.summary_paragraph)


if __name__ == "__main__":
    unittest.main()
