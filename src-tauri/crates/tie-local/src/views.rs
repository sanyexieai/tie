//! Named views: a lens over existing pages, stored in `.tie/views/<id>.json`.
//!
//! A view does not move pages. Membership is the anchors, optionally their
//! `parent_id` descendants, outgoing links up to `link_depth`, plus pins,
//! minus excluded pages and branches. Notes are optional annotations supplied
//! by a person or an Agent, not a condition of view membership.

use crate::api::LocalWorkspace;
use crate::page::{is_encrypted_markdown, new_page_id};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use tie_common::Page;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ViewDefinition {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub anchors: Vec<String>,
    #[serde(default = "default_subtree")]
    pub include_subtree: bool,
    #[serde(default = "default_depth")]
    pub link_depth: usize,
    #[serde(default)]
    pub pins: Vec<String>,
    #[serde(default)]
    pub excludes: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub excluded_pages: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub purpose: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub notes: BTreeMap<String, String>,
}

fn default_subtree() -> bool { true }
fn default_depth() -> usize { 1 }

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ViewMembersPatch {
    #[serde(default)]
    pub add: Vec<String>,
    #[serde(default)]
    pub unpin: Vec<String>,
    #[serde(default)]
    pub exclude: Vec<String>,
    #[serde(default)]
    pub exclude_subtrees: Vec<String>,
    #[serde(default)]
    pub restore: Vec<String>,
    #[serde(default)]
    pub notes: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ViewReason {
    Anchor,
    Subtree,
    Link,
    Pin,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ViewMember {
    pub id: String,
    pub title: String,
    pub reason: ViewReason,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedView {
    pub view: ViewDefinition,
    pub members: Vec<ViewMember>,
}

fn views_dir(root: &Path) -> PathBuf {
    root.join(".tie").join("views")
}

pub fn is_view_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("view_") else { return false };
    rest.len() == 16 && rest.chars().all(|character| character.is_ascii_hexdigit())
}

fn new_view_id() -> String {
    new_page_id().replacen("pg_", "view_", 1)
}

fn admit(
    id: &str,
    reason: ViewReason,
    excluded: &HashSet<String>,
    by_id: &HashMap<&str, &Page>,
    reasons: &mut HashMap<String, ViewReason>,
    order: &mut Vec<String>,
) {
    if excluded.contains(id) || reasons.contains_key(id) || !by_id.contains_key(id) {
        return;
    }
    reasons.insert(id.to_owned(), reason);
    order.push(id.to_owned());
}

fn dedupe(ids: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    ids.iter().map(|id| id.trim().to_owned()).filter(|id| !id.is_empty() && seen.insert(id.clone())).collect()
}

/// Serialize a view write across the desktop, CLI, and synchronization processes.
pub fn with_view_lock<T>(root: &Path, id: &str, run: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    if !is_view_id(id) {
        return Err("视图 id 不合法".into());
    }
    crate::io::with_page_lock(root, id, run)
}

/// Branch exclusions stop traversal; a single-page exclusion still allows its children.
pub fn resolve_members(pages: &[Page], view: &ViewDefinition) -> Vec<ViewMember> {
    let live: Vec<&Page> = pages.iter().filter(|page| page.deleted_at.is_none()).collect();
    let by_id: HashMap<&str, &Page> = live.iter().map(|page| (page.id.as_str(), *page)).collect();
    let owned: HashMap<String, Page> = live.iter().map(|page| (page.id.clone(), (*page).clone())).collect();
    let mut by_title: HashMap<String, String> = HashMap::new();
    for page in &live {
        by_title.insert(page.title.to_lowercase(), page.id.clone());
    }
    let mut by_parent: HashMap<&str, Vec<&Page>> = HashMap::new();
    for page in &live {
        if let Some(parent) = page.parent_id.as_deref() {
            by_parent.entry(parent).or_default().push(*page);
        }
    }
    for children in by_parent.values_mut() {
        children.sort_by(|a, b| a.sort_key.cmp(&b.sort_key).then_with(|| a.title.cmp(&b.title)).then_with(|| a.id.cmp(&b.id)));
    }

    let mut excluded_branches = HashSet::new();
    for id in &view.excludes {
        let mut pending = vec![id.clone()];
        while let Some(id) = pending.pop() {
            if !by_id.contains_key(id.as_str()) || !excluded_branches.insert(id.clone()) {
                continue;
            }
            if let Some(children) = by_parent.get(id.as_str()) {
                pending.extend(children.iter().map(|page| page.id.clone()));
            }
        }
    }
    let mut excluded = excluded_branches.clone();
    excluded.extend(view.excluded_pages.iter().cloned());

    let mut reasons: HashMap<String, ViewReason> = HashMap::new();
    let mut order = Vec::new();

    for id in &view.anchors {
        if !by_id.contains_key(id.as_str()) || excluded_branches.contains(id) {
            continue;
        }
        admit(id, ViewReason::Anchor, &excluded, &by_id, &mut reasons, &mut order);
        if !view.include_subtree {
            continue;
        }
        let mut queue = VecDeque::from([id.clone()]);
        while let Some(parent) = queue.pop_front() {
            for child in by_parent.get(parent.as_str()).into_iter().flatten() {
                if excluded_branches.contains(&child.id) {
                    continue;
                }
                admit(&child.id, ViewReason::Subtree, &excluded, &by_id, &mut reasons, &mut order);
                queue.push_back(child.id.clone());
            }
        }
    }

    let mut frontier = order.clone();
    // link_depth 大于 0 就跟随全部出链，不再按层数截断。
    let hops = if view.link_depth == 0 { 0 } else { 256 };
    for _hop in 0..hops {
        let mut next = BTreeSet::new();
        for id in &frontier {
            let Some(page) = owned.get(id) else { continue };
            if is_encrypted_markdown(&page.markdown) {
                continue;
            }
            for target in LocalWorkspace::extract_outgoing(page, &owned, &by_title) {
                if !reasons.contains_key(&target) && !excluded.contains(&target) && by_id.contains_key(target.as_str()) {
                    next.insert(target);
                }
            }
        }
        if next.is_empty() {
            break;
        }
        frontier = next.into_iter().collect();
        for id in &frontier {
            admit(id, ViewReason::Link, &excluded, &by_id, &mut reasons, &mut order);
        }
    }

    for id in &view.pins {
        admit(id, ViewReason::Pin, &excluded, &by_id, &mut reasons, &mut order);
    }

    order.into_iter().filter_map(|id| {
        Some(ViewMember {
            title: by_id.get(id.as_str())?.title.clone(),
            reason: *reasons.get(&id)?,
            note: view.notes.get(&id).filter(|note| !note.trim().is_empty()).cloned(),
            id,
        })
    }).collect()
}

impl LocalWorkspace {
    pub fn list_views(&self) -> Result<Vec<ViewDefinition>, String> {
        let dir = views_dir(self.root());
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error.to_string()),
        };
        let mut views = Vec::new();
        for entry in entries {
            let path = entry.map_err(|error| error.to_string())?.path();
            let Some(name) = path.file_stem().and_then(|name| name.to_str()) else { continue };
            if !is_view_id(name) || path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                continue;
            }
            let text = fs::read_to_string(&path).map_err(|error| error.to_string())?;
            let Ok(view) = serde_json::from_str::<ViewDefinition>(&text) else { continue };
            if view.id == name {
                views.push(view);
            }
        }
        views.sort_by(|a, b| a.title.cmp(&b.title).then_with(|| a.id.cmp(&b.id)));
        Ok(views)
    }

    pub fn save_view(&self, mut view: ViewDefinition) -> Result<ViewDefinition, String> {
        if view.id.is_empty() {
            view.id = new_view_id();
        }
        let id = view.id.clone();
        with_view_lock(self.root(), &id, || self.save_view_locked(view, false))
    }

    /// Replication preserves stored choices even when their pages have since disappeared.
    pub fn replicate_view(&self, view: ViewDefinition) -> Result<ViewDefinition, String> {
        let id = view.id.clone();
        with_view_lock(self.root(), &id, || self.save_view_locked(view, true))
    }

    fn save_view_locked(&self, mut view: ViewDefinition, preserve_missing_references: bool) -> Result<ViewDefinition, String> {
        view.title = view.title.trim().to_owned();
        if view.title.is_empty() || view.title.chars().count() > 80 {
            return Err("视图名称需要 1 到 80 个字符".into());
        }
        view.anchors = dedupe(&view.anchors);
        view.pins = dedupe(&view.pins);
        view.excludes = dedupe(&view.excludes);
        view.excluded_pages = dedupe(&view.excluded_pages);
        view.purpose = view.purpose.trim().to_owned();
        view.link_depth = view.link_depth.min(4);
        view.notes.retain(|_, note| {
            *note = note.trim().to_owned();
            !note.is_empty()
        });
        if !preserve_missing_references {
            let pages = self.load_all(false)?;
            let existing = self.list_views()?.into_iter().find(|saved| saved.id == view.id);
            let mut known: HashSet<&str> = pages.iter().map(|page| page.id.as_str()).collect();
            // Deleted pages may return after restore or sync; preserve the view's saved choices.
            if let Some(existing) = &existing {
                known.extend(existing.anchors.iter().chain(&existing.pins).chain(&existing.excludes)
                    .chain(&existing.excluded_pages).chain(existing.notes.keys()).map(String::as_str));
            }
            if let Some(missing) = view.anchors.iter().find(|id| !known.contains(id.as_str())) {
                return Err(format!("锚点页面不存在：{missing}"));
            }
            view.pins.retain(|id| known.contains(id.as_str()));
            view.excludes.retain(|id| known.contains(id.as_str()));
            view.excluded_pages.retain(|id| known.contains(id.as_str()));
            view.notes.retain(|id, _| known.contains(id.as_str()));
        }
        let dir = views_dir(self.root());
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        let path = dir.join(format!("{}.json", view.id));
        let body = serde_json::to_string_pretty(&view).map_err(|error| error.to_string())?;
        let temporary = dir.join(format!("{}.json.tmp", view.id));
        fs::write(&temporary, format!("{body}\n")).map_err(|error| error.to_string())?;
        fs::rename(&temporary, &path).map_err(|error| error.to_string())?;
        Ok(view)
    }

    pub fn update_view_members(&self, id: &str, patch: ViewMembersPatch) -> Result<ViewDefinition, String> {
        with_view_lock(self.root(), id, || self.update_view_members_locked(id, patch))
    }

    fn update_view_members_locked(&self, id: &str, patch: ViewMembersPatch) -> Result<ViewDefinition, String> {
        let mut view = self.list_views()?.into_iter().find(|view| view.id == id)
            .ok_or_else(|| format!("视图不存在：{id}"))?;
        let pages = self.load_all(false)?;
        let known: HashSet<&str> = pages.iter().map(|page| page.id.as_str()).collect();
        for page_id in patch.add.iter().chain(&patch.exclude).chain(&patch.exclude_subtrees)
            .chain(patch.notes.iter().filter(|(_, note)| !note.trim().is_empty()).map(|(id, _)| id)) {
            if !known.contains(page_id.trim()) {
                return Err(format!("页面不存在：{page_id}"));
            }
        }
        let restore: HashSet<_> = patch.restore.iter().map(|id| id.trim()).collect();
        view.excluded_pages.retain(|id| !restore.contains(id.as_str()));
        view.excludes.retain(|id| !restore.contains(id.as_str()));
        let unpin: HashSet<_> = patch.unpin.iter().map(|id| id.trim()).collect();
        view.pins.retain(|id| !unpin.contains(id.as_str()));
        // Membership changes never silently undo an explicit exclusion.
        view.pins.extend(patch.add);
        view.excluded_pages.extend(patch.exclude);
        view.excludes.extend(patch.exclude_subtrees);
        for (page_id, note) in patch.notes {
            let page_id = page_id.trim().to_owned();
            if note.trim().is_empty() {
                view.notes.remove(&page_id);
            } else {
                view.notes.insert(page_id, note);
            }
        }
        self.save_view_locked(view, false)
    }

    pub fn delete_view(&self, id: &str) -> Result<(), String> {
        with_view_lock(self.root(), id, || {
            let path = views_dir(self.root()).join(format!("{id}.json"));
            match fs::remove_file(&path) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(format!("视图不存在：{id}")),
                Err(error) => Err(error.to_string()),
            }
        })
    }

    pub fn resolve_view(&self, id: &str) -> Result<ResolvedView, String> {
        let view = self.list_views()?.into_iter().find(|view| view.id == id).ok_or_else(|| format!("视图不存在：{id}"))?;
        let members = resolve_members(&self.load_all(true)?, &view);
        Ok(ResolvedView { view, members })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::WritePageInput;

    fn page(id: &str, title: &str, parent: Option<&str>, markdown: &str) -> Page {
        Page {
            id: id.into(),
            title: title.into(),
            icon: String::new(),
            parent_id: parent.map(str::to_owned),
            sort_key: 1,
            markdown: markdown.into(),
            tags: Vec::new(),
            created_at: String::new(),
            updated_at: String::new(),
            deleted_at: None,
            storage_source_id: String::new(),
            storage_source_ids: Vec::new(),
        }
    }

    fn view(anchors: &[&str]) -> ViewDefinition {
        ViewDefinition {
            id: "view_0123456789abcdef".into(),
            title: "方案".into(),
            anchors: anchors.iter().map(|id| (*id).to_owned()).collect(),
            include_subtree: true,
            link_depth: 1,
            pins: Vec::new(),
            excludes: Vec::new(),
            excluded_pages: Vec::new(),
            purpose: String::new(),
            notes: BTreeMap::new(),
        }
    }

    #[test]
    fn members_follow_subtree_links_and_pins_then_honor_excludes() {
        let pages = vec![
            page("plan", "方案", None, "见 tie://page/note 和 [[别处]]"),
            page("child", "子页", Some("plan"), "tie://page/secret"),
            page("note", "笔记", None, "tie://page/far"),
            page("far", "更远", None, ""),
            page("other", "别处", None, ""),
            page("noise", "噪音", Some("plan"), ""),
            page("pin", "固定", None, ""),
            page("secret", "秘密", None, ""),
        ];
        let mut definition = view(&["plan"]);
        definition.pins = vec!["pin".into()];
        definition.excludes = vec!["noise".into()];
        let members = resolve_members(&pages, &definition);
        let ids: Vec<_> = members.iter().map(|member| (member.id.as_str(), member.reason)).collect();
        assert_eq!(ids, [
            ("plan", ViewReason::Anchor),
            ("child", ViewReason::Subtree),
            ("note", ViewReason::Link),
            ("other", ViewReason::Link),
            ("secret", ViewReason::Link),
            ("far", ViewReason::Link),
            ("pin", ViewReason::Pin),
        ]);
        definition.link_depth = 0;
        let without_links = resolve_members(&pages, &definition);
        assert!(!without_links.iter().any(|member| member.id == "far" || member.id == "note"));
        assert!(!without_links.iter().any(|member| member.id == "noise"));
    }

    #[test]
    fn locked_pages_do_not_contribute_links_and_excluded_anchor_drops_its_subtree() {
        let mut locked = page("plan", "方案", None, "tie://page/note");
        locked.markdown = format!("{}\n", crate::ENCRYPTED_MARKDOWN_PREFIX);
        assert!(is_encrypted_markdown(&locked.markdown));
        let pages = vec![locked, page("note", "笔记", None, ""), page("child", "子页", Some("plan"), "")];
        let members = resolve_members(&pages, &view(&["plan"]));
        assert_eq!(members.iter().map(|member| member.id.as_str()).collect::<Vec<_>>(), ["plan", "child"]);
        let mut definition = view(&["plan"]);
        definition.excludes = vec!["plan".into()];
        assert!(resolve_members(&pages, &definition).is_empty());
    }

    #[test]
    fn single_page_exclusion_keeps_descendants_and_branch_exclusion_drops_them() {
        let pages = vec![
            page("root", "项目", None, ""),
            page("child", "方案", Some("root"), ""),
            page("grandchild", "细节", Some("child"), ""),
        ];
        let mut definition = view(&["root"]);
        definition.excluded_pages = vec!["root".into(), "child".into()];
        assert_eq!(resolve_members(&pages, &definition).iter().map(|member| member.id.as_str()).collect::<Vec<_>>(), ["grandchild"]);
        definition.excludes = vec!["child".into()];
        assert!(resolve_members(&pages, &definition).is_empty());
    }

    #[test]
    fn empty_views_and_unlinked_page_collections_need_no_notes_or_anchor() {
        let dir = std::env::temp_dir().join(format!("tie-view-collection-{}", new_page_id()));
        let ws = LocalWorkspace::init(&dir, "src_views").unwrap();
        let first = ws.write_page(WritePageInput { title: Some("项目甲".into()), markdown: Some("甲项目的方法".into()), ..Default::default() }).unwrap().page;
        let second = ws.write_page(WritePageInput { title: Some("项目乙".into()), markdown: Some("乙项目的方法".into()), ..Default::default() }).unwrap().page;
        let first_before = serde_json::to_value(ws.get_by_id(&first.id).unwrap()).unwrap();
        let second_before = serde_json::to_value(ws.get_by_id(&second.id).unwrap()).unwrap();
        let mut definition = view(&[]);
        definition.id.clear();
        definition.include_subtree = false;
        definition.link_depth = 0;
        let empty = ws.save_view(definition).unwrap();
        assert!(ws.resolve_view(&empty.id).unwrap().members.is_empty());
        let saved = ws.update_view_members(&empty.id, ViewMembersPatch { add: vec![first.id.clone(), second.id.clone()], ..Default::default() }).unwrap();
        assert!(saved.anchors.is_empty());
        assert!(saved.notes.is_empty());
        assert!(saved.purpose.is_empty());
        let resolved = ws.resolve_view(&saved.id).unwrap();
        assert_eq!(resolved.members.iter().map(|member| member.id.as_str()).collect::<Vec<_>>(), [first.id.as_str(), second.id.as_str()]);
        assert!(resolved.members.iter().all(|member| member.reason == ViewReason::Pin && member.note.is_none()));
        assert_eq!(serde_json::to_value(ws.get_by_id(&first.id).unwrap()).unwrap(), first_before);
        assert_eq!(serde_json::to_value(ws.get_by_id(&second.id).unwrap()).unwrap(), second_before);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn incremental_updates_preserve_choices_and_require_explicit_restore() {
        let dir = std::env::temp_dir().join(format!("tie-view-update-{}", new_page_id()));
        let ws = LocalWorkspace::init(&dir, "src_views").unwrap();
        let first = ws.write_page(WritePageInput { title: Some("原项目".into()), ..Default::default() }).unwrap().page.id;
        let second = ws.write_page(WritePageInput { title: Some("参考项目".into()), ..Default::default() }).unwrap().page.id;
        let mut definition = view(&[&first]);
        definition.id.clear();
        definition.pins = vec![second.clone()];
        let saved = ws.save_view(definition).unwrap();
        ws.update_view_members(&saved.id, ViewMembersPatch { exclude: vec![second.clone()], ..Default::default() }).unwrap();
        let still_excluded = ws.update_view_members(&saved.id, ViewMembersPatch {
            add: vec![second.clone()],
            notes: BTreeMap::from([(first.clone(), "核心方案".into()), (second.clone(), "参考另一个项目的取舍".into())]),
            ..Default::default()
        }).unwrap();
        assert_eq!(still_excluded.excluded_pages, [second.clone()]);
        assert_eq!(ws.resolve_view(&saved.id).unwrap().members.iter().map(|member| member.id.as_str()).collect::<Vec<_>>(), [first.as_str()]);
        ws.update_view_members(&saved.id, ViewMembersPatch { restore: vec![second.clone()], ..Default::default() }).unwrap();
        let resolved = ws.resolve_view(&saved.id).unwrap();
        assert_eq!(resolved.members[1].note.as_deref(), Some("参考另一个项目的取舍"));
        ws.update_view_members(&saved.id, ViewMembersPatch {
            unpin: vec![second.clone()],
            notes: BTreeMap::from([(second.clone(), String::new())]),
            ..Default::default()
        }).unwrap();
        let after = ws.list_views().unwrap().remove(0);
        assert!(!after.pins.contains(&second));
        assert!(!after.notes.contains_key(&second));
        assert_eq!(after.notes.get(&first).map(String::as_str), Some("核心方案"));
        let before = fs::read(views_dir(&dir).join(format!("{}.json", saved.id))).unwrap();
        assert!(ws.update_view_members(&saved.id, ViewMembersPatch { add: vec!["missing".into()], notes: BTreeMap::from([(first, "不能部分保存".into())]), ..Default::default() }).is_err());
        assert_eq!(fs::read(views_dir(&dir).join(format!("{}.json", saved.id))).unwrap(), before);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_round_trip_rejects_missing_anchors_and_bad_ids() {
        let dir = std::env::temp_dir().join(format!("tie-views-{}", new_page_id()));
        let ws = LocalWorkspace::init(&dir, "src_views").unwrap();
        let id = ws.write_page(WritePageInput { title: Some("方案".into()), markdown: Some("正文 tie://page/missing".into()), ..Default::default() }).unwrap().page.id;
        let saved = ws.save_view(ViewDefinition {
            id: String::new(),
            title: " 方案 ".into(),
            anchors: vec![id.clone()],
            include_subtree: true,
            link_depth: 9,
            pins: vec!["missing".into()],
            excludes: Vec::new(),
            excluded_pages: Vec::new(),
            purpose: String::new(),
            notes: BTreeMap::new(),
        }).unwrap();
        assert!(is_view_id(&saved.id));
        assert_eq!(saved.title, "方案");
        assert_eq!(saved.link_depth, 4);
        assert!(saved.pins.is_empty());
        assert_eq!(ws.list_views().unwrap(), vec![saved.clone()]);
        assert_eq!(ws.resolve_view(&saved.id).unwrap().members[0].id, id);
        assert!(ws.save_view(ViewDefinition { anchors: vec!["missing".into()], ..saved.clone() }).unwrap_err().contains("不存在"));
        assert!(ws.save_view(ViewDefinition { id: "../x".into(), ..saved.clone() }).is_err());
        ws.delete_view(&saved.id).unwrap();
        assert!(ws.list_views().unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn saved_references_survive_page_deletion_and_unrelated_view_updates() {
        let dir = std::env::temp_dir().join(format!("tie-view-deleted-{}", new_page_id()));
        let ws = LocalWorkspace::init(&dir, "src_views").unwrap();
        let first = ws.write_page(WritePageInput { title: Some("原项目".into()), ..Default::default() }).unwrap().page.id;
        let second = ws.write_page(WritePageInput { title: Some("参考项目".into()), ..Default::default() }).unwrap().page.id;
        let mut definition = view(&[&first]);
        definition.id.clear();
        definition.pins = vec![first.clone()];
        definition.excludes = vec![first.clone()];
        definition.excluded_pages = vec![first.clone()];
        definition.notes.insert(first.clone(), "恢复后仍可参考".into());
        let mut saved = ws.save_view(definition).unwrap();
        ws.soft_delete(&first).unwrap();
        saved.title = "整理后的视图".into();
        let renamed = ws.save_view(saved.clone()).unwrap();
        assert_eq!(renamed, saved);
        let updated = ws.update_view_members(&saved.id, ViewMembersPatch { add: vec![second.clone()], ..Default::default() }).unwrap();
        assert_eq!(updated.anchors, [first.clone()]);
        assert_eq!(updated.pins, [first.clone(), second]);
        assert_eq!(updated.excludes, [first.clone()]);
        assert_eq!(updated.excluded_pages, [first.clone()]);
        assert_eq!(updated.notes.get(&first).map(String::as_str), Some("恢复后仍可参考"));
        assert!(ws.save_view(ViewDefinition { anchors: vec!["missing".into()], ..updated }).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn replication_keeps_missing_references_without_relaxing_normal_additions() {
        let dir = std::env::temp_dir().join(format!("tie-view-replica-{}", new_page_id()));
        let ws = LocalWorkspace::init(&dir, "src_views").unwrap();
        let mut definition = view(&["missing_anchor"]);
        definition.pins = vec!["missing_pin".into()];
        definition.excludes = vec!["missing_branch".into()];
        definition.excluded_pages = vec!["missing_page".into()];
        definition.notes.insert("missing_note".into(), " 保留旧说明 ".into());
        definition.purpose = " 恢复旧视图 ".into();
        assert!(ws.save_view(definition.clone()).is_err());
        let saved = ws.replicate_view(definition.clone()).unwrap();
        definition.notes.insert("missing_note".into(), "保留旧说明".into());
        definition.purpose = "恢复旧视图".into();
        assert_eq!(saved, definition);
        assert!(ws.resolve_view(&saved.id).unwrap().members.is_empty());
        assert_eq!(ws.save_view(saved.clone()).unwrap(), saved);
        assert!(ws.save_view(ViewDefinition { anchors: vec!["new_missing_anchor".into()], ..saved.clone() }).is_err());
        assert!(ws.update_view_members(&saved.id, ViewMembersPatch { add: vec!["new_missing_pin".into()], ..Default::default() }).is_err());
        assert_eq!(ws.list_views().unwrap(), [saved.clone()]);
        assert!(ws.replicate_view(ViewDefinition { title: " ".into(), ..saved.clone() }).is_err());
        assert!(ws.replicate_view(ViewDefinition { id: "../bad".into(), ..saved }).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
