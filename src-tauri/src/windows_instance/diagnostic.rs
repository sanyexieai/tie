//! Local, bounded startup diagnostics. Never collect command lines, file names,
//! draft contents, wait object names or a process dump.
use super::{image_path, ipc::Endpoint, open_process};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::PathBuf,
    sync::{mpsc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use windows_sys::Win32::System::Diagnostics::Debug::*;

pub(super) fn record(id: &str, pid: u32, status: &str) {
    #[cfg(not(test))]
    let Some(root) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) else {
        return;
    };
    #[cfg(test)]
    let root: PathBuf = std::env::temp_dir();
    let dir = root.join(id).join("logs");
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let file = dir.join("startup.log");
    if file.metadata().is_ok_and(|m| m.len() >= 64 * 1024) {
        if fs::rename(&file, dir.join("startup.previous.log")).is_err() {
            return;
        }
    }
    if let Ok(mut log) = OpenOptions::new().create(true).append(true).open(file) {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let _ = writeln!(
            log,
            "{ts} version={} pid={pid} {status}",
            env!("CARGO_PKG_VERSION")
        );
    }
}

pub(super) fn diagnose(id: &str, target: &Endpoint) {
    let (pid, tid) = (target.pid, target.tid);
    record(id, pid, &format!("activation-timeout tid={tid}"));
    // Overlapping WCT sessions can fault inside advapi32. Serialize them
    // even when another request timed out. Never wait for a stuck service.
    static WCT: Mutex<()> = Mutex::new(());
    let (tx, rx) = mpsc::channel();
    if std::thread::Builder::new()
        .name("tie-wait-chain".into())
        .spawn(move || {
            if let Ok(_session) = WCT.try_lock() {
                let _ = tx.send(wait_chain(tid));
            }
        })
        .is_ok()
    {
        let detail = rx
            .recv_timeout(Duration::from_millis(350))
            .ok()
            .flatten()
            .unwrap_or_else(|| "wait-chain-unavailable".into());
        record(id, pid, &format!("tid={tid} {detail}"));
    }
}

fn wait_chain(tid: u32) -> Option<String> {
    let mut chain = [WAITCHAIN_NODE_INFO::default(); WCT_MAX_NODE_COUNT as usize];
    let mut count = WCT_MAX_NODE_COUNT;
    let mut cycle = 0;
    unsafe {
        let session = OpenThreadWaitChainSession(0, None);
        if session.is_null() {
            return None;
        }
        let ok = GetThreadWaitChain(
            session,
            0,
            WCT_OUT_OF_PROC_FLAG,
            tid,
            &mut count,
            chain.as_mut_ptr(),
            &mut cycle,
        );
        CloseThreadWaitChainSession(session);
        if ok == 0 {
            return None;
        }
    }
    let mut result = format!("cycle={cycle}");
    for node in chain.get(..count as usize)? {
        if node.ObjectType == WctThreadType {
            // Only access the thread variant for thread nodes.
            let thread = unsafe { node.Anonymous.ThreadObject };
            let pid = thread.ProcessId;
            result.push_str(&format!(" thread={pid}:{}", thread.ThreadId));
            if let Some(path) = open_process(pid, 0).and_then(|p| image_path(&p)) {
                if path
                    .file_name()
                    .is_some_and(|s| s.eq_ignore_ascii_case("ctfmon.exe"))
                {
                    result.push_str("(ctfmon)");
                }
            }
        } else if node.ObjectType == WctAlpcType {
            result.push_str(" wait=ALPC");
        } else if node.ObjectType == WctSendMessageType {
            result.push_str(" wait=SendMessage");
        } else {
            result.push_str(&format!(" wait-type={}", node.ObjectType));
        }
    }
    Some(result)
}
