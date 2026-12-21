use serde::Serialize;
use crate::agent_mcp_probe::{self, McpVerification};
use serde_json::{json, Map, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};
use tauri::{AppHandle, Manager};

const SERVER_NAME: &str = "tie";
const MCP_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, PartialEq, Eq)]
enum AgentClient {
    Codex,
    Cursor,
    Claude,
}

impl AgentClient {
    fn parse(id: &str) -> Option<Self> {
        match id.trim().to_ascii_lowercase().as_str() {
            "codex" => Some(Self::Codex),
            "cursor" => Some(Self::Cursor),
            "claude" | "claude-code" | "claudecode" => Some(Self::Claude),
            _ => None,
        }
    }

    fn id(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Cursor => "cursor",
            Self::Claude => "claude",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Codex => "Codex",
            Self::Cursor => "Cursor",
            Self::Claude => "Claude Code",
        }
    }

    fn all() -> [Self; 3] {
        [Self::Codex, Self::Cursor, Self::Claude]
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentClientStatus {
    pub id: String,
    pub label: String,
    pub configured: bool,
    pub workspace_path: Option<String>,
    pub config_path: String,
    pub error: Option<String>,
    pub mode: Option<String>,
    pub backup_available: bool,
    pub detected: bool,
    pub restart_required: bool,
    pub fallback_required: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMcpStatus {
    pub mcp_ready: bool,
    pub server_path: Option<String>,
    pub mcp_error: Option<String>,
    pub clients: Vec<AgentClientStatus>,
    pub verification: Option<McpVerification>,
}

fn home_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .home_dir()
        .map_err(|error| format!("无法定位用户主目录：{error}"))
}

fn codex_home(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(raw) = std::env::var("CODEX_HOME") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    Ok(home_dir(app)?.join(".codex"))
}

fn codex_config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(codex_home(app)?.join("config.toml"))
}

fn cursor_config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(home_dir(app)?.join(".cursor").join("mcp.json"))
}

fn claude_config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(home_dir(app)?.join(".claude.json"))
}

fn config_path_for(app: &AppHandle, client: AgentClient) -> Result<PathBuf, String> {
    match client {
        AgentClient::Codex => codex_config_path(app),
        AgentClient::Cursor => cursor_config_path(app),
        AgentClient::Claude => claude_config_path(app),
    }
}

fn installed_mcp_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("mcp");
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    Ok(directory)
}

fn path_separator() -> char {
    if cfg!(windows) { ';' } else { ':' }
}

fn command_path_env() -> String {
    let sep = path_separator();
    let mut parts = Vec::new();
    if let Ok(current) = std::env::var("PATH") {
        for item in current.split(sep) {
            if !item.is_empty() && !parts.iter().any(|existing| existing == item) {
                parts.push(item.to_owned());
            }
        }
    }

    #[cfg(windows)]
    {
        let extra = [
            r"C:\Program Files\nodejs",
            r"C:\Program Files (x86)\nodejs",
        ];
        for item in extra {
            if Path::new(item).is_dir() && !parts.iter().any(|existing| existing == item) {
                parts.push(item.to_owned());
            }
        }
        if let Ok(profile) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
            for item in [
                format!(r"{profile}\AppData\Roaming\npm"),
                format!(r"{profile}\AppData\Local\fnm_multishells"),
                format!(r"{profile}\.fnm\current"),
                format!(r"{profile}\scoop\apps\nodejs\current"),
                format!(r"{profile}\scoop\shims"),
                format!(r"{profile}\.volta\bin"),
                format!(r"{profile}\.asdf\shims"),
            ] {
                if Path::new(&item).is_dir() && !parts.iter().any(|existing| existing == &item) {
                    parts.push(item);
                }
            }
            // nvm-windows: %NVM_SYMLINK% or latest under %NVM_HOME%
            if let Ok(nvm_symlink) = std::env::var("NVM_SYMLINK") {
                if Path::new(&nvm_symlink).is_dir()
                    && !parts.iter().any(|existing| existing == &nvm_symlink)
                {
                    parts.push(nvm_symlink);
                }
            }
            if let Ok(nvm_home) = std::env::var("NVM_HOME") {
                if !parts.iter().any(|existing| existing == &nvm_home) {
                    parts.push(nvm_home);
                }
            }
            let local_programs = format!(r"{profile}\AppData\Local\Programs\node");
            if Path::new(&local_programs).is_dir()
                && !parts.iter().any(|existing| existing == &local_programs)
            {
                parts.push(local_programs);
            }
        }
        if let Ok(program_files) = std::env::var("ProgramFiles") {
            let nodejs = PathBuf::from(&program_files).join("nodejs");
            let text = nodejs.to_string_lossy().into_owned();
            if nodejs.is_dir() && !parts.iter().any(|existing| existing == &text) {
                parts.push(text);
            }
        }
    }

    #[cfg(not(windows))]
    {
        for item in [
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/snap/bin",
            "/opt/homebrew/bin",
            "/home/linuxbrew/.linuxbrew/bin",
        ] {
            if !parts.iter().any(|existing| existing == item) {
                parts.push(item.to_owned());
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            for item in [
                format!("{home}/.local/bin"),
                format!("{home}/.nvm/current/bin"),
                format!("{home}/.fnm/current/bin"),
                format!("{home}/.volta/bin"),
                format!("{home}/.asdf/shims"),
            ] {
                if Path::new(&item).is_dir() && !parts.iter().any(|existing| existing == &item) {
                    parts.push(item);
                }
            }
        }
    }

    parts.join(&sep.to_string())
}

fn mcp_package_marker(dir: &Path) -> PathBuf {
    dir.join("SKILL.md")
}

fn escape_toml_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| format!("\"{value}\""))
}

/// Windows `canonicalize` 会产出 `\\?\C:\...`；写入外部配置前去掉。
fn path_for_external_config(path: &Path) -> PathBuf {
    tie_storage::fs_path::for_external_config(path)
}

fn codex_tie_entry(config: &str) -> Option<toml_edit::Item> {
    let document = config.parse::<toml_edit::DocumentMut>().ok()?;
    document.get("mcp_servers")?.get("tie").cloned()
}

fn parse_configured_workspace_toml(config: &str) -> Option<String> {
    codex_tie_entry(config)?.get("env")?.get("TIE_WORKSPACE")?.as_str()
        .filter(|value| !value.is_empty()).map(str::to_owned)
}

fn parse_configured_workspace_json(config: &str) -> Option<String> {
    let value: Value = serde_json::from_str(config).ok()?;
    let env = value.get("mcpServers")?.get(SERVER_NAME)?.get("env")?;
    env.get("TIE_WORKSPACE")
        .and_then(|item| item.as_str())
        .filter(|item| !item.is_empty())
        .map(|item| item.to_owned())
}

fn parse_mcp_url_toml(config: &str) -> Option<String> {
    codex_tie_entry(config)?.get("url")?.as_str()
        .filter(|url| url.starts_with("http://") || url.starts_with("https://")).map(str::to_owned)
}

fn parse_mcp_url_json(config: &str) -> Option<String> {
    let url = serde_json::from_str::<Value>(config)
        .ok()?
        .get("mcpServers")?
        .get(SERVER_NAME)?
        .get("url")?
        .as_str()?
        .trim()
        .to_owned();
    if url.starts_with("http://") || url.starts_with("https://") {
        Some(url)
    } else {
        None
    }
}

fn tie_entry_uses_command_toml(config: &str) -> bool {
    codex_tie_entry(config).is_some_and(|entry| entry.get("command").is_some() || entry.get("args").is_some())
}

fn tie_entry_is_local_mcp_toml(config: &str) -> bool {
    let Some(entry) = codex_tie_entry(config) else { return false; };
    let command = entry.get("command").and_then(toml_edit::Item::as_str).unwrap_or("").to_lowercase();
    let mcp = entry.get("args").and_then(toml_edit::Item::as_array)
        .is_some_and(|args| args.iter().any(|argument| argument.as_str() == Some("mcp")));
    !command.contains("node") && command.contains("tie") && mcp
}

fn tie_entry_is_local_mcp_json(config: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(config) else {
        return false;
    };
    let Some(entry) = value.get("mcpServers").and_then(|item| item.get(SERVER_NAME)) else {
        return false;
    };
    let command = entry.get("command").and_then(Value::as_str).unwrap_or("").to_lowercase();
    let args = entry.get("args").map(|item| item.to_string()).unwrap_or_default().to_lowercase();
    !command.contains("node") && command.contains("tie") && args.contains("mcp")
}

fn tie_entry_uses_command_json(config: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(config) else {
        return false;
    };
    let Some(entry) = value.get("mcpServers").and_then(|item| item.get(SERVER_NAME)) else {
        return false;
    };
    entry.get("command").is_some() || entry.get("args").is_some()
}


fn change_actor_label(agent: &str) -> String {
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_default();
    let host = host.trim();
    if host.is_empty() {
        agent.to_owned()
    } else {
        format!("{agent} · {host}")
    }
}

