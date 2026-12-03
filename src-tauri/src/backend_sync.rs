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
    view_page_versions: Option<BTreeMap<String, String>>,
) -> Result<BackendSyncReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let ws = open_workspace(&app, &source_id)?;
        let mut last_emit = None;
        let mut report = backend_sync::align_with_progress_at(&ws, &url, &workspace_id, &app_data_dir(&app)?, |progress| {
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
        })?;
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
