//! Hybrid search over a local workspace (CLI / MCP / desktop). See `docs/search.md`.

mod embedding;
mod hnsw;
mod semantic;
mod index;
mod query;
mod rank;
mod text;
mod tokenizer;

use crate::api::{LocalWorkspace, PageSummary, SearchHit};
use crate::encryption::decrypt_markdown;
use crate::page::{is_encrypted_markdown, open_with_known_meta};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use tantivy::collector::TopDocs;
use tantivy::query::{Query, TermSetQuery};
use tantivy::schema::Value;
use tantivy::{Index, ReloadPolicy, TantivyDocument, Term};
use tie_common::Page;

const CANDIDATES: usize = 200;
const ENCRYPTED_SNIPPET: &str = "已加密，解锁后查看正文";
const EXACT_TITLE_BONUS: f32 = 20.0;
const TITLE_PREFIX_BONUS: f32 = 8.0;
const RECENCY_BONUS: f32 = 2.0;
const RECENCY_DAYS: f32 = 90.0;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchMode {
    #[default]
    Hybrid,
    Lexical,
    Semantic,
}

pub(crate) struct Request<'a> {
    pub mode: SearchMode,
    pub query: &'a str,
    pub tag: Option<&'a str>,
    pub limit: usize,
    pub include_deleted: bool,
    pub root: Option<&'a str>,
    pub exclude: &'a [String],
    pub password: Option<&'a str>,
    /// When set, only these page ids can match. Combined with root and exclude.
    pub only: Option<&'a HashSet<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndexStatus {
    pub vector: Option<semantic::VectorStatus>,
    pub path: String,
    pub version: u32,
    pub pages: usize,
    /// Files changed since the last index write.
    pub pending: usize,
    pub ok: bool,
    pub error: Option<String>,
}

struct Corpus<'a> {
    summaries: Vec<PageSummary>,
    store: Option<&'a index::Store>,
    index: &'a Index,
    fields: rank::Fields,
    load: &'a dyn Fn(&str) -> Option<Page>,
}

pub(crate) fn search(ws: &LocalWorkspace, request: &Request) -> Result<Vec<SearchHit>, String> {
    if request.password.is_none() {
        if let Ok(mut store) = index::open_store(ws.root()) {
            if index::refresh(&mut store, ws.root(), ws.default_source_id()).unwrap_or(false) {
                return search_store(ws, &store, request);
            }
        }
    }
    if request.mode == SearchMode::Semantic {
        return Ok(Vec::new());
    }
    search_scan(ws, request)
}

fn search_store(ws: &LocalWorkspace, store: &index::Store, request: &Request) -> Result<Vec<SearchHit>, String> {
    let mut paths: HashMap<String, PathBuf> = HashMap::new();
    let mut summaries = Vec::new();
    for (key, entry) in &store.manifest.entries {
        if entry.id.is_empty() || (!request.include_deleted && entry.deleted_at.is_some()) || paths.contains_key(&entry.id) {
            continue;
        }
        paths.insert(entry.id.clone(), ws.root().join(key));
        summaries.push(PageSummary {
            id: entry.id.clone(),
            title: entry.title.clone(),
            tags: entry.tags.clone(),
            parent_id: entry.parent_id.clone(),
            updated_at: entry.updated_at.clone(),
            deleted_at: entry.deleted_at.clone(),
        });
    }
    let load = |id: &str| paths.get(id).and_then(|path| open_with_known_meta(ws.root(), path, Some(id), ws.default_source_id()));
    run(Corpus { summaries, store: Some(store), index: &store.index, fields: store.fields, load: &load }, request)
}

/// Reads every page and searches an in-memory index. Used when the on-disk
/// index is unavailable or a password temporarily unlocks encrypted pages.
fn search_scan(ws: &LocalWorkspace, request: &Request) -> Result<Vec<SearchHit>, String> {
    let mut seen = HashSet::new();
    let mut pages: Vec<Page> = ws.load_all(request.include_deleted)?.into_iter().filter(|page| seen.insert(page.id.clone())).collect();
    if let Some(password) = request.password {
        for page in &mut pages {
            if is_encrypted_markdown(&page.markdown) {
                if let Ok(markdown) = decrypt_markdown(&page.markdown, password) {
                    page.markdown = markdown;
                }
            }
        }
    }
    let indexed: &[Page] = if query::parse_query(request.query).has_text() { &pages } else { &[] };
    let (index, fields) = index::ram_index(indexed)?;
    let by_id: HashMap<&str, &Page> = pages.iter().map(|page| (page.id.as_str(), page)).collect();
    let load = |id: &str| by_id.get(id).map(|page| (*page).clone());
    let summaries = pages.iter().map(LocalWorkspace::summarize).collect();
    run(Corpus { summaries, store: None, index: &index, fields, load: &load }, request)
}

