#!/usr/bin/env python3
"""Regression tests for the real PackHub updater-manifest preparation path."""

import importlib.util
import contextlib
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from urllib.parse import parse_qs, urlsplit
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

    def test_desktop_release_cannot_remove_the_previous_android_platform(self):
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
        with self.assertRaisesRegex(SystemExit, "拒绝删除线上更新平台：android-aarch64"):
            publish.merge_tauri_manifest(current, previous)

    def test_android_only_release_does_not_inherit_a_desktop_version(self):
        previous = manifest("1.0.77", **{"linux-x86_64": "Tie_1.0.77_amd64.deb"})
        current = manifest("1.0.78", **{"android-aarch64": "tie-1.0.78-android-universal.apk"})
        with self.assertRaisesRegex(SystemExit, "拒绝删除线上更新平台：linux-x86_64"):
            publish.merge_tauri_manifest(current, previous)

    def test_preparation_rechecks_platforms_without_relabeling_an_old_package(self):
        previous = manifest("1.0.77", **{
            "linux-x86_64": "Tie_1.0.77_amd64.deb",
            "android-aarch64": "tie-1.0.76-android-universal.apk",
        })
        current = manifest("1.0.78", **{"android-aarch64": "tie-1.0.78-android-universal.apk"})
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "tauri-latest.json"
            path.write_text(json.dumps(current), encoding="utf-8")
            with patch.object(publish, "fetch_json", return_value=previous):
                with self.assertRaisesRegex(SystemExit, "linux-x86_64"):
                    publish.prepare_manifest_for_upload(
                        path, public_url="https://fixture.test/tauri-latest.json", replace=False,
                    )
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")), current)

    def test_complete_new_version_uses_only_new_artifacts(self):
        previous = manifest("1.0.78", **{"android-aarch64": "tie-1.0.78-android-universal.apk"})
        current = manifest("1.0.79", **{"android-aarch64": "tie-1.0.79-android-universal.apk"})
        self.assertEqual(publish.merge_tauri_manifest(current, previous), current)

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


class PackHubFixture:
    def __init__(self):
        self.requests = []
        self.files = {}
        self.platforms = {}
        self.pages = {}
        self.version = "1.0.79"
        self.build = 81
        self.corrupt_download = None
        self.corrupt_response = None
        self.drop_response = None
        self.manifest_status = 200
        self.drop_manifest_response = False
        self.manifest_after_package = None
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def send_body(self, body, status=200):
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_PUT(self):
                parsed = urlsplit(self.path)
                query = parse_qs(parsed.query)
                fixture.requests.append(("PUT", parsed.path, query))
                body = self.rfile.read(int(self.headers["Content-Length"]))
                platform = parsed.path.rsplit("/", 1)[1]
                sha = hashlib.sha256(body).hexdigest()
                if platform == "pages":
                    fixture.pages[query["path"][0]] = body
                    self.send_body(json.dumps({"ok": True, "page": {"sha256": sha, "size": len(body)}}).encode())
                    return
                name = query["fileName"][0]
                fixture.version = query["version"][0]
                fixture.build = int(query.get("build", [str(fixture.build)])[0])
                fixture.files[(platform, name)] = body
                fixture.platforms[platform] = {"fileName": name, "sha256": sha, "size": len(body),
                                               "url": f"{fixture.public_base}/releases/{platform}/{name}"}
                if fixture.manifest_after_package is not None:
                    fixture.pages[publish.TAURI_LATEST_PATH] = fixture.manifest_after_package
                if fixture.drop_response == platform:
                    self.connection.shutdown(socket.SHUT_RDWR)
                    self.connection.close()
                    return
                package = {"platform": platform, "fileName": name, "sha256": sha, "size": len(body),
                           "version": fixture.version, "build": fixture.build}
                if fixture.corrupt_response and fixture.corrupt_response[0] == platform:
                    package[fixture.corrupt_response[1]] = fixture.corrupt_response[2]
                self.send_body(json.dumps({"ok": True, "package": package, "latestJson": fixture.latest()}).encode())

            def do_GET(self):
                path = urlsplit(self.path).path
                fixture.requests.append(("GET", path, {}))
                if path == "/v1/tie/latest.json":
                    self.send_body(json.dumps(fixture.latest()).encode())
                elif path.startswith("/v1/tie/site/"):
                    if fixture.drop_manifest_response:
                        self.connection.shutdown(socket.SHUT_RDWR)
                        self.connection.close()
                        return
                    if fixture.manifest_status != 200:
                        self.send_body(b"unavailable", fixture.manifest_status)
                        return
                    body = fixture.pages.get(path.removeprefix("/v1/tie/site/"))
                    self.send_body(body or b"not found", 200 if body else 404)
                elif path.startswith("/v1/tie/releases/"):
                    platform, name = path.removeprefix("/v1/tie/releases/").split("/", 1)
                    body = fixture.files[(platform, name)]
                    self.send_body(b"corrupt file" if fixture.corrupt_download == platform else body)
                else:
                    self.send_body(b"not found", 404)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        self.public_base = f"{self.base}/v1/tie"
        self.thread = threading.Thread(target=lambda: self.server.serve_forever(poll_interval=0.01), daemon=True)

    def latest(self):
        return {"version": self.version, "build": self.build, "platforms": self.platforms}

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