fn local_mcp_env(workspace: &Path, actor: &str) -> Vec<(String, String)> {
    let mut env = vec![(
        "TIE_WORKSPACE".to_owned(),
        path_for_external_config(workspace).to_string_lossy().into_owned(),
    )];
    env.push(("TIE_MCP_LOCAL_ONLY".into(), "1".into()));
    let actor = actor.trim();
    if !actor.is_empty() {
        env.push(("TIE_ACTOR".to_owned(), actor.to_owned()));
    }
    env.push(("PATH".into(), command_path_env()));
    #[cfg(windows)]
    {
        for key in ["SystemRoot", "SYSTEMROOT", "windir", "WINDIR"] {
            if let Ok(value) = std::env::var(key) {
                if !value.is_empty() {
                    env.push((key.to_owned(), value));
                }
            }
        }
    }
    env
}

fn local_mcp_block(command: &str, workspace: &Path, actor: &str) -> String {
    let mut block = format!(
        "[mcp_servers.tie]\ncommand = {}\nargs = [\"mcp\"]\nenabled = true\n\n[mcp_servers.tie.env]\n",
        escape_toml_string(command)
    );
    for (key, value) in local_mcp_env(workspace, actor) {
        block.push_str(&format!("{} = {}\n", key, escape_toml_string(&value)));
    }
    block
}

fn local_mcp_json(command: &str, workspace: &Path, actor: &str, with_type: bool) -> Value {
    let mut entry = Map::new();
    if with_type {
        entry.insert("type".into(), json!("stdio"));
    }
    entry.insert("command".into(), json!(command));
    entry.insert("args".into(), json!(["mcp"]));
    let mut env_map = Map::new();
    for (key, value) in local_mcp_env(workspace, actor) {
        env_map.insert(key, json!(value));
    }
    entry.insert("env".into(), Value::Object(env_map));
    Value::Object(entry)
}

fn current_app_exe() -> Option<PathBuf> {
    std::env::current_exe().ok().map(|path| path.canonicalize().unwrap_or(path))
}

fn same_file(path: &Path, app: &Path) -> bool {
    let candidate = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    candidate == *app
}

fn look_like_tie_cli_name(name: &str) -> bool {
    #[cfg(windows)]
    {
        let lower = name.to_ascii_lowercase();
        lower == "tie-cli.exe" || (lower.starts_with("tie-") && lower.ends_with(".exe") && lower != "tie.exe")
    }
    #[cfg(not(windows))]
    {
        name == "tie-cli" || (name.starts_with("tie-") && !name.contains('.'))
    }
}

fn binary_serves_mcp(path: &Path) -> bool {
    let mut command = Command::new(path);
    command.arg("--help");
    let Ok(output) = crate::ai_cli::run_with_timeout(command, None, MCP_PROBE_TIMEOUT) else {
        return false;
    };
    if !output.status.success() && output.stdout.is_empty() {
        return false;
    }
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    text.lines().any(|line| line.trim().starts_with("mcp"))
}

fn find_tie_cli_in_dir(dir: &Path) -> Option<PathBuf> {
    let app = current_app_exe();
    let reject = |path: &Path| app.as_ref().is_some_and(|exe| same_file(path, exe));
    let mut found = Vec::new();
    let preferred = dir.join(if cfg!(windows) { "tie-cli.exe" } else { "tie-cli" });
    if preferred.is_file() && !reject(&preferred) {
        found.push(preferred);
    }
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() || reject(&path) || found.iter().any(|item| item == &path) {
                continue;
            }
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if look_like_tie_cli_name(&name) {
                found.push(path);
            }
        }
    }
    found.into_iter().find(|path| binary_serves_mcp(path))
}

fn resolve_tie_cli_binary(app: Option<&AppHandle>) -> Option<PathBuf> {
    let running_app = current_app_exe();
    if let Ok(from_env) = std::env::var("TIE_CLI") {
        let path = PathBuf::from(from_env.trim());
        if path.is_file() && running_app.as_ref().is_none_or(|exe| !same_file(&path, exe)) {
            return Some(path);
        }
    }

    let mut dirs: Vec<PathBuf> = Vec::new();
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    dirs.push(manifest_dir.join("binaries"));
    for profile in ["release", "debug"] {
        dirs.push(manifest_dir.join("target").join(profile));
    }
    if let Some(app) = app {
        if let Ok(resource) = app.path().resource_dir() {
            dirs.push(resource.join("binaries"));
            dirs.push(resource);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            dirs.push(dir.to_path_buf());
        }
    }

    for dir in dirs {
        if let Some(found) = find_tie_cli_in_dir(&dir) {
            return Some(found);
        }
    }

    // Last resort: PATH
    let which = if cfg!(windows) { "where" } else { "which" };
    let mut command = Command::new(which);
    command.arg("tie");
    let output = crate::ai_cli::run_with_timeout(command, None, MCP_PROBE_TIMEOUT).ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(PathBuf::from)
        .find(|path| {
            path.is_file()
                && running_app.as_ref().is_none_or(|exe| !same_file(path, exe))
                && binary_serves_mcp(path)
        })
}

fn backup_file(path: &Path) -> Result<(), String> {
    if !path.is_file() {
        return Ok(());
    }
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("config");
    let backup = path.with_file_name(format!("{file_name}.bak-tie-{stamp}"));
    fs::copy(path, &backup).map_err(|error| error.to_string())?;
    private_file(&backup)?;
    Ok(())
}

enum TieMcpLaunch<'a> {
    Local {
        command: &'a str,
        workspace: &'a Path,
        actor: &'a str,
    },
    Http { url: &'a str, token: &'a str },
}

fn write_codex_config(app: &AppHandle, launch: TieMcpLaunch<'_>) -> Result<(), String> {
    let config_path = codex_config_path(app)?;
    write_codex_config_at(&config_path, launch)
}

fn write_codex_config_at(config_path: &Path, launch: TieMcpLaunch<'_>) -> Result<(), String> {
    if let Some(parent) = config_path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let existing = if config_path.is_file() {
        fs::read_to_string(&config_path).map_err(|error| error.to_string())?
    } else {
        String::new()
    };
    let mut document = existing.parse::<toml_edit::DocumentMut>().map_err(|_| "Codex 配置不是有效 TOML，未覆盖原文件".to_owned())?;
    let block = match launch {
        TieMcpLaunch::Local { command, workspace, actor } => local_mcp_block(command, workspace, actor),
        TieMcpLaunch::Http { url, token } => format!("[mcp_servers.tie]\nurl = {}\nenabled = true\n\n[mcp_servers.tie.http_headers]\nAuthorization = {}", escape_toml_string(url), escape_toml_string(&format!("Bearer {token}"))),
    };
    let generated = block.parse::<toml_edit::DocumentMut>().map_err(|_| "无法生成 Codex MCP 配置".to_owned())?;
    let servers = document.entry("mcp_servers").or_insert(toml_edit::Item::Table(toml_edit::Table::new()));
    let mut table = std::mem::take(servers).into_table().map_err(|_| "Codex mcp_servers 必须是表，未覆盖原文件".to_owned())?;
    let mut tie = generated["mcp_servers"]["tie"].clone();
    if let (Some(previous), Some(next)) = (table.get("tie").and_then(toml_edit::Item::as_table), tie.as_table_mut()) {
        *next.decor_mut() = previous.decor().clone();
    }
    table.insert("tie", tie);
    *servers = toml_edit::Item::Table(table);
    backup_file(config_path)?;
    write_private(config_path, document.to_string().as_bytes())
}

fn upsert_json_mcp_config(
    config_path: &Path,
    launch: TieMcpLaunch<'_>,
    with_type: bool,
) -> Result<(), String> {
    if let Some(parent) = config_path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }

    let mut root = if config_path.is_file() {
        let existing = fs::read_to_string(config_path).map_err(|error| error.to_string())?;
        if existing.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&existing)
                .map_err(|error| format!("无法解析 {}: {error}", config_path.display()))?
        }
    } else {
        json!({})
    };

    if !root.is_object() {
        return Err(format!(
            "{} 根节点必须是 JSON 对象，无法安全写入 MCP 配置。",
            config_path.display()
        ));
    }

    backup_file(config_path)?;

    let servers = root
        .as_object_mut()
        .ok_or_else(|| "无效的 MCP JSON 根对象".to_owned())?
        .entry("mcpServers")
        .or_insert_with(|| json!({}));

    if !servers.is_object() {
        return Err("mcpServers 必须是 JSON 对象，未覆盖原配置".into());
    }

    let servers = servers.as_object_mut().unwrap();
    let entry = match launch {
        TieMcpLaunch::Local { command, workspace, actor } => local_mcp_json(command, workspace, actor, with_type),
        TieMcpLaunch::Http { url, token } => {
            let mut entry = json!({ "url": url, "headers": { "Authorization": format!("Bearer {token}") } });
            if with_type { entry["type"] = json!("http"); }
            entry
        }
    };
    servers.insert(SERVER_NAME.to_owned(), entry);

    let pretty = serde_json::to_string_pretty(&root).map_err(|error| error.to_string())?;
    write_private(config_path, format!("{pretty}\n").as_bytes())
}

fn private_file(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true);
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    let mut file = options.open(path).map_err(|error| error.to_string())?;
    private_file(path)?;
    file.set_len(0).map_err(|error| error.to_string())?;
    file.write_all(bytes).map_err(|error| error.to_string())
}

