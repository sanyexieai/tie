//! Windows launch arbitration, before Tauri or WebView2 starts.
//! Keep the established named mutex and WM_COPYDATA protocol so upgrades
//! interoperate with an older instance, but never call unbounded SendMessage.
mod diagnostic;
mod ipc;
#[cfg(test)]
mod tests;

use ipc::{Endpoint, Failure};
use std::{
    ffi::OsString,
    io,
    os::windows::{
        ffi::OsStringExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::PathBuf,
    ptr::{null, null_mut},
    sync::Mutex,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{GetLastError, ERROR_ALREADY_EXISTS, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::Threading::*,
    UI::WindowsAndMessaging::*,
};

const START_GRACE: Duration = Duration::from_secs(5);
const PING_MS: u32 = 3000;
const SEND_MS: u32 = 2000;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

fn owned(handle: HANDLE) -> io::Result<OwnedHandle> {
    if handle.is_null() {
        Err(io::Error::last_os_error())
    } else {
        // Callers pass freshly opened kernel handles, never pseudo-handles.
        Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
    }
}

fn claim_name(name: &str) -> io::Result<Option<OwnedHandle>> {
    // Existence, not thread ownership, is the lock. Drop a losing handle
    // immediately so launchers cannot accidentally keep a dead owner alive.
    let name = wide(name);
    unsafe {
        windows_sys::Win32::Foundation::SetLastError(0);
    }
    let handle = unsafe { CreateMutexW(null(), 0, name.as_ptr()) };
    let exists = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    let lock = owned(handle)?;
    Ok((!exists).then_some(lock))
}

fn permission(id: &str, pid: u32) -> Vec<u16> {
    wide(&format!("{id}-restart-ready-{pid}"))
}

pub(crate) struct Primary {
    _lock: OwnedHandle,
    ready: OwnedHandle,
    revision: Mutex<u64>,
}

impl Primary {
    fn new(id: &str, lock: OwnedHandle) -> io::Result<Self> {
        let name = permission(id, std::process::id());
        let ready = owned(unsafe { CreateEventW(null(), 1, 0, name.as_ptr()) })?;
        if unsafe { ResetEvent(ready.as_raw_handle()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            _lock: lock,
            ready,
            revision: Mutex::new(0),
        })
    }

    fn report(&self, revision: u64, saved: bool) -> io::Result<()> {
        let mut last = self
            .revision
            .lock()
            .map_err(|_| io::Error::other("restart state"))?;
        // A new page after a system clock rollback can have lower revisions.
        // Never let an old "saved" message grant permission. Always honour
        // revocation, even if the conservative result is one less restart.
        if saved && revision <= *last {
            return Ok(());
        }
        *last = (*last).max(revision);
        let ok = unsafe {
            if saved {
                SetEvent(self.ready.as_raw_handle())
            } else {
                ResetEvent(self.ready.as_raw_handle())
            }
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

#[tauri::command]
pub(crate) fn report_restart_state(
    instance: tauri::State<'_, Primary>,
    revision: u64,
    saved: bool,
) -> Result<(), String> {
    instance.report(revision, saved).map_err(|e| e.to_string())
}

pub(crate) fn listen(app: tauri::AppHandle) -> io::Result<()> {
    let id = app.config().identifier.clone();
    ipc::listen(&id, move |cwd, args| crate::activate(&app, args, cwd))
}

fn open_process(pid: u32, rights: u32) -> Option<OwnedHandle> {
    owned(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | rights, 0, pid) }).ok()
}

fn image_path(process: &OwnedHandle) -> Option<PathBuf> {
    let mut buffer = vec![0; 32768];
    let mut n = buffer.len() as u32;
    let ok = unsafe {
        QueryFullProcessImageNameW(process.as_raw_handle(), 0, buffer.as_mut_ptr(), &mut n)
    };
    (ok != 0).then(|| PathBuf::from(OsString::from_wide(&buffer[..n as usize])))
}

fn same_application(process: &OwnedHandle) -> bool {
    match (image_path(process), std::env::current_exe()) {
        (Some(path), Ok(current)) => path.as_os_str().eq_ignore_ascii_case(current.as_os_str()),
        _ => false,
    }
}

fn ready(id: &str, pid: u32) -> bool {
    let name = permission(id, pid);
    let handle = unsafe { OpenEventW(SYNCHRONIZATION_SYNCHRONIZE, 0, name.as_ptr()) };
    owned(handle)
        .is_ok_and(|h| unsafe { WaitForSingleObject(h.as_raw_handle(), 0) == WAIT_OBJECT_0 })
}

fn alive(process: &OwnedHandle) -> bool {
    unsafe { WaitForSingleObject(process.as_raw_handle(), 0) == WAIT_TIMEOUT }
}

fn dialog(text: &str, flags: MESSAGEBOX_STYLE) -> MESSAGEBOX_RESULT {
    unsafe {
        MessageBoxW(
            null_mut(),
            wide(text).as_ptr(),
            wide("Tie 启动恢复").as_ptr(),
            MB_ICONWARNING | MB_SETFOREGROUND | flags,
        )
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Choice {
    Cancel,
    Retry,
    Restart,
}

fn prompt(saved: bool) -> Choice {
    if saved {
        let message = concat!(
            "已打开的 Tie 窗口没有响应。\n\n",
            "上次检查时没有待保存的编辑。强制重启仍可能丢失最后输入的内容。\n\n",
            "选「是」结束旧进程并重启 Tie。\n",
            "选「否」再试一次。\n",
            "选「取消」保留旧窗口。"
        );
        match dialog(message, MB_YESNOCANCEL | MB_DEFBUTTON3) {
            IDYES => Choice::Restart,
            IDNO => Choice::Retry,
            _ => Choice::Cancel,
        }
    } else if dialog(
        "已打开的 Tie 窗口没有响应。\n\n无法确认编辑是否已保存，原窗口已保留。\n可以稍后重试，取消不会结束旧进程。",
        MB_RETRYCANCEL | MB_DEFBUTTON2,
    ) == IDRETRY {
        Choice::Retry
    } else {
        Choice::Cancel
    }
}

enum Next {
    Stop,
    CheckAgain,
}

fn recover(
    id: &str,
    target: &Endpoint,
    process: &OwnedHandle,
    ask: impl FnOnce(bool) -> Choice,
) -> io::Result<Next> {
    let pid = target.pid;
    let Some(_prompt) = claim_name(&format!("{id}-recovery"))? else {
        return Ok(Next::Stop);
    };
    diagnostic::diagnose(id, target);
    if !alive(process) || !target.valid() {
        return Ok(Next::CheckAgain);
    }
    let saved = ready(id, pid);
    let choice = ask(saved);
    diagnostic::record(id, pid, &format!("saved={saved} choice={choice:?}"));
    match choice {
        Choice::Retry => return Ok(Next::CheckAgain),
        Choice::Restart if saved => (),
        _ => return Ok(Next::Stop),
    }
    // A modal prompt can stay open indefinitely. Revalidate *after* consent;
    // a recovered instance gets the original request instead of being killed.
    if !alive(process) || !target.valid() {
        return Ok(Next::CheckAgain);
    }
    match target.ping(PING_MS) {
        Ok(()) => return Ok(Next::CheckAgain),
        Err(Failure::Timeout) => (),
        Err(_) => return Err(io::Error::other("无法确认原窗口仍未响应，已取消重启。")),
    }
    if !alive(process) {
        return Ok(Next::CheckAgain);
    }
    let Some(victim) = open_process(pid, PROCESS_TERMINATE | PROCESS_SYNCHRONIZE) else {
        return Err(io::Error::other("无法安全访问旧的 Tie 进程，已取消重启。"));
    };
    if !same_application(&victim) || !alive(process) || !target.valid() || !ready(id, pid) {
        diagnostic::record(id, pid, "restart-cancelled-state-changed");
        return Err(io::Error::other("旧窗口或保存状态发生变化，已取消重启。"));
    }
    // Only the process matching the original, still-open handle and window.
    // No process-name sweep, shell command, privilege elevation or tree kill.
    if unsafe { TerminateProcess(victim.as_raw_handle(), 1) } == 0
        || unsafe { WaitForSingleObject(victim.as_raw_handle(), 5000) } != WAIT_OBJECT_0
    {
        return Err(io::Error::other(
            "未能确认旧的 Tie 已退出。为避免重复写入，未启动第二个窗口。",
        ));
    }
    diagnostic::record(id, pid, "restart-previous-exited");
    Ok(Next::CheckAgain)
}

fn enter(id: &str, ask: impl Fn(bool) -> Choice) -> io::Result<Option<Primary>> {
    let name = format!("{id}-sim");
    let mut since = Instant::now();
    loop {
        if let Some(lock) = claim_name(&name)? {
            return Primary::new(id, lock).map(Some);
        }
        if since.elapsed() >= START_GRACE {
            return Err(io::Error::other(
                "Tie 正在启动或退出，尚未找到可用窗口。请稍后重试。",
            ));
        }
        let Some(target) = Endpoint::find(id) else {
            std::thread::sleep(Duration::from_millis(80));
            continue;
        };
        let Some(process) = open_process(target.pid, PROCESS_SYNCHRONIZE) else {
            if !target.valid() {
                continue;
            }
            return Err(io::Error::other(
                "无法访问旧的 Tie 窗口，请以相同的用户和权限运行。",
            ));
        };
        if !same_application(&process) {
            return Err(io::Error::other(
                "其他安装位置的 Tie 已在运行，请先关闭原窗口。",
            ));
        }
        match target.ping(PING_MS) {
            Ok(()) => {
                // Send the actual arguments only once. A timed-out WM_COPYDATA
                // may already have been accepted and must not be replayed.
                if let Err(failure) = target.forward(&ipc::payload(), SEND_MS) {
                    diagnostic::record(
                        id,
                        target.pid,
                        &format!("delivery-unconfirmed {failure:?}"),
                    );
                    return Err(io::Error::other(
                        "未确认旧窗口是否收到打开请求。请先检查 Tie 窗口，再决定是否重试。",
                    ));
                }
                return Ok(None);
            }
            Err(Failure::Timeout) => match recover(id, &target, &process, &ask)? {
                Next::Stop => return Ok(None),
                Next::CheckAgain => since = Instant::now(),
            },
            Err(_) if !alive(&process) || !target.valid() => continue,
            Err(failure) => {
                diagnostic::record(id, target.pid, &format!("ping-failed {failure:?}"));
                return Err(io::Error::other(
                    "无法与旧的 Tie 窗口通信。原窗口已保留，请检查启动权限。",
                ));
            }
        }
    }
}

pub(crate) fn claim(id: &str) -> Option<Primary> {
    match enter(id, prompt) {
        Ok(primary) => primary,
        Err(error) => {
            diagnostic::record(id, std::process::id(), &format!("launch-error {error}"));
            let Ok(Some(_prompt)) = claim_name(&format!("{id}-recovery")) else {
                return None;
            };
            dialog(&format!("无法启动 Tie。\n\n{error}"), MB_OK);
            None
        }
    }
}
