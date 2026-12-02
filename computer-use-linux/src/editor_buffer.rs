//! Local optional editor adapters. Only the editor process that owns the
//! selected compositor window (or one of its descendants) may answer.
use crate::windowing::types::WindowInfo;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::time::timeout;

const MAX_FRAME_BYTES: u64 = 8 * 1024 * 1024;

pub(crate) fn provider(window: &WindowInfo) -> Option<&'static str> {
    [window.app_id.as_deref(), window.wm_class.as_deref()]
        .into_iter()
        .flatten()
        .find_map(
            |id| match id.to_ascii_lowercase().trim_end_matches(".desktop") {
                "code"
                | "code-insiders"
                | "vscode"
                | "visual-studio-code"
                | "com.microsoft.vscode"
                | "com.visualstudio.code" => Some("vscode"),
                "sublime_text"
                | "sublime-text"
                | "com.sublimetext.three"
                | "com.sublimetext.four" => Some("sublime"),
                _ => None,
            },
        )
}

async fn private_runtime_dir() -> Option<(PathBuf, u32)> {
    let runtime = PathBuf::from(std::env::var_os("XDG_RUNTIME_DIR")?);
    let uid = unsafe { libc::getuid() };
    let runtime_metadata = tokio::fs::symlink_metadata(&runtime).await.ok()?;
    if !runtime.is_absolute()
        || !runtime_metadata.is_dir()
        || runtime_metadata.uid() != uid
        || runtime_metadata.mode() & 0o077 != 0
    {
        return None;
    }
    Some((runtime, uid))
}

pub(crate) async fn connect(binding: &str, window_pid: u32) -> Option<UnixStream> {
    let (runtime, uid) = private_runtime_dir().await?;
    timeout(
        Duration::from_secs(1),
        connect_in(&runtime, uid, binding, window_pid),
    )
    .await
    .ok()?
}

async fn connect_in(
    runtime: &Path,
    uid: u32,
    binding: &str,
    window_pid: u32,
) -> Option<UnixStream> {
    if !valid_binding(binding) {
        return None;
    }
    let path = runtime.join(format!("ccu-edit-{binding}.sock"));
    // sockaddr_un.sun_path holds 108 bytes on Linux, including the terminator.
    if path.as_os_str().as_bytes().len() >= 108 {
        return None;
    }
    let metadata = tokio::fs::symlink_metadata(&path).await.ok()?;
    if !metadata.file_type().is_socket() || metadata.uid() != uid {
        return None;
    }
    let stream = UnixStream::connect(path).await.ok()?;
    let peer = stream.peer_cred().ok()?;
    if peer.uid() != uid || !belongs_to_window(peer.pid()?, window_pid).await {
        return None;
    }
    Some(stream)
}

/// Find an existing opt-in binding without sending draft reads or edits to
/// candidates. Peer credentials must identify the exact editor process.
pub(crate) async fn discover(window_pid: u32) -> Option<(String, UnixStream)> {
    timeout(Duration::from_millis(1500), async {
        let (runtime, uid) = private_runtime_dir().await?;
        let mut entries = tokio::fs::read_dir(&runtime).await.ok()?;
        let mut matching = None;
        for _ in 0..512 {
            let Some(entry) = entries.next_entry().await.ok()? else {
                return matching;
            };
            let name = entry.file_name();
            let Some(binding) = name
                .to_str()
                .and_then(|name| name.strip_prefix("ccu-edit-")?.strip_suffix(".sock"))
            else {
                continue;
            };
            if let Some(stream) = connect_in(&runtime, uid, binding, window_pid).await {
                if matching.is_some() {
                    return None;
                }
                matching = Some((binding.to_owned(), stream));
            }
        }
        // A partial scan cannot prove uniqueness.
        None
    })
    .await
    .ok()?
}

pub(crate) fn valid_binding(binding: &str) -> bool {
    binding.len() == 32
        && binding
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

async fn belongs_to_window(peer_pid: i32, window_pid: u32) -> bool {
    let Ok(mut pid) = u32::try_from(peer_pid) else {
        return false;
    };
    for _ in 0..16 {
        if pid == window_pid {
            return true;
        }
        if pid <= 1 {
            break;
        }
        let Ok(status) = tokio::fs::read_to_string(format!("/proc/{pid}/status")).await else {
            break;
        };
        let Some(parent) = status
            .lines()
            .find_map(|line| line.strip_prefix("PPid:"))
            .and_then(|pid| pid.trim().parse().ok())
        else {
            break;
        };
        pid = parent;
    }
    false
}

pub(crate) async fn exchange(
    mut stream: UnixStream,
    request: &serde_json::Value,
) -> Option<serde_json::Value> {
    let bytes = serde_json::to_vec(request).ok()?;
    if bytes.len() as u64 > MAX_FRAME_BYTES {
        return None;
    }
    timeout(Duration::from_secs(5), async {
        stream.write_all(&bytes).await.ok()?;
        stream.shutdown().await.ok()?;
        let mut response = Vec::new();
        stream
            .take(MAX_FRAME_BYTES + 1)
            .read_to_end(&mut response)
            .await
            .ok()?;
        if response.len() as u64 > MAX_FRAME_BYTES {
            return None;
        }
        serde_json::from_slice(&response).ok()
    })
    .await
    .ok()?
}
