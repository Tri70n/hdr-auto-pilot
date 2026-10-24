import asyncio
import io
import json
import os
import runpy
import sys
import time
import unittest
import urllib.parse
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch


with patch.dict(sys.modules, {"decky": SimpleNamespace(logger=Mock())}):
    backend = runpy.run_path(str(Path(__file__).resolve().parents[1] / "main.py"))


class LaunchCacheTests(unittest.IsolatedAsyncioTestCase):
    def make_plugin(self, cache):
        plugin = backend["Plugin"]()
        plugin.cache = cache
        return plugin

    def entry(self, result, age=0):
        return {
            "timestamp": time.time() - age,
            "result": result,
        }

    async def test_returns_decorated_valid_persistent_hit_without_network(self):
        cached = {
            "appid": "123",
            "game": "Cached HDR Game",
            "page": "Cached_HDR_Game",
            "hdr": "true",
            "source": "PCGamingWiki",
        }
        plugin = self.make_plugin({"123": self.entry(cached)})
        with patch.object(plugin, "_resolve_sync") as resolve, patch.object(
            plugin, "_apply_steam_hdr_curator_fallback_sync"
        ) as curator, patch("urllib.request.urlopen") as urlopen, patch(
            "subprocess.run"
        ) as subprocess_run:
            result = await plugin.get_cached_hdr_info(" 123 ")
        self.assertEqual(result, {
            **cached,
            "cached": True,
            "automatic_action": "enable",
        })
        resolve.assert_not_called()
        curator.assert_not_called()
        urlopen.assert_not_called()
        subprocess_run.assert_not_called()

    async def test_returns_none_for_missing_expired_or_malformed_entries(self):
        max_age = backend["CACHE_MAX_AGE"]
        cases = {
            "missing": {},
            "expired": {"123": self.entry({"hdr": "true"}, max_age + 1)},
            "malformed_entry": {"123": "bad"},
            "malformed_result": {"123": self.entry("bad")},
        }
        for name, cache in cases.items():
            with self.subTest(name=name):
                plugin = self.make_plugin(cache)
                with patch.object(plugin, "_resolve_sync") as resolve, patch.object(
                    plugin, "_apply_steam_hdr_curator_fallback_sync"
                ) as curator:
                    self.assertIsNone(await plugin.get_cached_hdr_info("123"))
                resolve.assert_not_called()
                curator.assert_not_called()

    async def test_cache_only_lookup_does_not_mutate_cache(self):
        cached = {"appid": "123", "hdr": "false"}
        entry = self.entry(cached)
        plugin = self.make_plugin({"123": entry})
        before = {"123": {"timestamp": entry["timestamp"], "result": dict(cached)}}
        result = await plugin.get_cached_hdr_info("123")
        self.assertEqual(result["automatic_action"], "disable")
        self.assertEqual(plugin.cache, before)

    async def test_non_native_and_missing_hdr_values_remain_sdr(self):
        for hdr in ("hackable", "missing", None):
            with self.subTest(hdr=hdr):
                result_data = {"appid": "123"}
                if hdr is not None:
                    result_data["hdr"] = hdr
                plugin = self.make_plugin({"123": self.entry(result_data)})
                result = await plugin.get_cached_hdr_info("123")
                self.assertEqual(result["automatic_action"], "disable")

    def test_resolve_sync_invokes_the_isolated_pcgw_helper(self):
        plugin = self.make_plugin({})
        resolved = {
            "appid": "123",
            "game": "Helper Game",
            "page": "Helper_Game",
            "hdr": "true",
        }
        completed = SimpleNamespace(
            returncode=0,
            stdout=json.dumps(resolved),
            stderr="",
        )
        root = Path(__file__).resolve().parents[1]
        helper = root / "pcgw_helper.py"
        sanitized_variables = (
            "LD_LIBRARY_PATH",
            "LD_PRELOAD",
            "LD_AUDIT",
            "PYTHONHOME",
            "PYTHONPATH",
            "PYTHONEXECUTABLE",
            "PYTHONUSERBASE",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
        )
        inherited_environment = {
            variable: "must-not-reach-helper" for variable in sanitized_variables
        }
        inherited_environment["HOME"] = "/home/test-user"

        with patch.dict(os.environ, inherited_environment), patch(
            "shutil.which", return_value="/usr/bin/python3"
        ) as which, patch("subprocess.run", return_value=completed) as subprocess_run, patch(
            "urllib.request.urlopen"
        ) as urlopen:
            result = plugin._resolve_sync(" 123 ")

        self.assertEqual(result, resolved)
        which.assert_called_once_with(
            "python3",
            path="/usr/local/bin:/usr/bin:/bin",
        )
        subprocess_run.assert_called_once()
        command = subprocess_run.call_args.args[0]
        options = subprocess_run.call_args.kwargs
        self.assertEqual(command, ["/usr/bin/python3", "-I", str(helper), "123"])
        self.assertEqual(options["cwd"], str(root))
        self.assertEqual(options["env"]["PATH"], "/usr/local/bin:/usr/bin:/bin")
        self.assertEqual(options["env"]["HOME"], "/home/test-user")
        for variable in sanitized_variables:
            self.assertNotIn(variable, options["env"])
        urlopen.assert_not_called()

    def test_resolve_sync_invokes_title_mode_for_non_steam_game(self):
        plugin = self.make_plugin({})
        resolved = {
            "appid": "3380832300",
            "game": "Gigapocalypse",
            "page": "Gigapocalypse",
            "hdr": "false",
            "non_steam": True,
            "lookup_title": "Gigapocalypse",
        }
        completed = SimpleNamespace(
            returncode=0,
            stdout=json.dumps(resolved),
            stderr="",
        )
        helper = Path(__file__).resolve().parents[1] / "pcgw_helper.py"

        with patch(
            "shutil.which", return_value="/usr/bin/python3"
        ), patch("subprocess.run", return_value=completed) as subprocess_run:
            result = plugin._resolve_sync("3380832300", "Gigapocalypse")

        self.assertEqual(result, resolved)
        self.assertEqual(subprocess_run.call_args.args[0], [
            "/usr/bin/python3",
            "-I",
            str(helper),
            "--title",
            "3380832300",
            "Gigapocalypse",
        ])

    def test_non_steam_result_never_uses_steam_curator_appid_lookup(self):
        plugin = self.make_plugin({})
        result = {
            "appid": "3380832300",
            "game": "Gigapocalypse",
            "page": "Gigapocalypse",
            "hdr": "false",
            "non_steam": True,
        }

        with patch.object(
            plugin,
            "_get_steam_hdr_curator_entries_sync",
        ) as curator:
            decorated = plugin._apply_steam_hdr_curator_fallback_sync(result)

        self.assertEqual(decorated["source"], "PCGamingWiki")
        curator.assert_not_called()

    async def test_non_steam_lookup_is_persisted_under_the_shortcut_appid(self):
        plugin = self.make_plugin({})
        resolved = {
            "appid": "3380832300",
            "game": "Gigapocalypse",
            "page": "Gigapocalypse",
            "hdr": "false",
            "non_steam": True,
            "lookup_title": "Gigapocalypse",
        }

        with patch.object(
            plugin,
            "_resolve_sync",
            return_value=resolved,
        ) as resolve, patch.object(
            plugin,
            "_apply_steam_hdr_curator_fallback_sync",
            side_effect=lambda result: result,
        ), patch.object(plugin, "_save_cache"):
            first = await plugin.get_hdr_info(
                "3380832300",
                "Gigapocalypse",
            )
            second = await plugin.get_cached_hdr_info(
                "3380832300",
                "Gigapocalypse",
            )

        resolve.assert_called_once_with(
            "3380832300",
            "Gigapocalypse",
        )
        self.assertFalse(first["cached"])
        self.assertTrue(second["cached"])
        self.assertEqual(second["game"], "Gigapocalypse")
        self.assertTrue(second["non_steam"])

    async def test_legacy_or_renamed_shortcut_cache_entry_triggers_title_lookup(self):
        for cached in (
            {
                "appid": "3380832300",
                "hdr": "missing",
            },
            {
                "appid": "3380832300",
                "hdr": "false",
                "non_steam": True,
                "lookup_title": "Old Name",
            },
        ):
            with self.subTest(cached=cached):
                plugin = self.make_plugin({
                    "3380832300": self.entry(cached)
                })
                resolved = {
                    "appid": "3380832300",
                    "game": "Gigapocalypse",
                    "page": "Gigapocalypse",
                    "hdr": "false",
                    "non_steam": True,
                    "lookup_title": "Gigapocalypse",
                }

                with patch.object(
                    plugin,
                    "_resolve_sync",
                    return_value=resolved,
                ) as resolve, patch.object(
                    plugin,
                    "_apply_steam_hdr_curator_fallback_sync",
                    side_effect=lambda result: result,
                ), patch.object(plugin, "_save_cache"):
                    result = await plugin.get_hdr_info(
                        "3380832300",
                        "Gigapocalypse",
                    )

                resolve.assert_called_once_with(
                    "3380832300",
                    "Gigapocalypse",
                )
                self.assertFalse(result["cached"])

    async def test_cache_only_rejects_a_mismatched_shortcut_title(self):
        cached = {
            "appid": "3380832300",
            "hdr": "false",
            "non_steam": True,
            "lookup_title": "Old Name",
        }
        plugin = self.make_plugin({
            "3380832300": self.entry(cached)
        })

        self.assertIsNone(
            await plugin.get_cached_hdr_info(
                "3380832300",
                "Gigapocalypse",
            )
        )

    async def test_cache_title_binding_accepts_equivalent_unicode_separators(self):
        cached = {
            "appid": "2236601196",
            "hdr": "true",
            "non_steam": True,
            "lookup_title": "Future\u202fGame - Chapter",
        }
        plugin = self.make_plugin({
            "2236601196": self.entry(cached)
        })

        result = await plugin.get_cached_hdr_info(
            "2236601196",
            "Future Game — Chapter",
        )

        self.assertTrue(result["cached"])
        self.assertEqual(result["hdr"], "true")

    async def test_old_negative_non_steam_cache_is_rechecked_once(self):
        title = "The Witcher 3: Wild Hunt — Remastered"
        cached = {
            "appid": "2236601196",
            "game": title,
            "page": "",
            "hdr": "missing",
            "non_steam": True,
            "lookup_title": title,
        }
        resolved = {
            "appid": "2236601196",
            "game": "The Witcher 3: Wild Hunt",
            "page": "The Witcher 3: Wild Hunt",
            "hdr": "true",
            "non_steam": True,
            "lookup_title": title,
        }
        other_entry = self.entry({
            "appid": "456",
            "hdr": "false",
        })
        plugin = self.make_plugin({
            "2236601196": self.entry(cached),
            "456": other_entry,
        })

        with patch.object(
            plugin,
            "_resolve_sync",
            return_value=resolved,
        ) as resolve, patch.object(
            plugin,
            "_apply_steam_hdr_curator_fallback_sync",
            side_effect=lambda result: result,
        ), patch.object(plugin, "_save_cache"):
            first = await plugin.get_hdr_info(
                "2236601196",
                title,
            )
            second = await plugin.get_hdr_info(
                "2236601196",
                title,
            )

        resolve.assert_called_once_with(
            "2236601196",
            title,
        )
        self.assertFalse(first["cached"])
        self.assertTrue(second["cached"])
        self.assertEqual(second["hdr"], "true")
        self.assertEqual(second["lookup_title"], title)
        self.assertEqual(
            plugin.cache["2236601196"]["result"][
                "title_match_revision"
            ],
            backend["NON_STEAM_TITLE_MATCH_REVISION"],
        )
        self.assertIs(plugin.cache["456"], other_entry)

    async def test_rechecked_negative_non_steam_cache_is_then_reused(self):
        title = "Unknown Game — Remastered"
        cached = {
            "appid": "123",
            "game": title,
            "page": "",
            "hdr": "missing",
            "non_steam": True,
            "lookup_title": title,
        }
        resolved = dict(cached)
        plugin = self.make_plugin({
            "123": self.entry(cached)
        })

        with patch.object(
            plugin,
            "_resolve_sync",
            return_value=resolved,
        ) as resolve, patch.object(
            plugin,
            "_apply_steam_hdr_curator_fallback_sync",
            side_effect=lambda result: result,
        ), patch.object(plugin, "_save_cache"):
            first = await plugin.get_hdr_info(
                "123",
                title,
            )
            second = await plugin.get_hdr_info(
                "123",
                title,
            )

        resolve.assert_called_once()
        self.assertFalse(first["cached"])
        self.assertTrue(second["cached"])
        self.assertEqual(second["hdr"], "missing")

    async def test_old_negative_regular_steam_cache_remains_valid(self):
        cached = {
            "appid": "123",
            "game": "Regular Steam Game",
            "page": "",
            "hdr": "missing",
        }
        plugin = self.make_plugin({
            "123": self.entry(cached)
        })

        with patch.object(plugin, "_resolve_sync") as resolve:
            result = await plugin.get_hdr_info("123")

        self.assertTrue(result["cached"])
        resolve.assert_not_called()

    async def test_old_positive_non_steam_cache_remains_valid(self):
        title = "Future Game — Chapter"
        cached = {
            "appid": "123",
            "hdr": "true",
            "non_steam": True,
            "lookup_title": title,
        }
        plugin = self.make_plugin({
            "123": self.entry(cached)
        })

        with patch.object(plugin, "_resolve_sync") as resolve:
            result = await plugin.get_hdr_info(
                "123",
                title,
            )

        self.assertTrue(result["cached"])
        resolve.assert_not_called()


class PcgwNonSteamTitleTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.helper = runpy.run_path(
            str(Path(__file__).resolve().parents[1] / "pcgw_helper.py")
        )

    def test_title_lookup_resolves_without_treating_shortcut_id_as_steam_appid(self):
        with patch.dict(
            self.helper["search_pcgw_page"].__globals__,
            {
                "search_pcgw_page": Mock(return_value="Gigapocalypse"),
                "get_pcgw_page": Mock(),
                "get_wikitext": Mock(return_value="|hdr = false"),
            },
        ):
            result = self.helper["resolve"](
                "3380832300",
                "Gigapocalypse",
            )

        self.assertEqual(result, {
            "appid": "3380832300",
            "game": "Gigapocalypse",
            "page": "Gigapocalypse",
            "hdr": "false",
            "non_steam": True,
            "lookup_title": "Gigapocalypse",
        })

    def test_backend_and_helper_non_steam_normalizers_stay_in_sync(self):
        helper_normalize = self.helper[
            "normalize_non_steam_title"
        ]
        backend_normalize = backend[
            "_normalize_non_steam_title"
        ]

        for title in (
            "Future Game - Chapter",
            "Future\u00a0Game – Chapter",
            "Future\u202fGame — Chapter",
            "大神：完全版",
        ):
            with self.subTest(title=title):
                self.assertEqual(
                    helper_normalize(title),
                    backend_normalize(title),
                )

    def test_ambiguous_title_match_returns_missing_metadata(self):
        with patch.dict(
            self.helper["search_pcgw_page"].__globals__,
            {
                "get_pcgw_search_results": Mock(
                    return_value=[
                        "Example Game Remastered",
                        "Example Game 2",
                    ]
                ),
            },
        ):
            page = self.helper["search_pcgw_page"](
                "Example Game",
                exact_only=True,
            )

        self.assertEqual(page, "")

    def test_complete_title_search_failure_is_not_returned_as_missing(self):
        with patch.dict(
            self.helper["search_pcgw_page"].__globals__,
            {
                "get_pcgw_search_results": Mock(
                    side_effect=OSError("offline")
                ),
            },
        ):
            with self.assertRaisesRegex(
                RuntimeError,
                "title search failed",
            ):
                self.helper["search_pcgw_page"](
                    "Gigapocalypse",
                    exact_only=True,
                )

    def test_exact_title_mode_uses_only_the_full_title_query(self):
        search = Mock(return_value=[])
        variants = Mock(
            return_value=["Example Game", "Example"]
        )
        with patch.dict(
            self.helper["search_pcgw_page"].__globals__,
            {
                "title_search_variants": variants,
                "get_pcgw_search_results": search,
            },
        ):
            page = self.helper["search_pcgw_page"](
                "Example Game",
                exact_only=True,
            )

        self.assertEqual(page, "")
        search.assert_called_once_with("Example Game")
        variants.assert_not_called()

    def test_qualified_same_name_makes_exact_title_ambiguous(self):
        with patch.dict(
            self.helper["search_pcgw_page"].__globals__,
            {
                "get_pcgw_search_results": Mock(
                    return_value=["Doom", "Doom (2016)"]
                ),
            },
        ):
            page = self.helper["search_pcgw_page"](
                "Doom",
                exact_only=True,
            )

        self.assertEqual(page, "")

    def test_exact_non_latin_title_can_match(self):
        with patch.dict(
            self.helper["search_pcgw_page"].__globals__,
            {
                "get_pcgw_search_results": Mock(
                    return_value=["大神"]
                ),
            },
        ):
            page = self.helper["search_pcgw_page"](
                "大神",
                exact_only=True,
            )

        self.assertEqual(page, "大神")

    def test_explicit_remastered_alias_resolves_exact_base_title(self):
        search = Mock(side_effect=[
            [],
            ["The Witcher 3: Wild Hunt"],
        ])
        with patch.dict(
            self.helper["search_pcgw_page"].__globals__,
            {
                "get_pcgw_search_results": search,
            },
        ):
            page = self.helper["search_pcgw_page"](
                "The Witcher 3: Wild Hunt – Remastered",
                exact_only=True,
            )

        self.assertEqual(
            page,
            "The Witcher 3: Wild Hunt",
        )
        self.assertEqual(
            [call.args[0] for call in search.call_args_list],
            [
                "The Witcher 3: Wild Hunt – Remastered",
                "The Witcher 3: Wild Hunt",
            ],
        )

    def test_explicit_alias_accepts_dash_and_typographic_space_variants(self):
        alias = self.helper[
            "get_non_steam_exact_title_alias"
        ]

        for title in (
            "The Witcher 3: Wild Hunt - Remastered",
            "The Witcher 3: Wild Hunt – Remastered",
            "The Witcher 3: Wild Hunt — Remastered",
            "The Witcher 3: Wild Hunt\u00a0—\u202fRemastered",
        ):
            with self.subTest(title=title):
                self.assertEqual(
                    alias(title),
                    "The Witcher 3: Wild Hunt",
                )

    def test_generic_exact_match_accepts_unicode_separator_variants(self):
        search = Mock(return_value=[
            "Future Game - Chapter One",
        ])
        with patch.dict(
            self.helper["search_pcgw_page"].__globals__,
            {"get_pcgw_search_results": search},
        ):
            page = self.helper["search_pcgw_page"](
                "Future\u202fGame — Chapter One",
                exact_only=True,
            )

        self.assertEqual(
            page,
            "Future Game - Chapter One",
        )

    def test_multiple_pages_with_same_normalized_title_are_ambiguous(self):
        search = Mock(return_value=[
            "Future Game - Chapter One",
            "Future Game — Chapter One",
        ])
        with patch.dict(
            self.helper["search_pcgw_page"].__globals__,
            {"get_pcgw_search_results": search},
        ):
            page = self.helper["search_pcgw_page"](
                "Future Game – Chapter One",
                exact_only=True,
            )

        self.assertEqual(page, "")

    def test_remastered_is_not_removed_without_an_explicit_alias(self):
        search = Mock(return_value=["Unrelated Game"])
        with patch.dict(
            self.helper["search_pcgw_page"].__globals__,
            {
                "get_pcgw_search_results": search,
            },
        ):
            page = self.helper["search_pcgw_page"](
                "Unrelated Game Remastered",
                exact_only=True,
            )

        self.assertEqual(page, "")
        search.assert_called_once_with(
            "Unrelated Game Remastered"
        )

    def test_explicit_alias_stays_ambiguous_with_qualified_base_title(self):
        search = Mock(side_effect=[
            [],
            [
                "The Witcher 3: Wild Hunt",
                "The Witcher 3: Wild Hunt (mod)",
            ],
        ])
        with patch.dict(
            self.helper["search_pcgw_page"].__globals__,
            {
                "get_pcgw_search_results": search,
            },
        ):
            page = self.helper["search_pcgw_page"](
                "The Witcher 3: Wild Hunt – Remastered",
                exact_only=True,
            )

        self.assertEqual(page, "")

    def test_alias_ambiguity_is_combined_across_both_queries(self):
        search = Mock(side_effect=[
            ["The Witcher 3: Wild Hunt (mod)"],
            ["The Witcher 3: Wild Hunt"],
        ])
        with patch.dict(
            self.helper["search_pcgw_page"].__globals__,
            {
                "get_pcgw_search_results": search,
            },
        ):
            page = self.helper["search_pcgw_page"](
                "The Witcher 3: Wild Hunt – Remastered",
                exact_only=True,
            )

        self.assertEqual(page, "")

    def test_original_title_page_has_priority_over_its_alias(self):
        search = Mock(side_effect=[
            ["The Witcher 3: Wild Hunt – Remastered"],
            ["The Witcher 3: Wild Hunt"],
        ])
        with patch.dict(
            self.helper["search_pcgw_page"].__globals__,
            {
                "get_pcgw_search_results": search,
            },
        ):
            page = self.helper["search_pcgw_page"](
                "The Witcher 3: Wild Hunt – Remastered",
                exact_only=True,
            )

        self.assertEqual(
            page,
            "The Witcher 3: Wild Hunt – Remastered",
        )

    def test_alias_resolution_keeps_original_title_binding_and_native_hdr(self):
        with patch.dict(
            self.helper["resolve"].__globals__,
            {
                "search_pcgw_page": Mock(
                    return_value="The Witcher 3: Wild Hunt"
                ),
                "get_wikitext": Mock(
                    return_value="|hdr = true"
                ),
            },
        ):
            result = self.helper["resolve"](
                "3380832300",
                "The Witcher 3: Wild Hunt – Remastered",
            )

        self.assertEqual(result, {
            "appid": "3380832300",
            "game": "The Witcher 3: Wild Hunt",
            "page": "The Witcher 3: Wild Hunt",
            "hdr": "true",
            "non_steam": True,
            "lookup_title": "The Witcher 3: Wild Hunt – Remastered",
        })

    def test_regular_search_keeps_the_existing_network_failure_fallback(self):
        with patch.dict(
            self.helper["search_pcgw_page"].__globals__,
            {
                "get_pcgw_search_results": Mock(
                    side_effect=OSError("offline")
                ),
            },
        ):
            page = self.helper["search_pcgw_page"](
                "Regular Steam Game",
            )

        self.assertEqual(page, "")

    def test_missing_non_steam_title_page_is_cached_as_no_data_result(self):
        with patch.dict(
            self.helper["search_pcgw_page"].__globals__,
            {
                "search_pcgw_page": Mock(return_value=""),
                "get_pcgw_page": Mock(),
            },
        ):
            result = self.helper["resolve"](
                "3380832300",
                "Unknown Shortcut",
            )

        self.assertEqual(result, {
            "appid": "3380832300",
            "game": "Unknown Shortcut",
            "page": "",
            "hdr": "missing",
            "non_steam": True,
            "lookup_title": "Unknown Shortcut",
        })


