//! Logged-in backend user. The token stays in the app data directory, never in a workspace.

use serde::{Deserialize, Serialize};
use std::{fs, io::Write, path::PathBuf};

const FILE_NAME: &str = "backend-session.json";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendSession {
    pub endpoint: String,
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: String,
    #[serde(default)]
    pub access_expires_at: String,
    pub user_id: String,
    pub email: String,
    pub name: String,
}

pub fn app_data_dir() -> Result<PathBuf, String> {
    if let Ok(dir) = std::env::var("TIE_APP_DATA") {
        let path = PathBuf::from(dir.trim());
        if !path.as_os_str().is_empty() {
            fs::create_dir_all(&path).map_err(|error| error.to_string())?;
            return Ok(path);
        }
    }
    default_app_data_dir()
}

pub fn default_app_data_dir() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        let appdata = std::env::var("APPDATA").map_err(|_| "找不到应用数据目录".to_owned())?;
        return Ok(PathBuf::from(appdata).join("com.tie.knowledge"));
    }
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var("HOME").map_err(|_| "找不到应用数据目录".to_owned())?;
        return Ok(PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("com.tie.knowledge"));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let base = std::env::var("XDG_DATA_HOME")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var("HOME")
                    .ok()
                    .map(|home| PathBuf::from(home).join(".local").join("share"))
            })
            .ok_or_else(|| "找不到应用数据目录".to_owned())?;
        Ok(base.join("com.tie.knowledge"))
    }
}

pub fn write_session_at(dir: &std::path::Path, session: &BackendSession) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    let body = serde_json::to_string_pretty(session).map_err(|error| error.to_string())?;
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(dir.join(FILE_NAME)).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600)).map_err(|error| error.to_string())?;
    }
    file.set_len(0).map_err(|error| error.to_string())?;
    file.write_all(format!("{body}\n").as_bytes()).map_err(|error| error.to_string())
}

pub fn read_session_at(dir: &std::path::Path) -> Result<Option<BackendSession>, String> {
    let path = dir.join(FILE_NAME);
    if !path.is_file() {
        return Ok(None);
    }
    let raw = fs::read_to_string(path).map_err(|error| error.to_string())?;
    let session = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    Ok(Some(session))
}

pub fn clear_session_at(dir: &std::path::Path) -> Result<(), String> {
    let path = dir.join(FILE_NAME);
    if path.is_file() {
        fs::remove_file(path).map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// Cache only a recent desktop resolver status in app data. The scope changes
/// upon refresh or logout. No executable path, account or token is serialized.
pub fn record_git_probe(dir: &std::path::Path, visible: bool) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    use std::time::{SystemTime, UNIX_EPOCH};
    let Some(s) = read_session_at(dir)? else { return Ok(()); };
    if s.user_id.is_empty() || s.access_token.is_empty() { return Ok(()); }
    let subject = serde_json::to_vec(&(s.endpoint, s.user_id, s.access_token)).map_err(|e| e.to_string())?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|e| e.to_string())?;
    let receipt = serde_json::json!({
        "version": 1, "observedAt": now.as_millis() as u64,
        "scope": format!("{:x}", Sha256::digest(subject)),
        "status": if visible { "visible" } else { "absent" },
    });
    let temp = dir.join(format!(".git-runtime-{}-{}.tmp", std::process::id(), now.as_nanos()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp).map_err(|e| e.to_string())?;
    let result = file.write_all(receipt.to_string().as_bytes());
    drop(file);
    let result = result.and_then(|_| fs::rename(&temp, dir.join("git-runtime-observation.json")));
    if result.is_err() { let _ = fs::remove_file(temp); }
    result.map_err(|e| e.to_string())
}

#[test]
fn git_receipt_is_opaque_and_expires_on_login_change() {
    let dir = std::env::temp_dir().join(format!("tie-git-status-{}", crate::page::new_page_id()));
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("git-runtime-observation.json");
    record_git_probe(&dir, false).unwrap();
    assert!(!path.exists());
    let mut user = BackendSession {
        endpoint: "https://fixture.test".into(), user_id: "fixture-user".into(),
        access_token: "fixture-access".into(), refresh_token: "fixture-refresh".into(),
        access_expires_at: String::new(), name: String::new(), email: String::new(),
    };
    write_session_at(&dir, &user).unwrap();
    record_git_probe(&dir, true).unwrap();
    let read = || -> serde_json::Value {
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains("fixture"));
        serde_json::from_str(&text).unwrap()
    };
    let first = read();
    assert_eq!(first["status"], "visible");
    user.access_token = "next-token".into();
    write_session_at(&dir, &user).unwrap();
    record_git_probe(&dir, false).unwrap();
    assert_eq!(read()["status"], "absent");
    assert_ne!(first["scope"], read()["scope"]);
    let _ = fs::remove_dir_all(dir);
}

pub fn write_session(session: &BackendSession) -> Result<(), String> {
    write_session_at(&app_data_dir()?, session)
}

pub fn read_session() -> Result<Option<BackendSession>, String> {
    read_session_at(&app_data_dir()?)
}

pub fn clear_session() -> Result<(), String> {
    clear_session_at(&app_data_dir()?)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn session_is_private_on_create_and_rewrite() {
        let dir = std::env::temp_dir().join(format!("tie-session-permissions-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let session = BackendSession {
            endpoint: "https://backend.example".into(),
            access_token: "test-access".into(),
            refresh_token: "test-refresh".into(),
            access_expires_at: String::new(),
            user_id: "user-test".into(),
            email: "test@example.com".into(),
            name: "Test".into(),
        };
        write_session_at(&dir, &session).unwrap();
        let path = dir.join(FILE_NAME);
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        let mut updated = session.clone();
        updated.access_token = "new".into();
        write_session_at(&dir, &updated).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(read_session_at(&dir).unwrap().unwrap().access_token, updated.access_token);
        fs::remove_dir_all(&dir).unwrap();
    }
}