fn copy_dir_recursive(from: &Path, to: &Path) -> Result<(), String> {
    fs::create_dir_all(to).map_err(|error| error.to_string())?;
    for entry in fs::read_dir(from).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let source = entry.path();
        let target = to.join(entry.file_name());
        if source.is_dir() {
            if entry.file_name() == *"node_modules" {
                continue;
            }
            copy_dir_recursive(&source, &target)?;
        } else {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            fs::copy(&source, &target).map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

fn hash_bytes(bytes: &[u8]) -> u64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    hasher.finish()
}

fn hash_file(path: &Path) -> Option<u64> {
    fs::read(path).ok().map(|bytes| hash_bytes(&bytes))
}

fn append_tree_hashes(root: &Path, prefix: &str, out: &mut Vec<String>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut names = entries
        .filter_map(|entry| entry.ok())
        .collect::<Vec<_>>();
    names.sort_by_key(|entry| entry.file_name());
    for entry in names {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let rel = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        if path.is_dir() {
            if name == "node_modules" || name == "test" {
                continue;
            }
            append_tree_hashes(&path, &rel, out);
        } else if let Some(hash) = hash_file(&path) {
            out.push(format!("{rel}:{hash:016x}"));
        }
    }
}

/// Content fingerprint of the packaged MCP sources (ignores node_modules / tests).
fn mcp_runtime_fingerprint(source: &Path) -> String {
    let mut parts = Vec::new();
    if let Some(hash) = hash_file(&source.join("package.json")) {
        parts.push(format!("package.json:{hash:016x}"));
    }
    if let Some(hash) = hash_file(&source.join("package-lock.json")) {
        parts.push(format!("package-lock.json:{hash:016x}"));
    }
    if let Some(hash) = hash_file(&source.join("SKILL.md")) {
        parts.push(format!("SKILL.md:{hash:016x}"));
    }
    append_tree_hashes(&source.join("src"), "src", &mut parts);
    append_tree_hashes(&source.join("skills"), "skills", &mut parts);
    parts.sort();
    parts.join("|")
}

fn mcp_runtime_stamp_path(target: &Path) -> PathBuf {
    target.join(".tie-mcp-runtime-stamp")
}

fn ensure_mcp_runtime(app: &AppHandle) -> Result<PathBuf, String> {
    let source = resolve_mcp_package_source(app)?;
    let target = installed_mcp_dir(app)?;
    let marker = mcp_package_marker(&target);
    let fingerprint = mcp_runtime_fingerprint(&source);
    let stamp_path = mcp_runtime_stamp_path(&target);
    let previous_stamp = fs::read_to_string(&stamp_path).unwrap_or_default();
    let needs_copy = !marker.is_file() || previous_stamp.trim() != fingerprint;

    if needs_copy {
        copy_dir_recursive(&source, &target)?;
    }

    if !marker.is_file() {
        return Err(format!("MCP 技能包不存在：{}", marker.display()));
    }
    fs::write(&stamp_path, &fingerprint).map_err(|error| error.to_string())?;
    Ok(path_for_external_config(&marker))
}

/// Best-effort：启动时把安装包内更新后的 tie-mcp 同步到应用数据目录。
/// Agent 配置已指向该目录时，无需再点「接入」即可用上新逻辑；仍需新开 Agent 会话加载。
pub fn refresh_installed_mcp_runtime(app: &AppHandle) -> Result<bool, String> {
    let source = match resolve_mcp_package_source(app) {
        Ok(path) => path,
        Err(_) => return Ok(false),
    };
    let target = installed_mcp_dir(app)?;
    let stamp_path = mcp_runtime_stamp_path(&target);
    let fingerprint = mcp_runtime_fingerprint(&source);
    let previous = fs::read_to_string(&stamp_path).unwrap_or_default();
    // 从未接入过也预热一份运行时，方便下次接入更快
    if previous.trim() == fingerprint && mcp_package_marker(&target).is_file() {
        return Ok(false);
    }
    ensure_mcp_runtime(app)?;
    Ok(true)
}

fn collect_skill_workspaces(app: &AppHandle) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut push = |raw: PathBuf| {
        let Ok(workspace) = validate_workspace(&raw) else {
            return;
        };
        if !out.iter().any(|item| item == &workspace) {
            out.push(workspace);
        }
    };

    for client in AgentClient::all() {
        if let Ok(status) = client_status(app, client) {
            if let Some(path) = status.workspace_path {
                push(PathBuf::from(path));
            }
        }
    }

    if let Ok((sources, _)) = crate::common::workspace_sources(app) {
        for source in sources {
            if tie_storage::local::private_workspace::private_id(&source.id) { continue; }
            if source.kind == "local" || source.kind == "smb" {
                push(PathBuf::from(source.path));
            }
        }
    }

    out
}

/// 启动 / 更新后：刷新 MCP 运行时，并用安装包模板覆盖各工作区打包 Skill（tie-memory + skills/*），再同步到 Agent Skill 目录。
/// Skill 文件可用 ≠ 每次更新都要跑；Agent 收尾由版本化 migration 目录决定（见 tie-update）。
fn refresh_mcp_and_skills_on_startup(app: &AppHandle) -> Result<(), String> {
    match refresh_installed_mcp_runtime(app) {
        Ok(true) => eprintln!("[tie] MCP runtime refreshed from package"),
        Ok(false) => {}
        Err(error) => eprintln!("[tie] MCP runtime refresh skipped: {error}"),
    }

    let workspaces = collect_skill_workspaces(app);
    if workspaces.is_empty() {
        return Ok(());
    }

    let clients = AgentClient::all().to_vec();
    for workspace in workspaces {
        match ensure_workspace_packaged_skills(app, &workspace) {
            Ok(names) if !names.is_empty() => eprintln!(
                "[tie] Skill templates overwritten ({}): {}",
                names.join(", "),
                workspace.join(".agents").join("skills").display()
            ),
            Ok(_) => {}
            Err(error) => eprintln!(
                "[tie] Skill template sync skipped ({}): {error}",
                workspace.display()
            ),
        }
        if let Err(error) = sync_workspace_skills(app, &workspace, &clients) {
            eprintln!(
                "[tie] Skill agent sync skipped ({}): {error}",
                workspace.display()
            );
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn refresh_startup_integrations(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || refresh_mcp_and_skills_on_startup(&app))
        .await
        .map_err(|error| error.to_string())?
}

fn mcp_source_override_path(app: &AppHandle) -> Option<PathBuf> {
    let file = app.path().app_data_dir().ok()?.join("mcp-source-override");
    if file.is_file() {
        let content = fs::read_to_string(&file).ok()?;
        let path = PathBuf::from(content.trim());
        if mcp_package_marker(&path).is_file() {
            return Some(path);
        }
    }
    None
}

fn save_mcp_source_override(app: &AppHandle, path: &Path) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    fs::write(
        dir.join("mcp-source-override"),
        path.to_string_lossy().as_bytes(),
    )
    .map_err(|e| e.to_string())
}

fn ancestors_scan(start: &Path) -> Vec<PathBuf> {
    let mut results = Vec::new();
    let mut dir = start.to_path_buf();
    for _ in 0..10 {
        let candidate = dir.join("packages").join("tie-mcp");
        if mcp_package_marker(&candidate).is_file() {
            results.push(candidate);
            break;
        }
        if !dir.pop() {
            break;
        }
    }
    results
}

fn candidate_mcp_sources(app: &AppHandle) -> Vec<PathBuf> {
    let mut candidates = Vec::new();

    // User override takes priority
    if let Some(path) = mcp_source_override_path(app) {
        candidates.push(path);
    }

    if let Ok(resource) = app.path().resource_dir() {
        // Current packaging maps to $RESOURCE/tie-mcp
        candidates.push(resource.join("tie-mcp"));
        // Older releases used ../packages/tie-mcp → $RESOURCE/_up_/packages/tie-mcp
        candidates.push(resource.join("_up_").join("packages").join("tie-mcp"));
        candidates.push(resource.join("packages").join("tie-mcp"));
    }

    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    candidates.push(manifest_dir.join("..").join("packages").join("tie-mcp"));
    // Ancestor scan from CARGO_MANIFEST_DIR
    candidates.extend(ancestors_scan(&manifest_dir));

    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("packages").join("tie-mcp"));
        candidates.extend(ancestors_scan(&cwd));
    }

    candidates
}

fn resolve_mcp_package_source(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(path) = mcp_source_override_path(app) {
        return Ok(path);
    }
    let candidates = candidate_mcp_sources(app);
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for candidate in &candidates {
        // override already handled; skip duplicates that are the override path
        let marker = mcp_package_marker(candidate);
        if !marker.is_file() {
            continue;
        }
        let stamp = [
            marker,
            candidate.join("package.json"),
        ]
        .into_iter()
        .filter_map(|path| fs::metadata(path).ok()?.modified().ok())
        .max()
        .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        match &best {
            Some((best_time, _)) if stamp <= *best_time => {}
            _ => best = Some((stamp, candidate.clone())),
        }
    }
    if let Some((_, path)) = best {
        return Ok(path);
    }
    let tried: Vec<String> = candidates.iter().map(|p| p.display().to_string()).collect();
    Err(format!(
        "找不到 tie-mcp 包。已尝试路径：{}。请确认仓库含 packages/tie-mcp，或重新安装应用。",
        tried.join(" ; ")
    ))
}

fn validate_workspace(path: &Path) -> Result<PathBuf, String> {
    let root = path_for_external_config(
        &path
            .canonicalize()
            .unwrap_or_else(|_| path.to_path_buf()),
    );
    let pages = root.join("pages");
    if !pages.is_dir() {
        return Err(format!(
            "工作区无效：未找到 pages 目录（{}）。请选择本地/SMB 存储源对应的目录。",
            pages.display()
        ));
    }
    Ok(root)
}

