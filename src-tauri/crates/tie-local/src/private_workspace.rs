//! Device notes are a separate storage root, never a child of a synchronized tree.
use crate::{backend_session, identity, LocalWorkspace, StorageSource, WorkspaceSnapshot};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs, path::Path};

const PREFIX: &str = "src_local_private_";
const MARK: &str = ".tie/local-only";

pub fn private_id(id: &str) -> bool {
    id.starts_with(PREFIX)
}

pub fn ensure_sync_allowed(root: &Path) -> Result<(), String> {
    if root.join(MARK).try_exists().map_err(|e| e.to_string())? {
        return Err("此工作区仅保存在当前设备，不允许绑定服务器或 Git 同步".into());
    }
    Ok(())
}

pub fn source(data: &Path) -> Result<StorageSource, String> {
    let device = identity::load_or_create_device_identity_at(data)?;
    let session = backend_session::read_session_at(data)?;
    let owner = match session {
        Some(s) if !s.endpoint.trim().is_empty() && !s.user_id.trim().is_empty() => {
            Some((s.endpoint.trim_end_matches('/').to_owned(), s.user_id))
        }
        Some(_) => return Err("无法确认本机知识所属账号".into()),
        None => None,
    };
    let key = serde_json::to_vec(&(device.id, &owner)).map_err(|e| e.to_string())?;
    let suffix = format!("{:x}", Sha256::digest(key));
    let path = data.join("knowledge-local").join(&suffix[..32]);
    Ok(StorageSource {
        id: format!("{PREFIX}{}", &suffix[..32]),
        name: if owner.is_some() {
            "本机知识 · 当前账号"
        } else {
            "本机知识 · 未登录"
        }
        .into(),
        kind: "local".into(),
        path: path.display().to_string(),
        available: true,
        temporary: false,
    })
}

pub fn open(source: &StorageSource) -> Result<LocalWorkspace, String> {
    let root = Path::new(&source.path);
    fs::create_dir_all(root.join(".tie")).map_err(|e| e.to_string())?;
    if !root.join(MARK).try_exists().map_err(|e| e.to_string())? {
        fs::write(root.join(MARK), b"local-only\n").map_err(|e| e.to_string())?;
    }
    fs::create_dir_all(root.join("pages")).map_err(|e| e.to_string())?;
    LocalWorkspace::open(root, Some(&source.id))
}

pub fn append(data: &Path, snapshot: &mut WorkspaceSnapshot) -> Result<(), String> {
    let local = source(data)?;
    let mut pages = open(&local)?.load_all(true)?;
    let known: HashSet<_> = snapshot.pages.iter().map(|p| p.id.as_str()).collect();
    let ids: HashSet<_> = pages.iter().map(|p| p.id.clone()).collect();
    for page in &mut pages {
        if known.contains(page.id.as_str()) {
            return Err("本机知识与其他工作区的页面 ID 冲突，已停止合并".into());
        }
        page.storage_source_id = local.id.clone();
        page.storage_source_ids = vec![local.id.clone()];
        page.parent_id = page.parent_id.take().filter(|p| ids.contains(p));
    }
    snapshot.pages.extend(pages);
    snapshot.workspace.sources.push(local);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn account_and_device_boundaries() {
        let data = std::env::temp_dir().join(crate::new_page_id());
        fs::create_dir_all(&data).unwrap();
        let guest = source(&data).unwrap();
        let ws = open(&guest).unwrap();
        assert!(ensure_sync_allowed(ws.root()).is_err());
        assert!(
            crate::git_sync::enable_and_sync(Path::new("git"), ws.root(), "file:///tmp/never")
                .is_err()
        );
        assert!(!ws.root().join(".tie/sync.json").exists());
        let login = |user: &str, endpoint: &str| {
            fs::write(
                data.join("backend-session.json"),
                serde_json::json!({
                    "userId":user,"endpoint":endpoint,"email":"","name":"","accessToken":"test"
                })
                .to_string(),
            )
            .unwrap();
            source(&data).unwrap().id
        };
        let first = login("alice", "https://one");
        assert_ne!(guest.id, first);
        assert_ne!(first, login("bob", "https://one"));
        assert_ne!(first, login("alice", "https://two"));
        assert_eq!(first, login("alice", "https://one/"));
        let other = data.join("other-device");
        fs::create_dir_all(&other).unwrap();
        fs::copy(
            data.join("backend-session.json"),
            other.join("backend-session.json"),
        )
        .unwrap();
        assert_ne!(first, source(&other).unwrap().id);

        let alice = source(&data).unwrap();
        let local = open(&alice).unwrap();
        let saved = local
            .write_page(crate::WritePageInput {
                title: Some("设备配置".into()),
                markdown: Some("本机目录".into()),
                tags: Some(vec!["device:office".into(), "account:alice".into()]),
                ..Default::default()
            })
            .unwrap();
        let snapshot = || {
            let mut snapshot = crate::load_file_workspace(&data, "fixture").unwrap();
            append(&data, &mut snapshot).unwrap();
            snapshot
        };
        let loaded = snapshot();
        let note = loaded.pages.iter().find(|p| p.id == saved.page.id).unwrap();
        assert_eq!(note.storage_source_ids, [alice.id.clone()]);
        assert!(note.tags.contains(&"device:office".to_owned()));
        assert!(
            crate::register_storage_source(&data, local.root().into(), "local".into()).is_err()
        );
        login("bob", "https://one");
        assert!(!snapshot().pages.iter().any(|p| p.id == saved.page.id));
        login("alice", "https://one");
        assert!(snapshot().pages.iter().any(|p| p.id == saved.page.id));
        fs::remove_dir_all(data).unwrap();
    }
}
