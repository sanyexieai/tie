use std::collections::HashSet;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tie_local::{
    ExportOptions, ImportStrategy, LocalWorkspace, WritePageInput, DEFAULT_EXPORT_DEPTH,
};

mod history;
mod knowledge;
mod playbooks;
mod protection;
mod scope;

pub fn install_scope(raw: Option<String>) -> Result<(), String> {
    scope::install(raw)
}

pub fn serve(root: Option<&Path>, source_id: Option<&str>) -> Result<(), String> {
    let mut runtime = McpRuntime::new(root, source_id)?;
    let mut stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    let mut buf = Vec::new();
    eprintln!("[tie] mcp ready");
    while let Some(message) = read_message(&mut stdin, &mut buf)? {
        if let Some(response) = runtime.handle(&message) {
            write_message(&mut stdout, &response)?;
        }
    }
    Ok(())
}

struct McpRuntime {
    root: Option<PathBuf>,
    source_id: Option<String>,
    workspace: Option<LocalWorkspace>,
    http: Result<Option<crate::mcp_http::HttpTransport>, String>,
    server: bool,
    local_only: bool,
    fallback_confirmed: bool,
    pending: Option<(String, String)>,
    confirmation_number: u64,
    local_owner: Option<String>,
    session_owner: Option<(String, String)>,
    origin: tie_local::identity::ChangeOrigin,
}

fn session_owner() -> Result<Option<(String, String)>, String> {
    Ok(tie_local::backend_session::read_session()?.map(|s| {
        (s.endpoint.trim().trim_end_matches('/').to_owned(), s.user_id)
    }))
}

impl McpRuntime {
    fn new(root: Option<&Path>, source_id: Option<&str>) -> Result<Self, String> {
        let local_only = match std::env::var("TIE_MCP_LOCAL_ONLY") {
            Err(std::env::VarError::NotPresent) => false,
            Ok(value) if value.is_empty() || value == "0" => false,
            Ok(value) if value == "1" => true,
            _ => return Err("TIE_MCP_LOCAL_ONLY 只能设为 0 或 1".to_owned()),
        };
        let (root, source_id) = if let Some(entry) = root {
            let (root, solution) = tie_local::resolve_workspace_entry(entry)?;
            let source_id = source_id
                .filter(|id| !id.trim().is_empty())
                .map(str::to_owned)
                .or_else(|| {
                    solution
                        .map(|solution| solution.source_id)
                        .filter(|id| !id.trim().is_empty())
                });
            (Some(root), source_id)
        } else {
            (None, source_id.map(str::to_owned))
        };
        let server = transport_name() == "http";
        if local_only && server {
            return Err("本地 MCP 模式不能与服务器 HTTP 模式同时启用".to_owned());
        }
        let workspace = if local_only {
            let root = root.as_ref().ok_or("本地 MCP 模式需要通过 TIE_WORKSPACE 或 --workspace 指定已有工作区")?;
            Some(LocalWorkspace::open(root, source_id.as_deref())?)
        } else {
            None
        };
        let http = if server || local_only {
            Ok(None)
        } else {
            crate::mcp_http::HttpTransport::from_workspace(root.as_deref())
        };
        let mut runtime = Self {
            session_owner: if !server && root.is_some() { session_owner()? } else { None },
            root,
            source_id,
            workspace,
            http,
            server,
            local_only,
            fallback_confirmed: false,
            pending: None,
            confirmation_number: 0,
            local_owner: None,
            origin: tie_local::changes::current_origin(),
        };
        // Pin the partition at connection time, even if the first call happens after logout.
        if runtime.can_use_private() {
            runtime.local_owner = tie_local::backend_session::app_data_dir()
                .and_then(|data| tie_local::private_workspace::source(&data))
                .ok().map(|source| source.id);
        }
        Ok(runtime)
    }

    fn check_local_directory(&self) -> Result<(), String> {
        if self.server { return Ok(()); }
        let Some(root) = self.root.as_deref() else { return Ok(()); };
        // A private root can only be opened by device_source() for its owner.
        tie_local::private_workspace::ensure_sync_allowed(root)?;
        let session = tie_local::backend_session::read_session()?;
        if session.is_none() && (self.local_only || self.fallback_confirmed)
            && tie_local::sync_binding::legacy_offline(root)
        {
            return Ok(());
        }
        if !tie_local::sync_binding::visible(root, session.as_ref()) {
            return Err("本地目录归属未核实，已暂停本地读取和写入。请在存储设置中核对。".into());
        }
        Ok(())
    }

    fn handle(&mut self, message: &Value) -> Option<Value> {
        if message["method"] == "tools/call" && message.get("id").is_some() {
            // Pin all content calls, including non-knowledge tools, across account changes.
            if !self.server && self.root.is_some() && session_owner().as_ref().ok() != Some(&self.session_owner) {
                self.pending = None;
                self.fallback_confirmed = false;
                return Some(json!({"jsonrpc":"2.0","id":message["id"],"result":tool_err("登录账号已变化，请重新连接 MCP".into())}));
            }
            match self.route_knowledge(message) {
                Ok(Some(response)) => return Some(response),
                Ok(None) => (),
                Err(error) => return Some(json!({"jsonrpc":"2.0","id":message["id"],"result":tool_err(error)})),
            }
        }
        self.handle_base(message)
    }

