//! On-disk index under `.tie/search-index/`: schema, manifest, incremental refresh.

use super::rank::Fields;
use super::text::page_text;
use super::tokenizer::{normalize, TieTokenizer, TOKENIZER};
use crate::page::{is_encrypted_markdown, meta_id_and_file, open_or_adopt_with_meta_index, open_with_known_meta, PageMetaIndex};
use crate::paths::page_meta_path;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};
use tantivy::schema::{IndexRecordOption, Schema, TextFieldIndexing, TextOptions, STORED, STRING};
use tantivy::tokenizer::TextAnalyzer;
use tantivy::{Index, IndexWriter, TantivyDocument, TantivyError, Term};
use tie_common::Page;

pub(crate) const INDEX_DIR: &str = ".tie/search-index";
pub(crate) const SCHEMA_VERSION: u32 = 1;
const VERSION_FILE: &str = "tie-schema-version";
const MANIFEST_FILE: &str = "tie-manifest.json";
const WRITER_MEMORY: usize = 32_000_000;
const RAM_WRITER_MEMORY: usize = 20_000_000;
const LOCK_ATTEMPTS: u32 = 40;
const LOCK_WAIT: Duration = Duration::from_millis(50);

pub(crate) fn schema() -> (Schema, Fields) {
    let mut builder = Schema::builder();
    let text = TextOptions::default().set_indexing_options(
        TextFieldIndexing::default()
            .set_tokenizer(TOKENIZER)
            .set_index_option(IndexRecordOption::WithFreqsAndPositions),
    );
    let fields = Fields {
        path: builder.add_text_field("path", STRING | STORED),
        id: builder.add_text_field("id", STRING | STORED),
        tag: builder.add_text_field("tag", STRING),
        deleted: builder.add_text_field("deleted", STRING),
        title: builder.add_text_field("title", text.clone()),
        tags: builder.add_text_field("tags", text.clone()),
        headings: builder.add_text_field("headings", text.clone()),
        body: builder.add_text_field("body", text),
    };
    (builder.build(), fields)
}

fn register(index: &Index) {
    index.tokenizers().register(TOKENIZER, TextAnalyzer::from(TieTokenizer));
}

pub(crate) fn document(fields: &Fields, key: &str, page: &Page) -> TantivyDocument {
    let mut doc = TantivyDocument::default();
    doc.add_text(fields.path, key);
    doc.add_text(fields.id, &page.id);
    for tag in &page.tags {
        doc.add_text(fields.tag, normalize(tag));
    }
    doc.add_text(fields.deleted, if page.deleted_at.is_some() { "1" } else { "0" });
    doc.add_text(fields.title, &page.title);
    doc.add_text(fields.tags, page.tags.join(" "));
    if !is_encrypted_markdown(&page.markdown) {
        let text = page_text(&page.markdown);
        doc.add_text(fields.headings, text.headings);
        doc.add_text(fields.body, text.body);
    }
    doc
}

pub(crate) fn ram_index(pages: &[Page]) -> Result<(Index, Fields), String> {
    let (schema, fields) = schema();
    let index = Index::create_in_ram(schema);
    register(&index);
    let mut writer: IndexWriter = index.writer_with_num_threads(1, RAM_WRITER_MEMORY).map_err(err)?;
    for page in pages {
        writer.add_document(document(&fields, &page.id, page)).map_err(err)?;
    }
    writer.commit().map_err(err)?;
    Ok((index, fields))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    /// Empty when the file could not be read; it is retried once its stamp changes.
    pub id: String,
    pub md: String,
    #[serde(default)]
    pub meta: Option<String>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub deleted_at: Option<String>,
    #[serde(default)]
    pub encrypted: bool,
}