class PackageReleaseTests(unittest.TestCase):
    def create_artifacts(self, root, server, platforms=("linux", "windows", "android")):
        entries = {}
        for platform in platforms:
            name = {"linux": f"Tie_{server.version}_amd64.deb", "windows": f"Tie_{server.version}_x64-setup.exe",
                    "android": f"tie-{server.version}-android-universal.apk"}[platform]
            path = root / name
            if platform == "linux":
                control = root / "deb" / "DEBIAN" / "control"
                control.parent.mkdir(parents=True)
                control.write_text(f"Package: tie\nVersion: {server.version}\nArchitecture: amd64\nMaintainer: fixture\nDescription: fixture\n")
                subprocess.run(["dpkg-deb", "--build", str(root / "deb"), str(path)], check=True, capture_output=True)
            else:
                path.write_bytes(b"MZfixture" if platform == "windows" else b"PK\x03\x04fixture")
            signature = "" if platform == "android" else f"signature-{platform}"
            if signature:
                path.with_name(path.name + ".sig").write_text(signature)
            entries[publish.UPDATER_PLATFORMS[platform]] = {"signature": signature,
                "url": f"{server.public_base}/releases/{platform}/{name}"}
        path = root / "tauri-latest.json"
        path.write_text(json.dumps({"version": server.version, "platforms": entries}))
        return path

    def run_release(self, root, server, *extra, platforms=("linux", "windows", "android"), explicit_version=True):
        args = ["publish-packhub-release.py", str(root), "--url", server.base, "--slug", "tie", "--key", "fixture-key"]
        if explicit_version:
            args.extend(["--version", server.version])
        for platform in platforms:
            args.extend(["--platform", platform])
        args.extend(extra)
        with patch.object(sys, "argv", args), patch.dict(os.environ, {}, clear=True), patch.object(publish, "discover_env"), \
                contextlib.redirect_stdout(io.StringIO()) as output, contextlib.redirect_stderr(io.StringIO()):
            result = publish.main()
        return result, json.loads(output.getvalue())

    def test_all_packages_share_one_build_and_are_publicly_verified_after_manifest(self):
        with tempfile.TemporaryDirectory() as directory, PackHubFixture() as server:
            root = Path(directory)
            self.create_artifacts(root, server)
            result, summary = self.run_release(root, server)
            self.assertEqual(result, 0)
            self.assertEqual(summary["build"], 81)
            puts = [request for request in server.requests if request[0] == "PUT"]
            self.assertEqual([request[1].rsplit("/", 1)[1] for request in puts], ["linux", "windows", "android", "pages"])
            self.assertNotIn("build", puts[0][2])
            for request in puts[1:3]:
                self.assertEqual(request[2]["build"], ["81"])
                self.assertEqual(request[2]["version"], ["1.0.79"])
            public_downloads = [i for i, request in enumerate(server.requests) if request[0] == "GET" and "/releases/" in request[1]]
            manifest_upload = next(i for i, request in enumerate(server.requests) if request[0] == "PUT" and request[1].endswith("/pages"))
            self.assertEqual(len(public_downloads), 3)
            self.assertTrue(all(i > manifest_upload for i in public_downloads))
            self.assertTrue((root / ".packhub-receipts/verified.json").is_file())
            self.run_release(root, server)
            self.assertEqual(len([request for request in server.requests if request[0] == "PUT"]), 4)

    def test_missing_last_package_or_signature_stops_before_first_upload(self):
        for missing in ("package", "signature"):
            with self.subTest(missing=missing), tempfile.TemporaryDirectory() as directory, PackHubFixture() as server:
                root = Path(directory)
                self.create_artifacts(root, server, ("linux", "windows"))
                windows = next(root.glob("*.exe"))
                (windows if missing == "package" else windows.with_name(windows.name + ".sig")).unlink()
                with self.assertRaisesRegex(SystemExit, "缺少"):
                    self.run_release(root, server, platforms=("linux", "windows"))
                self.assertEqual(server.requests, [])

    def test_wrong_manifest_and_debian_version_stop_before_first_upload(self):
        for failure in ("manifest", "debian"):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as directory, PackHubFixture() as server:
                root = Path(directory)
                manifest_path = self.create_artifacts(root, server, ("linux",))
                if failure == "manifest":
                    manifest_path.write_text(json.dumps({"version": "9.0.0", "platforms": {}}))
                else:
                    control = root / "deb/DEBIAN/control"
                    control.write_text(control.read_text().replace("Version: 1.0.79", "Version: 1.0.78"))
                    subprocess.run(["dpkg-deb", "--build", str(root / "deb"), str(next(root.glob("*.deb")))], check=True, capture_output=True)
                with self.assertRaisesRegex(SystemExit, "不一致|不匹配"):
                    self.run_release(root, server, platforms=("linux",))
                self.assertEqual(server.requests, [])

    def test_dry_run_is_offline_and_does_not_create_receipts(self):
        with tempfile.TemporaryDirectory() as directory, PackHubFixture() as server:
            root = Path(directory)
            self.create_artifacts(root, server)
            self.run_release(root, server, "--dry-run")
            self.assertEqual(server.requests, [])
            self.assertFalse((root / ".packhub-receipts").exists())

    def test_missing_android_stops_before_any_package_upload_even_when_replacing(self):
        for extra in ((), ("--replace-manifest",)):
            with self.subTest(extra=extra), tempfile.TemporaryDirectory() as directory, PackHubFixture() as server:
                root = Path(directory)
                self.create_artifacts(root, server, ("linux", "windows"))
                previous = manifest("1.0.78", **{
                    "linux-x86_64": "Tie_1.0.78_amd64.deb",
                    "windows-x86_64": "Tie_1.0.78_x64-setup.exe",
                    "android-aarch64": "tie-1.0.78-android-universal.apk",
                })
                server.pages[publish.TAURI_LATEST_PATH] = json.dumps(previous).encode()
                with self.assertRaisesRegex(SystemExit, "拒绝删除线上更新平台：android-aarch64"):
                    self.run_release(root, server, *extra, platforms=("linux", "windows"))
                self.assertFalse(any(request[0] == "PUT" for request in server.requests))
                self.assertFalse((root / ".packhub-receipts").exists())

    def test_same_version_android_supplement_keeps_existing_desktop_entries(self):
        with tempfile.TemporaryDirectory() as directory, PackHubFixture() as server:
            root = Path(directory)
            local = json.loads(self.create_artifacts(root, server, ("android",)).read_text())
            previous = manifest(server.version, **{
                "linux-x86_64": f"{server.public_base}/releases/linux/Tie_{server.version}_amd64.deb",
                "windows-x86_64": f"{server.public_base}/releases/windows/Tie_{server.version}_x64-setup.exe",
            })
            server.pages[publish.TAURI_LATEST_PATH] = json.dumps(previous).encode()
            result, _ = self.run_release(root, server, platforms=("android",))
            self.assertEqual(result, 0)
            merged = json.loads(server.pages[publish.TAURI_LATEST_PATH])
            self.assertEqual(merged["version"], server.version)
            self.assertEqual(merged["platforms"], {**previous["platforms"], **local["platforms"]})
            self.assertEqual([request[1].rsplit("/", 1)[1] for request in server.requests if request[0] == "PUT"],
                             ["android", "pages"])

    def test_unreadable_remote_manifest_stops_before_any_package_upload(self):
        failures = ("http", "network", "json", "shape")
        for failure in failures:
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as directory, PackHubFixture() as server:
                root = Path(directory)
                self.create_artifacts(root, server, ("windows",))
                server.manifest_status = 503 if failure == "http" else 200
                server.drop_manifest_response = failure == "network"
                server.pages[publish.TAURI_LATEST_PATH] = b"not json" if failure == "json" else b'{}'
                with self.assertRaisesRegex(SystemExit, "无法确认线上更新清单"):
                    self.run_release(root, server, platforms=("windows",))
                self.assertFalse(any(request[0] == "PUT" for request in server.requests))
                self.assertFalse((root / ".packhub-receipts").exists())

    def test_platforms_are_rechecked_after_packages_and_receipts_remain_resumable(self):
        with tempfile.TemporaryDirectory() as directory, PackHubFixture() as server:
            root = Path(directory)
            self.create_artifacts(root, server, ("windows",))
            server.pages[publish.TAURI_LATEST_PATH] = json.dumps(manifest("1.0.78", **{
                "windows-x86_64": "Tie_1.0.78_x64-setup.exe",
            })).encode()
            changed = manifest("1.0.78", **{
                "windows-x86_64": "Tie_1.0.78_x64-setup.exe",
                "android-aarch64": "tie-1.0.78-android-universal.apk",
            })
            server.manifest_after_package = json.dumps(changed).encode()
            with self.assertRaisesRegex(SystemExit, "android-aarch64"):
                self.run_release(root, server, platforms=("windows",))
            self.assertEqual([request[1].rsplit("/", 1)[1] for request in server.requests if request[0] == "PUT"],
                             ["windows"])
            self.assertEqual(json.loads(server.pages[publish.TAURI_LATEST_PATH]), changed)
            self.assertTrue((root / ".packhub-receipts/windows.json").is_file())
            self.assertFalse((root / ".packhub-receipts/manifest.json").exists())
            # The confirmed package can still be verified without replacing the shared feed.
            self.run_release(root, server, "--skip-manifest", platforms=("windows",))
            self.assertEqual(len([request for request in server.requests if request[0] == "PUT"]), 1)

    def test_skip_manifest_keeps_existing_feed_without_fetching_it(self):
        with tempfile.TemporaryDirectory() as directory, PackHubFixture() as server:
            root = Path(directory)
            self.create_artifacts(root, server, ("windows",))
            previous = manifest("1.0.78", **{"android-aarch64": "tie-1.0.78-android-universal.apk"})
            server.pages[publish.TAURI_LATEST_PATH] = json.dumps(previous).encode()
            server.manifest_status = 503
            self.run_release(root, server, "--skip-manifest", platforms=("windows",))
            self.assertEqual(json.loads(server.pages[publish.TAURI_LATEST_PATH]), previous)
            self.assertFalse(any("/site/" in request[1] for request in server.requests))
            self.assertEqual([request[1].rsplit("/", 1)[1] for request in server.requests if request[0] == "PUT"],
                             ["windows"])

    def test_default_version_is_project_version_instead_of_server_increment(self):
        with tempfile.TemporaryDirectory() as directory, PackHubFixture() as server:
            root = Path(directory)
            server.version = publish.version_from_package()
            self.create_artifacts(root, server, ("windows",))
            _, result = self.run_release(root, server, platforms=("windows",), explicit_version=False)
            self.assertEqual(result["version"], publish.version_from_package())

    def test_each_receipt_field_is_checked_before_publishing_manifest(self):
        bad_fields = {"version": "9.9.9", "build": 0, "platform": "linux", "fileName": "other.exe", "sha256": "wrong", "size": 999}
        for field, value in bad_fields.items():
            with self.subTest(field=field), tempfile.TemporaryDirectory() as directory, PackHubFixture() as server:
                root = Path(directory)
                self.create_artifacts(root, server, ("windows",))
                server.corrupt_response = ("windows", field, value)
                with self.assertRaisesRegex(SystemExit, "上传结果未确认"):
                    self.run_release(root, server, platforms=("windows",))
                self.assertEqual(len([request for request in server.requests if request[0] == "PUT"]), 1)
                self.assertTrue((root / ".packhub-receipts/windows.response.json").exists())
                self.assertTrue((root / ".packhub-receipts/windows.unconfirmed.json").exists())
                self.assertFalse(server.pages)

    def test_unknown_response_is_never_retried_even_on_rerun(self):
        with tempfile.TemporaryDirectory() as directory, PackHubFixture() as server:
            root = Path(directory)
            self.create_artifacts(root, server, ("windows",))
            server.drop_response = "windows"
            with self.assertRaisesRegex(SystemExit, "上传结果未确认"):
                self.run_release(root, server, platforms=("windows",))
            requests_before_retry = len(server.requests)
            self.assertEqual(len([request for request in server.requests if request[0] == "PUT"]), 1)
            with self.assertRaisesRegex(SystemExit, "上传结果不明"):
                self.run_release(root, server, platforms=("windows",))
            self.assertEqual(len(server.requests), requests_before_retry)

    def test_bad_public_file_fails_but_success_receipts_can_resume_without_upload(self):
        with tempfile.TemporaryDirectory() as directory, PackHubFixture() as server:
            root = Path(directory)
            self.create_artifacts(root, server, ("windows",))
            server.corrupt_download = "windows"
            with self.assertRaisesRegex(SystemExit, "SHA256/大小不一致"):
                self.run_release(root, server, platforms=("windows",))
            self.assertTrue((root / ".packhub-receipts/windows.json").is_file())
            self.assertFalse((root / ".packhub-receipts/verified.json").exists())
            server.corrupt_download = None
            self.run_release(root, server, "--manifest-only", platforms=("windows",))
            self.assertEqual(len([request for request in server.requests if request[0] == "PUT"]), 2)

    def test_environment_is_loaded_only_from_project_root(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {}, clear=True):
            parent = Path(directory)
            root = parent / "tie"
            root.mkdir()
            (parent / ".env").write_text("PACKHUB_UPLOAD_KEY=wrong-project-fixture\n")
            (root / "packhub.env").write_text("PACKHUB_SLUG=tie-fixture\n")
            with patch.object(publish, "ROOT", root):
                publish.discover_env()
            self.assertEqual(os.environ["PACKHUB_SLUG"], "tie-fixture")
            self.assertNotIn("PACKHUB_UPLOAD_KEY", os.environ)


if __name__ == "__main__":
    unittest.main()
