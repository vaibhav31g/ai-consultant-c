from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch


REPO_ROOT = Path(__file__).resolve().parents[2]
SCRAPER_ROOT = REPO_ROOT / "services" / "scraper"
if str(SCRAPER_ROOT) not in sys.path:
    sys.path.insert(0, str(SCRAPER_ROOT))

from scrapers import youtube  # noqa: E402


class YouTubeRankingTests(unittest.TestCase):
    def test_exact_model_review_beats_generic_brand_video(self) -> None:
        context = youtube._build_youtube_search_context("Lenovo Legion 5 gaming laptop")

        ranked = youtube._rank_youtube_candidates(
            [
                {
                    "id": "generic12345",
                    "title": "Best Lenovo laptops in 2026",
                    "duration": "11:42",
                    "link": "https://www.youtube.com/watch?v=generic12345",
                    "channel": {"name": "Laptop Roundup"},
                },
                {
                    "id": "exact123456",
                    "title": "Lenovo Legion 5 review after 3 months",
                    "duration": "13:08",
                    "link": "https://www.youtube.com/watch?v=exact123456",
                    "channel": {"name": "Jarrod'sTech"},
                },
            ],
            context,
        )

        self.assertTrue(ranked)
        self.assertEqual(ranked[0].video_id, "exact123456")

    def test_short_or_shorts_video_is_filtered(self) -> None:
        context = youtube._build_youtube_search_context("ASUS ROG Zephyrus G16")

        ranked = youtube._rank_youtube_candidates(
            [
                {
                    "id": "shorts12345",
                    "title": "ASUS ROG Zephyrus G16 review shorts",
                    "duration": "0:58",
                    "link": "https://www.youtube.com/watch?v=shorts12345",
                    "channel": {"name": "Quick Tech"},
                },
                {
                    "id": "proper12345",
                    "title": "ASUS ROG Zephyrus G16 review",
                    "duration": "14:20",
                    "link": "https://www.youtube.com/watch?v=proper12345",
                    "channel": {"name": "NotebookCheck"},
                },
            ],
            context,
        )

        ranked_ids = [candidate.video_id for candidate in ranked]
        self.assertEqual(ranked_ids, ["proper12345"])


class YouTubeTranscriptHelpersTests(unittest.TestCase):
    def test_flatten_transcript_entries_joins_and_dedupes_text(self) -> None:
        transcript = youtube._flatten_transcript_entries(
            [
                {"text": "This laptop is fast."},
                {"text": "[Music]"},
                {"text": "The fan noise is noticeable."},
                {"text": "The fan noise is noticeable."},
                {"text": "Battery life is just okay."},
            ]
        )

        self.assertEqual(
            transcript,
            "This laptop is fast. The fan noise is noticeable. Battery life is just okay.",
        )


