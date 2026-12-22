//! 分享访问：服务器通过 `tie mcp --scope` 只开放视图里的页面，每个视图有各自的权限。
//! `views` 用视图成员规则；旧的 `roots` 仍表示整棵子树。
//! 用参数而不是环境变量：不认识这个参数的旧 CLI 会直接拒绝运行，不会退回整库访问。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;

use serde_json::{json, Value};
use tie_local::{resolve_members, LocalWorkspace, Page, ViewDefinition};

const MAX_DEPTH: usize = 256;
const READ_TOOLS: &[&str] = &[
    "tie_doctor", "tie_search", "tie_list_recent", "tie_tree", "tie_get", "tie_history", "tie_revision_get",
    "tie_diff", "tie_changes", "tie_signal_list",
];
const COMMENT_TOOLS: &[&str] = &["tie_signal_add", "tie_signal_resolve"];
const EDIT_TOOLS: &[&str] = &["tie_write", "tie_restore"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Role {
    Reader = 1,
    Commenter = 2,
    Editor = 3,
}

impl Role {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "reader" => Some(Self::Reader),
            "commenter" => Some(Self::Commenter),
            "editor" => Some(Self::Editor),
            _ => None,
        }
    }
}

#[derive(Debug, Default)]
pub struct Scope {
    roots: HashMap<String, Role>,
    views: Vec<(Role, ViewDefinition)>,
}

static SCOPE: OnceLock<Option<Scope>> = OnceLock::new();

pub fn install(raw: Option<String>) -> Result<(), String> {
    let scope = raw.map(|raw| Scope::parse(&raw)).transpose()?;
    SCOPE.set(scope).map_err(|_| "分享范围只能设置一次".to_owned())
}

pub fn current() -> Result<Option<&'static Scope>, String> {
    Ok(SCOPE.get().and_then(Option::as_ref))
}

impl Scope {
    pub fn parse(raw: &str) -> Result<Self, String> {
        let value: Value = serde_json::from_str(raw).map_err(|_| "分享范围格式无效".to_owned())?;
        let mut scope = Self::default();
        if let Some(roots) = value.get("roots").and_then(Value::as_object) {
            for (id, role) in roots {
                let role = role.as_str().and_then(Role::parse).ok_or("分享范围里的权限无效")?;
                scope.roots.insert(id.clone(), role);
            }
        }
        if let Some(views) = value.get("views").and_then(Value::as_array) {
            for view in views {
                scope.views.push(parse_view(view)?);
            }
        }
        if scope.roots.is_empty() && scope.views.is_empty() {
            return Err("分享范围缺少 views".into());
        }
        Ok(scope)
    }

    pub fn is_root(&self, page_id: &str) -> bool {
        self.roots.contains_key(page_id) || self.views.iter().any(|(_, view)| {
            view.anchors.iter().any(|id| id == page_id) || view.pins.iter().any(|id| id == page_id)
        })
    }

    /// 沿父链找到所在分享子树的最高权限；起始页面已进回收站的子树不再开放。
    pub fn role_of(&self, ws: &LocalWorkspace, page_id: &str) -> Result<Option<Role>, String> {
        let mut role = self.legacy_role(ws, page_id)?;
        if self.views.is_empty() { return Ok(role); }
        let pages = ws.load_all(false)?;
        for (granted, view) in &self.views {
            if resolve_members(&pages, view).iter().any(|member| member.id == page_id) {
                role = role.max(Some(*granted));
            }
        }
        Ok(role)
    }

    fn legacy_role(&self, ws: &LocalWorkspace, page_id: &str) -> Result<Option<Role>, String> {
        let mut role = None;
        let mut current = Some(page_id.to_owned());
        let mut seen = HashSet::new();
        for _ in 0..MAX_DEPTH {
            let Some(id) = current.take() else { break };
            if !seen.insert(id.clone()) { break; }
            let Some(page) = ws.get_by_id(&id)? else { break };
            if let Some(&granted) = self.roots.get(&id) {
                if page.deleted_at.is_some() { return Ok(role); }
                role = role.max(Some(granted));
            }
            current = page.parent_id;
        }
        Ok(role)
    }

    pub fn require(&self, ws: &LocalWorkspace, page_id: &str, minimum: Role) -> Result<(), String> {
        match self.role_of(ws, page_id)? {
            None => Err("页面不存在".into()),
            Some(role) if role < minimum => Err(match minimum {
                Role::Editor => "没有编辑这一页的权限",
                _ => "没有评论这一页的权限",
            }.into()),
            Some(_) => Ok(()),
        }
    }