class CuratorPriorityTests(unittest.TestCase):
    def make_plugin(self):
        return backend["Plugin"]()

    def test_curator_only_replaces_pcgw_when_it_adds_hdr_information(self):
        cases = (
            ("hackable", "workaround", "hackable", "PCGamingWiki"),
            ("false", "workaround", "hackable", "Steam HDR Curator"),
            (None, "workaround", "hackable", "Steam HDR Curator"),
            ("false", "native", "true", "Steam HDR Curator"),
            (None, "native", "true", "Steam HDR Curator"),
            ("hackable", "native", "true", "Steam HDR Curator"),
        )

        for pcgw_hdr, curator_status, expected_hdr, expected_source in cases:
            with self.subTest(pcgw_hdr=pcgw_hdr, curator_status=curator_status):
                plugin = self.make_plugin()
                entry = {
                    "status": curator_status,
                    "description": "Curator detail",
                }
                with patch.object(
                    plugin,
                    "_get_steam_hdr_curator_entries_sync",
                    return_value={"391220": entry},
                ) as curator:
                    pcgw_result = {"appid": "391220"}
                    if pcgw_hdr is not None:
                        pcgw_result["hdr"] = pcgw_hdr
                    result = plugin._apply_steam_hdr_curator_fallback_sync(pcgw_result)

                self.assertEqual(result["hdr"], expected_hdr)
                self.assertEqual(result["source"], expected_source)
                curator.assert_called_once_with()

    def test_native_pcgw_result_skips_curator_lookup(self):
        plugin = self.make_plugin()
        with patch.object(
            plugin,
            "_get_steam_hdr_curator_entries_sync",
        ) as curator:
            result = plugin._apply_steam_hdr_curator_fallback_sync(
                {"appid": "391220", "hdr": "true"}
            )

        self.assertEqual(result["hdr"], "true")
        self.assertEqual(result["source"], "PCGamingWiki")
        curator.assert_not_called()


