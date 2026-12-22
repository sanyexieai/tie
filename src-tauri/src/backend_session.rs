use crate::common::app_data_dir;
use std::path::PathBuf;
use tauri::AppHandle;
use tie_storage::local::backend_session::{self, BackendSession};

#[tauri::command]
pub(crate) async fn load_backend_session(app: AppHandle) -> Result<Option<serde_json::Value>, String> {
    load_session_at(app_data_dir(&app)?).await
}

async fn load_session_at(directory: PathBuf) -> Result<Option<serde_json::Value>, String> {
    tauri::async_runtime::spawn_blocking(move || tie_cli::backend_sync::load_session_for_ui_at(&directory))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn refresh_backend_session(app: AppHandle, force: Option<bool>) -> Result<serde_json::Value, String> {
    let directory = app_data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let result = tie_cli::backend_sync::refresh_session_for_ui_at(&directory, force.unwrap_or(false));
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        if let Err(error) = crate::agent_environment::refresh(&app) {
            eprintln!("[tie] MCP environment refresh failed: {error}");
        }
        result
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn save_backend_session(
    app: AppHandle,
    endpoint: String,
    access_token: String,
    refresh_token: Option<String>,
    access_expires_at: Option<String>,
    user_id: String,
    email: String,
    name: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let endpoint = endpoint.trim().trim_end_matches('/').to_owned();
        backend_session::write_session_at(
            &app_data_dir(&app)?,
            &BackendSession {
                endpoint,
                access_token,
                refresh_token: refresh_token.unwrap_or_default(),
                access_expires_at: access_expires_at.unwrap_or_default(),
                user_id,
                email,
                name,
            },
        )?;
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        if let Err(error) = crate::runtime_environment::prepare(&app, None) {
            eprintln!("[tie] CLI environment refresh skipped: {error}");
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        if let Err(error) = crate::agent_environment::refresh(&app) {
            eprintln!("[tie] MCP environment refresh failed: {error}");
        }
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn clear_backend_session(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        backend_session::clear_session_at(&app_data_dir(&app)?)?;
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        crate::agent_environment::clear(&app)?;
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, time::Duration};

    #[test]
    fn waiting_for_the_session_lock_keeps_the_async_executor_responsive() {
        let dir = std::env::temp_dir().join(format!("tie-session-ui-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("backend-session.lock"), b"").unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let session_directory = dir.clone();
        let (responsive, result) = runtime.block_on(async {
            let session = tokio::spawn(load_session_at(session_directory));
            tokio::time::sleep(Duration::from_millis(50)).await;
            let responsive = !session.is_finished();
            (responsive, session.await)
        });
        fs::remove_dir_all(dir).unwrap();
        assert!(responsive, "the session lock blocked the async executor");
        assert!(result.unwrap().unwrap().is_none());
    }
}
