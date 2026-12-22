# Tie

Tie 是一个本地优先的知识编辑器原型：用页面树组织内容，以 Markdown 保存页面，并为后续的标签、链接、图谱与多存储 Provider 预留边界。

## 界面预览

### 写作与页面树

Typora 风格编辑区、侧栏页面树，以及右侧大纲 / 链接 / 局部图谱：

![Tie 写作界面：页面树、Markdown 编辑区与右侧大纲](docs/screenshot-editor.png)

### 设置与多存储源

外观主题、应用更新、本地目录 / S3 等存储源管理：

![Tie 设置：主题、应用更新与存储源](docs/screenshot-settings.png)

### 全局知识图谱

从侧栏进入图谱视图，按页面、标签与链接关系浏览全工作区：

![Tie 全局知识图谱](docs/screenshot-graph.png)

## 当前完成的纵向切片

- Notion 风格的无限层级页面树。
- 页面树的展开/收起状态会按工作区保存在本地偏好中；新建或拖入子页面时，其父页面会自动展开。
- 从搜索、链接、图谱、收藏或最近打开进入深层页面时，侧栏会自动展开该页面的祖先路径。
- 页面树支持键盘：Enter / Space 打开页面，→ 展开子页面，← 收起子页面，↑/↓ 在可见页面间移动焦点，Home/End 跳到首尾页面。
- 工作区名称可在左侧顶部重命名，仅影响 Tie 内的显示与配置，不会改动实际存储目录。
- 页面可设置图标；图标会持久化到 Markdown Frontmatter，并同步显示在页面树和编辑区。
- 可复制页面正文与标签，副本会插入原页面之后并保留同一父级和存储源；页面树中的子树不会被隐式复制。
- 新建顶层页面、在当前页创建子页面、拖拽调整层级；子页面会在父页面正文中自动生成可点击的标题链接，改名后自动同步；删除页面及其子树会进入回收站，可随时恢复。
- 恢复页面时会一并恢复已删除的祖先链；若原父级已被外部操作彻底移除，则页面会安全恢复为顶层页，避免成为不可见孤儿页面。
- 基于 Tiptap 的 Typora 风格写作区：编辑区默认无固定工具栏；标题、列表、任务、引用、链接、代码块和表格均可自动保存为 Markdown。离开编辑器或应用进入后台时会立即触发一次保存兜底。输入 `/` 可搜索并插入写作块、创建子页面或关联知识库页面。
- 代码块在富文本写作模式下使用常见语言语法高亮，切换源码模式或保存后仍是普通 fenced Markdown 代码块。
- 写作区支持通过 `/图片` 插入图片 URL 或 data URL，通过 `/上传图片` 选择本地图片，或直接粘贴、拖入图片；已连接存储源（本地/SMB/S3/后台/backend-s3）会保存为 `tie://asset/` 附件，浏览器演示模式仍使用 data URL。
- Typora 式编辑细节：点击正文底部留白会定位到新的空行；支持 Markdown 源码模式与 `Ctrl/Cmd + /` 切换。
- Markdown 源码模式的开关状态会按工作区保存，重新打开后保持上次选择。
- 底部拼写检查开关会按工作区保存，并同时应用于富文本和源码模式。
- 大纲与局部图谱的正文标题导航同时支持富文本与 Markdown 源码模式。
- 支持页面内查找与替换：`Ctrl/Cmd + F` 打开查找栏，Enter / Shift + Enter 在当前页面内跳转匹配项；“全部替换”只修改当前页面正文，源码模式同样可用。
- 支持专注模式：从底部状态栏切换，或使用 `Ctrl/Cmd + Shift + Enter` 隐藏左右侧栏专心写作。
- `Ctrl/Cmd + K` 命令面板可搜索页面，并快速执行新建子页、收藏、查找、源码模式、版本历史、专注模式、标签和知识图谱等操作。
- 右侧大纲与页面元数据。
- 移动端通过底部“关系”入口以抽屉形式查看大纲、属性、链接与局部图谱，保留后续移动端扩展空间。
- 基于稳定页面链接的出站链接与反向链接面板。
- 右侧“链接到”面板可移除普通页面链接；由父子关系自动维护的链接会标记为“子页面”，不可在这里删除。
- 右侧链接面板会列出正文中出现、但尚未建立页面链接的其他页面标题，帮助发现潜在知识关联。
- 未链接提及可直接在右侧面板转换为稳定页面链接；关联完成后会立即反映到反向链接与知识图谱。
- 全局搜索：按标题、标签与正文检索页面，支持 `Ctrl/Cmd + Shift + F` 快捷打开。
- 全局标签视图：浏览标签、查看标签关联页面，并可从页面顶部标签直接进入筛选。
- 可在标签视图重命名标签，并按当前存储源筛选决定仅更新单一来源或全工作区的关联页面。
- “智能提取”会根据标题、正文、已有标签与工作区标签给出本地候选标签；可逐个添加或一键全部采纳。
- 手动输入标签时会即时列出工作区内的同名候选，帮助复用既有标签；仍可按回车创建新标签。
- 当前页面的多类型局部知识图谱：标题页、标签和正文内容抽象使用不同节点样式；图中区分入链、出链、标签与内容关系，标题页节点可直接打开。
- 局部图谱中标题页节点可打开页面，标签节点可直接进入对应标签视图，正文内容抽象节点可定位到对应标题。
- 全局知识图谱：从左侧“图谱”进入，汇总全工作区的标题页、标签、内容抽象及其关系。
- 浏览器开发模式使用 `localStorage` 演示持久化；Tauri 桌面模式将页面保存为真实 Markdown 文件。
- 桌面端存储：**本地目录 / SMB 工作副本**，以及至多一台 **自定义后台**（服务端可选磁盘或 S3 落盘）。独立直连 S3 不再提供添加入口，存量只读。同步语义见 [`docs/sync.md`](docs/sync.md)：**用户只感知保存**。和后台对齐由已登录用户的同步进程 `tie sync` 完成。本机或 SMB 上的多份目录仍可由桌面端用 Git 对齐，那不是同步进程的对端。安装包不自带 Git。
- 页面迁移到其他存储源时，会将其整个子页面树、Markdown 文件及每页历史版本一并迁移；稳定页面 ID 与跨来源链接保持不变。
- 存储源可设置显示名称，方便区分多个同名目录；名称只保存在 Tie 配置中，不会修改实际文件路径或 SMB 共享名称。
- 侧栏存储源会分别显示正常页面与回收站页面数量；只要回收站仍有页面，该来源仍会受到安全断开保护。
- 存储源区提供「同步并载入」：冲掉离线队列、同步远程源，并从磁盘重新读取本地/SMB；适用于外部编辑器、挂载目录或同步工具改过文件之后。该操作会重新载入内存中的页面树，不会主动写入本地文件。
- 「同步并载入」会检测本地目录与 SMB 挂载是否可访问；不可访问来源会在侧栏用红点标示，恢复挂载后再同步并载入即可恢复。
- 可将现有 `.md` 文件导入当前选中的存储源；原文件保持不变，Tie 会在目标源创建带 Frontmatter 的新页面文件。同批导入原本由 Tie 管理的页面时，会保留父子关系并重写批内页面链接。
- 桌面端支持「从文件打开」：选择本地 `.md` / `.markdown` 后直接打开为页面。若文件已在某存储源目录下则复用该源；否则会以文件所在目录（或向上找到的含 `pages/` 的目录）自动注册本地工作区，再打开或导入页面。
- 可从页面右上角导出当前内容为 Markdown；若正文含 `tie://asset/` 附件，桌面端会在所选 `.md` 旁写入 `assets/` 目录并重写为相对路径，浏览器模式则下载含 `assets/` 的 `.zip`；无附件时仍为单个 `.md` 文件。
- 页面保存时会保留真实变化的历史版本；桌面端历史位于所属源的 `.tie/history/<页面 ID>/`，浏览器演示模式则保存在 `localStorage`，均可从编辑器右上角预览后恢复。每页保留最近 80 个版本。
- 历史版本预览会精确标记当前选中项；若外部同步工具移除了历史文件，会给出可恢复的读取失败提示。
- 当页面保存失败（例如 SMB 暂时不可用）时，状态栏会保留失败原因并提供“重试”入口；内容不会被清空。
- 远程源（S3、自定义后台）保存时使用乐观锁：若其他设备已更新同一页面，会提示冲突并支持查看差异、覆盖远程或载入远程版本。
- 同步并载入时若本地与远程内容不一致，会在页面树与存储设置中标记冲突数量。
- 桌面模式首次运行会在应用数据目录初始化 `workspace/pages/*.md`，文件带有 Frontmatter，其中包含稳定页面 ID、父页面、排序和标签。

