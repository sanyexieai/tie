use reqwest::{blocking::Client, redirect::Policy, Url};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{self, Receiver},
    thread,
    time::Duration,
};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpVerification {
    pub ok: bool,
    pub transport: String,
    pub checks: Vec<String>,
    pub error: Option<String>,
    pub page_read: bool,
    pub agent_session_verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
}

pub fn endpoint(raw: &str) -> Result<Url, String> {
    let mut url = Url::parse(raw.trim()).map_err(|_| "MCP 地址无效".to_owned())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("MCP 地址必须是不带凭据、查询参数和片段的 HTTP(S) 地址".into());
    }
    let path = url.path().trim_end_matches('/').to_owned();
    url.set_path(&path);
    Ok(url)
}

pub fn http(url: &Url, token: &str) -> McpVerification {
    http_with_workspace(url, token, None)
}

pub fn http_with_workspace(url: &Url, token: &str, workspace: Option<&str>) -> McpVerification {
    let mut result = initial("http");
    let outcome = (|| {
        let client = Client::builder()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(25))
            .build()
            .map_err(|_| "无法创建 MCP 检查连接".to_owned())?;
        let health_url = url
            .join("health")
            .map_err(|_| "服务器地址无效".to_owned())?;
        let health = client
            .get(health_url)
            .timeout(Duration::from_secs(5))
            .send()
            .map_err(|_| "服务器健康检查连接失败或超时".to_owned())?;
        if !health.status().is_success() {
            return Err("服务器健康检查失败".into());
        }
        let health: Value = health
            .json()
            .map_err(|_| "服务器健康检查响应无效".to_owned())?;
        if health["ok"] != true
            || health.pointer("/mcp/enabled") != Some(&json!(true))
            || health.pointer("/mcp/running") != Some(&json!(true))
        {
            return Err("服务器 HTTP MCP 尚未就绪".into());
        }
        if let Some(advertised) = health.pointer("/mcp/url").and_then(Value::as_str) {
            let advertised = endpoint(advertised)?;
            if advertised.origin() != url.origin() {
                return Err("健康检查返回不同源的 MCP 地址，未发送授权".into());
            }
        }
        result.checks.push("服务器健康检查通过".into());
        let mut session = None;
        let mut protocol = "2025-06-18".to_owned();
        verify(&mut result, |request| {
            let mut builder = client
                .post(url.clone())
                .bearer_auth(token)
                .header("Accept", "application/json, text/event-stream")
                .header("MCP-Protocol-Version", &protocol)
                .json(request);
            if let Some(workspace) = workspace {
                builder = builder.header("x-tie-workspace", workspace);
            }
            if let Some(session) = &session {
                builder = builder.header("Mcp-Session-Id", session);
            }
            let response = builder
                .send()
                .map_err(|_| "HTTP MCP 请求失败或超时".to_owned())?;
            if !response.status().is_success() {
                return Err(format!(
                    "HTTP MCP 检查返回 HTTP {}",
                    response.status().as_u16()
                ));
            }
            if let Some(value) = response
                .headers()
                .get("Mcp-Session-Id")
                .and_then(|v| v.to_str().ok())
            {
                session = Some(value.to_owned());
            }
            if request.get("id").is_none() {
                return Ok(json!({}));
            }
            let result = read_http_response(response, &request["id"])?;
            if request["method"] == "initialize" {
                protocol = result
                    .pointer("/result/protocolVersion")
                    .and_then(Value::as_str)
                    .ok_or("MCP 初始化缺少协商协议版本")?
                    .to_owned();
            }
            Ok(result)
        })
    })();
    finish(result, outcome)
}

pub fn local(cli: &Path, workspace: &Path) -> McpVerification {
    local_with_data(cli, workspace, None)
}

fn local_with_data(cli: &Path, workspace: &Path, app_data: Option<&Path>) -> McpVerification {
    let mut result = initial("local");
    let outcome = (|| {
        let mut session = StdioSession::start(cli, workspace, app_data)?;
        verify(&mut result, |request| session.request(request))
    })();
    finish(result, outcome)
}

