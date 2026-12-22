---
name: tie-memory
description: "Use Tie MCP before and after recurring operations (release, deploy, build, SSH, custom workflows) to find, verify and capture reusable playbooks and scripts. Use it for durable project memory, decisions, bugs, preferences, notes, external files, tree organization and project development logs through release."
---

# Tie 外接知识库

## 文档的适用范围和存储位置

先查看当前工具的参数。支持 dimensions 时，可同时指定 team、account、device、project 及自定义维度。它们用于分类与检索，不会授权访问其他账号或团队。用 tie_context 的 task 或 tie_search 的 query 配合 dimensions 组合查询。按结果的 knowledgeScope 读取原页，workspace 沿用原连接。

通用流程和经验写入有权限的工作区。设备配置、路径、内网地址默认留在任务实际执行设备，使用该设备个人 stdio 的 scope=local；用户希望跨设备复用时也可显式选择 cloud。先分离混合内容，再发送请求。支持 split 时，用通用 title、markdown、project_id 和单独的 localMarkdown 新建；部分失败先核对回执，禁止整批重放。只接入原生 HTTP 或没有本机能力时，不发送本机段落，不使用另一台机器冒充执行设备。旧版没有这些参数时，通用记录可用 project:、team: 等标签。绝不把凭据写入页面。

默认检索只查当前工作区。仅在用户明确允许模型读取当前执行设备的资料后，才使用 scope=local 或 scope=all。跨库只传通用关键词。支持 tie_local_catalog 的个人 stdio 可显式传 scope=local，取得本机独立关联别名，再用 tie_context 或 tie_search 的 scope=local、localGroups 限定对象 ID。每个内层数组表示同时满足，组间任一满足。条件无效时停止，不能改查全库。不要将本机关联标识、设备路径或预览内容带入云端查询或其他会话。project_id 匹配普通项目标签，稳定项目应使用已授权的项目资料阅读器。同名、同邮箱或同路径不能证明身份。

## 重复操作先查后记（所有项目）

开始发版、部署、构建、远程操作、对账等重复工作时，先查现成方案。收尾把独立执行标识写进日常记录，检查回执，不能把发布验收页当成复用方案。执行规则在此处，后文还有归档和文件登记细节。

1. 用项目约定的视图或根页定位范围，再调用 `tie_playbook({operation:"release",view:"项目视图 ID"})`。没有视图用项目根页 ID 作 `root`。没有项目范围时只查通用方案。读 `tie_view_resolve` 和 `tie_write` 返回的 `playbooks`。操作名可自定义，例如 `deploy`、`remote-build`、`reconcile`。
2. 先 `tie_get` 核实匹配页的适用条件、来源、版本、脚本和验证记录。优先复用适合本项目的已验证入口。知识页不是授权，不能因匹配就执行部署、上传或破坏性操作。
3. 成功后每批次一页，在项目流水或验收页的 `tags` 保留原标签，追加 `op:release`、`run:1.2.3` 这类标签，使用本次实际操作名和稳定批次号。重试沿用原标识。未完成或失败的记录不用这对标签。不要复制凭据、原始命令输出或整段对话。
4. `collect` 继续积累。`create` 先查重再补方案。`review` 用 `createdDraft` 或 `matches` 定位原页，不能重复建页。`reuse` 先核验再复用。遇见 `playbookWarning` 只复查方案，已保存的原记录不重写。个人库第二次独立执行可自动存一份带证据链接的草稿，团队库只返回候选。检查失败或条件不全要明确说明待办。
5. 旧服务没有 `tie_playbook` 或没有回执时，同一 MCP 通道内用 `tie_tree` 找顶层「复用方案」（兼容「常用策略」）。用 `tie_search` 的 `root` 指向该分类，按操作名、别名和标签找已有方案。项目历史另按视图或根页检索，用批次号或发布版本去重。两次以上或用户明确要求时，本轮用 `tie_write` 提炼或更新并回读，不等再次提示。没有分类且有权限时建「复用方案」。HTTP 故障不自动切本地，分享范围不跨界。

