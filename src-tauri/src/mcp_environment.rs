use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

#[cfg(unix)]
const START: &str = "# >>> Tie MCP environment >>>";
#[cfg(unix)]
const END: &str = "# <<< Tie MCP environment <<<";
const FILE_HEADER: &str = "# Managed by Tie. Contains private MCP credentials.\n";

pub(crate) fn file_path() -> Result<PathBuf, String> {
    Ok(tie_storage::local::backend_session::default_app_data_dir()?.join("mcp-environment.sh"))
}

pub(crate) fn read() -> Result<Option<(String, String)>, String> {
    read_at(&file_path()?)
}

fn read_at(path: &Path) -> Result<Option<(String, String)>, String> {
    let body = match fs::read_to_string(path) {
        Ok(body) => body,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("无法读取 Tie MCP 环境文件".into()),
    };
    let parsed = (|| {
        let body = body.strip_prefix(FILE_HEADER)?;
        let (url, body) = read_export(body, "TIE_MCP_URL")?;
        let (token, body) = read_export(body, "TIE_MCP_TOKEN")?;
        body.is_empty().then_some((url, token))
    })();
    parsed.map(Some).ok_or_else(|| "Tie MCP 环境文件格式无效".into())
}

fn read_export<'a>(body: &'a str, name: &str) -> Option<(String, &'a str)> {
    let mut body = body.strip_prefix(&format!("export {name}='"))?;
    let mut value = String::new();
    loop {
        let closing = body.find('\'')?;
        value.push_str(&body[..closing]);
        body = &body[closing + 1..];
        if let Some(next) = body.strip_prefix("\\''") {
            value.push('\'');
            body = next;
        } else {
            return body.strip_prefix('\n').map(|rest| (value, rest));
        }
    }
}

pub(crate) fn write(url: &str, token: &str) -> Result<(), String> {
    let path = file_path()?;
    write_private(&path, &environment_script(url, token))?;
    #[cfg(unix)]
    update_shell_profiles(&home()?, &path, true)?;
    #[cfg(windows)]
    windows_environment(Some((url, token)))?;
    sync_desktop_environment(Some((url, token)));
    Ok(())
}

pub(crate) fn clear() -> Result<(), String> {
    let path = file_path()?;
    let removed = match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("无法清理 Tie MCP 环境文件".to_owned()),
    };
    #[cfg(unix)]
    let platform = home().and_then(|home| update_shell_profiles(&home, &path, false));
    #[cfg(windows)]
    let platform = windows_environment(None);
    sync_desktop_environment(None);
    removed.and(platform)
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn environment_script(url: &str, token: &str) -> String {
    format!(
        "{FILE_HEADER}export TIE_MCP_URL={}\nexport TIE_MCP_TOKEN={}\n",
        shell_quote(url), shell_quote(token),
    )
}

fn write_private(path: &Path, body: &str) -> Result<(), String> {
    let directory = path.parent().ok_or("Tie MCP 环境目录无效")?;
    fs::create_dir_all(directory).map_err(|_| "无法创建 Tie MCP 环境目录")?;
    let mut options = OpenOptions::new();
    options.write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|_| "无法写入 Tie MCP 环境文件")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|_| "无法保护 Tie MCP 环境文件")?;
    }
    file.set_len(0).map_err(|_| "无法更新 Tie MCP 环境文件")?;
    file.write_all(body.as_bytes()).map_err(|_| "无法保存 Tie MCP 环境文件".to_owned())
}

#[cfg(unix)]
fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME").filter(|value| !value.is_empty())
        .map(PathBuf::from).ok_or_else(|| "无法定位用户目录以准备 MCP 环境".into())
}

#[cfg(unix)]
fn shell_profiles(home: &Path) -> Vec<PathBuf> {
    // Bash reads only the first available login profile; creating .bash_profile
    // would otherwise hide an existing .profile.
    let login = [".bash_profile", ".bash_login", ".profile"].iter()
        .map(|name| home.join(name)).find(|path| path.is_file())
        .unwrap_or_else(|| home.join(".profile"));
    let zsh = std::env::var_os("ZDOTDIR").filter(|value| !value.is_empty())
        .map(PathBuf::from).unwrap_or_else(|| home.to_owned());
    vec![login, home.join(".bashrc"), zsh.join(".zshenv")]
}