fn client_status(app: &AppHandle, client: AgentClient) -> Result<AgentClientStatus, String> {
    let config_path = config_path_for(app, client)?;
    let stale = "配置仍是用 node 启动 server.js。请更新接入：有后台地址时改为 HTTP，否则去掉该项并用本机 tie CLI。";
    let (configured, workspace_path, error) = if config_path.is_file() {
        let content = fs::read_to_string(&config_path).unwrap_or_default();
        let url = match client {
            AgentClient::Codex => parse_mcp_url_toml(&content),
            AgentClient::Cursor | AgentClient::Claude => parse_mcp_url_json(&content),
        };
        let uses_command = match client {
            AgentClient::Codex => tie_entry_uses_command_toml(&content),
            AgentClient::Cursor | AgentClient::Claude => tie_entry_uses_command_json(&content),
        };
        let local_mcp = match client {
            AgentClient::Codex => tie_entry_is_local_mcp_toml(&content),
            AgentClient::Cursor | AgentClient::Claude => tie_entry_is_local_mcp_json(&content),
        };
        let workspace = match client {
            AgentClient::Codex => parse_configured_workspace_toml(&content),
            AgentClient::Cursor | AgentClient::Claude => parse_configured_workspace_json(&content),
        };
        if url.is_some() && !uses_command {
            (true, workspace, None)
        } else if local_mcp {
            (true, workspace, None)
        } else if uses_command {
            (false, workspace, Some(stale.into()))
        } else {
            (false, None, None)
        }
    } else {
        (false, None, None)
    };

    let mode = if configured {
        let text = fs::read_to_string(&config_path).unwrap_or_default();
        Some(if configured_url(client, &text).is_some() { "http" } else { "local" }.to_owned())
    } else { None };
    let backup_available = read_local_backup(app, client)?.is_some_and(|value| {
        let text = fs::read_to_string(&config_path).unwrap_or_default();
        value.get("workspacePath").and_then(Value::as_str).is_some_and(|path| Path::new(path).join("pages").is_dir())
            && (mode.as_deref() != Some("http") || configured_url(client, &text).is_some_and(|url| {
                value["workspacePath"].as_str().is_some_and(|path| validate_local_switch(&url, Path::new(path), Some(&value), true).is_ok())
            }))
    });
    let text = fs::read_to_string(&config_path).unwrap_or_default();
    let bridge_workspace = cloud_bridge_workspace(client, &text);
    let backup_available = backup_available || bridge_workspace.as_ref().is_some_and(|root| root.join("pages").is_dir());
    let fallback_required = configured_url(client, &text).is_some() || bridge_workspace.is_some();
    let detected = config_path.is_file() || agent_executable_exists(client);
    Ok(AgentClientStatus {
        id: client.id().to_owned(),
        label: client.label().to_owned(),
        configured,
        workspace_path,
        config_path: config_path.to_string_lossy().into_owned(),
        error,
        mode,
        backup_available,
        detected,
        restart_required: false,
        fallback_required,
    })
}

fn status_for(app: &AppHandle) -> Result<AgentMcpStatus, String> {
    let cli = resolve_tie_cli_binary(Some(app));
    let mcp_ready = cli.is_some();
    let server = cli
        .as_ref()
        .map(|path| path.to_string_lossy().into_owned());
    let mcp_error = if mcp_ready {
        None
    } else {
        Some("未找到 tie CLI".into())
    };

    let mut clients = Vec::new();
    for client in AgentClient::all() {
        clients.push(client_status(app, client)?);
    }

    Ok(AgentMcpStatus {
        mcp_ready,
        server_path: server,
        mcp_error,
        clients,
        verification: None,
    })
}

fn configured_url(client: AgentClient, content: &str) -> Option<String> {
    match client { AgentClient::Codex => parse_mcp_url_toml(content), _ => parse_mcp_url_json(content) }
}

fn local_only_configured(client: AgentClient, content: &str) -> bool {
    if client == AgentClient::Codex {
        return codex_tie_entry(content).and_then(|entry| entry.get("env")?.get("TIE_MCP_LOCAL_ONLY")?.as_str().map(str::to_owned)).as_deref() == Some("1");
    }
    serde_json::from_str::<Value>(content).ok().and_then(|value| value.pointer("/mcpServers/tie/env/TIE_MCP_LOCAL_ONLY").and_then(Value::as_str).map(str::to_owned)).as_deref() == Some("1")
}

fn cloud_bridge_workspace(client: AgentClient, content: &str) -> Option<PathBuf> {
    if local_only_configured(client, content) { return None; }
    let (bridge, workspace) = match client {
        AgentClient::Codex => (tie_entry_is_local_mcp_toml(content), parse_configured_workspace_toml(content)),
        _ => (tie_entry_is_local_mcp_json(content), parse_configured_workspace_json(content)),
    };
    if !bridge { return None; }
    let workspace = PathBuf::from(workspace?);
    let binding: Value = serde_json::from_slice(&fs::read(workspace.join(".tie/sync.json")).ok()?).ok()?;
    if binding["engine"] != "backend" || binding["workspaceId"].as_str().is_none_or(str::is_empty)
        || binding["url"].as_str().is_none_or(|url| agent_mcp_probe::endpoint(url).is_err()) { return None; }
    Some(workspace)
}

fn agent_executable_exists(client: AgentClient) -> bool {
    let name = match client { AgentClient::Codex => "codex", AgentClient::Cursor => "cursor", AgentClient::Claude => "claude" };
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).any(|directory| {
        if cfg!(windows) { ["exe", "cmd", "bat"].iter().any(|extension| directory.join(format!("{name}.{extension}")).is_file()) }
        else { directory.join(name).is_file() }
    })
}

fn local_backup_path(app: &AppHandle, client: AgentClient) -> Result<PathBuf, String> {
    let directory = crate::common::app_data_dir(app)?.join("mcp").join("local-backups");
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    Ok(directory.join(format!("{}.json", client.id())))
}

fn read_local_backup(app: &AppHandle, client: AgentClient) -> Result<Option<Value>, String> {
    let path = local_backup_path(app, client)?;
    if !path.is_file() { return Ok(None); }
    serde_json::from_slice(&fs::read(path).map_err(|error| error.to_string())?)
        .map(Some).map_err(|_| "本地备用配置损坏，请重新检查接入".into())
}

fn workspace_matches_server(workspace: &Path, url: &reqwest::Url, workspace_id: &str) -> bool {
    let Ok(bytes) = fs::read(workspace.join(".tie/sync.json")) else { return false; };
    let Ok(binding) = serde_json::from_slice::<Value>(&bytes) else { return false; };
    binding["engine"] == "backend" && binding["workspaceId"] == workspace_id
        && binding["url"].as_str().is_some_and(|value| {
            tie_cli::backend_sync::same_backend_endpoint(value, backend_base(url).as_str())
        })
}

fn backend_base(url: &reqwest::Url) -> reqwest::Url {
    let mut base = url.clone();
    let path = url.path().trim_end_matches('/');
    let path = path.strip_suffix("/mcp").unwrap_or(path);
    base.set_path(&format!("{}/", path.trim_end_matches('/')));
    base
}

fn authenticated_session(url: &reqwest::Url) -> Result<tie_storage::local::backend_session::BackendSession, String> {
    let saved = tie_storage::local::backend_session::read_session()
        .map_err(|_| "无法读取本机登录授权".to_owned())?.ok_or("请先登录此服务器，或提供 MCP token")?;
    if !tie_cli::backend_sync::same_backend_endpoint(&saved.endpoint, backend_base(url).as_str()) {
        return Err("当前登录不属于此服务器，请提供该服务器的 MCP token".into());
    }
    tie_cli::backend_sync::ensure_session(false).map_err(|_| "当前登录授权不可用，请重新登录或提供 MCP token".into())
}

fn stored_http_token(client: AgentClient, text: &str) -> Option<String> {
    let header = if client == AgentClient::Codex {
        codex_tie_entry(text)?.get("http_headers")?.get("Authorization")?.as_str().map(str::to_owned)
    } else {
        serde_json::from_str::<Value>(text).ok()?.pointer("/mcpServers/tie/headers/Authorization")?.as_str().map(str::to_owned)
    }?;
    header.strip_prefix("Bearer ").map(str::to_owned)
}

fn parse_clients(clients: &[String]) -> Result<Vec<AgentClient>, String> {
    if clients.is_empty() {
        return Err("请至少选择一个客户端（Codex / Cursor / Claude Code）。".into());
    }
    let mut selected = Vec::new();
    for raw in clients {
        let Some(client) = AgentClient::parse(raw) else {
            return Err(format!("未知客户端：{raw}"));
        };
        if !selected.contains(&client) {
            selected.push(client);
        }
    }
    Ok(selected)
}

fn skill_sync_roots(app: &AppHandle, clients: &[AgentClient]) -> Result<Vec<PathBuf>, String> {
    let home = home_dir(app)?;
    let mut roots = vec![home.join(".agents").join("skills")];
    for client in clients {
        let extra = match client {
            AgentClient::Codex => None,
            AgentClient::Claude => Some(home.join(".claude").join("skills")),
            AgentClient::Cursor => Some(home.join(".cursor").join("skills")),
        };
        if let Some(path) = extra {
            if !roots.iter().any(|item| item == &path) {
                roots.push(path);
            }
        }
    }
    Ok(roots)
}

