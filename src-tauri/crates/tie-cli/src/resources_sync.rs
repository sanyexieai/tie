use reqwest::blocking::{Client, Response};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
};
use tie_local::{merge_file_metadata, page_asset_dir, LocalWorkspace};
use crate::backend_sync::{report_progress, BackendSyncProgress, BackendSyncStage};
#[cfg(test)]
use std::collections::HashSet;

pub(crate) type AssetVersions = BTreeMap<String, BTreeMap<String, String>>;

pub(crate) struct ResourcePlan<'a> {
    pub assets: BTreeSet<String>,
    pub files: BTreeSet<String>,
    pub previous_assets: &'a BTreeMap<String, String>,
    pub remote_assets: &'a mut AssetVersions,
    pub local_file_changes: BTreeSet<String>,
    pub remote_file_changes: BTreeSet<String>,
    pub local_assets: &'a mut BTreeMap<String, String>,
    pub local_files: &'a mut BTreeMap<String, String>,
}

pub(crate) fn sync_selected(
    client: &Client, base: &str, token: &str, ws: &LocalWorkspace,
    plan: ResourcePlan<'_>, observe: &mut dyn FnMut(BackendSyncProgress),
) -> Result<(), String> {
    report_progress(observe, BackendSyncStage::Assets, 0, plan.assets.len());
    for (index, id) in plan.assets.iter().enumerate() {
        let previous: BTreeMap<String, String> = plan.previous_assets.get(id)
            .map(|raw| serde_json::from_str(raw).map_err(|error| error.to_string()))
            .transpose()?.unwrap_or_default();
        let (versions, acknowledgements) = sync_assets(client, base, token, ws.root(), id, &previous, plan.remote_assets.get(id))?;
        if !acknowledgements.is_empty() {
            let mut current: BTreeMap<String, String> = plan.local_assets.get(id).map(|raw| serde_json::from_str(raw).map_err(|error| error.to_string())).transpose()?.unwrap_or_default();
            current.extend(acknowledgements);
            plan.local_assets.insert(id.clone(), serde_json::to_string(&current).map_err(|error| error.to_string())?);
        }
        plan.remote_assets.insert(id.clone(), versions);
        report_progress(observe, BackendSyncStage::Assets, index + 1, plan.assets.len());
    }
    sync_files(client, base, token, ws, &plan.files, &plan.local_file_changes, &plan.remote_file_changes, plan.local_files, observe)
}

#[cfg(test)]
fn sync_resources(client: &Client, base: &str, token: &str, ws: &LocalWorkspace, blocked: &HashSet<String>, observe: &mut dyn FnMut(BackendSyncProgress)) -> Result<(), String> {
    let manifest: Value = checked(client.get(format!("{base}/sync/manifest")).bearer_auth(token).send())?.json().unwrap();
    let mut assets: BTreeSet<String> = ws.load_all(true)?.into_iter().map(|page| page.id).collect();
    assets.extend(manifest["assets"].as_array().unwrap().iter().map(|item| item["id"].as_str().unwrap().to_owned()));
    assets.retain(|id| !blocked.contains(id));
    let mut files: BTreeSet<String> = ws.files().all_metadata().iter().map(|meta| field(meta, "id").to_owned()).collect();
    files.extend(manifest["files"].as_array().unwrap().iter().map(|item| item["id"].as_str().unwrap().to_owned()));
    sync_selected(client, base, token, ws, ResourcePlan { assets, local_file_changes: files.clone(), remote_file_changes: files.clone(), files, previous_assets: &BTreeMap::new(), remote_assets: &mut BTreeMap::new(), local_assets: &mut BTreeMap::new(), local_files: &mut BTreeMap::new() }, observe)
}

fn checked(response: Result<Response, reqwest::Error>) -> Result<Response, String> {
    let response = response.map_err(|error| format!("附件同步失败：{error}"))?;
    if !response.status().is_success() {
        return Err(format!("附件同步失败：{}", response.status()));
    }
    Ok(response)
}

fn safe_component(value: &str) -> Result<&str, String> {
    if value.is_empty()
        || value == "."
        || value == ".."
        || !value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.'))
    {
        return Err("附件或文件资源路径无效".into());
    }
    Ok(value)
}