    fn handle_base(&mut self, message: &Value) -> Option<Value> {
        if message.get("id").is_none()
            || message
                .get("method")
                .and_then(Value::as_str)
                .unwrap_or("")
                .starts_with("notifications/")
        {
            return None;
        }
        let method = message.get("method").and_then(Value::as_str).unwrap_or("");
        let params = message.get("params").cloned().unwrap_or(json!({}));
        let id = message["id"].clone();
        // Keep discovery available so an Agent can ask for authorization or fallback approval.
        if method == "initialize" {
            if !self.server {
                if let Some(name) = params.pointer("/clientInfo/name").and_then(Value::as_str) {
                    self.origin.client_id = name.to_owned(); self.origin.client_name = name.to_owned();
                    self.origin.actor = name.to_owned();
                    self.origin.client_version = params.pointer("/clientInfo/version").and_then(Value::as_str).unwrap_or("").to_owned();
                }
            }
            let mut response = self.remote(message).ok().flatten().unwrap_or_else(
                || json!({ "jsonrpc": "2.0", "id": id, "result": initialize(&params) }),
            );
            if let Some(result) = response.get_mut("result") {
                let connection_instructions = if self.server {
                    "当前由服务器 HTTP MCP 提供服务。客户端只需连接 HTTP MCP，无需安装本机 Tie 或 CLI；请用 tie_doctor 确认 transport=http。HTTP 异常只报告故障，不降级到本地。本机文件登记、打开提示及导入导出不在此 HTTP 连接的能力范围内。"
                } else if self.local_only {
                    "本次接入已由 Tie 明确配置为本地 MCP，内容请求只在所选本地工作区处理。已有服务器绑定不会改变本次连接方式；本地写入后仍会尽力同步，请检查 sync.state。请用 tie_doctor 确认 transport=local。"
                } else {
                    "有服务器绑定时，内容请求优先使用 HTTP。HTTP 异常不会自动切换本地；调用 tie_connection 查看原因，并先向用户确认，获准后才能 confirm_local。无本地登录会话时请用户提供 MCP token。工具列表成功不代表 HTTP 已连通，请看 tie_doctor.transport。"
                };
                let access_instructions = match scope::current() {
                    Ok(Some(_)) => " 这次通过分享访问：只能看到别人分享给你的页面及其子页面，按各自权限读写；不能使用视图，新建页面要用 parentId 放在有编辑权限的分享页面下面。",
                    _ => " 发版、构建、部署及其他重复操作先查 tie_playbook；旧服务用 tie_search 查复用方案。操作流水标 op:操作名、run:执行标识，检查回执里的 playbooks。达到两次就提炼或更新方案，验证再复用。",
                };
                result["instructions"] = json!(format!("{connection_instructions}{access_instructions} 写入前区分通用知识和设备配置。团队、账号、设备、项目是可组合的分类维度，不授予权限。设备资料和路径默认留在任务执行设备，仅用户明确希望同步时选择 cloud。没有本机能力时提示用户，禁止用其他设备代替。严禁记录凭据。 修改已有页面前先 tie_get，把返回的 updatedAt 作为 expectedUpdatedAt 传给 tie_write，团队和分享页面必须这样做。以下视图能力适用于有工作区访问权限的连接。检索知识时，用户在看某个项目或方案就先 tie_view_list；已有合适视图时，用 tie_tree 和 tie_search 的 view 限定范围。用户要求整理或扩充视图、寻找跨项目参考时，可在其指定项目或全库中检索候选，再用 tie_get 阅读判断，不要把检索锁死在当前视图。用户要求创建视图时用 tie_view_save；anchors 可以为空，pins 可收入没有链接的页面，纯选集可设 includeSubtree=false、linkDepth=0。人工加入无需理由；purpose 和 notes 都可省略，Agent 可按用户目的提供参考说明。增补、排除、恢复或更新说明用 tie_view_update_members，保留未涉及的成员；add 不会撤销明确排除，恢复须显式传 restore。tie_view_save 同一 id 会整份替换列表，适用于明确替换定义。不改页面的父子关系。否则先用 tie_tree 按层选择分类，再用 tie_search 的 root/exclude 缩小范围，必要时 tie_get 读全文。写入尽量用 parentId 归入合适的已有分类，分类非必填，不自动重排旧树。需要讨论先用 tie_signal_list，再用 tie_signal_add 留下支持/异议/修正；tie_signal_resolve 处理意见，采用前须先保存正文。加密页面的内容操作可提供本次调用的 password；它不继承客户端解锁状态，也不会授权后续调用。改变已有页面保护模式请使用 tie_page_protection，同时转换历史和讨论。"));
            }
            return Some(response);
        }
        if method == "tools/list" {
            let mut tools = tool_defs();
            knowledge::describe(&mut tools, self.can_use_private());
            if matches!(scope::current(), Ok(Some(_))) {
                tools.retain(|tool| tool["name"] != "tie_playbook");
            }
            if self.server {
                tools.retain(|tool| tool["name"] != "tie_connection");
            } else if self.root.is_none() {
                tools.retain(|tool| !host_file_tool(tool["name"].as_str().unwrap_or("")));
            }
            return Some(json!({ "jsonrpc": "2.0", "id": id, "result": { "tools": tools } }));
        }
        if method == "tools/call" && params["name"] == "tie_connection" && !self.server {
            let result = self.connection(&params["arguments"]);
            return Some(
                json!({ "jsonrpc": "2.0", "id": id, "result": match result { Ok(value) => tool_ok(value), Err(error) => tool_err(error) } }),
            );
        }
        let host_file = local_only_request(message);
        let vault_request = message.get("method").and_then(Value::as_str) == Some("tools/call")
            && vault_tool(params["name"].as_str().unwrap_or(""));
        let probe = json!({ "jsonrpc": "2.0", "id": "tie-host-file-probe", "method": "ping" });
        match self.remote(if host_file { &probe } else { message }) {
            Ok(Some(response)) if !host_file => return Some(response),
            Ok(None) if vault_request => {
                return Some(json!({
                    "jsonrpc": "2.0", "id": id, "result": tool_err("凭据库需要服务器 HTTP MCP；不会读取本地页面或凭据文件。请先绑定服务器。".into())
                }))
            }
            Ok(_) => {}
            Err(reason) if vault_request => {
                return Some(json!({
                    "jsonrpc": "2.0", "id": id, "result": tool_err(format!("凭据库 HTTP 连接失败，未降级本地：{reason}"))
                }))
            }
            Err(reason) if !self.fallback_confirmed => {
                let details = self.fallback_error(&reason);
                return Some(if method == "tools/call" {
                    json!({ "jsonrpc": "2.0", "id": id, "result": tool_ok_error(details) })
                } else {
                    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32001, "message": "HTTP MCP 不可用，未自动降级", "data": details } })
                });
            }
            Err(_) => {}
        }
        if let Err(error) = self.check_local_directory() {
            return Some(json!({ "jsonrpc": "2.0", "id": id, "result": tool_err(error) }));
        }
        if self.workspace.is_none() {
            let opened = match &self.root {
                Some(root) => LocalWorkspace::open(root, self.source_id.as_deref()),
                None => Err("未配置本地工作区或 HTTP 服务器。远程接入请提供 TIE_MCP_URL 和用户签发的 MCP token。".to_owned()),
            };
            match opened {
                Ok(workspace) => self.workspace = Some(workspace),
                Err(error) => {
                    return Some(json!({ "jsonrpc": "2.0", "id": id, "result": tool_err(error) }))
                }
            }
        }
        let ws = self.workspace.as_ref().expect("local workspace opened");
        let mut response = tie_local::changes::with_change_context(self.origin.clone(), None, false, || Ok(dispatch_message(ws, message))).ok()??;
        if !self.server
            && local_write_request(message)
            && response.pointer("/result/isError").and_then(Value::as_bool) == Some(false)
        {
            attach_sync(&mut response, sync_after_write(ws));
        }
        Some(response)
    }

    fn refresh_transport(&mut self) {
        if !self.local_only && !self.server {
            let updated = crate::mcp_http::HttpTransport::from_workspace(self.root.as_deref());
            let endpoint = |http: &Result<Option<crate::mcp_http::HttpTransport>, String>| {
                http.as_ref()
                    .ok()
                    .and_then(Option::as_ref)
                    .map(|http| http.endpoint().to_owned())
            };
            if endpoint(&updated) != endpoint(&self.http) {
                self.fallback_confirmed = false;
                self.pending = None;
            }
            self.http = updated;
        }
    }

    fn remote(&mut self, message: &Value) -> Result<Option<Value>, String> {
        if self.local_only { return Ok(None); }
        self.refresh_transport();
        self.send_remote(message)
    }

    fn send_remote(&mut self, message: &Value) -> Result<Option<Value>, String> {
        if matches!(&self.http, Ok(None)) { return Ok(None); }
        let response = tie_local::changes::with_change_context(self.origin.clone(), None, false, || match &self.http {
            Ok(Some(http)) => http.request(message),
            Ok(None) => unreachable!(),
            Err(error) => Err(error.clone()),
        }).map(|value| value);
        match response {
            Ok(response) => {
                self.fallback_confirmed = false;
                self.pending = None;
                Ok(Some(response))
            }
            Err(error) => {
                if self.pending.is_none() {
                    self.confirmation_number += 1;
                    self.pending = Some((
                        format!("local-{}-{}", std::process::id(), self.confirmation_number),
                        error.clone(),
                    ));
                } else if let Some((_, reason)) = &mut self.pending {
                    *reason = error.clone();
                }
                Err(error)
            }
        }
    }

    fn fallback_error(&self, reason: &str) -> Value {
        json!({
            "code": if self.root.is_some() { "HTTP_FALLBACK_CONFIRMATION_REQUIRED" } else { "HTTP_CONNECTION_REQUIRED" },
            "reason": reason,
            "transport": "http",
            "authorizationRequired": reason.starts_with("MCP_AUTH_"),
            "localFallbackAllowed": false,
            "confirmationId": self.root.as_ref().and_then(|_| self.pending.as_ref().map(|(id, _)| id)),
            "next": if reason.starts_with("MCP_AUTH_") {
                "请由用户主动提供此服务器的 MCP token（私有 TIE_MCP_TOKEN_FILE），或重新登录。没有本地工作区时无法降级；有本地工作区且用户明确同意降级后，才可调用 tie_connection(action=confirm_local, confirmationId=本次编号, confirmed=true)。禁止 Agent 自行确认。"
            } else if self.root.is_some() {
                "尚未读写本地。请向用户说明 HTTP 失败原因与本地数据可能尚未同步，询问是否同意降级。用户明确同意后调用 tie_connection(action=confirm_local, confirmationId=本次编号, confirmed=true)，再重试原请求；禁止由 Agent 自行确认。"
            } else {
                "没有本地工作区，无法降级。请恢复服务器连接；没有可用登录会话时，由用户主动提供 MCP token。"
            }
        })
    }

    fn connection(&mut self, args: &Value) -> Result<Value, String> {
        match str_arg(args, "action").unwrap_or("status") {
            "confirm_local" => {
                let (id, _) = self
                    .pending
                    .as_ref()
                    .ok_or("没有等待用户确认的 HTTP 故障")?;
                if self.root.is_none() {
                    return Err("没有本地工作区，无法降级".into());
                }
                if args.get("confirmed").and_then(Value::as_bool) != Some(true)
                    || str_arg(args, "confirmationId") != Some(id.as_str())
                {
                    return Err("只有用户明确同意本次降级后，才能携带对应 confirmationId 和 confirmed=true 确认".into());
                }
                self.fallback_confirmed = true;
                Ok(
                    json!({ "transport": "local", "confirmed": true, "scope": "当前故障期；HTTP 恢复后自动撤销", "next": "重试原请求；仍会先尝试 HTTP，失败时才使用本地工作区" }),
                )
            }
            "status" => {
                let probe =
                    json!({ "jsonrpc": "2.0", "id": "tie-connection-probe", "method": "ping" });
                match self.remote(&probe) {
                    Ok(Some(_)) => {
                        let http = self
                            .http
                            .as_ref()
                            .ok()
                            .and_then(Option::as_ref)
                            .expect("remote");
                        Ok(
                            json!({ "ok": true, "transport": "http", "endpoint": http.endpoint(), "authorization": http.auth_kind(), "localFallbackAllowed": false }),
                        )
                    }
                    Ok(None) => Ok(
                        json!({ "ok": self.root.is_some(), "transport": "local", "mode": "local_only", "workspaceConfigured": self.root.is_some() }),
                    ),
                    Err(error) => {
                        let mut value = self.fallback_error(&error);
                        value["localFallbackAllowed"] = json!(self.fallback_confirmed);
                        Ok(value)
                    }
                }
            }
            _ => Err("action 只能是 status 或 confirm_local".into()),
        }
    }
}

fn initialize(params: &Value) -> Value {
    json!({
        "protocolVersion": params.get("protocolVersion").and_then(Value::as_str).unwrap_or("2025-06-18"),
        "capabilities": { "tools": { "listChanged": false } },
        "serverInfo": { "name": "tie", "version": env!("CARGO_PKG_VERSION") }
    })
}

fn host_file_tool(name: &str) -> bool {
    matches!(
        name,
        "tie_file_ingest" | "tie_file_open_hint" | "tie_export" | "tie_import"
    )
}

fn vault_tool(name: &str) -> bool {
    matches!(
        name,
        "tie_secret_search" | "tie_secret_use" | "tie_secret_usage"
    )
}

fn local_only_request(message: &Value) -> bool {
    message.get("method").and_then(Value::as_str) == Some("tools/list")
        || (message.get("method").and_then(Value::as_str) == Some("tools/call")
            && host_file_tool(
                message
                    .pointer("/params/name")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
            ))
}

fn local_write_request(message: &Value) -> bool {
    message.get("method").and_then(Value::as_str) == Some("tools/call")
        && (matches!(
            message.pointer("/params/name").and_then(Value::as_str),
            Some("tie_write" | "tie_restore" | "tie_import" | "tie_file_ingest" | "tie_signal_add" | "tie_signal_resolve" | "tie_view_save" | "tie_view_update_members" | "tie_view_delete")
        ) || (message.pointer("/params/name").and_then(Value::as_str) == Some("tie_page_protection")
            && message.pointer("/params/arguments/action").and_then(Value::as_str) == Some("convert")))
}

fn tool_ok_error(value: Value) -> Value {
    let mut result = tool_ok(value);
    result["isError"] = json!(true);
    result
}

fn sync_after_write(ws: &LocalWorkspace) -> Value {
    if tie_cli::backend_sync::mcp_http_target(ws.root()).is_none() {
        return json!({ "state": "skipped", "reason": "没有绑定服务器，已保存到本地" });
    }
    match tie_cli::backend_sync::sync_workspace(ws) {
        Ok(mut report) => {
            // GUI refresh payloads do not belong in an Agent's write receipt.
            report.changed_pages.clear();
            report.local_versions = None;
            json!({ "state": if report.conflicts.is_empty() { "synced" } else { "pending" }, "report": report })
        }
        Err(_) => {
            json!({ "state": "pending", "reason": "本地写入成功，同步未完成。请检查服务器与登录状态后重试 tie sync。" })
        }
    }
}

fn attach_sync(response: &mut Value, sync: Value) {
    if let Some(content) = response
        .pointer_mut("/result/content")
        .and_then(Value::as_array_mut)
    {
        if let Some(text) = content.iter_mut().find_map(|item| item.get_mut("text")) {
            if let Some(mut value) = text
                .as_str()
                .and_then(|text| serde_json::from_str::<Value>(text).ok())
            {
                value["sync"] = sync;
                *text = json!(serde_json::to_string_pretty(&value).unwrap_or_default());
            }
        }
    }
}

