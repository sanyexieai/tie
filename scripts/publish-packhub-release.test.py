#!/usr/bin/env python3
"""Regression tests for the real PackHub updater-manifest preparation path."""

import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    "publish_packhub_release", Path(__file__).with_name("publish-packhub-release.py")
)
publish = importlib.util.module_from_spec(spec)
with patch.object(sys, "dont_write_bytecode", True):
    spec.loader.exec_module(publish)


def manifest(version, **platforms):
    return {
        "version": version,
        "notes": f"Tie {version}",
        "platforms": {key: {"url": url} for key, url in platforms.items()},
    }


class ManifestReleaseTests(unittest.TestCase):
    def test_same_version_can_add_platforms_in_separate_uploads(self):
        linux = manifest("1.0.78", **{"linux-x86_64": "Tie_1.0.78_amd64.deb"})
        windows = manifest("1.0.78", **{"windows-x86_64": "Tie_1.0.78_x64-setup.exe"})
        android = manifest("1.0.78", **{"android-aarch64": "tie-1.0.78-android-universal.apk"})
        merged = publish.merge_tauri_manifest(windows, linux)
        merged = publish.merge_tauri_manifest(android, merged)
        self.assertEqual(merged["version"], "1.0.78")
        self.assertEqual(merged["platforms"], {
            **linux["platforms"], **windows["platforms"], **android["platforms"],
        })

    def test_current_platform_replaces_its_previous_same_version_entry(self):
        previous = manifest("1.0.78", **{"android-aarch64": "old-mirror.apk"})
        current = manifest("1.0.78", **{"android-aarch64": "verified-mirror.apk"})
        self.assertEqual(publish.merge_tauri_manifest(current, previous), current)

    def test_desktop_release_does_not_advertise_the_previous_android_apk(self):
        previous = manifest("1.0.76", **{
            "linux-x86_64": "Tie_1.0.76_amd64.deb",
            "windows-x86_64": "Tie_1.0.76_x64-setup.exe",
            "android-aarch64": "tie-1.0.76-android-universal.apk",
        })
        previous["pub_date"] = "2026-11-30T00:00:00Z"
        current = manifest("1.0.77", **{
            "linux-x86_64": "Tie_1.0.77_amd64.deb",
            "windows-x86_64": "Tie_1.0.77_x64-setup.exe",
        })
        self.assertEqual(publish.merge_tauri_manifest(current, previous), current)

    def test_android_only_release_does_not_inherit_a_desktop_version(self):
        previous = manifest("1.0.77", **{"linux-x86_64": "Tie_1.0.77_amd64.deb"})
        current = manifest("1.0.78", **{"android-aarch64": "tie-1.0.78-android-universal.apk"})
        self.assertEqual(publish.merge_tauri_manifest(current, previous), current)

    def test_preparation_writes_only_current_version_platforms_to_the_upload_file(self):
        previous = manifest("1.0.77", **{
            "linux-x86_64": "Tie_1.0.77_amd64.deb",
            "android-aarch64": "tie-1.0.76-android-universal.apk",
        })
        current = manifest("1.0.78", **{"android-aarch64": "tie-1.0.78-android-universal.apk"})
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "tauri-latest.json"
            path.write_text(json.dumps(current), encoding="utf-8")
            with patch.object(publish, "fetch_json", return_value=previous):
                result = publish.prepare_manifest_for_upload(
                    path, public_url="https://fixture.test/tauri-latest.json", replace=False,
                )
            self.assertEqual(result, path)
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), current)

    def test_invalid_or_empty_manifest_is_rejected_before_a_network_request(self):
        for value in [{"platforms": {}}, manifest("1.0.78"), {"version": "", "platforms": {"android": {}}}]:
            with self.subTest(value=value), tempfile.TemporaryDirectory() as folder:
                path = Path(folder) / "tauri-latest.json"
                path.write_text(json.dumps(value), encoding="utf-8")
                with patch.object(publish, "fetch_json") as fetch:
                    with self.assertRaisesRegex(SystemExit, "格式无效"):
                        publish.prepare_manifest_for_upload(
                            path, public_url="https://fixture.test/tauri-latest.json", replace=False,
                        )
                    fetch.assert_not_called()


if __name__ == "__main__":
    unittest.main()
