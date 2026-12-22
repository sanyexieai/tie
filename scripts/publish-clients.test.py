#!/usr/bin/env python3
"""Exercise release gates with real Debian archives and version files."""

import importlib.util
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("publish_clients", Path(__file__).with_name("publish-clients.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ClientReleaseTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        for name in ("package.json", "src-tauri/tauri.conf.json", "backend/package.json", "packages/tie-mcp/package.json"):
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps({"version": "1.2.3"}))
        for name in ("package-lock.json", "backend/package-lock.json"):
            (self.root / name).write_text(json.dumps({"version": "1.2.3", "packages": {"": {"version": "1.2.3"}}}))
        (self.root / "src-tauri/Cargo.toml").write_text('[package]\nname = "tie"\nversion = "1.2.3"\n')
        (self.root / "src-tauri/Cargo.lock").write_text('[[package]]\nname = "tie"\nversion = "1.2.3"\n')
        (self.root / "packages/tie-mcp/SKILL.md").write_text("Tie MCP current template\n")

    def package(self):
        if not shutil.which("dpkg-deb") or not Path("/bin/true").exists():
            self.skipTest("real Debian archive tests require dpkg-deb")
        contents = self.root / "contents"
        (contents / "DEBIAN").mkdir(parents=True)
        (contents / "DEBIAN/control").write_text(
            "Package: tie\nVersion: 1.2.3\nArchitecture: amd64\nMaintainer: Test <test@example.invalid>\nDescription: release fixture\n")
        (contents / "usr/bin").mkdir(parents=True)
        for name in ("tie", "tie-cli"):
            shutil.copy2("/bin/true", contents / "usr/bin" / name)
        skill_dir = contents / "usr/lib/tie/tie-mcp"
        skill_dir.mkdir(parents=True)
        shutil.copy2(self.root / "packages/tie-mcp/SKILL.md", skill_dir / "SKILL.md")
        package = self.root / "Tie_1.2.3_amd64.deb"
        subprocess.run(["dpkg-deb", "--build", str(contents), str(package)], check=True, capture_output=True)
        package.with_name(package.name + ".sig").write_text("test-signature\n")
        expected = {name: release.digest(contents / "usr/bin" / name) for name in ("tie", "tie-cli")}
        return package, expected

    def test_dry_run_has_no_build_network_or_writes(self):
        before = {p.relative_to(self.root): p.read_bytes() for p in self.root.rglob("*") if p.is_file()}
        with patch.object(release, "run", side_effect=AssertionError("dry run executed a command")):
            result = release.publish(release.parser().parse_args(["--dry-run"]), root=self.root)
        self.assertEqual(result["platforms"], ["linux", "windows"])
        after = {p.relative_to(self.root): p.read_bytes() for p in self.root.rglob("*") if p.is_file()}
        self.assertEqual(before, after)

    def test_windows_can_preview_both_platforms_but_cannot_build_linux(self):
        with patch.object(release.sys, "platform", "win32"):
            preview = release.publish(release.parser().parse_args(["--dry-run"]), root=self.root)
            self.assertEqual(preview["platforms"], ["linux", "windows"])
            with self.assertRaisesRegex(ValueError, "Linux"):
                release.publish(release.parser().parse_args(["--build-only"]), root=self.root)

    def test_source_and_lock_versions_must_agree(self):
        (self.root / "backend/package-lock.json").write_text('{"version":"1.2.2", "packages":{"":{"version":"1.2.2"}}}')
        with self.assertRaisesRegex(ValueError, "package-lock.json"):
            release.source_version(self.root)

    def test_tauri_bundle_marker_preserves_other_embedded_constants(self):
        binary = self.root / "tie.exe"
        binary.write_bytes(b"code__TAURI_BUNDLE_TYPE_VAR_UNK__TAURI_BUNDLE_TYPE_VAR_NSSend")
        expected = hashlib.sha256(b"code__TAURI_BUNDLE_TYPE_VAR_NSS__TAURI_BUNDLE_TYPE_VAR_NSSend").hexdigest()
        self.assertEqual(release.bundled_app_digest(binary, "windows"), expected)
        binary.write_bytes(b"unrecognized binary")
        with self.assertRaisesRegex(ValueError, "打包标记"):
            release.bundled_app_digest(binary, "windows")

    def test_real_package_includes_current_binaries_and_template(self):
        package, expected = self.package()
        release.verify_package(package, "linux", "1.2.3", expected, root=self.root)
        with self.assertRaisesRegex(ValueError, "元数据"):
            release.verify_package(package, "linux", "1.2.4", expected, root=self.root)
        with self.assertRaisesRegex(ValueError, "tie-cli"):
            release.verify_package(package, "linux", "1.2.3", {**expected, "tie-cli": "outdated"}, root=self.root)
        (self.root / "packages/tie-mcp/SKILL.md").write_text("updated template")
        with self.assertRaisesRegex(ValueError, "Skill"):
            release.verify_package(package, "linux", "1.2.3", expected, root=self.root)

    def test_signature_is_required(self):
        package, expected = self.package()
        package.with_name(package.name + ".sig").unlink()
        with self.assertRaisesRegex(ValueError, "更新签名"):
            release.verify_package(package, "linux", "1.2.3", expected, root=self.root)

    def test_changed_batch_cannot_publish(self):
        package, expected = self.package()
        record = {"version": "1.2.3", "platforms": {"linux": {"file": package.name,
                  "sha256": release.digest(package), "binaries": expected}}}
        (self.root / "build.json").write_text(json.dumps(record))
        with package.open("ab") as stream:
            stream.write(b"changed")
        args = release.parser().parse_args(["--skip-build", "--platform", "linux", "--artifacts", str(self.root)])
        with patch.object(release, "run", side_effect=AssertionError("changed batch was published")):
            with self.assertRaisesRegex(ValueError, "已改变"):
                release.publish(args, root=self.root)

    def test_version_prepare_works_without_git_and_updates_all_versions(self):
        (self.root / "scripts").mkdir()
        script = self.root / "scripts/release-version.mjs"
        shutil.copy2(Path(__file__).with_name("release-version.mjs"), script)
        subprocess.run(["node", str(script), "--prepare-only", "patch", "--dry-run"], check=True, capture_output=True)
        self.assertEqual(release.source_version(self.root), "1.2.3")
        subprocess.run(["node", str(script), "--prepare-only", "patch"], check=True, capture_output=True)
        self.assertEqual(release.source_version(self.root), "1.2.4")
        lock = self.root / "src-tauri/Cargo.lock"
        lock.write_bytes(b'[[package]]\r\nname = "tie"\r\nversion = "1.2.3"\r\n')
        (self.root / "backend/package.json").write_text('{"version":"1.0.0"}')
        subprocess.run(["node", str(script), "--prepare-only", "1.2.4"], check=True, capture_output=True)
        self.assertEqual(release.source_version(self.root), "1.2.4")
        self.assertEqual(lock.read_bytes(), b'[[package]]\r\nname = "tie"\r\nversion = "1.2.4"\r\n')
        self.assertFalse((self.root / ".git").exists())


if __name__ == "__main__":
    unittest.main()
