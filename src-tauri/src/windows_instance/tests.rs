//! Exercise real, isolated Win32 windows and process handles. Never use the
//! installed app's identifier, a user's profile or the system input service.
use super::*;
use std::{
    cell::Cell,
    fs,
    process::{Child, Command},
    thread,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{DispatchMessageW, PeekMessageW, MSG, PM_REMOVE};

const CHILD_ID: &str = "TIE_TEST_WINDOW_ID";
const PREFIX: &str = "tie.test.activation.";

fn wait_until(f: impl Fn() -> bool) {
    let start = Instant::now();
    while !f() {
        assert!(
            start.elapsed() < Duration::from_secs(8),
            "test peer timed out"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn peer_process() {
    let Ok(id) = std::env::var(CHILD_ID) else {
        return;
    };
    assert!(id.starts_with(PREFIX) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '.'));
    let dir = std::env::temp_dir().join(&id);
    let lock = claim_name(&format!("{id}-sim")).unwrap().unwrap();
    // Shipped clients have the same mutex and window, but no save event.
    let (_legacy_lock, _primary) = if dir.join("legacy").exists() {
        (Some(lock), None)
    } else {
        let primary = Primary::new(&id, lock).unwrap();
        primary.report(1, !dir.join("dirty").exists()).unwrap();
        (None, Some(primary))
    };
    let dst = dir.join("received");
    ipc::listen(&id, move |cwd, args| {
        fs::write(&dst, serde_json::to_vec(&(cwd, args)).unwrap()).unwrap();
    })
    .unwrap();
    fs::write(dir.join("listening"), "").unwrap();
    let start = Instant::now();
    let mut msg = MSG::default();
    while start.elapsed() < Duration::from_secs(45) {
        if dir.join("resume").exists() {
            unsafe {
                while PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) != 0 {
                    DispatchMessageW(&msg);
                }
            }
        }
        thread::sleep(Duration::from_millis(10));
    }
}

struct Peer {
    id: String,
    dir: PathBuf,
    child: Child,
}

impl Drop for Peer {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = fs::remove_dir_all(&self.dir);
    }
}

impl Peer {
    fn start(test: &str, saved: bool) -> Self {
        Self::with_marker(test, Some(saved))
    }

    fn with_marker(test: &str, saved: Option<bool>) -> Self {
        let id = format!("{PREFIX}{}.{test}", std::process::id());
        let dir = std::env::temp_dir().join(&id);
        fs::create_dir(&dir).unwrap();
        match saved {
            Some(false) => fs::write(dir.join("dirty"), "").unwrap(),
            None => fs::write(dir.join("legacy"), "").unwrap(),
            Some(true) => (),
        }
        let child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "windows_instance::tests::peer_process"])
            .env(CHILD_ID, &id)
            .spawn()
            .unwrap();
        let peer = Self { id, dir, child };
        wait_until(|| peer.dir.join("listening").exists());
        assert_eq!(peer.child.id(), Endpoint::find(&peer.id).unwrap().pid);
        peer
    }

    fn remains(&mut self) {
        assert!(self.child.try_wait().unwrap().is_none());
        assert_eq!(Endpoint::find(&self.id).unwrap().pid, self.child.id());
    }

    fn resume(&self) {
        fs::write(self.dir.join("resume"), "").unwrap();
    }
}

#[test]
fn older_ack_cannot_override_unsaved_input() {
    let id = format!("{PREFIX}{}.orders", std::process::id());
    let primary = enter(&id, |_| unreachable!()).unwrap().unwrap();
    let pid = std::process::id();
    assert!(!ready(&id, pid));
    primary.report(1, true).unwrap();
    assert!(ready(&id, pid));
    primary.report(3, false).unwrap();
    primary.report(2, true).unwrap();
    assert!(!ready(&id, pid));
    primary.report(4, true).unwrap();
    assert!(ready(&id, pid));
    primary.report(1, false).unwrap();
    primary.report(3, true).unwrap();
    assert!(!ready(&id, pid));
    assert!(claim_name(&format!("{id}-sim")).unwrap().is_none());
    drop(primary);
    assert!(!ready(&id, pid));
    assert!(claim_name(&format!("{id}-sim")).unwrap().is_some());
}

#[test]
fn responsive_owner_accepts_unicode_files_without_second_instance() {
    let mut peer = Peer::start("forward", true);
    peer.resume();
    let endpoint = Endpoint::find(&peer.id).unwrap();
    assert_eq!(endpoint.forward(b"bad", SEND_MS), Err(Failure::Rejected));
    endpoint
        .forward(
            "D:\\文档|tie.exe|测试 1.md|工作区.tie\0".as_bytes(),
            SEND_MS,
        )
        .unwrap();
    wait_until(|| {
        fs::read(peer.dir.join("received")).is_ok_and(|v| {
            serde_json::from_slice::<(String, Vec<String>)>(&v).is_ok_and(|(dir, args)| {
                dir == "D:\\文档" && args == ["tie.exe", "测试 1.md", "工作区.tie"]
            })
        })
    });
    assert!(enter(&peer.id, |_| unreachable!()).unwrap().is_none());
    peer.remains();
}