class YouTubeSearchParsingTests(unittest.TestCase):
    def test_extract_youtube_candidates_from_html_parses_video_renderers(self) -> None:
        payload = {
            "contents": {
                "twoColumnSearchResultsRenderer": {
                    "primaryContents": {
                        "sectionListRenderer": {
                            "contents": [
                                {
                                    "itemSectionRenderer": {
                                        "contents": [
                                            {
                                                "videoRenderer": {
                                                    "videoId": "abc123xyz99",
                                                    "title": {"runs": [{"text": "Lenovo Legion 5 review"}]},
                                                    "ownerText": {"runs": [{"text": "Jarrod'sTech"}]},
                                                    "lengthText": {"simpleText": "12:34"},
                                                }
                                            },
                                            {"channelRenderer": {"channelId": "ignored"}},
                                            {
                                                "videoRenderer": {
                                                    "videoId": "def456uvw88",
                                                    "title": {"runs": [{"text": "ASUS ROG Zephyrus G16 review"}]},
                                                    "longBylineText": {"runs": [{"text": "Notebookcheck"}]},
                                                    "thumbnailOverlays": [
                                                        {
                                                            "thumbnailOverlayTimeStatusRenderer": {
                                                                "text": {"simpleText": "14:20"}
                                                            }
                                                        }
                                                    ],
                                                }
                                            },
                                        ]
                                    }
                                }
                            ]
                        }
                    }
                }
            }
        }
        html = f"<html><script>var ytInitialData = {json.dumps(payload)};</script></html>"

        candidates = youtube._extract_youtube_candidates_from_html(html, limit=5)

        self.assertEqual(len(candidates), 2)
        self.assertEqual(candidates[0]["id"], "abc123xyz99")
        self.assertEqual(candidates[0]["title"], "Lenovo Legion 5 review")
        self.assertEqual(candidates[0]["channel"]["name"], "Jarrod'sTech")
        self.assertEqual(candidates[0]["duration"], "12:34")
        self.assertEqual(candidates[1]["duration"], "14:20")

    def test_fetch_youtube_candidates_sync_uses_html_parser_without_external_library(self) -> None:
        payload = {
            "contents": {
                "sectionListRenderer": {
                    "contents": [
                        {
                            "itemSectionRenderer": {
                                "contents": [
                                    {
                                        "videoRenderer": {
                                            "videoId": "ghi789rst77",
                                            "title": {"runs": [{"text": "MSI Katana 15 HX review after 2 months"}]},
                                            "ownerText": {"runs": [{"text": "Tech Reviews"}]},
                                            "lengthText": {"simpleText": "11:11"},
                                        }
                                    }
                                ]
                            }
                        }
                    ]
                }
            }
        }
        html = f"<script>var ytInitialData = {json.dumps(payload)};</script>"

        with patch.object(youtube, "_fetch_youtube_search_html", return_value=html):
            candidates = youtube._fetch_youtube_candidates_sync("MSI Katana 15 HX review", limit=3)

        self.assertEqual(len(candidates), 1)
        self.assertEqual(candidates[0]["id"], "ghi789rst77")