#[cfg(unix)]
fn update_shell_profiles(home: &Path, environment: &Path, enabled: bool) -> Result<(), String> {
    update_profiles(&shell_profiles(home), environment, enabled)
}

#[cfg(unix)]
fn update_profiles(profiles: &[PathBuf], environment: &Path, enabled: bool) -> Result<(), String> {
    let quoted = shell_quote(&environment.to_string_lossy());
    let block = format!("{START}\n[ ! -r {quoted} ] || . {quoted}\n{END}\n");
    for profile in profiles {
        let old = match fs::read_to_string(profile) {
            Ok(body) => body,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(_) => return Err("无法读取用户 Shell 配置以准备 MCP 环境".into()),
        };
        let mut updated = remove_managed_block(&old)?;
        if enabled {
            // .bashrc commonly returns early for non-interactive shells.
            updated.insert_str(0, &block);
        }
        if old == updated { continue; }
        if let Some(directory) = profile.parent() {
            fs::create_dir_all(directory).map_err(|_| "无法创建用户 Shell 配置目录")?;
        }
        let mut options = OpenOptions::new();
        options.write(true).create(true).truncate(true);
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
        options.open(profile).and_then(|mut file| file.write_all(updated.as_bytes()))
            .map_err(|_| "无法更新用户 Shell 配置以准备 MCP 环境")?;
    }
    Ok(())
}

#[cfg(unix)]
fn remove_managed_block(body: &str) -> Result<String, String> {
    let mut output = String::new();
    let mut managed = false;
    for line in body.split_inclusive('\n') {
        let marker = line.trim_end_matches(['\r', '\n']);
        if marker == START { managed = true; }
        else if managed && marker == END { managed = false; }
        else if !managed { output.push_str(line); }
    }
    if managed { return Err("Tie MCP 的 Shell 环境引用不完整，请修复后重试".into()); }
    Ok(output)
}

#[cfg(windows)]
fn windows_environment(values: Option<(&str, &str)>) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    // The script is constant. Credentials travel over stdin, never command-line arguments.
    const SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
try {
  $data = [Console]::In.ReadToEnd() | ConvertFrom-Json
  [Environment]::SetEnvironmentVariable('TIE_MCP_URL', $data.url, 'User')
  [Environment]::SetEnvironmentVariable('TIE_MCP_TOKEN', $data.token, 'User')
  Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class TieEnvironment { [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result); }'
  $result = [UIntPtr]::Zero
  [void][TieEnvironment]::SendMessageTimeout([IntPtr]65535, 26, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result)
} catch { exit 1 }
"#;
    let body = match values {
        Some((url, token)) => serde_json::json!({ "url": url, "token": token }),
        None => serde_json::json!({ "url": null, "token": null }),
    };
    let mut child = Command::new("powershell.exe")
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", SCRIPT])
        .creation_flags(0x08000000)
        .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null())
        .spawn().map_err(|_| "无法准备 Windows 用户 MCP 环境")?;
    let written = child.stdin.take().ok_or("无法打开 Windows 环境输入")?
        .write_all(body.to_string().as_bytes());
    let status = child.wait().map_err(|_| "无法确认 Windows 用户 MCP 环境")?;
    if written.is_err() || !status.success() { return Err("无法更新 Windows 用户 MCP 环境".into()); }
    Ok(())
}