## 存储与同步

权威说明见 [`docs/sync.md`](docs/sync.md)。摘要：

| 类型 | 说明 |
|------|------|
| 本地目录 / SMB | 工作副本：真实 Markdown + `.tie/`。多份本地目录之间用 Git（按需下载运行时，不装进安装包） |
| 自定义后台 | 当前登录用户的云端工作区；服务端磁盘或托管 S3；由 `tie sync` 对齐 |
| 独立 S3（废弃） | 旧版客户端直连；不再提供添加；存量只读 |

- **保存**：落盘成功即保存成功。已登录并配好后台工作区时，再由同步进程对齐。失败不撤销本机保存。
- **离线队列**：保存失败时入队，可在存储设置中重试。
- **页面附件**：本地/SMB 在 `.tie/assets/<页面ID>/`；经后台时由服务端布局决定；Markdown 引用 `tie://asset/<页面ID>/<文件名>`。

### 启动自定义后台

```bash
npm run backend:dev
```

默认地址 `http://127.0.0.1:8787`。管理界面在 `http://127.0.0.1:8787/admin/`，普通用户在 `http://127.0.0.1:8787/me/`。还没有用户时，第一个注册的人成为管理员。开发模式允许使用默认 JWT 密钥；**生产环境**必须配置强随机 `TIE_JWT_SECRET` 并绑定 `127.0.0.1`（见 `backend/.env.example`）。

