use super::*;

#[test]
fn semantic_recall_respects_scope_syntax_and_exact_title() {
    let (dir, ws) = temp_workspace("hybrid");
    let a = write(&ws, "凭证管理", "重置账户口令", &["ops"]);
    let b = write(&ws, "用户手册", "reset account password", &["other"]);
    let q = "如何找回账号密码";
    assert!(search(&ws, &Request { mode: SearchMode::Lexical, ..request(q) }).unwrap().is_empty());
    let results = ids(&search(&ws, &request(q)).unwrap());
    assert!(results.contains(&a) && results.contains(&b), "{results:?}");
    assert!(search(&ws, &request(&format!("\"{q}\""))).unwrap().is_empty());
    assert!(search(&ws, &request("如何找回账号密码 -账户")).unwrap().is_empty());
    let allowed = HashSet::from([b.clone()]);
    assert_eq!(ids(&search(&ws, &Request { only: Some(&allowed), limit: 1, ..request(q) }).unwrap()), [b.clone()]);
    assert_eq!(ids(&search(&ws, &Request { exclude: std::slice::from_ref(&b), ..request(q) }).unwrap()), [a.clone()]);
    assert_eq!(ids(&search(&ws, &request("tag:ops 如何找回账号密码")).unwrap()), [a]);
    let exact = write(&ws, q, "new", &[]);
    let hits = ids(&search(&ws, &request(q)).unwrap());
    assert_eq!(hits[0], exact);
    assert_eq!(hits.iter().filter(|id| **id == exact).count(), 1);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn chunks_are_incremental_and_removed_on_encryption_or_deletion() {
    let (dir, ws) = temp_workspace("vector-changes");
    let a = write(&ws, "A", &format!("{} database backup", "abc ".repeat(100)), &[]);
    let b = write(&ws, "B", "employee vacation", &[]);
    write(&ws, "Confidential", "token=fixture-value database backup", &[]);
    let q = "怎样备份数据库";
    let first = search(&ws, &request(q)).unwrap();
    assert_eq!(ids(&first), [a.clone()]);
    assert!(first[0].snippet.contains("database backup"));
    let state = ws.search_index_status().vector.unwrap();
    assert!(state.ready && state.chunks > state.pages);
    let db = rusqlite::Connection::open(index::index_dir(&dir).join("tie-hnsw-v1.sqlite")).unwrap();
    // Updating A must not reinsert B. Abort the transaction if it does.
    db.execute("CREATE TABLE protected_page(id TEXT)", []).unwrap();
    db.execute("INSERT INTO protected_page VALUES(?)", [&b]).unwrap();
    db.execute("CREATE TRIGGER keep_b BEFORE DELETE ON nodes WHEN old.page=(SELECT id FROM protected_page) BEGIN SELECT RAISE(ABORT,'unexpected delete'); END",[]).unwrap();
    ws.write_page(WritePageInput {
        page_id: Some(a.clone()),
        markdown: Some("server restart".into()),
        ..Default::default()
    })
    .unwrap();
    assert!(search(&ws, &request(q)).unwrap().is_empty());
    assert_eq!(ids(&search(&ws, &request("如何重启服务器")).unwrap()), [a.clone()]);
    assert_eq!(ws.search_index_status().vector.unwrap().chunks, 2);
    db.execute("DROP TRIGGER keep_b", []).unwrap();
    drop(db);
    ws.convert_page_protection(&a, "pw", true, None).unwrap();
    assert!(search(&ws, &request("如何重启服务器")).unwrap().is_empty());
    assert_eq!(ws.search_index_status().vector.unwrap().pages, 1);
    ws.soft_delete(&b).unwrap();
    assert!(search(&ws, &request("请假")).unwrap().is_empty());
    assert_eq!(ws.search_index_status().vector.unwrap().chunks, 0);
    let _ = fs::remove_dir_all(dir);
}

#[test]
fn broken_vectors_preserve_lexical_hits_and_can_be_rebuilt() {
    let (dir, ws) = temp_workspace("vector-recovery");
    let id = write(&ws, "Procedure", "deploy", &[]);
    ws.rebuild_search_index().unwrap();
    fs::write(index::index_dir(&dir).join("tie-hnsw-v1.sqlite"), b"broken").unwrap();
    assert_eq!(ids(&search(&ws, &request("deploy")).unwrap()), [id.clone()]);
    assert!(!ws.search_index_status().vector.unwrap().ready);
    assert!(ws.rebuild_search_index().unwrap().vector.unwrap().ready);
    assert_eq!(ids(&search(&ws, &request("怎么上线")).unwrap()), [id]);
    let _ = fs::remove_dir_all(dir);
}