fn initial(transport: &str) -> McpVerification {
    McpVerification {
        ok: false,
        transport: transport.into(),
        checks: vec![],
        error: None,
        page_read: false,
        agent_session_verified: false,
        workspace_id: None,
    }
}

fn finish(mut result: McpVerification, outcome: Result<(), String>) -> McpVerification {
    match outcome {
        Ok(()) => result.ok = true,
        Err(error) => result.error = Some(error),
    }
    result
}

fn verify(
    result: &mut McpVerification,
    mut rpc: impl FnMut(&Value) -> Result<Value, String>,
) -> Result<(), String> {
    let initialized = rpc(
        &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
            "protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"Tie connection check","version":"1"}
        }}),
    )?;
    if initialized.get("result").is_none() {
        return Err("MCP 初始化失败".into());
    }
    rpc(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}))?;
    result.checks.push("MCP 初始化通过".into());
    let tools = rpc(&json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}))?;
    let tools = tools
        .pointer("/result/tools")
        .and_then(Value::as_array)
        .ok_or("无法读取 MCP 工具列表")?;
    if !["tie_doctor", "tie_tree", "tie_get"]
        .iter()
        .all(|name| tools.iter().any(|tool| tool["name"] == *name))
    {
        return Err("服务器缺少 Tie 诊断或读取工具".into());
    }
    result.checks.push("Tie 工具发现通过".into());
    let doctor = tool_payload(rpc(
        &json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"tie_doctor","arguments":{}}}),
    )?)?;
    if doctor["ok"] != true || doctor["transport"] != result.transport {
        return Err("Tie 诊断失败或实际通道与选择不一致".into());
    }
    if result.transport == "http" {
        result.workspace_id = doctor["workspace"]
            .as_str()
            .and_then(|path| {
                path.trim_end_matches(['/', '\\'])
                    .rsplit(['/', '\\'])
                    .next()
            })
            .filter(|id| !id.is_empty())
            .map(str::to_owned);
    }
    result
        .checks
        .push(format!("tie_doctor 验证 {} 通道", result.transport));
    let tree = tool_payload(rpc(
        &json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"tie_tree","arguments":{"depth":1}}}),
    )?)?;
    let nodes = tree.as_array().ok_or("分类树响应无效")?;
    result.checks.push("分类树读取通过".into());
    for node in nodes
        .iter()
        .filter(|node| {
            node["encrypted"] != true && node["locked"] != true && node["id"].is_string()
        })
        .take(5)
    {
        let page = tool_payload(rpc(
            &json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"tie_get","arguments":{"id_or_title":node["id"]}}}),
        )?)?;
        if page["id"] != node["id"] {
            return Err("页面读取返回了不同的页面标识".into());
        }
        result.page_read =
            page["locked"] != true && page["encrypted"] != true && page["markdown"].is_string();
        if result.page_read {
            result.checks.push("页面正文读取通过".into());
            break;
        }
    }
    if !result.page_read {
        result
            .checks
            .push("没有可读的普通页面，已验证分类树访问并保留页面锁定".into());
    }
    Ok(())
}

fn tool_payload(response: Value) -> Result<Value, String> {
    let result = response.get("result").ok_or("MCP 工具调用失败")?;
    if result["isError"] == true {
        return Err("Tie 工具返回错误，连接尚未通过验证".into());
    }
    if let Some(value) = result.get("structuredContent") {
        return Ok(value.clone());
    }
    result["content"]
        .as_array()
        .and_then(|items| items.iter().find_map(|item| item["text"].as_str()))
        .and_then(|text| serde_json::from_str(text).ok())
        .ok_or("Tie 工具响应不是有效 JSON".into())
}

