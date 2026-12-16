use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    process::{Command, Stdio},
};
use tie_local::{LocalWorkspace, WritePageInput};

struct Fixture(LocalWorkspace);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(self.0.root().parent().unwrap());
    }
}
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("tie-playbook-{}", tie_local::new_page_id()));
        Self(LocalWorkspace::init(root.join("workspace"), "src_test").unwrap())
    }

    fn page(&self, title: &str, parent: &str, tags: &[&str]) -> String {
        self.0
            .write_page(WritePageInput {
                title: Some(title.into()),
                markdown: Some("测试正文不可出现在目录里".into()),
                parent_id: if parent.is_empty() {
                    None
                } else {
                    Some(Some(parent.into()))
                },
                tags: Some(tags.iter().map(|t| t.to_string()).collect()),
                ..Default::default()
            })
            .unwrap()
            .page
            .id
    }

    fn raw(&self, method: &str, params: Value, share: Option<&str>) -> Value {
        let mut c = Command::new(env!("CARGO_BIN_EXE_tie-cli"));
        c.arg("--workspace").arg(self.0.root()).arg("mcp").env(
            "TIE_APP_DATA",
            self.0.root().parent().unwrap().join("app-data"),
        );
        for var in [
            "TIE_SOURCE_ID",
            "TIE_MCP_URL",
            "TIE_MCP_TOKEN",
            "TIE_MCP_TOKEN_FILE",
            "TIE_MCP_WORKSPACE",
            "TIE_MCP_VIA",
            "TIE_MCP_LOCAL_ONLY",
            "TIE_MCP_REQUIRE_EXPECTED",
        ] {
            c.env_remove(var);
        }
        if let Some(id) = share {
            c.arg("--scope")
                .arg(json!({"roots":{(id):"editor"}}).to_string());
        }
        let mut child = c
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(
            child.stdin.take().unwrap(),
            "{}",
            json!({"jsonrpc":"2.0","id":1,"method":method,"params":params})
        )
        .unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(out.status.success());
        serde_json::from_slice::<Value>(&out.stdout).unwrap()["result"].clone()
    }
    fn call(&self, name: &str, args: Value) -> Value {
        let r = self.raw("tools/call", json!({"name":name,"arguments":args}), None);
        assert_eq!(r["isError"], false, "{r}");
        serde_json::from_str(r["content"][0]["text"].as_str().unwrap()).unwrap()
    }
}

#[test]
fn second_distinct_run_yields_one_recoverable_draft_and_then_reuses_verified_script() {
    let f = Fixture::new();
    let project = f.page("航运项目", "", &[]);
    let ledger = f.page("开发流水", &project, &[]);
    let reports = f.page("验收", &project, &[]);
    let folder = f.page("复用方案", "", &[]);
    let view = f.call(
        "tie_view_save",
        json!({"title":"航运","anchors":[project],"linkDepth":0}),
    );
    let id = &view["id"];
    let first = f.call(
        "tie_write",
        json!({"title":"一月","parentId":ledger,"tags":["op:reconcile","run:1"]}),
    );
    assert_eq!(first["playbooks"][0]["state"], "collect");
    let same = f.call(
        "tie_write",
        json!({"title":"一月重试","parentId":reports,"tags":["op:reconcile","run:1"]}),
    );
    assert_eq!(same["playbooks"][0]["runs"], 1);
    let second = f.call(
        "tie_write",
        json!({"title":"二月","parentId":reports,"tags":["op:reconcile","run:2"]}),
    );
    let item = &second["playbooks"][0];
    assert_eq!(item["state"], "review");
    assert_eq!(item["runs"], 2);
    let draft = f.call("tie_get", json!({"id_or_title":item["createdDraft"]}));
    assert_eq!(draft["parentId"], folder);
    let body = draft["markdown"].as_str().unwrap();
    assert_eq!(body.matches("tie://page/").count(), 2);
    assert!(!body.contains("测试正文"));
    let again = f.call(
        "tie_write",
        json!({"pageId":second["page"]["id"],"markdown":"修订"}),
    );
    assert!(again["playbooks"][0].get("createdDraft").is_none());
    let size = f.0.list_pages(false).unwrap().len();
    let found = f.call("tie_view_resolve", json!({"id":id}));
    assert_eq!(found["playbooks"], again["playbooks"]);
    assert_eq!(f.0.list_pages(false).unwrap().len(), size);
    let plan = json!({"page":draft});
    let query = json!({"view":id,"operation":"reconcile"});
    assert_eq!(
        f.call("tie_playbook", query.clone())["playbooks"][0]["state"],
        "review"
    );
    f.call("tie_write",json!({"pageId":plan["page"]["id"],"expectedUpdatedAt":plan["page"]["updatedAt"],
        "markdown":"脚本入口 scripts/reconcile.py\n离线验证样本通过","tags":["playbook","op:reconcile","script-verified"]}));
    let result = f.call("tie_playbook", query);
    assert_eq!(result["playbooks"][0]["state"], "reuse");
    assert_eq!(
        result["playbooks"][0]["matches"][0]["id"],
        plan["page"]["id"]
    );
    assert!(!result.to_string().contains("测试正文"));
    assert_eq!(
        f.call("tie_playbook", json!({"operation":"reconcile"}))["playbooks"][0]["runs"],
        0
    );
}

