//! Per-device, per-login relations for the dedicated private workspace.
//! The document tree, portable archives and the backend sync manifest never contain this index.
use crate::{
    knowledge::{classify, Risk},
    private_workspace,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::Write,
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Entity {
    pub id: String,
    pub name: String,
    pub kind: String,
    revision: String,
    visibility: String,
    editable: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Binding {
    page_id: String,
    entity_ids: Vec<String>,
    revision: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Catalog {
    pub entities: Vec<Entity>,
    bindings: Vec<Binding>,
    empty_revision: String,
}

#[derive(Serialize, Debug)]
pub struct Snapshot {
    pub catalog: Catalog,
    pub revision: String,
}

fn valid_id(id: &str) -> bool {
    (1..=80).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}
impl Catalog {
    fn validate(&self) -> Result<(), String> {
        if self.entities.len() > 10000
            || self.bindings.len() > 50000
            || self.empty_revision != "new"
        {
            return Err("本机关联索引格式或大小无效".into());
        }
        let mut ids = HashSet::new();
        for e in &self.entities {
            if !valid_id(&e.id)
                || !ids.insert(e.id.as_str())
                || e.name.trim().is_empty()
                || e.name.chars().count() > 80
                || e.name.chars().any(char::is_control)
                || !valid_id(&e.revision)
                || e.visibility != "private"
                || !e.editable
                || !matches!(
                    e.kind.as_str(),
                    "team" | "project" | "device" | "account" | "platform" | "environment" | "type"
                )
                || classify(&e.name) == Risk::Credential
            {
                return Err("本机关联对象无效，请使用不含凭据的名称".into());
            }
        }
        let mut pages = HashSet::new();
        for b in &self.bindings {
            let mut distinct = HashSet::new();
            if !b.page_id.starts_with("pg_")
                || !valid_id(&b.page_id)
                || !pages.insert(&b.page_id)
                || !valid_id(&b.revision)
                || b.entity_ids.is_empty()
                || b.entity_ids.len() > 256
                || b.entity_ids
                    .iter()
                    .any(|id| !ids.contains(id.as_str()) || !distinct.insert(id))
            {
                return Err("本机页面关联无效".into());
            }
        }
        Ok(())
    }
    // Resolve OR-of-AND groups before text ranking. A stale ID never broadens the search.
    pub fn restrict(&self, groups: &[Vec<String>]) -> Result<Vec<&str>, String> {
        let ids: HashSet<_> = self.entities.iter().map(|e| &e.id).collect();
        if groups.is_empty()
            || groups.len() > 16
            || groups
                .iter()
                .any(|g| g.is_empty() || g.len() > 16 || g.iter().any(|id| !ids.contains(id)))
        {
            return Err("请重新选择此账号在本机的关联对象".into());
        }
        let selected: Vec<_> = self
            .bindings
            .iter()
            .filter(|binding| {
                groups
                    .iter()
                    .any(|group| group.iter().all(|id| binding.entity_ids.contains(id)))
            })
            .map(|b| b.page_id.as_str())
            .collect();
        if selected.len() > 10000 {
            return Err("本机筛选范围超过一万页，请缩小条件".into());
        }
        Ok(selected)
    }
}

fn location(data: &Path, source_id: &str) -> Result<PathBuf, String> {
    let actual = private_workspace::source(data)?;
    if actual.id != source_id {
        return Err("本机知识所属账号已改变，请重新加载".into());
    }
    Ok(data
        .join("knowledge-relations")
        .join(format!("{}.json", actual.id)))
}
fn encode(catalog: &Catalog) -> Result<(Vec<u8>, String), String> {
    catalog.validate()?;
    let bytes = serde_json::to_vec(catalog).map_err(|e| e.to_string())?;
    let revision = format!("{:x}", Sha256::digest(&bytes));
    Ok((bytes, revision))
}
pub fn read(data: &Path, source_id: &str) -> Result<Snapshot, String> {
    let path = location(data, source_id)?;
    let catalog = match fs::read(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Catalog {
            entities: vec![],
            bindings: vec![],
            empty_revision: "new".into(),
        },
        Err(e) => return Err(e.to_string()),
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|_| "本机关联记录格式无效，未覆盖原文件")?
        }
    };
    let (_, revision) = encode(&catalog)?;
    Ok(Snapshot { catalog, revision })
}
pub fn replace(
    data: &Path,
    source_id: &str,
    expected: &str,
    catalog: Catalog,
) -> Result<Snapshot, String> {
    let path = location(data, source_id)?;
    let (bytes, revision) = encode(&catalog)?;
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path.with_extension("lock"))
        .map_err(|e| e.to_string())?;
    lock.try_lock()
        .map_err(|_| "正在修改本机关联，请稍后重新加载")?;
    if read(data, source_id)?.revision != expected {
        return Err("本机关联已变化，请刷新后重试".into());
    }
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut handle = options.open(&tmp).map_err(|e| e.to_string())?;
    let commit = (|| -> Result<(), String> {
        handle
            .write_all(&bytes)
            .and_then(|_| handle.sync_all())
            .map_err(|e| e.to_string())?;
        drop(handle);
        location(data, source_id)?;
        fs::rename(&tmp, &path).map_err(|e| e.to_string())
    })();
    if let Err(err) = commit {
        let _ = fs::remove_file(tmp);
        return Err(err);
    }
    Ok(Snapshot { catalog, revision })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn private_catalog_is_versioned_and_intersects_groups() {
        let data = std::env::temp_dir().join(format!(
            "private-catalog-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let source = private_workspace::source(&data).unwrap();
        let old = read(&data, &source.id).unwrap();
        let catalog: Catalog = serde_json::from_value(json!({
         "entities":(["p","windows","test","prod","linux"].iter().map(|id|json!({
            "kind":"project","id":id,"name":id,"visibility":"private","revision":"a","editable":true
          })).collect::<Vec<_>>()),
         "bindings":[
           {"pageId":"pg_1","entityIds":["p","windows","test"],"revision":"1"},
           {"pageId":"pg_2","entityIds":["p","windows","prod"],"revision":"2"},
           {"pageId":"pg_3","entityIds":["p","linux","prod"],"revision":"3"}
         ],"emptyRevision":"new"
        }))
        .unwrap();
        let saved = replace(&data, &source.id, &old.revision, catalog.clone()).unwrap();
        assert_eq!(read(&data, &source.id).unwrap().revision, saved.revision);
        assert!(replace(&data, &source.id, &old.revision, catalog.clone()).is_err());
        assert!(read(&data, "../x").is_err());
        assert_eq!(
            catalog
                .restrict(&[
                    vec!["windows".into(), "test".into()],
                    vec!["linux".into(), "prod".into()]
                ])
                .unwrap(),
            vec!["pg_1", "pg_3"]
        );
        assert!(catalog.restrict(&[vec![]]).is_err());
        assert!(catalog.restrict(&[vec!["missing".into()]]).is_err());
        let mut bad = catalog.clone();
        bad.entities[0].name = "password=do-not-save".into();
        assert!(replace(&data, &source.id, &saved.revision, bad).is_err());
        replace(&data, &source.id, &saved.revision, old.catalog).unwrap();
        fs::remove_dir_all(data).unwrap();
    }
}