fn link_or_copy_skill(skill_dir: &Path, target: &Path) -> Result<(), String> {
    if target.exists() || target.is_symlink() {
        let existing = target.join("SKILL.md");
        let source = skill_dir.join("SKILL.md");
        if existing.is_file() && source.is_file() {
            #[cfg(unix)]
            {
                // 符号链接指向工作区真相源：工作区 SKILL 更新后自动生效。
                if target.is_symlink() {
                    return Ok(());
                }
            }
            // 实体目录：强制覆盖 SKILL.md，保证 Agent 侧与工作区一致。
            fs::copy(&source, &existing).map_err(|error| error.to_string())?;
            return Ok(());
        }
        return Ok(());
    }

    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(skill_dir, target).map_err(|error| {
            format!(
                "无法创建技能链接（{} → {}）：{error}",
                skill_dir.display(),
                target.display()
            )
        })?;
        return Ok(());
    }

    #[cfg(not(unix))]
    {
        fs::create_dir_all(target).map_err(|error| error.to_string())?;
        let source = skill_dir.join("SKILL.md");
        if source.is_file() {
            fs::copy(&source, target.join("SKILL.md")).map_err(|error| error.to_string())?;
        }
        Ok(())
    }
}

fn packaged_tie_skill_path(app: &AppHandle) -> Option<PathBuf> {
    let candidates = [
        resolve_mcp_package_source(app)
            .ok()
            .map(|root| root.join("SKILL.md")),
        installed_mcp_dir(app)
            .ok()
            .map(|root| root.join("SKILL.md")),
    ];
    candidates.into_iter().flatten().find(|path| path.is_file())
}

fn packaged_skills_root(app: &AppHandle) -> Option<PathBuf> {
    let candidates = [
        resolve_mcp_package_source(app)
            .ok()
            .map(|root| root.join("skills")),
        installed_mcp_dir(app)
            .ok()
            .map(|root| root.join("skills")),
    ];
    candidates.into_iter().flatten().find(|path| path.is_dir())
}

fn copy_skill_template_if_changed(source: &Path, dest_dir: &Path) -> Result<bool, String> {
    let dest = dest_dir.join("SKILL.md");
    if !source.is_file() {
        return Ok(false);
    }
    let source_hash = hash_file(source);
    let dest_hash = if dest.is_file() { hash_file(&dest) } else { None };
    if source_hash.is_some() && source_hash == dest_hash {
        return Ok(false);
    }
    fs::create_dir_all(dest_dir).map_err(|error| error.to_string())?;
    fs::copy(source, &dest).map_err(|error| {
        format!(
            "无法写入 Skill（{} → {}）：{error}",
            source.display(),
            dest.display()
        )
    })?;
    Ok(true)
}

/// 用安装包 / 仓库模板覆盖工作区 `tie-memory` Skill（内容不同才写盘）。
fn ensure_workspace_tie_skill(app: &AppHandle, workspace: &Path) -> Result<bool, String> {
    let dest_dir = workspace
        .join(".agents")
        .join("skills")
        .join("tie-memory");
    let Some(source) = packaged_tie_skill_path(app) else {
        return Ok(false);
    };
    copy_skill_template_if_changed(&source, &dest_dir)
}

/// 覆盖打包进安装包的额外 Skill（如版本化 `tie-update`）。有模板才写入；不删用户自建 Skill。
fn ensure_workspace_extra_packaged_skills(
    app: &AppHandle,
    workspace: &Path,
) -> Result<Vec<String>, String> {
    let Some(skills_root) = packaged_skills_root(app) else {
        return Ok(Vec::new());
    };
    let mut updated = Vec::new();
    for entry in fs::read_dir(&skills_root).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        if !entry.file_type().map(|item| item.is_dir()).unwrap_or(false) {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy().to_string();
        if name_str == "tie-memory" {
            continue;
        }
        let source = entry.path().join("SKILL.md");
        let dest_dir = workspace.join(".agents").join("skills").join(&name);
        if copy_skill_template_if_changed(&source, &dest_dir)? {
            updated.push(name_str);
        }
    }
    Ok(updated)
}

fn ensure_workspace_packaged_skills(app: &AppHandle, workspace: &Path) -> Result<Vec<String>, String> {
    let mut updated = Vec::new();
    if ensure_workspace_tie_skill(app, workspace)? {
        updated.push("tie-memory".into());
    }
    updated.extend(ensure_workspace_extra_packaged_skills(app, workspace)?);
    Ok(updated)
}

fn sync_workspace_skills(
    app: &AppHandle,
    workspace: &Path,
    clients: &[AgentClient],
) -> Result<(), String> {
    let skills_root = workspace.join(".agents").join("skills");
    if !skills_root.is_dir() {
        return Ok(());
    }
    let roots = skill_sync_roots(app, clients)?;
    let mut errors = Vec::new();
    for entry in fs::read_dir(&skills_root).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        if !entry.file_type().map(|item| item.is_dir()).unwrap_or(false) {
            continue;
        }
        let skill_dir = entry.path();
        if !skill_dir.join("SKILL.md").is_file() {
            continue;
        }
        let name = entry.file_name();
        for root in &roots {
            let target = root.join(&name);
            if let Err(error) = link_or_copy_skill(&skill_dir, &target) {
                errors.push(format!("{} → {}: {error}", skill_dir.display(), target.display()));
            }
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(format!("Skill 同步失败：{}", errors.join("; ")))
    }
}

struct AgentToken {
    client: AgentClient,
    value: String,
    created: Option<(reqwest::Url, String, String)>,
}

fn api_client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder().redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15)).build().map_err(|_| "无法创建服务器授权连接".into())
}

fn agent_token(app: &AppHandle, client: AgentClient, url: &reqwest::Url, workspace_id: &str) -> Result<AgentToken, String> {
    let session = authenticated_session(url)?;
    let identity = crate::common::settings::app_change_origin(app)?;
    let name = format!("Tie Agent · {} · {} · {}", client.id(), identity.device_id, workspace_id);
    provision_agent_token(client, url, workspace_id, &name, &session.access_token)
}

fn provision_agent_token(client: AgentClient, url: &reqwest::Url, workspace_id: &str, name: &str, access_token: &str) -> Result<AgentToken, String> {
    let endpoint = backend_base(url).join("api/v1/me/mcp-tokens").map_err(|_| "服务器授权地址无效".to_owned())?;
    let http = api_client()?;
    let response = http.get(endpoint.clone()).bearer_auth(access_token).send()
        .map_err(|_| "无法读取服务器 MCP 授权".to_owned())?;
    if !response.status().is_success() { return Err("无法读取服务器 MCP 授权，请重新登录".into()); }
    let tokens: Value = response.json().map_err(|_| "服务器授权列表格式无效".to_owned())?;
    if let Some(id) = tokens.as_array().and_then(|tokens| tokens.iter().rev().find(|item| item["name"] == name && item["workspaceId"] == workspace_id && item["canReveal"] == true)).and_then(|item| item["id"].as_str()) {
        let mut secret_url = endpoint.clone();
        secret_url.path_segments_mut().map_err(|_| "服务器授权地址无效".to_owned())?.push(id).push("secret");
        if let Ok(response) = http.get(secret_url).bearer_auth(access_token).send() {
            if response.status().is_success() {
                if let Ok(body) = response.json::<Value>() {
                    if let Some(value) = body["token"].as_str().filter(|value| !value.is_empty()) {
                        return Ok(AgentToken { client, value: value.to_owned(), created: None });
                    }
                }
            }
        }
    }
    let response = http.post(endpoint.clone()).bearer_auth(access_token)
        .json(&json!({"name":name,"workspaceId":workspace_id,"reveal":true})).send()
        .map_err(|_| "无法为 Agent 签发 MCP 授权".to_owned())?;
    if !response.status().is_success() { return Err("无法为 Agent 签发此工作区的 MCP 授权".into()); }
    let body: Value = response.json().map_err(|_| "服务器 MCP 授权响应无效".to_owned())?;
    let value = body["token"].as_str().filter(|value| !value.is_empty()).ok_or("服务器没有返回 MCP 授权")?.to_owned();
    let id = body.pointer("/record/id").and_then(Value::as_str).ok_or("服务器没有返回授权标识")?.to_owned();
    Ok(AgentToken { client, value, created: Some((endpoint, access_token.to_owned(), id)) })
}

fn revoke_new_tokens(tokens: &[AgentToken]) {
    let Ok(http) = api_client() else { return; };
    for token in tokens {
        if let Some((endpoint, access, id)) = &token.created {
            let mut url = endpoint.clone();
            if let Ok(mut segments) = url.path_segments_mut() { segments.push(id); }
            let _ = http.delete(url).bearer_auth(access).send();
        }
    }
}

fn write_client(app: &AppHandle, client: AgentClient, launch: TieMcpLaunch<'_>) -> Result<(), String> {
    match client {
        AgentClient::Codex => write_codex_config(app, launch),
        AgentClient::Cursor => upsert_json_mcp_config(&cursor_config_path(app)?, launch, false),
        AgentClient::Claude => upsert_json_mcp_config(&claude_config_path(app)?, launch, true),
    }
}

