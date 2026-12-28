use serde_json::Value;
use std::{fs, path::Path, process::Command};
use tie_local::{LocalWorkspace, WritePageInput};

fn run(root: &Path, model: &Path, args: &[&str]) -> Value {
    let output = Command::new(env!("CARGO_BIN_EXE_tie-cli"))
        .arg("--workspace")
        .arg(root)
        .args(args)
        .env("TIE_APP_DATA", root.join("app-data"))
        .env("TIE_EMBEDDING_MODEL", model)
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn local_weight_file_and_cache_are_reused_across_cli_processes() {
    let root = std::env::temp_dir().join(format!("tie-model-{}", tie_local::new_page_id()));
    let ws = LocalWorkspace::init(&root, "src_model").unwrap();
    let id = ws
        .write_page(WritePageInput {
            title: Some("Orchard".into()),
            markdown: Some("apricot".into()),
            ..Default::default()
        })
        .unwrap()
        .page
        .id;
    let model = root.join("fixture.vec");
    fs::write(&model, "3 2\npeach 1 0\napricot 0.96 0.04\nstone 0 1\n").unwrap();
    let query = || run(&root, &model, &["search", "peach"]);
    assert_eq!(query()["results"][0]["page"]["id"], id);
    let db = root.join(".tie/search-index/tie-hnsw-v1.sqlite");
    let before = fs::read(&db).unwrap();
    assert_eq!(query()["results"][0]["page"]["id"], id);
    assert_eq!(before, fs::read(&db).unwrap());
    let status = run(&root, &model, &["search-index", "status"]);
    assert_eq!(status["vector"]["dimensions"], 2);
    assert_eq!(status["vector"]["ready"], true);
    assert_eq!(run(&root, &model, &["search", "--lexical", "peach"])["results"], serde_json::json!([]));
    fs::write(&model, "2 3\npeach 1 0 0\napricot 0 0 1\n").unwrap();
    assert_eq!(query()["results"], serde_json::json!([]));
    assert_eq!(run(&root, &model, &["search-index", "status"])["vector"]["dimensions"], 3);
    fs::write(&model, "broken").unwrap();
    for setting in [model.as_path(), Path::new("off")] {
        assert_eq!(run(&root, setting, &["search", "apricot"])["results"][0]["page"]["id"], id);
    }
    fs::remove_dir_all(&root).unwrap();
}