fn file_stamp(path: &Path) -> Result<Option<String>, String> {
    match fs::metadata(path) {
        Ok(meta) => Ok(Some(format!("{}:{}", meta.len(), meta.modified().map_err(|error| error.to_string())?.duration_since(std::time::UNIX_EPOCH).map_err(|error| error.to_string())?.as_nanos()))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn sync_assets(
    client: &Client, base: &str, token: &str, root: &Path, page_id: &str,
    previous_local: &BTreeMap<String, String>, previous_remote: Option<&BTreeMap<String, String>>,
) -> Result<(BTreeMap<String, String>, BTreeMap<String, String>), String> {
    let page_id = safe_component(page_id)?;
    let url = format!("{base}/pages/{page_id}/assets");
    let listing: Value = checked(client.get(&url).query(&[("versions", "1")]).bearer_auth(token).send())?.json().map_err(|error| error.to_string())?;
    let rows = listing.get("versions").and_then(Value::as_array).ok_or("后台附件增量清单无效，请更新后台")?;
    let mut remote = BTreeMap::new();
    for item in rows {
        let name = safe_component(item.get("name").and_then(Value::as_str).ok_or("后台附件名称无效")?)?;
        let version = item.get("version").and_then(Value::as_str).filter(|value| !value.is_empty()).ok_or("后台附件版本无效")?;
        remote.insert(name.to_owned(), version.to_owned());
    }
    let dir = page_asset_dir(root, page_id);
    let mut local = BTreeMap::new();
    if dir.is_dir() {
        for entry in fs::read_dir(&dir).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            if !entry.file_type().map_err(|error| error.to_string())?.is_file() { continue; }
            let name = entry.file_name().to_string_lossy().into_owned();
            safe_component(&name)?;
            if let Some(version) = file_stamp(&entry.path())? { local.insert(name, version); }
        }
    }
    let mut acknowledgements = BTreeMap::new();
    let names: BTreeSet<_> = local.keys().chain(remote.keys()).cloned().collect();
    for name in names {
        let path = dir.join(&name);
        let local_changed = previous_local.get(&name) != local.get(&name);
        let remote_changed = previous_remote.and_then(|values| values.get(&name)) != remote.get(&name);
        match (local.get(&name), remote.get(&name)) {
            (Some(_), Some(_)) if !local_changed && !remote_changed => {},
            (Some(_), Some(_)) if local_changed && !remote_changed => {
                checked(client.put(format!("{url}/{name}")).bearer_auth(token).header("content-type", "application/octet-stream").body(fs::read(&path).map_err(|error| error.to_string())?).send())?;
            }
            (Some(_), Some(_)) => {
                let bytes = checked(client.get(format!("{url}/{name}")).bearer_auth(token).send())?.bytes().map_err(|error| error.to_string())?;
                let current = fs::read(&path).map_err(|error| error.to_string())?;
                if current == bytes { continue; }
                if local_changed { return Err(format!("附件 {name} 在本机和服务器都已修改，已保留两边副本")); }
                if file_stamp(&path)? != local.get(&name).cloned() { return Err(format!("附件 {name} 在同步期间已被本机修改，请重试")); }
                fs::write(&path, &bytes).map_err(|error| error.to_string())?;
                if let Some(version) = acknowledge_asset(&path, &bytes)? { acknowledgements.insert(name, version); }
            }
            (Some(_), None) => {
                checked(client.put(format!("{url}/{name}")).bearer_auth(token).header("content-type", "application/octet-stream").body(fs::read(&path).map_err(|error| error.to_string())?).send())?;
            }
            (None, Some(_)) => {
                let bytes = checked(client.get(format!("{url}/{name}")).bearer_auth(token).send())?.bytes().map_err(|error| error.to_string())?;
                fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
                if path.exists() { return Err(format!("附件 {name} 在同步期间已由本机创建，请重试")); }
                fs::write(&path, &bytes).map_err(|error| error.to_string())?;
                if let Some(version) = acknowledge_asset(&path, &bytes)? { acknowledgements.insert(name, version); }
            }
            _ => {},
        }
    }
    Ok((remote, acknowledgements))
}

fn acknowledge_asset(path: &Path, expected: &[u8]) -> Result<Option<String>, String> {
    let before = file_stamp(path)?;
    let current = fs::read(path).map_err(|error| error.to_string())?;
    let after = file_stamp(path)?;
    Ok(if before == after && current == expected { after } else { None })
}

fn acknowledge_file(ws: &LocalWorkspace, expected: &Value, bytes: Option<&[u8]>, acknowledged: &mut BTreeMap<String, String>) -> Result<(), String> {
    let id = field(expected, "id");
    let directory = ws.root().join(".tie/files").join(id);
    let before = crate::backend_sync::incremental::folder_version(&directory)?;
    let current = ws.files().get(id)?.map(|meta| merge_file_metadata(&Value::Null, &meta));
    let content_matches = match bytes {
        Some(bytes) => fs::read(copy_path(ws.root(), expected)?).map_err(|error| error.to_string())? == bytes,
        None => true,
    };
    let after = crate::backend_sync::incremental::folder_version(&directory)?;
    if before == after && content_matches && current.as_ref() == Some(expected) { acknowledged.insert(id.to_owned(), after); }
    Ok(())
}

fn field<'a>(meta: &'a Value, name: &str) -> &'a str {
    meta.get(name).and_then(Value::as_str).unwrap_or("")
}