fn dispatch_message(ws: &LocalWorkspace, message: &Value) -> Option<Value> {
    let method = message.get("method").and_then(Value::as_str).unwrap_or("");
    if method.starts_with("notifications/") || message.get("id").is_none() {
        return None;
    }
    let id = message.get("id").cloned().unwrap_or(Value::Null);
    let params = message.get("params").cloned().unwrap_or(json!({}));
    match dispatch(ws, method, &params) {
        Ok(result) => Some(json!({ "jsonrpc": "2.0", "id": id, "result": result })),
        Err(error) => Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32603, "message": error }
        })),
    }
}

fn dispatch(ws: &LocalWorkspace, method: &str, params: &Value) -> Result<Value, String> {
    match method {
        "initialize" => Ok(initialize(params)),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tool_defs() })),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            match call_tool(ws, name, &args) {
                Ok(value) => Ok(tool_ok(value)),
                Err(error) => Ok(tool_err(error)),
            }
        }
        _ => Err(format!("未知方法：{method}")),
    }
}

fn tool_ok(value: Value) -> Value {
    json!({
        "content": [{ "type": "text", "text": serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string()) }],
        "isError": false
    })
}

fn tool_err(error: String) -> Value {
    json!({
        "content": [{ "type": "text", "text": error }],
        "isError": true
    })
}

fn tool_defs() -> Vec<Value> {
    let mut tools = vec![
        tool("tie_connection", "查看服务器连接。HTTP 异常需要先向用户询问是否降级；仅在用户明确同意后调用 confirm_local，禁止 Agent 自行确认。", obj_props(json!({
            "action": { "type": "string", "enum": ["status", "confirm_local"] },
            "confirmationId": { "type": "string" },
            "confirmed": { "type": "boolean", "description": "仅在用户明确同意当前故障期降级后设为 true" }
        }))),
        tool("tie_doctor", "诊断当前 MCP 通道与工作区，检查 transport 和格式状态。升级出问题时先调这个。", json!({ "type": "object", "properties": {} })),
        tool("tie_list_recent", "列出最近更新的页面，可限定分类子树并排除无关分支。先用 tie_tree 按层选择分类。", obj_props(json!({
            "limit": { "type": "integer", "description": "返回条数，默认 20" },
            "tag": { "type": "string", "description": "按标签精确过滤" },
            "root": { "type": "string", "description": "分类节点 ID 或唯一标题，包含该节点及全部后代；省略时不限定" },
            "exclude": { "type": "array", "items": { "type": "string" }, "description": "忽略这些节点及各自全部后代；优先使用节点 ID" },
            "view": { "type": "string", "description": "视图 id。只保留该视图的页面，再应用 root 和 exclude" }
        }))),
        tool("tie_search", "按需用自然语言或关键词混合搜索，优先复用已有摘录，需全文再 tie_get。做项目或看方案时传 view，只在该视图里搜。root 限定相关子树，exclude 忽略无关分支；结果带分类路径。加密页面默认仅搜索元数据；提供 password 时只在本次查询内尝试解锁相关正文，不保存密码或授权。", obj_props(json!({
            "mode": { "type": "string", "enum": ["hybrid", "lexical"], "description": "默认 hybrid 融合全文和本地语义，lexical 只查全文。引号和排除词使用严格全文匹配。" },
            "query": { "type": "string", "description": "多个词需同时出现（没有结果时退为任一出现）；\"短语\" 要求原样连续出现；-词 排除；tag:名称 或 #名称 按标签过滤。中文任意两字以上子串都能命中" },
            "tag": { "type": "string" },
            "limit": { "type": "integer" },
            "root": { "type": "string", "description": "分类节点 ID 或唯一标题，包含该节点及全部后代；省略时搜索全库" },
            "exclude": { "type": "array", "items": { "type": "string" }, "description": "排除节点及其全部后代；在评分及结果数量限制前裁剪" },
            "view": { "type": "string", "description": "视图 id。只在该视图的页面里搜索，再应用 root 和 exclude" }
        }))),
        tool("tie_get", "按页面 id 或精确标题读取全文；加密页面默认返回 locked: true 和密文，提供 password 后仅本次调用返回解密正文", obj_props(json!({
            "id_or_title": { "type": "string" }
        }))),
        tool("tie_page_protection", "查看页面保护状态，或将普通页面与加密页面互相转换。convert 必须提供 password；同时转换正文、历史、讨论和图片，保留页面身份。密码仅用于本次调用，不保存，不继承客户端解锁状态。", json!({
            "type": "object", "required": ["id_or_title"], "properties": {
                "id_or_title": { "type": "string" },
                "action": { "type": "string", "enum": ["status", "convert"], "default": "status" },
                "encrypted": { "type": "boolean", "description": "convert 的目标模式：true 加密，false 转为普通页面" },
                "password": { "type": "string", "writeOnly": true, "description": "页面密码，仅本次调用使用；HTTP MCP 会在服务器内存中使用，不保存到页面、历史或日志" },
                "expectedUpdatedAt": { "type": "string" }
            }
        })),
        tool("tie_history", "列出页面已保存的历史版本，最新在前；每页最多保留 80 份。返回版本 ID、时间和标题，不返回正文。", json!({
            "type": "object", "required": ["id_or_title"], "properties": {
                "id_or_title": { "type": "string" },
                "limit": { "type": "integer", "minimum": 1, "maximum": 80, "default": 20 }
            }
        })),
        tool("tie_revision_get", "读取页面指定历史版本的完整内容；revisionId 从 tie_history 获取。", json!({
            "type": "object", "required": ["id_or_title", "revisionId"], "properties": {
                "id_or_title": { "type": "string" },
                "revisionId": { "type": "string" }
            }
        })),
        tool("tie_diff", "比较历史版本与当前页面（默认）或另一历史版本。返回正文 unified diff、元数据变化和当前 updatedAt，供恢复前核对。", json!({
            "type": "object", "required": ["id_or_title", "revisionId"], "properties": {
                "id_or_title": { "type": "string" },
                "revisionId": { "type": "string" },
                "compareTo": { "type": "string", "description": "另一版本 ID；省略或 current 表示当前页面" }
            }
        })),
        tool("tie_restore", "将整页恢复到指定历史版本，先保留当前内容。建议先 tie_diff 核对并传 expectedUpdatedAt，防止覆盖后续修改。本地恢复后尽力同步一次，查看 sync.state 确认同步结果。", json!({
            "type": "object", "required": ["id_or_title", "revisionId"], "properties": {
                "id_or_title": { "type": "string" },
                "revisionId": { "type": "string" },
                "expectedUpdatedAt": { "type": "string", "description": "来自 tie_get.updatedAt 或 tie_diff.currentUpdatedAt；当前版本不匹配时拒绝恢复" },
                "actor": { "type": "string", "description": "执行恢复的 Agent 名" }
            }
        })),
        tool("tie_secret_search", "通过服务器搜索当前工作区凭据元数据，不返回明文。返回 secretRef 等；本人在 /me/ 凭据库管理和授权。凭据请求不会降级本地。", json!({
            "type": "object", "additionalProperties": false, "properties": {
                "query": { "type": "string" }, "service": { "type": "string" }, "environment": { "type": "string" },
                "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 }
            }
        })),
        tool("tie_secret_use", "通过服务器使用已获授权的凭据执行本人配置的固定 HTTP 操作，不返回明文，不允许更换目标或请求内容。缺授权时请本人在 /me/ 凭据库授权当前 MCP 令牌或登录会话，不能自行授权。", json!({
            "type": "object", "additionalProperties": false, "required": ["secretRef"], "properties": {
                "secretRef": { "type": "string" }, "grantId": { "type": "string" }
            }
        })),
        tool("tie_secret_usage", "通过服务器查看当前 MCP 令牌或会话在此工作区的凭据使用记录，不返回凭据或上游原文。", json!({
            "type": "object", "additionalProperties": false, "properties": {
                "secretRef": { "type": "string" },
                "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 }
            }
        })),
        tool("tie_related", "查看出链、入链、子页和同标签页面", obj_props(json!({
            "id_or_title": { "type": "string" }
        }))),
        tool("tie_changes", "列出页面真实持久化变更及客户端/设备来源。", obj_props(json!({"id_or_title":{"type":"string"}}))),
        tool("tie_signal_list", "列出页面讨论、回复及处理状态。", obj_props(json!({"id_or_title":{"type":"string"}}))),
        tool("tie_signal_add", "添加页面意见或回复；使用当前页面updatedAt作为baseUpdatedAt，不自动改正文。", obj_props(json!({"id_or_title":{"type":"string"},"id":{"type":"string"},"body":{"type":"string"},"quote":{"type":"string"},"opinionKind":{"type":"string","enum":["objection","correction","support"]},"baseUpdatedAt":{"type":"string"},"replyTo":{"type":"string"}}))),
        tool("tie_signal_resolve", "处理意见：resolved/adopted/withdrawn。adopted必须先保存实际修改并传当前appliedUpdatedAt，不自动替换正文。", obj_props(json!({"id_or_title":{"type":"string"},"id":{"type":"string"},"status":{"type":"string","enum":["resolved","adopted","withdrawn"]},"resolutionNote":{"type":"string"},"appliedUpdatedAt":{"type":"string"}}))),
        tool("tie_write", "写入知识。已完成的操作流水同时标 op:操作名 和 run:执行标识 时，个人库在第二次独立执行后自动保存缺失的复用方案草稿。检查回执 playbooks 并核验。尽量先用 tie_tree 逐级选择已有分类，通过 parentId 归类；分类非必填，不自动重排旧树。不要手写 frontmatter，不要写「我」当 actor。", obj_props(json!({
            "title": { "type": "string" },
            "markdown": { "type": "string" },
            "body": { "type": "string" },
            "pageId": { "type": "string" },
            "tags": { "type": "array", "items": { "type": "string" } },
            "parentId": { "type": ["string", "null"], "description": "建议指定最合适的分类节点 ID；省略不强制分类，更新时保留原归属；null 明确放到顶层" },
            "parentTitle": { "type": "string", "description": "父分类标题；有重名时应改用明确的 parentId" },
            "kind": { "type": "string" },
            "matchTitle": { "type": "boolean" },
            "icon": { "type": "string" },
            "expectedUpdatedAt": { "type": "string", "description": "修改已有页面时传 tie_get 返回的 updatedAt；页面期间被别人改过则拒绝写入。团队和分享页面必须传" },
            "actor": { "type": "string", "description": "Agent 名。不要写「我」" },
            "encrypted": { "type": "boolean", "description": "新建加密页时设为 true；已有页面改变保护模式请使用 tie_page_protection" }
        }))),
        tool("tie_tree", "按层浏览知识分类，不返回正文。先 depth=1 看顶层，再用 root 节点 ID、depth=2 逐级展开；childCount 与 childrenTruncated 表示是否还有未展开子节点。传 view 时只浏览该视图里的页面。", obj_props(json!({
            "root": { "type": "string", "description": "分类节点 ID 或唯一标题；该节点计为第一层" },
            "depth": { "type": "integer", "minimum": 1, "maximum": 8, "default": 2, "description": "返回层数，默认 2；1 只返回当前根级" },
            "view": { "type": "string", "description": "视图 id。只返回这个视图里的页面，父页不在视图中时就挂到顶层" }
        }))),
        tool("tie_view_list", "列出工作区里的视图。视图是一组相关页面的镜头，不移动页面。做项目或看方案时先找已有视图。", json!({ "type": "object", "properties": {} })),
        tool("tie_playbook", "开始重复操作前按操作名查找可复用方案。传 view 或项目根页面 ID 统计该范围的独立执行，省略时只查通用方案。只读，不执行脚本。", json!({
            "type": "object", "required": ["operation"], "properties": {
                "operation":{"type":"string","description":"与 op: 标签对应的操作名，例如 release、deploy、remote-build 或自定义名称"},
                "view":{"type":"string","description":"项目视图 ID，与 root 二选一"},
                "root":{"type":"string","description":"项目根页面 ID，与 view 二选一"}
            }
        })),
        tool("tie_view_resolve", "解析一个视图，返回纳入的页面以及规则来源：anchor 锚点、subtree 子树、link 出链、pin 固定收入；存在可选参考说明时返回 note。另见 playbooks 中待沉淀和可复用的方案。", json!({
            "type": "object", "required": ["id"], "properties": { "id": { "type": "string" } }
        })),
        tool("tie_view_save", "新建或整份替换视图，不改原页面。anchors 可为空，pins 可组成没有链接的页面选集；默认含锚点子树和 1 跳出链。excludedPages 只排除该页，excludes 排除该页及其后代。用途 purpose 和每页说明 notes 均可省略。增量整理优先用 tie_view_update_members，避免整份替换人工选择。", json!({
            "type": "object", "required": ["title"], "properties": {
                "id": { "type": "string", "description": "已有视图 id；省略则新建" },
                "title": { "type": "string" },
                "anchors": { "type": "array", "items": { "type": "string" }, "description": "锚点页面 id" },
                "includeSubtree": { "type": "boolean", "default": true },
                "linkDepth": { "type": "integer", "minimum": 0, "maximum": 4, "default": 1, "description": "0 不跟随引用；大于 0 跟随全部出链" },
                "pins": { "type": "array", "items": { "type": "string" } },
                "excludes": { "type": "array", "items": { "type": "string" } },
                "excludedPages": { "type": "array", "items": { "type": "string" } },
                "purpose": { "type": "string", "description": "可选的视图用途，不是创建条件" },
                "notes": { "type": "object", "additionalProperties": { "type": "string" }, "description": "可选的页面ID到参考说明映射；人工整理无需填写" }
            }
        })),
        tool("tie_view_update_members", "增量整理视图，不改原页和未涉及的成员。add 固定收入页面，不会撤销已有排除；unpin 仅取消固定；exclude 仅排除此页，excludeSubtrees 排除此页及其后代；restore 显式恢复对应排除。notes 可省略，空字符串清除该页说明。", json!({
            "type": "object", "required": ["id"], "properties": {
                "id": { "type": "string" },
                "add": { "type": "array", "items": { "type": "string" } },
                "unpin": { "type": "array", "items": { "type": "string" } },
                "exclude": { "type": "array", "items": { "type": "string" } },
                "excludeSubtrees": { "type": "array", "items": { "type": "string" } },
                "restore": { "type": "array", "items": { "type": "string" } },
                "notes": { "type": "object", "additionalProperties": { "type": "string" } }
            }
        })),
        tool("tie_view_delete", "删除视图定义，不删除页面。", json!({
            "type": "object", "required": ["id"], "properties": { "id": { "type": "string" } }
        })),
        tool("tie_export", "导出页面闭包到目录", obj_props(json!({
            "page": { "type": "string" },
            "depth": { "type": "integer" },
            "withChildren": { "type": "boolean" },
            "out": { "type": "string" }
        }))),
        tool("tie_import", "导入 tie_export 目录", obj_props(json!({
            "path": { "type": "string" },
            "strategy": { "type": "string", "description": "skip | overwrite | new-id" }
        }))),
        tool("tie_file_ingest", "登记外部文件或目录", obj_props(json!({
            "path": { "type": "string" },
            "mode": { "type": "string", "description": "link 或 copy" },
            "title": { "type": "string" }
        }))),
        tool("tie_file_get", "按 fileId 读文件元数据", obj_props(json!({ "fileId": { "type": "string" } }))),
        tool("tie_file_list", "列出已登记文件", obj_props(json!({
            "query": { "type": "string" },
            "ext": { "type": "string" },
            "limit": { "type": "integer" }
        }))),
        tool("tie_file_open_hint", "返回可打开路径，不替用户打开", obj_props(json!({ "fileId": { "type": "string" } }))),
        tool("tie_migration_status", "查询迁移 stamp 与需 Agent 收尾的残留", obj_props(json!({
            "migrationId": { "type": "string" },
            "limit": { "type": "integer" }
        }))),
    ];
    for tool in &mut tools {
        if matches!(tool["name"].as_str(), Some("tie_list_recent" | "tie_search" | "tie_get" | "tie_related" | "tie_revision_get" | "tie_diff" | "tie_restore" | "tie_changes" | "tie_signal_list" | "tie_signal_add" | "tie_signal_resolve" | "tie_write")) {
            tool["inputSchema"]["properties"]["password"] = json!({ "type": "string", "writeOnly": true,
                "description": "页面解锁密码，仅本次工具调用使用；不继承客户端授权，不保存。HTTP 模式在服务器内存中完成解密。" });
        }
        let required = match tool["name"].as_str() { Some("tie_signal_add") => Some(json!(["id_or_title","body","baseUpdatedAt","opinionKind"])), Some("tie_signal_resolve") => Some(json!(["id_or_title","id","status"])), Some("tie_changes" | "tie_signal_list") => Some(json!(["id_or_title"])), _ => None };
        if let Some(required) = required { tool["inputSchema"]["required"] = required; }
    }
    tools
}