fn run(corpus: Corpus, request: &Request) -> Result<Vec<SearchHit>, String> {
    let parsed = query::parse_query(request.query);
    if request.mode == SearchMode::Semantic && (!parsed.has_text() || !parsed.phrases.is_empty() || !parsed.excludes.is_empty()) {
        return Ok(Vec::new());
    }
    let limit = request.limit.clamp(1, 50);
    let fields = corpus.fields;
    let request_tag = request.tag.map(str::trim).filter(|tag| !tag.is_empty());
    let mut tags = parsed.tags.clone();
    tags.extend(request_tag.map(tokenizer::normalize));

    let summaries = &corpus.summaries;
    let mut by_parent: HashMap<String, Vec<String>> = HashMap::new();
    for summary in summaries {
        if let Some(parent) = &summary.parent_id {
            by_parent.entry(parent.clone()).or_default().push(summary.id.clone());
        }
    }
    let included = request
        .root
        .map(|key| LocalWorkspace::resolve_scope_page(summaries, key).map(|page| LocalWorkspace::subtree_ids(&page.id, &by_parent)))
        .transpose()?;
    let mut excluded = HashSet::new();
    for key in request.exclude {
        let page = LocalWorkspace::resolve_scope_page(summaries, key)?;
        excluded.extend(LocalWorkspace::subtree_ids(&page.id, &by_parent));
    }
    let in_scope = |summary: &PageSummary| {
        included.as_ref().is_none_or(|ids| ids.contains(&summary.id))
            && !excluded.contains(&summary.id)
            && request.only.is_none_or(|ids| ids.contains(&summary.id))
            && tags.iter().all(|tag| summary.tags.iter().any(|item| tokenizer::normalize(item) == *tag))
    };
    let by_id: HashMap<String, PageSummary> = summaries.iter().map(|summary| (summary.id.clone(), summary.clone())).collect();

    if !parsed.has_text() {
        if !parsed.excludes.is_empty() {
            return Ok(Vec::new());
        }
        let mut listed: Vec<&PageSummary> = summaries.iter().filter(|summary| in_scope(summary)).collect();
        listed.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        let snippet_query = request_tag.or(parsed.tags.first().map(String::as_str)).unwrap_or("");
        return Ok(listed
            .into_iter()
            .take(limit)
            .map(|summary| {
                let page = (corpus.load)(&summary.id);
                let locked = page.as_ref().is_some_and(|p| is_encrypted_markdown(&p.markdown));
                SearchHit {
                    locked,
                    snippet: page.map(|p| LocalWorkspace::snippet(&p, snippet_query)).unwrap_or_default(),
                    breadcrumb: LocalWorkspace::page_breadcrumb(&summary.id, &by_id),
                    page: summary.clone(),
                    score: 0,
                }
            })
            .collect());
    }

    let scoped = included.is_some() || !excluded.is_empty() || request.only.is_some();
    let allowed: Vec<Term> = if scoped {
        summaries.iter().filter(|summary| in_scope(summary)).map(|summary| Term::from_field_text(fields.id, &summary.id)).collect()
    } else {
        Vec::new()
    };
    if scoped && allowed.is_empty() {
        return Ok(Vec::new());
    }
    let filters = || {
        let mut filters: Vec<Box<dyn Query>> = Vec::new();
        if !request.include_deleted {
            filters.push(rank::term(fields.deleted, "0"));
        }
        for tag in &tags {
            filters.push(rank::term(fields.tag, tag));
        }
        if scoped {
            filters.push(Box::new(TermSetQuery::new(allowed.clone())));
        }
        filters
    };
    let reader = corpus.index.reader_builder().reload_policy(ReloadPolicy::Manual).try_into().map_err(|error| format!("搜索索引：{error}"))?;
    let searcher = reader.searcher();
    let execute = |require_all: bool| -> Result<Vec<(f32, String)>, String> {
        let Some(query) = rank::build(&fields, &parsed, filters(), require_all) else {
            return Ok(Vec::new());
        };
        let top = searcher.search(&*query, &TopDocs::with_limit(CANDIDATES).order_by_score()).map_err(|error| error.to_string())?;
        let mut found = Vec::with_capacity(top.len());
        for (score, address) in top {
            let doc: TantivyDocument = searcher.doc(address).map_err(|error| error.to_string())?;
            if let Some(id) = doc.get_first(fields.id).and_then(|value| value.as_str()) {
                found.push((score, id.to_owned()));
            }
        }
        Ok(found)
    };
    let mut candidates = if request.mode == SearchMode::Semantic { Vec::new() } else { execute(true)? };
    if request.mode != SearchMode::Semantic && candidates.is_empty() && parsed.terms.len() > 1 {
        candidates = execute(false)?;
    }

    let text = parsed.text();
    let today = today_days();
    let mut best: HashMap<String, f32> = HashMap::new();
    for (score, id) in candidates {
        let Some(summary) = by_id.get(&id).filter(|s| in_scope(s)) else { continue };
        let title = tokenizer::normalize(&summary.title);
        let mut total = score;
        if title == text {
            total += EXACT_TITLE_BONUS;
        } else if title.starts_with(&text) {
            total += TITLE_PREFIX_BONUS;
        }
        if let Some(days) = epoch_days(&summary.updated_at) {
            total += RECENCY_BONUS * (-((today - days).max(0) as f32) / RECENCY_DAYS).exp();
        }
        let slot = best.entry(id).or_insert(total);
        *slot = slot.max(total);
    }
    let mut ranked: Vec<(f32, &PageSummary)> = best.iter().filter_map(|(id, score)| by_id.get(id).map(|summary| (*score, summary))).collect();
    ranked.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| b.1.updated_at.cmp(&a.1.updated_at)));
    let mut offsets = HashMap::new();
    let semantic_query = request.mode != SearchMode::Lexical && parsed.phrases.is_empty()
        && parsed.excludes.is_empty() && !text.is_empty();
    if let Some(store) = corpus.store.filter(|_| semantic_query) {
        let scope = (scoped || !tags.is_empty()).then(|| summaries.iter()
            .filter(|s| in_scope(s)).map(|s| s.id.as_str()).collect::<HashSet<_>>());
        let matches = semantic::search(store, corpus.load, &text, scope.as_ref(), limit).unwrap_or_default();
        if !matches.is_empty() {
            offsets = semantic::fuse(&mut ranked, matches, &by_id, &text, in_scope);
        }
    }
    ranked.truncate(limit);
    let positive = parsed.positive();
    Ok(ranked
        .into_iter()
        .filter_map(|(score, summary)| {
            let page = (corpus.load)(&summary.id)?;
            let locked = is_encrypted_markdown(&page.markdown);
            let snippet = if locked {
                ENCRYPTED_SNIPPET.to_owned()
            } else if let Some(&offset) = offsets.get(&summary.id) {
                text::page_text(&page.markdown).preview.chars().skip(offset).take(160).collect()
            } else {
                text::snippet(&page.markdown, &positive)
            };
            Some(SearchHit {
                locked, snippet,
                breadcrumb: LocalWorkspace::page_breadcrumb(&summary.id, &by_id),
                page: summary.clone(),
                score: ((score * 100.0).round() as i32).max(1),
            })
        })
        .collect())
}