class CuratorPaginationTests(unittest.TestCase):
    def make_plugin(self):
        plugin = backend["Plugin"]()
        plugin.steam_hdr_curator_cache = {}
        return plugin

    def response(self, start, total_count, recommendations):
        results_html = "".join(
            f'<a href="https://store.steampowered.com/app/{appid}/Game/" '
            'class="recommendation_link">'
            f'<div class="recommendation_desc">{description}</div>'
            for appid, description in recommendations
        )
        return io.StringIO(json.dumps({
            "start": str(start),
            "pagesize": "100",
            "total_count": total_count,
            "results_html": results_html,
        }))

    def requested_starts(self, urlopen):
        return [
            int(urllib.parse.parse_qs(
                urllib.parse.urlparse(call.args[0].full_url).query
            )["start"][0])
            for call in urlopen.call_args_list
        ]

    def test_fetch_merges_all_curator_pages(self):
        plugin = self.make_plugin()
        responses = (
            self.response(0, 201, (("1", "Native support"),)),
            self.response(100, 201, (("2", "Workaround"),)),
            self.response(200, 201, (("3", "Windows Auto HDR"),)),
        )
        with patch("urllib.request.urlopen", side_effect=responses) as urlopen:
            entries = plugin._fetch_steam_hdr_curator_sync()

        self.assertEqual(set(entries), {"1", "2", "3"})
        self.assertEqual(self.requested_starts(urlopen), [0, 100, 200])

    def test_fetch_stops_at_exact_total_without_an_extra_request(self):
        plugin = self.make_plugin()
        responses = (
            self.response(0, 200, (("1", "Native support"),)),
            self.response(100, 200, (("2", "Workaround"),)),
        )
        with patch("urllib.request.urlopen", side_effect=responses) as urlopen:
            entries = plugin._fetch_steam_hdr_curator_sync()

        self.assertEqual(set(entries), {"1", "2"})
        self.assertEqual(self.requested_starts(urlopen), [0, 100])

    def test_later_page_failure_does_not_replace_the_existing_cache(self):
        plugin = self.make_plugin()
        previous_cache = {
            "timestamp": 0,
            "entries": {"old": {"status": "native"}},
        }
        plugin.steam_hdr_curator_cache = previous_cache
        responses = (
            self.response(0, 101, (("1", "Native support"),)),
            OSError("second page failed"),
        )
        with patch("urllib.request.urlopen", side_effect=responses), patch.object(
            plugin, "_save_steam_hdr_curator_cache"
        ) as save:
            with self.assertRaisesRegex(OSError, "second page failed"):
                plugin._get_steam_hdr_curator_entries_sync()

        self.assertEqual(plugin.steam_hdr_curator_cache, previous_cache)
        save.assert_not_called()