fn tool(name: &str, description: &str, input_schema: Value) -> Value {
    json!({ "name": name, "description": description, "inputSchema": input_schema })
}

fn obj_props(properties: Value) -> Value {
    json!({ "type": "object", "properties": properties })
}

fn call_tool(ws: &LocalWorkspace, name: &str, args: &Value) -> Result<Value, String> {
    let Some(scope) = scope::current()? else { return call_tool_in(ws, name, args, None) };
    let args = scope.authorize(ws, name, args)?;
    if name == "tie_doctor" {
        return Ok(json!({
            "ok": true,
            "backend": "tie",
            "transport": transport_name(),
            "access": "share",
            "next": "这次通过分享访问：只能看到分享给你的页面和它们的子页面，按各自权限读写",
        }));
    }
    let ids = scope.page_ids(ws)?;
    let mut value = call_tool_in(ws, name, &args, Some(&ids))?;
    if matches!(name, "tie_search" | "tie_list_recent") {
        scope.trim_breadcrumbs(&ids, &mut value);
    }
    Ok(value)
}

fn call_tool_in(ws: &LocalWorkspace, name: &str, args: &Value, scoped: Option<&HashSet<String>>) -> Result<Value, String> {
    match name {
        "tie_secret_search" | "tie_secret_use" | "tie_secret_usage" => {
            Err("凭据工具由服务器 HTTP MCP 提供，不支持本地降级或通过 CLI 读取明文。".into())
        }
        "tie_doctor" => doctor(ws),
        "tie_page_protection" => protection::call(ws, args),
        "tie_internal_protection_read" | "tie_internal_protection_replace" => protection::internal(ws, name, args),
        "tie_list_recent" => {
            let limit = int_arg(args, "limit", 20);
            let (root, exclude) = search_scope_args(args)?;
            let only = allowed_ids(view_ids(ws, args)?, scoped);
            let hits = ws.search_scoped_filtered("", str_arg(args, "tag"), limit, false, root, &exclude, protection::password(args)?, only.as_ref())?;
            Ok(json!(flatten_hits(hits)))
        }
        "tie_search" => {
            let query = str_arg(args, "query").unwrap_or("");
            let limit = int_arg(args, "limit", 12);
            let (root, exclude) = search_scope_args(args)?;
            let mut only = allowed_ids(view_ids(ws, args)?, scoped);
            let mut scope = json!({ "root": root, "exclude": exclude, "view": optional_string_arg(args, "view")? });
            // The server can only narrow an existing scope. An empty set matches no pages.
            if let Some(ids) = args.get("onlyPageIds") {
                let restricted = knowledge::restricted_ids(ids)?;
                only = allowed_ids(only, Some(&restricted));
                scope["restrictedVersion"] = json!(1);
            }
            let mode = match optional_string_arg(args, "mode")? {
                None | Some("hybrid") => tie_local::SearchMode::Hybrid,
                Some("lexical") => tie_local::SearchMode::Lexical,
                _ => return Err("mode 只支持 hybrid 或 lexical".into()),
            };
            let hits = ws.search_with_mode(query, str_arg(args, "tag"), limit, false, root, &exclude, protection::password(args)?, only.as_ref(), mode)?;
            Ok(json!({
                "workspace": ws.root().display().to_string(),
                "backend": "tie",
                "scope": scope,
                "results": flatten_hits(hits)
            }))
        }
        "tie_get" => {
            let key = required_str(args, "id_or_title")?;
            let page = ws
                .resolve(key)?
                .ok_or_else(|| format!("页面不存在：{key}"))?;
            let path = format!("pages/{}.md", page.id);
            let mut value = protection::reveal(page, args)?;
            value["path"] = json!(path);
            value["backend"] = json!("tie");
            Ok(value)
        }
        "tie_related" => {
            let key = required_str(args, "id_or_title")?;
            Ok(serde_json::to_value(ws.related_authorized(key, protection::password(args)?)?).map_err(|error| error.to_string())?)
        }
        "tie_history" => {
            let key = required_str(args, "id_or_title")?;
            let limit = match args.get("limit") {
                None => 20,
                Some(value) => value
                    .as_u64()
                    .filter(|limit| (1..=80).contains(limit))
                    .ok_or("limit 必须是 1 到 80 的整数")? as usize,
            };
            let mut revisions = ws.list_revisions(key)?;
            revisions.truncate(limit);
            Ok(json!(revisions))
        }
        "tie_revision_get" => {
            let key = required_str(args, "id_or_title")?;
            let revision_id = required_str(args, "revisionId")?;
            let revision = ws.get_revision(key, revision_id)?;
            if ws.get_by_id(&revision.id)?.is_some_and(|page| tie_local::is_encrypted_markdown(&page.markdown))
                && !tie_local::is_encrypted_markdown(&revision.markdown) {
                protection::check_page(ws, &revision.id, args)?;
            }
            protection::reveal(revision, args)
        }
        "tie_diff" => history::diff(
            ws,
            required_str(args, "id_or_title")?,
            required_str(args, "revisionId")?,
            optional_string_arg(args, "compareTo")?,
            protection::password(args)?,
        ),
        "tie_restore" => restore_page(ws, args),
        "tie_changes" | "tie_signal_list" | "tie_signal_add" | "tie_signal_resolve" => {
            let key = required_str(args, "id_or_title")?;
            let page_id = if let Some(page) = ws.get_by_id(key)? { page.id } else {
                let mut matches = ws.load_all(false)?.into_iter().filter(|page| page.title.eq_ignore_ascii_case(key));
                if let Some(page) = matches.next() { if matches.next().is_some() { return Err("页面标题不唯一，请使用页面ID".into()); } page.id }
                else if matches!(name, "tie_changes" | "tie_signal_list") && !tie_local::changes::list_reviews(ws.root(), key)?.entries.is_empty() { key.to_owned() }
                else { return Err("页面不存在".into()); }
            };
            let protected = ws.get_by_id(&page_id)?.is_some_and(|page| tie_local::is_encrypted_markdown(&page.markdown));
            let mut file = if name == "tie_signal_add" {
                let id = str_owned(args, "id").unwrap_or_else(|| format!("op_{}", tie_local::revision_id()));
                let origin = tie_local::changes::current_origin();
                if !matches!(required_str(args,"opinionKind")?, "objection" | "correction" | "support") { return Err("意见类型无效".into()); }
                let quote = optional_string_arg(args,"quote")?.unwrap_or("");
                let body = required_str(args,"body")?;
                let (quote, body) = if protected && (!tie_local::is_encrypted_markdown(body) || protection::password(args)?.is_some()) {
                    let password = protection::require_password(args).map_err(|_| "加密页面的讨论内容需要先解锁并加密后保存，请提供本次调用的 password".to_owned())?;
                    protection::check_page(ws, &page_id, args)?;
                    let file = tie_local::encryption::protect_reviews(tie_local::changes::ReviewFile { entries: vec![tie_local::changes::ReviewEntry {
                        kind: "opinion".into(), quote: quote.into(), body: body.into(), ..Default::default()
                    }] }, password)?;
                    let entry = &file.entries[0];
                    (entry.quote.clone(), entry.body.clone())
                } else { (quote.to_owned(), body.to_owned()) };
                tie_local::changes::add_signal(ws.root(), &page_id, &id, &origin.actor.clone(), required_str(args,"opinionKind")?, &quote, &body, required_str(args,"baseUpdatedAt")?, optional_string_arg(args,"replyTo")?, Some(origin), None)?
            } else if name == "tie_signal_resolve" {
                let note = optional_string_arg(args,"resolutionNote")?;
                let note = if protected && (protection::password(args)?.is_some() || note.is_some_and(|note| !tie_local::is_encrypted_markdown(note))) {
                    protection::check_page(ws, &page_id, args)?;
                    note.map(|note| tie_local::encryption::encrypt_markdown(note, protection::require_password(args)?)).transpose()?
                } else { note.map(str::to_owned) };
                tie_local::changes::resolve_signal(ws.root(), &page_id, required_str(args,"id")?, required_str(args,"status")?, note.as_deref(), optional_string_arg(args,"appliedUpdatedAt")?, Some(tie_local::changes::current_origin()))?
            } else { tie_local::changes::list_reviews(ws.root(), &page_id)? };
            if name == "tie_changes" { file.entries.retain(|entry| entry.kind == "change"); }
            if name == "tie_signal_list" { file.entries.retain(|entry| entry.kind == "opinion"); }
            protection::reveal_reviews(ws, &page_id, file, args)
        }
        "tie_write" => write_page(ws, args),
        "tie_tree" => {
            let root = optional_string_arg(args, "root")?;
            let depth = match args.get("depth") {
                None => 2,
                Some(value) => value
                    .as_u64()
                    .filter(|depth| (1..=8).contains(depth))
                    .ok_or("depth 必须是 1 到 8 的整数")? as usize,
            };
            let only = allowed_ids(view_ids(ws, args)?, scoped);
            let outline = match &only {
                Some(ids) => ws.tree_outline_in(root, depth, ids)?,
                None => ws.tree_outline(root, depth)?,
            };
            Ok(serde_json::to_value(outline).map_err(|e| e.to_string())?)
        }
        "tie_view_list" => Ok(serde_json::to_value(ws.list_views()?).map_err(|error| error.to_string())?),
        "tie_view_resolve" => playbooks::view(ws, required_str(args, "id")?),
        "tie_playbook" if scoped.is_none() => playbooks::lookup(ws, args),
        "tie_view_delete" => {
            let id = required_str(args, "id")?;
            ws.delete_view(id)?;
            Ok(json!({ "deleted": id }))
        }
        "tie_view_save" => {
            let view = tie_local::ViewDefinition {
                id: optional_string_arg(args, "id")?.unwrap_or("").to_owned(),
                title: required_str(args, "title")?.to_owned(),
                anchors: string_list(args, "anchors")?,
                include_subtree: match args.get("includeSubtree") {
                    None => true,
                    Some(Value::Bool(value)) => *value,
                    Some(_) => return Err("includeSubtree 必须是布尔值".into()),
                },
                link_depth: match args.get("linkDepth") {
                    None | Some(Value::Null) => 1,
                    Some(value) => value.as_u64().filter(|depth| *depth <= 4).ok_or("linkDepth 必须是 0 到 4 的整数")? as usize,
                },
                pins: string_list(args, "pins")?,
                excludes: string_list(args, "excludes")?,
                excluded_pages: string_list(args, "excludedPages")?,
                purpose: match args.get("purpose") {
                    None | Some(Value::Null) => String::new(),
                    Some(Value::String(value)) => value.trim().to_owned(),
                    Some(_) => return Err("purpose 必须是字符串".into()),
                },
                notes: args.get("notes").filter(|value| !value.is_null()).map(|value| serde_json::from_value(value.clone()))
                    .transpose().map_err(|error| format!("notes 必须是页面ID到字符串的映射：{error}"))?.unwrap_or_default(),
            };
            Ok(serde_json::to_value(ws.save_view(view)?).map_err(|error| error.to_string())?)
        }
        "tie_view_update_members" => {
            let id = required_str(args, "id")?;
            let mut patch = args.as_object().ok_or("成员更新必须是对象")?.clone();
            patch.remove("id");
            let patch = serde_json::from_value::<tie_local::ViewMembersPatch>(Value::Object(patch))
                .map_err(|error| format!("成员更新参数无效：{error}"))?;
            Ok(serde_json::to_value(ws.update_view_members(id, patch)?).map_err(|error| error.to_string())?)
        }
        "tie_internal_view_replace" => {
            let view = serde_json::from_value::<tie_local::ViewDefinition>(args.get("view").cloned().ok_or("缺少 view")?)
                .map_err(|error| format!("视图定义无效：{error}"))?;
            Ok(serde_json::to_value(ws.replicate_view(view)?).map_err(|error| error.to_string())?)
        }
        "tie_export" => {
            let page = required_str(args, "page")?;
            let depth = int_arg(args, "depth", DEFAULT_EXPORT_DEPTH);
            let with_children = args
                .get("withChildren")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let out = str_arg(args, "out")
                .map(Path::new)
                .map(|path| path.to_path_buf());
            let summary = ws.export_closure(
                page,
                &ExportOptions {
                    depth,
                    with_children,
                    out,
                },
            )?;
            Ok(serde_json::to_value(summary).map_err(|error| error.to_string())?)
        }
        "tie_import" => {
            let path = required_str(args, "path")?;
            let strategy = str_arg(args, "strategy")
                .unwrap_or("skip")
                .parse::<ImportStrategy>()?;
            Ok(
                serde_json::to_value(ws.import_closure(Path::new(path), strategy)?)
                    .map_err(|e| e.to_string())?,
            )
        }
        "tie_file_ingest" => {
            let path = required_str(args, "path")?;
            let mode = str_arg(args, "mode").unwrap_or("link");
            ws.files()
                .ingest(mode, Path::new(path), str_arg(args, "title"))
        }
        "tie_file_get" => {
            let id = required_str(args, "fileId")?;
            ws.files()
                .get(id)?
                .ok_or_else(|| format!("文件资源不存在：{id}"))
        }
        "tie_file_list" => {
            let limit = int_arg(args, "limit", 50);
            let results = ws
                .files()
                .list(str_arg(args, "query"), str_arg(args, "ext"), limit)?;
            Ok(json!({ "workspace": ws.root().display().to_string(), "results": results }))
        }
        "tie_file_open_hint" => {
            let id = required_str(args, "fileId")?;
            Ok(serde_json::to_value(ws.files().open_hint(id)?)
                .map_err(|error| error.to_string())?)
        }
        "tie_migration_status" => migration_status(ws, args),
        _ => Err(format!("未知工具：{name}")),
    }
}

