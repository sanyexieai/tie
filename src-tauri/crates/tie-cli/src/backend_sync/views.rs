use super::*;
use std::collections::BTreeSet;
use tie_local::ViewDefinition;

pub(super) struct ViewSyncState<'a> {
    pub previous_local: &'a BTreeMap<String, String>,
    pub previous_remote: &'a BTreeMap<String, String>,
    pub local: &'a mut BTreeMap<String, String>,
    pub remote: &'a mut BTreeMap<String, String>,
    pub conflicts: &'a BTreeSet<String>,
    pub first_sync: bool,
}

#[derive(Default)]
pub(super) struct ViewSyncResult {
    pub ids: Vec<String>,
    pub conflicts: BTreeSet<String>,
    pub pushed: u32,
    pub pulled: u32,
}

fn view_path(root: &Path, id: &str) -> std::path::PathBuf {
    root.join(".tie/views").join(format!("{id}.json"))
}

fn local_view(root: &Path, id: &str) -> Result<Option<ViewDefinition>, String> {
    let path = view_path(root, id);
    if !path.is_file() { return Ok(None); }
    serde_json::from_str(&fs::read_to_string(path).map_err(|error| error.to_string())?)
        .map(Some).map_err(|error| format!("视图定义无效：{error}"))
}

fn install_view(root: &Path, view: &ViewDefinition) -> Result<String, String> {
    let path = view_path(root, &view.id);
    fs::create_dir_all(path.parent().unwrap()).map_err(|error| error.to_string())?;
    let pending = path.with_extension("json.tmp");
    fs::write(&pending, serde_json::to_vec_pretty(view).map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?;
    fs::rename(&pending, &path).map_err(|error| error.to_string())?;
    incremental::stamp(&path)?.ok_or_else(|| "保存同步视图失败".into())
}

fn force_push_view(
    client: &reqwest::blocking::Client,
    url: &str,
    token: &str,
    view: &ViewDefinition,
) -> Result<Option<String>, String> {
    let response = client
        .put(url)
        .header("x-tie-view-replication", "1")
        .json(view)
        .bearer_auth(token)
        .send()
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("保存后台视图失败：{}", response.status()));
    }
    Ok(response
        .headers()
        .get("etag")
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim_matches('"').to_owned()))
}

fn force_delete_view(
    client: &reqwest::blocking::Client,
    url: &str,
    token: &str,
) -> Result<(), String> {
    let response = client.delete(url).bearer_auth(token).send().map_err(|error| error.to_string())?;
    if response.status().is_success() || response.status().as_u16() == 404 {
        return Ok(());
    }
    Err(format!("删除后台视图失败：{}", response.status()))
}

