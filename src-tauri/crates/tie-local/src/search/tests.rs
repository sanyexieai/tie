use super::*;
use crate::api::WritePageInput;
use crate::page::new_page_id;
use serde_json::Value as Json;
use std::env;

const GOLDEN: &str = include_str!("../../../../../shared/search-golden.json");

fn temp_workspace(label: &str) -> (PathBuf, LocalWorkspace) {
    let dir = env::temp_dir().join(format!("tie-search-{label}-{}", new_page_id()));
    let ws = LocalWorkspace::init(&dir, "src_local_search").unwrap();
    (dir, ws)
}

fn write(ws: &LocalWorkspace, title: &str, markdown: &str, tags: &[&str]) -> String {
    ws.write_page(WritePageInput {
        title: Some(title.into()),
        markdown: Some(markdown.into()),
        tags: Some(tags.iter().map(|tag| tag.to_string()).collect()),
        ..Default::default()
    })
    .unwrap()
    .page
    .id
}

fn request(query: &str) -> Request<'_> {
    Request { mode: SearchMode::Hybrid, query, tag: None, limit: 20, include_deleted: false, root: None, exclude: &[], password: None, only: None }
}

fn ids(hits: &[SearchHit]) -> Vec<String> {
    hits.iter().map(|hit| hit.page.id.clone()).collect()
}

fn strings(value: &Json) -> Vec<String> {
    value.as_array().map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect()).unwrap_or_default()
}

fn check_golden(label: &str, search: &dyn Fn(&str) -> Vec<SearchHit>, keys: &HashMap<String, String>) {
    let golden: Json = serde_json::from_str(GOLDEN).unwrap();
    for case in golden["cases"].as_array().unwrap() {
        if case["uiOnly"].as_bool() == Some(true) {
            continue;
        }
        let name = case["name"].as_str().unwrap();
        let query = case["query"].as_str().unwrap();
        let found = ids(&search(query));
        let context = format!("[{label}] {name}: {query} -> {found:?}");
        let id = |key: &str| keys[key].clone();
        if let Some(first) = case["first"].as_str() {
            assert_eq!(found.first(), Some(&id(first)), "{context}");
        }
        for key in strings(&case["contains"]) {
            assert!(found.contains(&id(&key)), "{context} should contain {key}");
        }
        for key in strings(&case["absent"]) {
            assert!(!found.contains(&id(&key)), "{context} should not contain {key}");
        }
        if case.get("only").is_some() {
            let expected: Vec<String> = strings(&case["only"]).iter().map(|key| id(key)).collect();
            assert_eq!(found, expected, "{context}");
        }
        if case["none"].as_bool() == Some(true) {
            assert!(found.is_empty(), "{context}");
        }
    }
}

