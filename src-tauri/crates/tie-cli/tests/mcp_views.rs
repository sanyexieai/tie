use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, io::Write, path::Path, process::{Child, Command, Stdio}};
use tie_local::{LocalWorkspace, ViewDefinition, WritePageInput};

fn tool_result(response: &Value) -> Value {
    let result = &response["result"];
    assert_eq!(result["isError"], false, "{response}");
    serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap()
}

fn mcp_process(directory: &Path, workspace: &Path) -> Child {
    let mut command = Command::new(env!("CARGO_BIN_EXE_tie-cli"));
    command.arg("mcp").current_dir(directory).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for key in ["TIE_SOURCE_ID", "TIE_MCP_URL", "TIE_MCP_TOKEN", "TIE_MCP_TOKEN_FILE", "TIE_MCP_WORKSPACE", "TIE_MCP_VIA", "TIE_MCP_LOCAL_ONLY"] {
        command.env_remove(key);
    }
    command.env("TIE_WORKSPACE", workspace).env("TIE_APP_DATA", directory.join("app-data"));
    command.spawn().unwrap()
}

fn responses(child: Child) -> Vec<Value> {
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap().lines().map(|line| serde_json::from_str(line).unwrap()).collect()
}

#[test]
fn real_mcp_curates_unlinked_pages_without_reasons_or_changing_original_pages() {
    let directory = std::env::temp_dir().join(format!("tie-mcp-views-{}", tie_local::new_page_id()));
    let workspace = LocalWorkspace::init(directory.join("workspace"), "src_views").unwrap();
    let first = workspace.write_page(WritePageInput { title: Some("项目甲".into()), markdown: Some("甲项目的方法".into()), ..Default::default() }).unwrap().page;
    let second = workspace.write_page(WritePageInput { title: Some("项目乙".into()), markdown: Some("乙项目的方法".into()), ..Default::default() }).unwrap().page;
    let first_before = serde_json::to_value(workspace.get_by_id(&first.id).unwrap()).unwrap();
    let second_before = serde_json::to_value(workspace.get_by_id(&second.id).unwrap()).unwrap();
    let view_id = "view_0123456789abcdef";
    let calls = [
        ("tie_view_save", json!({"id":view_id,"title":"两个项目的参考资料","pins":[first.id,second.id],"includeSubtree":false,"linkDepth":0})),
        ("tie_view_resolve", json!({"id":view_id})),
        ("tie_view_update_members", json!({"id":view_id,"exclude":[first.id]})),
        ("tie_view_update_members", json!({"id":view_id,"add":[first.id]})),
        ("tie_view_resolve", json!({"id":view_id})),
        ("tie_view_update_members", json!({"id":view_id,"restore":[first.id],"unpin":[second.id],"notes":{first.id.clone():"参考甲项目的方法"}})),
        ("tie_view_resolve", json!({"id":view_id})),
        ("tie_view_delete", json!({"id":view_id})),
        ("tie_view_list", json!({})),
    ];
    let mut child = mcp_process(&directory, workspace.root());
    let mut input = child.stdin.take().unwrap();
    writeln!(input, "{}", json!({"jsonrpc":"2.0","id":0,"method":"tools/list","params":{}})).unwrap();
    for (index, (name, arguments)) in calls.iter().enumerate() {
        writeln!(input, "{}", json!({"jsonrpc":"2.0","id":index+1,"method":"tools/call","params":{"name":name,"arguments":arguments}})).unwrap();
    }
    drop(input);
    let responses = responses(child);
    assert_eq!(responses.len(), calls.len() + 1);
    let tools = responses[0]["result"]["tools"].as_array().unwrap();
    assert!(!tools.iter().any(|tool| tool["name"] == "tie_internal_view_replace"));
    let members_tool = tools.iter().find(|tool| tool["name"] == "tie_view_update_members").unwrap();
    assert_eq!(members_tool["inputSchema"]["required"], json!(["id"]));
    let save_tool = tools.iter().find(|tool| tool["name"] == "tie_view_save").unwrap();
    assert_eq!(save_tool["inputSchema"]["required"], json!(["title"]));
    let results: Vec<Value> = responses.iter().skip(1).map(tool_result).collect();
    assert_eq!(results[0]["anchors"], json!([]));
    assert_eq!(results[0]["sync"]["state"], "skipped");
    assert_eq!(results[1]["members"].as_array().unwrap().len(), 2);
    assert!(results[1]["members"][0].get("note").is_none());
    assert_eq!(results[4]["members"].as_array().unwrap().len(), 1);
    assert_eq!(results[4]["members"][0]["id"], second.id);
    assert_eq!(results[6]["members"].as_array().unwrap().len(), 1);
    assert_eq!(results[6]["members"][0]["id"], first.id);
    assert_eq!(results[6]["members"][0]["note"], "参考甲项目的方法");
    assert_eq!(results[8], json!([]));
    assert_eq!(serde_json::to_value(workspace.get_by_id(&first.id).unwrap()).unwrap(), first_before);
    assert_eq!(serde_json::to_value(workspace.get_by_id(&second.id).unwrap()).unwrap(), second_before);
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn real_mcp_rejects_invalid_view_scope_and_empty_titles_before_writing() {
    let directory = std::env::temp_dir().join(format!("tie-mcp-view-schema-{}", tie_local::new_page_id()));
    let workspace = LocalWorkspace::init(directory.join("workspace"), "src_views").unwrap();
    let invalid = [
        json!({"title":"无效范围","includeSubtree":"false"}),
        json!({"title":"无效范围","includeSubtree":0}),
        json!({"title":"无效范围","includeSubtree":null}),
        json!({"title":""}),
        json!({"title":"  "}),
    ];
    let mut child = mcp_process(&directory, workspace.root());
    let mut input = child.stdin.take().unwrap();
    for (index, arguments) in invalid.iter().enumerate() {
        writeln!(input, "{}", json!({"jsonrpc":"2.0","id":index,"method":"tools/call","params":{"name":"tie_view_save","arguments":arguments}})).unwrap();
    }
    drop(input);
    let responses = responses(child);
    assert_eq!(responses.len(), invalid.len());
    for (index, response) in responses.iter().enumerate() {
        assert_eq!(response["result"]["isError"], true, "{response}");
        if index < 3 {
            assert!(response["result"]["content"][0]["text"].as_str().unwrap().contains("includeSubtree"));
        }
    }
    assert!(workspace.list_views().unwrap().is_empty());
    fs::remove_dir_all(directory).unwrap();
}

#[test]
fn concurrent_mcp_processes_preserve_all_incremental_view_updates() {
    let directory = std::env::temp_dir().join(format!("tie-mcp-view-concurrent-{}", tie_local::new_page_id()));
    let workspace = LocalWorkspace::init(directory.join("workspace"), "src_views").unwrap();
    let ids: Vec<String> = (0..16).map(|index| workspace.write_page(WritePageInput {
        title: Some(format!("参考项目 {index}")), ..Default::default()
    }).unwrap().page.id).collect();
    let view = workspace.save_view(ViewDefinition {
        id: String::new(), title: "并行整理".into(), anchors: Vec::new(), include_subtree: false, link_depth: 0,
        pins: Vec::new(), excludes: Vec::new(), excluded_pages: vec![ids[0].clone()], purpose: String::new(), notes: BTreeMap::new(),
    }).unwrap();
    let mut children: Vec<_> = (0..4).map(|_| mcp_process(&directory, workspace.root())).collect();
    for (worker, child) in children.iter_mut().enumerate() {
        let mut input = child.stdin.take().unwrap();
        for (index, page_id) in ids.iter().skip(worker * 4).take(4).enumerate() {
            writeln!(input, "{}", json!({"jsonrpc":"2.0","id":index,"method":"tools/call","params":{
                "name":"tie_view_update_members","arguments":{"id":view.id,"add":[page_id],"notes":{page_id:format!("参考 {page_id}")}}
            }})).unwrap();
        }
    }
    for child in children {
        let responses = responses(child);
        assert_eq!(responses.len(), 4);
        for response in &responses { tool_result(response); }
    }
    let saved = workspace.list_views().unwrap().remove(0);
    assert_eq!(saved.pins.len(), ids.len());
    assert!(ids.iter().all(|id| saved.pins.contains(id)));
    assert_eq!(saved.notes.len(), ids.len());
    assert_eq!(saved.excluded_pages, [ids[0].clone()]);
    assert_eq!(workspace.resolve_view(&view.id).unwrap().members.len(), ids.len() - 1);
    fs::remove_dir_all(directory).unwrap();
}
