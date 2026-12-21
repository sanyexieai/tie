//! Route before HttpTransport::request. HTTP servers never resolve the caller's device.
use super::*;
use tie_local::{
    knowledge::{classify, Risk},
    private_workspace as private,
};

pub(super) fn describe(tools: &mut Vec<Value>, local: bool) {
    let mut context = tool(
        "tie_context",
        "按任务检索当前工作区。仅在本人明确允许模型读取设备资料后，才使用 local 或 all。task 仅填可公开给工作区的关键词。",
        obj_props(json!({
            "task":{"type":"string","minLength":1},"limit":{"type":"integer","minimum":1,"maximum":30}
        })),
    );
    context["inputSchema"]["required"] = json!(["task"]);
    tools.push(context);
    if local {
        let mut catalog = tool(
            "tie_local_catalog",
            "仅在本人明确允许读取本机知识后，列出当前设备及账号私有工作区的普通关联别名。不会查询服务器。",
            obj_props(json!({"scope":{"type":"string","enum":["local"]}})),
        );
        catalog["inputSchema"]["required"] = json!(["scope"]);
        tools.push(catalog);
        tools.push(tool(
            "tie_knowledge_review",
            "只读扫描当前设备主工作区的历史内容，返回待检查页面 ID 和原因，不上传、不移动。",
            obj_props(json!({})),
        ));
    }
    for t in tools {
        let name = t["name"].as_str().unwrap_or("").to_owned();
        if !matches!(
            name.as_str(),
            "tie_write" | "tie_get" | "tie_context" | "tie_search"
        ) {
            continue;
        }
        let props = &mut t["inputSchema"]["properties"];
        let choices = match (local, name.as_str()) {
            (false, _) => json!(["cloud"]),
            (_, "tie_get") => json!(["cloud", "local"]),
            (_, "tie_write") => json!(["auto", "local", "cloud", "split"]),
            _ => json!(["all", "local", "cloud"]),
        };
        props["scope"] = json!({"type":"string","enum":choices,"description":"local 只访问当前执行设备及账号的独立知识区。cloud 要求可用服务器。省略则使用当前工作区，写入时检查设备信息。"});
        if name != "tie_get" {
            props["dimensions"] = json!({"type":"object","description":"可组合 team、account、device、project 及自定义维度。值为字符串或数组。例如 {\"project\":\"tie\",\"device\":\"office-pc\"}。查询要求同时满足。分类不授予权限。设备类默认本地，按用户意愿可选 cloud。","additionalProperties":{"oneOf":[{"type":"string"},{"type":"array","items":{"type":"string"},"minItems":1}]}});
            props["project_id"] = json!({"type":"string","description":"兼容项目标签，如 tie。新建时添加 project: 标签，搜索按此标签过滤，不代表稳定关系或授权。"});
        }
        if local && matches!(name.as_str(), "tie_search" | "tie_context") {
            props["localGroups"] = json!({"type":"array","minItems":1,"maxItems":16,"description":"必须明确 scope=local。填写 tie_local_catalog 中的对象 ID，组内全部满足，组间任一满足。","items":{"type":"array","minItems":1,"maxItems":16,"items":{"type":"string"}}});
        }
        if name == "tie_write" && local {
            props["localMarkdown"] = json!({"type":"string","description":"混合知识新建时把设备专属段落单独传入此字段，markdown 只写通用内容。需 project_id 和通用标题。"});
        }
    }
}

pub(super) fn restricted_ids(raw: &Value) -> Result<HashSet<String>, String> {
    let ids = raw
        .as_array()
        .filter(|list| list.len() <= 10_000)
        .ok_or("页面限定范围无效或过大")?;
    ids.iter()
        .map(|value| {
            let id = value
                .as_str()
                .filter(|id| {
                    id.starts_with("pg_")
                        && (4..=79).contains(&id.len())
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                })
                .ok_or("页面限定标识无效")?;
            Ok(id.to_owned())
        })
        .collect()
}

fn risk(v: &Value) -> Risk {
    match v {
        Value::String(s) => classify(s),
        Value::Array(a) => a.iter().map(risk).max().unwrap_or(Risk::General),
        Value::Object(o) => o.values().map(risk).max().unwrap_or(Risk::General),
        _ => Risk::General,
    }
}