fn configure_for_clients(
    app: &AppHandle,
    workspace_path: Option<&str>,
    clients: &[String],
    mode: &str,
    mcp_url: Option<&str>,
    token: Option<&str>,
    workspace_id: Option<&str>,
    fallback_confirmed: bool,
) -> Result<AgentMcpStatus, String> {
    let selected = parse_clients(clients)?;
    if !matches!(mode, "local" | "http") { return Err("接入方式只能是 local 或 http".into()); }
    let mut unavailable_backup = false;
    let workspace = match workspace_path.filter(|path| !path.trim().is_empty()) {
        Some(path) => match validate_workspace(Path::new(path.trim())) {
            Ok(workspace) => Some(workspace),
            Err(_) if mode == "http" => { unavailable_backup = true; None }
            Err(error) => return Err(error),
        },
        None => None,
    };
    let url = if mode == "http" { Some(agent_mcp_probe::endpoint(mcp_url.ok_or("请提供 HTTP MCP 地址")?)?) } else { None };
    if mode == "local" && workspace.is_none() { return Err("请先选择可用的本地工作区".into()); }
    let cli = resolve_tie_cli_binary(Some(app));
    if mode == "local" && cli.is_none() { return Err("未找到 tie CLI，无法提供本地 MCP".into()); }
    let mut previous = Vec::new();
    for client in &selected {
        let path = config_path_for(app, *client)?;
        let bytes = if path.is_file() { Some(fs::read(&path).map_err(|error| error.to_string())?) } else { None };
        if mode == "local" {
            if let Some(text) = bytes.as_ref().and_then(|bytes| std::str::from_utf8(bytes).ok()) {
                if let Some(current_url) = configured_url(*client, text) {
                    validate_local_switch(&current_url, workspace.as_ref().expect("validated local workspace"), read_local_backup(app, *client)?.as_ref(), fallback_confirmed)?;
                } else if let Some(previous_workspace) = cloud_bridge_workspace(*client, text) {
                    validate_bridge_switch(&previous_workspace, workspace.as_ref().expect("validated local workspace"), fallback_confirmed)?;
                }
            }
        }
        previous.push((path, bytes));
        let backup = local_backup_path(app, *client)?;
        previous.push((backup.clone(), if backup.is_file() { Some(fs::read(backup).map_err(|error| error.to_string())?) } else { None }));
    }
    let mut tokens = Vec::new();
    let operation = config_transaction(&previous, || {
        let mut verification = if let (Some(cli), Some(workspace)) = (&cli, &workspace) {
            if mode == "local" { Some(agent_mcp_probe::local(cli, workspace)) } else { None }
        } else { None };
        if let Some(result) = &verification {
            if !result.ok { return Err(result.error.clone().unwrap_or_else(|| "本地 MCP 验证失败".into())); }
        }
        if let Some(url) = &url {
            for client in &selected {
                let credential = if let Some(value) = token.filter(|value| !value.trim().is_empty()) {
                    AgentToken { client: *client, value: value.trim().to_owned(), created: None }
                } else {
                    agent_token(app, *client, url, workspace_id.filter(|id| !id.trim().is_empty()).ok_or("请先选择 Agent 授权的云端工作区")?)?
                };
                tokens.push(credential);
                let result = verify_workspace(agent_mcp_probe::http(url, &tokens.last().expect("created credential").value), workspace_id);
                if !result.ok { return Err(result.error.clone().unwrap_or_else(|| "HTTP MCP 验证失败".into())); }
                verification = Some(result);
            }
        }
        for client in &selected {
            if let Some(url) = &url {
                let credential = tokens.iter().find(|token| token.client == *client).expect("verified credential");
                write_client(app, *client, TieMcpLaunch::Http { url: url.as_str(), token: &credential.value })?;
                if let (Some(workspace), Some(cli), Some(workspace_id)) = (&workspace, &cli, workspace_id) {
                    if workspace_matches_server(workspace, url, workspace_id) {
                        let backup = json!({"workspacePath":workspace,"command":cli,"mcpUrl":url.as_str(),"workspaceId":workspace_id});
                        write_private(&local_backup_path(app, *client)?, serde_json::to_string_pretty(&backup).map_err(|_| "无法生成本地备用配置".to_owned())?.as_bytes())?;
                        if let Some(result) = &mut verification { result.checks.push(format!("{} 的同工作区本地备用已保留", client.label())); }
                    } else {
                        let path = local_backup_path(app, *client)?;
                        if path.is_file() { fs::remove_file(path).map_err(|error| error.to_string())?; }
                        if let Some(result) = &mut verification { result.checks.push("所选本地目录未绑定此云端工作区，未将它作为备用".into()); }
                    }
                } else {
                    let path = local_backup_path(app, *client)?;
                    if path.is_file() { fs::remove_file(path).map_err(|error| error.to_string())?; }
                }
                let text = fs::read_to_string(config_path_for(app, *client)?).map_err(|_| "无法回读 Agent 配置".to_owned())?;
                let written_url = configured_url(*client, &text).ok_or("Agent HTTP 配置回读失败")?;
                let written_token = stored_http_token(*client, &text).ok_or("Agent 授权配置回读失败")?;
                if written_url != url.as_str() || written_token != credential.value { return Err("Agent 配置与已验证连接不一致".into()); }
                let mut checked = verify_workspace(agent_mcp_probe::http(&agent_mcp_probe::endpoint(&written_url)?, &written_token), workspace_id);
                if !checked.ok { return Err(checked.error.clone().unwrap_or_else(|| "配置后的 HTTP MCP 未通过验证".into())); }
                if let Some(previous) = verification.take() {
                    checked.checks.extend(previous.checks.into_iter().filter(|check| check.contains("备用")));
                }
                verification = Some(checked);
            } else {
                let workspace = workspace.as_ref().expect("validated local workspace");
                let cli = cli.as_ref().expect("validated CLI");
                let actor = change_actor_label(client.label());
                write_client(app, *client, TieMcpLaunch::Local { command: &path_for_external_config(cli).to_string_lossy(), workspace, actor: &actor })?;
                let text = fs::read_to_string(config_path_for(app, *client)?).map_err(|_| "无法回读 Agent 配置".to_owned())?;
                let valid = match client {
                    AgentClient::Codex => tie_entry_is_local_mcp_toml(&text),
                    _ => tie_entry_is_local_mcp_json(&text),
                };
                if !valid || !text.contains("TIE_MCP_LOCAL_ONLY") { return Err("Agent 本地模式配置回读失败".into()); }
            }
        }
        if mode == "local" {
            let workspace = workspace.as_ref().expect("validated local workspace");
            ensure_workspace_packaged_skills(app, workspace)?;
            sync_workspace_skills(app, workspace, &selected)?;
            let checked = agent_mcp_probe::local(cli.as_ref().expect("validated CLI"), workspace);
            if !checked.ok { return Err(checked.error.clone().unwrap_or_else(|| "配置后的本地 MCP 未通过验证".into())); }
            verification = Some(checked);
        }
        if unavailable_backup {
            if let Some(result) = &mut verification { result.checks.push("本地目录当前不可用，仅配置已验证的云端连接，未启用本地备用".into()); }
        }
        let mut status = status_for(app)?;
        for client in &mut status.clients {
            if selected.iter().any(|selected| selected.id() == client.id) { client.restart_required = true; }
        }
        status.verification = verification;
        Ok(status)
    });
    if operation.is_err() {
        revoke_new_tokens(&tokens);
    }
    operation
}

fn config_transaction<T>(previous: &[(PathBuf, Option<Vec<u8>>)], operation: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let outcome = operation();
    if outcome.is_err() {
        let mut failed = false;
        for (path, bytes) in previous {
            let restored = if let Some(bytes) = bytes { write_private(path, bytes) }
                else if path.is_file() { fs::remove_file(path).map_err(|error| error.to_string()) } else { Ok(()) };
            failed |= restored.is_err();
        }
        if failed { return Err("接入未完成，恢复原配置失败；请使用 .bak-tie 备份恢复".into()); }
    }
    outcome
}

fn validate_local_switch(current_url: &str, workspace: &Path, backup: Option<&Value>, confirmed: bool) -> Result<(), String> {
    if !confirmed { return Err("LOCAL_FALLBACK_CONFIRMATION_REQUIRED: 当前使用云端 MCP，切到本地前需要用户确认".into()); }
    let backup = backup.ok_or("没有与云端工作区对应的本地备用配置")?;
    let matches = backup["workspacePath"].as_str().is_some_and(|path| workspace == Path::new(path))
        && backup["mcpUrl"].as_str() == Some(current_url)
        && backup["workspaceId"].as_str().is_some_and(|id| {
            agent_mcp_probe::endpoint(current_url).is_ok_and(|url| workspace_matches_server(workspace, &url, id))
        });
    if !matches { return Err("所选本地工作区与原云端备用或当前绑定不一致，未切换".into()); }
    Ok(())
}

fn validate_bridge_switch(previous: &Path, selected: &Path, confirmed: bool) -> Result<(), String> {
    if !confirmed { return Err("LOCAL_FALLBACK_CONFIRMATION_REQUIRED: 现有本机桥接使用云端优先策略，切到纯本地前需要用户确认".into()); }
    let previous = validate_workspace(previous)?;
    if previous != selected { return Err("所选目录与现有云端优先桥接的本地工作区不一致，未切换".into()); }
    Ok(())
}