#[test]
fn existing_release_records_and_legacy_library_do_not_require_renaming() {
    let f = Fixture::new();
    let root = f.page("共域", "", &[]);
    f.page(
        "共域｜0.2.144 build 147 桌面聊天链接修复 2026-12-16",
        &root,
        &["共域", "发布", "0.2.144", "聊天链接", "memory", "bug"],
    );
    f.page(
        "共域｜0.2.145 build 148 桌面跨设备推理与发起设备操作 2026-12-16",
        &root,
        &[
            "共域",
            "发布",
            "0.2.145",
            "跨设备推理",
            "发起设备",
            "memory",
        ],
    );
    f.page("0.2.145 补发", &root, &["op:release"]);
    f.page("发布规范", &root, &["release"]);
    let legacy = f.page("常用策略", "", &[]);
    let existing = f.page(
        "本机构建、多平台验收与 PackHub 发布方案",
        &legacy,
        &[
            "memory",
            "build",
            "release",
            "packhub",
            "跨平台",
            "通用方案",
            "decision",
        ],
    );
    let a = f.call("tie_playbook", json!({"root":root,"operation":"发布"}));
    assert_eq!(a["playbooks"][0]["runs"], 2);
    assert_eq!(a["playbooks"][0]["matches"][0]["id"], existing);
    assert_eq!(a["playbooks"][0]["state"], "review");
    let other = f.page("另一个项目", "", &[]);
    let b = f.call("tie_playbook", json!({"root":other,"operation":"release"}));
    assert_eq!(b["playbooks"][0]["runs"], 0);
    assert_eq!(b["playbooks"][0]["matches"][0]["id"], existing);
}

#[test]
fn excluded_private_failed_and_unrelated_pages_are_not_evidence() {
    let f = Fixture::new();
    let root = f.page("A", "", &[]);
    let other = f.page("B", "", &[]);
    let library = f.page("复用方案", "", &[]);
    f.page(
        "脚本",
        &library,
        &["playbook", "op:restore", "script-verified"],
    );
    let old = f.page("Archive", &root, &["archive"]);
    f.page("已归档", &old, &["op:restore", "run:old"]);
    f.page("未完成", &root, &["op:restore", "run:failed", "failed"]);
    f.page("异地", &other, &["op:restore", "run:elsewhere"]);
    let gone = f.page("旧记录", &root, &["op:restore", "run:deleted"]);
    f.0.soft_delete(&gone).unwrap();
    f.call("tie_write",json!({"title":"私有","parentId":root,"encrypted":true,"password":"fixture-only","markdown":"敏感资料","tags":["op:restore","run:private"]}));
    let ok = f.page("可见", &root, &["op:restore", "run:ok"]);
    let view = f.call(
        "tie_view_save",
        json!({"title":"只看A","anchors":[root],"excludes":[library],"pins":[other]}),
    );
    let resolved = f.call("tie_view_resolve", json!({"id":view["id"]}));
    let item = &resolved["playbooks"][0];
    assert_eq!(item["runs"], 1);
    assert_eq!(item["evidence"][0]["id"], ok);
    assert_eq!(item["matches"], json!([]));
    let tools = f.raw("tools/list", json!({}), Some(&root));
    assert!(!tools["tools"]
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["name"] == "tie_playbook"));
    assert_eq!(
        f.call("tie_playbook", json!({"root":root,"operation":"restore"}))["playbooks"][0]["state"],
        "review"
    );

    let denied = f.raw(
        "tools/call",
        json!({"name":"tie_playbook","arguments":{"operation":"restore"}}),
        Some(&root),
    );
    assert_eq!(denied["isError"], true);
    let save=f.raw("tools/call",json!({"name":"tie_write","arguments":{"title":"分享写入","parentId":root,"tags":["op:restore"]}}),Some(&root));
    assert_eq!(save["isError"], false, "{save}");
    assert!(!save.to_string().contains("playbooks"));
}

#[test]
fn concurrent_runs_create_one_folder_and_one_draft() {
    let f = Fixture::new();
    let root = f.page("Project", "", &[]);
    f.page("First", &root, &["op:invoice", "run:1"]);
    std::thread::scope(|s| {
        let write = |run: &str| {
            f.call(
                "tie_write",
                json!({
                    "title":run,"parentId":root,"tags":["op:invoice",format!("run:{run}")]
                }),
            )
        };
        let left = s.spawn(move || write("two"));
        let right = s.spawn(move || write("three"));
        let results = [left.join().unwrap(), right.join().unwrap()];
        assert_eq!(
            results
                .iter()
                .filter(|r| r["playbooks"][0]["createdDraft"].is_string())
                .count(),
            1, "{results:?}"
        );
        assert!(results.iter().all(|r| r.get("playbookWarning").is_none()), "{results:?}");
    });
    let report = f.call("tie_playbook", json!({"root":root, "operation":"invoice"}));
    assert_eq!(report["playbooks"][0]["runs"], 3);
    assert_eq!(
        report["playbooks"][0]["matches"].as_array().unwrap().len(),
        1
    );
    assert_eq!(f.0.list_pages(false).unwrap().len(), 6);
}

#[test]
fn excluded_folder_or_record_never_triggers_automatic_creation() {
    let f = Fixture::new();
    let project = f.page("Project", "", &[]);
    let library = f.page("复用方案", "", &[]);
    let private = f.page("Private", &project, &[]);
    f.call(
        "tie_view_save",
        json!({"title":"Project","anchors":[project],"excludes":[library, private]}),
    );
    for parent in [&project, &private] {
        f.page("First", parent, &["op:invoice", "run:1"]);
        let result = f.call(
            "tie_write",
            json!({"title":"Second","parentId":parent,"tags":["op:invoice","run:2"]}),
        );
        assert!(result["page"]["id"].is_string());
        if parent == &private {
            assert!(result.get("playbooks").is_none());
        } else {
            assert!(result["playbookWarning"].is_string());
            assert!(result["playbooks"][0]["draft"]["parentId"].is_null());
        }
    }
    assert_eq!(f.0.list_pages(false).unwrap().len(), 7);
}
