# Tie 客户端发布与验收

默认流程为：确定源码版本 → 本机构建 Linux DEB / Windows x64 NSIS → 核验整批安装包 → 上传 PackHub → 更新 Tauri 清单 → 完整下载公开文件并核对。Git 提交、tag、GitHub Actions 和 GitHub Release 不作为默认发布前置条件。详细参数和恢复方式见 [客户端发布说明](docs/publish-clients.md)。

## 常用命令

```bash
# 先更新版本；只修改版本文件，不提交、打 tag 或推送
npm run version:prepare -- patch
# 也可使用明确的稳定版本：npm run version:prepare -- 1.0.78

# 检查发布计划，不构建、不联网、不写文件
npm run release -- --dry-run

# 构建并核验，便于先完成安装和运行验收
npm run build:clients

# 发布刚才核验的同一批安装包
npm run release -- --skip-build --notes-file release-notes.md
```

`npm run release` 与 `npm run publish:clients` 均调用 `scripts/publish-clients.py`。不带 `--skip-build` 时会构建、核验并上传；`--platform all|linux|windows` 默认 `all`。`--artifacts <目录>` 与 `--skip-build` 配合指定批次，省略时使用最近成功构建记录。Android 与后台需要独立、明确的发布操作，不包含在默认桌面发布中。

公共更新清单已包含 Android 时，发布新版本必须一起准备该版本的 Android 包。仅桌面构建仍可使用 `build:clients`；切换公共更新清单前按下文「Android 与公共更新清单」汇总三端产物。发布器会在上传首包前拒绝删除线上已有平台，不能用旧 APK 填充新版本清单。

每批产物保存在 `release/clients/<版本>-<时间>/`，包含安装包、`.sig` 和 `build.json`；`release/client-build.json` 指向最近成功构建。源码版本、包内版本、发布元数据与 Tauri 清单必须一致，保持稳定三段语义版本。`--version` 只校验已有源码版本，不修改包体。PackHub build 由首包成功回执确定，后续平台及恢复操作复用同一编号。

若八份源码版本元数据发生漂移，可以向 `version:prepare` 显式传入当前版本，重新对齐文件而不升级版本；`--dry-run` 可先显示计划。

## 构建环境与签名

Linux 双端构建需要项目既有 Node / Rust / Tauri 环境、Python 3、Linux GTK/WebKitGTK 开发库、`dpkg-deb` 和 7-Zip。Windows 交叉构建使用 `cargo-xwin`、`clang`、`lld-link`、`llvm-rc`、NSIS；Wine 仅用于可选运行检查，不是交叉构建依赖。具体配置见 [客户端发布说明](docs/publish-clients.md)。Windows 本机可使用 `--platform windows` 原生构建。

构建脚本读取 `TAURI_SIGNING_PRIVATE_KEY`；也可设置 `TAURI_SIGNING_PRIVATE_KEY_PATH`，默认读取 `~/.tauri/tie.key`。私钥密码通过 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 提供。继续使用与 `src-tauri/tauri.conf.json` 公钥对应的现有更新私钥，不因切换构建流程重新生成。签名私钥、密码和 PackHub 上传密钥不得提交、打入安装包或写入发布记录。

上传前检查安装包内容与 `.sig`，发布时核对 manifest 内的签名和包地址。正式发布验收还应验证签名有效性；文件存在不等于密码学验签通过。Linux 应在承诺支持的系统库基线上构建：本轮开发机为 Ubuntu 24.04.5，不能据此承诺生成的包兼容原 CI 使用的 Ubuntu 22.04；需要支持旧发行版时，应在最低目标版本的本机或容器构建并实测。

## 发布前检查

- [ ] `CHANGELOG.md` 与本版说明准确，已明确发布平台和不包含的服务；版本准备不会自动改动更新说明
- [ ] `npm run check`、`npm test`、`npm run test:backend` 通过
- [ ] `npm run build && npm run test:e2e` 通过
- [ ] 与改动有关的 Rust 测试和 `cargo check --manifest-path src-tauri/Cargo.toml` 通过
- [ ] `npm run test:release` 通过
- [ ] `npm run build:clients` 完成全部所选平台；批次中包、签名和 `build.json` 齐全
- [ ] 包内 Tie 与 `tie-cli` 的架构、哈希及 MCP Skill 模板符合本轮构建记录
- [ ] 源码、包内和发布版本一致，Tauri 签名独立核验通过
- [ ] 新版公共更新清单覆盖线上已有平台；Android APK 包内版本、签名连续性与实际下载地址已核对
- [ ] 已记录目标设备上的安装、启动和升级验收结果；未执行的项目明确列出

自动实包检查的范围见 [客户端发布说明](docs/publish-clients.md)。编译、解包检查或交叉构建成功，都不能替代 Windows 实机运行及安装升级验收。

## 桌面端运行验收

- [ ] 首次启动：默认工作区与欢迎页正常
- [ ] 本地目录：新建、保存、历史与回收站正常
- [ ] 图片附件粘贴后重启仍能显示
- [ ] 导出 Markdown：无附件 `.md`，有附件时同时保留 `assets/`
- [ ] 本地与服务器同步、冲突提示和处理正常
- [ ] 本版涉及的 MCP 接入或 CLI 功能可在安装包环境中使用
- [ ] Windows 自定义目录（含中文、空格）：自动更新覆盖原目录，快捷方式仍指向新版本
- [ ] Windows 旧版 `/P /UPDATE`：先选择已有目录；取消不卸载、不复制；新客户端带当前目录标记时不再询问