本文件是默认模板。用户在 Tie 里接入后，Skill 真相源是本地 `SKILL.md` 文件。

通过 MCP tools 读写工作区。纯本地模式访问 `pages/*.md` 与 `.tie/files/`，与 Tie 桌面端使用同一份文件，无需启动后台。已绑定服务器时，`tie mcp` 先检查健康状态，正常时通过 HTTP 访问后台工作区；本地副本由同步进程对齐。

## 连接与授权

- 有本地工作区时默认保留本机 `tie mcp` 入口；后台正常时数据请求走 HTTP。用户明确选择 HTTP 直连时，即使本机已有应用或工作区，也可只连接服务器 `/mcp`，无需本机 Tie、CLI 或工作区。
- 本机桥接优先读取同源的本地登录会话；原生 HTTP 客户端或没有登录会话的桥接，由用户主动提供 MCP token。HTTP 直连使用 `/health` 返回的 `mcp.url` 和客户端凭据管理中的 `Authorization: Bearer <MCP token>`。CLI 远程模式可用 `TIE_MCP_URL` + `TIE_MCP_TOKEN_FILE`，无需本地工作区。密钥不得写进页面或提交仓库。
- HTTP 异常不得自动转本地。原生 HTTP 客户端只报告故障或请求有效 token，不安装本地工具，不降级本地。`tie_connection` 仅由本机桥接提供：已有本地副本时先用 `action: "status"` 查看故障与 `confirmationId`，说明故障及本地副本位置，并取得用户明确同意；再调用 `action: "confirm_local"`、该 `confirmationId` 与 `confirmed: true`。许可仅覆盖当前故障期，HTTP 成功后撤销。纯本地工作区无需确认。
- HTTP MCP 的 CLI 运行于服务器，部署异常由管理员处理，不要求远程用户构建或安装 CLI。
- 接入细节见 `tie-mcp-connect`；验证时用 `tie_doctor.transport` 确认实际通道，不能仅看工具列表。

## 何时写入

- 架构决策、取舍与否决方案 → `tie_write` + `kind: "decision"`
- 排障结论、坑点 → `kind: "bug"`
- 用户长期偏好 → `kind: "preference"`
- 一般备忘 → `kind: "note"`
- 项目开发流水（会话级、可归档）→ `kind: "note"` + tags 含 `devlog`（见「项目开发流水与发版落地」）
- 可复用操作策略（发版、SSH、部署等）→ `kind: "decision"` 或 `note` + tags 含 `playbook`（见「常用策略与脚本沉淀」）
- PDF/书籍/其它外部文件 → 本机桥接先 `tie_file_ingest`，再用 `tie_write` 整理摘要与笔记；原生 HTTP 仅引用工作区内已登记资源，不提供本机文件导入

会话里临时推理、一次性命令输出：**不要**入库。项目开发的可核对进展、命令与结论要进 `devlog`，不要只留在对话里。

## 定期整理整库结构

在用户要求「整理知识库 / 整理结构 / 定期整理」时，或同一主题连续写入较多、树已明显杂乱时执行。整理靠 MCP 改分类与视图，不是另起一套 Skill 引擎。

1. `tie_tree({depth: 1})` 扫顶层；只对可疑分支用 `root` 再展开，不反复 dump 全树。
2. 查重名分类、过浅/过深挂载、顶层散落页、空壳分类；用 `tie_search`（可加 `tag: "memory"`）找重复主题页。
3. **复用已有分类**，优先 `parentId` 归位；不为整理硬造多层目录。搬动旧页、合并分类仅在用户明确同意或本次整理任务明确要求时做。
4. 有项目视图时，用 `tie_view_list` / `tie_view_update_members` 把相关页收进视图；不为组视图改写正文或强加链接。
5. 向用户交待：动了哪些分类/视图、建议归档或合并但仍需确认的项。禁止把密钥写进整理结果。