pub(super) fn sync_views(
    client: &reqwest::blocking::Client,
    target: &BackendTarget,
    token: &str,
    ws: &LocalWorkspace,
    state: ViewSyncState<'_>,
) -> Result<ViewSyncResult, String> {
    let mut ids = incremental::changed_ids(state.previous_local, state.local);
    ids.extend(incremental::changed_ids(state.previous_remote, state.remote));
    if state.first_sync { ids.extend(state.local.keys().chain(state.remote.keys()).cloned()); }
    let mut result = ViewSyncResult { ids: ids.iter().cloned().collect(), conflicts: state.conflicts.clone(), ..Default::default() };
    for id in ids {
        let local = local_view(ws.root(), &id)?;
        let remote_version = state.remote.get(&id).cloned();
        let url = format!("{}/api/v1/workspaces/{}/views/{id}", target.url.trim_end_matches('/'), target.workspace_id);
        let remote = if let Some(version) = remote_version.as_ref() {
            let response = client.get(&url).bearer_auth(token).send().map_err(|error| error.to_string())?;
            if !response.status().is_success() { return Err(format!("读取后台视图失败：{}", response.status())); }
            if response.headers().get("etag").and_then(|value| value.to_str().ok()).is_some_and(|actual| actual.trim_matches('"') != version) {
                return Err("视图在同步期间变化，请重试".into());
            }
            let view: ViewDefinition = response.json().map_err(|error| error.to_string())?;
            if view.id != id { return Err("后台视图 ID 不匹配".into()); }
            Some(view)
        } else { None };
        if local == remote { result.conflicts.remove(&id); continue; }
        let local_changed = state.previous_local.get(&id) != state.local.get(&id);
        let remote_changed = state.previous_remote.get(&id) != state.remote.get(&id);
        let diverged = state.conflicts.contains(&id)
            || (local_changed && remote_changed)
            || (state.first_sync && local.is_some() && remote.is_some());
        if diverged {
            // 视图无页面历史；双端分歧时以本机为准强制对齐，不要求用户选边。
            if let Some(view) = &local {
                if let Some(version) = force_push_view(client, &url, token, view)? {
                    state.remote.insert(id.clone(), version);
                }
            } else {
                force_delete_view(client, &url, token)?;
                state.remote.remove(&id);
            }
            result.conflicts.remove(&id);
            result.pushed += 1;
            continue;
        }
        if local_changed || (state.first_sync && local.is_some()) {
            let request = if let Some(view) = &local { client.put(&url).header("x-tie-view-replication", "1").json(view) } else { client.delete(&url) };
            let request = if let Some(version) = &remote_version { request.header("if-match", format!("\"{version}\"")) }
                else { request.header("if-none-match", "*") };
            let response = request.bearer_auth(token).send().map_err(|error| error.to_string())?;
            if response.status().as_u16() == 409 {
                if let Some(view) = &local {
                    if let Some(version) = force_push_view(client, &url, token, view)? {
                        state.remote.insert(id.clone(), version);
                    }
                    result.conflicts.remove(&id);
                    result.pushed += 1;
                } else {
                    force_delete_view(client, &url, token)?;
                    state.remote.remove(&id);
                    result.conflicts.remove(&id);
                    result.pushed += 1;
                }
                continue;
            }
            if !response.status().is_success() { return Err(format!("保存后台视图失败：{}", response.status())); }
            if local.is_none() { state.remote.remove(&id); }
            else if let Some(version) = response.headers().get("etag").and_then(|value| value.to_str().ok()) {
                state.remote.insert(id.clone(), version.trim_matches('"').to_owned());
            }
            result.conflicts.remove(&id);
            result.pushed += 1;
        } else {
            let applied = tie_local::with_view_lock(ws.root(), &id, || {
                if incremental::stamp(&view_path(ws.root(), &id))?.as_ref() != state.local.get(&id) {
                    return Ok(false);
                }
                if let Some(view) = &remote {
                    // Replication keeps references to pages removed since authoring.
                    state.local.insert(id.clone(), install_view(ws.root(), view)?);
                } else {
                    fs::remove_file(view_path(ws.root(), &id)).map_err(|error| error.to_string())?;
                    state.local.remove(&id);
                }
                Ok(true)
            })?;
            if applied {
                result.conflicts.remove(&id);
                result.pulled += 1;
            } else if let Some(view) = &local {
                // 拉取期间本机又改了：保留本机并推上去。
                if let Some(version) = force_push_view(client, &url, token, view)? {
                    state.remote.insert(id.clone(), version);
                }
                result.conflicts.remove(&id);
                result.pushed += 1;
            } else {
                result.conflicts.insert(id);
            }
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_local_member_edit_during_pull_or_after_scan_keeps_local_and_pushes() {
        for deleted in [false, true] {
            let root = std::env::temp_dir().join(format!("tie-view-sync-race-{}", tie_local::new_page_id()));
            let ws = LocalWorkspace::init(&root, "src_test").unwrap();
            let page = ws.write_page(tie_local::WritePageInput { title: Some("Local reference".into()), ..Default::default() }).unwrap().page;
            let saved = ws.save_view(serde_json::from_value(json!({ "id": "", "title": "Original view", "pins": [page.id] })).unwrap()).unwrap();
            let previous_local = BTreeMap::from([(saved.id.clone(), incremental::stamp(&view_path(&root, &saved.id)).unwrap().unwrap())]);
            let previous_remote = BTreeMap::from([(saved.id.clone(), "before".into())]);
            let mut local = previous_local.clone();
            let mut remote = if deleted { BTreeMap::new() } else { BTreeMap::from([(saved.id.clone(), "after".into())]) };
            let mut replacement = saved.clone();
            replacement.title = "Remote rename".into();
            let local_ws = ws.clone();
            let view_id = saved.id.clone();
            let page_id = page.id.clone();
            let edit = move || {
                local_ws.update_view_members(&view_id, tie_local::ViewMembersPatch { exclude: vec![page_id.clone()], ..Default::default() }).unwrap();
            };
            if deleted { edit(); }
            let pushed = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let put_count = pushed.clone();
            let server = crate::test_http::Server::start(move |request, _| {
                if request.starts_with("PUT ") {
                    put_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    return (200, br#"{"ok":true}"#.to_vec());
                }
                if request.starts_with("DELETE ") {
                    put_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    return (204, Vec::new());
                }
                assert!(!deleted);
                assert!(request.starts_with("GET /api/v1/workspaces/ws_test/views/"));
                edit();
                (200, serde_json::to_vec(&replacement).unwrap())
            });
            let result = sync_views(&http_client().unwrap(), &BackendTarget { url: server.url.clone(), workspace_id: "ws_test".into() }, "", &ws, ViewSyncState {
                previous_local: &previous_local, previous_remote: &previous_remote, local: &mut local, remote: &mut remote,
                conflicts: &BTreeSet::new(), first_sync: false,
            }).unwrap();
            assert!(result.conflicts.is_empty());
            assert_eq!(result.pulled, 0);
            assert_eq!(result.pushed, 1);
            assert!(pushed.load(std::sync::atomic::Ordering::SeqCst) >= 1);
            let retained = ws.list_views().unwrap().remove(0);
            assert_eq!(retained.title, "Original view");
            assert_eq!(retained.excluded_pages, [page.id]);
            drop(server);
            fs::remove_dir_all(root).unwrap();
        }
    }
}
