from __future__ import annotations

import sys
import unittest
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[2]
SCRAPER_ROOT = REPO_ROOT / "services" / "scraper"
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
    storage: str | None = None,
    detail_title: str | None = None,
) -> main.AmazonScrapeResult:
    specs = {
        key: value
        for key, value in {
            "display_type": display_type,
            "gpu_model": gpu_model,
            "ram": ram,
            "storage": storage,
            "detail_title": detail_title,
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


class ProductFamilyDedupTests(unittest.TestCase):
    def test_collapses_same_legion_family_despite_cpu_and_gpu_title_variants(self) -> None:
        profile = main._build_query_profile("find me best gaming laptop under 3000 cad with an oled screen")
        deduped_items, debug = main._dedupe_by_product_family(
            [
                make_item(
                    "LEGION5070",
                    'Lenovo Legion 5 15.1" WQXGA OLED 165Hz Gaming Laptop Intel Ultra 9 275HX NVIDIA GeForce RTX 5070 16GB DDR5 1TB SSD with 1TB docking station',
                    "$2,979.00",
                    display_type="OLED",
                    gpu_model="RTX 5070",
                    ram="16GB",
                    storage="1TB",
                ),
                make_item(
                    "LEGION5060",
                    "Lenovo Legion 5 15.1'' WQXGA OLED 165Hz Gaming Laptop Intel i7-14700HX NVIDIA GeForce RTX 5060 16GB DDR5 1TB SSD with 1TB docking station",
                    "$2,879.00",
                    display_type="OLED",
                    gpu_model="RTX 5060",
                    ram="16GB",
                    storage="1TB",
                ),
            ],
            profile,
        )

        self.assertEqual([item.asin for item in deduped_items], ["LEGION5070"])
        self.assertEqual(debug["collapsed_group_count"], 1)

    def test_collapses_parenthetical_ram_and_bundle_fluff_into_same_family(self) -> None:
        profile = main._build_query_profile("best gaming laptop under 3000 cad with an oled screen")
        deduped_items, debug = main._dedupe_by_product_family(
            [
                make_item(
                    "LEGIONBASE1",
                    "Lenovo Legion 5 gaming laptop OLED RTX 5070 16GB RAM with 1TB docking station",
                    "$2,979.00",
                    display_type="OLED",
                    gpu_model="RTX 5070",
                    ram="16GB",
                    storage="1TB",
                    detail_title="Lenovo Legion 5",
                ),
                make_item(
                    "LEGIONBASE2",
                    "Lenovo Legion 5 (32GB RAM) gaming laptop OLED RTX 5070 1TB SSD",
                    "$3,029.00",
                    display_type="OLED",
                    gpu_model="RTX 5070",
                    ram="32GB",
                    storage="1TB",
                    detail_title="Lenovo Legion 5",
                ),
            ],
            profile,
        )

        self.assertEqual([item.asin for item in deduped_items], ["LEGIONBASE1"])
        self.assertEqual(debug["collapsed_group_count"], 1)

    def test_keeps_highest_value_in_budget_variant_per_family(self) -> None:
        profile = main._build_query_profile("gaming laptop under 2500 cad")
        deduped_items, debug = main._dedupe_by_product_family(
            [
                make_item(
                    "LEGION4060",
                    "Lenovo Legion 5 gaming laptop 15.6 16GB RAM 512GB SSD RTX 4060",
                    "$1,999.99",
                    gpu_model="RTX 4060",
                    ram="16GB",
                    storage="512GB",
                    detail_title="Lenovo Legion 5",
                ),
                make_item(
                    "LEGION4070",
                    "Lenovo Legion 5 gaming laptop 15.6 32GB RAM 1TB SSD RTX 4070",
                    "$2,399.99",
                    gpu_model="RTX 4070",
                    ram="32GB",
                    storage="1TB",
                    detail_title="Lenovo Legion 5",
                ),
                make_item(
                    "LEGION4080",
                    "Lenovo Legion 5 gaming laptop 15.6 32GB RAM 1TB SSD RTX 4080",
                    "$2,599.99",
                    gpu_model="RTX 4080",
                    ram="32GB",
                    storage="1TB",
                    detail_title="Lenovo Legion 5",
                ),
                make_item(
                    "TUFA15AAAA",
                    "ASUS TUF A15 gaming laptop 16GB RAM 512GB SSD RTX 4060",
                    "$2,199.99",
                    gpu_model="RTX 4060",
                    ram="16GB",
                    storage="512GB",
                    detail_title="ASUS TUF A15",
                ),
            ],
            profile,
        )

        deduped_asins = [item.asin for item in deduped_items]
        self.assertEqual(len(deduped_asins), 2)
        self.assertIn("LEGION4070", deduped_asins)
        self.assertNotIn("LEGION4060", deduped_asins)
        self.assertNotIn("LEGION4080", deduped_asins)
        self.assertEqual(debug["collapsed_group_count"], 1)

    def test_falls_back_to_best_stretch_variant_when_family_is_over_budget(self) -> None:
        profile = main._build_query_profile("gaming laptop under 2000 cad")
        deduped_items, _ = main._dedupe_by_product_family(
            [
                make_item(
                    "LEGION4060A",
                    "Lenovo Legion 5 gaming laptop 16GB RAM 512GB SSD RTX 4060",
                    "$2,049.99",
                    gpu_model="RTX 4060",
                    ram="16GB",
                    storage="512GB",
                    detail_title="Lenovo Legion 5",
                ),
                make_item(
                    "LEGION4070A",
                    "Lenovo Legion 5 gaming laptop 32GB RAM 1TB SSD RTX 4070",
                    "$2,179.99",
                    gpu_model="RTX 4070",
                    ram="32GB",
                    storage="1TB",
                    detail_title="Lenovo Legion 5",
                ),
            ],
            profile,
        )

        self.assertEqual([item.asin for item in deduped_items], ["LEGION4070A"])

    def test_keeps_distinct_product_families_separate(self) -> None:
        profile = main._build_query_profile("gaming laptop under 2500 cad")
        deduped_items, _ = main._dedupe_by_product_family(
            [
                make_item(
                    "LEGION5PRO",
                    "Lenovo Legion Pro 5 gaming laptop 32GB RAM 1TB SSD RTX 4070",
                    "$2,399.99",
                    gpu_model="RTX 4070",
                    ram="32GB",
                    storage="1TB",
                    detail_title="Lenovo Legion Pro 5",
                ),
                make_item(
                    "LEGION5SLM",
                    "Lenovo Legion Slim 5 gaming laptop 16GB RAM 1TB SSD RTX 4060",
                    "$2,199.99",
                    gpu_model="RTX 4060",
                    ram="16GB",
                    storage="1TB",
                    detail_title="Lenovo Legion Slim 5",
                ),
            ],
            profile,
        )

        self.assertEqual({item.asin for item in deduped_items}, {"LEGION5PRO", "LEGION5SLM"})

    def test_exact_asin_dedup_still_keeps_first_item(self) -> None:
        deduped = main._dedupe_by_asin(
            [
                make_item("DUPLICATE1", "Lenovo Legion 5", "$1,999.99"),
                make_item("duplicate1", "Lenovo Legion 5 updated listing", "$2,099.99"),
            ]
        )

        self.assertEqual(len(deduped), 1)
        self.assertEqual(deduped[0].title, "Lenovo Legion 5")


class SpecExtractionSignalTests(unittest.TestCase):
    DETAIL_HTML = """
    <html><body>
      <span id="productTitle">ASUS ROG Zephyrus G16 16 inch OLED 240Hz Gaming Laptop</span>
      <div id="feature-bullets"><ul>
        <li><span class="a-list-item">NVIDIA GeForce RTX 4070 Laptop GPU</span></li>
        <li><span class="a-list-item">Intel Core Ultra 9 185H processor</span></li>
      </ul></div>
      <table id="productDetails_techSpec_section_1">
        <tr><th>RAM</th><td>32 GB DDR5</td></tr>
        <tr><th>Hard Drive</th><td>1 TB SSD</td></tr>
      </table>
    </body></html>
    """

    def _item(self, title: str) -> main.AmazonScrapeResult:
        return main.AmazonScrapeResult(
            asin="AAAAAAAAAA",
            title=title,
            price="$2,499.00",
            url="https://www.amazon.ca/dp/AAAAAAAAAA",
        )

    def test_full_detail_page_resolves_every_expected_field(self) -> None:
        item = main._apply_spec_extraction(self._item("ASUS ROG Zephyrus G16"), self.DETAIL_HTML)

        self.assertEqual(item.missing_spec_fields, [])
        self.assertEqual(item.specs_confidence, 1.0)
        self.assertEqual(item.specs["gpu_model"], "RTX 4070")
        self.assertEqual(item.specs["display_type"], "OLED")
        self.assertEqual(item.specs["refresh_rate"], "240Hz")

    def test_detail_text_is_populated_and_capped(self) -> None:
        item = main._apply_spec_extraction(self._item("ASUS ROG Zephyrus G16"), self.DETAIL_HTML)

        self.assertIsInstance(item.detail_text, str)
        self.assertLessEqual(len(item.detail_text), main.DETAIL_TEXT_MAX_CHARS)
        self.assertIn("RAM: 32 GB DDR5", item.detail_text)
        self.assertIn("NVIDIA GeForce RTX 4070", item.detail_text)

    def test_detail_text_hard_caps_long_pages(self) -> None:
        bullets = "".join(
            f'<li><span class="a-list-item">{"spec detail bullet " * 12}{index}</span></li>'
            for index in range(16)
        )
        html = f'<html><body><span id="productTitle">Long Page Laptop</span>' \
               f'<div id="feature-bullets"><ul>{bullets}</ul></div></body></html>'
        item = main._apply_spec_extraction(self._item("Long Page Laptop"), html)

        self.assertIsNotNone(item.detail_text)
        self.assertLessEqual(len(item.detail_text), main.DETAIL_TEXT_MAX_CHARS)

    def test_unknown_hardware_naming_reports_missing_fields(self) -> None:
        # Future hardware the current regexes cannot recognize.
        html = """
        <html><body>
          <span id="productTitle">Acme Nova 16 Laptop</span>
          <div id="feature-bullets"><ul>
            <li><span class="a-list-item">GeForce RTX 6080 Ultra graphics</span></li>
            <li><span class="a-list-item">Ryzen AI Max+ 799 processor</span></li>
          </ul></div>
        </body></html>
        """
        item = main._apply_spec_extraction(self._item("Acme Nova 16 Laptop"), html)

        self.assertIn("cpu", item.missing_spec_fields)
        self.assertIn("size", item.missing_spec_fields)
        self.assertIn("refresh_rate", item.missing_spec_fields)
        self.assertIn("display_type", item.missing_spec_fields)
        self.assertLess(item.specs_confidence, 1.0)
        # detail_text still carries the raw evidence for the AI pass.
        self.assertIn("Ryzen AI Max+ 799", item.detail_text)

    def test_title_only_extraction_without_detail_html(self) -> None:
        item = main._apply_spec_extraction(
            self._item("Lenovo Legion 5 RTX 4060 16GB laptop"), None
        )

        self.assertEqual(item.specs.get("gpu_model"), "RTX 4060")
        self.assertIn("storage", item.missing_spec_fields)
        self.assertIsNotNone(item.detail_text)

    def test_missing_field_helper_treats_blank_strings_as_missing(self) -> None:
        missing = main._missing_spec_fields({"gpu_model": "RTX 4070", "cpu": "   ", "ram": None})

        self.assertNotIn("gpu_model", missing)
        self.assertIn("cpu", missing)
        self.assertIn("ram", missing)
        self.assertEqual(main._specs_confidence(missing), round(1 / len(main.EXPECTED_SPEC_FIELDS), 3))

    def test_new_fields_survive_cache_serialization_roundtrip(self) -> None:
        item = main._apply_spec_extraction(self._item("ASUS ROG Zephyrus G16"), self.DETAIL_HTML)
        restored = main._deserialize_cached_items([main._to_model_dump(item)])

        self.assertEqual(len(restored), 1)
        self.assertEqual(restored[0].detail_text, item.detail_text)
        self.assertEqual(restored[0].missing_spec_fields, item.missing_spec_fields)
        self.assertEqual(restored[0].specs_confidence, item.specs_confidence)

    def test_cache_entry_version_is_bumped_past_six(self) -> None:
        self.assertGreater(main.CACHE_ENTRY_VERSION, 6)


if __name__ == "__main__":
    unittest.main()