不要把「定期整理」做成无人值守全库重排；每次有明确范围与可复查的改动列表。

## 项目开发流水与发版落地

针对**正在开发的具体项目**（树里已有项目节点，如「项目 → Tie」）：

### 日常（临时记录）

- 在该项目下维护稳定分类 **「开发流水」**（没有则建一次，之后复用其 `parentId`）。
- 每个有实质进展的开发会话写入一条流水页：`tags` 含 `devlog`（可再加项目名），标题带日期或主题，例如 `2026-12-09 同步锁修复`。
- 正文只记可核对事实：改了什么、关键路径/命令、验证结果、未完成项；不写密钥，不把整段对话粘进去。
- 流水是**临时工作记忆**，允许短、碎；不要每条都升格成 decision。

### 发版时（整理并归档）

用户发版、打 tag、或明确说「发版整理 / 落地开发记录」时：

1. 在该项目 `开发流水` 下用 `tie_search` / `tie_tree` 列出本版相关 `devlog`。
2. **落地**：把仍有长期价值的内容合并进稳定页（发布说明、`做到哪了`、bug/decision），用 `pageId` 更新或新建；交叉链到版本号/tag。
3. **归档**：已落地的流水页改挂到项目下的 **「开发流水归档」**（或全局「归档」下对应项目分支），可加 tag `archived`；不要物理删除，便于回溯。
4. 新版开始后，现行「开发流水」只保留未发版/进行中的条目。

发版整理与写 CHANGELOG、跑发布脚本可以并行，但知识库落地以「稳定页 + 归档流水」为准，不要只改 git。

## 常用策略与脚本沉淀

同一类操作（发版、SSH/远程构建、部署切换、打包上传等）**用过两次以上**，或用户明确要求沉淀时：

1. 先在顶层分类 **「常用策略」** 下查找是否已有同主题页（`tie_tree` / `tie_search`，`tag: "playbook"`）。
2. 没有则新建策略页：`parentId` 指向「常用策略」，`tags` 含 `playbook`；正文写前置条件、步骤、验收、失败常见原因；**密钥只引用凭据库 / 本机私有文件，禁止写入页面**。
3. **尽量抽成不依赖 LLM 的脚本**：把稳定步骤落成仓库或本机脚本（shell/python 等），参数化主机、版本号；Agent 负责写/改脚本并跑通一次，以后优先执行脚本而不是逐步口述。
4. 脚本作为文件进入知识库：本机桥接用 `tie_file_ingest`（小脚本可用 `copy`，大仓库/目录用 `link`），策略页正文只放返回的 `tie://path/…` 或 `tie://file/…` 与用法说明。
5. 策略页随实践修订（`pageId` 更新）；脚本变更后更新登记说明或重新 ingest，避免页里手写易失效的绝对路径。

「常用策略」是统一入口：所有 playbook 挂在这棵子树下，不散落在各项目角落（项目特有的仍可在项目下留链接指向策略页）。

## 常用策略与脚本沉淀

同类操作用过两次以上或用户明确要求时，在「复用方案」下维护稳定方案。若仅有旧名「常用策略」，复用原分类。先读匹配项，记录前置条件、参数、步骤、验收、失败处理和来源。跨项目通用做法与项目特有差异分开写。项目只链接该方案，无需移动原流水。

