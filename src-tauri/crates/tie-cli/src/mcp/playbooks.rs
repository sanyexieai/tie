//! Derive playbooks from Tie pages without a separate counter or background
//! process. Only an explicit completed run can trigger a new draft on write.
use super::optional_string_arg;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use tie_local::{is_encrypted_markdown, LocalWorkspace, Page, ResolvedView, ViewReason};

const FOLDERS: [&str; 2] = ["复用方案", "常用策略"];

fn tag(tags: &[String], key: &str) -> bool {
    tags.iter().any(|t| t.eq_ignore_ascii_case(key))
}

fn marker<'a>(tags: &'a [String], prefix: &str) -> Option<&'a str> {
    tags.iter().find_map(|s| {
        s.strip_prefix(prefix)
            .map(str::trim)
            .filter(|v| !v.is_empty())
    })
}

fn operation(s: &str) -> Option<String> {
    let key = s.trim().to_lowercase();
    if key.is_empty()
        || key.chars().count() > 64
        || !key
            .chars()
            .all(|c| c.is_alphanumeric() || "-_.".contains(c))
    {
        return None;
    }
    Some(match key.as_str() {
        "发版" | "发布" | "release" | "publish" => "release".into(),
        "部署" | "deploy" => "deploy".into(),
        "构建" | "build" => "build".into(),
        "远程构建" | "remote-build" => "remote-build".into(),
        _ => key,
    })
}

// Older records predate op: tags. Keep inference conservative: don't treat
// arbitrary mentions of commands in a document as completed operations.
fn infer(title: &str, tags: &[String]) -> Option<String> {
    if let Some(op) = marker(tags, "op:") {
        return operation(op);
    }
    for key in [
        "release",
        "publish",
        "发版",
        "发布",
        "deploy",
        "部署",
        "remote-build",
        "远程构建",
        "ssh",
        "build",
        "构建",
    ] {
        if tag(tags, key) {
            return operation(key);
        }
    }
    if tag(tags, "devlog")
        && (title.contains("发布") || title.contains("发版"))
        && version(title).is_some()
    {
        return Some("release".into());
    }
    None
}

fn version(s: &str) -> Option<&str> {
    s.split(|c: char| !c.is_ascii_digit() && c != '.')
        .map(|s| s.trim_matches('.'))
        .find(|s| s.split('.').count() == 3 && s.split('.').all(|c| !c.is_empty()))
}

fn unfinished(tags: &[String]) -> bool {
    ["draft", "failed", "planned", "pending", "cancelled"]
        .iter()
        .any(|t| tag(tags, t))
}

fn run_key<'a>(page: &'a Page, op: &str) -> Option<&'a str> {
    if unfinished(&page.tags) {
        return None;
    }
    if let Some(run) = marker(&page.tags, "run:") {
        return Some(run);
    }
    if op == "release" {
        if let Some(v) = version(&page.title).or_else(|| page.tags.iter().find_map(|s| version(s)))
        {
            return Some(v);
        }
    }
    // A project overview or a release policy is not a run.
    tag(&page.tags, "devlog").then_some(&page.id)
}

struct Catalog<'a> {
    pages: HashMap<&'a str, &'a Page>,
    folders: Vec<&'a Page>,
}

impl<'a> Catalog<'a> {
    fn new(pages: &'a [Page]) -> Self {
        let mut folders: Vec<_> = pages
            .iter()
            .filter(|p| p.parent_id.is_none() && FOLDERS.contains(&p.title.trim()) && !excluded(p))
            .collect();
        folders.sort_by_key(|p| (p.title.trim() != FOLDERS[0], &p.id));
        Self {
            pages: pages.iter().map(|p| (p.id.as_str(), p)).collect(),
            folders,
        }
    }

