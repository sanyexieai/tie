#!/usr/bin/env python3
"""把 Tie 安装包和 Tauri updater JSON 发到 PackHub。

本地（自动收集当前机器上的 Tauri / Android 产物）::

    npm run packhub:publish
    npm run packhub:publish -- --dry-run
    npm run packhub:publish -- --platform linux --notes '修了侧栏滚动条'

CI（扁平产物目录）::

    python3 scripts/publish-packhub-release.py dist --manifest dist/tauri-latest.json

凭证：``.env`` / ``packhub.env`` 里的 ``PACKHUB_UPLOAD_KEY``（``phk_...``），不要提交仓库。

版本必须与安装包一致，默认读取项目版本；build 可由首包回执分配并锁定。
先验收全部产物，再上传；回执保存在产物目录，可恢复已确认的上传。
上传结果不明时停止，不自动重传。全部包成功才发布更新清单，并公开回读校验。
tauri-latest.json 只与线上相同版本的平台条目合并；跨版本必须包含线上已有平台。
``--replace-manifest`` 不做合并，但仍不允许删除线上已有平台。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_URL = "https://3ye.co:32810"
DEFAULT_SLUG = "tie"
TAURI_LATEST_PATH = "tauri-latest.json"
ENV_FILES = (".env", "deploy/.env", "packhub.env")
DEFAULT_TIMEOUT_SEC = 1800
PLATFORMS = ("linux", "windows", "android")
UPDATER_PLATFORMS = {"linux": "linux-x86_64", "windows": "windows-x86_64", "android": "android-aarch64"}

PLATFORM_FILES = (
    ("linux", (".deb",)),
    ("windows", (".exe",)),
    ("android", (".apk",)),
)

DEFAULT_ARTIFACT_DIRS = (
    ROOT / "dist",
    ROOT / "src-tauri/target/release/bundle/deb",
    ROOT / "src-tauri/target/release/bundle/rpm",
    ROOT / "src-tauri/target/release/bundle/nsis",
    ROOT / "src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis",
    ROOT / "src-tauri/target/release/bundle/msi",
    ROOT / "src-tauri/gen/android/app/build/outputs/apk/universal/release",
    ROOT / "release-artifacts-android",
)


def load_env_file(path: Path) -> None:
    if not path.is_file():
        return
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip("'").strip('"')
        if key and key not in os.environ:
            os.environ[key] = value


def discover_env() -> None:
    for name in ENV_FILES:
        load_env_file(ROOT / name)


def env_first(*names: str, default: str = "") -> str:
    for name in names:
        value = os.environ.get(name, "").strip()
        if value:
            return value
    return default


def version_from_tag(tag: str) -> str:
    tag = tag.strip()
    version = tag[1:] if tag.startswith("v") else tag
    if version and not re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?", version):
        raise SystemExit(f"无效的发布版本: {tag}")
    return version


def version_from_package() -> str:
    pkg = ROOT / "package.json"
    data = json.loads(pkg.read_text(encoding="utf-8"))
    version = str(data.get("version", "")).strip()
    if not version:
        raise SystemExit("package.json 没有 version")
    return version


def upload_timeout_sec() -> float:
    raw = env_first("PACKHUB_TIMEOUT", default=str(DEFAULT_TIMEOUT_SEC))
    try:
        value = float(raw)
    except ValueError as err:
        raise SystemExit(f"PACKHUB_TIMEOUT 无效: {raw}") from err
    return max(60.0, value)


def put(url: str, key: str, data: bytes, content_type: str) -> dict:
    started = time.monotonic()
    req = urllib.request.Request(url, data=data, method="PUT", headers={
        "X-Upload-Key": key, "Content-Type": content_type, "Content-Length": str(len(data)),
    })
    # A timeout may occur after PackHub committed the upload and allocated build.
    # Retrying a PUT here could create a second release number.
    with urllib.request.urlopen(req, timeout=upload_timeout_sec()) as resp:
        parsed = json.loads(resp.read().decode("utf-8"))
        if not isinstance(parsed, dict):
            raise ValueError("PackHub 上传响应不是 JSON 对象")
        parsed["_http"] = resp.status
    parsed["_elapsed_sec"] = round(time.monotonic() - started, 1)
    return parsed


def collect_matches(folder: Path, suffixes: tuple[str, ...]) -> list[Path]:
    if not folder.is_dir():
        return []
    matches: list[Path] = []
    for path in folder.iterdir():
        if not path.is_file() or path.name.endswith(".sig"):
            continue
        name = path.name.lower()
        if any(name.endswith(suffix) for suffix in suffixes):
            matches.append(path)
    return matches


def pick_artifact(search_dirs: list[Path], suffixes: tuple[str, ...]) -> Path | None:
    matches: list[Path] = []
    seen: set[Path] = set()
    for folder in search_dirs:
        for path in collect_matches(folder, suffixes):
            resolved = path.resolve()
            if resolved in seen:
                continue
            seen.add(resolved)
            matches.append(path)
    if not matches:
        return None
    if len(matches) != 1:
        raise SystemExit(f"找到多个 {suffixes} 产物，请指定只含本次安装包的目录: " + ", ".join(str(path) for path in matches))
    return matches[0]


def resolve_search_dirs(artifacts: str | None) -> list[Path]:
    if artifacts:
        path = Path(artifacts).expanduser().resolve()
        if not path.is_dir():
            raise SystemExit(f"目录不存在: {path}")
        return [path]
    dirs: list[Path] = []
    seen: set[Path] = set()
    candidates = list(DEFAULT_ARTIFACT_DIRS)
    bundle = ROOT / "src-tauri/target/release/bundle"
    if bundle.is_dir():
        candidates.extend(sorted(child for child in bundle.iterdir() if child.is_dir()))
    for folder in candidates:
        resolved = folder.resolve() if folder.exists() else folder
        if not folder.is_dir() or resolved in seen:
            continue
        seen.add(resolved)
        dirs.append(folder)
    return dirs


def link_or_copy(src: Path, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    try:
        dest.symlink_to(src.resolve())
    except OSError:
        shutil.copy2(src, dest)


def fetch_json(url: str) -> dict | None:
    try:
        with urllib.request.urlopen(url, timeout=30) as resp:
            parsed = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        if err.code == 404:
            return None
        raise SystemExit(f"无法确认线上更新清单，停止发布：读取 {url} 失败: {err}") from None
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as err:
        raise SystemExit(f"无法确认线上更新清单，停止发布：读取 {url} 失败: {err}") from None
    if (not isinstance(parsed, dict)
            or not isinstance(parsed.get("version"), str) or not parsed["version"].strip()
            or not isinstance(parsed.get("platforms"), dict) or not parsed["platforms"]
            or any(not isinstance(entry, dict) or not isinstance(entry.get("url"), str) or not entry["url"].strip()
                   for entry in parsed["platforms"].values())):
        raise SystemExit(f"无法确认线上更新清单，停止发布：{url} 格式无效")
    return parsed


def public_tauri_latest_url(base: str, slug: str) -> str:
    return env_first("PACKHUB_TAURI_LATEST", default=f"{base}/v1/{slug}/site/{TAURI_LATEST_PATH}")


def merge_tauri_manifest(local: dict, remote: dict | None, *, replace: bool = False) -> dict:
    # A Tauri manifest has one version for every platform. Carrying older URLs
    # into a new version offers an "update" that installs the old application.
    same_version = remote if not replace and remote and remote.get("version") == local["version"] else {}
    remote_platforms = dict(same_version.get("platforms") or {})
    local_platforms = dict(local.get("platforms") or {})
    merged = {**same_version, **local, "platforms": {**remote_platforms, **local_platforms}}
    missing = set((remote or {}).get("platforms", {})) - set(merged["platforms"])
    if missing:
        raise SystemExit("拒绝删除线上更新平台：" + ", ".join(sorted(missing))
                         + "；请补齐本版本安装包，或使用 --skip-manifest 保留现有更新清单")
    return merged


def prepare_manifest_for_upload(
    path: Path,
    *,
    public_url: str,
    replace: bool,
) -> Path:
    local = json.loads(path.read_text(encoding="utf-8"))
    if (
        not isinstance(local, dict)
        or not isinstance(local.get("version"), str) or not local["version"].strip()
        or not isinstance(local.get("platforms"), dict) or not local["platforms"]
    ):
        raise SystemExit(f"Tauri 更新清单格式无效: {path}")
    remote = fetch_json(public_url)
    merged = merge_tauri_manifest(local, remote, replace=replace)
    path.write_text(json.dumps(merged, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    keys = ", ".join(sorted(str(key) for key in (merged.get("platforms") or {})))
    print(f"manifest version={merged.get('version')} platforms={keys}", file=sys.stderr)
    return path


def generate_manifest(files: list[Path], version: str, public_base: str) -> Path | None:
    if not files:
        return None
    staging = Path(tempfile.mkdtemp(prefix="tie-packhub-"))
    for path in files:
        link_or_copy(path, staging / path.name)
        sig = path.with_name(path.name + ".sig")
        if sig.is_file():
            link_or_copy(sig, staging / sig.name)
    output = staging / TAURI_LATEST_PATH
    env = os.environ.copy()
    env["UPDATER_URL_MODE"] = "packhub"
    env["GITHUB_REF_NAME"] = f"v{version}"
    env["RELEASE_TAG"] = f"v{version}"
    env["PACKHUB_PUBLIC_BASE"] = public_base
    result = subprocess.run(
        [sys.executable, str(ROOT / "scripts/merge-updater-manifest.py"), str(staging), str(output)],
        env=env,
        cwd=str(ROOT),
        check=False,
    )
    if result.returncode != 0 or not output.is_file():
        print("未生成 tauri-latest.json（桌面自动更新需要对应 .sig）", file=sys.stderr)
        return None
    return output


def resolve_manifest(
    args: argparse.Namespace,
    search_dirs: list[Path],
    version: str,
    files: list[Path],
    *,
    public_base: str,
) -> Path | None:
    if args.skip_manifest and not args.manifest_only:
        return None
    manifest: Path | None = None
    if args.manifest:
        manifest = Path(args.manifest).expanduser().resolve()
        if not manifest.is_file():
            raise SystemExit(f"缺少 Tauri 更新清单: {manifest}")
    else:
        for folder in search_dirs:
            candidate = folder / TAURI_LATEST_PATH
            if candidate.is_file():
                manifest = candidate
                break
        if manifest is None:
            manifest = generate_manifest(files, version, public_base)
        if manifest is None and args.manifest_only:
            raise SystemExit("缺少 Tauri 更新清单：传 --manifest 或先构建带 .sig 的安装包")
        if manifest is None:
            return None
    return manifest


def upload_package(base: str, key: str, slug: str, platform: str, path: Path, version: str, build: str, notes: str) -> dict:
    query = {
        "fileName": path.name,
        "version": version,
        "build": build,
        "notes": notes,
    }
    qs = urllib.parse.urlencode({k: v for k, v in query.items() if v})
    target = f"{base}/api/upload/{urllib.parse.quote(slug)}/{platform}?{qs}"
    size_mb = path.stat().st_size / (1024 * 1024)
    print(f"uploading {platform}: {path.name} ({size_mb:.1f} MiB)", file=sys.stderr, flush=True)
    result = put(target, key, path.read_bytes(), "application/octet-stream")
    return result


def upload_page(base: str, key: str, slug: str, path: Path, rel: str) -> dict:
    target = f"{base}/api/upload/{urllib.parse.quote(slug)}/pages?{urllib.parse.urlencode({'path': rel})}"
    print(f"uploading page: {rel}", file=sys.stderr)
    result = put(target, key, path.read_bytes(), "application/octet-stream")
    if result.get("ok") is not True or result.get("page", {}).get("sha256") != digest(path):
        raise ValueError("PackHub 更新清单回执与本地 SHA256 不一致")
    return result


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="把 Tie 安装包和 Tauri latest.json 发到 PackHub",
        epilog="不传目录时，自动从 src-tauri/target/release/bundle 与 Android APK 输出目录收集。",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("artifacts", nargs="?", help="含 apk/deb/exe 的目录；省略则自动收集本地产物")
    parser.add_argument("--url", help="PackHub 根地址")
    parser.add_argument("--key", help="项目上传密钥")
    parser.add_argument("--slug", help="项目 slug，默认 tie")
    parser.add_argument("--version", help="与安装包一致的版本号；默认项目版本")
    parser.add_argument("--build", help="钉死 build；默认不传，PackHub 在最大 build 上 +1")
    parser.add_argument("--notes", help="版本说明")
    parser.add_argument("--platform", action="append", choices=PLATFORMS, help="只上传指定平台，可重复")
    parser.add_argument("--manifest", help="Tauri latest.json 路径")
    parser.add_argument("--manifest-only", action="store_true", help="复用本轮全部安装包成功回执，只上传更新清单")
    parser.add_argument("--skip-manifest", action="store_true", help="不上传 tauri-latest.json")
    parser.add_argument("--replace-manifest", action="store_true", help="不合并现有清单，但仍须包含线上已有平台")
    parser.add_argument("--dry-run", action="store_true", help="只列出将要上传的文件，不请求 PackHub")
    parser.add_argument("--receipts-dir", type=Path, help="本轮回执目录；默认产物目录/.packhub-receipts")
    return parser.parse_args()


def main() -> int:
    discover_env()
    args = parse_args()
    search_dirs = resolve_search_dirs(args.artifacts)
    url = (args.url or env_first("PACKHUB_URL", default=DEFAULT_URL)).rstrip("/")
    key = args.key or env_first("PACKHUB_KEY", "PACKHUB_UPLOAD_KEY")
    slug = args.slug or env_first("PACKHUB_SLUG", default=DEFAULT_SLUG)
    validate_target(url, slug)
    if not args.dry_run and not key:
        raise SystemExit("缺少 PACKHUB_UPLOAD_KEY：在仓库根目录 .env 填写，或传 --key")
    version = version_from_tag(args.version or env_first("PACKHUB_VERSION", "RELEASE_TAG") or version_from_package())
    build_raw = args.build or env_first("PACKHUB_BUILD")
    if build_raw and (not build_raw.isdigit() or int(build_raw) < 1):
        raise SystemExit("--build / PACKHUB_BUILD 必须是正整数")
    build = int(build_raw) if build_raw else None
    notes = args.notes or env_first("PACKHUB_NOTES")
    public_base = env_first("PACKHUB_PUBLIC_BASE", default=f"{url}/v1/{slug}").rstrip("/")
    manifest_url = public_tauri_latest_url(url, slug)
    plan = prepare_artifacts(search_dirs, args.platform, version)
    manifest = resolve_manifest(args, search_dirs, version, [path for _, path, _ in plan],
                                public_base=public_base)
    if manifest is not None:
        validate_manifest(manifest, plan, version, public_base)
    elif not args.skip_manifest:
        raise SystemExit("缺少 Tauri 更新清单")
    context = {"url": url, "slug": slug, "version": version, "artifacts": [item for _, _, item in plan]}
    default_receipts = (Path(args.artifacts).resolve() / ".packhub-receipts" if args.artifacts else
                        ROOT / "release-artifacts" / "packhub" / hashlib.sha256(json.dumps(context, sort_keys=True).encode()).hexdigest()[:24])
    receipts = (args.receipts_dir or default_receipts).expanduser().resolve()
    build = check_receipts(receipts, context, build, plan, public_base, args.manifest_only)
    print(f"PackHub {url} slug={slug} version={version} build={build or '首包分配'}", file=sys.stderr)
    for platform, path, item in plan:
        print(f"{platform}: {path} SHA256={item['sha256']}", file=sys.stderr)
    if args.dry_run:
        print(json.dumps({"ok": True, "dryRun": True, "packages": len(plan), "version": version,
                          "build": build, "receipts": str(receipts)}, ensure_ascii=False))
        return 0

    if manifest is not None:
        merge_tauri_manifest(json.loads(manifest.read_text(encoding="utf-8")), fetch_json(manifest_url),
                             replace=args.replace_manifest)
    receipts.mkdir(parents=True, exist_ok=True)
    (receipts / "verified.json").unlink(missing_ok=True)
    state = {**context, "build": build}
    write_json(receipts / "release.json", state)
    for platform, path, item in plan:
        record = receipts / f"{platform}.json"
        if record.is_file():
            print(f"{platform}: 复用已确认回执 {record}", file=sys.stderr)
            continue
        pending = receipts / f"{platform}.unconfirmed.json"
        write_json(pending, {**item, "version": version, "build": build})
        try:
            result = upload_package(url, key, slug, platform, path, version, str(build or ""), notes)
            write_json(receipts / f"{platform}.response.json", result)
            build = validate_response(result, item, version, build, public_base)
            state["build"] = build
            write_json(receipts / "release.json", state)
            write_json(record, {"url": url, "slug": slug, "response": result})
            pending.unlink()
        except (Exception, SystemExit) as error:
            message = str(error).replace(key, "[REDACTED]")
            raise SystemExit(f"{platform} 上传结果未确认：{message}。不自动重传；先核查 PackHub 和回执 {receipts}") from None

    if manifest is not None:
        staged = receipts / TAURI_LATEST_PATH
        shutil.copyfile(manifest, staged)
        if notes:
            body = json.loads(staged.read_text(encoding="utf-8"))
            body["notes"] = notes
            write_json(staged, body)
        prepare_manifest_for_upload(staged, public_url=manifest_url, replace=args.replace_manifest)
        page_receipt = receipts / "manifest.json"
        previous = json.loads(page_receipt.read_text()) if page_receipt.is_file() else {}
        if previous.get("sha256") != digest(staged):
            try:
                response = upload_page(url, key, slug, staged, TAURI_LATEST_PATH)
            except (Exception, SystemExit) as error:
                raise SystemExit(f"更新清单上传未确认：{str(error).replace(key, '[REDACTED]')}；可复用本轮回执恢复") from None
            write_json(page_receipt, {"sha256": digest(staged), "response": response})
        manifest = staged
    verify_public(plan, public_base, version, build, manifest, manifest_url)
    write_json(receipts / "verified.json", {"version": version, "build": build, "verifiedAt": time.time()})
    print(json.dumps({"packages": len(plan), "manifest": manifest_url if manifest else None,
                      "version": version, "build": build, "receipts": str(receipts), "ok": True}, ensure_ascii=False))
    return 0


def validate_target(url: str, slug: str) -> None:
    parsed = urllib.parse.urlsplit(url)
    if (not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment
            or parsed.path not in ("", "/") or not re.fullmatch(r"[A-Za-z0-9_-]+", slug)):
        raise SystemExit("PackHub 需要服务根地址和有效的项目 slug")
    if parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in ("localhost", "127.0.0.1", "::1")):
        raise SystemExit("PackHub 上传必须使用 HTTPS（本机测试除外）")


def digest(path: Path) -> str:
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(chunk)
    return result.hexdigest()


def write_json(path: Path, body: dict) -> None:
    path.write_text(json.dumps(body, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def prepare_artifacts(search_dirs: list[Path], platforms: list[str] | None, version: str) -> list:
    plan = []
    for platform, suffixes in PLATFORM_FILES:
        if platforms and platform not in platforms:
            continue
        path = pick_artifact(search_dirs, suffixes)
        if path is None:
            if platforms:
                raise SystemExit(f"缺少 {platform} 安装包")
            continue
        if path.stat().st_size == 0 or "unsigned" in path.name.lower():
            raise SystemExit(f"安装包为空或未签名: {path}")
        if not re.search(r"(?<![0-9])" + re.escape(version) + r"(?![0-9.])", path.name):
            raise SystemExit(f"安装包文件名版本不匹配，期望 {version}: {path.name}")
        with path.open("rb") as stream:
            header = stream.read(8)
        if not {"linux": header == b"!<arch>\n", "windows": header[:2] == b"MZ", "android": header[:4] == b"PK\x03\x04"}[platform]:
            raise SystemExit(f"安装包格式无效: {path}")
        if platform == "linux":
            result = subprocess.run(["dpkg-deb", "--field", str(path), "Version", "Architecture"], check=True, capture_output=True, text=True)
            fields = dict(line.split(": ", 1) for line in result.stdout.splitlines())
            if fields.get("Version") != version or fields.get("Architecture") != "amd64":
                raise SystemExit(f"Debian 包内版本或架构不匹配: {path}")
        if platform != "android":
            signature = path.with_name(path.name + ".sig")
            if not signature.is_file() or not signature.read_text(encoding="utf-8").strip():
                raise SystemExit(f"缺少桌面更新签名: {signature}")
        plan.append((platform, path, {"platform": platform, "fileName": path.name,
                                      "sha256": digest(path), "size": path.stat().st_size}))
    if not plan:
        raise SystemExit("未找到可上传的安装包")
    return plan


def validate_manifest(path: Path, plan: list, version: str, public_base: str) -> None:
    body = json.loads(path.read_text(encoding="utf-8"))
    expected = {}
    for platform, artifact, item in plan:
        signature = "" if platform == "android" else artifact.with_name(artifact.name + ".sig").read_text(encoding="utf-8").strip()
        expected[UPDATER_PLATFORMS[platform]] = {"url": f"{public_base}/releases/{platform}/{item['fileName']}", "signature": signature}
    if body.get("version") != version or body.get("platforms") != expected:
        raise SystemExit(f"更新清单版本、平台、URL 或签名与本轮安装包不一致: {path}")


def validate_response(result: dict, item: dict, version: str, build: int | None, public_base: str) -> int:
    package, latest = result.get("package", {}), result.get("latestJson", {})
    resolved_build = package.get("build") if build is None else build
    if type(resolved_build) is not int or resolved_build < 1:
        raise ValueError("PackHub 未返回有效的 build")
    expected = {**item, "version": version, "build": resolved_build}
    if result.get("ok") is not True or any(package.get(key) != value for key, value in expected.items()):
        raise ValueError("上传回执的版本/build/平台/文件名/SHA256/大小与本地不一致")
    if latest.get("version") != version or latest.get("build") != resolved_build:
        raise ValueError("上传回执 latest.json 版本/build 不一致")
    release = latest.get("platforms", {}).get(item["platform"], {})
    if release.get("url") != f"{public_base}/releases/{item['platform']}/{item['fileName']}":
        raise ValueError("上传回执的公开下载地址不一致")
    return resolved_build


def check_receipts(receipts: Path, context: dict, build: int | None, plan: list,
                   public_base: str, manifest_only: bool) -> int | None:
    state = receipts / "release.json"
    if state.is_file():
        saved = json.loads(state.read_text(encoding="utf-8"))
        if any(saved.get(key) != value for key, value in context.items()):
            raise SystemExit(f"回执与本轮目标/产物不一致，请使用新的产物目录: {receipts}")
        if build is not None and saved.get("build") is not None and build != saved["build"]:
            raise SystemExit("--build 与本轮已锁定的 build 不一致")
        build = saved.get("build") or build
    for platform, _, item in plan:
        record = receipts / f"{platform}.json"
        if record.is_file():
            saved = json.loads(record.read_text(encoding="utf-8"))
            if saved.get("url") != context["url"] or saved.get("slug") != context["slug"]:
                raise SystemExit(f"回执目标不一致: {record}")
            build = validate_response(saved["response"], item, context["version"], build, public_base)
        elif (receipts / f"{platform}.unconfirmed.json").exists():
            raise SystemExit(f"上次 {platform} 上传结果不明；请先核查 PackHub，确认后再处理未确认记录: {receipts}")
        elif manifest_only:
            raise SystemExit(f"--manifest-only 需要本轮全部安装包的成功回执: {record}")
    return build


def verify_public(plan: list, public_base: str, version: str, build: int, manifest: Path | None,
                  manifest_url: str) -> None:
    with urllib.request.urlopen(f"{public_base}/latest.json", timeout=30) as response:
        latest = json.loads(response.read())
    if latest.get("version") != version or latest.get("build") != build:
        raise SystemExit("公开 latest.json 的版本/build 不一致")
    for platform, _, item in plan:
        entry = latest.get("platforms", {}).get(platform, {})
        if any(entry.get(field) != item[field] for field in ("fileName", "sha256", "size")):
            raise SystemExit(f"公开 latest.json 的 {platform} 文件信息不一致")
        url = f"{public_base}/releases/{platform}/{item['fileName']}"
        if entry.get("url") != url:
            raise SystemExit(f"公开 latest.json 的 {platform} 下载地址不一致")
        sha = hashlib.sha256()
        size = 0
        with urllib.request.urlopen(url, timeout=upload_timeout_sec()) as response:
            while chunk := response.read(1024 * 1024):
                sha.update(chunk)
                size += len(chunk)
        if sha.hexdigest() != item["sha256"] or size != item["size"]:
            raise SystemExit(f"公开下载 {platform} 的 SHA256/大小不一致；上传回执已保留，勿盲目重传")
        print(f"verified public {platform}: SHA256={sha.hexdigest()}", file=sys.stderr)
    if manifest is not None:
        with urllib.request.urlopen(manifest_url, timeout=30) as response:
            remote = json.loads(response.read())
        if remote != json.loads(manifest.read_text(encoding="utf-8")):
            raise SystemExit("公开 Tauri 更新清单与本轮上传清单不一致")


if __name__ == "__main__":
    raise SystemExit(main())
