//! Local file registry under `.tie/files/` (list / get / link|copy ingest).

use crate::links::{build_file_url, build_path_url};
use crate::page::new_page_id;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tie_common::file_meta::{normalize_file_meta, source_path_from_meta};
use tie_common::identity::{load_or_create_device_identity, DeviceIdentity};

const COPY_CHUNK_BYTES: usize = 8 * 1024 * 1024;
const MAX_COPY_DIR_BYTES: u64 = 50 * 1024 * 1024;
const MAX_COPY_DIR_FILES: usize = 200;
const MAX_COPY_DIR_DEPTH: usize = 8;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileIndexEntry {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub kind: String,
    pub mode: String,
    #[serde(default)]
    pub ext: String,
    #[serde(default)]
    pub mime: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileOpenHint {
    pub file_id: String,
    pub title: String,
    pub open_path: String,
    pub exists: bool,
    pub mode: String,
    pub kind: String,
    pub url: String,
    pub hint: String,
    pub device_bindings: Value,
    pub binding_state: String,
    pub current_device_id: Option<String>,
}

fn mtime_iso(meta: &fs::Metadata) -> Option<String> {
    let modified = meta.modified().ok()?;
    let millis = modified.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64;
    Some(crate::api::format_utc_millis_pub(millis))
}

fn is_text_ext(ext: &str) -> bool {
    matches!(
        ext,
        "txt"
            | "md"
            | "markdown"
            | "json"
            | "csv"
            | "tsv"
            | "log"
            | "yml"
            | "yaml"
            | "toml"
            | "xml"
            | "html"
            | "htm"
            | "css"
            | "js"
            | "ts"
            | "tsx"
            | "jsx"
            | "rs"
            | "py"
            | "go"
    )
}

fn read_text_preview(path: &Path, ext: &str, max_chars: usize) -> Option<String> {
    if !is_text_ext(ext) {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    let cleaned: String = raw.chars().filter(|c| *c != '\0').take(max_chars).collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn directory_preview(path: &Path, max_entries: usize) -> Option<String> {
    let mut names = Vec::new();
    let mut truncated = false;
    let entries = fs::read_dir(path).ok()?;
    for entry in entries.flatten() {
        if names.len() >= max_entries {
            truncated = true;
            break;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let is_dir = entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false);
        names.push(if is_dir { format!("{name}/") } else { name });
    }
    if names.is_empty() {
        return Some("(空目录)".to_owned());
    }
    let mut text = names.join("\n");
    if truncated {
        text.push_str("\n…");
    }
    Some(text)
}

fn files_root(workspace: &Path) -> PathBuf {
    workspace.join(".tie").join("files")
}

fn index_path(workspace: &Path) -> PathBuf {
    files_root(workspace).join("index.json")
}

fn meta_path(workspace: &Path, file_id: &str) -> PathBuf {
    files_root(workspace).join(file_id).join("meta.json")
}

fn now_iso() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    crate::api::format_utc_millis_pub(millis)
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn guess_mime(ext: &str, is_dir: bool) -> &'static str {
    if is_dir {
        return "inode/directory";
    }
    match ext {
        "pdf" => "application/pdf",
        "txt" | "log" => "text/plain",
        "md" | "markdown" => "text/markdown",
        "json" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
}

fn sanitize_stored_name(ext: &str) -> String {
    let clean: String = ext
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_lowercase();
    if clean.is_empty() {
        "original.bin".to_owned()
    } else {
        format!("original.{clean}")
    }
}

fn paths_equal(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(left), Ok(right)) => left == right,
        _ => a.to_string_lossy().replace('\\', "/") == b.to_string_lossy().replace('\\', "/"),
    }
}

#[derive(Default)]
struct DirStats {
    size: u64,
    files: usize,
    dirs: usize,
}

fn walk_dir_stats(path: &Path, depth: usize, stats: &mut DirStats) -> Result<(), String> {
    if depth > MAX_COPY_DIR_DEPTH {
        return Err(format!(
            "导入目录不能超过 {MAX_COPY_DIR_DEPTH} 层，请改用登记或缩小范围"
        ));
    }
    for entry in fs::read_dir(path).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let full = entry.path();
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if ft.is_dir() {
            stats.dirs += 1;
            walk_dir_stats(&full, depth + 1, stats)?;
        } else if ft.is_file() {
            stats.files += 1;
            stats.size += fs::metadata(&full).map(|m| m.len()).unwrap_or(0);
        }
        if stats.files > MAX_COPY_DIR_FILES {
            return Err(format!(
                "导入目录不能超过 {MAX_COPY_DIR_FILES} 个文件，请改用登记或缩小范围"
            ));
        }
        if stats.size > MAX_COPY_DIR_BYTES {
            return Err("导入目录不能超过 50 MB，请改用登记或缩小范围".to_owned());
        }
    }
    Ok(())
}