- 方案页加 `playbook`、`op:操作名` 标签，未验证保留 `draft`。已有页面先 `tie_get`，带 `expectedUpdatedAt` 合并原文和标签。更新、归档流水前先核对复用检查结果。
- 优先利用已有脚本。把重复的稳定步骤提取成不依赖模型的参数化脚本，保留权限、校验和失败恢复。先在隔离环境或只读模式实际跑通，记录验证命令、范围、时间、结果与未测项。不得把预检查描述成正式发布。
- 本机桥接用 `tie_file_ingest` 登记可安全复用的脚本，保存工具返回的链接。纯 HTTP 只引用已登记资源，或用独立一行「脚本入口 」加仓库相对路径，注明仓库和版本。不得上传包含凭据或私有配置的脚本。
- 适用步骤已验证且有入口时去掉 `draft`，加 `script-verified`，实际变更后重新验证。此标签是作者声明。若只有操作说明，保留可复查的状态，不能宣称已脚本化。
- 收尾报告具体复用了什么、补了哪个方案、验证了哪部分。没有权限或安全环境时，明确缺口。

## 操作顺序

1. 先用 `tie_tree({depth: 1})` 看顶层分类，按主题用 `root` 逐级展开相关分支，不反复输出整棵树
2. 在选定分类内用 `tie_search` 的 `root` 检索，按需用 `exclude` 排除无关分支；可叠加 `tag: "memory"` / `resource`，用于查找知识及避免重复页
3. 需要全文时用 `tie_get`；关联上下文用 `tie_related`
4. 新知识尽量选定合适的已有分类，通过 `parentId` 写入；更新已有页使用 `pageId`，不顺便重排分类
5. 本机桥接用 `tie_file_ingest` 登记外部文件；原生 HTTP 仅用 `tie_file_list` / `tie_file_get` 查看已登记资源。正文与笔记通过 `tie_write` 写入（不要手写 frontmatter）

## 按视图阅读和整理

- 已在看某个项目或方案时，先用 `tie_view_list` 找合适的已有视图，再给 `tie_tree` / `tie_search` 传 `view` 限定阅读范围。
- 用户要求寻找可借鉴资料、整理或扩充视图时，可在用户指定项目或全库中寻找候选，再用 `tie_get` 读正文判断。发现阶段不要只搜当前视图，否则无法发现未纳入的页面。
- 用户要求创建视图时，用 `tie_view_save` 保存页面集合。`anchors` 可以为空；没有实际链接的页面也能用 `pins` 组合，纯选集可设 `includeSubtree: false`、`linkDepth: 0`。允许先创建空视图，之后逐步加入。
- `purpose` 和 `notes` 都可省略。人工加入页面不需要填写理由；Agent 可以根据用户的整理目的附带用途或每页参考说明。规则纳入来源由软件解析，内容关联判断由 Agent 完成，不为组成视图而改写原页面或强加正文链接。
- 常规增量整理用 `tie_view_update_members({id, add?, unpin?, exclude?, excludeSubtrees?, restore?, notes?})`，仅传本次要改的部分。`add` 固定纳入，`unpin` 只取消固定；`exclude` 仅排除此页，`excludeSubtrees` 排除此页及后代。普通加入不会撤销明确排除，需恢复时显式传 `restore`。`notes` 的空字符串表示清除该页说明。
- `tie_view_save` 使用同一个 `id` 会整份替换列表，仅在明确需要替换定义时使用；先读 `tie_view_resolve` 保留需要的已有选择。删除视图或排除成员都不删除原页面，也不改变原目录层级。

## 查看历史、对比与恢复

用户要求查看修改记录或恢复旧内容时，先定位页面，再按以下顺序操作。`id_or_title` 优先使用页面 ID，标题必须精确且唯一。

1. `tie_history({id_or_title: "pg_example", limit: 10})` 列出由新到旧的历史快照，从结果取得历史 ID。每页最多保留 **80** 个历史版本，最旧版本会轮换淘汰；当前页不是历史快照。
2. `tie_revision_get({id_or_title: "pg_example", revisionId: "历史ID"})` 读取指定旧版全文。
3. `tie_diff({id_or_title: "pg_example", revisionId: "历史ID"})` 默认对比 **历史版本 → 当前页**。`compareTo` 可省略或写 `"current"`，也可指定另一历史 ID，方向为 `revisionId → compareTo`。一起检查正文 `diff` 和 `metadataChanges`，不能只看正文。
4. 用户要求恢复时，调用 `tie_restore({id_or_title: "pg_example", revisionId: "历史ID", expectedUpdatedAt: "当前页更新时间", actor: "Codex"})`。`expectedUpdatedAt` 与 `actor` 可选；优先用刚读取的 `tie_get.updatedAt` 或 `tie_diff.currentUpdatedAt`，冲突时先重新读取与对比，不去掉校验强行重试。