Windows 更新清单使用 NSIS `.exe`。客户端从运行中的可执行文件读取安装目录，传入 `/TIE_CURRENT_INSTALL`，并将 `/D=<当前目录>` 作为最后的安装参数。无法确定当前目录时，不启用自动安装。旧客户端缺少此标记时，新 NSIS 包要求选择已有 `tie.exe` 目录；取消即退出安装。不要将自动更新清单改为 MSI，除非同时实现其目录参数。

## 发布完成判据

- [ ] 所选平台的上传回执全部确认，使用同一版本/build
- [ ] `site/tauri-latest.json` 在所有包确认后更新，版本、说明、URL、签名与本批一致
- [ ] 公开 `latest.json` 的版本/build、文件名、大小和 SHA-256 与回执一致
- [ ] 所选公开安装包完整下载后，大小及 SHA-256 与本地一致
- [ ] 公开 Tauri 清单与本轮上传内容一致，保存 `.packhub-receipts/verified.json`
- [ ] 发布报告区分源码测试、实包检查、设备运行和公开下载验证，注明未执行项

PackHub 的逐包上传会刷新自己的 `latest.json`，不具备多平台原子事务。第二个平台失败时，前一平台可能已公开；发布脚本仅在全部所选包确认后更新客户端 Tauri 清单。上传结果不明时停止，先核查服务端和回执，再恢复原批次，不盲目重传或重新定号。

## Android 与公共更新清单

Android 沿用 `npm run tauri:android:build` 等本机脚本。未签名 APK 不能直接安装；`npm run android:debug -- --install-only` 使用 debug.keystore 的调试签名，不能替代正式发布签名。正式发布应保留已有 keystore 的签名连续性，并核对版本、ABI、签名和设备安装结果。

Android 实包验收必须覆盖全新应用数据下的新建页面、编辑保存、返回列表及重启重开；不能只验证欢迎页能显示。设备标识初始化等原生操作可能被系统安全策略拒绝，即使浏览器测试和编译全部通过也会使本地保存失败。本版还应在独立测试设备或模拟器中模拟工作区不可写，确认返回前保留草稿、恢复写入后能重试，并检查原生日志；不得在用户工作区注入故障。

Android 通过 WebView 读取更新清单，验收要覆盖旧版实际检查更新及跨域访问；仅用命令行拿到 HTTP 200 不足以证明可用。不能依赖 GitHub 备用源来弥补 PackHub 清单缺少 Android 条目。

同版本补发 Android 时，将已签名且按版本命名的 APK 放入独立目录，复用桌面版的版本和 build。底层上传器会保留同版本的桌面条目，补入 Android，旧 Android 客户端继续使用原更新地址：

```bash
npm run packhub:publish -- <Android产物目录> --platform android --version <源码版本> --build <已发布编号> --notes '本版更新说明'
```

跨版本发布时，先用 `build:clients` 核验桌面包，并独立完成 Android 正式签名和验收；将同版本的 DEB、EXE、对应 `.sig` 与 APK 复制到一个新的发布目录，再统一上传：

```bash
npm run packhub:publish -- <三端产物目录> --platform linux --platform windows --platform android --version <源码版本> --notes '本版更新说明'
```

底层上传器不负责 Android 编译、签名和设备验收。`--skip-manifest` 只上传包并保留现有公共清单，不能让应用内检查发现新 Android 版本；只在明确暂不切换更新清单时使用。`--replace-manifest` 同样不能删除线上已有平台。读取线上清单失败时发布会停止，只有 HTTP 404 视为首次发布。

## GitHub 手动备用流程

`.github/workflows/release.yml` 仅由 `workflow_dispatch` 手动触发。先将已提交的发布源码创建并推送为远端 tag，再在手动运行时填写这个已存在的 `tag`；所有 job 的 checkout 都使用 `inputs.tag`，不会用默认分支代替。默认本地发布与 `version:prepare` 均不会创建该 tag，推送 `v*` tag 本身也不触发工作流。

该备用流程在 Ubuntu 22.04 构建 DEB / RPM，在 Windows 构建 x64 NSIS（不发布 MSI），再发布 GitHub Release 与 PackHub。Windows 产物从 `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/` 收集；需要 Android 时显式开启 `include_android`。

备用流程使用以下仓库 Secrets；默认本机流程使用本地环境和私有配置：

| Secret | 用途 |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | 与客户端公钥对应的现有 updater 私钥 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | updater 私钥密码，无密码时留空 |
| `PACKHUB_UPLOAD_KEY` | 当前项目上传密钥 |
| `ANDROID_KEY_BASE64` | 可选 Android release keystore 的 base64 |
| `ANDROID_KEY_ALIAS` | Android 密钥别名 |
| `ANDROID_KEY_PASSWORD` | Android keystore/key 密码 |

普通 `ci.yml` 的 push / PR 检查继续运行。选择备用发布流程时，应避免与本地同时上传同一版本；完成判据仍按上面的安装包、签名、回执和公开下载验收执行。

## 验证记录边界

本文描述发布流程和应执行的验收，不表示当前工作区已完成全部平台构建或正式发布。每次操作的结果以该批产物、测试日志、回执和实际验收报告为准。
