//! Named views: a lens over existing pages, stored in `.tie/views/<id>.json`.
//!
//! A view does not move pages. Membership is the anchors, optionally their
//! `parent_id` descendants, outgoing links up to `link_depth`, plus pins,
//! minus excluded pages and their descendants.

use crate::api::LocalWorkspace;
use crate::page::{is_encrypted_markdown, new_page_id};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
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
}

fn default_subtree() -> bool { true }
fn default_depth() -> usize { 1 }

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

/// Anchors, subtree, outgoing links, then pins. Excluded pages and their descendants never enter.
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

    let mut excluded = HashSet::new();
    for id in &view.excludes {
        let mut pending = vec![id.clone()];
        while let Some(id) = pending.pop() {
            if !by_id.contains_key(id.as_str()) || !excluded.insert(id.clone()) {
                continue;
            }
            if let Some(children) = by_parent.get(id.as_str()) {
                pending.extend(children.iter().map(|page| page.id.clone()));
            }
        }
    }

    let mut reasons: HashMap<String, ViewReason> = HashMap::new();
    let mut order = Vec::new();

    for id in &view.anchors {
        if !by_id.contains_key(id.as_str()) || excluded.contains(id) {
            continue;
        }
        admit(id, ViewReason::Anchor, &excluded, &by_id, &mut reasons, &mut order);
        if !view.include_subtree {
            continue;
        }
        let mut queue = VecDeque::from([id.clone()]);
        while let Some(parent) = queue.pop_front() {
            for child in by_parent.get(parent.as_str()).into_iter().flatten() {
                if excluded.contains(&child.id) {
                    continue;
                }
                admit(&child.id, ViewReason::Subtree, &excluded, &by_id, &mut reasons, &mut order);
                queue.push_back(child.id.clone());
            }
        }
    }

    let mut frontier = order.clone();
    let depth = view.link_depth.min(4);
    for _hop in 0..depth {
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
        view.title = view.title.trim().to_owned();
        if view.title.is_empty() || view.title.chars().count() > 80 {
            return Err("视图名称需要 1 到 80 个字符".into());
        }
        if view.id.is_empty() {
            view.id = new_view_id();
        }
        if !is_view_id(&view.id) {
            return Err("视图 id 不合法".into());
        }
        view.anchors = dedupe(&view.anchors);
        view.pins = dedupe(&view.pins);
        view.excludes = dedupe(&view.excludes);
        view.link_depth = view.link_depth.min(4);
        if view.anchors.is_empty() {
            return Err("视图至少需要一个锚点页面".into());
        }
        let pages = self.load_all(false)?;
        let known: HashSet<&str> = pages.iter().map(|page| page.id.as_str()).collect();
        if let Some(missing) = view.anchors.iter().find(|id| !known.contains(id.as_str())) {
            return Err(format!("锚点页面不存在：{missing}"));
        }
        view.pins.retain(|id| known.contains(id.as_str()));
        view.excludes.retain(|id| known.contains(id.as_str()));
        let dir = views_dir(self.root());
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        let path = dir.join(format!("{}.json", view.id));
        let body = serde_json::to_string_pretty(&view).map_err(|error| error.to_string())?;
        let temporary = dir.join(format!("{}.json.tmp", view.id));
        fs::write(&temporary, format!("{body}\n")).map_err(|error| error.to_string())?;
        fs::rename(&temporary, &path).map_err(|error| error.to_string())?;
        Ok(view)
    }

    pub fn delete_view(&self, id: &str) -> Result<(), String> {
        if !is_view_id(id) {
            return Err("视图 id 不合法".into());
        }
        let path = views_dir(self.root()).join(format!("{id}.json"));
        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(format!("视图不存在：{id}")),
            Err(error) => Err(error.to_string()),
        }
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
            ("pin", ViewReason::Pin),
        ]);
        definition.link_depth = 2;
        let second = resolve_members(&pages, &definition);
        assert!(second.iter().any(|member| member.id == "far" && member.reason == ViewReason::Link));
        assert!(!second.iter().any(|member| member.id == "noise"));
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
}