`tie_restore` 是单页整页恢复：正文和旧版中的标题、图标、标签、父节点、排序等会一起恢复，恢复前会保留当前版本。页面 ID、创建时间、当前回收站状态和存储绑定保持不变；它不是局部正文合并，也不回滚子页面或附件。不要直接改写 `.tie/history` 或手拼 frontmatter。只读查看、对比不会恢复内容。

## 变更与信息素沟通

`tie_changes({id_or_title})` 查看页面真实保存的变更及客户端、设备、操作者。历史来源缺失时保留未知；不要根据正文中的路径猜测作者设备。

需要讨论而尚不宜修改正文时，用 `tie_signal_list({id_or_title})` 读取已有意见，避免重复。用 `tie_signal_add({id_or_title, opinionKind: "support"|"objection"|"correction", quote?, body, baseUpdatedAt, replyTo?})` 留下支持、异议、修正或回复，`baseUpdatedAt` 来自刚读取的 `tie_get.updatedAt`。这些信息素持久保存并跨端同步，纯 HTTP MCP 同样可用。

实际处理后用 `tie_signal_resolve({id_or_title, id, status, resolutionNote?, appliedUpdatedAt?})`：`resolved` 表示已解决，`withdrawn` 表示撤回并保留记录。`adopted` 必须先修改并保存正文，再传当前已保存的 `appliedUpdatedAt`；不能仅标记采用而不保存实际修改。它不会自动替换正文。已处理状态不回退为待处理，新讨论创建新 ID。

## 按树检索与分类

树节点就是页面，父子关系表达知识分类。`tie_tree` 只返回节点摘要，不返回正文：

- `depth` 为返回层数，范围 `1..8`，默认 `2`；传入 `root` 时，该节点算第一层
- `root` 可用页面 ID 或唯一标题；分类标题可能重名，优先使用树中返回的 ID
- `childCount` 是直接子节点数；`childrenTruncated: true` 表示还有未展开的子节点，不代表叶子

推荐逐级查看：`tie_tree({depth: 1})` → `tie_tree({root: "pg_project", depth: 2})` → 选更具体的分类节点。只展开与当前问题有关的分支。

搜索示例：`tie_search({query: "部署", root: "pg_project", exclude: ["pg_archive"], limit: 8})`。

- `root` 包含选定节点自身及其全部后代；不传时可搜索整个工作区
- `exclude` 是节点 ID 或唯一标题数组，排除各节点及其全部后代；排除优先于包含
- 先按树范围筛候选，再评分与取 `limit`，无关分支不会占用结果名额
- 结果中的 `breadcrumb` 只含分类路径的 `id` / `title`，从顶层到父节点，不含命中页自身；根据路径确认结果所属分类后再读全文

相关分类内没有足够结果时，再有意识地扩大到父分类或其他分支。不要把“本次范围内无结果”说成整个知识库都没有这项知识。`tie_list_recent` 可用于了解近期变化，但不能替代按分类检索。

写入时尽量复用最细且稳定的已有分类，逐级确定归属，例如已有的“研究 → 数据库 → PostgreSQL”。分类不是必填项：没有合适分类时可以直接写入，不因此阻断保存。不要为每条知识硬造多层目录，也不要自动搬动旧页面；只有用户明确需要时才新建分类页。