fn copy_path(root: &Path, meta: &Value) -> Result<PathBuf, String> {
    let id = field(meta, "id");
    let stored = field(meta, "storedPath").replace('\\', "/");
    let name = stored.rsplit('/').next().ok_or("文件副本路径无效")?;
    Ok(root
        .join(".tie")
        .join("files")
        .join(id)
        .join(safe_component(name)?))
}

fn check_file(meta: &Value) -> Result<&str, String> {
    let id = safe_component(field(meta, "id"))?;
    if !id.starts_with("file_") || !id.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_') {
        return Err("文件资源 id 无效".into());
    }
    if field(meta, "mode") == "copy" && field(meta, "kind") == "directory" {
        return Err("目录副本尚未同步：后台暂不支持复制目录，本地目录已保留".into());
    }
    Ok(id)
}

fn upload_copy_blob(client: &Client, url: &str, token: &str, path: &Path) -> Result<(), String> {
    const CHUNK: u64 = 8 * 1024 * 1024;
    let total = fs::metadata(path).map_err(|error| format!("文件副本尚未同步：{error}"))?.len();
    let name = path.file_name().and_then(|item| item.to_str()).ok_or("文件副本名称无效")?;
    let mut file = fs::File::open(path).map_err(|error| format!("文件副本尚未同步：{error}"))?;
    let mut offset = 0u64;
    let mut buf = vec![0u8; CHUNK as usize];
    loop {
        let want = std::cmp::min(CHUNK, total.saturating_sub(offset)) as usize;
        let body = if want == 0 {
            Vec::new()
        } else {
            file.read_exact(&mut buf[..want]).map_err(|error| format!("文件副本尚未同步：{error}"))?;
            buf[..want].to_vec()
        };
        checked(
            client
                .put(format!("{url}/blob/{name}"))
                .bearer_auth(token)
                .header("content-type", "application/octet-stream")
                .header("x-tie-offset", offset.to_string())
                .header("x-tie-total", total.to_string())
                .body(body)
                .send(),
        )?;
        offset += want as u64;
        if offset >= total {
            break;
        }
    }
    Ok(())
}

fn upload_file(
    client: &Client,
    base: &str,
    token: &str,
    root: &Path,
    meta: &Value,
) -> Result<(), String> {
    let clean = merge_file_metadata(&Value::Null, meta);
    let meta = &clean;
    let id = field(meta, "id");
    let url = format!("{base}/files/{id}");
    if field(meta, "mode") == "copy" {
        upload_copy_blob(client, &url, token, &copy_path(root, meta)?)?;
    }
    checked(client.put(url).bearer_auth(token).json(meta).send())?;
    Ok(())
}

fn download_file(
    client: &Client,
    base: &str,
    token: &str,
    ws: &LocalWorkspace,
    meta: &Value,
    downloaded: Option<Vec<u8>>,
    acknowledged: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    let id = field(meta, "id");
    let mut meta = meta.clone();
    let mut applied_bytes = None;
    if field(&meta, "mode") == "copy" {
        let path = copy_path(ws.root(), &meta)?;
        let bytes = match downloaded {
            Some(bytes) => bytes,
            None => checked(client.get(format!("{base}/files/{id}/blob")).bearer_auth(token).send())?.bytes().map_err(|error| error.to_string())?.to_vec(),
        };
        fs::create_dir_all(path.parent().ok_or("文件副本目录无效")?)
            .map_err(|error| error.to_string())?;
        fs::write(&path, &bytes).map_err(|error| error.to_string())?;
        applied_bytes = Some(bytes);
        meta["storedPath"] = Value::String(format!(
            ".tie/files/{id}/{}",
            path.file_name().unwrap().to_string_lossy()
        ));
    }
    let meta = merge_file_metadata(&Value::Null, &meta);
    ws.files().upsert_metadata(&meta)?;
    acknowledge_file(ws, &meta, applied_bytes.as_deref(), acknowledged)
}