#[test]
fn timeout_is_bounded_and_cancelling_does_not_kill() {
    let mut peer = Peer::start("cancel", true);
    let asked = Cell::new(false);
    let started = Instant::now();
    assert!(enter(&peer.id, |saved| {
        assert!(saved);
        assert!(!asked.replace(true));
        Choice::Cancel
    })
    .unwrap()
    .is_none());
    assert!(asked.get());
    assert!(started.elapsed() < Duration::from_secs(9));
    peer.remains();
    let log = peer.dir.join("logs/startup.log");
    wait_until(|| {
        fs::read_to_string(&log).is_ok_and(|s| {
            s.contains("activation-timeout")
                && s.contains("choice=Cancel")
                && (s.contains("thread=") || s.contains("wait-chain-unavailable"))
        })
    });
    let text = fs::read_to_string(log).unwrap();
    assert!(!text.contains(&std::env::current_dir().unwrap().display().to_string()));
}

#[test]
fn simultaneous_clicks_do_not_stack_recovery_dialogs() {
    let mut peer = Peer::start("multiple", true);
    let _existing = claim_name(&format!("{}-recovery", peer.id))
        .unwrap()
        .unwrap();
    assert!(enter(&peer.id, |_| panic!("duplicate prompt"))
        .unwrap()
        .is_none());
    peer.remains();
}

#[test]
fn cannot_force_restart_with_unsaved_edits_even_if_requested() {
    let mut peer = Peer::start("unsaved", false);
    assert!(enter(&peer.id, |saved| {
        assert!(!saved);
        Choice::Restart
    })
    .unwrap()
    .is_none());
    peer.remains();
}

#[test]
fn pre_upgrade_owner_without_save_event_is_protected_and_can_still_be_activated() {
    let mut peer = Peer::with_marker("legacy", None);
    assert!(enter(&peer.id, |saved| {
        assert!(!saved);
        Choice::Restart
    })
    .unwrap()
    .is_none());
    peer.remains();
    peer.resume();
    assert!(enter(&peer.id, |_| unreachable!()).unwrap().is_none());
    wait_until(|| peer.dir.join("received").exists());
    peer.remains();
}

#[test]
fn missing_window_never_opens_another_writer_or_waits_forever() {
    let id = format!("{PREFIX}{}.starting", std::process::id());
    let lock = claim_name(&format!("{id}-sim")).unwrap().unwrap();
    let start = Instant::now();
    assert!(enter(&id, |_| panic!("unknown owner")).is_err());
    assert!(start.elapsed() < START_GRACE + Duration::from_secs(4));
    drop(lock);
    assert!(enter(&id, |_| unreachable!()).unwrap().is_some());
}

#[test]
fn a_recovered_owner_receives_activation_instead_of_being_terminated() {
    let mut peer = Peer::start("resumed", true);
    assert!(enter(&peer.id, |saved| {
        assert!(saved);
        peer.resume();
        Choice::Restart
    })
    .unwrap()
    .is_none());
    wait_until(|| peer.dir.join("received").exists());
    peer.remains();
}

#[test]
fn retry_waits_for_the_original_owner() {
    let mut peer = Peer::start("retry", false);
    assert!(enter(&peer.id, |_| {
        peer.resume();
        Choice::Retry
    })
    .unwrap()
    .is_none());
    wait_until(|| peer.dir.join("received").exists());
    peer.remains();
}

#[test]
fn changing_save_state_during_consent_prevents_restart() {
    let mut peer = Peer::start("changed", true);
    let result = enter(&peer.id, |saved| {
        assert!(saved);
        let name = permission(&peer.id, peer.child.id());
        let handle = owned(unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr()) }).unwrap();
        assert_ne!(unsafe { ResetEvent(handle.as_raw_handle()) }, 0);
        Choice::Restart
    });
    assert!(result.is_err());
    peer.remains();
}

#[test]
fn restart_requires_consent_second_timeout_and_reacquiring_the_lock() {
    let mut peer = Peer::start("confirmed", true);
    let primary = enter(&peer.id, |saved| {
        assert!(saved);
        Choice::Restart
    })
    .unwrap()
    .unwrap();
    assert!(peer.child.try_wait().unwrap().is_some());
    assert!(claim_name(&format!("{}-sim", peer.id)).unwrap().is_none());
    drop(primary);
    assert!(claim_name(&format!("{}-sim", peer.id)).unwrap().is_some());
}