    // Deleted/archived ancestors must not reappear through an otherwise live
    // child. A cycle or a missing parent isn't a reliable source of evidence.
    fn lineage(&self, p: &'a Page) -> Option<Vec<&'a str>> {
        let mut ids = Vec::new();
        let mut page = p;
        loop {
            if excluded(page) || ids.len() >= 256 || ids.contains(&page.id.as_str()) {
                return None;
            }
            ids.push(page.id.as_str());
            let Some(parent) = page.parent_id.as_deref() else {
                return Some(ids);
            };
            page = *self.pages.get(parent)?;
        }
    }

    fn report(&self, scope: Scope<'_>, requested: Option<&str>) -> Vec<Value> {
        #[derive(Default)]
        struct Group<'a> {
            runs: BTreeMap<&'a str, &'a Page>,
            plans: Vec<&'a Page>,
        }
        let mut groups: BTreeMap<String, Group> = BTreeMap::new();
        if let Some(key) = requested {
            groups.entry(key.to_owned()).or_default();
        }
        for &page in self.pages.values() {
            let Some(key) = infer(&page.title, &page.tags) else {
                continue;
            };
            if requested.is_some_and(|r| r != key) {
                continue;
            }
            let Some(ids) = self.lineage(page) else {
                continue;
            };
            let in_library = self.folders.iter().any(|f| ids.contains(&f.id.as_str()));
            let plan = tag(&page.tags, "playbook") || (in_library && !tag(&page.tags, "devlog"));
            let group = groups.entry(key.clone()).or_default();
            if plan {
                if scope.accepts_plan(page, &ids, in_library) {
                    group.plans.push(page);
                }
            } else if scope.counts(page, &ids) {
                let Some(run) = run_key(page, &key) else {
                    continue;
                };
                let record = group.runs.entry(run).or_insert(page);
                if (&record.updated_at, &record.id) < (&page.updated_at, &page.id) {
                    *record = page;
                }
            }
        }
        let mut result = Vec::new();
        for (key, mut group) in groups {
            let count = group.runs.len();
            if requested.is_none() && count == 0 {
                continue;
            }
            let mut records: Vec<_> = group.runs.into_values().collect();
            records.sort_by(|a, b| (&b.updated_at, &b.id).cmp(&(&a.updated_at, &a.id)));
            group.plans.sort_by_key(|p| {
                (
                    !scope.local(p),
                    !verified(p),
                    std::cmp::Reverse(&p.updated_at),
                    &p.id,
                )
            });
            let (state, next) = match group.plans.first() {
                Some(p) if verified(p) => (
                    "reuse",
                    "先用 tie_get 读取适用范围、脚本与验证记录，核对当前环境和授权后复用。",
                ),
                Some(_) => (
                    "review",
                    "先读已有方案。补齐稳定步骤、脚本入口和实测结果，按 updatedAt 更新原页。",
                ),
                None if count >= 2 => (
                    "create",
                    "已重复。核对来源，提取共用步骤和参数，验证脚本后用 tie_write 保存到复用方案。",
                ),
                None => (
                    "collect",
                    "记录本次操作与验证结果。用相同 op 标签和独立 run 标识区别不同执行。",
                ),
            };
            let summary = |p: &&Page| json!({"id":p.id,"title":p.title});
            let mut item = json!({"operation":key,"runs":count,"state":state,"next":next,
                "evidence":records.iter().take(3).map(summary).collect::<Vec<_>>(),
                "matches":group.plans.iter().take(3).map(summary).collect::<Vec<_>>()});
            if state == "create" {
                let sources = records
                    .iter()
                    .take(3)
                    .map(|p| format!("- [依据](tie://page/{})", p.id))
                    .collect::<Vec<_>>()
                    .join("\n");
                let parent = match self.folders.as_slice() {
                    [p] if scope.accepts_plan(p, &[p.id.as_str()], true) => Some(&p.id),
                    _ => None,
                };
                item["draft"] = json!({"tags":["playbook",format!("op:{key}"),"draft"],
                   "parentId":parent,
                   "markdown":format!("## 适用条件\n\n## 可复用步骤与参数\n\n## 脚本入口与验证\n\n## 失败处理\n\n## 来源\n{sources}")});
            }
            result.push(item);
        }
        result
    }
}

fn excluded(p: &Page) -> bool {
    p.deleted_at.is_some()
        || is_encrypted_markdown(&p.markdown)
        || tag(&p.tags, "archive")
        || tag(&p.tags, "archived")
        || tag(&p.tags, "归档")
        || p.title.trim().ends_with("归档")
}

// This is an explicit attestation by the author, never permission to run code.
fn verified(p: &Page) -> bool {
    tag(&p.tags, "script-verified")
        && !unfinished(&p.tags)
        && (["tie://file/", "tie://path/"]
            .iter()
            .any(|s| p.markdown.contains(s))
            || p.markdown.lines().any(|line| {
                line.trim()
                    .strip_prefix("脚本入口 ")
                    .is_some_and(|entry| !entry.trim().is_empty())
            }))
}