fn doctor(ws: &LocalWorkspace) -> Result<Value, String> {
    let report = ws.check_format()?;
    let exe = std::env::current_exe()
        .ok()
        .map(|path| path.display().to_string());
    let ok = report.errors.is_empty();
    Ok(json!({
        "ok": ok,
        "workspace": ws.root().display().to_string(),
        "backend": "tie",
        "transport": transport_name(),
        "tieCli": exe,
        "env": {
            "TIE_WORKSPACE": std::env::var("TIE_WORKSPACE").ok(),
            "TIE_ACTOR": std::env::var("TIE_ACTOR").ok(),
            "TIE_MCP_LOCAL_ONLY": std::env::var("TIE_MCP_LOCAL_ONLY").ok(),
        },
        "formatCheck": report,
        "searchIndex": ws.search_index_status(),
        "next": if !ok {
            "format check 失败：用 tie_get / tie_write 修，不要手写 frontmatter"
        } else if transport_name() == "http" {
            "这次请求由后台 HTTP MCP 处理"
        } else if std::env::var("TIE_MCP_LOCAL_ONLY").ok().as_deref() == Some("1") {
            "本次连接已明确使用本地工作区；本地写入后仍会尽力同步，请检查 sync.state"
        } else {
            "本机 tie 在提供 MCP。绑定服务器时优先 HTTP，异常需用户明确确认后才使用本地工作区"
        }
    }))
}

