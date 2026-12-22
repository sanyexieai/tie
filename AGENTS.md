# Tie 仓库指引（Codex）

## Tie 文档（三维）

产品/设计/进度在知识库，不在本文件堆长文。方案见 View「文档套件方案」；执行见 Skill `tie-project-docs`。

- scheme_view: view_992747113a77fa11
- dimensions: 设计, 功能, 开发
- project: Tie
- view: view_dea094faa732c2d7
- design_view: view_b771956e013c6ec3
- features_view: view_be830d3e9caf79a0
- dev_view: view_c576389444e42648
- home: pg_cb336379ba4526a0
- progress: pg_2805e47ef2d13821
- features: pg_c2594abf4ed8bdbf
- design: pg_ea5443620df9e125
- dev: pg_69c854e2723d7c4f
- repo: /mnt/data_disk/code/tie

维度名单是本仓库自定（工程常用拆法），不是全局强制。先 `tie_view_resolve`；进度只动「做到哪了」。排除归档。

- 桌面端 / 本地优先知识库。Agent 的本机 MCP 是 `tie mcp`。后台 HTTP MCP 也调用这个 Rust CLI。`packages/tie-mcp` 只留 Skill 模板
- **连接状态**：只有「本地」和「本地 + 服务器」。本地是工作区，可绑定多个；服务器只绑定一台，绑定后云同步。S3 是服务器存储能力，不是用户可见源。同步见 `docs/sync.md`（用户只感知保存）
- **无 UI 本地读写**：Rust CLI `tie`（`src-tauri/crates/tie-cli`，`npm run tie -- …`）；页面格式见 `docs/page-format.md`；核心 API 在 `tie-local`。工作区入口为文本 **`.tie` 解决方案**；整树携带为 **`.tiez`**（`tie pack` / `tie unpack`）
- **MCP**：页面读写只经 Rust `tie` CLI（无 JS 回退）。桌面新接入按三态配置：已登录且云端可用时 Agent 直接 HTTP，保留同工作区本地备用；没有可用云端登录时明确配置 `tie mcp` + `TIE_MCP_LOCAL_ONLY=1`；无应用时原生 HTTP + 用户提供的 MCP token。HTTP 配置或旧云端优先桥接切本地必须由用户确认，不能让 Agent 自行选两套工具；恢复 HTTP 前先同步原本地修改并处理冲突。旧 stdio 桥接仍按服务器绑定优先 HTTP，异常经 `tie_connection` 确认当前故障期降级，HTTP 成功即撤销。配置和探测必须在后台执行，实际检查握手、工具、doctor 通道、树与普通页读取，不把配置存在当成 Agent 会话连通。接入见 `docs/agent-mcp.md`。本地写入后尽力同步一次，检查 `sync.state`，区分落盘与同步完成。不要本机另起 HTTP 或用 `node server.js`；缺 CLI 时用 `tie-upgrade-cli` + `tie_doctor`
- **格式校验**：`tie format check` / MCP `tie_doctor`
- **文件登记**：桌面与 CLI/MCP 共用 `tie-local::FileRegistry`；Android `content://` 仍走 SAF
- **Git**：安装包不自带；桌面按需下载到应用数据目录或使用系统 `git`（`TIE_GIT` 可覆盖）。逻辑在 `desktop/git_sync.rs`。同步进程 `tie sync` 对接的是后台 API，不是 Git remote
- **后台 MCP HTTP**：在管理后台「服务」里打开，并填写 `tie-cli` 路径。用户在 `/me/` 签发自己的令牌。客户端从 `/health` 读取 `mcp.url`
- **导出闭包**：`tie export` / `tie import`；MCP `tie_export` / `tie_import`
- **同步语义**：`docs/sync.md`（用户只感知保存）
- **Android 精简版**：本地目录（应用内 / 自选文件夹）、自定义后台（含后台托管 S3）；直连 S3 源废弃中。存储分层见 `src-tauri/crates/`（`tie-common`、`tie-local`、`tie-s3`、`tie-storage`）；Tauri 薄壳在 `local/`、`s3/`、`mobile.rs`；桌面专用在 `desktop/`；无 `keyring`、MCP/Skills
- **Skill 由 Tie 管理**：写在所选工作区的 `.agents/skills/`，设置页可编辑；接入 Agent（Codex / Cursor / Claude Code）时同步到对应目录（`~/.agents/skills` 等）
- 沉淀记忆用 `tie_*` MCP tools；不要把手写 frontmatter 的 Markdown 直接塞进工作区
- 密钥、token 禁止写入知识库页面
- **`tauri:dev` 无故反复重启**：多半是 Cursor checkpoint 回写 `src-tauri`（尤其 `lib.rs`）。先跑 `python3 scripts/clear-tie-checkpoints.py`，不要先改业务代码。详见 Skill `tauri-dev-restart-loop`（`.agents/skills/` / `.cursor/skills/`）
- **`tauri:android:build` 产物**：`app-universal-release-unsigned.apk` 需签名后才能 `adb install`；`npm run android:debug -- --install-only` 会用 debug.keystore 自动签名