#[tauri::command]
pub async fn locate_tie_cli(app: AppHandle) -> Option<String> {
    run_mcp_scan(move || {
        resolve_tie_cli_binary(Some(&app)).map(|path| path.to_string_lossy().into_owned())
    })
    .await
    .ok()
    .flatten()
}

#[tauri::command]
pub async fn agent_mcp_status(app: AppHandle) -> Result<AgentMcpStatus, String> {
    run_mcp_scan(move || status_for(&app)).await?
}

async fn run_mcp_scan<T: Send + 'static>(
    scan: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    // CLI probing waits for a child process and must not run on the window thread.
    tauri::async_runtime::spawn_blocking(scan)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn configure_agent_mcp(
    app: AppHandle,
    workspace_path: Option<String>,
    clients: Vec<String>,
    mcp_url: Option<String>,
    mode: Option<String>,
    token: Option<String>,
    workspace_id: Option<String>,
    fallback_confirmed: Option<bool>,
) -> Result<AgentMcpStatus, String> {
    run_mcp_scan(move || configure_for_clients(&app, workspace_path.as_deref(), &clients,
        mode.as_deref().unwrap_or("local"), mcp_url.as_deref(), token.as_deref(), workspace_id.as_deref(),
        fallback_confirmed.unwrap_or(false))).await?
}

#[tauri::command]
pub async fn verify_agent_mcp(
    app: AppHandle,
    mode: String,
    workspace_path: Option<String>,
    mcp_url: Option<String>,
    token: Option<String>,
    workspace_id: Option<String>,
) -> Result<McpVerification, String> {
    run_mcp_scan(move || {
        match mode.as_str() {
            "local" => {
                let workspace = validate_workspace(Path::new(workspace_path.as_deref().ok_or("请选择本地工作区")?))?;
                let cli = resolve_tie_cli_binary(Some(&app)).ok_or("未找到 tie CLI")?;
                Ok(agent_mcp_probe::local(&cli, &workspace))
            }
            "http" => {
                let url = agent_mcp_probe::endpoint(mcp_url.as_deref().ok_or("请提供 HTTP MCP 地址")?)?;
                if let Some(token) = token.as_deref().filter(|value| !value.trim().is_empty()) {
                    return Ok(verify_workspace(agent_mcp_probe::http(&url, token.trim()), workspace_id.as_deref()));
                }
                let session = authenticated_session(&url)?;
                let workspace_id = workspace_id.as_deref().filter(|value| !value.trim().is_empty()).ok_or("请选择授权工作区")?;
                Ok(verify_workspace(agent_mcp_probe::http_with_workspace(&url, &session.access_token, Some(workspace_id)), Some(workspace_id)))
            }
            _ => Err("接入方式只能是 local 或 http".into()),
        }
    }).await?
}

fn verify_workspace(mut result: McpVerification, expected: Option<&str>) -> McpVerification {
    if result.ok && expected.is_some_and(|expected| result.workspace_id.as_deref() != Some(expected)) {
        result.ok = false;
        result.error = Some("实际授权工作区与所选工作区不一致，未配置 Agent 或本地备用".into());
    }
    result
}