    pub fn page_ids(&self, ws: &LocalWorkspace) -> Result<HashSet<String>, String> {
        let pages = ws.load_all(false)?;
        let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
        for page in &pages {
            if let Some(parent) = page.parent_id.as_deref() {
                children.entry(parent).or_default().push(page.id.as_str());
            }
        }
        let alive: HashSet<&str> = pages.iter().map(|page| page.id.as_str()).collect();
        let mut ids = HashSet::new();
        let mut pending: Vec<&str> = self.roots.keys().map(String::as_str).filter(|id| alive.contains(id)).collect();
        while let Some(id) = pending.pop() {
            if ids.insert(id.to_owned()) {
                pending.extend(children.get(id).into_iter().flatten().copied());
            }
        }
        for (_, view) in &self.views {
            ids.extend(resolve_members(&pages, view).into_iter().map(|member| member.id));
        }
        Ok(ids)
    }

    fn editor_views(&self) -> impl Iterator<Item = &ViewDefinition> {
        self.views.iter().filter(|(role, _)| *role >= Role::Editor).map(|(_, view)| view)
    }

    fn remains_visible(&self, pages: &[Page], page_id: &str, parent_id: Option<String>) -> bool {
        let mut pages = pages.to_vec();
        if let Some(page) = pages.iter_mut().find(|page| page.id == page_id) {
            page.parent_id = parent_id;
        } else {
            pages.push(blank_page(page_id, parent_id));
        }
        self.editor_views().any(|view| resolve_members(&pages, view).iter().any(|member| member.id == page_id))
    }

    /// 页面 ID 原样核对；标题只在可见范围里匹配，避免借同名页面越界。
    pub fn resolve(&self, ws: &LocalWorkspace, key: &str) -> Result<String, String> {
        if ws.get_by_id(key)?.is_some() {
            return Ok(key.to_owned());
        }
        let ids = self.page_ids(ws)?;
        let mut matches = ws.load_all(false)?.into_iter()
            .filter(|page| ids.contains(&page.id) && page.title.eq_ignore_ascii_case(key.trim()));
        match (matches.next(), matches.next()) {
            (Some(page), None) => Ok(page.id),
            (Some(_), Some(_)) => Err("页面标题不唯一，请使用页面ID".into()),
            _ => Err("页面不存在".into()),
        }
    }

    /// 调用前核对工具和目标页面，返回改写后的参数（标题换成页面 ID）。
    pub fn authorize(&self, ws: &LocalWorkspace, name: &str, args: &Value) -> Result<Value, String> {
        let minimum = if READ_TOOLS.contains(&name) {
            Role::Reader
        } else if COMMENT_TOOLS.contains(&name) {
            Role::Commenter
        } else if EDIT_TOOLS.contains(&name) {
            Role::Editor
        } else {
            return Err("通过分享访问时不能使用这个工具".into());
        };
        if args.get("view").is_some_and(|view| !view.is_null()) {
            return Err("通过分享访问时不能使用视图".into());
        }
        let mut args = args.clone();
        match name {
            "tie_doctor" | "tie_search" | "tie_list_recent" | "tie_tree" => {}
            "tie_write" => self.authorize_write(ws, &args)?,
            _ => {
                let key = args.get("id_or_title").and_then(Value::as_str).ok_or("缺少 id_or_title")?;
                let page_id = self.resolve(ws, key)?;
                self.require(ws, &page_id, minimum)?;
                if name == "tie_restore" {
                    let revision_id = args.get("revisionId").and_then(Value::as_str).ok_or("缺少 revisionId")?;
                    let revision = ws.get_revision(&page_id, revision_id)?;
                    let current = ws.get_by_id(&page_id)?.ok_or("页面不存在")?;
                    if revision.parent_id != current.parent_id {
                        return Err("这个版本在别的位置，恢复会移动页面；通过分享访问时不能这样恢复".into());
                    }
                }
                args["id_or_title"] = json!(page_id);
            }
        }
        Ok(args)
    }