MCP 开关、`tie-cli` 路径和标签建议的接口写在管理后台「服务」里。用户在「我的账号」里选择自己的工作区、存储连接，并签发 MCP 令牌。HTTP MCP 调用 Rust `tie-cli mcp`。

### AI 标签

「设置 → AI 标签提取」可配置：

- **本地 CLI（推荐复用订阅）**：桌面端调用本机 `claude` / `codex` / `agent` 无头模式提取标签（禁工具、临时目录、45s 超时）；需已安装并登录对应 CLI
- **Tie 后台模式**：调用已连接后台的 `/api/v1/ai/suggest-tags`
- **OpenAI 兼容模式**：直连兼容 API（客户端保存配置）

也可在编辑器中使用本地「智能提取」候选标签；启用 AI 后会与启发式结果合并。

## 安装

### 桌面端（推荐）

1. 从 [PackHub 版本信息](https://3ye.co:32810/v1/tie/latest.json) 获取对应平台的安装包；默认桌面发布提供 Linux `.deb` 和 Windows NSIS `.exe`，GitHub Release 保留手动发布渠道。
2. 首次启动会自动在应用数据目录创建工作区与欢迎页。
3. 在「存储设置」中添加本地目录、SMB 挂载路径、S3 或自定义后台。

Linux 从源码构建：

```bash
npm install
npm run tauri:build
```

上述单平台构建产物位于 `src-tauri/target/release/bundle/`。正式客户端批次使用 `npm run build:clients`，构建并核验 Linux DEB 和 Windows NSIS，产物归档到 `release/clients/<版本>-<时间>/`；详见 [客户端发布说明](docs/publish-clients.md)。

### 浏览器演示模式

```bash
npm install
npm run dev
```

数据保存在浏览器 `localStorage`，适合体验 UI，**不适合**作为正式知识库（无真实文件存储与附件持久化）。

### 自定义后台（可选）

```bash
npm run backend:dev
```

**生产部署**前请务必：

- 设置 `NODE_ENV=production`
- 设置至少 32 字符的随机 `TIE_JWT_SECRET`（勿用默认值）
- 保持 `TIE_BIND=127.0.0.1`，或仅在受控内网暴露并配置 `TIE_CORS_ORIGIN`

详见 `backend/.env.example`。

## 备份

| 存储类型 | 备份方式 |
|----------|----------|
| 本地目录 / SMB | 直接复制整个存储源目录（含 `pages/`、`.tie/history/`、`.tie/assets/`） |
| 本地 S3 | 备份 bucket 内 `tie/` 前缀对象；桌面凭据在系统 keyring，Android 在应用私有目录 |
| 后台工作区 | 复制 `backend/data/workspaces/<工作区 ID>/` |
| 浏览器演示 | 无法可靠备份，请勿用于重要数据 |

Tie 内的页面 ID 与跨源链接写在 Markdown Frontmatter 中；迁移目录时保持 `pages/*.md` 与 `.tie/` 目录结构即可。

## 已知限制（1.0）

- 后台有注册登录，工作区按用户隔离；没有共享权限，也没有实时协同编辑
- 不支持后台工作区 ↔ backend-s3 Provider 互迁，也不支持两个 backend-s3 Provider 互迁
- 涉及后台源的页面迁移**不保留**历史版本（file ↔ S3 迁移会保留）
- 浏览器模式不支持 `tie://asset/` 真实附件存储
- Linux AppImage 安装包尚未提供；默认客户端发布为 Linux DEB 和 Windows NSIS，单平台构建仍可生成 RPM / MSI
- 桌面版支持应用内自动更新；Android 支持检查更新、下载 APK 并调用系统安装器。默认使用 PackHub 更新清单，GitHub 为备用源；浏览器演示模式不支持安装更新。
- Agent 知识库：在设置里验证连接并复制通用 MCP 接入提示词，也可展开快捷配置，为实际发现的客户端一键配置。云端可用且已登录时直接配置 HTTP；未配置云端或未登录时使用明确本地模式，云端降级需要确认。无应用的远程 Agent 使用 HTTP 和 MCP token。详见 [Agent 接入](docs/agent-mcp.md)。`packages/tie-mcp` 只放 Skill 模板

## 运行

```bash
npm install
npm run dev
```

生产前端构建：

```bash
npm run build
```

启动桌面端（Linux / Windows / macOS）：

```bash
npm run tauri
```

Windows 需已安装 [WebView2](https://developer.microsoft.com/microsoft-edge/webview2/)（多数 Win10/11 已自带）；安装包默认会引导下载 Bootstrapper。

桌面端构建（按当前 OS 自动选择包格式）：

```bash
npm run tauri:build
# 或显式指定：
npm run tauri:build:linux    # deb + rpm
npm run tauri:build:windows  # Windows x64 NSIS（显式 MSVC target）
```

正式客户端发布在本机构建、核验后上传 PackHub：

```bash
npm run version:prepare -- patch   # 需要升级版本时执行，仅同步源码版本
npm run build:clients              # 构建 Linux DEB + Windows x64 NSIS 并核验，不上传
npm run release -- --skip-build --notes-file release-notes.md
# 也可一次完成构建、核验与上传：
npm run publish:clients -- --notes-file release-notes.md
```

`release` 与 `publish:clients` 是同一入口，默认包含 Linux / Windows，不包含 Android 或后台。`--platform linux|windows` 可选择单端；`--dry-run` 只显示计划，不构建、不联网、不写文件。版本在构建前确定，源码、包内与 Tauri 更新清单保持相同稳定语义版本，保留更新签名。

发布不自动提交、打 tag 或推送 Git。GitHub Actions 的 `release.yml` 仅保留 `workflow_dispatch` 手动备用入口，必须先有远端 tag，再填写该 tag 触发；所有 job 都检出这个 tag 的源码，推送 `v*` tag 本身不触发发布。完整步骤见 [客户端发布说明](docs/publish-clients.md)和[发布验收清单](RELEASE.md)。

Linux 构建需要 WebKitGTK、libsoup 和相关 GTK 开发库；缺少这些依赖时，前端的浏览器开发模式仍可使用。

开发时若 Vite 报 `Port 1420 is already in use`，说明上次 dev 未退出干净，可先结束占用进程再重试：

```bash
ss -tlnp | rg ':1420'
kill <pid>
npm run tauri:dev
```

### Android 精简版（S3 / 后台同步）

Android 版支持应用内检查更新、下载 APK 并调用系统安装器；不包含 SMB、Agent Skills 和 MCP 接入。Rust 侧按平台拆分：`common/` + `s3/` 为双端共用，`desktop/`、`credentials`、`ai_cli`、`codex_mcp`、`skills` 仅桌面编译进包。

**环境要求：**

- JDK 17+（Android Gradle 推荐；可用 Temurin 装到 `~/.local/jdk`）
- Android SDK + NDK（`platform-tools`、`build-tools`、`platforms;android-35`、`ndk;27.2.12479018` 等）
- 环境变量（写入 `~/.bashrc` 后 `source ~/.bashrc`）：

```bash
export JAVA_HOME="$HOME/.local/jdk"
export ANDROID_HOME="$HOME/Android/Sdk"
export NDK_HOME="$ANDROID_HOME/ndk/27.2.12479018"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/emulator:$ANDROID_HOME/platform-tools:$PATH"
```

- Rust Android targets：

```bash
rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
```

**Linux 无 Android Studio 时装 SDK（用户目录，无需 sudo）：**

```bash
mkdir -p ~/Android/Sdk/cmdline-tools
curl -fsSL "https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip" \
  -o /tmp/cmdline-tools.zip
unzip -q /tmp/cmdline-tools.zip -d /tmp/android-cmdline
mv /tmp/android-cmdline/cmdline-tools ~/Android/Sdk/cmdline-tools/latest
yes | sdkmanager --licenses
sdkmanager --install \
  "platform-tools" "platforms;android-35" "build-tools;35.0.0" "ndk;27.2.12479018"
```

也可用 [Android Studio](https://developer.android.com/studio) 图形界面安装 SDK，路径按实际安装位置调整上述变量。

**首次初始化 Android 工程（只需一次，需已设好 SDK/NDK）：**

```bash
CI=true npx tauri android init --ci
```

生成目录：`src-tauri/gen/android/`（勿手改；升级 Tauri 或改包名时可重新 init）。

**一键连接并调试（推荐）：**

```bash
npm run android:debug
```

无设备时会自动启动模拟器，配置 `adb reverse`，再跑 `tauri android dev`（编译 debug 包、安装到设备、连 Vite 热更新）。

仅构建 Release 并安装（不启 dev server）：

```bash
npm run android:debug -- --install-only
```

若报 `ENOSPC: file watchers`：已默认让 Vite 忽略 `src-tauri/target`；仍出现时临时提高限制：

```bash
sudo sysctl -w fs.inotify.max_user_watches=524288
```

**开发调试（分步）：**

```bash
adb devices   # 应看到一行 xxx	device（不能是 unauthorized 或空列表）
npm run tauri:android:dev
```

脚本会自动 `adb reverse tcp:1420`，模拟器/USB 用 `127.0.0.1:1420`，**不要**默认加 `--host`（否则会误选 VPN 网卡如 `198.18.0.1`）。WiFi 真机调试时：

```bash
npm run tauri:android:dev -- --host
```

未连接手机/模拟器时，Tauri 会尝试执行 `Android Studio` 命令；若未安装 Studio 会报 `No such file or directory`。脚本会在启动前检查 `adb devices` 并提示。

无模拟器时可安装命令行 emulator（**Linux x86_64 电脑请用 x86_64 镜像，比 arm 快**）：

```bash
npm run android:emulator:setup   # 安装 emulator + 系统镜像并创建 AVD「tie」
npm run android:emulator         # 启动模拟器并等待 adb
npm run tauri:android:dev
```

或手动：

```bash
sdkmanager "emulator" "system-images;android-35;google_apis;x86_64"
avdmanager create avd -n tie -k "system-images;android-35;google_apis;x86_64" -d pixel_6 --force
emulator -avd tie &
```

仅安装 APK 到已连接手机（不跑 dev server）：

```bash
npm run tauri:android:build
adb install -r src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk
```

**构建 APK：**

```bash
npm run tauri:android:build
```

首次 Gradle 构建可能需 10–30 分钟。产物通常在 `src-tauri/gen/android/app/build/outputs/apk/`。

Android 使用上述本机脚本独立构建，完成正式签名和安装验收后再明确发布；默认桌面 `release` 不包含 Android。`app-universal-release-unsigned.apk` 不能直接安装，`android:debug -- --install-only` 使用 debug.keystore 签名只供调试。GitHub 手动备用工作流可显式启用 `include_android`，需配置 `ANDROID_KEY_*` 才能生成正式签名 APK；推送 tag 不再自动发布。见 [发布验收清单](RELEASE.md)。

公共更新清单已包含 Android 后，新版本必须包含同版本 Android 包，发布器会在上传前拒绝缺失平台；同版本补发 Android 时会保留桌面条目。不要用 `--skip-manifest` 发布需要应用内发现的 Android 更新。

在应用里登录自定义后台。页面先写在本地工作副本，再由 `tie sync` 对齐到该用户在后台上的工作区。

### 可选：Agent 知识库（支持 MCP 的 Agent）

- **已安装 Tie**：设置 →「Agent 知识库」可验证连接、复制通用接入提示词；展开「快捷配置已发现的客户端」后可一键配置检测到的客户端。云端正常且已登录时，直接配置 HTTP 和每个 Agent 的独立授权；只有绑定同一云端工作区的本地目录才能保留为备用。没有可用云端登录时，选择本地工作区，以 `tie --workspace <工作区路径> mcp --local-only` 明确使用本地。
- **运行环境**：安装后的首次启动及后续启动、登录时，在应用数据目录更新 `runtime-environment.json`，由 CLI 自动加载共享非敏感环境到当前进程，无需在每个 MCP 配置中重复填写，也不修改系统全局环境。登录凭据和独立 MCP token 保留在私有会话或客户端凭据中。
- **已有云端配置故障**：不会自动覆盖成本地；确认所用副本后再切换。旧版云端优先的 stdio 桥接同样需要确认。切回 HTTP 前必须完成原本地工作区的同步并处理冲突。
- **没有本地应用**：网页中填写 MCP 地址和令牌可验证真实 HTTP 连接，复制通用接入提示词供当前 Agent 使用。令牌不进入提示词，由客户端通过自己的凭据入口取得，不预设环境变量名称。已有有效配置时提示词只要求重连验收，不覆盖授权。
- **验收**：配置写入、Tie 服务验证和 Agent 当前会话验收分别显示。检查实际握手、工具、`tie_doctor.transport`、分类树及可读普通页；空库或只有加密页时说明未验收正文。Tie 内检查不代表其他 Agent 的当前会话已经加载工具。
- **命令行**：

```bash
npm run mcp:setup -- --workspace /path/to/workspace --url http://后台主机:8787/mcp
# --url 保留为桥接的 TIE_MCP_URL；不传时从工作区绑定读取
```

接入规则见 [Agent 接入](docs/agent-mcp.md)；兼容桥接与 Skill 见 [`packages/tie-mcp/README.md`](packages/tie-mcp/README.md)。

## 桌面 / 移动端代码结构（Rust）

`src-tauri/src/` 按平台拆分，避免移动端编入桌面专用依赖（如 `keyring`、OpenSSL 系 TLS）：

| 模块 | 平台 | 职责 |
|------|------|------|
| `common/` | 双端 | 工作区类型、设置读写、Markdown 解析、路径工具 |
| `s3/` | 双端 | S3 页面/附件/历史、Provider 配置、连接测试 |
| `mobile.rs` | 双端 | 移动端工作区快照；Android/iOS S3 凭据文件 |
| `credentials.rs` | 仅桌面 | 系统 keyring 读写 S3 密钥 |
| `desktop/` | 仅桌面 | 本地/SMB 页面、导入导出、file↔S3 迁移 |
| `ai_cli.rs` / `codex_mcp.rs` / `skills.rs` | 仅桌面 | AI 标签 CLI、Agent MCP、Skill 管理 |

S3 客户端使用 `minio` + **rustls**（`default-features = false, features = ["rustls-tls"]`），便于 Android 交叉编译。桌面 OTA 权限在 `capabilities/desktop-updater.json`，移动端 capability 不含 `updater`。

## 开发检查

```bash
npm run check
npm test
npm run test:backend
npm run build && npm run test:e2e
cargo check --manifest-path src-tauri/Cargo.toml
npm run tauri:build
```

CI 在 push / PR 时自动运行检查（含后台 API 测试、浏览器 E2E，以及 Linux / Windows 桌面构建），与本机发布入口独立。发布脚本的实包检查不能替代测试与目标设备运行验收；发布前请对照 [`RELEASE.md`](RELEASE.md)。