#[tauri::command]
pub fn set_mcp_source_path(app: AppHandle, path: String) -> Result<AgentMcpStatus, String> {
    let p = PathBuf::from(path.trim());
    if !mcp_package_marker(&p).is_file() {
        return Err(format!(
            "所选路径无效：未找到 {}/SKILL.md",
            p.display()
        ));
    }
    save_mcp_source_override(&app, &p)?;
    status_for(&app)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{
        os::unix::fs::PermissionsExt,
        sync::atomic::{AtomicUsize, Ordering},
        time::Instant,
    };

    struct CliFixture(PathBuf);

    impl CliFixture {
        fn new(script: &str) -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let directory = std::env::temp_dir().join(format!(
                "tie-mcp-probe-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed),
            ));
            fs::create_dir_all(&directory).unwrap();
            let executable = directory.join("tie-cli");
            fs::write(&executable, format!("#!/bin/sh\n{script}\n")).unwrap();
            fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
            Self(directory)
        }
    }

    impl Drop for CliFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn slow_cli_probe_keeps_the_async_executor_responsive() {
        let fixture = CliFixture::new("sleep 0.5\nprintf '  mcp  Serve MCP\\n'");
        let directory = fixture.0.clone();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let (responsive, result) = runtime.block_on(async {
            let scan = tokio::spawn(run_mcp_scan(move || find_tie_cli_in_dir(&directory)));
            tokio::time::sleep(Duration::from_millis(50)).await;
            let responsive = !scan.is_finished();
            (responsive, scan.await.unwrap().unwrap())
        });
        assert!(responsive, "the CLI probe blocked the async executor");
        assert_eq!(result, Some(fixture.0.join("tie-cli")));
    }

    #[test]
    fn unresponsive_cli_probe_has_a_bounded_wait() {
        let fixture = CliFixture::new("exec sleep 10");
        let started = Instant::now();
        assert!(!binary_serves_mcp(&fixture.0.join("tie-cli")));
        assert!(started.elapsed() < MCP_PROBE_TIMEOUT + Duration::from_secs(3));
    }

    #[test]
    fn http_and_local_configs_preserve_other_servers_and_keep_credentials_private() {
        let fixture = CliFixture::new("exit 0");
        let workspace = fixture.0.join("notes with spaces");
        fs::create_dir_all(workspace.join("pages")).unwrap();
        let config = fixture.0.join("config.toml");
        fs::write(&config, "model = \"fixture\"\n[mcp_servers.other]\ncommand = \"keep-me\"\n[mcp_servers.tie]\ncommand = \"node\"\nargs = [\"old.js\"]\n").unwrap();
        write_codex_config_at(&config, TieMcpLaunch::Http { url: "https://example.test/mcp", token: "fixture-private-token" }).unwrap();
        let text = fs::read_to_string(&config).unwrap();
        assert!(text.contains("command = \"keep-me\""));
        assert!(!text.contains("old.js"));
        assert_eq!(parse_mcp_url_toml(&text).as_deref(), Some("https://example.test/mcp"));
        assert_eq!(stored_http_token(AgentClient::Codex, &text).as_deref(), Some("fixture-private-token"));
        write_codex_config_at(&config, TieMcpLaunch::Local { command: "/opt/Tie CLI/tie-cli", workspace: &workspace, actor: "Codex" }).unwrap();
        let text = fs::read_to_string(&config).unwrap();
        assert!(text.contains("TIE_MCP_LOCAL_ONLY = \"1\""));
        assert!(!text.contains("fixture-private-token"));
        assert!(text.contains("command = \"keep-me\""));
        for (name, with_type) in [("cursor.json", false), ("claude.json", true)] {
            let path = fixture.0.join(name);
            fs::write(&path, r#"{"mcpServers":{"other":{"command":"keep-me"},"tie":{"command":"node","args":["old.js"]}},"font":14}"#).unwrap();
            upsert_json_mcp_config(&path, TieMcpLaunch::Http { url: "https://example.test/mcp", token: "fixture-private-token" }, with_type).unwrap();
            let value: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            assert_eq!(value.pointer("/mcpServers/other/command"), Some(&json!("keep-me")));
            assert_eq!(value["font"], 14);
            assert!(value.pointer("/mcpServers/tie/command").is_none());
            assert_eq!(value.pointer("/mcpServers/tie/type").and_then(Value::as_str), with_type.then_some("http"));
            upsert_json_mcp_config(&path, TieMcpLaunch::Local { command: "/opt/tie-cli", workspace: &workspace, actor: "Fixture" }, with_type).unwrap();
            let value: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            assert_eq!(value.pointer("/mcpServers/tie/env/TIE_MCP_LOCAL_ONLY"), Some(&json!("1")));
            assert!(value.pointer("/mcpServers/tie/headers").is_none());
        }
        for path in fs::read_dir(&fixture.0).unwrap().map(|entry| entry.unwrap().path()).filter(|path| path.is_file() && path.file_name().unwrap() != "tie-cli") {
            assert_eq!(fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn failed_multi_client_configuration_restores_previous_files_and_removes_new_files() {
        let fixture = CliFixture::new("exit 0");
        let original = fixture.0.join("original.json");
        let invalid = fixture.0.join("invalid.json");
        let created = fixture.0.join("new.json");
        let original_bytes = br#"{"mcpServers":{"other":{"command":"keep-me"}}}"#.to_vec();
        let invalid_bytes = br#"{"mcpServers":false}"#.to_vec();
        fs::write(&original, &original_bytes).unwrap();
        fs::write(&invalid, &invalid_bytes).unwrap();
        let snapshots = vec![(original.clone(), Some(original_bytes.clone())), (created.clone(), None), (invalid.clone(), Some(invalid_bytes.clone()))];
        let result = config_transaction(&snapshots, || {
            upsert_json_mcp_config(&original, TieMcpLaunch::Http { url: "https://example.test/mcp", token: "fixture-private-token" }, false)?;
            upsert_json_mcp_config(&created, TieMcpLaunch::Http { url: "https://example.test/mcp", token: "fixture-private-token" }, false)?;
            upsert_json_mcp_config(&invalid, TieMcpLaunch::Http { url: "https://example.test/mcp", token: "fixture-private-token" }, false)
        });
        assert!(result.is_err());
        assert!(!result.unwrap_err().contains("fixture-private-token"));
        assert_eq!(fs::read(&original).unwrap(), original_bytes);
        assert_eq!(fs::read(&invalid).unwrap(), invalid_bytes);
        assert!(!created.exists());
    }

    #[test]
    fn local_fallback_requires_confirmation_and_the_same_current_workspace_binding() {
        let fixture = CliFixture::new("exit 0");
        let workspace = fixture.0.join("notes");
        fs::create_dir_all(workspace.join(".tie")).unwrap();
        let url = "https://example.test/mcp";
        let backup = json!({"workspacePath":workspace,"mcpUrl":url,"workspaceId":"ws_fixture"});
        fs::write(workspace.join(".tie/sync.json"), r#"{"engine":"backend","url":"https://example.test","workspaceId":"ws_fixture"}"#).unwrap();
        assert!(validate_local_switch(url, &workspace, Some(&backup), false).unwrap_err().contains("CONFIRMATION_REQUIRED"));
        assert!(validate_local_switch(url, &workspace, Some(&backup), true).is_ok());
        assert!(validate_local_switch("https://another.test/mcp", &workspace, Some(&backup), true).is_err());
        fs::write(workspace.join(".tie/sync.json"), r#"{"engine":"backend","url":"https://example.test","workspaceId":"ws_another"}"#).unwrap();
        assert!(validate_local_switch(url, &workspace, Some(&backup), true).is_err());
    }

    #[test]
    fn verification_rejects_a_different_authorized_workspace() {
        let value = McpVerification { ok: true, transport: "http".into(), checks: vec![], error: None, page_read: true, agent_session_verified: false, workspace_id: Some("ws_a".into()) };
        assert!(!verify_workspace(value.clone(), Some("ws_b")).ok);
        assert!(verify_workspace(value, Some("ws_a")).ok);
    }

    #[test]
    fn old_cloud_priority_bridge_requires_confirmation_before_local_only_upgrade() {
        let fixture = CliFixture::new("exit 0");
        let workspace = fixture.0.join("old notes");
        fs::create_dir_all(workspace.join("pages")).unwrap();
        fs::create_dir_all(workspace.join(".tie")).unwrap();
        fs::write(workspace.join(".tie/sync.json"), r#"{"engine":"backend","url":"https://example.test","workspaceId":"ws_fixture"}"#).unwrap();
        let mut old = local_mcp_json("/opt/tie-cli", &workspace, "Cursor", false);
        old["env"].as_object_mut().unwrap().remove("TIE_MCP_LOCAL_ONLY");
        let text = json!({"mcpServers":{"tie":old}}).to_string();
        let old_root = cloud_bridge_workspace(AgentClient::Cursor, &text).unwrap();
        assert!(validate_bridge_switch(&old_root, &workspace, false).unwrap_err().contains("CONFIRMATION_REQUIRED"));
        assert!(validate_bridge_switch(&old_root, &workspace, true).is_ok());
        assert!(validate_bridge_switch(&old_root, &fixture.0, true).is_err());
        let local = json!({"mcpServers":{"tie":local_mcp_json("/opt/tie-cli", &workspace, "Cursor", false)}}).to_string();
        assert!(cloud_bridge_workspace(AgentClient::Cursor, &local).is_none());
        let old_toml = local_mcp_block("/opt/tie-cli", &workspace, "Codex").replace("TIE_MCP_LOCAL_ONLY = \"1\"\n", "");
        assert!(cloud_bridge_workspace(AgentClient::Codex, &old_toml).is_some());
        assert!(cloud_bridge_workspace(AgentClient::Codex, &local_mcp_block("/opt/tie-cli", &workspace, "Codex")).is_none());
    }

    #[test]
    fn codex_updates_quoted_commented_and_inline_tables_as_valid_toml() {
        let fixture = CliFixture::new("exit 0");
        for (index, original) in [
            "# keep this note\n[mcp_servers.other] # other note\ncommand = 'keep-me'\n[mcp_servers.tie] # owned header comment\ncommand = '/opt/tie-cli'\nargs = ['mcp']\n",
            "# keep this note\n[mcp_servers.other]\ncommand = 'keep-me'\n[mcp_servers.\"tie\"]\ncommand = '/opt/tie-cli'\nargs = ['mcp']\n[mcp_servers.\"tie\".env]\nTIE_WORKSPACE = 'C:\\notes'\n",
            "# keep this note\nmcp_servers = { other = { command = 'keep-me' }, tie = { command = '/opt/tie-cli', args = ['mcp'] } }\n",
        ].iter().enumerate() {
            let path = fixture.0.join(format!("quoted-{index}.toml"));
            fs::write(&path, original).unwrap();
            assert!(tie_entry_is_local_mcp_toml(original));
            write_codex_config_at(&path, TieMcpLaunch::Http { url: "https://example.test/mcp", token: "fixture-private-token" }).unwrap();
            let written = fs::read_to_string(&path).unwrap();
            let document = written.parse::<toml_edit::DocumentMut>().unwrap();
            assert_eq!(document["mcp_servers"]["other"]["command"].as_str(), Some("keep-me"));
            assert_eq!(document["mcp_servers"]["tie"]["url"].as_str(), Some("https://example.test/mcp"));
            assert!(document["mcp_servers"]["tie"].get("command").is_none());
            assert!(written.contains("# keep this note"));
            if index == 0 { assert!(written.contains("# owned header comment")); assert!(written.contains("# other note")); }
            assert_eq!(stored_http_token(AgentClient::Codex, &written).as_deref(), Some("fixture-private-token"));
        }
        let invalid = fixture.0.join("invalid.toml");
        let original = "[mcp_servers.tie] = invalid # fixture-private-token";
        fs::write(&invalid, original).unwrap();
        let error = write_codex_config_at(&invalid, TieMcpLaunch::Http { url: "https://example.test/mcp", token: "new-fixture-token" }).unwrap_err();
        assert!(!error.contains("fixture-private-token"));
        assert_eq!(fs::read_to_string(invalid).unwrap(), original);
    }

    #[test]
    fn agent_tokens_reuse_device_scoped_authorization_and_revoke_only_new_issuance() {
        use std::{io::{BufRead, BufReader, Read, Write}, net::TcpListener, sync::{Arc, Mutex, atomic::AtomicBool}, thread};
        for reuse in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let url = reqwest::Url::parse(&format!("http://{}/mcp", listener.local_addr().unwrap())).unwrap();
            let stop = Arc::new(AtomicBool::new(false));
            let requests = Arc::new(Mutex::new(Vec::new()));
            let stopping = stop.clone();
            let received = requests.clone();
            let name = "Tie Agent · codex · fixture-device · ws_fixture";
            let handle = thread::spawn(move || {
                while !stopping.load(Ordering::Relaxed) {
                    let Ok((mut stream, _)) = listener.accept() else { thread::sleep(Duration::from_millis(2)); continue; };
                    stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                    let mut reader = BufReader::new(&mut stream);
                    let mut first = String::new(); reader.read_line(&mut first).unwrap();
                    let mut headers = String::new(); let mut length = 0;
                    loop {
                        let mut line = String::new(); reader.read_line(&mut line).unwrap();
                        if line.trim().is_empty() { break; }
                        if let Some((key, value)) = line.split_once(':') { if key.eq_ignore_ascii_case("content-length") { length = value.trim().parse().unwrap(); } }
                        headers.push_str(&line);
                    }
                    assert!(headers.to_lowercase().contains("authorization: bearer fixture-login-access"));
                    let mut body = vec![0; length]; reader.read_exact(&mut body).unwrap();
                    drop(reader);
                    received.lock().unwrap().push(first.trim().to_owned());
                    let response = if first.starts_with("GET /api/v1/me/mcp-tokens ") {
                        if reuse { json!([
                            {"id":"mtok_other","name":name,"workspaceId":"ws_wrong","canReveal":true},
                            {"id":"mtok_fixture","name":name,"workspaceId":"ws_fixture","canReveal":true}
                        ]) } else { json!([]) }
                    } else if first.starts_with("GET /api/v1/me/mcp-tokens/mtok_fixture/secret ") {
                        assert!(reuse); json!({"token":"fixture-agent-token"})
                    } else if first.starts_with("POST /api/v1/me/mcp-tokens ") {
                        assert!(!reuse);
                        let body: Value = serde_json::from_slice(&body).unwrap();
                        assert_eq!(body["name"], name); assert_eq!(body["workspaceId"], "ws_fixture");
                        json!({"record":{"id":"mtok_fixture"},"token":"fixture-agent-token"})
                    } else {
                        assert!(first.starts_with("DELETE /api/v1/me/mcp-tokens/mtok_fixture "));
                        assert!(!reuse); json!({})
                    };
                    let response = response.to_string();
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
                }
            });
            let token = provision_agent_token(AgentClient::Codex, &url, "ws_fixture", name, "fixture-login-access").unwrap();
            assert_eq!(token.value, "fixture-agent-token");
            assert_eq!(token.created.is_none(), reuse);
            revoke_new_tokens(&[token]);
            stop.store(true, Ordering::Relaxed); handle.join().unwrap();
            let requests = requests.lock().unwrap();
            assert_eq!(requests.len(), if reuse { 2 } else { 3 });
            assert_eq!(requests.iter().filter(|request| request.starts_with("DELETE ")).count(), usize::from(!reuse));
        }
    }
}