fn sync_files(
    client: &Client, base: &str, token: &str, ws: &LocalWorkspace,
    ids: &BTreeSet<String>, local_changes: &BTreeSet<String>, remote_changes: &BTreeSet<String>,
    acknowledged: &mut BTreeMap<String, String>, observe: &mut dyn FnMut(BackendSyncProgress),
) -> Result<(), String> {
    report_progress(observe, BackendSyncStage::Files, 0, ids.len());
    for (index, id) in ids.iter().enumerate() {
        safe_component(id)?;
        let local = ws.files().get(id)?.map(|meta| merge_file_metadata(&Value::Null, &meta));
        let response = client.get(format!("{base}/files/{id}")).bearer_auth(token).send().map_err(|error| error.to_string())?;
        let remote: Option<Value> = if response.status().as_u16() == 404 { None }
            else if !response.status().is_success() { return Err(format!("读取文件资源失败：{}", response.status())); }
            else { Some(response.json().map_err(|error| error.to_string())?) };
        if let Some(meta) = &local { check_file(meta)?; }
        if let Some(meta) = &remote { check_file(meta)?; }
        match (&local, &remote) {
            (Some(local), Some(other)) if field(local, "mode") == "link" && field(other, "mode") == "link" => {
                let merged = merge_file_metadata(local, other);
                if merged != *local { ws.files().upsert_metadata(&merged)?; acknowledge_file(ws, &merged, None, acknowledged)?; }
                if merged != merge_file_metadata(&Value::Null, other) || other.get("preview").is_some() { upload_file(client, base, token, ws.root(), &merged)?; }
            }
            (Some(local), Some(other)) => {
                let local_stamp = field(local, "updatedAt");
                let remote_stamp = field(other, "updatedAt");
                if local_stamp > remote_stamp { upload_file(client, base, token, ws.root(), local)?; }
                else if local_stamp < remote_stamp { download_file(client, base, token, ws, other, None, acknowledged)?; }
                else if field(local, "mode") == "copy" {
                    if !copy_path(ws.root(), local)?.is_file() { download_file(client, base, token, ws, other, None, acknowledged)?; }
                    else if other.get("exists").and_then(Value::as_bool) == Some(false) || (local_changes.contains(id) && !remote_changes.contains(id)) { upload_file(client, base, token, ws.root(), local)?; }
                    else if remote_changes.contains(id) {
                        let bytes = checked(client.get(format!("{base}/files/{id}/blob")).bearer_auth(token).send())?.bytes().map_err(|error| error.to_string())?;
                        let path = copy_path(ws.root(), local)?;
                        if fs::read(&path).map_err(|error| error.to_string())? != bytes {
                            if local_changes.contains(id) { return Err(format!("文件副本 {id} 在两端都已修改，已保留两边副本")); }
                            download_file(client, base, token, ws, other, Some(bytes.to_vec()), acknowledged)?;
                        }
                    }
                }
            }
            (Some(local), None) => upload_file(client, base, token, ws.root(), local)?,
            (None, Some(remote)) => download_file(client, base, token, ws, remote, None, acknowledged)?,
            _ => {},
        }
        report_progress(observe, BackendSyncStage::Files, index + 1, ids.len());
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;
    use tie_local::{FileRegistry, WritePageInput};

    pub(crate) fn respond(root: &Path, request: &str, body: &[u8]) -> (u16, Vec<u8>) {
        if let Some(response) = crate::backend_sync::incremental::fixture_response(root, request) { return response; }
        let parts: Vec<_> = request.split_whitespace().collect();
        let method = parts[0];
        let path: Vec<_> = parts[1].split('?').next().unwrap().trim_start_matches('/').split('/').collect();
        let registry = FileRegistry::new(root, Some("src_test"));
        let value = match path.as_slice() {
            ["pages", id, "assets"] => {
                let dir = page_asset_dir(root, id);
                let names: Vec<_> = fs::read_dir(dir)
                    .ok()
                    .into_iter()
                    .flatten()
                    .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                    .collect();
                let versions: Vec<_> = names.iter().map(|name| json!({ "name": name, "version": file_stamp(&page_asset_dir(root,id).join(name)).unwrap().unwrap() })).collect();
                json!({ "assets": names, "versions": versions })
            }
            ["pages", id, "assets", name] => {
                let file = page_asset_dir(root, id).join(name);
                if method == "GET" {
                    return (200, fs::read(file).unwrap());
                }
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                fs::write(file, body).unwrap();
                json!({ "assetName": name })
            }
            ["files"] => {
                let files: Vec<_> = registry
                    .all_metadata()
                    .into_iter()
                    .map(|mut meta| {
                        meta["exists"] = json!(
                            field(&meta, "mode") == "copy"
                                && copy_path(root, &meta).unwrap().is_file()
                        );
                        meta
                    })
                    .collect();
                json!({ "files": files })
            }
            ["files", id] if method == "GET" => {
                return match registry.get(id).unwrap() { Some(meta) => (200, serde_json::to_vec(&meta).unwrap()), None => (404,b"{}".to_vec()) };
            }
            ["files", _id] if method == "PUT" => {
                let meta: Value = serde_json::from_slice(body).unwrap();
                registry.upsert_metadata(&meta).unwrap();
                meta
            }
            ["files", id, "blob", name] if method == "PUT" => {
                let dir = root.join(".tie/files").join(id);
                fs::create_dir_all(&dir).unwrap();
                fs::write(dir.join(name), body).unwrap();
                json!({ "blobName": name })
            }
            ["files", id, "blob"] => {
                let meta = registry.get(id).unwrap().unwrap();
                return (200, fs::read(copy_path(root, &meta).unwrap()).unwrap());
            }
            _ => return (404, b"{}".to_vec()),
        };
        (200, serde_json::to_vec(&value).unwrap())
    }

    #[test]
    fn resources_roundtrip_and_copy_replacement() {
        let dir = std::env::temp_dir().join(format!("tie-resource-sync-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let local = LocalWorkspace::init(&dir.join("local"), "src_test").unwrap();
        let remote = LocalWorkspace::init(&dir.join("remote"), "src_test").unwrap();
        let page = local
            .write_page(WritePageInput {
                title: Some("assets".into()),
                ..Default::default()
            })
            .unwrap()
            .page;
        let local_assets = page_asset_dir(local.root(), &page.id);
        let remote_assets = page_asset_dir(remote.root(), &page.id);
        fs::create_dir_all(&local_assets).unwrap();
        fs::create_dir_all(&remote_assets).unwrap();
        fs::write(local_assets.join("upload.png"), b"upload").unwrap();
        fs::write(remote_assets.join("download.png"), b"download").unwrap();
        let sample = dir.join("sample.txt");
        fs::write(&sample, b"local copy").unwrap();
        let mut local_file = local.files().ingest("copy", &sample, None).unwrap();
        let link = local.files().ingest_link(&sample, None).unwrap();
        fs::write(&sample, b"remote copy").unwrap();
        let remote_file = remote.files().ingest("copy", &sample, None).unwrap();
        let remote_root = remote.root().to_owned();
        let server = crate::test_http::Server::start(move |request, body| {
            respond(&remote_root, request, body)
        });
        let client = Client::builder().no_proxy().build().unwrap();
        sync_resources(&client, &server.url, "", &local, &HashSet::new(), &mut |_| {}).unwrap();
        assert_eq!(
            fs::read(local_assets.join("download.png")).unwrap(),
            b"download"
        );
        assert_eq!(
            fs::read(remote_assets.join("upload.png")).unwrap(),
            b"upload"
        );
        assert_eq!(
            fs::read(copy_path(local.root(), &remote_file).unwrap()).unwrap(),
            b"remote copy"
        );
        assert_eq!(
            fs::read(copy_path(remote.root(), &local_file).unwrap()).unwrap(),
            b"local copy"
        );
        assert_eq!(
            remote.files().get(field(&link, "id")).unwrap().unwrap()["mode"],
            "link"
        );
        local_file["updatedAt"] = json!("9999-01-01T00:00:00.000Z");
        fs::write(
            copy_path(local.root(), &local_file).unwrap(),
            b"replacement",
        )
        .unwrap();
        local.files().upsert_metadata(&local_file).unwrap();
        sync_resources(&client, &server.url, "", &local, &HashSet::new(), &mut |_| {}).unwrap();
        assert_eq!(
            fs::read(copy_path(remote.root(), &local_file).unwrap()).unwrap(),
            b"replacement"
        );
        let mut changed_remote = remote_file.clone();
        changed_remote["updatedAt"] = json!("9999-01-02T00:00:00.000Z");
        fs::write(
            copy_path(remote.root(), &changed_remote).unwrap(),
            b"remote replacement",
        )
        .unwrap();
        remote.files().upsert_metadata(&changed_remote).unwrap();
        sync_resources(&client, &server.url, "", &local, &HashSet::new(), &mut |_| {}).unwrap();
        assert_eq!(
            fs::read(copy_path(local.root(), &changed_remote).unwrap()).unwrap(),
            b"remote replacement"
        );
        let folder = dir.join("folder");
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("keep.txt"), b"keep").unwrap();
        let directory = local.files().ingest("copy", &folder, None).unwrap();
        assert!(sync_resources(&client, &server.url, "", &local, &HashSet::new(), &mut |_| {})
            .unwrap_err()
            .contains("目录副本尚未同步"));
        assert!(local
            .root()
            .join(field(&directory, "storedPath"))
            .join("keep.txt")
            .is_file());
        drop(server);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn device_bindings_converge_in_both_directions_without_transmitting_link_previews() {
        let dir = std::env::temp_dir().join(format!("tie-resource-device-sync-{}", tie_local::new_page_id()));
        fs::create_dir_all(dir.join("local/pages")).unwrap();
        fs::create_dir_all(dir.join("remote/pages")).unwrap();
        let local = LocalWorkspace::open(&dir.join("local"), None).unwrap();
        let remote = LocalWorkspace::open(&dir.join("remote"), None).unwrap();
        let a = tie_local::identity::DeviceIdentity { id:"dev_a".into(), name:"A".into(), platform:"linux".into() };
        let b = tie_local::identity::DeviceIdentity { id:"dev_b".into(), name:"B".into(), platform:"windows".into() };
        let mut left = json!({ "id":"file_device", "mode":"link", "kind":"directory", "updatedAt":"2026-01-01T00:00:01Z", "preview":"private excerpt" });
        tie_local::bind_file_to_device(&mut left, &a, "/same/source", json!({ "type":"desktop", "desktopPath":"/same/source" }), "2026-01-01T00:00:01Z");
        let mut right = json!({ "id":"file_device", "mode":"link", "kind":"directory", "updatedAt":"2026-01-01T00:00:02Z" });
        tie_local::bind_file_to_device(&mut right, &b, "/same/source", json!({ "type":"desktop", "desktopPath":"/same/source" }), "2026-01-01T00:00:02Z");
        local.files().upsert_metadata(&left).unwrap();
        remote.files().upsert_metadata(&right).unwrap();
        let remote_root = remote.root().to_owned();
        let server = crate::test_http::Server::start(move |request, body| respond(&remote_root, request, body));
        let client = Client::builder().no_proxy().build().unwrap();
        sync_resources(&client, &server.url, "", &local, &HashSet::new(), &mut |_| {}).unwrap();
        let merged = local.files().get("file_device").unwrap().unwrap();
        let upstream = remote.files().get("file_device").unwrap().unwrap();
        assert_eq!(merged["deviceBindings"], upstream["deviceBindings"]);
        assert_eq!(merged["deviceBindings"].as_object().unwrap().len(), 2);
        tie_local::bind_file_to_device(&mut right, &b, "D:\\Source", json!({ "type":"desktop", "desktopPath":"D:\\Source" }), "2026-01-01T00:00:04Z");
        right["updatedAt"] = json!("2026-01-01T00:00:04Z");
        tie_local::bind_file_to_device(&mut left, &a, "/new/source", json!({ "type":"desktop", "desktopPath":"/new/source" }), "2026-01-01T00:00:03Z");
        left["updatedAt"] = json!("2026-01-01T00:00:03Z");
        local.files().upsert_metadata(&left).unwrap();
        remote.files().upsert_metadata(&right).unwrap();
        sync_resources(&client, &server.url, "", &local, &HashSet::new(), &mut |_| {}).unwrap();
        let merged = local.files().get("file_device").unwrap().unwrap();
        assert_eq!(tie_local::file_binding_path(&merged, "dev_a").as_deref(), Some("/new/source"));
        assert_eq!(tie_local::file_binding_path(&merged, "dev_b").as_deref(), Some("D:\\Source"));
        assert_eq!(merged["deviceBindings"], remote.files().get("file_device").unwrap().unwrap()["deviceBindings"]);
        assert!(remote.files().all_metadata().iter().all(|item| item.get("preview").is_none()));
        drop(server);
        fs::remove_dir_all(dir).unwrap();
    }
}
