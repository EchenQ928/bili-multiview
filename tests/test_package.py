"""The distributable must not depend on what happens to be in the worktree."""

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from package_viewer import JS, WEB_BUNDLE, include_source, read_public, select


class PackageTests(unittest.TestCase):
    def test_only_live_modules_and_reviewed_tables(self):
        for name in ("season/s4.json", "director/cohort.mjs", "media/pcm.py", "hud_digits.json"):
            self.assertTrue(include_source(name), name)
        for name in (
            "index.mjs",
            "config.json",
            "director/journal.json",
            "agent_icons/local.png",
            "publish/index.mjs",
            "backup/settings.js",
            "test/vision.py",
            "../outside.js",
        ):
            self.assertFalse(include_source(name), name)
        self.assertTrue(WEB_BUNDLE.fullmatch("assets/vendor-icons-AyRR_b-1.js"))
        self.assertFalse(WEB_BUNDLE.fullmatch("assets/local.json"))
        self.assertFalse(WEB_BUNDLE.fullmatch("assets/local.js"))

    def test_exclude_caches_examples_and_unrelated_files(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            for relative in ("tests/note.js", ".cache/path.mjs", ".env.js", "icons.png", "live.mjs"):
                dest = root / relative
                dest.parent.mkdir(exist_ok=True)
                dest.write_bytes(b"")
            self.assertEqual([key for _, key in select(root, JS)], ["live.mjs"])

    def test_private_content_stops_build_without_printing_value(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "local.mjs"
            file.write_bytes(b"const mode = 'local'")
            self.assertEqual(read_public(file), file.read_bytes())
            for value in (b"SESSDATA=" + b"fake" * 6, b"ghp_" + b"fake" * 10, b"/Users/" + b"fake/home"):
                file.write_bytes(value)
                with self.assertRaises(ValueError) as raised:
                    read_public(file)
                self.assertNotIn("fake", str(raised.exception))

    def test_never_follow_linked_files(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            original = root / "sample.mjs"
            original.write_bytes(b"original")
            link = root / "alias.mjs"
            try:
                link.symlink_to(original)
            except OSError:
                self.skipTest("OS does not grant symlink permission")
            with self.assertRaises(ValueError):
                read_public(link)
            with self.assertRaises(ValueError):
                list(select(root, JS))
