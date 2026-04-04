from __future__ import annotations

import sys
import unittest
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[2]
SCRAPER_ROOT = REPO_ROOT / "scrapler-a"
if str(SCRAPER_ROOT) not in sys.path:
    sys.path.insert(0, str(SCRAPER_ROOT))

import main  # noqa: E402


def make_item(
    asin: str,
    title: str,
    price: str,
    *,
    display_type: str | None = None,
    gpu_model: str | None = None,
    ram: str | None = None,
) -> main.AmazonScrapeResult:
    specs = {
        key: value
        for key, value in {
            "display_type": display_type,
            "gpu_model": gpu_model,
            "ram": ram,
        }.items()
        if value is not None
    }
    return main.AmazonScrapeResult(
        asin=asin,
        title=title,
        price=price,
        url=f"https://www.amazon.ca/dp/{asin}",
        specs=specs or None,
    )


class BudgetParsingTests(unittest.TestCase):
    def test_parses_3k_cad_into_budget_and_hard_cap(self) -> None:
        budget = main._extract_budget_window("gaming laptop under 3k cad")
        self.assertEqual(budget.target_budget, 3000.0)
        self.assertEqual(budget.hard_cap, 3300.0)

    def test_parses_dollar_and_around_formats(self) -> None:
        below_budget = main._extract_budget_window("gaming laptop below $3,000 CAD")
        around_budget = main._extract_budget_window("gaming laptop around 2500 cad")

        self.assertEqual(below_budget.target_budget, 3000.0)
        self.assertEqual(below_budget.hard_cap, 3300.0)
        self.assertEqual(around_budget.target_budget, 2500.0)
        self.assertEqual(around_budget.hard_cap, 2750.0)


class RankingTests(unittest.TestCase):
    def test_hard_cap_and_stretch_zone_behavior(self) -> None:
        ranked_items, _, _ = main._rank_results_for_query(
            "gaming laptop under 3000 cad oled rtx",
            [
                make_item(
                    "AAAAAAAAAA",
                    "ASUS ROG Zephyrus G16 gaming laptop",
                    "$2,999.99",
                    display_type="OLED",
                    gpu_model="RTX 4070",
                    ram="16GB",
                ),
                make_item(
                    "BBBBBBBBBB",
                    "Lenovo Legion gaming laptop",
                    "$3,199.99",
                    display_type="OLED",
                    gpu_model="RTX 4080",
                    ram="32GB",
                ),
                make_item(
                    "CCCCCCCCCC",
                    "MSI Raider gaming laptop",
                    "$3,499.99",
                    display_type="OLED",
                    gpu_model="RTX 4090",
                    ram="32GB",
                ),
                make_item(
                    "DDDDDDDDDD",
                    "Unknown Creator laptop",
                    "$2,899.99",
                    ram="16GB",
                ),
            ],
        )

        ranked_asins = [item.asin for item in ranked_items]
        self.assertEqual(ranked_asins[:3], ["AAAAAAAAAA", "BBBBBBBBBB", "DDDDDDDDDD"])
        self.assertNotIn("CCCCCCCCCC", ranked_asins)

    def test_explicit_constraint_mismatch_is_dropped(self) -> None:
        ranked_items, _, _ = main._rank_results_for_query(
            "gaming laptop under 3000 cad oled",
            [
                make_item(
                    "EEEEEEEEEE",
                    "Acer Nitro gaming laptop",
                    "$1,799.99",
                    display_type="IPS",
                    gpu_model="RTX 4060",
                ),
                make_item(
                    "FFFFFFFFFF",
                    "ASUS ROG gaming laptop",
                    "$2,699.99",
                    display_type="OLED",
                    gpu_model="RTX 4070",
                ),
            ],
        )

        ranked_asins = [item.asin for item in ranked_items]
        self.assertEqual(ranked_asins, ["FFFFFFFFFF"])


if __name__ == "__main__":
    unittest.main()