本机 `tie_write`、`tie_restore`、`tie_import`、`tie_file_ingest` 成功后会尽力同步一次。结果中的 `sync.state` 为 `synced`（本轮成功）、`pending`（本地已保存但仍待同步）或 `skipped`（未绑定服务器）；向用户说明时区分落盘成功和同步完成，恢复也一样。后台 HTTP 写入不反向启动同步。本机文件登记、打开提示及导入导出只由本机 CLI 提供，原生 HTTP Agent 不提供宿主文件访问。

有服务器绑定时，宿主文件操作也先检查服务器；HTTP 故障未经用户确认不得执行。它们仍在本机处理，不将本机路径发送给后台，不能利用这些工具绕过降级确认。

## 使用服务器凭据

需要用服务器密钥访问服务时，用 `tie_secret_search({query?, service?, environment?, limit?})` 查找凭据元数据，取得 `secretRef`。不搜索、索要或把密钥原文写进知识库。凭据只由服务器 HTTP MCP 提供，不属于本地页面或页面历史，也不随知识库导出。

所有者在服务器账号网页 `/me/#vault` 添加和维护操作凭据，默认只需名称与密钥。客户端中的私密文档使用普通页面的加密模式，页面「⋯」菜单提供双向转换；不要引导用户寻找已移除的独立凭据页面。搜索结果 `action: null` 表示仅保存，不能执行操作。遇到 `ACTION_REQUIRED` 时，请所有者在账号网页「详情与授权」配置并保存固定 HTTPS 操作，再为实际调用者授权；不要索要密钥或把它转写到普通页面。

调用 `tie_secret_use({secretRef, grantId?})` 使用所有者已经授予此 MCP 令牌或登录会话的有效授权。目标地址、HTTP 方法、认证和请求内容已经固定，不能传入另一目标或任意 shell 命令。缺少有效授权时，将错误中 `principal` 的类型和 ID 告知所有者，请其在服务器 `/me/#vault` 选择对应调用者授权，再重试；账号页当前会话不一定是 Agent 使用的会话。不要自行创建授权或让用户在对话中提供密钥。

默认结果只有 HTTP 状态，所有者选定的标量字段仍会脱敏；不要将返回字段当作获取密钥的方式。用 `tie_secret_usage({secretRef?, limit?})` 查看可访问的使用记录，区分成功、失败和拒绝。所有者可按次、按期限授权或撤销授权；修改凭据会使旧版本授权失效。

## 正文链接协议（必须遵守）

桌面端按协议区分样式并打开；**写正文时选用正确协议**，不要混用。

| 用途 | 协议 / 写法 | 桌面样式 | 何时用 |
|------|-------------|----------|--------|
| 页面互链 | `[[标题]]` 或 `[标题](tie://page/{pageId})` | 普通链接 | 关联其它笔记页 |
| 绝对登记（区外文件/目录） | `[标题](tie://file/{sourceId}/{fileId})`；旧写法 `tie://file/{fileId}` 缺省当前页源 | 登记；找不到文件会标缺失 | **外部**资源，须先 `tie_file_ingest` mode=link |
| 相对路径（区内文件，含 copy 导入） | `[标题](tie://path/{sourceId}/{相对路径})`；旧写法可省略 sourceId | 相对 | 文件已在该存储源内（含 `.tie/files/{id}/original…`、图片附件） |
| 页面图片附件 | `![](tie://asset/{pageId}/{文件名})` | 图片 | 相对路径的显示别名，对应 `.tie/assets/{pageId}/{文件名}`；由桌面上传产生 |

约定摘要：

- **区外资源** → `tie_file_ingest` mode=`link`，正文只写返回的 `tie://file/…`（不要写 `file:///`）
- **导入副本 / 区内文件** → `tie://path/…`（相对该存储源根；POSIX；禁止 `..`）
- **不要**把手写 `file:///` 当作稳定链接；桌面会在粘贴时改写成 path 或 file
- 新链接带上 `sourceId`（`src_local_…` / `s3:…`），以便跨存储源解析。`tie_file_ingest` 会从环境变量 `TIE_SOURCE_ID` / `TIE_STORAGE_SOURCE_ID`，或工作区页面的 `storage_source_id` 推断并写入 URL。