fn transport_name() -> &'static str {
    if std::env::var("TIE_MCP_VIA").ok().as_deref() == Some("http") {
        "http"
    } else {
        "local"
    }
}

// This separate stdin command is never exposed as a callable MCP tool. The
// server supplies only the summary returned by its original, successful write.
pub fn playbook_receipt(ws: &LocalWorkspace) -> Result<(), String> {
    if transport_name() != "http" || scope::current()?.is_some() {
        return Err("仅用于工作区 HTTP 写入回执".into());
    }
    let page: tie_local::PageSummary = serde_json::from_reader(std::io::stdin().lock())
        .map_err(|_| "无效的写入回执")?;
    let mut report = json!({});
    playbooks::after_write(ws, &page, &mut report);
    println!("{report}");
    Ok(())
}

fn write_page(ws: &LocalWorkspace, args: &Value) -> Result<Value, String> {
    let allow_playbooks = scope::current()?.is_none();
    let markdown = ["markdown", "body"].into_iter().find_map(|name| {
        args.get(name).and_then(Value::as_str)
            .map(|body| if tie_local::is_encrypted_markdown(body) { body } else { body.trim() })
            .filter(|body| !body.is_empty())
            .map(str::to_owned)
    });
    let tags = args.get("tags").and_then(Value::as_array).map(|items| {
        items
            .iter()
            .filter_map(|item| item.as_str().map(str::to_owned))
            .collect::<Vec<_>>()
    });
    let mut parent_id = match args.get("parentId") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(value)) => {
            Some(Some(value.trim().to_owned()).filter(|id| !id.is_empty()))
        }
        Some(_) => return Err("parentId 必须是分类节点 ID 或 null".into()),
    };
    if let Some(title) = optional_string_arg(args, "parentTitle")? {
        let parent = ws
            .tree_outline(Some(title), 1)?
            .into_iter()
            .next()
            .ok_or("父分类不存在")?;
        if parent_id
            .as_ref()
            .is_some_and(|id| id.as_deref() != Some(parent.page.id.as_str()))
        {
            return Err("parentId 与 parentTitle 指向不同分类，请用明确的 parentId".into());
        }
        parent_id = Some(Some(parent.page.id));
    }
    let mut origin = tie_local::changes::current_origin();
    origin.actor = resolve_actor(str_arg(args, "actor"));
    let mut input = WritePageInput {
        title: str_owned(args, "title"),
        markdown,
        page_id: str_owned(args, "pageId"),
        tags,
        parent_id,
        parent_title: None,
        kind: str_owned(args, "kind"),
        match_title: args
            .get("matchTitle")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        icon: str_owned(args, "icon"),
    };
    let existing = match (&input.page_id, input.match_title, input.title.as_deref()) {
        (Some(id), _, _) => ws.get_by_id(id)?,
        (None, true, Some(title)) => ws.find_by_title(title)?,
        _ => None,
    };
    if let Some(page) = &existing {
        check_expected_version(&page.updated_at, optional_string_arg(args, "expectedUpdatedAt")?)?;
    }
    protection::prepare_write(ws, args, &mut input)?;
    let saved = tie_local::changes::with_change_context(origin, None, false, || ws.write_page(input))?;

    let mut result = serde_json::to_value(&saved).map_err(|error| error.to_string())?;
    if allow_playbooks {
        playbooks::after_write(ws, &saved.page, &mut result);
    }
    Ok(result)
}

const EXPECTED_VERSION_REQUIRED: &str = "这是多人协作的页面，修改已有页面时必须传 expectedUpdatedAt（取自 tie_get 返回的 updatedAt），防止覆盖别人的修改";

fn expected_version_required() -> bool {
    std::env::var("TIE_MCP_REQUIRE_EXPECTED").ok().as_deref() == Some("1")
}

fn check_expected_version(current: &str, expected: Option<&str>) -> Result<(), String> {
    match expected {
        Some(expected) if expected != current => Err(format!(
            "页面已经被修改过（当前版本 {current}），请重新 tie_get 读取最新内容，合并后再用新的 expectedUpdatedAt 写入"
        )),
        None if expected_version_required() => Err(EXPECTED_VERSION_REQUIRED.into()),
        _ => Ok(()),
    }
}

fn restore_page(ws: &LocalWorkspace, args: &Value) -> Result<Value, String> {
    let key = required_str(args, "id_or_title")?;
    let revision_id = required_str(args, "revisionId")?;
    let expected = optional_string_arg(args, "expectedUpdatedAt")?;
    if expected.is_none() && expected_version_required() {
        return Err(EXPECTED_VERSION_REQUIRED.into());
    }
    if protection::password(args)?.is_some() {
        protection::check_page(ws, key, args)?;
        let revision = ws.get_revision(key, revision_id)?;
        protection::reveal(revision, args)?;
    }
    let mut origin = tie_local::changes::current_origin();
    origin.actor = resolve_actor(str_arg(args, "actor"));
    let saved = tie_local::changes::with_change_context(origin, Some("restore"), false, || ws.restore_revision_checked(key, revision_id, expected))?;

    Ok(json!({ "restored": true, "revisionId": revision_id, "page": saved }))
}

fn flatten_hits(hits: Vec<tie_local::SearchHit>) -> Vec<Value> {
    hits.into_iter()
        .filter_map(|hit| {
            let mut page = serde_json::to_value(hit.page).ok()?;
            if hit.locked { page["locked"] = json!(true); }
            page["snippet"] = json!(hit.snippet);
            page["score"] = json!(hit.score);
            page["breadcrumb"] = json!(hit
                .breadcrumb
                .into_iter()
                .map(|ancestor| json!({ "id": ancestor.id, "title": ancestor.title }))
                .collect::<Vec<_>>());
            Some(page)
        })
        .collect()
}

fn optional_string_arg<'a>(args: &'a Value, name: &str) -> Result<Option<&'a str>, String> {
    match args.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) if !value.trim().is_empty() => Ok(Some(if tie_local::is_encrypted_markdown(value) { value } else { value.trim() })),
        Some(Value::String(_)) => Err(format!("{name} 不能为空字符串")),
        Some(_) => Err(format!("{name} 必须是字符串")),
    }
}

fn string_list(args: &Value, name: &str) -> Result<Vec<String>, String> {
    match args.get(name) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(values)) => values.iter().map(|value| {
            value.as_str().map(str::trim).filter(|value| !value.is_empty()).map(str::to_owned)
                .ok_or_else(|| format!("{name} 的每一项必须是非空字符串"))
        }).collect(),
        Some(_) => Err(format!("{name} 必须是字符串数组")),
    }
}

fn view_ids(ws: &LocalWorkspace, args: &Value) -> Result<Option<HashSet<String>>, String> {
    let Some(id) = optional_string_arg(args, "view")? else { return Ok(None) };
    let resolved = ws.resolve_view(id)?;
    Ok(Some(resolved.members.into_iter().map(|member| member.id).collect()))
}

fn allowed_ids(view: Option<HashSet<String>>, scoped: Option<&HashSet<String>>) -> Option<HashSet<String>> {
    match (view, scoped) {
        (Some(view), Some(scoped)) => Some(view.intersection(scoped).cloned().collect()),
        (Some(view), None) => Some(view),
        (None, scoped) => scoped.cloned(),
    }
}

fn search_scope_args(args: &Value) -> Result<(Option<&str>, Vec<String>), String> {
    let root = optional_string_arg(args, "root")?;
    let exclude = match args.get("exclude") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(values)) => values
            .iter()
            .map(|value| {
                value
                    .as_str()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned)
                    .ok_or_else(|| "exclude 的每一项必须是非空节点 ID 或标题".to_owned())
            })
            .collect::<Result<Vec<_>, _>>()?,
        Some(_) => return Err("exclude 必须是节点 ID 或标题的数组".into()),
    };
    Ok((root, exclude))
}

fn migration_status(ws: &LocalWorkspace, args: &Value) -> Result<Value, String> {
    let catalog = json!([{
        "id": "href-file-protocol-v1",
        "title": "file:/// → tie://path|file",
        "agentFollowUp": true,
        "skill": "tie-update",
        "residual": "file:///"
    }]);
    let stamp_path = ws.root().join(".tie").join("migrations.json");
    let applied = std::fs::read_to_string(&stamp_path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.get("applied").cloned())
        .and_then(|value| serde_json::from_value::<Vec<String>>(value).ok())
        .unwrap_or_default();
    let wanted = str_arg(args, "migrationId");
    if let Some(id) = wanted {
        if id != "href-file-protocol-v1" {
            return Ok(json!({
                "workspace": ws.root().display().to_string(),
                "error": format!("未知 migrationId：{id}"),
                "knownIds": ["href-file-protocol-v1"],
                "applied": applied
            }));
        }
    }
    let applied_flag = applied.iter().any(|id| id == "href-file-protocol-v1");
    let limit = int_arg(args, "limit", 50);
    let mut remaining_pages = Vec::new();
    let mut remaining_hrefs = 0usize;
    if applied_flag {
        for summary in ws.list_pages(false)? {
            if remaining_pages.len() >= limit {
                break;
            }
            let Some(page) = ws.resolve(&summary.id)? else {
                continue;
            };
            let hrefs = file_hrefs(&page.markdown);
            if hrefs.is_empty() {
                continue;
            }
            remaining_hrefs += hrefs.len();
            remaining_pages.push(json!({
                "id": page.id,
                "title": page.title,
                "count": hrefs.len(),
                "hrefs": hrefs.into_iter().take(20).collect::<Vec<_>>(),
                "updatedAt": page.updated_at
            }));
        }
    }
    let remaining = remaining_pages.len();
    let entry = json!({
        "id": "href-file-protocol-v1",
        "title": "file:/// → tie://path|file",
        "agentFollowUp": true,
        "skill": "tie-update",
        "applied": applied_flag,
        "remaining": remaining,
        "remainingPages": remaining_pages,
        "remainingHrefs": remaining_hrefs
    });
    let needs = applied_flag && remaining > 0;
    Ok(json!({
        "workspace": ws.root().display().to_string(),
        "stampPath": stamp_path.display().to_string(),
        "stampExists": stamp_path.is_file(),
        "applied": applied,
        "needsAgentFollowUp": needs,
        "migrations": [entry],
        "catalog": catalog,
        "guidance": if needs { "按 Skill tie-update 处理残留" } else { "当前无需要 Agent 收尾的残留" }
    }))
}

