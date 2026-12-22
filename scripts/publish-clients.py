#!/usr/bin/env python3
"""Build and inspect one Tie client batch locally before publishing to PackHub."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parent.parent
DESKTOP = ("linux", "windows")


def run(command: list[str], *, root: Path, capture: bool = False, env: dict | None = None) -> str:
    result = subprocess.run(command, cwd=root, check=True, env=env, text=True,
                            stdout=subprocess.PIPE if capture else None)
    return result.stdout.strip() if capture else ""


def digest(path: Path) -> str:
    sha = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(chunk)
    return sha.hexdigest()


def bundled_app_digest(path: Path, platform: str) -> str:
    # Tauri patches this one marker while bundling, then restores the build binary.
    binary = path.read_bytes()
    marker = b"__TAURI_BUNDLE_TYPE_VAR_UNK"
    if binary.count(marker) != 1:
        raise ValueError("主程序缺少唯一的 Tauri 打包标记，无法核验安装包内容")
    bundled = b"__TAURI_BUNDLE_TYPE_VAR_" + (b"DEB" if platform == "linux" else b"NSS")
    return hashlib.sha256(binary.replace(marker, bundled, 1)).hexdigest()


def source_version(root: Path) -> str:
    version = json.loads((root / "package.json").read_text())["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("客户端发布需要稳定的三段数字版本号")
    for relative in ("src-tauri/tauri.conf.json", "backend/package.json", "packages/tie-mcp/package.json"):
        if json.loads((root / relative).read_text())["version"] != version:
            raise ValueError(f"{relative} 与 package.json 版本不一致，请先 npm run version:prepare -- <版本>")
    for relative in ("package-lock.json", "backend/package-lock.json"):
        lock = json.loads((root / relative).read_text())
        if lock["version"] != version or lock["packages"][""]["version"] != version:
            raise ValueError(f"{relative} 与 package.json 版本不一致")
    cargo = (root / "src-tauri/Cargo.toml").read_text()
    package = cargo.split("[package]", 1)[1].split("\n[", 1)[0]
    if re.search(r'^version\s*=\s*"([^"]+)"', package, re.M).group(1) != version:
        raise ValueError("Cargo.toml 与 package.json 版本不一致")
    lock = (root / "src-tauri/Cargo.lock").read_text()
    if re.search(r'^name = "tie"\nversion = "([^"]+)"', lock, re.M).group(1) != version:
        raise ValueError("Cargo.lock 与 package.json 版本不一致")
    return version


def executable_arch(path: Path, platform: str) -> None:
    with path.open("rb") as stream:
        header = stream.read(64)
        if len(header) < 64:
            raise ValueError(f"{path.name} 不是完整的可执行文件")
        if platform == "linux":
            valid = header[:6] == b"\x7fELF\x02\x01" and struct.unpack_from("<H", header, 18)[0] == 62
        else:
            valid = header[:2] == b"MZ"
            if valid:
                stream.seek(struct.unpack_from("<I", header, 60)[0])
                pe = stream.read(6)
                valid = pe[:4] == b"PE\x00\x00" and pe[4:] == b"\x64\x86"
    if not valid:
        raise ValueError(f"{path.name} 不是 {platform} x86_64 可执行文件")


def verify_package(path: Path, platform: str, version: str, expected: dict[str, str], *, root: Path) -> None:
    """Inspect the actual archive and match its binaries to this build, including the CLI."""
    with tempfile.TemporaryDirectory(prefix="tie-package-check-") as temporary:
        unpacked = Path(temporary)
        if platform == "linux":
            fields = run(["dpkg-deb", "--field", str(path), "Package", "Version", "Architecture"], root=root, capture=True)
            metadata = dict(line.split(": ", 1) for line in fields.splitlines())
            if metadata != {"Package": "tie", "Version": version, "Architecture": "amd64"}:
                raise ValueError(f"Debian 包元数据不匹配：{metadata}")
            run(["dpkg-deb", "--extract", str(path), str(unpacked)], root=root)
        else:
            # NSIS uses a 32-bit installer stub even when both bundled executables are x64.
            seven_zip = shutil.which("7z") or shutil.which("7zz")
            if not seven_zip and sys.platform == "win32":
                candidate = Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "7-Zip/7z.exe"
                if candidate.is_file():
                    seven_zip = str(candidate)
            if not seven_zip:
                raise ValueError("安装包验收需要 7-Zip（7z 或 7zz）")
            run([seven_zip, "x", "-y", f"-o{unpacked}", str(path)], root=root, capture=True)
        for name, sha in expected.items():
            matches = [entry for entry in unpacked.rglob(name) if entry.is_file()]
            if len(matches) != 1 or digest(matches[0]) != sha:
                raise ValueError(f"安装包中的 {name} 缺失、重复或不是本轮构建产物")
            executable_arch(matches[0], platform)
        skill = [entry for entry in unpacked.rglob("SKILL.md") if entry.parent.name == "tie-mcp"]
        if len(skill) != 1 or digest(skill[0]) != digest(root / "packages/tie-mcp/SKILL.md"):
            raise ValueError("安装包缺少本轮 Tie MCP Skill 模板")
    signature = path.with_name(path.name + ".sig")
    if not signature.is_file() or not signature.read_text().strip():
        raise ValueError(f"缺少 Tauri 更新签名：{signature.name}")


def build_platform(platform: str, version: str, destination: Path, *, root: Path) -> dict:
    metadata = json.loads(run(["cargo", "metadata", "--no-deps", "--format-version", "1", "--manifest-path",
                               str(root / "src-tauri/Cargo.toml")], root=root, capture=True))
    target_directory = Path(metadata["target_directory"])
    if platform == "linux":
        command = ["node", "scripts/tauri-build.mjs", "--bundles", "deb"]
        binary_root = target_directory / (os.environ.get("CARGO_BUILD_TARGET") or "") / "release"
        suffix, folder, names = ".deb", "deb", ("tie", "tie-cli")
    else:
        command = ["node", "scripts/tauri-build.mjs", "--target", "x86_64-pc-windows-msvc", "--bundles", "nsis"]
        binary_root = target_directory / "x86_64-pc-windows-msvc/release"
        suffix, folder, names = ".exe", "nsis", ("tie.exe", "tie-cli.exe")
    run(command, root=root)
    candidates = [path for path in (binary_root / "bundle" / folder).glob(f"*{suffix}")
                  if re.search(r"(?<!\d)" + re.escape(version) + r"(?![\d.])", path.name)]
    if len(candidates) != 1:
        raise ValueError(f"{platform} 本轮版本安装包数量为 {len(candidates)}，不能猜测选择")
    expected = {names[0]: bundled_app_digest(binary_root / names[0], platform),
                names[1]: digest(binary_root / names[1])}
    package = candidates[0]
    verify_package(package, platform, version, expected, root=root)
    copied = destination / package.name
    shutil.copy2(package, copied)
    shutil.copy2(package.with_name(package.name + ".sig"), copied.with_name(copied.name + ".sig"))
    return {"file": copied.name, "sha256": digest(copied), "size": copied.stat().st_size, "binaries": expected}


def parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(description="本机构建、验收并发布 Tie Linux/Windows 客户端到 PackHub")
    result.add_argument("--platform", choices=["all", *DESKTOP], default="all")
    result.add_argument("--version", help="必须与源码版本一致；先用 version:prepare 更新源码版本")
    result.add_argument("--build", type=int, help="PackHub build；省略时由首包分配，后续平台复用")
    mode = result.add_mutually_exclusive_group()
    mode.add_argument("--build-only", action="store_true", help="构建并解包核验，不上传")
    mode.add_argument("--skip-build", action="store_true", help="重新核验并发布上次构建的同一批产物")
    result.add_argument("--artifacts", type=Path, help="--skip-build 使用的批次目录，默认最近一次成功构建")
    result.add_argument("--notes")
    result.add_argument("--notes-file", type=Path)
    result.add_argument("--dry-run", action="store_true", help="只显示计划，不构建、不联网、不写文件")
    return result


def publish(args: argparse.Namespace, *, root: Path = ROOT) -> dict:
    version = source_version(root)
    if args.version and args.version != version:
        raise ValueError("发布版本必须与源码及包内版本一致，请先 npm run version:prepare -- " + args.version)
    if args.build is not None and args.build < 1:
        raise ValueError("build 必须是正整数")
    if args.notes and args.notes_file:
        raise ValueError("--notes 和 --notes-file 只能选一个")
    if args.artifacts and not args.skip_build:
        raise ValueError("--artifacts 必须与 --skip-build 一起使用")
    platforms = list(DESKTOP) if args.platform == "all" else [args.platform]
    if not args.dry_run and not args.skip_build and (sys.platform not in ("linux", "win32") or (sys.platform == "win32" and "linux" in platforms)):
        raise ValueError("双端构建请使用 Linux；Windows 本机使用 --platform windows")
    print(f"Tie {version}: {', '.join(platforms)}；{'仅构建验收' if args.build_only else '验收后发布 PackHub'}", flush=True)
    if args.dry_run:
        print("DRY RUN：不构建、不联网、不写文件；版本在构建前确定，多平台使用同一版本/build。")
        return {"version": version, "platforms": platforms, "dryRun": True}
    latest = root / "release/client-build.json"
    if args.skip_build:
        directory = args.artifacts.resolve() if args.artifacts else Path(json.loads(latest.read_text())["directory"])
        record = json.loads((directory / "build.json").read_text())
        if record["version"] != version or set(record["platforms"]) != set(platforms):
            raise ValueError("构建记录的版本或平台与本次发布不一致，请指定原版本/平台或重新构建")
        for platform, item in record["platforms"].items():
            package = directory / item["file"]
            if digest(package) != item["sha256"]:
                raise ValueError(f"{package.name} 自构建验收后已改变")
            verify_package(package, platform, version, item["binaries"], root=root)
    else:
        directory = root / "release/clients" / (version + "-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ"))
        directory.mkdir(parents=True)
        record = {"version": version, "directory": str(directory), "platforms": {}}
        for platform in platforms:
            record["platforms"][platform] = build_platform(platform, version, directory, root=root)
        (directory / "build.json").write_text(json.dumps(record, ensure_ascii=False, indent=2) + "\n")
        latest.write_text(json.dumps(record, ensure_ascii=False, indent=2) + "\n")
    print(f"全部安装包内容验收通过：{directory}", flush=True)
    if not args.build_only:
        command = [sys.executable, str(root / "scripts/publish-packhub-release.py"), str(directory), "--version", version]
        for platform in platforms:
            command += ["--platform", platform]
        if args.build is not None:
            command += ["--build", str(args.build)]
        notes = args.notes_file.read_text(encoding="utf-8") if args.notes_file else args.notes
        if notes:
            command += ["--notes", notes]
        run(command, root=root)
    return record


if __name__ == "__main__":
    try:
        publish(parser().parse_args())
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        print(f"客户端构建/发布失败：{error}", file=sys.stderr)
        sys.exit(1)