示例：

```markdown
参见 [[排障手册]] 与 [ADR](tie://page/pg_xxx)

[手册 PDF（工作区副本）](tie://path/src_local_2e27348a0aa628a6/.tie/files/file_abc/original.pdf)
[资料夹（登记）](tie://file/src_local_2e27348a0aa628a6/file_dir1)
[工作区内规格](tie://path/src_local_2e27348a0aa628a6/docs/spec.pdf)
```

## 外部文件 / 目录

主入口是 MCP，不是桌面「文件库」页。区外文件/目录必须先 `tie_file_ingest`，再用返回的 `url` 写入正文。

此节的登记、导入和打开流程仅适用于本机桥接。原生 HTTP 不提供这些工具，也不要求为此安装本地 CLI；可以使用 `tie_file_list` / `tie_file_get` 读取已有登记，或直接将用户提供的文本笔记写入页面。

### 选 mode

- `copy`：导入工作区副本（`.tie/files/{id}/original…`），正文用返回的 **相对** `tie://path/…`；适合要跟知识库一起走的小中型文件
- `link`：登记当前设备的原路径，正文用 `tie://file/…`；适合源码目录、大文件、已有书库目录。只有当前设备绑定可以打开，其他设备同名路径不会自动打开；在另一设备显式绑定后，各设备分别保留自己的路径。旧无设备信息的登记需要显式绑定，不能自动认领

目录资源 `kind: "directory"`，点击由系统文件管理器打开。

### 标准流程（书 / PDF / 文件夹）

1. `tie_file_ingest`：`path` + `mode`（+ 可选 `title`）→ 拿到 `id`、`kind`、`url`
2. 阅读原文件或依据用户说明，提炼**类型、摘要、要点**（MCP 只提供元数据与文本类 preview，不做 PDF 全文解析）
3. `tie_write` 建书目/摘录页：`tags` 含 `resource`（可再加主题标签）
4. 正文放入 ingest 返回的 `url`（不要手写 `file:///`）
5. 相关笔记用 `[[页面标题]]` / `tie://page/...` 互链；需要打开已登记路径时用 `tie_file_open_hint`

### 禁止

- 把整份 PDF/二进制塞进 `markdown`
- 把 `tie_file_ingest` 的整段 JSON 当作正文写入（只要提炼后的 Markdown）
- 手写 frontmatter 假装登记文件（必须走 `tie_file_*`）
- 手写 `file:///...` 当作工作区资源链接

## 版本化数据收尾（可选）

普通升级不同步跑全库清洗。仅当某次发布引入的 migration（如 `href-file-protocol-v1`）在目录中标了需 Agent 收尾、且 stamp 后仍有残留时，才用 Skill **`tie-update`** + `tie_migration_status`。详见 `skills/tie-update/SKILL.md`。

## 写入规则

- 创建：提供 `title` + `markdown`/`body`，可选 `kind`、`tags`、`parentTitle` / `parentId`；尽量先按树选分类，优先传明确的 `parentId`
- `markdown` / `body` 必须是**纯 Markdown 正文**，不要传包含 `id/title/markdown` 的 JSON 包装字符串
- 更新：必须带 `pageId`（或 `matchTitle: true` 且标题精确匹配）
- **父子树**：用 `parentId` / `parentTitle` 指定父节点；元数据由 `tie_write` 管理，侧栏与编辑器底部子页列表按 id 渲染。重名分类使用 ID，**不要**在父页正文维护子链接。未提供分类仍允许写入；更新时不传父节点可保留原归属
- `#标签` 仍走 frontmatter `tags`
- 禁止写入密钥、token、密码、私钥