// Dimension tags use existing page metadata, so older readers retain them.
fn dimensions(args: &mut Value, write: bool) -> Result<(), String> {
    let mut tags = vec![];
    let mut add = |key: &str, value: &str| -> Result<(), String> {
        if matches!(key.to_ascii_lowercase().as_str(), "op" | "run") {
            return Err("op 和 run 为操作记录专用标签，请通过 tags 指定".into());
        }
        if key.is_empty()
            || key.len() > 48
            || !key.chars().all(|c| c.is_alphanumeric() || c == '_')
            || value.is_empty()
            || value.len() > 100
            || !value
                .chars()
                .all(|c| c.is_alphanumeric() || "-_@.".contains(c))
        {
            return Err("维度名仅支持文字、数字和下划线，值可包含 - . @，不含空格".into());
        }
        let tag = format!("{}:{value}", key.to_lowercase());
        if !tags.contains(&tag) {
            tags.push(tag)
        }
        Ok(())
    };
    if args.get("project_id").is_some() {
        add("project", required_str(args, "project_id")?)?
    }
    if let Some(dims) = args.get("dimensions") {
        for (key, values) in dims.as_object().ok_or("dimensions 必须是对象")? {
            match values {
                Value::String(value) => add(key, value)?,
                Value::Array(values) if !values.is_empty() => {
                    for value in values {
                        add(key, value.as_str().ok_or("维度值必须是字符串")?)?
                    }
                }
                _ => return Err("维度值须为字符串或非空字符串数组".into()),
            }
        }
    }
    args.as_object_mut().unwrap().remove("project_id");
    args.as_object_mut().unwrap().remove("dimensions");
    if tags.is_empty() {
        return Ok(());
    }
    if write {
        if (args.get("pageId").is_some() || args["matchTitle"] == true)
            && args.get("tags").is_none()
        {
            return Err("修改已有页面请先读取并传入要保留的 tags，避免覆盖其他标签".into());
        }
        if args.get("tags").is_none() {
            args["tags"] = json!([])
        }
        let list = args["tags"].as_array_mut().ok_or("tags 必须是数组")?;
        for tag in tags {
            if !list.contains(&json!(tag)) {
                list.push(json!(tag))
            }
        }
    } else {
        let filters = tags
            .iter()
            .map(|tag| format!("tag:{tag}"))
            .collect::<Vec<_>>()
            .join(" ");
        args["query"] = json!(format!(
            "{filters} {}",
            str_arg(args, "query").unwrap_or("")
        ));
    }
    Ok(())
}
fn device_topic(args: &Value) -> bool {
    args["dimensions"]
        .as_object()
        .is_some_and(|m| m.keys().any(|k| k.eq_ignore_ascii_case("device")))
        || args["tags"].as_array().is_some_and(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .any(|s| s.trim().to_lowercase().starts_with("device:"))
        })
}
fn unpack(reply: &Value) -> Result<Value, String> {
    let text = reply
        .pointer("/result/content/0/text")
        .and_then(Value::as_str)
        .ok_or("未收到知识工具回执")?;
    if reply["result"]["isError"] != false {
        return Err(text.into());
    }
    serde_json::from_str(text).map_err(|_| "知识工具回执不是有效 JSON".into())
}

fn stamp(value: &mut Value, origin: &str) {
    if origin == "local" {
        if let Some(output) = value.as_object_mut() {
            output.remove("workspace");
        }
    }
    value["knowledgeScope"] = json!(origin);
    if let Some(items) = value["results"].as_array_mut() {
        for hit in items {
            hit["knowledgeScope"] = json!(origin)
        }
    }
}

impl McpRuntime {
    pub(super) fn can_use_private(&self) -> bool {
        !self.server
            && self.root.is_some()
            && matches!(scope::current(), Ok(None))
            && ["TIE_MCP_TOKEN", "TIE_MCP_TOKEN_FILE", "TIE_MCP_VIA"]
                .iter()
                .all(|key| std::env::var(key).unwrap_or_default().trim().is_empty())
    }

    fn device_source(&self) -> Result<tie_local::StorageSource, String> {
        if !self.can_use_private() {
            return Err(
                "当前连接无权访问执行设备的本机知识，请使用该设备的个人工作区 stdio 接入".into(),
            );
        }
        let data = tie_local::backend_session::app_data_dir()?;
        let source = private::source(&data)?;
        if self.local_owner.as_ref() != Some(&source.id) {
            return Err("登录账号已切换，请重新连接 MCP".into());
        }
        Ok(source)
    }