fn sync_desktop_environment(values: Option<(&str, &str)>) {
    #[cfg(target_os = "linux")]
    {
        // A session manager may make this available to subsequently launched apps.
        // Existing processes keep their environment and must be restarted.
        let (url, token) = values.unwrap_or(("", ""));
        let _ = Command::new("dbus-update-activation-environment")
            .args(["--systemd", "TIE_MCP_URL", "TIE_MCP_TOKEN"])
            .env("TIE_MCP_URL", url).env("TIE_MCP_TOKEN", token)
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
        if values.is_none() {
            let _ = Command::new("systemctl").args(["--user", "unset-environment", "TIE_MCP_URL", "TIE_MCP_TOKEN"])
                .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = values;
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn shell_environment_is_private_literal_and_profiles_are_idempotent() {
        let directory = std::env::temp_dir().join(format!("tie-mcp-env-{}", std::process::id()));
        let _ = fs::remove_dir_all(&directory);
        fs::create_dir_all(&directory).unwrap();
        let environment = directory.join("a 'quoted' path/environment.sh");
        let bashrc = directory.join(".bashrc");
        let profile = directory.join(".profile");
        let profiles = vec![bashrc.clone(), profile.clone()];
        let user_settings = "# existing user settings\nexport USER_SETTING=keep\nreturn\n";
        fs::write(&bashrc, user_settings).unwrap();
        let url = "https://example.invalid/mcp?literal=$(false)&quote='";
        let token = "fixture 'token' $HOME `false` \\ \nsecond-line";
        assert!(read_at(&environment).unwrap().is_none());
        write_private(&environment, &environment_script(url, token)).unwrap();
        assert_eq!(read_at(&environment).unwrap(), Some((url.to_owned(), token.to_owned())));
        assert_eq!(fs::metadata(&environment).unwrap().permissions().mode() & 0o777, 0o600);
        update_profiles(&profiles, &environment, true).unwrap();
        let initial = fs::read_to_string(&bashrc).unwrap();
        update_profiles(&profiles, &environment, true).unwrap();
        assert_eq!(fs::read_to_string(&bashrc).unwrap(), initial);
        assert_eq!(initial.matches(START).count(), 1);
        assert!(initial.starts_with(START));
        assert!(initial.contains("export USER_SETTING=keep"));
        assert!(!initial.contains(token));
        for startup in &profiles {
            let output = Command::new("sh").args(["-c", ". \"$1\"; printf '%s\\0%s' \"$TIE_MCP_URL\" \"$TIE_MCP_TOKEN\"", "sh"])
                .arg(startup).output().unwrap();
            assert!(output.status.success());
            assert_eq!(output.stdout, format!("{url}\0{token}").as_bytes());
        }
        write_private(&environment, &environment_script(url, "replacement")).unwrap();
        assert_eq!(read_at(&environment).unwrap(), Some((url.to_owned(), "replacement".into())));
        assert!(!fs::read_to_string(&environment).unwrap().contains("second-line"));
        update_profiles(&profiles, &environment, false).unwrap();
        update_profiles(&profiles, &environment, false).unwrap();
        assert_eq!(fs::read_to_string(&bashrc).unwrap(), user_settings);
        assert_eq!(fs::read_to_string(&profile).unwrap(), "");
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn incomplete_managed_block_does_not_discard_user_settings() {
        assert!(remove_managed_block(&format!("before\n{START}\nuser-content\n")).is_err());
        assert_eq!(remove_managed_block("# ordinary user comment\n").unwrap(), "# ordinary user comment\n");
    }

    #[test]
    fn credential_reader_rejects_shell_commands_and_nonstandard_exports() {
        let directory = std::env::temp_dir().join(format!("tie-mcp-env-parse-{}", std::process::id()));
        let environment = directory.join("environment.sh");
        let valid = environment_script("https://example.invalid/mcp", "fixture-token");
        for body in [
            format!("{valid}touch /must-not-run\n"),
            format!("echo before\n{valid}"),
            valid.replace("'fixture-token'", "$(touch /must-not-run)"),
            valid.replace("'fixture-token'", "'fixture-token'; touch /must-not-run"),
            valid.replace("'fixture-token'", "\"fixture-token\""),
            valid.replace("'fixture-token'", "'fixture-token"),
            valid.replace("export TIE_MCP_TOKEN", "TIE_MCP_TOKEN"),
        ] {
            write_private(&environment, &body).unwrap();
            assert_eq!(read_at(&environment).unwrap_err(), "Tie MCP 环境文件格式无效");
        }
        fs::remove_dir_all(directory).unwrap();
    }
}