fn file_hrefs(markdown: &str) -> Vec<String> {
    let mut out = Vec::new();
    let lower = markdown;
    let mut rest = lower;
    while let Some(index) = rest.find("file://") {
        let start = index;
        let tail = &rest[start..];
        let end = tail
            .find(|ch: char| ch.is_whitespace() || matches!(ch, ')' | ']' | '>' | '\'' | '"'))
            .unwrap_or(tail.len());
        let href = tail[..end].to_owned();
        if !out.contains(&href) {
            out.push(href);
        }
        rest = &tail[end..];
    }
    out
}

fn resolve_actor(explicit: Option<&str>) -> String {
    let raw = explicit.unwrap_or("").trim();
    let generic = raw.is_empty()
        || raw == "我"
        || matches!(
            raw.to_ascii_lowercase().as_str(),
            "me" | "i" | "user" | "myself" | "mcp" | "mcp-http"
        );
    if !generic {
        return raw.to_owned();
    }
    let origin_actor = tie_local::changes::current_origin().actor;
    if !origin_actor.is_empty() { return origin_actor; }
    std::env::var("TIE_ACTOR")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "mcp".into())
}

fn str_arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .map(|value| if tie_local::is_encrypted_markdown(value) { value } else { value.trim() })
        .filter(|value| !value.is_empty())
}

fn str_owned(args: &Value, key: &str) -> Option<String> {
    str_arg(args, key).map(str::to_owned)
}

fn required_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    str_arg(args, key).ok_or_else(|| format!("缺少 {key}"))
}

fn int_arg(args: &Value, key: &str, default: usize) -> usize {
    args.get(key)
        .and_then(Value::as_u64)
        .map(|value| value as usize)
        .unwrap_or(default)
        .max(1)
}

fn write_message(stdout: &mut impl Write, value: &Value) -> Result<(), String> {
    // Cursor 的 stdio 客户端只按换行切分 JSON，不认 Content-Length。
    let body = serde_json::to_vec(value).map_err(|error| error.to_string())?;
    if body.contains(&b'\n') || body.contains(&b'\r') {
        return Err("MCP 消息不能包含换行".into());
    }
    stdout.write_all(&body).map_err(|error| error.to_string())?;
    stdout.write_all(b"\n").map_err(|error| error.to_string())?;
    stdout.flush().map_err(|error| error.to_string())
}

fn read_message(stdin: &mut impl Read, buf: &mut Vec<u8>) -> Result<Option<Value>, String> {
    loop {
        if let Some(message) = take_message(buf)? {
            return Ok(Some(message));
        }
        let mut chunk = [0u8; 4096];
        let read = stdin.read(&mut chunk).map_err(|error| error.to_string())?;
        if read == 0 {
            return if buf.iter().all(u8::is_ascii_whitespace) {
                Ok(None)
            } else {
                Err("MCP 消息不完整".into())
            };
        }
        buf.extend_from_slice(&chunk[..read]);
    }
}

fn take_message(buf: &mut Vec<u8>) -> Result<Option<Value>, String> {
    let start = buf
        .iter()
        .position(|byte| !byte.is_ascii_whitespace())
        .unwrap_or(buf.len());
    if start > 0 {
        buf.drain(..start);
    }
    if buf.is_empty() {
        return Ok(None);
    }
    if buf[0] == b'{' {
        let Some(end) = buf.iter().position(|byte| *byte == b'\n') else {
            return Ok(None);
        };
        let line: Vec<u8> = buf.drain(..=end).collect();
        let text = String::from_utf8_lossy(&line);
        return serde_json::from_str(text.trim())
            .map(Some)
            .map_err(|error| error.to_string());
    }
    let header_end = header_end(buf);
    let Some(header_end) = header_end else {
        return Ok(None);
    };
    let header = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let length = header
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            if name.eq_ignore_ascii_case("content-length") {
                value.trim().parse::<usize>().ok()
            } else {
                None
            }
        })
        .ok_or_else(|| "MCP 消息缺少 Content-Length".to_owned())?;
    if buf.len() < header_end + length {
        return Ok(None);
    }
    let body: Vec<u8> = buf.drain(..header_end + length).skip(header_end).collect();
    serde_json::from_slice(&body)
        .map(Some)
        .map_err(|error| error.to_string())
}

