use crate::{agent_mcp_probe, codex_mcp, common, mcp_environment};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{fs, path::Path, sync::Mutex};
use tauri::AppHandle;
use tie_storage::local::backend_session::{self, BackendSession};

const TARGET_FILE: &str = "mcp-environment-target.json";
static ENVIRONMENT_LOCK: Mutex<()> = Mutex::new(());

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct EnvironmentTarget {
    url: String,
    user_id: String,
    workspace_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EnvironmentStatus {
    environment_file: String,
    workspace_id: String,
}

// A refresh must retain the workspace chosen when the user copied the handoff.
fn read_target(directory: &Path) -> Result<Option<EnvironmentTarget>, String> {
    match fs::read(directory.join(TARGET_FILE)) {
        Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|_| "无法读取 MCP 环境的工作区信息".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("无法读取 MCP 环境的工作区信息".into()),
    }
}

fn belongs_to(target: &EnvironmentTarget, session: &BackendSession) -> bool {
    // A manually supplied token can predate login. Retain its selected workspace,
    // but obtain authorization again with the current account before exporting it.
    (target.user_id.is_empty() || target.user_id == session.user_id) && agent_mcp_probe::endpoint(&target.url).is_ok_and(|url| {
        tie_cli::backend_sync::same_backend_endpoint(codex_mcp::backend_base(&url).as_str(), &session.endpoint)
    })
}

fn persist(directory: &Path, target: &EnvironmentTarget, token: &str) -> Result<EnvironmentStatus, String> {
    mcp_environment::write(&target.url, token)?;
    fs::create_dir_all(directory).map_err(|_| "无法保存 MCP 环境的工作区信息".to_owned())?;
    fs::write(directory.join(TARGET_FILE), serde_json::to_vec(target).map_err(|_| "无法保存 MCP 环境的工作区信息".to_owned())?)
        .map_err(|_| "无法保存 MCP 环境的工作区信息".to_owned())?;
    Ok(EnvironmentStatus {
        environment_file: mcp_environment::file_path()?.to_string_lossy().into_owned(),
        workspace_id: target.workspace_id.clone(),
    })
}

fn clear_at(directory: &Path) -> Result<(), String> {
    mcp_environment::clear()?;
    match fs::remove_file(directory.join(TARGET_FILE)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("无法清理 MCP 环境的工作区信息".into()),
    }
}

pub(crate) fn clear(app: &AppHandle) -> Result<(), String> {
    let _guard = ENVIRONMENT_LOCK.lock().map_err(|_| "无法锁定 MCP 环境".to_owned())?;
    clear_at(&common::app_data_dir(app)?)
}

pub(crate) fn refresh(app: &AppHandle) -> Result<(), String> {
    let _guard = ENVIRONMENT_LOCK.lock().map_err(|_| "无法锁定 MCP 环境".to_owned())?;
    let directory = common::app_data_dir(app)?;
    let Some(session) = backend_session::read_session_at(&directory)? else {
        return clear_at(&directory);
    };
    let previous = read_target(&directory)?;
    if previous.as_ref().is_some_and(|target| !belongs_to(target, &session)) {
        clear_at(&directory)?;
    }
    let device = common::settings::app_change_origin(app)?.device_id;
    if let Some((target, token)) = session_token(&session, &device, previous.as_ref(), None)? {
        persist(&directory, &target, &token)?;
    }
    Ok(())
}

fn session_token(
    session: &BackendSession,
    device: &str,
    previous: Option<&EnvironmentTarget>,
    requested: Option<(&reqwest::Url, &str)>,
) -> Result<Option<(EnvironmentTarget, String)>, String> {
    let http = codex_mcp::api_client()?;
    let (url, workspace_id) = if let Some((url, workspace)) = requested {
        (url.clone(), workspace.to_owned())
    } else {
        let base = agent_mcp_probe::endpoint(&session.endpoint)?;
        let health: Value = http.get(format!("{}/health", base.as_str().trim_end_matches('/'))).send()
            .and_then(|response| response.error_for_status()).and_then(|response| response.json())
            .map_err(|_| "无法检查服务器 MCP 状态，稍后复制提示词时将重试".to_owned())?;
        if health["ok"] != true || health["mcp"]["enabled"] != true || health["mcp"]["running"] != true {
            return Ok(None);
        }
        let url = agent_mcp_probe::endpoint(health["mcp"]["url"].as_str().ok_or("服务器没有提供 MCP 地址")?)?;
        if !tie_cli::backend_sync::same_backend_endpoint(codex_mcp::backend_base(&url).as_str(), &session.endpoint) {
            return Err("服务器报告了不同的 MCP 地址，未发送登录凭据".into());
        }
        let workspaces: Value = http.get(codex_mcp::backend_base(&url).join("api/v1/workspaces").map_err(|_| "服务器地址无效".to_owned())?)
            .bearer_auth(&session.access_token).send().and_then(|response| response.error_for_status()).and_then(|response| response.json())
            .map_err(|_| "无法读取 MCP 授权工作区".to_owned())?;
        let workspaces = workspaces.as_array().ok_or("服务器工作区列表格式无效")?;
        let previous = previous.filter(|target| belongs_to(target, session));
        let workspace = workspaces.iter().find(|item| previous.is_some_and(|target| item["id"].as_str() == Some(&target.workspace_id)))
            .or_else(|| workspaces.iter().find(|item| item["default"] == true)).or_else(|| workspaces.first());
        let Some(workspace_id) = workspace.and_then(|item| item["id"].as_str()) else { return Ok(None); };
        (url, workspace_id.to_owned())
    };
    if !tie_cli::backend_sync::same_backend_endpoint(codex_mcp::backend_base(&url).as_str(), &session.endpoint) {
        return Err("当前登录不属于此服务器，请提供该服务器的 MCP token".into());
    }
    let name = format!("Tie Agent environment · {device} · {workspace_id}");
    let token = codex_mcp::provision_mcp_token(&url, &workspace_id, &name, &session.access_token)?;
    Ok(Some((EnvironmentTarget { url: url.to_string(), user_id: session.user_id.clone(), workspace_id }, token.value)))
}

#[tauri::command]
pub(crate) async fn ensure_agent_mcp_environment(
    app: AppHandle,
    mode: String,
    mcp_url: Option<String>,
    token: Option<String>,
    workspace_id: Option<String>,
) -> Result<Option<EnvironmentStatus>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::runtime_environment::prepare(&app, codex_mcp::resolve_tie_cli_binary(Some(&app)).as_deref())?;
        if mode == "local" { return Ok(None); }
        if mode != "http" { return Err("接入方式只能是 local 或 http".into()); }
        let url = agent_mcp_probe::endpoint(mcp_url.as_deref().ok_or("请提供 HTTP MCP 地址")?)?;
        let workspace = workspace_id.as_deref().map(str::trim).filter(|value| !value.is_empty());
        let _guard = ENVIRONMENT_LOCK.lock().map_err(|_| "无法锁定 MCP 环境".to_owned())?;
        let directory = common::app_data_dir(&app)?;
        let saved = backend_session::read_session_at(&directory)?;
        let saved = saved.filter(|session| tie_cli::backend_sync::same_backend_endpoint(codex_mcp::backend_base(&url).as_str(), &session.endpoint));
        let (target, token) = if let Some(token) = token.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
            (verified_target(&url, token, workspace, saved.as_ref())?, token.to_owned())
        } else if saved.is_some() {
            let workspace = workspace.ok_or("请选择授权工作区")?;
            let session = tie_cli::backend_sync::ensure_session_at(&directory, false)
                .map_err(|_| "请先登录此服务器，或提供 MCP token".to_owned())?;
            let device = common::settings::app_change_origin(&app)?.device_id;
            session_token(&session, &device, None, Some((&url, workspace)))?.ok_or("没有可用的 MCP 授权")?
        } else {
            let (saved_url, token) = mcp_environment::read()?.ok_or("请先登录此服务器，或提供 MCP token")?;
            if agent_mcp_probe::endpoint(&saved_url)? != url { return Err("已保存的 MCP 令牌属于其他服务器，请提供此服务器的令牌".into()); }
            let previous = read_target(&directory)?;
            let expected = workspace.or_else(|| previous.as_ref().filter(|target| target.url == url.as_str()).map(|target| target.workspace_id.as_str()));
            (verified_target(&url, &token, expected, None)?, token)
        };
        persist(&directory, &target, &token).map(Some)
    }).await.map_err(|_| "MCP 环境准备任务失败".to_owned())?
}