#[test]
fn golden_cases_hold_for_disk_index_and_scan() {
    let (dir, ws) = temp_workspace("golden");
    let golden: Json = serde_json::from_str(GOLDEN).unwrap();
    let mut keys = HashMap::new();
    for page in golden["pages"].as_array().unwrap() {
        let tags: Vec<String> = strings(&page["tags"]);
        let tags: Vec<&str> = tags.iter().map(String::as_str).collect();
        let id = write(&ws, page["title"].as_str().unwrap(), page["markdown"].as_str().unwrap(), &tags);
        keys.insert(page["key"].as_str().unwrap().to_owned(), id);
    }
    check_golden("index", &|query| search(&ws, &request(query)).unwrap(), &keys);
    assert!(index::index_dir(&dir).join("meta.json").is_file());
    check_golden("scan", &|query| search_scan(&ws, &request(query)).unwrap(), &keys);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn index_follows_tie_writes_external_edits_and_deletions() {
    let (dir, ws) = temp_workspace("refresh");
    let first = write(&ws, "Alpha", "first body", &[]);
    assert_eq!(ids(&search(&ws, &request("alpha")).unwrap()), [first.clone()]);

    let second = write(&ws, "Beta", "second body mentions alpha", &[]);
    assert_eq!(ids(&search(&ws, &request("alpha")).unwrap()), [first.clone(), second.clone()]);

    let path = dir.join("pages/Beta.md");
    assert!(path.is_file());
    fs::write(&path, "# Beta\n\nrewritten outside of Tie with gamma\n").unwrap();
    assert_eq!(ids(&search(&ws, &request("gamma")).unwrap()), [second.clone()]);
    assert!(!ids(&search(&ws, &request("alpha")).unwrap()).contains(&second));

    ws.write_page(WritePageInput { page_id: Some(first.clone()), tags: Some(vec!["fresh".into()]), ..Default::default() }).unwrap();
    assert_eq!(ids(&search(&ws, &request("tag:fresh alpha")).unwrap()), [first.clone()]);

    ws.soft_delete(&first).unwrap();
    assert!(search(&ws, &request("alpha")).unwrap().is_empty());
    let deleted = Request { include_deleted: true, ..request("alpha") };
    assert_eq!(ids(&search(&ws, &deleted).unwrap()), [first.clone()]);

    fs::remove_file(&path).unwrap();
    assert!(search(&ws, &request("gamma")).unwrap().is_empty());

    fs::write(dir.join("pages/plain.md"), "# Plain\n\nadopted delta\n").unwrap();
    assert_eq!(search(&ws, &request("delta")).unwrap().len(), 1);

    let status = ws.search_index_status();
    assert!(status.ok, "{status:?}");
    assert_eq!(status.pending, 0);
    assert_eq!(status.pages, 2);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn duplicate_and_shadowed_sidecars_do_not_force_rewrites() {
    let (dir, ws) = temp_workspace("sidecars");
    let id = write(&ws, "Registered", "registered body", &["initial"]);
    let meta = crate::paths::page_meta_path(&dir, &id);
    let text = fs::read_to_string(&meta).unwrap();
    fs::write(crate::paths::page_meta_path(&dir, "pg_duplicate"), text.replace(&format!("id: {id}\n"), "id: pg_duplicate\n")).unwrap();
    let mut legacy = ws.get_by_id(&id).unwrap().unwrap();
    legacy.id = "pg_legacy_doc".into();
    legacy.title = "Legacy".into();
    legacy.markdown = "# Legacy\n\nlegacy body\n".into();
    fs::write(dir.join("pages/legacy.md"), crate::page::frontmatter(&legacy)).unwrap();
    let mut shadow = legacy.clone();
    shadow.id = "pg_shadow".into();
    crate::page::write_page_meta(&dir, &shadow, "pages/legacy.md").unwrap();

    let loaded = ws.load_all(false).unwrap();
    // Duplicate sidecars follow read_dir order, not file creation order.
    let registered_id = loaded.iter().find(|page| page.title == "Registered").unwrap().id.clone();
    let expected: HashSet<String> = loaded.into_iter().map(|page| page.id).collect();
    let found: HashSet<String> = ids(&search(&ws, &request("body")).unwrap()).into_iter().collect();
    assert_eq!(found, expected);
    let manifest = index::index_dir(&dir).join("tie-manifest.json");
    let before = fs::read_to_string(&manifest).unwrap();
    assert_eq!(ws.search_index_status().pending, 0);
    search(&ws, &request("body")).unwrap();
    assert_eq!(fs::read_to_string(&manifest).unwrap(), before);

    let meta = crate::paths::page_meta_path(&dir, &registered_id);
    let text = fs::read_to_string(&meta).unwrap();
    fs::write(&meta, text.replace("tags: [initial]", "tags: [revised]")).unwrap();
    let revised = ws.list_recent(10, Some("revised")).unwrap();
    assert_eq!(revised.len(), 1);
    let scanned = search_scan(&ws, &Request { tag: Some("revised"), ..request("") }).unwrap();
    assert_eq!(ids(&revised), ids(&scanned));
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn busy_writer_falls_back_to_scan_with_fresh_results() {
    let (dir, ws) = temp_workspace("locked");
    write(&ws, "Indexed", "stable body", &[]);
    assert_eq!(search(&ws, &request("stable")).unwrap().len(), 1);
    let store = index::open_store(&dir).unwrap();
    let _held: tantivy::IndexWriter = store.index.writer_with_num_threads(1, 20_000_000).unwrap();
    let late = write(&ws, "Late", "written while locked", &[]);
    assert_eq!(ids(&search(&ws, &request("locked")).unwrap()), [late]);
    assert!(ws.search_index_status().pending > 0);
    drop(_held);
    assert_eq!(search(&ws, &request("locked")).unwrap().len(), 1);
    assert_eq!(ws.search_index_status().pending, 0);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn damaged_or_outdated_index_is_rebuilt() {
    let (dir, ws) = temp_workspace("damaged");
    let id = write(&ws, "Survivor", "body", &[]);
    assert_eq!(search(&ws, &request("survivor")).unwrap().len(), 1);
    let index_dir = index::index_dir(&dir);
    fs::write(index_dir.join("meta.json"), "not json").unwrap();
    assert_eq!(ids(&search(&ws, &request("survivor")).unwrap()), [id.clone()]);
    fs::write(index_dir.join("tie-schema-version"), "0").unwrap();
    assert_eq!(ids(&search(&ws, &request("survivor")).unwrap()), [id.clone()]);
    fs::write(index_dir.join("tie-manifest.json"), "{}").unwrap();
    assert_eq!(ids(&search(&ws, &request("survivor")).unwrap()), [id.clone()]);
    fs::remove_dir_all(&index_dir).unwrap();
    assert_eq!(ids(&search(&ws, &request("survivor")).unwrap()), [id.clone()]);
    let rebuilt = ws.rebuild_search_index().unwrap();
    assert_eq!((rebuilt.pages, rebuilt.pending), (1, 0));
    assert_eq!(fs::read_to_string(index_dir.join(".gitignore")).unwrap(), "*\n");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn encrypted_pages_index_metadata_and_unlock_only_with_password() {
    let (dir, ws) = temp_workspace("encrypted");
    let body = crate::encryption::encrypt_markdown("# Vault\n\nsecret omega phrase\n", "pw").unwrap();
    let id = write(&ws, "Vault", &body, &["private"]);
    assert!(search(&ws, &request("omega")).unwrap().is_empty());
    let hits = search(&ws, &request("vault")).unwrap();
    assert_eq!(hits[0].snippet, ENCRYPTED_SNIPPET);
    let unlocked = search(&ws, &Request { password: Some("pw"), ..request("omega") }).unwrap();
    assert_eq!(ids(&unlocked), [id]);
    assert!(unlocked[0].snippet.contains("omega"));
    assert!(search(&ws, &Request { password: Some("wrong"), ..request("omega") }).unwrap().is_empty());
    let manifest = fs::read_to_string(index::index_dir(&dir).join("tie-manifest.json")).unwrap();
    assert!(!manifest.contains("omega"));
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn listing_and_syntax_edge_cases() {
    let (dir, ws) = temp_workspace("listing");
    let older = write(&ws, "Older", "one", &["memory"]);
    let newer = write(&ws, "Newer", "two", &["memory"]);
    assert_eq!(ids(&search(&ws, &request("")).unwrap()), [newer.clone(), older.clone()]);
    assert_eq!(ids(&search(&ws, &request("tag:memory")).unwrap()), [newer.clone(), older]);
    assert!(search(&ws, &request("-one")).unwrap().is_empty());
    assert!(search(&ws, &request("???")).unwrap().is_empty());
    let hit = &search(&ws, &request("newer")).unwrap()[0];
    assert_eq!(hit.page.id, newer);
    assert!(hit.score > 0);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn full_width_tags_match_normalized_queries() {
    let (dir, ws) = temp_workspace("fullwidth-tag");
    let id = write(&ws, "Decision", "body", &["ＡＤＲ"]);
    assert_eq!(ids(&search(&ws, &request("tag:adr")).unwrap()), [id.clone()]);
    assert_eq!(ids(&search(&ws, &Request { tag: Some("ADR"), ..request("") }).unwrap()), [id]);
    let _ = fs::remove_dir_all(&dir);
}

/// `cargo test --release -p tie-local search_benchmark -- --ignored --nocapture`
#[test]
#[ignore]
fn search_benchmark() {
    use std::time::Instant;
    let (dir, ws) = temp_workspace("bench");
    let words = ["所有权", "借用检查", "数据库", "倒排索引", "部署", "反向代理", "证书", "缓存", "同步", "冲突", "rust", "tantivy", "nginx", "search", "memory"];
    let mut last = String::new();
    for index in 0..1000 {
        let body: String = (0..60).map(|step| format!("{}{} ", words[(index * 7 + step) % words.len()], step)).collect();
        last = write(&ws, &format!("页面 {index} {}", words[index % words.len()]), &format!("# 页面 {index}\n\n## 小节\n\n{body}\n"), &[words[index % 5]]);
    }
    let _ = fs::remove_dir_all(index::index_dir(&dir));
    let time = |label: &str, run: &dyn Fn() -> usize| {
        let start = Instant::now();
        let count = run();
        println!("{label}: {:?} ({count} hits)", start.elapsed());
    };
    let query = || search(&ws, &request("反向代理 nginx")).unwrap().len();
    time("scan (no index)", &|| search_scan(&ws, &request("反向代理 nginx")).unwrap().len());
    time("first query (build index)", &query);
    time("unchanged query", &query);
    time("unchanged query again", &query);
    ws.write_page(WritePageInput { page_id: Some(last), markdown: Some("# 页面\n\n反向代理 nginx 新内容".into()), ..Default::default() }).unwrap();
    time("query after one page changed", &query);
    let size: u64 = fs::read_dir(index::index_dir(&dir)).unwrap().filter_map(|entry| entry.ok()?.metadata().ok()).map(|meta| meta.len()).sum();
    println!("index size: {} KiB", size / 1024);
    let _ = fs::remove_dir_all(&dir);
}

mod hybrid;

#[test]
fn epoch_days_matches_known_dates() {
    assert_eq!(epoch_days("1970-01-01T00:00:00.000Z"), Some(0));
    assert_eq!(epoch_days("2000-03-01T00:00:00.000Z"), Some(11_017));
    assert_eq!(epoch_days("2026-11-29T10:00:00.000Z"), Some(20_786));
    assert_eq!(epoch_days("bad"), None);
}