fn assert_copy_limits(path: &Path, is_dir: bool, _size: u64) -> Result<(), String> {
    if !is_dir {
        return Ok(());
    }
    let mut stats = DirStats::default();
    walk_dir_stats(path, 1, &mut stats)?;
    Ok(())
}

fn copy_file_chunked(src: &Path, dest: &Path, progress: &mut impl FnMut(u64, u64)) -> Result<(), String> {
    let total = fs::metadata(src).map_err(|error| error.to_string())?.len();
    let mut input = fs::File::open(src).map_err(|error| error.to_string())?;
    let mut output = fs::File::create(dest).map_err(|error| error.to_string())?;
    let mut buf = vec![0u8; COPY_CHUNK_BYTES];
    let mut loaded = 0u64;
    progress(0, total);
    loop {
        let read = input.read(&mut buf).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        output.write_all(&buf[..read]).map_err(|error| error.to_string())?;
        loaded += read as u64;
        progress(loaded, total);
    }
    Ok(())
}

fn copy_blob_path(workspace: &Path, file_id: &str) -> Result<PathBuf, String> {
    let dir = files_root(workspace).join(file_id);
    let mut found = None;
    for entry in fs::read_dir(&dir).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("original.") && entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
            if found.is_some() {
                return Err("上传目标不唯一".into());
            }
            found = Some(entry.path());
        }
    }
    found.ok_or_else(|| "上传目标不存在".to_string())
}