class YouTubeRouteTests(unittest.IsolatedAsyncioTestCase):
    async def test_verify_youtube_transcript_returns_structured_signal(self) -> None:
        store_mock = Mock()
        with (
            patch.object(youtube, "_get_cached_youtube_response", return_value=None),
            patch.object(youtube, "_store_youtube_cache", store_mock),
            patch.object(
                youtube,
                "_fetch_youtube_candidates",
                AsyncMock(
                    return_value=[
                        {
                            "id": "video1234567",
                            "title": "MSI Katana 15 HX review after 2 months",
                            "duration": "12:34",
                            "link": "https://www.youtube.com/watch?v=video1234567",
                            "channel": {"name": "Tech Reviews"},
                        }
                    ]
                ),
            ),
            patch.object(
                youtube,
                "_fetch_english_transcript",
                AsyncMock(return_value=("Performance is strong. The fans get loud.", "en")),
            ),
        ):
            response = await youtube.verify_youtube_transcript("MSI Katana 15 HX gaming laptop")

        self.assertTrue(response.has_signal)
        self.assertEqual(response.matched_model, "MSI Katana 15 HX")
        self.assertEqual(response.video_id, "video1234567")
        self.assertEqual(response.transcript_language, "en")
        self.assertEqual(response.transcript_text, "Performance is strong. The fans get loud.")
        store_mock.assert_called_once()

    async def test_verify_youtube_transcript_returns_no_signal_when_transcript_missing(self) -> None:
        store_mock = Mock()
        with (
            patch.object(youtube, "_get_cached_youtube_response", return_value=None),
            patch.object(youtube, "_store_youtube_cache", store_mock),
            patch.object(
                youtube,
                "_fetch_youtube_candidates",
                AsyncMock(
                    return_value=[
                        {
                            "id": "video7654321",
                            "title": "Razer Blade 16 review",
                            "duration": "10:45",
                            "link": "https://www.youtube.com/watch?v=video7654321",
                            "channel": {"name": "MobileTechReview"},
                        }
                    ]
                ),
            ),
            patch.object(
                youtube,
                "_fetch_english_transcript",
                AsyncMock(side_effect=RuntimeError("No transcript")),
            ),
        ):
            response = await youtube.verify_youtube_transcript("Razer Blade 16 gaming laptop")

        self.assertFalse(response.has_signal)
        self.assertEqual(response.video_id, "video7654321")
        self.assertIsNone(response.transcript_text)
        self.assertEqual(response.debug_code, "no_transcript")
        store_mock.assert_not_called()

    async def test_verify_youtube_transcript_falls_through_to_next_ranked_candidate(self) -> None:
        store_mock = Mock()
        attempts = 0

        async def transcript_side_effect(video_id: str) -> tuple[str, str]:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise RuntimeError("No transcript")
            return ("Good performance overall. The fan noise is annoying.", "en")

        transcript_mock = AsyncMock(side_effect=transcript_side_effect)
        with (
            patch.object(youtube, "_get_cached_youtube_response", return_value=None),
            patch.object(youtube, "_store_youtube_cache", store_mock),
            patch.object(
                youtube,
                "_fetch_youtube_candidates",
                AsyncMock(return_value=[]),
            ),
            patch.object(
                youtube,
                "_rank_youtube_candidates",
                return_value=[
                    youtube.YouTubeVideoCandidate(
                        video_id="video1111111",
                        video_url="https://www.youtube.com/watch?v=video1111111",
                        title="Lenovo Legion 5 review",
                        channel_name="Reviewer One",
                        duration_text="10:45",
                        duration_seconds=645,
                    ),
                    youtube.YouTubeVideoCandidate(
                        video_id="video2222222",
                        video_url="https://www.youtube.com/watch?v=video2222222",
                        title="Lenovo Legion 5 review after 1 month",
                        channel_name="Reviewer Two",
                        duration_text="13:15",
                        duration_seconds=795,
                    ),
                ],
            ),
            patch.object(youtube, "_fetch_english_transcript", transcript_mock),
        ):
            response = await youtube.verify_youtube_transcript("Lenovo Legion 5 gaming laptop")

        self.assertTrue(response.has_signal)
        self.assertEqual(response.video_id, "video2222222")
        self.assertEqual(attempts, 2)
        store_mock.assert_called_once()

    async def test_verify_youtube_transcript_uses_cache_before_fetching(self) -> None:
        cached = youtube.YouTubeTranscriptResponse(
            has_signal=True,
            matched_model="Lenovo Legion 5",
            video_id="cachedvideo1",
            video_url="https://www.youtube.com/watch?v=cachedvideo1",
            video_title="Lenovo Legion 5 review",
            channel_name="Cached Reviewer",
            duration_text="9:59",
            transcript_language="en",
            transcript_text="Cached transcript.",
        )

        with (
            patch.object(youtube, "_get_cached_youtube_response", return_value=cached),
            patch.object(youtube, "_fetch_youtube_candidates", AsyncMock()) as fetch_mock,
        ):
            response = await youtube.verify_youtube_transcript("Lenovo Legion 5")

        self.assertTrue(response.has_signal)
        self.assertEqual(response.video_id, "cachedvideo1")
        fetch_mock.assert_not_awaited()

    async def test_verify_youtube_transcript_returns_no_results_debug_code(self) -> None:
        with (
            patch.object(youtube, "_get_cached_youtube_response", return_value=None),
            patch.object(youtube, "_fetch_youtube_candidates", AsyncMock(return_value=[])),
        ):
            response = await youtube.verify_youtube_transcript("Unknown Laptop Model")

        self.assertFalse(response.has_signal)
        self.assertEqual(response.debug_code, "no_results")


if __name__ == "__main__":
    unittest.main()