/// A `.tie/meta` file that is not the winning sidecar of any indexed page
/// (duplicate, orphan, or shadowed by a Tie document's own header).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct Ignored {
    pub meta: String,
    pub target: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub(crate) struct Manifest {
    pub version: u32,
    pub opstamp: u64,
    pub entries: BTreeMap<String, Entry>,
    #[serde(default)]
    pub ignored: BTreeMap<String, Ignored>,
    /// Index content does not match these entries; rebuild everything on next write.
    #[serde(skip)]
    pub stale: bool,
}

pub(crate) struct Store {
    pub dir: PathBuf,
    pub index: Index,
    pub fields: Fields,
    pub manifest: Manifest,
}

fn err(error: impl std::fmt::Display) -> String {
    format!("搜索索引：{error}")
}

pub(crate) fn index_dir(root: &Path) -> PathBuf {
    root.join(INDEX_DIR)
}

pub(crate) fn open_store(root: &Path) -> Result<Store, String> {
    let dir = index_dir(root);
    if let Ok(store) = try_open(&dir) {
        return Ok(store);
    }
    // Another process may be creating the index right now.
    std::thread::sleep(Duration::from_millis(100));
    if let Ok(store) = try_open(&dir) {
        return Ok(store);
    }
    let _ = fs::remove_dir_all(&dir);
    try_open(&dir)
}

fn try_open(dir: &Path) -> Result<Store, String> {
    let (schema, fields) = schema();
    let version = SCHEMA_VERSION.to_string();
    let version_ok = fs::read_to_string(dir.join(VERSION_FILE)).is_ok_and(|text| text.trim() == version);
    if !version_ok && dir.exists() {
        fs::remove_dir_all(dir).map_err(err)?;
    }
    if !version_ok {
        fs::create_dir_all(dir).map_err(err)?;
        fs::write(dir.join(".gitignore"), "*\n").map_err(err)?;
        fs::write(dir.join(VERSION_FILE), &version).map_err(err)?;
    }
    let index = match Index::open_in_dir(dir) {
        Ok(index) => index,
        Err(_) => match Index::create_in_dir(dir, schema.clone()) {
            Ok(index) => index,
            Err(_) => Index::open_in_dir(dir).map_err(err)?,
        },
    };
    if index.schema() != schema {
        return Err(err("结构不符"));
    }
    register(&index);
    let manifest = load_manifest(dir, &index);
    Ok(Store { dir: dir.to_owned(), index, fields, manifest })
}

fn load_manifest(dir: &Path, index: &Index) -> Manifest {
    let opstamp = index.load_metas().map(|metas| metas.opstamp).ok();
    let parsed = fs::read_to_string(dir.join(MANIFEST_FILE))
        .ok()
        .and_then(|text| serde_json::from_str::<Manifest>(&text).ok());
    match parsed {
        Some(manifest) if manifest.version == SCHEMA_VERSION && Some(manifest.opstamp) == opstamp => manifest,
        _ => Manifest { version: SCHEMA_VERSION, opstamp: opstamp.unwrap_or(0), stale: true, ..Default::default() },
    }
}

fn save_manifest(dir: &Path, manifest: &Manifest) -> Result<(), String> {
    let path = dir.join(MANIFEST_FILE);
    let pending = dir.join(format!("{MANIFEST_FILE}.tmp"));
    fs::write(&pending, serde_json::to_vec(manifest).map_err(err)?).map_err(err)?;
    fs::rename(pending, path).map_err(err)
}

fn stamp(metadata: &fs::Metadata) -> String {
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |duration| duration.as_nanos());
    format!("{}:{modified}", metadata.len())
}

pub(crate) struct Disk {
    pub md: BTreeMap<String, (PathBuf, String)>,
    pub meta: HashMap<String, String>,
    /// `read_dir` order, which decides the winner among duplicate sidecars.
    pub meta_order: Vec<String>,
}

