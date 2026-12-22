//! Wire-compatible with tauri-plugin-single-instance 2.4.x on Windows.
//! The receiver lives on the real UI thread. A separate always-responsive
//! listener would mask the exact hang we need to detect.
use super::wide;
use std::{
    cell::OnceCell,
    io,
    ptr::{null, null_mut},
    sync::mpsc::{sync_channel, SyncSender},
};
use windows_sys::Win32::{
    Foundation::{GetLastError, SetLastError, ERROR_TIMEOUT, HWND, LPARAM, LRESULT, WPARAM},
    System::{DataExchange::COPYDATASTRUCT, LibraryLoader::GetModuleHandleW},
    UI::WindowsAndMessaging::*,
};

const ACTIVATION: usize = 1542;
// Windows allows at most 32K UTF-16 units each for the command line and cwd.
const MAX_BYTES: usize = 256 * 1024;
type Request = (String, Vec<String>);

thread_local! {
    static QUEUE: OnceCell<SyncSender<Request>> = const { OnceCell::new() };
}

pub(super) fn listen(
    id: &str,
    mut handle: impl FnMut(String, Vec<String>) + Send + 'static,
) -> io::Result<()> {
    let class = wide(&format!("{id}-sic"));
    let title = wide(&format!("{id}-siw"));
    let (tx, rx) = sync_channel::<Request>(32);
    std::thread::Builder::new()
        .name("tie-open-files".into())
        .spawn(move || {
            for (cwd, args) in rx {
                handle(cwd, args);
            }
        })?;
    QUEUE
        .with(|q| q.set(tx))
        .map_err(|_| io::Error::other("Tie activation already installed"))?;
    // This invisible top-level window is discoverable by older Tie clients.
    // Windows destroys it and the thread-local sender when the UI thread exits.
    unsafe {
        let wc = WNDCLASSW {
            hInstance: GetModuleHandleW(null()),
            lpszClassName: class.as_ptr(),
            lpfnWndProc: Some(receive),
            ..Default::default()
        };
        if RegisterClassW(&wc) == 0 {
            return Err(io::Error::last_os_error());
        }
        let hwnd = CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            class.as_ptr(),
            title.as_ptr(),
            WS_POPUP,
            0,
            0,
            0,
            0,
            null_mut(),
            null_mut(),
            wc.hInstance,
            null(),
        );
        if hwnd.is_null() {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

fn decode(bytes: &[u8]) -> Option<Request> {
    let text = std::str::from_utf8(bytes.strip_suffix(&[0])?).ok()?;
    if text.contains('\0') {
        return None;
    }
    let (cwd, args) = text.split_once('|')?;
    if args.is_empty() {
        return None;
    }
    Some((cwd.to_owned(), args.split('|').map(str::to_owned).collect()))
}

unsafe extern "system" fn receive(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if msg != WM_COPYDATA {
        return DefWindowProcW(hwnd, msg, wp, lp);
    }
    // WM_COPYDATA's marshalled memory is valid only during this call. Copy
    // only the declared bytes; reject malformed requests and never block
    // the sender on a slow file system or a busy WebView.
    let Some(data) = (lp as *const COPYDATASTRUCT).as_ref() else {
        return 0;
    };
    if data.dwData != ACTIVATION
        || data.lpData.is_null()
        || !(1..=MAX_BYTES).contains(&(data.cbData as usize))
    {
        return 0;
    }
    let bytes = std::slice::from_raw_parts(data.lpData.cast::<u8>(), data.cbData as usize);
    let Some(request) = decode(bytes) else {
        return 0;
    };
    QUEUE
        .try_with(|q| q.get().is_some_and(|tx| tx.try_send(request).is_ok()))
        .unwrap_or(false) as LRESULT
}

#[derive(Debug, PartialEq)]
pub(super) enum Failure {
    Timeout,
    Windows(u32),
    Rejected,
}

pub(super) struct Endpoint {
    pub hwnd: HWND,
    pub pid: u32,
    pub tid: u32,
}

impl Endpoint {
    pub fn find(id: &str) -> Option<Self> {
        let class = wide(&format!("{id}-sic"));
        let title = wide(&format!("{id}-siw"));
        unsafe {
            let hwnd = FindWindowW(class.as_ptr(), title.as_ptr());
            if hwnd.is_null() {
                return None;
            }
            let mut pid = 0;
            let tid = GetWindowThreadProcessId(hwnd, &mut pid);
            (tid != 0 && pid != 0 && pid != std::process::id()).then_some(Self { hwnd, pid, tid })
        }
    }

    pub fn valid(&self) -> bool {
        let mut pid = 0;
        let tid = unsafe { GetWindowThreadProcessId(self.hwnd, &mut pid) };
        self.pid == pid && self.tid == tid
    }

    fn send(&self, msg: u32, data: LPARAM, ms: u32) -> Result<usize, Failure> {
        if !self.valid() {
            return Err(Failure::Rejected);
        }
        let mut result = 0;
        unsafe {
            SetLastError(0);
            // No SMTO_NOTIMEOUTIFNOTHUNG: even a thread pumping other
            // messages must not keep this launcher alive indefinitely.
            if SendMessageTimeoutW(
                self.hwnd,
                msg,
                0,
                data,
                SMTO_BLOCK | SMTO_ERRORONEXIT,
                ms,
                &mut result,
            ) == 0
            {
                return Err(match GetLastError() {
                    ERROR_TIMEOUT => Failure::Timeout,
                    code => Failure::Windows(code),
                });
            }
        }
        Ok(result)
    }

    pub fn ping(&self, ms: u32) -> Result<(), Failure> {
        self.send(WM_NULL, 0, ms).map(|_| ())
    }

    pub fn forward(&self, payload: &[u8], ms: u32) -> Result<(), Failure> {
        if payload.is_empty() || payload.len() > MAX_BYTES {
            return Err(Failure::Rejected);
        }
        let packet = COPYDATASTRUCT {
            dwData: ACTIVATION,
            cbData: payload.len() as u32,
            lpData: payload.as_ptr().cast_mut().cast(),
        };
        unsafe {
            AllowSetForegroundWindow(self.pid);
        }
        match self.send(
            WM_COPYDATA,
            (&packet as *const COPYDATASTRUCT) as LPARAM,
            ms,
        )? {
            1 => Ok(()),
            _ => Err(Failure::Rejected),
        }
    }
}

pub(super) fn payload() -> Vec<u8> {
    let cwd = std::env::current_dir().unwrap_or_default();
    let args = std::env::args_os()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    format!("{}|{}\0", cwd.display(), args.join("|")).into_bytes()
}

#[test]
fn legacy_message_supports_unicode_and_requires_a_single_terminator() {
    let (cwd, args) = decode("C:\\资料|tie.exe|文档 1.md|a.tie|b.tiez\0".as_bytes()).unwrap();
    assert_eq!(cwd, "C:\\资料");
    assert_eq!(args, ["tie.exe", "文档 1.md", "a.tie", "b.tiez"]);
    for msg in [
        b"x|tie.exe".as_slice(),
        b"x|a\0b\0",
        b"no-args\0",
        b"x|\0",
        b"\xff\0",
    ] {
        assert!(decode(msg).is_none());
    }
}
