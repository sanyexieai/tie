//! A disposable, device-local companion to the Tantivy manifest.
use super::{embedding::Model, hnsw::Graph, index::Store, text};
use crate::api::PageSummary;
use crate::knowledge::{classify, Risk};
use crate::page::is_encrypted_markdown;
use rusqlite::{params, Connection, OptionalExtension, Result};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    time::{Duration, Instant},
};
use tie_common::Page;

const FILE: &str = "tie-hnsw-v1.sqlite";
const WINDOW: usize = 160;
const STEP: usize = 128;
pub(super) type Matches = HashMap<String, (f32, usize)>;

fn open(dir: &Path) -> Result<Connection> {
    let db = Connection::open(dir.join(FILE))?;
    db.busy_timeout(Duration::from_millis(100))?;
    db.execute_batch(
        "PRAGMA foreign_keys=ON;
        PRAGMA trusted_schema=OFF;
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS revision(model TEXT NOT NULL,stamp TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pages(page TEXT PRIMARY KEY,stamp TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS nodes(
            id INTEGER PRIMARY KEY,page TEXT NOT NULL REFERENCES pages(page),
            offset INTEGER NOT NULL,level INTEGER NOT NULL CHECK(level BETWEEN 0 AND 12),
            vector BLOB NOT NULL,UNIQUE(page,offset));
        CREATE INDEX IF NOT EXISTS entry ON nodes(level DESC,id);
        CREATE TABLE IF NOT EXISTS edges(
            src INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
            layer INTEGER NOT NULL,dst INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
            PRIMARY KEY(src,layer,dst)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS incoming ON edges(dst);",
    )?;
    Ok(db)
}

// For HTTP workers the parent imposes a 20s timeout. Commit a prefix of
// complete pages when the build budget expires and resume from their stamps.
// Never rank an incomplete graph against the current full-text revision.
fn refresh(
    db: &Connection,
    store: &Store,
    model: &Model,
    load: &dyn Fn(&str) -> Option<Page>,
    deadline: Option<Instant>,
) -> Result<bool> {
    let revision = db
        .query_row("SELECT model,stamp FROM revision", [], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .optional()?;
    let stamp = store.manifest.opstamp.to_string();
    if let Some((_, previous)) = revision.filter(|(key, _)| *key == model.key) {
        if previous == stamp {
            return Ok(true);
        }
    } else {
        db.execute_batch("DELETE FROM edges;DELETE FROM nodes;DELETE FROM pages;")?;
    }
    let mut old = db
        .prepare("SELECT page,stamp FROM pages")?
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<Result<HashMap<_, _>>>()?;
    let mut graph = Graph::new(db, model.dim);
    let mut seen = HashSet::new();
    let mut changed = Vec::new();
    for (path, e) in &store.manifest.entries {
        if e.id.is_empty() || !seen.insert(&e.id) || e.deleted_at.is_some() || e.encrypted {
            continue;
        }
        let stamp = serde_json::to_string(&(path, &e.md, &e.meta)).unwrap();
        if old.get(&e.id) == Some(&stamp) {
            old.remove(&e.id);
        } else {
            changed.push((&e.id, stamp));
        }
    }
    let mut removed = old.keys().collect::<Vec<_>>();
    removed.sort();
    for id in removed {
        graph.remove(id)?;
        db.execute("DELETE FROM pages WHERE page=?", [id])?;
    }
    let mut complete = true;
    for (ordinal, (id, stamp)) in changed.into_iter().enumerate() {
        if ordinal > 0 && deadline.is_some_and(|end| Instant::now() >= end) {
            complete = false;
            break;
        }
        let page = load(id)
            .filter(|p| p.id == *id && p.deleted_at.is_none() && !is_encrypted_markdown(&p.markdown))
            .ok_or(rusqlite::Error::InvalidQuery)?;
        db.execute("INSERT INTO pages VALUES(?,?)", params![id, stamp])?;
        let title = format!("{} {}", page.title, page.tags.join(" "));
        if classify(&title) == Risk::Credential || classify(&page.markdown) == Risk::Credential {
            continue;
        }
        let chars: Vec<char> = text::page_text(&page.markdown).preview.chars().collect();
        let mut offset = 0;
        loop {
            let end = (offset + WINDOW).min(chars.len());
            let mut input = title.clone();
            input.push(' ');
            input.extend(&chars[offset..end]);
            if let Some(v) = model.embed(&input) {
                graph.insert(id, offset, v)?;
            }
            if end == chars.len() {
                break;
            }
            offset += STEP;
        }
    }
    db.execute("DELETE FROM revision", [])?;
    db.execute(
        "INSERT INTO revision VALUES(?,?)",
        params![model.key, if complete { stamp.as_str() } else { "pending" }],
    )?;
    Ok(complete)
}

pub(super) fn search(
    store: &Store,
    load: &dyn Fn(&str) -> Option<Page>,
    query: &str,
    allowed: Option<&HashSet<&str>>,
    limit: usize,
) -> Result<Matches> {
    let Some(model) = Model::configured() else { return Ok(Matches::new()) };
    let mut db = open(&store.dir)?;
    let tx = db.transaction()?;
    let deadline = (!query.is_empty() && std::env::var("TIE_MCP_VIA").as_deref() == Ok("http"))
        .then(|| Instant::now() + Duration::from_secs(8));
    let complete = refresh(&tx, store, &model, load, deadline)?;
    // Avoid publishing graph updates for a concurrently superseded manifest.
    if store.index.load_metas().map(|m| m.opstamp).ok() != Some(store.manifest.opstamp) {
        return Err(rusqlite::Error::InvalidQuery);
    }
    tx.commit()?;
    if !complete || query.is_empty() || classify(query) == Risk::Credential {
        return Ok(Matches::new());
    }
    let Some(q) = model.embed(query) else { return Ok(Matches::new()) };
    let tx = db.transaction()?;
    tx.query_row(
        "SELECT 1 FROM revision WHERE model=? AND stamp=?",
        params![model.key, store.manifest.opstamp.to_string()],
        |_| Ok(()),
    )?;
    Graph::new(&tx, model.dim).nearest(&q, allowed, model.threshold(), limit)
}

/// Combine ranks rather than comparing BM25 units to cosine similarity.
/// Only semantic-only hits need a chunk offset for snippet extraction.
pub(super) fn fuse<'a>(
    ranked: &mut Vec<(f32, &'a PageSummary)>,
    matches: Matches,
    by_id: &'a HashMap<String, PageSummary>,
    text: &str,
    in_scope: impl Fn(&PageSummary) -> bool,
) -> HashMap<String, usize> {
    let mut offsets = HashMap::new();
    let mut fusion = HashMap::new();
    for (i, (_, summary)) in ranked.iter().enumerate() {
        let exact = super::tokenizer::normalize(&summary.title) == text;
        fusion.insert(summary.id.as_str(), 1.15 / (20.0 + i as f32) + if exact { 1.0 } else { 0.0 });
    }
    let mut semantic: Vec<_> = matches.into_iter().collect();
    semantic.sort_by(|(id_a, (score_a, _)), (id_b, (score_b, _))| score_b.total_cmp(score_a).then(id_a.cmp(id_b)));
    for (i, (id, (similarity, offset))) in semantic.into_iter().enumerate() {
        let Some(summary) = by_id.get(&id).filter(|s| in_scope(s)) else { continue };
        if !fusion.contains_key(id.as_str()) {
            offsets.insert(id, offset);
        }
        *fusion.entry(summary.id.as_str()).or_default() += (0.8 + 0.2 * similarity) / (20.0 + i as f32);
    }
    *ranked = fusion.into_iter().map(|(id, score)| (100.0 * score, &by_id[id])).collect();
    ranked.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.id.cmp(&b.1.id)));
    offsets
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorStatus {
    pub model: String,
    pub dimensions: usize,
    pub ready: bool,
    pub pages: usize,
    pub chunks: usize,
}

pub(super) fn status(store: &Store) -> Option<VectorStatus> {
    let model = Model::configured()?;
    let mut status =
        VectorStatus { model: model.key.clone(), dimensions: model.dim, ready: false, pages: 0, chunks: 0 };
    if let Ok(db) = Connection::open_with_flags(store.dir.join(FILE), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) {
        if let Ok((key, stamp, pages, chunks)) = db.query_row(
            "SELECT model,stamp,(SELECT count(DISTINCT page) FROM nodes),(SELECT count(*) FROM nodes) FROM revision",
            [],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, u32>(2)? as usize,
                    r.get::<_, u32>(3)? as usize,
                ))
            },
        ) {
            status.ready = key == model.key && stamp == store.manifest.opstamp.to_string() && !store.manifest.stale;
            status.pages = pages;
            status.chunks = chunks;
        }
    }
    Some(status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn interrupted_warmup_resumes_only_unfinished_pages() {
        use crate::{LocalWorkspace, WritePageInput};
        let root = std::env::temp_dir().join(crate::new_page_id());
        let ws = LocalWorkspace::init(&root, "src_warm").unwrap();
        for title in ["First", "Second", "Third"] {
            ws.write_page(WritePageInput {
                title: Some(title.into()),
                markdown: Some("database backup".into()),
                ..Default::default()
            })
            .unwrap();
        }
        let mut store = super::super::index::open_store(&root).unwrap();
        super::super::index::refresh(&mut store, &root, ws.default_source_id()).unwrap();
        let db = open(&store.dir).unwrap();
        let model = Model::configured().unwrap();
        let reads = std::cell::RefCell::new(HashSet::new());
        let load = |id: &str| {
            assert!(reads.borrow_mut().insert(id.to_owned()));
            ws.get_by_id(id).unwrap()
        };
        assert!(!refresh(&db, &store, &model, &load, Some(Instant::now())).unwrap());
        assert!(!status(&store).unwrap().ready);
        assert_eq!(reads.borrow().len(), 1);
        assert!(refresh(&db, &store, &model, &load, None).unwrap());
        assert_eq!(reads.borrow().len(), 3);
        assert!(status(&store).unwrap().ready);
        drop(db);
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn multilayer_recall_after_deletes_and_reopen() {
        let root = std::env::temp_dir().join(crate::new_page_id());
        std::fs::create_dir(&root).unwrap();
        let vector = |i: usize| {
            let mut v = Sha256::digest(i.to_le_bytes()).into_iter().map(|b| b as f32 - 127.).collect::<Vec<_>>();
            super::super::embedding::unit(&mut v);
            v
        };
        {
            let mut db = open(&root).unwrap();
            let tx = db.transaction().unwrap();
            let mut graph = Graph::new(&tx, 32);
            for i in 0..256 {
                let page = format!("pg_{i}");
                tx.execute("INSERT INTO pages VALUES(?, '')", [&page]).unwrap();
                graph.insert(&page, 0, vector(i)).unwrap();
            }
            for i in (0..256).step_by(4) {
                graph.remove(&format!("pg_{i}")).unwrap();
            }
            tx.commit().unwrap();
        }
        let db = open(&root).unwrap();
        let top: i64 = db.query_row("SELECT max(level) FROM nodes", [], |r| r.get(0)).unwrap();
        assert!(top > 0);
        assert!(!db.prepare("PRAGMA foreign_key_check").unwrap().exists([]).unwrap());
        let mut graph = Graph::new(&db, 32);
        let mut count = 0;
        for i in (1..256).step_by(4) {
            let hits = graph.nearest(&vector(i), None, 0.999, 1).unwrap();
            if hits.contains_key(&format!("pg_{i}")) {
                count += 1
            }
        }
        assert!(count >= 62, "self recall {count}/64");
        assert!(graph.nearest(&vector(4), None, 0.999, 1).unwrap().is_empty());
        let scope = HashSet::from(["pg_5"]);
        assert_eq!(graph.nearest(&vector(5), Some(&scope), 0.9, 1).unwrap().len(), 1);
        drop(db);
        let _ = std::fs::remove_dir_all(root);
    }
}