    fn authorize_write(&self, ws: &LocalWorkspace, args: &Value) -> Result<(), String> {
        if args.get("matchTitle").and_then(Value::as_bool).unwrap_or(false) || args.get("parentTitle").is_some_and(|value| !value.is_null()) {
            return Err("通过分享访问时请用 pageId 和 parentId 指定页面，不能按标题匹配".into());
        }
        let parent = match args.get("parentId") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(Value::String(id)) => Some(Some(id.trim().to_owned()).filter(|id| !id.is_empty())),
            Some(_) => return Err("parentId 必须是页面 ID 或 null".into()),
        };
        let existing = match args.get("pageId").and_then(Value::as_str) {
            Some(id) => Some(ws.get_by_id(id)?.ok_or("页面不存在")?),
            None => None,
        };
        if let Some(page) = &existing {
            self.require(ws, &page.id, Role::Editor)?;
            let Some(next) = parent else { return Ok(()) };
            if next == page.parent_id { return Ok(()); }
            if self.is_root(&page.id) {
                return Err("分享给你的起始页面不能移动".into());
            }
            let next = next.ok_or("只能把页面移到有编辑权限的分享页面下面")?;
            self.require(ws, &next, Role::Editor).map_err(|_| "只能把页面移到有编辑权限的分享页面下面".to_owned())?;
            if !self.views.is_empty() {
                let pages = ws.load_all(false)?;
                if !self.remains_visible(&pages, &page.id, Some(next.clone())) {
                    return Err("只能把页面移到有编辑权限的分享页面下面".into());
                }
            }
            if self.chain_includes(ws, &next, &page.id)? {
                return Err("不能把页面移到它自己的子页面下".into());
            }
            return Ok(());
        }
        let parent = parent.flatten().ok_or("通过分享访问新建页面时需要 parentId，并且要在有编辑权限的分享页面下面")?;
        self.require(ws, &parent, Role::Editor).map_err(|_| "只能在有编辑权限的分享页面下面新建页面".to_owned())?;
        if !self.views.is_empty() {
            let pages = ws.load_all(false)?;
            let created = format!("pg_share_probe_{parent}");
            if !self.remains_visible(&pages, &created, Some(parent)) {
                return Err("只能在有编辑权限的分享页面下面新建页面".into());
            }
        }
        Ok(())
    }

    fn chain_includes(&self, ws: &LocalWorkspace, start: &str, target: &str) -> Result<bool, String> {
        let mut current = Some(start.to_owned());
        let mut seen = HashSet::new();
        for _ in 0..MAX_DEPTH {
            let Some(id) = current.take() else { break };
            if id == target { return Ok(true); }
            if !seen.insert(id.clone()) { break; }
            current = ws.get_by_id(&id)?.and_then(|page| page.parent_id);
        }
        Ok(false)
    }

    /// 搜索结果的分类路径里去掉分享范围外的祖先。
    pub fn trim_breadcrumbs(&self, ids: &HashSet<String>, hits: &mut Value) {
        let list = match hits {
            Value::Array(list) => list,
            Value::Object(map) => match map.get_mut("results") {
                Some(Value::Array(list)) => list,
                _ => return,
            },
            _ => return,
        };
        for hit in list {
            if let Some(Value::Array(crumbs)) = hit.get_mut("breadcrumb") {
                crumbs.retain(|crumb| crumb.get("id").and_then(Value::as_str).is_some_and(|id| ids.contains(id)));
            }
        }
    }
}

fn string_list(value: &Value, key: &str) -> Result<Vec<String>, String> {
    match value.get(key) {
        None => Ok(Vec::new()),
        Some(Value::Array(items)) => items.iter()
            .map(|item| item.as_str().map(str::to_owned).ok_or_else(|| "分享范围里的页面无效".to_owned()))
            .collect(),
        Some(_) => Err("分享范围里的页面无效".into()),
    }
}

fn parse_view(value: &Value) -> Result<(Role, ViewDefinition), String> {
    let role = value.get("role").and_then(Value::as_str).and_then(Role::parse).ok_or("分享范围里的权限无效")?;
    let link_depth = match value.get("linkDepth") {
        None => 0,
        Some(Value::Number(number)) => number.as_u64().filter(|depth| *depth <= 4).ok_or("引用层数无效")? as usize,
        Some(_) => return Err("引用层数无效".into()),
    };
    Ok((role, ViewDefinition {
        id: "view_share0000000000".into(),
        title: "分享".into(),
        anchors: string_list(value, "anchors")?,
        include_subtree: value.get("includeSubtree").and_then(Value::as_bool).unwrap_or(false),
        link_depth,
        pins: string_list(value, "pins")?,
        excludes: string_list(value, "excludes")?,
        excluded_pages: string_list(value, "excludedPages")?,
        purpose: String::new(),
        notes: BTreeMap::new(),
    }))
}

fn blank_page(id: &str, parent_id: Option<String>) -> Page {
    Page {
        id: id.to_owned(),
        title: String::new(),
        icon: String::new(),
        parent_id,
        sort_key: 0,
        markdown: String::new(),
        tags: Vec::new(),
        created_at: String::new(),
        updated_at: String::new(),
        deleted_at: None,
        storage_source_id: String::new(),
        storage_source_ids: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_roots_and_rejects_unknown_roles() {
        let scope = Scope::parse(r#"{"roots":{"pg_a":"editor","pg_b":"reader"}}"#).unwrap();
        assert!(scope.is_root("pg_a"));
        assert_eq!(scope.roots["pg_b"], Role::Reader);
        assert!(Scope::parse(r#"{"roots":{"pg_a":"owner"}}"#).is_err());
        assert!(Scope::parse("[]").is_err());
        let view = Scope::parse(r#"{"views":[{"role":"reader","anchors":["pg_a"]}]}"#).unwrap();
        assert!(view.is_root("pg_a"));
        assert!(!view.views[0].1.include_subtree);
        assert!(Scope::parse(r#"{"views":[]}"#).is_err());
    }
}