pub(crate) fn scan(root: &Path) -> Result<Disk, String> {
    let mut md = BTreeMap::new();
    for entry in fs::read_dir(root.join("pages")).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("md") {
            continue;
        }
        let metadata = match entry.file_type() {
            Ok(kind) if kind.is_symlink() => fs::metadata(&path),
            _ => entry.metadata(),
        };
        let Ok(metadata) = metadata else { continue };
        if !metadata.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        md.insert(format!("pages/{name}"), (path, stamp(&metadata)));
    }
    let mut meta = HashMap::new();
    let mut meta_order = Vec::new();
    if let Ok(entries) = fs::read_dir(root.join(".tie").join("meta")) {
        for entry in entries.flatten() {
            if let Ok(metadata) = entry.metadata() {
                if metadata.is_file() {
                    let id = entry.file_name().to_string_lossy().into_owned();
                    meta.insert(id.clone(), stamp(&metadata));
                    meta_order.push(id);
                }
            }
        }
    }
    Ok(Disk { md, meta, meta_order })
}

#[derive(Default)]
pub(crate) struct Pending {
    /// Workspace-relative file and the id of its only sidecar, if exactly one points at it.
    pub changed: Vec<(String, Option<String>)>,
    pub removed: Vec<String>,
    /// Page file each sidecar points at.
    pub targets: HashMap<String, Option<String>>,
}

impl Pending {
    pub fn is_empty(&self) -> bool {
        self.changed.is_empty() && self.removed.is_empty()
    }
}

fn find_key<'a>(disk: &'a Disk, file: &str) -> Option<&'a String> {
    let file = file.trim().replace('\\', "/");
    disk.md.get_key_value(&file).map(|(key, _)| key).or_else(|| {
        let lower = file.to_lowercase();
        disk.md.keys().find(|key| key.to_lowercase() == lower)
    })
}

pub(crate) fn diff(root: &Path, manifest: &Manifest, disk: &Disk) -> Pending {
    let mut by_id: HashMap<&str, (&String, &Entry)> = HashMap::new();
    for (key, entry) in &manifest.entries {
        if !entry.id.is_empty() {
            by_id.entry(entry.id.as_str()).or_insert((key, entry));
        }
    }
    let mut targets: HashMap<String, Option<String>> = HashMap::new();
    let mut touched: HashSet<String> = HashSet::new();
    for id in &disk.meta_order {
        let stamp = &disk.meta[id];
        let indexed = by_id.get(id.as_str());
        if let Some((key, entry)) = indexed {
            if entry.meta.as_ref() == Some(stamp) {
                targets.insert(id.clone(), Some((*key).clone()));
                continue;
            }
        }
        if let Some(ignored) = manifest.ignored.get(id) {
            if &ignored.meta == stamp && indexed.is_none() {
                targets.insert(id.clone(), ignored.target.clone());
                continue;
            }
        }
        let target = fs::read_to_string(page_meta_path(root, id))
            .ok()
            .and_then(|text| meta_id_and_file(&text))
            .and_then(|(_, file)| find_key(disk, &file).cloned());
        if let Some((key, _)) = indexed {
            touched.insert((*key).clone());
        }
        touched.extend(target.clone());
        targets.insert(id.clone(), target);
    }
    for (key, entry) in &manifest.entries {
        if entry.meta.is_some() && !disk.meta.contains_key(&entry.id) {
            touched.insert(key.clone());
        }
    }
    let mut pointers: HashMap<&str, Vec<&str>> = HashMap::new();
    for id in &disk.meta_order {
        if let Some(Some(target)) = targets.get(id) {
            pointers.entry(target.as_str()).or_default().push(id.as_str());
        }
    }
    let mut pending = Pending::default();
    for (key, (_, md)) in &disk.md {
        let changed = manifest.entries.get(key).is_none_or(|entry| &entry.md != md) || touched.contains(key);
        if changed {
            let id = match pointers.get(key.as_str()).map(Vec::as_slice) {
                Some([only]) => Some((*only).to_owned()),
                _ => None,
            };
            pending.changed.push((key.clone(), id));
        }
    }
    pending.removed = manifest.entries.keys().filter(|key| !disk.md.contains_key(*key)).cloned().collect();
    pending.targets = targets;
    pending
}