fn header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|index| index + 4)
        .or_else(|| {
            buf.windows(2)
                .position(|window| window == b"\n\n")
                .map(|index| index + 2)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypted_markdown_mcp_reads_stay_locked_and_search_metadata_only() {
        let dir = std::env::temp_dir().join(format!("tie-mcp-encrypted-{}", tie_local::new_page_id()));
        let ws = LocalWorkspace::init(&dir, "src_test").unwrap();
        let encrypted = format!("{}\n{{\"ciphertext\":\"opaque-search-needle\"}}\n-----END TIE ENCRYPTED MARKDOWN-----\n", tie_local::ENCRYPTED_MARKDOWN_PREFIX);
        let saved = call_tool(&ws, "tie_write", &json!({"title":"Private deployment","markdown":encrypted,"tags":["private"]})).unwrap();
        let id = saved["page"]["id"].as_str().unwrap();
        let loaded = call_tool(&ws, "tie_get", &json!({"id_or_title":id})).unwrap();
        assert_eq!(loaded["locked"], true);
        assert_eq!(loaded["markdown"], encrypted);
        let body_search = call_tool(&ws, "tie_search", &json!({"query":"opaque-search-needle"})).unwrap();
        assert!(body_search["results"].as_array().unwrap().is_empty());
        let metadata_search = call_tool(&ws, "tie_search", &json!({"query":"deployment","tag":"private"})).unwrap();
        assert_eq!(metadata_search["results"][0]["locked"], true);
        assert_eq!(metadata_search["results"][0]["snippet"], "已加密，解锁后查看正文");
        call_tool(&ws, "tie_write", &json!({"pageId":id,"title":"Renamed private deployment"})).unwrap();
        assert_eq!(ws.get_by_id(id).unwrap().unwrap().markdown, encrypted);
        assert!(call_tool(&ws, "tie_write", &json!({"pageId":id,"markdown":"ordinary replacement"})).unwrap_err().contains("锁定"));
        let revision = &ws.list_revisions(id).unwrap()[0];
        let diff = call_tool(&ws, "tie_diff", &json!({"id_or_title":id,"revisionId":revision.id})).unwrap();
        assert_eq!(diff["locked"], true);
        assert_eq!(diff["diff"], "");
        assert_eq!(diff["changed"], true);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn protected_signals_reject_plaintext_and_keep_mcp_payloads_opaque() {
        let dir = std::env::temp_dir().join(format!("tie-mcp-protected-signals-{}", tie_local::new_page_id()));
        let ws = LocalWorkspace::init(&dir, "src_test").unwrap();
        let envelope = |value: &str| format!("{}\n{{\"ciphertext\":\"{value}\"}}\n-----END TIE ENCRYPTED MARKDOWN-----\n", tie_local::ENCRYPTED_MARKDOWN_PREFIX);
        let saved = call_tool(&ws, "tie_write", &json!({"title":"Protected signals","markdown":envelope("opaque-page")})).unwrap();
        let id = saved["page"]["id"].as_str().unwrap();
        let stamp = saved["page"]["updatedAt"].as_str().unwrap();
        let canary = "fixture-private-signal-rejected-63192";
        let rejected = call_tool(&ws, "tie_signal_add", &json!({"id_or_title":id,"opinionKind":"support","body":canary,"baseUpdatedAt":stamp})).unwrap_err();
        assert!(rejected.contains("先解锁并加密"));
        let body = envelope("opaque-opinion");
        let file = call_tool(&ws, "tie_signal_add", &json!({"id_or_title":id,"id":"op_private","opinionKind":"support","body":body,"baseUpdatedAt":stamp})).unwrap();
        assert_eq!(file["entries"].as_array().unwrap().iter().find(|entry| entry["id"] == "op_private").unwrap()["body"], body);
        assert!(call_tool(&ws, "tie_signal_resolve", &json!({"id_or_title":id,"id":"op_private","status":"resolved","resolutionNote":canary})).is_err());
        let note = envelope("opaque-resolution");
        call_tool(&ws, "tie_signal_resolve", &json!({"id_or_title":id,"id":"op_private","status":"resolved","resolutionNote":note})).unwrap();
        let listed = call_tool(&ws, "tie_signal_list", &json!({"id_or_title":id})).unwrap();
        assert_eq!(listed["entries"][0]["body"], body);
        assert_eq!(listed["entries"][0]["resolutionNote"], note);
        assert!(!std::fs::read_to_string(dir.join(".tie/reviews").join(format!("{id}.json"))).unwrap().contains(canary));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn lists_tie_tools() {
        let dir = std::env::temp_dir().join(format!("tie-mcp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let ws = LocalWorkspace::init(&dir, "").expect("init");
        let listed = dispatch(&ws, "tools/list", &json!({})).expect("list");
        let names = listed["tools"]
            .as_array()
            .expect("tools")
            .iter()
            .filter_map(|item| item["name"].as_str())
            .collect::<Vec<_>>();
        assert!(names.contains(&"tie_doctor"));
        assert!(names.contains(&"tie_search"));
        assert!(names.contains(&"tie_write"));
        for name in [
            "tie_file_ingest",
            "tie_file_open_hint",
            "tie_export",
            "tie_import",
        ] {
            assert!(names.contains(&name));
        }
        let doctor = dispatch(
            &ws,
            "tools/call",
            &json!({"name": "tie_doctor", "arguments": {}}),
        )
        .expect("doctor");
        assert_eq!(doctor["isError"], false);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn host_file_tools_and_tool_list_stay_local() {
        assert!(local_only_request(&json!({"method": "tools/list"})));
        for name in [
            "tie_file_ingest",
            "tie_file_open_hint",
            "tie_export",
            "tie_import",
        ] {
            let message = json!({"method": "tools/call", "params": {"name": name}});
            assert!(local_only_request(&message), "{name}");
        }
        for name in [
            "tie_search",
            "tie_get",
            "tie_write",
            "tie_file_list",
            "tie_file_get",
        ] {
            let message = json!({"method": "tools/call", "params": {"name": name}});
            assert!(!local_only_request(&message), "{name}");
        }
        assert!(!local_only_request(&json!({"method": "initialize"})));
    }

    #[test]
    fn hybrid_search_respects_restricted_ids_and_lexical_mode() {
        let dir = std::env::temp_dir().join(format!("tie-mcp-hybrid-{}", tie_local::new_page_id()));
        let ws = LocalWorkspace::init(&dir, "src_test").unwrap();
        let recovery = ws.write_page(WritePageInput {
            title: Some("凭证手册".into()),
            markdown: Some("reset password".into()),
            ..Default::default()
        }).unwrap().page;
        let query = "忘记密码怎么办";
        let hybrid = call_tool(&ws,"tie_search",&json!({"query":query,"onlyPageIds":[recovery.id]})).unwrap();
        assert_eq!(hybrid["results"][0]["id"], recovery.id);
        for args in [json!({"query":query,"mode":"lexical"}),json!({"query":query,"onlyPageIds":["pg_other"]})] {
            assert_eq!(call_tool(&ws,"tie_search",&args).unwrap()["results"],json!([]));
        }
        assert!(call_tool(&ws,"tie_search",&json!({"mode":"unknown"})).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn scoped_search_and_tree_keep_only_relevant_knowledge() {
        let dir =
            std::env::temp_dir().join(format!("tie-mcp-categories-{}", tie_local::new_page_id()));
        let ws = LocalWorkspace::init(&dir, "src_test").unwrap();
        let save = |title: &str, body: &str, parent: Option<&str>| {
            ws.write_page(WritePageInput {
                title: Some(title.into()),
                markdown: Some(body.into()),
                parent_id: parent.map(|id| Some(id.to_owned())),
                ..Default::default()
            })
            .unwrap()
            .page
        };
        let project = save("项目", "# 项目", None);
        let operations = save("运维", "# 运维", Some(&project.id));
        let archive = save("旧方案", "# 旧方案", Some(&operations.id));
        let current = save("Nginx 排障", "nginx current fix", Some(&operations.id));
        save(
            "已废弃的 Nginx 方案",
            "nginx nginx nginx",
            Some(&archive.id),
        );
        save("其它项目资料", "nginx nginx nginx", None);

        let response = dispatch(
            &ws,
            "tools/call",
            &json!({"name":"tie_tree", "arguments":{"root":project.id,"depth":1}}),
        )
        .unwrap();
        let tree: Value =
            serde_json::from_str(response["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(tree[0]["childCount"], 1);
        assert_eq!(tree[0]["childrenTruncated"], true);
        assert_eq!(tree[0]["children"], json!([]));

        let response = dispatch(&ws, "tools/call", &json!({"name":"tie_search", "arguments":{"query":"nginx","root":operations.id,"exclude":[archive.id],"limit":1}})).unwrap();
        assert_eq!(response["isError"], false);
        let result: Value =
            serde_json::from_str(response["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(result["results"].as_array().unwrap().len(), 1);
        assert_eq!(result["results"][0]["id"], current.id);
        assert_eq!(
            result["results"][0]["breadcrumb"],
            json!([
                {"id":project.id,"title":"项目"}, {"id":operations.id,"title":"运维"}
            ])
        );
        assert!(result["results"][0]["breadcrumb"][0]
            .get("markdown")
            .is_none());

        let recent = call_tool(
            &ws,
            "tie_list_recent",
            &json!({"root":operations.id,"exclude":[archive.id],"limit":50}),
        )
        .unwrap();
        assert_eq!(recent.as_array().unwrap().len(), 2);
        assert!(recent
            .as_array()
            .unwrap()
            .iter()
            .all(|page| page["id"] == operations.id || page["id"] == current.id));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn invalid_scopes_do_not_turn_into_global_queries() {
        let dir = std::env::temp_dir().join(format!(
            "tie-mcp-invalid-scope-{}",
            tie_local::new_page_id()
        ));
        let ws = LocalWorkspace::init(&dir, "src_test").unwrap();
        for args in [
            json!({"root":42}),
            json!({"root":""}),
            json!({"root":"   "}),
            json!({"exclude":"wrong"}),
            json!({"exclude":[true]}),
            json!({"exclude":[""]}),
        ] {
            assert!(call_tool(&ws, "tie_search", &args).is_err());
        }
        for depth in [json!(0), json!(9), json!("2"), json!(1.5)] {
            assert!(call_tool(&ws, "tie_tree", &json!({"depth":depth})).is_err());
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn classification_is_optional_but_titles_must_be_unambiguous() {
        let dir = std::env::temp_dir().join(format!(
            "tie-mcp-write-category-{}",
            tie_local::new_page_id()
        ));
        let ws = LocalWorkspace::init(&dir, "src_test").unwrap();
        let first = write_page(&ws, &json!({"title":"运维","markdown":"# 运维"})).unwrap();
        let classified = write_page(
            &ws,
            &json!({"title":"配置","markdown":"# 配置", "parentTitle":"运维"}),
        )
        .unwrap();
        assert_eq!(classified["page"]["parentId"], first["page"]["id"]);
        write_page(&ws, &json!({"title":"运维","markdown":"# 运维"})).unwrap();
        assert!(
            write_page(&ws, &json!({"title":"不能错放","parentTitle":"运维"}))
                .unwrap_err()
                .contains("不唯一")
        );
        assert!(write_page(&ws, &json!({"title":"错误分类","parentId":true})).is_err());
        let explicit = write_page(
            &ws,
            &json!({"title":"正确分类","parentId":format!(" {} ", first["page"]["id"].as_str().unwrap())}),
        )
        .unwrap();
        assert_eq!(explicit["page"]["parentId"], first["page"]["id"]);
        let unclassified =
            write_page(&ws, &json!({"title":"暂未分类","markdown":"# 暂未分类"})).unwrap();
        assert!(unclassified["page"]["parentId"].is_null());
        let updated = write_page(
            &ws,
            &json!({"pageId":classified["page"]["id"],"markdown":"# 更新内容"}),
        )
        .unwrap();
        assert_eq!(updated["page"]["parentId"], first["page"]["id"]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn writes_newline_delimited_json() {
        let message = json!({"jsonrpc":"2.0","id":1,"result":{"ok":true}});
        let mut buf = Vec::new();
        write_message(&mut buf, &message).expect("write");
        let text = String::from_utf8(buf.clone()).expect("utf8");
        assert!(text.ends_with('\n'));
        assert_eq!(text.matches('\n').count(), 1);
        assert!(!text.contains("Content-Length"));
        let parsed = take_message(&mut buf).expect("read").expect("message");
        assert_eq!(parsed, message);
        assert!(buf.is_empty());
    }

    #[test]
    fn reads_backend_target_from_sync_file() {
        let dir = std::env::temp_dir().join(format!("tie-mcp-target-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let ws = LocalWorkspace::init(&dir, "").expect("init");
        assert!(tie_cli::backend_sync::mcp_http_target(ws.root()).is_none());
        let tie = dir.join(".tie");
        std::fs::create_dir_all(&tie).expect("tie");
        std::fs::write(
            tie.join("sync.json"),
            "{\n  \"engine\": \"backend\",\n  \"url\": \"http://127.0.0.1:8787\",\n  \"workspaceId\": \"ws_demo\"\n}\n",
        )
        .expect("sync");
        let target = tie_cli::backend_sync::mcp_http_target(ws.root()).expect("target");
        assert_eq!(target.url, "http://127.0.0.1:8787");
        assert_eq!(target.workspace_id, "ws_demo");
        let _ = std::fs::remove_dir_all(&dir);
    }
    #[test]
    fn runtime_origin_signals_versions_and_purged_changes_are_real_and_device_scoped() {
        let dir = std::env::temp_dir().join(format!("tie-mcp-change-{}", tie_local::revision_id()));
        let ws = LocalWorkspace::init(&dir, "src_test").unwrap();
        let origin = tie_local::identity::ChangeOrigin { device_id: "device-test".into(), device_name: "Test Device".into(), ..Default::default() };
        // Keep test writes in the temporary workspace even when the host has an MCP login.
        let mut runtime = McpRuntime { root: Some(dir.clone()), source_id: Some("src_test".into()), workspace: Some(ws.clone()), http: Ok(None), server: false, local_only: true, fallback_confirmed: false, pending: None, confirmation_number: 0, local_owner: None, session_owner: session_owner().unwrap(), origin };
        runtime.handle(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"Test Agent","version":"42"}}})).unwrap();
        fn request(runtime: &mut McpRuntime, name: &str, args: Value) -> Value {
            let response = runtime.handle(&json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":name,"arguments":args}})).unwrap();
            assert_ne!(response.pointer("/result/isError"),Some(&json!(true)),"{response}");
            serde_json::from_str(response["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
        }
        let created = request(&mut runtime,"tie_write",json!({"title":"Changes","markdown":"# Changes\n\nfirst"}));
        let id = created["page"]["id"].as_str().unwrap(); let initial = created["page"]["updatedAt"].as_str().unwrap();
        let changes = request(&mut runtime,"tie_changes",json!({"id_or_title":id}));
        assert_eq!(changes["entries"][0]["origin"]["clientName"], "Test Agent");
        assert_eq!(changes["entries"][0]["origin"]["clientVersion"], "42");
        assert_eq!(changes["entries"][0]["origin"]["deviceId"], "device-test");
        assert_eq!(changes["entries"][0]["origin"]["deviceName"], "Test Device");
        let signal = request(&mut runtime,"tie_signal_add",json!({"id_or_title":id,"id":"op_test","opinionKind":"correction","body":"change it","baseUpdatedAt":initial}));
        assert_eq!(signal["sync"]["state"], "skipped");
        let changed = request(&mut runtime,"tie_write",json!({"pageId":id,"markdown":"# Changes\n\nsecond"}));
        let current = changed["page"]["updatedAt"].as_str().unwrap(); assert_ne!(current,initial);
        request(&mut runtime,"tie_signal_resolve",json!({"id_or_title":id,"id":"op_test","status":"adopted","appliedUpdatedAt":current}));
        request(&mut runtime,"tie_signal_resolve",json!({"id_or_title":id,"id":"op_test","status":"withdrawn"}));
        assert!(call_tool(&ws,"tie_signal_resolve",&json!({"id_or_title":id,"id":"op_test","status":"resolved"})).is_err());
        assert!(call_tool(&ws,"tie_signal_add",&json!({"id_or_title":id,"opinionKind":"note","body":"invalid","baseUpdatedAt":current})).is_err());
        ws.soft_delete(id).unwrap(); ws.purge_page(id,false).unwrap();
        let history = request(&mut runtime,"tie_changes",json!({"id_or_title":id}));
        assert!(history["entries"].as_array().unwrap().iter().any(|event|event["type"]=="purge"));
        assert!(local_write_request(&json!({"method":"tools/call","params":{"name":"tie_signal_add"}})));
        assert!(local_write_request(&json!({"method":"tools/call","params":{"name":"tie_signal_resolve"}})));
        std::fs::remove_dir_all(dir).unwrap();
    }

}