    pub(super) fn route_knowledge(&mut self, msg: &Value) -> Result<Option<Value>, String> {
        let name = msg["params"]["name"].as_str().unwrap_or("");
        let reply = |value: Value| {
            Ok(Some(
                json!({"jsonrpc":"2.0","id":msg["id"],"result":tool_ok(value)}),
            ))
        };
        if name == "tie_local_catalog" {
            if msg["params"]["arguments"] != json!({"scope":"local"}) {
                return Err("请明确选择本机知识范围".into());
            }
            let source = self.device_source()?;
            let data = tie_local::backend_session::app_data_dir()?;
            let catalog = tie_local::private_catalog::read(&data, &source.id)?.catalog;
            let entities: Vec<_> = catalog
                .entities
                .iter()
                .filter(|item| classify(&item.name) == Risk::General)
                .map(|item| json!({"id":item.id,"name":item.name,"kind":item.kind}))
                .collect();
            self.device_source()?;
            return reply(json!({"knowledgeScope":"local","entities":entities}));
        }
        if name == "tie_knowledge_review" {
            self.device_source()?;
            self.check_local_directory()?;
            let ws = LocalWorkspace::open(self.root.as_ref().unwrap(), self.source_id.as_deref())?;
            let mut findings = vec![];
            let pages = ws.load_all(false)?;
            for p in &pages {
                let reason = if tie_local::is_encrypted_markdown(&p.markdown) {
                    "locked"
                } else {
                    match risk(&json!([p.title, p.markdown, p.tags])) {
                        Risk::General => continue,
                        Risk::Device => "device",
                        Risk::Credential => "credential",
                    }
                };
                findings.push(json!({"pageId":p.id,"reason":reason}));
            }
            return reply(json!({"scanned":pages.len(),"review":findings,"modified":false}));
        }
        let write = name == "tie_write";
        let context = name == "tie_context";
        let mut args = msg["params"].get("arguments").cloned().unwrap_or(json!({}));
        if let Some(raw) = args.get("localGroups") {
            if !matches!(name, "tie_search" | "tie_context")
                || args["scope"] != "local"
                || args.get("onlyPageIds").is_some()
            {
                return Err("本机关联条件仅用于明确指定 local 的检索".into());
            }
            let source = self.device_source()?;
            let data = tie_local::backend_session::app_data_dir()?;
            let catalog = tie_local::private_catalog::read(&data, &source.id)?.catalog;
            let groups: Vec<Vec<String>> =
                serde_json::from_value(raw.clone()).map_err(|_| "本机关系条件格式无效")?;
            args["onlyPageIds"] = json!(catalog.restrict(&groups)?);
            args.as_object_mut().unwrap().remove("localGroups");
        }
        if !matches!(name, "tie_search" | "tie_get" | "tie_context" | "tie_write") {
            if args.get("localMarkdown").is_some() || args["scope"] == "local" {
                return Err("此工具不支持本机知识范围".into());
            }
            return Ok(None);
        }
        if !args.is_object() {
            return Err("arguments 必须是对象".into());
        }
        let explicit = args.get("scope").is_some();
        let mut target = if explicit {
            required_str(&args, "scope")?.to_owned()
        } else {
            "default".into()
        };
        let split = args.get("localMarkdown").is_some();
        if write {
            if !matches!(
                target.as_str(),
                "default" | "auto" | "local" | "cloud" | "split"
            ) {
                return Err("无效的写入范围".into());
            }
            if args.get("visibility").is_some() {
                return Err("可见范围由工作区权限决定，请勿用 visibility 改变权限".into());
            }
            if split && matches!(target.as_str(), "cloud" | "local") {
                return Err("localMarkdown 需要 auto 或 split".into());
            }
            if split {
                target = "split".into()
            }
            let mut content = args.clone();
            content.as_object_mut().unwrap().remove("password");
            if risk(&content) == Risk::Credential {
                return Err("检测到疑似凭据，请移除后再保存，密钥应存入凭据库".into());
            }
            content.as_object_mut().unwrap().remove("localMarkdown");
            if (risk(&content) == Risk::Device || device_topic(&args))
                && !matches!(target.as_str(), "local" | "cloud")
            {
                if target == "split" && device_topic(&args) {
                    return Err(
                        "设备维度请单独指明 local 或 cloud，避免将本机标识写入通用部分".into(),
                    );
                }
                if self.server
                    || target == "split"
                    || [
                        "pageId",
                        "parentId",
                        "parentTitle",
                        "expectedUpdatedAt",
                        "password",
                    ]
                    .iter()
                    .any(|k| !args[*k].is_null())
                    || args["matchTitle"] == true
                {
                    return Err(
                        "发现设备专属信息，请拆分本机部分，不能自动迁移既有页面或分类".into(),
                    );
                }
                target = "local".into()
            }
        } else {
            if split
                || !matches!(target.as_str(), "default" | "all" | "cloud" | "local")
                || (target == "all" && name == "tie_get")
            {
                return Err("无效的读取范围".into());
            }
            if target == "all"
                && ["root", "exclude", "view", "password"]
                    .iter()
                    .any(|key| args.get(*key).is_some())
            {
                return Err("跨库查询不接受分类、视图或密码，请分别查询".into());
            }
            if (target == "all" || context && target != "local") && risk(&args) != Risk::General {
                return Err("跨库查询只接受通用关键词，设备信息请用 local 查询".into());
            }
        }
        if self.server && matches!(target.as_str(), "local" | "all" | "split") {
            return Err("HTTP MCP 仅支持云端知识".into());
        }
        if !explicit
            && !context
            && !split
            && args.get("project_id").is_none()
            && args.get("dimensions").is_none()
            && target == "default"
        {
            return Ok(None);
        }
        if context {
            args["query"] = json!(required_str(&args, "task")?);
            args["limit"] = json!(int_arg(&args, "limit", 8).min(30));
            args.as_object_mut().unwrap().remove("task");
        }
        if target == "split" {
            for k in args.as_object().unwrap().keys() {
                if !matches!(
                    k.as_str(),
                    "scope"
                        | "title"
                        | "markdown"
                        | "localMarkdown"
                        | "project_id"
                        | "tags"
                        | "dimensions"
                ) {
                    return Err(
                        "拆分仅支持新建，接受 title、markdown、localMarkdown、project_id、tags"
                            .into(),
                    );
                }
            }
            for k in ["title", "markdown", "localMarkdown", "project_id"] {
                required_str(&args, k)?;
            }
        }
        dimensions(&mut args, write)?;
        args.as_object_mut().unwrap().remove("scope");
        let tool = if context { "tie_search" } else { name };
        let mut local = None;
        if target != "local" {
            self.refresh_transport();
        }
        let cloud = self.server || (!self.local_only && !matches!(self.http, Ok(None)));
        if matches!(target.as_str(), "cloud" | "split") && !cloud {
            return Err("未连接云端，未写入任何工作区".into());
        }
        if matches!(target.as_str(), "local" | "all" | "split") {
            let ws = private::open(&self.device_source()?)?;
            let local_args = if target == "split" {
                let body = args
                    .as_object_mut()
                    .unwrap()
                    .remove("localMarkdown")
                    .unwrap();
                json!({"title":format!("{} · 本机",args["title"].as_str().unwrap()),"markdown":body,"tags":args["tags"]})
            } else {
                args.clone()
            };
            let mut result =
                tie_local::changes::with_change_context(self.origin.clone(), None, false, || {
                    call_tool(&ws, tool, &local_args)
                })?;
            stamp(&mut result, "local");
            if write {
                result["sync"] = json!({"state":"skipped","reason":"local-only"})
            }
            if target == "local" {
                return reply(result);
            }
            local = Some(result);
        }
        // Carry an intentional cloud selection through the server's second check.
        if !self.server && target == "cloud" && write {
            args["scope"] = json!("cloud");
        }
        let request = json!({"jsonrpc":"2.0","id":msg["id"],"method":"tools/call","params":{"name":tool,"arguments":args}});
        let remote = if !self.server && (cloud || matches!(target.as_str(), "cloud" | "split")) {
            match self.send_remote(&request) {
                Ok(Some(response)) => Ok(response),
                Ok(None) => Err("云端连接已变更，请重新连接".to_owned()),
                Err(e) => Err(e),
            }
        } else {
            self.handle_base(&request)
                .ok_or("工作区没有响应".to_owned())
        };
        let mut result = match remote.and_then(|response| unpack(&response)) {
            Ok(result) => result,
            Err(error) if target == "split" => {
                return Ok(Some(
                    json!({"jsonrpc":"2.0","id":msg["id"],"result":tool_ok_error(json!({"local":local,"cloud":{"state":"unconfirmed","error":error},"next":"本机部分已保存。先核对云端，勿重复提交整批。"}))}),
                ))
            }
            Err(error) => return Err(error),
        };
        if !result.is_object() {
            return Err("知识工具回执格式错误".into());
        }
        stamp(&mut result, if cloud { "cloud" } else { "workspace" });
        if target == "split" {
            return reply(json!({"local":local,"cloud":result}));
        }
        if let Some(local) = local {
            let mut combined = local["results"].as_array().cloned().unwrap_or_default();
            combined.extend(
                result["results"]
                    .as_array()
                    .ok_or("工作区检索回执格式错误")?
                    .iter()
                    .cloned(),
            );
            return reply(
                json!({"results":combined,"knowledgeScope":"all","cloudConnected":cloud}),
            );
        }
        reply(result)
    }
}