enum Scope<'a> {
    View(&'a ResolvedView, HashSet<&'a str>),
    Root(&'a str),
    Siblings(Option<&'a str>),
    Library,
}

impl<'a> Scope<'a> {
    fn view(view: &'a ResolvedView) -> Self {
        let ids = view
            .members
            .iter()
            .filter(|m| {
                !matches!(m.reason, ViewReason::Link)
                    && (view.view.anchors.is_empty() || !matches!(m.reason, ViewReason::Pin))
            })
            .map(|m| m.id.as_str())
            .collect();
        Self::View(view, ids)
    }
    fn counts(&self, p: &Page, ids: &[&str]) -> bool {
        match self {
            Self::Root(id) => ids.contains(id),
            Self::View(_, members) => members.contains(p.id.as_str()),
            Self::Siblings(id) => id.is_some() && p.parent_id.as_deref() == *id,
            Self::Library => false,
        }
    }
    fn local(&self, p: &Page) -> bool {
        match self {
            Self::View(view, _) => view.members.iter().any(|m| m.id == p.id),
            Self::Root(id) => p.parent_id.as_deref() == Some(id),
            Self::Siblings(id) => id.is_some() && p.parent_id.as_deref() == *id,
            Self::Library => false,
        }
    }
    fn accepts_plan(&self, p: &Page, ids: &[&str], in_library: bool) -> bool {
        if let Self::View(view, _) = self {
            if view.view.excluded_pages.contains(&p.id)
                || view
                    .view
                    .excludes
                    .iter()
                    .any(|id| ids.contains(&id.as_str()))
            {
                return false;
            }
        }
        in_library || self.local(p) || self.counts(p, ids)
    }
}

fn resolve(ws: &LocalWorkspace, id: &str, pages: &[Page]) -> Result<ResolvedView, String> {
    let view = ws
        .list_views()?
        .into_iter()
        .find(|v| v.id == id)
        .ok_or_else(|| format!("视图不存在：{id}"))?;
    let members = tie_local::resolve_members(pages, &view);
    Ok(ResolvedView { view, members })
}

pub(super) fn view(ws: &LocalWorkspace, id: &str) -> Result<Value, String> {
    let pages = ws.load_all(true)?;
    let resolved = resolve(ws, id, &pages)?;
    let reports = Catalog::new(&pages).report(Scope::view(&resolved), None);
    let mut output = serde_json::to_value(resolved).map_err(|e| e.to_string())?;
    if !reports.is_empty() {
        output["playbooks"] = json!(reports);
    }
    Ok(output)
}

pub(super) fn lookup(ws: &LocalWorkspace, args: &Value) -> Result<Value, String> {
    let view = optional_string_arg(args, "view")?;
    let root = optional_string_arg(args, "root")?;
    if view.is_some() && root.is_some() {
        return Err("view 和 root 只能选一个".into());
    }
    let op = operation(super::required_str(args, "operation")?)
        .ok_or("操作名仅支持 1 至 64 个文字、数字、短横线、下划线或点")?;
    let pages = ws.load_all(true)?;
    let index = Catalog::new(&pages);
    let resolved;
    let scope = if let Some(id) = view {
        resolved = resolve(ws, id, &pages)?;
        Scope::view(&resolved)
    } else if let Some(id) = root {
        if index.pages.get(id).and_then(|p| index.lineage(p)).is_none() {
            return Err("找不到有效的项目根页面".into());
        }
        Scope::Root(id)
    } else {
        Scope::Library
    };
    Ok(json!({"playbooks":index.report(scope,Some(&op))}))
}

// Writing the user's page has already succeeded. An unavailable index must
// never make an agent retry the write, or mark its durable status as failed.
pub(super) fn after_write(
    ws: &LocalWorkspace,
    summary: &tie_local::PageSummary,
    result: &mut Value,
) {
    let Some(op) = infer(&summary.title, &summary.tags) else {
        return;
    };
    let capture = marker(&summary.tags, "op:").is_some()
        && marker(&summary.tags, "run:").is_some()
        && summary.parent_id.is_some()
        && !super::expected_version_required()
        && !tag(&summary.tags, "playbook")
        && !unfinished(&summary.tags);
    let check = || -> Result<(), String> {
        let pages = ws.load_all(true)?;
        let index = Catalog::new(&pages);
        let Some(&page) = index.pages.get(summary.id.as_str()) else {
            return Ok(());
        };
        let Some(lineage) = index.lineage(page) else {
            return Ok(());
        };
        let mut reports = report_for_write(ws, &index, &pages, page, &lineage, &op)?;
        let Some(item) = reports.first_mut() else {
            return Ok(());
        };
        // A new version of the source page might have arrived while waiting for
        // the lock. Only an explicit, still-current successful run can opt in.
        if capture && page.updated_at == summary.updated_at && item["state"] == "create" {
            // Do not route an automatic write into a hidden/ambiguous library.
            let existing: Vec<_> = pages
                .iter()
                .filter(|p| {
                    p.parent_id.is_none()
                        && p.deleted_at.is_none()
                        && FOLDERS.contains(&p.title.trim())
                })
                .collect();
            let library_report = index.report(Scope::Library, Some(&op));
            if (!existing.is_empty() && item["draft"]["parentId"].is_null())
                || existing.len() > 1
                || library_report
                    .iter()
                    .any(|report| report["state"] != "collect")
            {
                result["playbookWarning"] =
                    json!("复用方案目录不唯一、不可用或已有视图外方案，请核对后再保存草稿。");
            } else {
                let folder = match existing.first() {
                    Some(folder) => folder.id.clone(),
                    None => {
                        ws.write_page(tie_local::WritePageInput {
                            title: Some(FOLDERS[0].into()),
                            markdown: Some(
                                "保存可复用的操作方案。草稿需要核对来源、适用范围与脚本验证记录。"
                                    .into(),
                            ),
                            tags: Some(vec!["index".into()]),
                            ..Default::default()
                        })?
                        .page
                        .id
                    }
                };
                let created = ws.write_page(tie_local::WritePageInput {
                    title: Some(format!("操作方案 · {op}")),
                    parent_id: Some(Some(folder)),
                    markdown: Some(
                        item["draft"]["markdown"]
                            .as_str()
                            .ok_or("草稿内容无效")?
                            .to_owned(),
                    ),
                    tags: Some(vec!["playbook".into(), format!("op:{op}"), "draft".into()]),
                    kind: Some("note".into()),
                    ..Default::default()
                })?;
                item["state"] = json!("review");
                item["next"] = json!("草稿已保存。读取来源，补全适用条件和步骤，验证后用 expectedUpdatedAt 更新原页并去掉 draft。");
                item["matches"] = json!([{"id":created.page.id,"title":created.page.title}]);
                item["createdDraft"] = json!(created.page.id);
                item.as_object_mut().unwrap().remove("draft");
            }
        }
        result["playbooks"] = json!(reports);
        Ok(())
    };
    let outcome = if capture {
        tie_local::with_playbook_lock(ws.root(), check)
    } else {
        let mut check = check;
        check()
    };
    if outcome.is_err() {
        result["playbookWarning"] = json!("原记录已保存，复用检查或草稿登记未完成。请用 tie_playbook 重新查询，不要重复写入原记录。");
    }
}

fn report_for_write(
    ws: &LocalWorkspace,
    index: &Catalog<'_>,
    pages: &[Page],
    page: &Page,
    lineage: &[&str],
    op: &str,
) -> Result<Vec<Value>, String> {
    // Prefer the closest single-project anchor over unrelated pins or a broad
    // workspace view. This also joins devlogs and releases in different folders.
    let mut views = ws.list_views()?;
    views.retain(|v| {
        v.include_subtree && v.anchors.len() == 1 && lineage.contains(&v.anchors[0].as_str())
    });
    views.sort_by_key(|v| {
        (
            lineage.iter().position(|id| *id == v.anchors[0]),
            v.id.clone(),
        )
    });
    for view in views {
        let members = tie_local::resolve_members(pages, &view);
        let resolved = ResolvedView { view, members };
        let scope = Scope::view(&resolved);
        if scope.counts(page, lineage) {
            return Ok(index.report(scope, Some(op)));
        }
        // The closest project's explicit exclusions take precedence over a
        // broader project's view and the fallback to sibling pages.
        if resolved.view.excluded_pages.contains(&page.id)
            || resolved
                .view
                .excludes
                .iter()
                .any(|id| lineage.contains(&id.as_str()))
        {
            return Ok(Vec::new());
        }
    }
    Ok(index.report(Scope::Siblings(page.parent_id.as_deref()), Some(op)))
}