fn copy_dir_recursive(src: &Path, dest: &Path) -> Result<(), String> {
    fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let from = entry.path();
        let to = dest.join(entry.file_name());
        let ft = entry.file_type().map_err(|e| e.to_string())?;
        if ft.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if ft.is_file() {
            fs::copy(&from, &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn relative_to_workspace(workspace: &Path, path: &Path) -> String {
    path.strip_prefix(workspace)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| path.to_string_lossy().replace('\\', "/"))
}

fn find_existing(
    workspace: &Path,
    abs: &Path,
    mode: &str,
    sha256: Option<&str>,
    device_id: Option<&str>,
) -> Option<Value> {
    for entry in read_index(workspace) {
        let Some(meta) = read_meta(workspace, &entry.id) else {
            continue;
        };
        if meta.get("mode").and_then(Value::as_str) != Some(mode) {
            continue;
        }
        if mode == "link" {
            if device_id.and_then(|id| file_binding_path(&meta, id))
                .is_some_and(|path| paths_equal(Path::new(&path), abs)) {
                return Some(meta);
            }
            continue;
        }
        if let (Some(want), Some(have)) = (
            sha256,
            meta.get("sha256")
                .or_else(|| meta.get("contentHash"))
                .and_then(Value::as_str),
        ) {
            if !have.is_empty() && have == want {
                return Some(meta);
            }
        }
        let locator = source_path_from_meta(&meta);
        if !locator.is_empty() && paths_equal(Path::new(&locator), abs) {
            return Some(meta);
        }
        if mode == "link" {
            let stored = meta.get("storedPath").and_then(Value::as_str).unwrap_or("");
            if !stored.is_empty() && paths_equal(Path::new(stored), abs) {
                return Some(meta);
            }
        }
    }
    None
}

fn enrich_result(meta: Value, source_id: &str, created: bool) -> Value {
    let mut enriched = normalize_file_meta(&meta, Some(source_id));
    if let Value::Object(map) = &mut enriched {
        map.insert("url".into(), json!(resource_url(&meta, source_id)));
        map.insert("created".into(), json!(created));
    }
    enriched
}

fn new_file_id() -> String {
    format!("file_{}", &new_page_id()[3..])
}

fn read_index(workspace: &Path) -> Vec<FileIndexEntry> {
    let path = index_path(workspace);
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<FileIndexEntry>>(&raw).unwrap_or_default()
}

fn write_index(workspace: &Path, entries: &[FileIndexEntry]) -> Result<(), String> {
    let root = files_root(workspace);
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let raw = serde_json::to_string_pretty(entries).map_err(|e| e.to_string())?;
    fs::write(index_path(workspace), format!("{raw}\n")).map_err(|e| e.to_string())
}

fn read_meta(workspace: &Path, file_id: &str) -> Option<Value> {
    let path = meta_path(workspace, file_id);
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_meta(workspace: &Path, meta: &Value) -> Result<(), String> {
    let id = meta
        .get("id")
        .and_then(Value::as_str)
        .ok_or("文件 meta 缺少 id")?;
    let dir = files_root(workspace).join(id);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let raw = serde_json::to_string_pretty(meta).map_err(|e| e.to_string())?;
    fs::write(meta_path(workspace, id), format!("{raw}\n")).map_err(|e| e.to_string())
}

fn upsert_index(workspace: &Path, meta: &Value) -> Result<(), String> {
    let id = meta.get("id").and_then(Value::as_str).unwrap_or("").to_owned();
    let mut entries: Vec<FileIndexEntry> = read_index(workspace)
        .into_iter()
        .filter(|item| item.id != id)
        .collect();
    entries.insert(
        0,
        FileIndexEntry {
            id,
            title: meta
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            kind: meta
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("file")
                .to_owned(),
            mode: meta
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("link")
                .to_owned(),
            ext: meta
                .get("ext")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
            mime: meta
                .get("mime")
                .and_then(Value::as_str)
                .unwrap_or("application/octet-stream")
                .to_owned(),
            size: meta.get("size").and_then(Value::as_u64).unwrap_or(0),
            updated_at: meta
                .get("updatedAt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned(),
        },
    );
    write_index(workspace, &entries)
}

fn resource_url(meta: &Value, source_id: &str) -> String {
    let id = meta.get("id").and_then(Value::as_str).unwrap_or("");
    let mode = meta.get("mode").and_then(Value::as_str).unwrap_or("link");
    if mode == "copy" {
        let stored = meta.get("storedPath").and_then(Value::as_str).unwrap_or("");
        if !stored.is_empty() {
            return build_path_url(stored, source_id);
        }
    }
    build_file_url(id, source_id)
}

fn open_path_for(workspace: &Path, meta: &Value, device_id: Option<&str>) -> String {
    let mode = meta.get("mode").and_then(Value::as_str).unwrap_or("link");
    if mode == "copy" {
        let stored = meta.get("storedPath").and_then(Value::as_str).unwrap_or("");
        return portable_copy_path(workspace, stored).map(|path| path.to_string_lossy().into_owned()).unwrap_or_default();
    }
    device_id.and_then(|id| file_binding_path(meta, id)).unwrap_or_default()
}

pub fn portable_copy_path(workspace: &Path, stored: &str) -> Option<PathBuf> {
    let relative = stored.trim().replace('\\', "/");
    if relative.is_empty() || relative.starts_with('/') || relative.contains('\0')
        || relative.split('/').next().is_some_and(|part| part.contains(':'))
        || relative.split('/').any(|part| part == "..") { return None; }
    if relative.split('/').all(|part| part.is_empty() || part == ".") { return None; }
    Some(workspace.join(relative))
}

pub fn file_binding_path(meta: &Value, device_id: &str) -> Option<String> {
    let binding = meta.get("deviceBindings")?.get(device_id)?;
    if binding.get("deviceId")?.as_str()? != device_id { return None; }
    binding.get("sourcePath")?.as_str().map(str::trim).filter(|path| !path.is_empty()).map(str::to_owned)
}

pub fn file_binding_state(meta: &Value, device_id: Option<&str>) -> &'static str {
    if meta.get("mode").and_then(Value::as_str) == Some("copy") { return "portable"; }
    if device_id.and_then(|id| file_binding_path(meta, id)).is_some() { return "bound"; }
    if meta.get("deviceBindings").and_then(Value::as_object).is_some_and(|bindings| !bindings.is_empty()) {
        "other-device"
    } else { "unbound" }
}

pub fn bind_file_to_device(meta: &mut Value, device: &DeviceIdentity, path: &str, locator: Value, stamp: &str) {
    if !meta.get("deviceBindings").is_some_and(Value::is_object) { meta["deviceBindings"] = json!({}); }
    meta["deviceBindings"][&device.id] = json!({
        "deviceId": device.id, "deviceName": device.name, "platform": device.platform,
        "sourcePath": path, "locator": locator, "boundAt": stamp,
    });
    if let Some(map) = meta.as_object_mut() { map.remove("preview"); }
}

pub fn merge_file_metadata(left: &Value, right: &Value) -> Value {
    let stamp = |value: &Value| value.get("updatedAt").and_then(Value::as_str).unwrap_or("").to_owned();
    let winner = if stamp(left) > stamp(right) { left } else { right };
    let mut merged = normalize_file_meta(winner, None);
    let mut bindings = serde_json::Map::new();
    for input in [left, right] {
        if let Some(items) = input.get("deviceBindings").and_then(Value::as_object) {
            for (id, binding) in items {
                if file_binding_path(input, id).is_none() { continue; }
                let bound_at = |value: &Value| value.get("boundAt").and_then(Value::as_str).unwrap_or("").to_owned();
                let replace = bindings.get(id).is_none_or(|previous| bound_at(binding) > bound_at(previous)
                    || (bound_at(binding) == bound_at(previous) && binding.to_string() > previous.to_string()));
                if replace { bindings.insert(id.clone(), binding.clone()); }
            }
        }
    }
    merged["deviceBindings"] = Value::Object(bindings);
    if merged.get("mode").and_then(Value::as_str) == Some("link") {
        if let Some(map) = merged.as_object_mut() { map.remove("preview"); }
    }
    if let Some(map) = merged.as_object_mut() {
        for field in ["url", "created", "openPath", "exists", "bindingState", "currentDeviceId"] { map.remove(field); }
    }
    merged
}

pub struct FileRegistry<'a> {
    workspace: &'a Path,
    source_id: String,
}

impl<'a> FileRegistry<'a> {
    pub fn new(workspace: &'a Path, source_id: Option<&str>) -> Self {
        Self {
            workspace,
            source_id: source_id.unwrap_or("").trim().to_owned(),
        }
    }

    pub fn all_metadata(&self) -> Vec<Value> {
        read_index(self.workspace)
            .into_iter()
            .filter_map(|entry| read_meta(self.workspace, &entry.id))
            .map(|meta| merge_file_metadata(&Value::Null, &meta))
            .collect()
    }

    pub fn upsert_metadata(&self, meta: &Value) -> Result<(), String> {
        let id = meta.get("id").and_then(Value::as_str).unwrap_or("");
        if !id.starts_with("file_") || !id.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_') {
            return Err("文件资源 id 无效".to_owned());
        }
        let merged = merge_file_metadata(&read_meta(self.workspace, id).unwrap_or(Value::Null), meta);
        write_meta(self.workspace, &merged)?;
        upsert_index(self.workspace, &merged)
    }

    pub fn list(
        &self,
        query: Option<&str>,
        ext: Option<&str>,
        limit: usize,
    ) -> Result<Vec<Value>, String> {
        let q = query.map(str::trim).filter(|s| !s.is_empty()).map(|s| s.to_lowercase());
        let ext_filter = ext
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.trim_start_matches('.').to_lowercase());
        let limit = limit.clamp(1, 200);
        let mut out = Vec::new();
        for entry in read_index(self.workspace) {
            if let Some(ext) = &ext_filter {
                if entry.ext.to_lowercase() != *ext {
                    continue;
                }
            }
            let Some(meta) = read_meta(self.workspace, &entry.id) else {
                continue;
            };
            if let Some(q) = &q {
                let hay = format!(
                    "{} {} {} {}",
                    entry.title,
                    entry.id,
                    entry.ext,
                    source_path_from_meta(&meta)
                )
                .to_lowercase();
                if !hay.contains(q) {
                    continue;
                }
            }
            let mut enriched = normalize_file_meta(&merge_file_metadata(&Value::Null, &meta), Some(self.source_id.as_str()));
            if let Value::Object(map) = &mut enriched {
                map.insert("url".into(), json!(resource_url(&meta, &self.source_id)));
            }
            out.push(enriched);
            if out.len() >= limit {
                break;
            }
        }
        Ok(out)
    }

    pub fn get(&self, file_id: &str) -> Result<Option<Value>, String> {
        let Some(meta) = read_meta(self.workspace, file_id) else {
            return Ok(None);
        };
        let mut enriched = normalize_file_meta(&merge_file_metadata(&Value::Null, &meta), Some(self.source_id.as_str()));
        if let Value::Object(map) = &mut enriched {
            map.insert("url".into(), json!(resource_url(&meta, &self.source_id)));
        }
        Ok(Some(enriched))
    }

    pub fn open_hint(&self, file_id: &str) -> Result<FileOpenHint, String> {
        let meta = read_meta(self.workspace, file_id)
            .ok_or_else(|| format!("文件资源不存在：{file_id}"))?;
        let device = if meta.get("mode").and_then(Value::as_str) == Some("link") {
            Some(load_or_create_device_identity()?)
        } else { None };
        self.open_hint_with_device(file_id, &meta, device.as_ref())
    }

    fn open_hint_with_device(&self, file_id: &str, meta: &Value, device: Option<&DeviceIdentity>) -> Result<FileOpenHint, String> {
        let device_id = device.as_ref().map(|device| device.id.as_str());
        let binding_state = file_binding_state(&meta, device_id);
        let open_path = open_path_for(self.workspace, &meta, device_id);
        let exists = !open_path.is_empty() && Path::new(&open_path).exists();
        let mode = meta
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("link")
            .to_owned();
        let kind = meta
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("file")
            .to_owned();
        let is_directory = kind == "directory"
            || (!open_path.is_empty() && Path::new(&open_path)
                .metadata()
                .map(|m| m.is_dir())
                .unwrap_or(false));
        let hint = if binding_state == "other-device" {
            "资源属于其他设备；请在本机明确绑定路径，其他设备绑定会保留".to_owned()
        } else if binding_state == "unbound" {
            "旧资源尚未绑定设备；请在本机明确绑定路径".to_owned()
        } else if exists {
            if is_directory {
                format!("可用系统文件管理器打开目录：{open_path}")
            } else {
                format!("可用系统默认应用打开：{open_path}")
            }
        } else if mode == "link" {
            format!("路径不可用（找不到已登记文件）：{open_path}")
        } else {
            format!("路径不可用（副本缺失）：{open_path}")
        };
        Ok(FileOpenHint {
            file_id: file_id.to_owned(),
            title: meta
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or(file_id)
                .to_owned(),
            open_path,
            exists,
            mode,
            kind,
            url: resource_url(&meta, &self.source_id),
            hint,
            device_bindings: meta.get("deviceBindings").cloned().unwrap_or_else(|| json!({})),
            binding_state: binding_state.to_owned(),
            current_device_id: device.map(|device| device.id.clone()),
        })
    }

    pub fn ingest_link(&self, path: &Path, title: Option<&str>) -> Result<Value, String> {
        self.ingest("link", path, title)
    }

    /// Register a path as `link` (absolute) or `copy` (workspace-relative under `.tie/files/`).
    pub fn ingest(&self, mode: &str, path: &Path, title: Option<&str>) -> Result<Value, String> {
        self.ingest_reporting(mode, path, title, |_, _| {})
    }

    pub fn ingest_reporting(
        &self,
        mode: &str,
        path: &Path,
        title: Option<&str>,
        mut progress: impl FnMut(u64, u64),
    ) -> Result<Value, String> {
        let mode = match mode {
            "copy" | "link" => mode,
            _ => return Err("mode 必须是 copy 或 link".to_owned()),
        };
        let abs = path
            .canonicalize()
            .map_err(|e| format!("无法访问路径：{e}"))?;
        if !abs.exists() {
            return Err(format!("路径不存在：{}", abs.display()));
        }
        let meta_fs = fs::metadata(&abs).map_err(|e| e.to_string())?;
        let is_dir = meta_fs.is_dir();
        if !is_dir && !meta_fs.is_file() {
            return Err(format!("不是普通文件或目录：{}", abs.display()));
        }
        let file_name = abs
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(if is_dir { "directory" } else { "file" });
        let ext = if is_dir {
            "dir".to_owned()
        } else {
            abs.extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_lowercase()
        };
        let mime = guess_mime(&ext, is_dir);
        let sha256 = if !is_dir && mode == "copy" {
            Some(sha256_file(&abs)?)
        } else {
            None
        };

        let mut dir_stats = DirStats::default();
        if is_dir && mode == "copy" {
            walk_dir_stats(&abs, 1, &mut dir_stats)?;
        }
        if mode == "copy" {
            let size = if is_dir { dir_stats.size } else { meta_fs.len() };
            assert_copy_limits(&abs, is_dir, size)?;
        }

        let device = if mode == "link" { Some(load_or_create_device_identity()?) } else { None };
        if let Some(existing) = find_existing(self.workspace, &abs, mode, sha256.as_deref(), device.as_ref().map(|item| item.id.as_str())) {
            if !is_dir {
                progress(meta_fs.len(), meta_fs.len());
            }
            return Ok(enrich_result(existing, &self.source_id, false));
        }

        let id = new_file_id();
        let stamp = now_iso();
        let abs_str = abs.to_string_lossy().into_owned();
        let mut stored_path = abs_str.clone();
        if mode == "copy" {
            let dir = files_root(self.workspace).join(&id);
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            if is_dir {
                let target = dir.join("original");
                copy_dir_recursive(&abs, &target)?;
                stored_path = relative_to_workspace(self.workspace, &target);
            } else {
                let target = dir.join(sanitize_stored_name(&ext));
                copy_file_chunked(&abs, &target, &mut progress)?;
                stored_path = relative_to_workspace(self.workspace, &target);
            }
        }

        let size = if is_dir {
            dir_stats.size
        } else {
            meta_fs.len()
        };
        let preview = if is_dir {
            // link 大目录不做 preview，避免卡住；copy 已扫过树
            if mode == "copy" {
                directory_preview(&abs, 24)
            } else {
                None
            }
        } else if mode == "copy" {
            read_text_preview(&abs, &ext, 1200)
        } else { None };
        let mut raw = json!({
            "id": id,
            "title": title.map(str::trim).filter(|s| !s.is_empty()).unwrap_or(file_name),
            "kind": if is_dir { "directory" } else { "file" },
            "mode": mode,
            "mime": mime,
            "ext": ext,
            "size": size,
            "sourcePath": abs_str,
            "storedPath": stored_path,
            "createdAt": stamp,
            "updatedAt": stamp,
        });
        if let Some(device) = device {
            let locator = json!({ "type": "desktop", "desktopPath": abs_str, "displayPath": abs_str });
            bind_file_to_device(&mut raw, &device, &abs_str, locator, &stamp);
        }
        if let Some(mtime) = mtime_iso(&meta_fs) {
            raw["mtime"] = json!(mtime);
        }
        if let Some(preview) = preview {
            raw["preview"] = json!(preview);
        }
        if let Some(hash) = sha256 {
            raw["sha256"] = json!(hash);
            raw["contentHash"] = json!(hash);
        }
        if is_dir && mode == "copy" {
            raw["entryCount"] = json!({
                "files": dir_stats.files,
                "dirs": dir_stats.dirs,
            });
        }
        let meta = normalize_file_meta(&raw, Some(self.source_id.as_str()));
        write_meta(self.workspace, &meta)?;
        upsert_index(self.workspace, &meta)?;
        Ok(enrich_result(meta, &self.source_id, true))
    }

    pub fn begin_copy(&self, ext: &str) -> Result<String, String> {
        let id = new_file_id();
        let dir = files_root(self.workspace).join(&id);
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        fs::File::create(dir.join(sanitize_stored_name(ext))).map_err(|error| error.to_string())?;
        Ok(id)
    }

    pub fn append_copy(&self, file_id: &str, offset: u64, data: &[u8]) -> Result<(), String> {
        let path = copy_blob_path(self.workspace, file_id)?;
        let mut file = fs::OpenOptions::new().write(true).open(&path).map_err(|error| error.to_string())?;
        let len = file.metadata().map_err(|error| error.to_string())?.len();
        if offset != len {
            return Err("分片偏移不连续".into());
        }
        file.seek(SeekFrom::Start(offset)).map_err(|error| error.to_string())?;
        file.write_all(data).map_err(|error| error.to_string())
    }

    pub fn finish_copy(&self, file_id: &str, title: &str, source_name: &str) -> Result<Value, String> {
        let path = copy_blob_path(self.workspace, file_id)?;
        let meta_fs = fs::metadata(&path).map_err(|error| error.to_string())?;
        let ext = path.extension().and_then(|item| item.to_str()).unwrap_or("").to_lowercase();
        let hash = sha256_file(&path)?;
        let stamp = now_iso();
        let stored_path = relative_to_workspace(self.workspace, &path);
        let clean_title = title.trim();
        let mut raw = json!({
            "id": file_id,
            "title": if clean_title.is_empty() { source_name } else { clean_title },
            "kind": "file",
            "mode": "copy",
            "mime": guess_mime(&ext, false),
            "ext": ext,
            "size": meta_fs.len(),
            "sourcePath": source_name,
            "storedPath": stored_path,
            "sha256": hash,
            "contentHash": hash,
            "createdAt": stamp,
            "updatedAt": stamp,
        });
        if let Some(mtime) = mtime_iso(&meta_fs) {
            raw["mtime"] = json!(mtime);
        }
        if let Some(preview) = read_text_preview(&path, &ext, 1200) {
            raw["preview"] = json!(preview);
        }
        let meta = normalize_file_meta(&raw, Some(self.source_id.as_str()));
        write_meta(self.workspace, &meta)?;
        upsert_index(self.workspace, &meta)?;
        Ok(enrich_result(meta, &self.source_id, true))
    }
}

