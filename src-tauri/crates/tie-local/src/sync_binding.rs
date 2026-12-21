//! A folder keeps the same account and workspace across login changes.
use crate::backend_session::BackendSession;
use serde::Deserialize;
use std::{fs, path::Path};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Binding {
    engine: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    workspace_id: String,
    #[serde(default)]
    owner_id: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum State {
    Unbound,
    Legacy,
    Bound,
    Other,
    Git,
}

pub fn state(
    root: &Path,
    session: Option<&BackendSession>,
    requested: Option<&str>,
) -> Result<State, String> {
    let raw = match fs::read(root.join(".tie/sync.json")) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(State::Unbound),
        Err(e) => return Err(e.to_string()),
        Ok(raw) => raw,
    };
    let binding: Binding = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
    if binding.engine == "git" {
        return Ok(State::Git);
    }
    if binding.engine != "backend"
        || binding.url.trim().is_empty()
        || binding.workspace_id.trim().is_empty()
    {
        return Err("无法验证目录同步配置，已暂停同步".into());
    }
    let Some(session) = session else {
        return Ok(State::Other);
    };
    if session.user_id.trim().is_empty()
        || session.endpoint.trim().trim_end_matches('/') != binding.url.trim().trim_end_matches('/')
        || requested.is_some_and(|id| binding.workspace_id != id)
    {
        return Ok(State::Other);
    }
    Ok(match binding.owner_id {
        None => State::Legacy,
        Some(id) if id == session.user_id => State::Bound,
        Some(_) => State::Other,
    })
}

/// Explicit offline access to pre-account folders remains possible while signed out.
/// This exception never authorizes a server sync, background indexing or a claimed folder.
pub fn legacy_offline(root: &Path) -> bool {
    let Ok(raw) = fs::read(root.join(".tie/sync.json")) else {
        return false;
    };
    let Ok(binding) = serde_json::from_slice::<Binding>(&raw) else {
        return false;
    };
    binding.engine == "backend"
        && binding.owner_id.is_none()
        && !binding.url.trim().is_empty()
        && !binding.workspace_id.trim().is_empty()
}

pub fn visible(root: &Path, session: Option<&BackendSession>) -> bool {
    matches!(
        state(root, session, None),
        Ok(State::Unbound | State::Bound | State::Git)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn account_endpoint_and_workspace_are_all_required() {
        let root = std::env::temp_dir().join(format!("tie-pin-{}", std::process::id()));
        fs::create_dir_all(root.join(".tie")).unwrap();
        let path = root.join(".tie/sync.json");
        let mut session = BackendSession {
            endpoint: "https://tie/".into(),
            access_token: String::new(),
            refresh_token: String::new(),
            access_expires_at: String::new(),
            user_id: "alice".into(),
            email: String::new(),
            name: String::new(),
        };
        fs::write(
            &path,
            r#"{"engine":"backend","workspaceId":"ws","url":"https://tie"}"#,
        )
        .unwrap();
        assert_eq!(
            state(&root, Some(&session), Some("ws")).unwrap(),
            State::Legacy
        );
        assert!(!visible(&root, Some(&session)));
        assert!(legacy_offline(&root));
        fs::write(
            &path,
            r#"{"engine":"backend","workspaceId":"ws","url":"https://tie","ownerId":"alice"}"#,
        )
        .unwrap();
        assert!(visible(&root, Some(&session)));
        assert!(!legacy_offline(&root));
        assert!(!visible(&root, None));
        assert_eq!(
            state(&root, Some(&session), Some("other")).unwrap(),
            State::Other
        );
        session.user_id = "bob".into();
        assert!(!visible(&root, Some(&session)));
        session.user_id = "alice".into();
        session.endpoint = "https://elsewhere".into();
        assert!(!visible(&root, Some(&session)));
        fs::remove_dir_all(root).unwrap();
    }
}