fn verified_target(url: &reqwest::Url, token: &str, workspace: Option<&str>, session: Option<&BackendSession>) -> Result<EnvironmentTarget, String> {
    let result = agent_mcp_probe::http(url, token);
    if !result.ok { return Err(result.error.unwrap_or_else(|| "MCP 令牌验证失败".into())); }
    let actual = result.workspace_id.ok_or("无法确认 MCP 令牌的工作区")?;
    if workspace.is_some_and(|expected| expected != actual) { return Err("MCP 令牌不属于所选工作区".into()); }
    Ok(EnvironmentTarget { url: url.to_string(), user_id: session.map(|session| session.user_id.clone()).unwrap_or_default(), workspace_id: actual })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{io::{BufRead, BufReader, Read, Write}, net::TcpListener, sync::{Arc, atomic::{AtomicBool, Ordering}}, thread, time::Duration};

    #[test]
    fn login_refresh_and_copy_resolve_scoped_tokens_without_reusing_another_account() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let url = format!("{endpoint}/mcp");
        let stop = Arc::new(AtomicBool::new(false));
        let requests = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let revoked = Arc::new(AtomicBool::new(false));
        let disabled = Arc::new(AtomicBool::new(false));
        let (stopping, received, is_revoked, is_disabled, advertised) = (stop.clone(), requests.clone(), revoked.clone(), disabled.clone(), url.clone());
        let server = thread::spawn(move || {
            while !stopping.load(Ordering::Relaxed) {
                let Ok((mut stream, _)) = listener.accept() else { thread::sleep(Duration::from_millis(2)); continue; };
                // Windows inherits the listener's nonblocking mode. Read the request with a timeout.
                stream.set_nonblocking(false).unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                let mut reader = BufReader::new(&mut stream);
                let mut first = String::new(); reader.read_line(&mut first).unwrap();
                let mut length = 0;
                let mut authorized = false;
                loop {
                    let mut line = String::new(); reader.read_line(&mut line).unwrap();
                    if line.trim().is_empty() { break; }
                    if let Some((key, value)) = line.split_once(':') {
                        if key.eq_ignore_ascii_case("content-length") { length = value.trim().parse().unwrap(); }
                        if key.eq_ignore_ascii_case("authorization") { authorized = value.trim() == "Bearer fixture-login-access"; }
                    }
                }
                let mut body = vec![0; length]; reader.read_exact(&mut body).unwrap();
                drop(reader);
                let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                received.lock().unwrap().push((first.trim().to_owned(), body.clone()));
                let response = if first.starts_with("GET /health ") {
                    json!({"ok":true,"mcp":{"enabled":!is_disabled.load(Ordering::Relaxed),"running":true,"url":advertised}})
                } else {
                    assert!(authorized);
                    if first.starts_with("GET /api/v1/workspaces ") {
                        json!([{"id":"ws_default","default":true},{"id":"ws_selected"}])
                    } else if first.starts_with("GET /api/v1/me/mcp-tokens ") {
                        if is_revoked.load(Ordering::Relaxed) { json!([]) } else {
                            json!([{"id":"token_selected","name":"Tie Agent environment · fixture-device · ws_selected","workspaceId":"ws_selected","canReveal":true}])
                        }
                    } else if first.starts_with("GET /api/v1/me/mcp-tokens/token_selected/secret ") {
                        json!({"token":"fixture-existing-mcp-token"})
                    } else if first.starts_with("POST /api/v1/me/mcp-tokens ") {
                        assert_eq!(body["reveal"], true);
                        json!({"token":"fixture-new-mcp-token","record":{"id":"token_new"}})
                    } else { panic!("unexpected fixture request: {first}"); }
                }.to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
            }
        });
        let session = BackendSession { endpoint, access_token: "fixture-login-access".into(), refresh_token: String::new(), access_expires_at: String::new(), user_id: "user_current".into(), email: String::new(), name: String::new() };
        let device = "fixture-device";
        let (default, token) = session_token(&session, device, None, None).unwrap().unwrap();
        assert_eq!(default.workspace_id, "ws_default");
        assert_eq!(token, "fixture-new-mcp-token");
        assert_ne!(token, session.access_token);
        let selected = EnvironmentTarget { url: url.clone(), workspace_id: "ws_selected".into(), user_id: session.user_id.clone() };
        let (renewed, token) = session_token(&session, device, Some(&selected), None).unwrap().unwrap();
        assert_eq!(renewed.workspace_id, "ws_selected");
        assert_eq!(token, "fixture-existing-mcp-token");
        let other = EnvironmentTarget { user_id: "user_previous".into(), ..selected };
        assert_eq!(session_token(&session, device, Some(&other), None).unwrap().unwrap().0.workspace_id, "ws_default");
        let parsed = reqwest::Url::parse(&url).unwrap();
        assert_eq!(session_token(&session, device, None, Some((&parsed, "ws_selected"))).unwrap().unwrap().1, "fixture-existing-mcp-token");
        revoked.store(true, Ordering::Relaxed);
        assert_eq!(session_token(&session, device, None, Some((&parsed, "ws_selected"))).unwrap().unwrap().1, "fixture-new-mcp-token");
        disabled.store(true, Ordering::Relaxed);
        assert!(session_token(&session, device, None, None).unwrap().is_none());
        let foreign = reqwest::Url::parse("https://other.example.invalid/mcp").unwrap();
        assert!(session_token(&session, device, None, Some((&foreign, "ws_selected"))).is_err());
        stop.store(true, Ordering::Relaxed); server.join().unwrap();
        let requests = requests.lock().unwrap();
        let issued = requests.iter().filter(|(request, _)| request.starts_with("POST ")).map(|(_, body)| body["workspaceId"].as_str().unwrap()).collect::<Vec<_>>();
        assert_eq!(issued, ["ws_default", "ws_default", "ws_selected"]);
    }
}
