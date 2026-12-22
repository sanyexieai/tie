# 本机构建与发布客户端

入口是 `scripts/publish-clients.py`，`npm run release` 与 `npm run publish:clients` 均调用它。默认构建 Linux DEB 和 Windows x64 NSIS，全部核验通过后上传 PackHub；Android、后台及 GitHub Release 不包含在默认范围内。

公共更新清单已包含 Android 时，跨版本发布需先准备同版本三端安装包，按 [Android 与公共更新清单](../RELEASE.md#android-与公共更新清单) 合并发布。默认桌面入口仍可构建和验收，但不能以缺少 Android 的新清单覆盖线上清单。

流程不依赖 Git 提交、tag 或 CI。GitHub `release.yml` 保留为 `workflow_dispatch` 手动备用，使用时须预先创建并推送远端 tag，所有 job 按输入的 tag 检出源码；推送 tag 本身不触发自动发布。运行与发布验收清单见 [RELEASE.md](../RELEASE.md)。

## 准备版本

```bash
npm run version:prepare -- patch
# 或明确指定稳定版本
npm run version:prepare -- 1.0.78
```

还支持 `minor`、`major` 和只显示改动的 `--dry-run`。该命令只同步以下八个文件中的项目版本，不构建、不提交、不打 tag、不推送，也不修改 `CHANGELOG.md` 或上传安装包：

- `package.json` 与 `package-lock.json`
- `src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 与 `src-tauri/Cargo.lock`
- `backend/package.json` 与 `backend/package-lock.json`
- `packages/tie-mcp/package.json`

显式版本可以等于当前 `package.json` 版本，用于修复八份元数据之间的漂移；无须为对齐文件额外升级版本。`npm run version:prepare -- <当前版本> --dry-run` 可先检查计划。

发布使用当前源码的稳定三段语义版本，包内版本、PackHub 版本及 Tauri manifest 必须相同。发布参数 `--version` 只能与源码一致，不能替代版本准备，也不会改写已有二进制。Tie 保留 Tauri 更新签名，不采用 Electron 的内部时间序号版本。更新说明单独编辑 `CHANGELOG.md`，并通过 `--notes` 或 `--notes-file` 提供。

PackHub build 可显式通过 `--build` 指定；省略时由首包成功回执分配，后续平台及同批次恢复复用该 build。不要将同一版的两个平台各自当作独立自动发布批次。

## 构建环境

先安装项目依赖与现有 Node / Rust / Tauri 工具链，使用 Python 3 执行发布器。

Linux x64 可构建默认双端：Linux 需要 GTK、WebKitGTK、libsoup 等开发库；DEB 解包检查使用 `dpkg-deb`。Windows 交叉构建的目标为 `x86_64-pc-windows-msvc`，构建脚本使用 `cargo-xwin`、`clang`、`lld-link`、`llvm-rc` 和 `makensis`；Windows 安装包解包检查需要 `7z` 或 `7zz`。Wine 仅用于可选运行检查，不是此构建路线的依赖。交叉构建生成 NSIS，MSI 仍需 Windows 原生构建。

用户级交叉工具默认位于 `~/.local/share/tie-cross`，可用 `TIE_WINDOWS_TOOLCHAIN_DIR` 指定其他目录；SDK 缓存默认 `~/.cache/tie-xwin`，可用 `XWIN_CACHE_DIR` 覆盖。构建脚本也会查找系统 LLVM 目录中的工具。

Windows x64 本机可使用 `--platform windows`，准备原生 Rust MSVC / Windows SDK、Tauri 依赖和 7-Zip。Windows 本机不构建 Linux DEB。远程 Windows 机器可执行同一单端入口，再传回完整批次；本入口不自动部署或同步远程构建机。

Linux 构建基线应覆盖承诺支持的运行系统。本轮开发机为 Ubuntu 24.04.5，原 CI 为 Ubuntu 22.04；本机产物不能仅凭构建成功就宣称兼容 22.04。若需要支持旧发行版，应在最低目标版本的本机或容器中构建并实测 glibc / WebKitGTK 兼容性。

构建时读取 `TAURI_SIGNING_PRIVATE_KEY`；未设置时读取 `TAURI_SIGNING_PRIVATE_KEY_PATH`，默认 `~/.tauri/tie.key`，密码来自 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。复用现有私钥并保持与客户端公钥一致，不因更换构建机重新生成更新密钥。

## 分阶段操作

```bash
# 仅显示版本和平台计划；不构建、不联网、不写文件
npm run release -- --dry-run

# 构建并核验 Linux DEB + Windows NSIS，不上传
npm run build:clients

# 完成设备安装/运行验收后，重新核验并上传同一批包
npm run release -- --skip-build --notes-file release-notes.md
```

也可一次完成构建、核验和上传：

```bash
npm run publish:clients -- --notes-file release-notes.md
```

| 参数 | 含义 |
| --- | --- |
| `--platform all\|linux\|windows` | 默认 `all`；选择整批构建和发布的平台 |
| `--build-only` | 构建并核验，不上传；`build:clients` 已包含此参数 |
| `--skip-build` | 读取最近成功构建批次，重新核验后发布，不重新构建 |
| `--artifacts <目录>` | 与 `--skip-build` 配合指定批次目录 |
| `--dry-run` | 只显示计划，不构建、不联网、不写文件；不代表已有包已通过检查 |
| `--version <x.y.z>` | 校验发布版本与当前源码相同 |
| `--build <正整数>` | 指定 PackHub build；省略时首包分配 |
| `--notes` / `--notes-file` | 发布说明，二选一；说明文件使用 UTF-8 |

单平台例子：

```bash
npm run build:clients -- --platform linux
npm run release -- --skip-build --platform linux --notes-file release-notes.md
```

恢复时选择的平台必须与构建记录完全相同；构建了双端的批次不能用单端参数补发。上传器会按回执跳过已经确认的平台。

## 批次与实包检查

每次构建使用独立归档目录：

```text
release/clients/<版本>-<UTC时间>/
  <Linux安装包>.deb
  <Linux安装包>.deb.sig
  <Windows安装包>.exe
  <Windows安装包>.exe.sig
  build.json
  .packhub-receipts/       # 正式上传后产生
```

`build.json` 保存版本、批次目录、各平台文件名、SHA-256、大小及包内 Tie / `tie-cli` 二进制摘要；只有全部所选平台完成后，才写入 `release/client-build.json` 作为最近成功批次记录。中途失败留下的部分产物不作为成功批次使用。

验收会解开实际安装包，检查 Linux 包名、版本及 amd64 架构，核对包内主程序和 Rust CLI 的 x86_64 架构、数量及哈希，并确认 MCP Skill 模板与当前源码一致。桌面包必须带非空 `.sig`。`--skip-build` 会再次核对归档包哈希与包内容；当前源码版本或 Skill 模板已经改变时，应重新构建。

Tauri 打包时会将主程序中唯一的 `__TAURI_BUNDLE_TYPE_VAR_UNK` 标记改为 DEB 的 `__TAURI_BUNDLE_TYPE_VAR_DEB` 或 NSIS 的 `__TAURI_BUNDLE_TYPE_VAR_NSS`，再恢复构建目录里的原程序。主程序的预期哈希只按这一次固定替换计算，并与解包文件严格比较；标记缺失或不唯一时停止。`tie-cli` 不做任何归一化，始终比较原始字节的 SHA-256。

这些检查没有运行目标设备上的安装向导或升级流程，也不能用“存在 `.sig`”替代独立签名验证。具体运行验收与未执行项目应写入本批报告。

## 上传、清单与公开验收

发布器调用 `scripts/publish-packhub-release.py` 上传同一批包。沿用项目 `.env` / `packhub.env` 或已有环境中的 `PACKHUB_UPLOAD_KEY`，可配置 `PACKHUB_URL`、`PACKHUB_SLUG` 等目标参数。凭据文件不提交，密钥不写入命令示例、构建产物、回执或知识库。

上传步骤如下：

1. 检查全部所选包、签名、版本、Tauri manifest 与历史回执是否属于同一目标和批次。
   上传首包前读取线上 Tauri 清单，确认合并结果保留所有已有平台；跨版本必须提供这些平台的新包。同版本补发可合并已有条目。读取失败或格式无效时停止，只有 HTTP 404 视为首次发布。
2. 逐包上传，核对版本/build、平台、文件名、大小、SHA-256、公开 URL 和 `latest.json` 回执。首包分配 build 后固定复用。
3. 全部所选平台成功后，发布 `site/tauri-latest.json`，其中版本、URL 和签名对应本批产物。不同版本的旧平台 URL 不并入新版本清单。
4. 读取公开 `latest.json`，完整下载本批安装包，比较 SHA-256 和大小；再读取公开 Tauri manifest，与上传内容完整比较。
5. 以上全部通过后写入 `.packhub-receipts/verified.json`，发布器才报告成功。

PackHub 自己的 `latest.json` 随逐包上传刷新，接口不提供多平台原子事务。若第二个平台失败，第一个可能已经公开；此时不会提前切换脚本管理的 Tauri 更新清单。切换清单前再次检查平台完整性。不能将旧包标为新版本，也不能清掉 Android 等已有平台。`--replace-manifest` 不绕过此检查；`--skip-manifest` 保留公共清单，应用内仍按原清单检查更新。

## 失败与恢复

回执默认位于批次目录的 `.packhub-receipts/`：`release.json` 固定本轮目标、产物与 build；各平台保存成功回执；`*.unconfirmed.json` 表示上传结果尚未确认；`manifest.json` 记录清单上传结果。

确认成功的平台不会重复上传。若出现未知结果，脚本停止；先核查 PackHub 实际状态和原始回执，再处理本批次。不能通过删除未确认记录、换目录或新分配 build 来盲目重传。

已确认包上传或清单上传中断后，保持原源码版本、产物、平台与说明，重新执行：

```bash
npm run release -- --skip-build --artifacts <原批次目录> --notes-file release-notes.md
```

如果仅需恢复清单，底层上传器提供 `--manifest-only`，要求本批全部安装包已有成功回执；通常使用上面的入口即可。公开下载校验失败时同样保留回执并调查，不需要重新构建。

本文描述接口与验收要求，不作为某个版本已完成 Windows 实机运行或正式发布的证明。每次发布以该批实际日志、签名验证、回执和公开下载结果为准。