fn today_days() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |duration| (duration.as_secs() / 86_400) as i64)
}

/// Days since 1970-01-01 for an ISO date such as `2026-11-29T08:00:00.000Z`.
fn epoch_days(stamp: &str) -> Option<i64> {
    let year: i64 = stamp.get(0..4)?.parse().ok()?;
    let month: i64 = stamp.get(5..7)?.parse().ok()?;
    let day: i64 = stamp.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    Some(era * 146_097 + day_of_era - 719_468)
}

pub(crate) fn status(ws: &LocalWorkspace) -> SearchIndexStatus {
    let path = index::index_dir(ws.root()).display().to_string();
    let report = |pages, pending, error: Option<String>| SearchIndexStatus {
        vector: None,
        path: path.clone(),
        version: index::SCHEMA_VERSION,
        pages,
        pending,
        ok: error.is_none(),
        error,
    };
    match index::open_store(ws.root()) {
        Ok(store) => {
            let pages = store.manifest.entries.values().filter(|entry| !entry.id.is_empty()).map(|entry| &entry.id).collect::<HashSet<_>>().len();
            match index::pending_count(&store, ws.root()) {
                Ok(pending) => {
                    let mut result = report(pages, pending, None);
                    result.vector = semantic::status(&store).map(|mut v| {
                        v.ready &= pending == 0;
                        v
                    });
                    result
                },
                Err(error) => report(pages, 0, Some(error)),
            }
        }
        Err(error) => report(0, 0, Some(error)),
    }
}

pub(crate) fn rebuild(ws: &LocalWorkspace) -> Result<SearchIndexStatus, String> {
    let dir = index::index_dir(ws.root());
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|error| format!("无法删除搜索索引：{error}"))?;
    }
    let mut store = index::open_store(ws.root())?;
    if !index::refresh(&mut store, ws.root(), ws.default_source_id())? {
        return Err("搜索索引正被其他进程写入，请稍后重试".into());
    }
    let mut paths = HashMap::new();
    for (key, entry) in &store.manifest.entries {
        paths.entry(entry.id.as_str()).or_insert_with(|| ws.root().join(key));
    }
    let load = |id: &str| paths.get(id).and_then(|path| open_with_known_meta(ws.root(), path, Some(id), ws.default_source_id()));
    semantic::search(&store, &load, "", None, 0).map_err(|e| format!("向量索引：{e}"))?;
    Ok(status(ws))
}

#[cfg(test)]
mod tests;