fn parse_response(text: &str, id: &Value) -> Result<Value, String> {
    let response = serde_json::from_str::<Value>(text)
        .ok()
        .or_else(|| {
            text.replace("\r\n", "\n").split("\n\n").find_map(|event| {
                let data = event
                    .lines()
                    .filter_map(|line| line.strip_prefix("data:").map(str::trim_start))
                    .collect::<Vec<_>>()
                    .join("\n");
                serde_json::from_str::<Value>(&data)
                    .ok()
                    .filter(|value| value.get("id") == Some(id))
            })
        })
        .ok_or("MCP 响应不是有效 JSON 或 SSE 消息")?;
    if response.get("id") != Some(id) || response.get("error").is_some() {
        return Err("MCP 返回了错误或不匹配的响应".into());
    }
    Ok(response)
}

fn read_http_response(response: reqwest::blocking::Response, id: &Value) -> Result<Value, String> {
    let sse = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.contains("text/event-stream"));
    if !sse {
        let text = response
            .text()
            .map_err(|_| "无法读取 HTTP MCP 响应".to_owned())?;
        return parse_response(&text, id);
    }
    let mut reader = BufReader::new(response);
    let mut data = String::new();
    loop {
        let mut line = String::new();
        let length = reader
            .read_line(&mut line)
            .map_err(|_| "读取 MCP SSE 事件失败或超时".to_owned())?;
        if length == 0 || line.trim_end().is_empty() {
            if let Ok(value) = serde_json::from_str::<Value>(&data) {
                if value.get("id") == Some(id) {
                    return parse_response(&data, id);
                }
            }
            data.clear();
            if length == 0 {
                return Err("MCP SSE 流未返回对应响应".into());
            }
        } else if let Some(value) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(value.trim());
        }
    }
}

struct StdioSession {
    child: Child,
    stdin: ChildStdin,
    receiver: Receiver<Result<String, String>>,
    reader: Option<thread::JoinHandle<()>>,
}

impl StdioSession {
    fn start(cli: &Path, workspace: &Path, app_data: Option<&Path>) -> Result<Self, String> {
        let mut command = Command::new(cli);
        if let Some(dir) = app_data {
            command.env("TIE_APP_DATA", dir);
        }
        command
            .arg("--workspace")
            .arg(workspace)
            .arg("mcp")
            .arg("--local-only")
            .env_remove("TIE_MCP_VIA")
            .env_remove("TIE_MCP_URL")
            .env_remove("TIE_MCP_TOKEN")
            .env_remove("TIE_MCP_TOKEN_FILE")
            .env_remove("TIE_MCP_WORKSPACE")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = command
            .spawn()
            .map_err(|_| "无法启动本地 Tie MCP".to_owned())?;
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let (sender, receiver) = mpsc::channel();
        let reader = thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let value = line.map_err(|_| "无法读取本地 MCP 响应".to_owned());
                if sender.send(value).is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            child,
            stdin,
            receiver,
            reader: Some(reader),
        })
    }

    fn request(&mut self, request: &Value) -> Result<Value, String> {
        writeln!(self.stdin, "{request}")
            .and_then(|_| self.stdin.flush())
            .map_err(|_| "无法发送本地 MCP 请求".to_owned())?;
        let Some(id) = request.get("id") else {
            return Ok(json!({}));
        };
        let line = self
            .receiver
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| "本地 MCP 响应超时或进程已退出".to_owned())??;
        parse_response(&line, id)
    }
}