class HdrLookupDeduplicationTests(unittest.IsolatedAsyncioTestCase):
    def make_plugin(self):
        plugin = backend["Plugin"]()
        plugin.cache = {}
        return plugin

    async def test_concurrent_lookup_is_shared_and_later_lookup_can_run(self):
        plugin = self.make_plugin()
        resolved = {
            "appid": "391220",
            "game": "Rise of the Tomb Raider",
            "page": "Rise_of_the_Tomb_Raider",
            "hdr": "hackable",
        }
        started = asyncio.Event()
        release = asyncio.Event()
        resolve_calls = 0

        with patch.object(plugin, "_resolve_sync") as resolve, patch.object(
            plugin,
            "_apply_steam_hdr_curator_fallback_sync",
            side_effect=lambda result: result,
        ) as curator, patch.object(plugin, "_save_cache"), patch(
            "asyncio.to_thread"
        ) as to_thread:
            async def run_in_thread(function, *args):
                nonlocal resolve_calls
                if function is resolve:
                    resolve_calls += 1
                    started.set()
                    await release.wait()
                    return dict(resolved)
                return function(*args)

            to_thread.side_effect = run_in_thread
            first = asyncio.create_task(plugin.get_hdr_info("391220"))
            await started.wait()
            second = asyncio.create_task(plugin.get_hdr_info("391220"))
            await asyncio.sleep(0)
            release.set()
            first_result, second_result = await asyncio.gather(first, second)

            plugin.cache = {}
            later_result = await plugin.get_hdr_info("391220")

        self.assertEqual(first_result, second_result)
        self.assertEqual(first_result["hdr"], "hackable")
        self.assertFalse(first_result["cached"])
        self.assertEqual(later_result["hdr"], "hackable")
        self.assertEqual(resolve_calls, 2)
        self.assertEqual(curator.call_count, 2)

    async def test_failed_shared_lookup_is_removed_for_retry(self):
        plugin = self.make_plugin()
        resolved = {
            "appid": "123",
            "game": "Retry Game",
            "page": "Retry_Game",
            "hdr": "true",
        }
        started = asyncio.Event()
        release = asyncio.Event()
        resolve_calls = 0
        fail = True

        with patch.object(plugin, "_resolve_sync") as resolve, patch.object(
            plugin,
            "_apply_steam_hdr_curator_fallback_sync",
            side_effect=lambda result: result,
        ), patch.object(plugin, "_save_cache"), patch(
            "asyncio.to_thread"
        ) as to_thread:
            async def run_in_thread(function, *args):
                nonlocal resolve_calls
                if function is resolve:
                    resolve_calls += 1
                    started.set()
                    await release.wait()
                    if fail:
                        raise OSError("lookup failed")
                    return dict(resolved)
                return function(*args)

            to_thread.side_effect = run_in_thread
            first = asyncio.create_task(plugin.get_hdr_info("123"))
            await started.wait()
            second = asyncio.create_task(plugin.get_hdr_info("123"))
            await asyncio.sleep(0)
            release.set()
            failures = await asyncio.gather(first, second, return_exceptions=True)

            fail = False
            retry = await plugin.get_hdr_info("123")

        self.assertEqual(len(failures), 2)
        self.assertTrue(all(isinstance(error, OSError) for error in failures))
        self.assertEqual(retry["hdr"], "true")
        self.assertEqual(resolve_calls, 2)

    async def test_older_title_lookup_cannot_overwrite_newer_title_cache(self):
        plugin = self.make_plugin()
        old_result = {
            "appid": "3380832300",
            "game": "Old Name",
            "page": "Old_Name",
            "hdr": "false",
            "non_steam": True,
            "lookup_title": "Old Name",
        }
        started = asyncio.Event()
        release = asyncio.Event()

        with patch.object(plugin, "_resolve_sync") as resolve, patch.object(
            plugin,
            "_apply_steam_hdr_curator_fallback_sync",
            side_effect=lambda result: result,
        ), patch.object(plugin, "_set_cached") as set_cached, patch(
            "asyncio.to_thread"
        ) as to_thread:
            async def run_in_thread(function, *args):
                if function is resolve:
                    started.set()
                    await release.wait()
                    return dict(old_result)
                return function(*args)

            to_thread.side_effect = run_in_thread
            lookup = asyncio.create_task(plugin.get_hdr_info(
                "3380832300",
                "Old Name",
            ))
            await started.wait()
            plugin._hdr_lookup_titles["3380832300"] = "New Name"
            release.set()
            result = await lookup

        self.assertEqual(result["lookup_title"], "Old Name")
        set_cached.assert_not_called()


if __name__ == "__main__":
    unittest.main()