fn acquire_writer(index: &Index) -> Option<IndexWriter> {
    for _ in 0..LOCK_ATTEMPTS {
        match index.writer_with_num_threads(1, WRITER_MEMORY) {
            Ok(writer) => return Some(writer),
            Err(TantivyError::LockFailure(..)) => std::thread::sleep(LOCK_WAIT),
            Err(_) => return None,
        }
    }
    None
}

fn entry_for(page: &Page, md: &str, meta: Option<String>) -> Entry {
    Entry {
        id: page.id.clone(),
        md: md.to_owned(),
        meta,
        title: page.title.clone(),
        parent_id: page.parent_id.clone(),
        tags: page.tags.clone(),
        updated_at: page.updated_at.clone(),
        deleted_at: page.deleted_at.clone(),
        encrypted: is_encrypted_markdown(&page.markdown),
    }
}

/// Bring the index up to date with the workspace. `Ok(false)`: the write lock
/// stayed busy and the index may lag behind the files.
pub(crate) fn refresh(store: &mut Store, root: &Path, source_id: &str) -> Result<bool, String> {
    let pending = diff(root, &store.manifest, &scan(root)?);
    if pending.is_empty() && !store.manifest.stale {
        return Ok(true);
    }
    let Some(mut writer) = acquire_writer(&store.index) else {
        return Ok(false);
    };
    // Another process may have committed while we waited for the lock.
    store.manifest = load_manifest(&store.dir, &store.index);
    let disk = scan(root)?;
    let pending = diff(root, &store.manifest, &disk);
    if store.manifest.stale {
        writer.delete_all_documents().map_err(err)?;
    } else if pending.is_empty() {
        return Ok(true);
    }
    let fields = store.fields;
    let entries = &mut store.manifest.entries;
    for key in &pending.removed {
        writer.delete_term(Term::from_field_text(fields.path, key));
        entries.remove(key);
    }
    let mut meta_index: Option<PageMetaIndex> = None;
    for (key, id) in &pending.changed {
        writer.delete_term(Term::from_field_text(fields.path, key));
        let (path, md) = &disk.md[key];
        let page = open_with_known_meta(root, path, id.as_deref(), source_id)
            .or_else(|| {
                let index = meta_index.get_or_insert_with(|| PageMetaIndex::load(root));
                open_or_adopt_with_meta_index(root, path, source_id, Some(index)).ok()
            });
        let entry = match page {
            Some(page) => {
                writer.add_document(document(&fields, key, &page)).map_err(err)?;
                let meta = fs::metadata(page_meta_path(root, &page.id)).ok().filter(fs::Metadata::is_file).map(|metadata| stamp(&metadata));
                entry_for(&page, md, meta)
            }
            None => Entry { md: md.clone(), ..Default::default() },
        };
        entries.insert(key.clone(), entry);
    }
    let indexed: HashSet<&str> = entries.values().map(|entry| entry.id.as_str()).collect();
    store.manifest.ignored = disk
        .meta
        .iter()
        .filter(|(id, _)| !indexed.contains(id.as_str()))
        .map(|(id, meta)| {
            let target = pending.targets.get(id).cloned().flatten();
            (id.clone(), Ignored { meta: meta.clone(), target })
        })
        .collect();
    writer.commit().map_err(err)?;
    writer.wait_merging_threads().map_err(err)?;
    store.manifest.opstamp = store.index.load_metas().map_err(err)?.opstamp;
    store.manifest.stale = false;
    save_manifest(&store.dir, &store.manifest)?;
    Ok(true)
}

pub(crate) fn pending_count(store: &Store, root: &Path) -> Result<usize, String> {
    if store.manifest.stale {
        return Ok(scan(root)?.md.len());
    }
    let pending = diff(root, &store.manifest, &scan(root)?);
    Ok(pending.changed.len() + pending.removed.len())
}