impl crate::api::LocalWorkspace {
    pub fn files(&self) -> FileRegistry<'_> {
        FileRegistry::new(self.root(), Some(self.default_source_id()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    #[test]
    fn link_ingest_list_get() {
        let dir = env::temp_dir().join(format!("tie-files-{}", new_file_id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("pages")).unwrap();
        let sample = dir.join("sample.txt");
        fs::write(&sample, b"hello").unwrap();
        let reg = FileRegistry::new(&dir, Some("src_local_0123456789abcdef"));
        let meta = reg.ingest_link(&sample, Some("样例")).unwrap();
        assert!(meta.get("preview").is_none());
        assert_eq!(meta["deviceBindings"].as_object().unwrap().len(), 1);
        assert_eq!(meta.get("created"), Some(&json!(true)));
        let id = meta.get("id").and_then(Value::as_str).unwrap();
        let listed = reg.list(Some("样例"), None, 10).unwrap();
        assert_eq!(listed.len(), 1);
        let got = reg.get(id).unwrap().expect("get");
        assert_eq!(got.get("title").and_then(Value::as_str), Some("样例"));
        let hint = reg.open_hint(id).unwrap();
        assert!(hint.exists);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn copy_ingest_stores_relative_path() {
        let dir = env::temp_dir().join(format!("tie-files-copy-{}", new_file_id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("pages")).unwrap();
        let sample = dir.join("note.md");
        fs::write(&sample, b"# hi\n").unwrap();
        let reg = FileRegistry::new(&dir, Some("src_local_0123456789abcdef"));
        let meta = reg.ingest("copy", &sample, Some("副本")).unwrap();
        assert_eq!(meta.get("created"), Some(&json!(true)));
        assert_eq!(meta.get("mode").and_then(Value::as_str), Some("copy"));
        let stored = meta.get("storedPath").and_then(Value::as_str).unwrap();
        assert!(stored.starts_with(".tie/files/"));
        assert!(dir.join(stored).is_file());
        let url = meta.get("url").and_then(Value::as_str).unwrap();
        assert!(url.starts_with("tie://path/"));
        assert!(meta.get("preview").and_then(Value::as_str).is_some());
        assert!(meta.get("mtime").and_then(Value::as_str).is_some());
        let again = reg.ingest("copy", &sample, None).unwrap();
        assert_eq!(again.get("created"), Some(&json!(false)));
        let id = meta.get("id").and_then(Value::as_str).unwrap();
        let hint = reg.open_hint(id).unwrap();
        assert!(hint.exists);
        assert!(hint.hint.contains("打开"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_path_binding_never_guesses_same_path_on_another_device_and_preserves_rebindings() {
        let dir = env::temp_dir().join(format!("tie-files-devices-{}", new_file_id()));
        fs::create_dir_all(&dir).unwrap();
        let same_path = dir.join("source");
        let rebound_path = dir.join("source-b");
        fs::create_dir_all(&same_path).unwrap();
        fs::create_dir_all(&rebound_path).unwrap();
        let a = DeviceIdentity { id: "dev_a".into(), name: "A".into(), platform: "linux".into() };
        let b = DeviceIdentity { id: "dev_b".into(), name: "B".into(), platform: "linux".into() };
        let reg = FileRegistry::new(&dir, Some("src_local_0123456789abcdef"));
        let mut legacy = json!({ "id":"file_device", "mode":"link", "kind":"directory", "sourcePath":same_path,
            "storedPath":same_path, "updatedAt":"2026-01-01T00:00:00Z", "preview":"must not synchronize" });
        let hint = reg.open_hint_with_device("file_device", &legacy, Some(&a)).unwrap();
        assert_eq!(hint.binding_state, "unbound");
        assert!(!hint.exists);
        assert!(hint.open_path.is_empty());
        bind_file_to_device(&mut legacy, &a, same_path.to_str().unwrap(), json!({ "type":"desktop", "desktopPath":same_path }), "2026-01-01T00:00:01Z");
        reg.upsert_metadata(&legacy).unwrap();
        let hint = reg.open_hint_with_device("file_device", &legacy, Some(&b)).unwrap();
        assert_eq!(hint.binding_state, "other-device");
        assert!(!hint.exists);
        assert!(hint.open_path.is_empty());
        let mut b_only = json!({ "id":"file_device", "mode":"link", "kind":"directory", "updatedAt":"2026-01-01T00:00:02Z" });
        bind_file_to_device(&mut b_only, &b, same_path.to_str().unwrap(), json!({ "type":"desktop", "desktopPath":same_path }), "2026-01-01T00:00:02Z");
        reg.upsert_metadata(&b_only).unwrap();
        let mut merged = reg.get("file_device").unwrap().unwrap();
        assert!(reg.open_hint_with_device("file_device", &merged, Some(&a)).unwrap().exists);
        assert!(reg.open_hint_with_device("file_device", &merged, Some(&b)).unwrap().exists);
        bind_file_to_device(&mut merged, &b, rebound_path.to_str().unwrap(), json!({ "type":"desktop", "desktopPath":rebound_path }), "2026-01-01T00:00:03Z");
        merged["updatedAt"] = json!("2026-01-01T00:00:03Z");
        reg.upsert_metadata(&merged).unwrap();
        reg.upsert_metadata(&legacy).unwrap();
        let saved = reg.get("file_device").unwrap().unwrap();
        assert_eq!(saved["deviceBindings"].as_object().unwrap().len(), 2);
        assert_eq!(reg.open_hint_with_device("file_device", &saved, Some(&a)).unwrap().open_path, same_path.to_str().unwrap());
        assert_eq!(reg.open_hint_with_device("file_device", &saved, Some(&b)).unwrap().open_path, rebound_path.to_str().unwrap());
        assert!(saved.get("preview").is_none());
        assert_eq!(merge_file_metadata(&legacy, &b_only), merge_file_metadata(&b_only, &legacy));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn copies_reject_external_and_parent_paths_but_keep_legacy_workspace_relative_locations() {
        let dir = env::temp_dir().join(format!("tie-files-copy-path-{}", new_file_id()));
        fs::create_dir_all(dir.join("legacy")).unwrap();
        fs::write(dir.join("legacy/manual.txt"), "copy").unwrap();
        let reg = FileRegistry::new(&dir, None);
        for invalid in ["/etc/passwd", "../source", "safe/../../source", "C:\\source.txt", "C:source.txt", "\\\\server\\share\\source", "content://provider/document"] {
            let meta = json!({ "id":"file_copy", "mode":"copy", "storedPath":invalid });
            let hint = reg.open_hint_with_device("file_copy", &meta, None).unwrap();
            assert!(hint.open_path.is_empty(), "{invalid}");
            assert!(!hint.exists, "{invalid}");
        }
        let valid = json!({ "id":"file_copy", "mode":"copy", "storedPath":"legacy/manual.txt" });
        let hint = reg.open_hint_with_device("file_copy", &valid, None).unwrap();
        assert!(hint.exists);
        assert_eq!(Path::new(&hint.open_path), dir.join("legacy/manual.txt"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn file_copy_reports_progress_without_a_size_cap() {
        let dir = env::temp_dir().join(format!("tie-files-progress-{}", new_file_id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let sample = dir.join("big.bin");
        fs::write(&sample, vec![9u8; 20]).unwrap();
        let reg = FileRegistry::new(&dir, Some("src_local_0123456789abcdef"));
        assert!(assert_copy_limits(&sample, false, 51 * 1024 * 1024).is_ok());
        let mut seen = Vec::new();
        let meta = reg.ingest_reporting("copy", &sample, Some("大文件"), |loaded, total| {
            seen.push((loaded, total));
        }).unwrap();
        assert_eq!(seen.first(), Some(&(0, 20)));
        assert_eq!(seen.last(), Some(&(20, 20)));
        assert!(seen.iter().all(|(_, total)| *total == 20));
        assert_eq!(meta["size"].as_u64(), Some(20));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn append_copy_rejects_a_gap_and_finish_registers_the_bytes() {
        let dir = env::temp_dir().join(format!("tie-files-chunks-{}", new_file_id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let reg = FileRegistry::new(&dir, Some("src_local_0123456789abcdef"));
        let id = reg.begin_copy("txt").unwrap();
        reg.append_copy(&id, 0, b"ab").unwrap();
        assert!(reg.append_copy(&id, 0, b"x").is_err());
        reg.append_copy(&id, 2, b"c").unwrap();
        let meta = reg.finish_copy(&id, "笔记", "笔记.txt").unwrap();
        assert_eq!(meta["size"].as_u64(), Some(3));
        let stored = meta["storedPath"].as_str().unwrap();
        assert_eq!(fs::read(dir.join(stored)).unwrap(), b"abc");
        let _ = fs::remove_dir_all(&dir);
    }
}
