use crate::common::{app_data_dir, workspace_sources};
use std::{collections::{BTreeMap, HashSet}, path::Path, time::{Duration, Instant}};
use tauri::{AppHandle, Emitter};
use tie_cli::backend_sync::{self, BackendSyncReport};

fn open_workspace(app: &AppHandle, source_id: &str) -> Result<tie_storage::local::LocalWorkspace, String> {
    let (sources, _) = workspace_sources(app)?;
    let source = sources.iter().find(|source| source.id == source_id)
        .ok_or("页面所属存储源不存在")?;
    if source.temporary { return Err("临时工作区不支持后台同步".into()); }
    tie_storage::local::LocalWorkspace::open(Path::new(&source.path), Some(source_id))
}

#[tauri::command]
pub(crate) async fn backend_directory_bindings(
    app: AppHandle, url: String, workspace_id: String, user_id: String,
) -> Result<BTreeMap<String, String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tie_storage::local::sync_binding::{state, State};
        let session = tie_storage::local::backend_session::read_session_at(&app_data_dir(&app)?)?
            .ok_or("请先登录后台")?;
        if session.user_id != user_id || !backend_sync::same_backend_endpoint(&session.endpoint, &url) {
            return Err("后台登录已变化，请重新选择".into());
        }
        let (sources, _) = crate::common::settings::registered_sources(&app)?;
        let mut result = BTreeMap::new();
        for source in sources {
            if source.temporary || tie_storage::local::private_workspace::private_id(&source.id) { continue; }
            let status = match state(Path::new(&source.path), Some(&session), Some(&workspace_id)) {
                Ok(State::Unbound) => "unbound",
                Ok(State::Legacy) => "legacy",
                Ok(State::Bound) => "bound",
                Ok(State::Git) => "git",
                _ => "paused",
            };
            result.insert(source.id, status.to_owned());
        }
        Ok(result)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn confirm_backend_binding(
    app: AppHandle, source_id: String, url: String, workspace_id: String, user_id: String, expected_path: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (sources, _) = crate::common::settings::registered_sources(&app)?;
        let source = sources.iter().find(|item| item.id == source_id && item.path == expected_path)
            .ok_or("工作区路径已变化，请重新核对")?;
        if source.temporary || tie_storage::local::private_workspace::private_id(&source.id) {
            return Err("该目录仅在本机使用".into());
        }
        let ws = tie_storage::local::LocalWorkspace::open(Path::new(&source.path), Some(&source_id))?;
        backend_sync::confirm_binding_at(&ws, &url, &workspace_id, &user_id, &app_data_dir(&app)?)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn backend_sync_cursor(app: AppHandle, source_id: String) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ws = open_workspace(&app, &source_id)?;
        backend_sync::read_sync_cursor(ws.root())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn sync_backend_workspace(
    app: AppHandle,
    source_id: String,
    url: String,
    workspace_id: String,
    user_id: String,
    view_page_versions: Option<BTreeMap<String, String>>,
) -> Result<BackendSyncReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = app_data_dir(&app)?;
        let session = tie_storage::local::backend_session::read_session_at(&dir)?.ok_or("请先登录后台")?;
        if session.user_id != user_id || !backend_sync::same_backend_endpoint(&session.endpoint, &url) {
            return Err("TIE_SCOPE: 后台登录已变化".into());
        }
        let ws = open_workspace(&app, &source_id)?;
        let mut last_emit = None;
        let aligned = backend_sync::align_with_progress_at(&ws, &url, &workspace_id, &app_data_dir(&app)?, |progress| {
            let emit = progress.completed == 0 || progress.completed == progress.total
                || last_emit.is_none_or(|(stage, time): (_, Instant)| {
                    stage != progress.stage || time.elapsed() >= Duration::from_millis(100)
                });
            if emit {
                let _ = app.emit("backend-sync-progress", serde_json::json!({
                    "sourceId": source_id,
                    "stage": progress.stage,
                    "completed": progress.completed,
                    "total": progress.total,
                }));
                last_emit = Some((progress.stage, Instant::now()));
            }
        });
        let mut report = match aligned {
            Ok(report) => report,
            Err(message) => {
                let snapshot = backend_sync::read_local_sync_changes(&ws, view_page_versions.as_ref())
                    .map_err(|error| format!("{message}；读取本机保存状态失败：{error}"))?;
                BackendSyncReport {
                    mode: "error".into(), message, peer: "backend".into(), url, workspace_id,
                    pushed: 0, pulled: 0, conflicts: Vec::new(), protection_conflicts: Vec::new(), user_email: String::new(),
                    changed: !snapshot.changed_pages.is_empty() || !snapshot.removed_page_ids.is_empty(),
                    changed_pages: snapshot.changed_pages, removed_page_ids: snapshot.removed_page_ids,
                    review_page_ids: Vec::new(), asset_page_ids: Vec::new(), file_ids: Vec::new(),
                    view_ids: Vec::new(), view_conflicts: Vec::new(), local_versions: Some(snapshot.local_versions),
                }
            }
        };
        if let (Some(view), Some(versions)) = (view_page_versions, report.local_versions.as_ref()) {
            let mut included = report.changed_pages.iter().map(|page| page.id.clone()).collect::<HashSet<_>>();
            for (id, version) in &versions.pages {
                if view.get(id) != Some(version) && included.insert(id.clone()) {
                    if let Some(page) = ws.get_by_id(id)? { report.changed_pages.push(page); }
                }
            }
            for id in view.keys().filter(|id| !versions.pages.contains_key(*id)) {
                if !report.removed_page_ids.contains(id) { report.removed_page_ids.push(id.clone()); }
            }
        }
        Ok(report)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn resolve_backend_sync_conflict(
    app: AppHandle,
    source_id: String,
    page_id: String,
    keep_local: bool,
) -> Result<BackendSyncReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ws = open_workspace(&app, &source_id)?;
        backend_sync::resolve_conflict_at(&ws, &page_id, keep_local, &app_data_dir(&app)?)
    })
    .await
    .map_err(|error| error.to_string())?
}