impl Drop for StdioSession {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::Read,
        net::TcpListener,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
    };

    struct Server {
        url: Url,
        stop: Arc<AtomicBool>,
        thread: Option<thread::JoinHandle<()>>,
    }

    impl Server {
        fn start(empty: bool, wrong_transport: bool, sse: bool) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let url =
                Url::parse(&format!("http://{}/mcp", listener.local_addr().unwrap())).unwrap();
            let address = url.to_string();
            let stop = Arc::new(AtomicBool::new(false));
            let stopping = stop.clone();
            let handle = thread::spawn(move || {
                let mut open_streams = Vec::new();
                while !stopping.load(Ordering::Relaxed) {
                    let Ok((mut stream, _)) = listener.accept() else {
                        thread::sleep(Duration::from_millis(2));
                        continue;
                    };
                    // Accepted sockets inherit the listener mode on Windows.
                    stream.set_nonblocking(false).unwrap();
                    stream
                        .set_read_timeout(Some(Duration::from_secs(3)))
                        .unwrap();
                    let mut bytes = vec![];
                    let mut chunk = [0; 4096];
                    let header_end = loop {
                        let n = stream.read(&mut chunk).unwrap();
                        assert!(n > 0);
                        bytes.extend_from_slice(&chunk[..n]);
                        if let Some(end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
                            break end + 4;
                        }
                    };
                    let headers = String::from_utf8_lossy(&bytes[..header_end]).to_string();
                    let length: usize = headers
                        .lines()
                        .find_map(|line| {
                            let (key, value) = line.split_once(':')?;
                            key.eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse().unwrap())
                        })
                        .unwrap_or(0);
                    while bytes.len() < header_end + length {
                        let n = stream.read(&mut chunk).unwrap();
                        assert!(n > 0);
                        bytes.extend_from_slice(&chunk[..n]);
                    }
                    let mut status = "200 OK";
                    let mut content_type = "application/json";
                    let mut session_header = "";
                    let mut body = if headers.starts_with("GET /health ") {
                        json!({"ok":true,"mcp":{"enabled":true,"running":true,"url":address}})
                            .to_string()
                    } else {
                        assert!(headers
                            .to_lowercase()
                            .contains("authorization: bearer fixture-agent-token"));
                        let request: Value =
                            serde_json::from_slice(&bytes[header_end..header_end + length])
                                .unwrap();
                        let result = match request["method"].as_str().unwrap() {
                            "initialize" => {
                                session_header = "Mcp-Session-Id: fixture-session\r\n";
                                json!({"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"Tie fixture","version":"1"}})
                            }
                            "notifications/initialized" => {
                                status = "202 Accepted";
                                Value::Null
                            }
                            "tools/list" => {
                                json!({"tools":[{"name":"tie_doctor"},{"name":"tie_tree"},{"name":"tie_get"}]})
                            }
                            "tools/call" => {
                                assert!(headers
                                    .to_lowercase()
                                    .contains("mcp-session-id: fixture-session"));
                                assert!(headers
                                    .to_lowercase()
                                    .contains("mcp-protocol-version: 2025-03-26"));
                                let value = match request
                                    .pointer("/params/name")
                                    .and_then(Value::as_str)
                                    .unwrap()
                                {
                                    "tie_doctor" => {
                                        json!({"ok":true,"transport":if wrong_transport {"local"} else {"http"}})
                                    }
                                    "tie_tree" => {
                                        if empty {
                                            json!([])
                                        } else {
                                            json!([{"id":"pg_fixture","title":"Fixture"}])
                                        }
                                    }
                                    "tie_get" => {
                                        json!({"id":"pg_fixture","markdown":"# Fixture","locked":false})
                                    }
                                    other => panic!("unexpected tool {other}"),
                                };
                                json!({"content":[{"type":"text","text":value.to_string()}],"isError":false})
                            }
                            other => panic!("unexpected request {other}"),
                        };
                        if request.get("id").is_none() {
                            String::new()
                        } else {
                            json!({"jsonrpc":"2.0","id":request["id"],"result":result}).to_string()
                        }
                    };
                    let streaming = sse && !body.is_empty() && !headers.starts_with("GET ");
                    if streaming {
                        body = format!("event: message\ndata: {body}\n\n");
                        content_type = "text/event-stream";
                    }
                    if streaming {
                        write!(stream, "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\n{session_header}Transfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n{:x}\r\n{body}\r\n", body.len()).unwrap();
                        stream.flush().unwrap();
                        open_streams.push(stream);
                    } else {
                        write!(stream, "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\n{session_header}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                    }
                }
            });
            Self {
                url,
                stop,
                thread: Some(handle),
            }
        }
    }

    impl Drop for Server {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            self.thread.take().unwrap().join().unwrap();
        }
    }

    #[test]
    fn http_probe_initializes_authenticated_json_and_sse_sessions_and_reads_a_page() {
        for sse in [false, true] {
            let server = Server::start(false, false, sse);
            let started = std::time::Instant::now();
            let result = http(&server.url, "fixture-agent-token");
            assert!(result.ok, "{:?}", result.error);
            assert!(result.page_read);
            assert_eq!(result.transport, "http");
            assert!(!result.agent_session_verified);
            assert!(
                started.elapsed() < Duration::from_secs(3),
                "must stop reading SSE after its matching response"
            );
        }
    }

    #[test]
    fn empty_workspace_is_connected_but_does_not_claim_a_page_read() {
        let server = Server::start(true, false, false);
        let result = http(&server.url, "fixture-agent-token");
        assert!(result.ok, "{:?}", result.error);
        assert!(!result.page_read);
        assert!(result.checks.iter().any(|check| check.contains("没有可读")));
    }

    #[test]
    fn http_probe_does_not_accept_a_local_transport_or_expose_the_credential() {
        let server = Server::start(false, true, false);
        let result = http(&server.url, "fixture-agent-token");
        assert!(!result.ok);
        assert!(!serde_json::to_string(&result)
            .unwrap()
            .contains("fixture-agent-token"));
    }

    #[test]
    #[ignore = "requires TIE_TEST_CLI pointing to a freshly built tie-cli"]
    fn stdio_probe_reads_a_real_workspace_through_the_actual_cli() {
        use tie_storage::local::{LocalWorkspace, WritePageInput};
        let cli = std::env::var_os("TIE_TEST_CLI").expect("set TIE_TEST_CLI");
        let fixture = std::env::temp_dir().join(format!(
            "tie-real-onboarding-probe-{}",
            tie_storage::local::new_page_id()
        ));
        let directory = fixture.join("workspace");
        let profile = fixture.join("profile");
        std::fs::create_dir_all(directory.join("pages")).unwrap();
        let workspace = LocalWorkspace::open(&directory, None).unwrap();
        workspace
            .write_page(WritePageInput {
                title: Some("Connection fixture".into()),
                markdown: Some("# Connection fixture\n\nActual CLI read".into()),
                ..Default::default()
            })
            .unwrap();
        std::fs::create_dir_all(directory.join(".tie")).unwrap();
        std::fs::write(
            directory.join(".tie/sync.json"),
            r#"{"engine":"backend","url":"http://127.0.0.1:1","workspaceId":"ws_unreachable"}"#,
        )
        .unwrap();
        let result = local_with_data(Path::new(&cli), &directory, Some(&profile));
        // An unowned legacy binding must not bypass a signed-in account.
        std::fs::create_dir_all(&profile).unwrap();
        std::fs::write(
            profile.join("backend-session.json"),
            r#"{"endpoint":"http://127.0.0.1:1","accessToken":"fixture-only","userId":"other-user","name":"Other","email":""}"#,
        )
        .unwrap();
        let blocked = local_with_data(Path::new(&cli), &directory, Some(&profile));
        std::fs::remove_dir_all(fixture).unwrap();
        assert!(!blocked.ok);
        assert!(result.ok, "{:?}", result.error);
        assert!(result.page_read);
        assert_eq!(result.transport, "local");
    }

    #[test]
    fn parses_json_and_sse_responses_without_accepting_another_request() {
        assert!(parse_response(r#"{"jsonrpc":"2.0","id":3,"result":{}}"#, &json!(3)).is_ok());
        assert!(parse_response(
            "event: message\r\ndata: {\"id\":3,\"result\":{}}\r\n\r\n",
            &json!(3)
        )
        .is_ok());
        assert!(parse_response(r#"{"id":4,"result":{}}"#, &json!(3)).is_err());
    }

    #[test]
    fn rejects_urls_that_can_embed_or_redirect_credentials() {
        for url in [
            "file:///tmp/mcp",
            "https://user:password@example.test/mcp",
            "https://example.test/mcp?token=private",
        ] {
            assert!(endpoint(url).is_err());
        }
        assert!(endpoint("https://example.test/mcp").is_ok());
    }
}
