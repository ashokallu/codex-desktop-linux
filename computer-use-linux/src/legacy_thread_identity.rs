use anyhow::{bail, Context, Result};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::Read,
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
        unix::fs::MetadataExt,
    },
    path::PathBuf,
};

const HASH_BUFFER_BYTES: usize = 64 * 1024;
const MAX_EXECUTABLE_BYTES: u64 = 512 * 1024 * 1024;

pub struct ProcessIdentity {
    pub pid: u32,
    pub parent_pid: u32,
    pub start_ticks: u64,
    pub state: char,
    pub uid: u32,
    pub executable_path: PathBuf,
    pub executable_sha256: Option<[u8; 32]>,
    pub executable_dev: u64,
    pub executable_ino: u64,
    _pidfd: OwnedFd,
    _executable: File,
}

impl std::fmt::Debug for ProcessIdentity {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ProcessIdentity")
            .field("pid", &self.pid)
            .field("parent_pid", &self.parent_pid)
            .field("start_ticks", &self.start_ticks)
            .field("state", &self.state)
            .field("uid", &self.uid)
            .field("executable_path", &self.executable_path)
            .field("executable_dev", &self.executable_dev)
            .field("executable_ino", &self.executable_ino)
            .finish_non_exhaustive()
    }
}

pub struct AuthenticatedTopology {
    pub electron_pid: u32,
    pub electron_start_ticks: u64,
    pub electron_executable_dev: u64,
    pub electron_executable_ino: u64,
    pub broker_pid: u32,
    pub broker_start_ticks: u64,
    pub broker_executable_dev: u64,
    pub broker_executable_ino: u64,
    pub boot_id: String,
    _identities: Vec<ProcessIdentity>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ProcessStat {
    state: char,
    parent_pid: u32,
    start_ticks: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PeerCredentials {
    pid: u32,
    uid: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct IdentityFacts {
    helper_pid: u32,
    helper_parent_pid: u32,
    helper_hash: [u8; 32],
    codex_pid: u32,
    codex_parent_pid: u32,
    codex_path: PathBuf,
    electron_pid: u32,
    electron_path: PathBuf,
    broker_pid: u32,
    broker_parent_pid: u32,
    broker_hash: [u8; 32],
}

pub fn capture_broker_parent() -> Result<AuthenticatedTopology> {
    let effective_uid = effective_uid();
    let broker = capture_process(std::process::id(), true)?;
    if broker.uid != effective_uid {
        bail!("broker process uid does not match the effective uid");
    }
    let electron = capture_process(broker.parent_pid, false)?;
    validate_electron(&electron, effective_uid)?;
    ensure_identity_live(&broker)?;
    ensure_identity_live(&electron)?;
    Ok(AuthenticatedTopology {
        electron_pid: electron.pid,
        electron_start_ticks: electron.start_ticks,
        electron_executable_dev: electron.executable_dev,
        electron_executable_ino: electron.executable_ino,
        broker_pid: broker.pid,
        broker_start_ticks: broker.start_ticks,
        broker_executable_dev: broker.executable_dev,
        broker_executable_ino: broker.executable_ino,
        boot_id: read_boot_id()?,
        _identities: vec![broker, electron],
    })
}

pub fn authenticate_broker_peer_fd(fd: RawFd) -> Result<AuthenticatedTopology> {
    let credentials = peer_credentials(fd)?;
    // Acquire the peer pidfd before even the uid decision so PID reuse cannot
    // be widened by validation or procfs work.
    let broker_pidfd = open_pidfd(credentials.pid)?;
    let effective_uid = effective_uid();
    if credentials.uid != effective_uid {
        bail!("broker peer uid does not match the effective uid");
    }

    // Do not read a frame or hash an executable before this PID-reuse boundary
    // is closed.
    let broker = capture_process_with_pidfd(credentials.pid, broker_pidfd, true)?;
    let helper = capture_process(std::process::id(), true)?;
    let codex = capture_process(helper.parent_pid, false)?;
    let electron = capture_process(codex.parent_pid, false)?;

    validate_shared_topology(&helper, &codex, &electron, &broker, effective_uid)?;
    for identity in [&helper, &codex, &electron, &broker] {
        ensure_identity_live(identity)?;
    }
    Ok(AuthenticatedTopology {
        electron_pid: electron.pid,
        electron_start_ticks: electron.start_ticks,
        electron_executable_dev: electron.executable_dev,
        electron_executable_ino: electron.executable_ino,
        broker_pid: broker.pid,
        broker_start_ticks: broker.start_ticks,
        broker_executable_dev: broker.executable_dev,
        broker_executable_ino: broker.executable_ino,
        boot_id: read_boot_id()?,
        _identities: vec![helper, codex, electron, broker],
    })
}

pub fn authenticate_helper_peer_fd(
    fd: RawFd,
    expected_electron_pid: u32,
    expected_electron_start_ticks: u64,
) -> Result<AuthenticatedTopology> {
    let credentials = peer_credentials(fd)?;
    let helper_pidfd = open_pidfd(credentials.pid)?;
    let effective_uid = effective_uid();
    if credentials.uid != effective_uid {
        bail!("requester uid does not match the effective uid");
    }

    // Keep this ordering in lockstep with authenticate_broker_peer: no procfs
    // allocation or executable hashing occurs before the peer pidfd.
    let helper = capture_process_with_pidfd(credentials.pid, helper_pidfd, true)?;
    let codex = capture_process(helper.parent_pid, false)?;
    let electron = capture_process(codex.parent_pid, false)?;
    let broker = capture_process(std::process::id(), true)?;

    if electron.pid != expected_electron_pid
        || electron.start_ticks != expected_electron_start_ticks
    {
        bail!("requester does not descend from the bound Electron process");
    }
    validate_shared_topology(&helper, &codex, &electron, &broker, effective_uid)?;
    for identity in [&helper, &codex, &electron, &broker] {
        ensure_identity_live(identity)?;
    }
    Ok(AuthenticatedTopology {
        electron_pid: electron.pid,
        electron_start_ticks: electron.start_ticks,
        electron_executable_dev: electron.executable_dev,
        electron_executable_ino: electron.executable_ino,
        broker_pid: broker.pid,
        broker_start_ticks: broker.start_ticks,
        broker_executable_dev: broker.executable_dev,
        broker_executable_ino: broker.executable_ino,
        boot_id: read_boot_id()?,
        _identities: vec![helper, codex, electron, broker],
    })
}

pub fn ensure_bound_parent_live(topology: &AuthenticatedTopology) -> Result<()> {
    for identity in &topology._identities {
        ensure_identity_live(identity)?;
    }
    Ok(())
}

pub fn verify_exclusive_legacy_generation(topology: &AuthenticatedTopology) -> Result<()> {
    ensure_bound_parent_live(topology)?;
    if read_boot_id()? != topology.boot_id {
        bail!("boot identity changed during legacy generation verification");
    }
    let mut electron_mains = Vec::new();
    let mut legacy_brokers = Vec::new();
    for entry in fs::read_dir("/proc").context("process inventory is unavailable")? {
        let entry = entry?;
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|value| value.parse::<u32>().ok())
        else {
            continue;
        };
        let executable_path = match fs::read_link(format!("/proc/{pid}/exe")) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let command = match read_process_arguments(pid) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let is_electron_main = executable_path.file_name().and_then(|value| value.to_str())
            == Some("ChatGPT")
            && !process_has_argument_prefix(&command, b"--type=");
        if is_electron_main {
            electron_mains.push(capture_process(pid, false)?);
            continue;
        }
        let is_legacy_broker = process_has_exact_argument(&command, b"--legacy-thread-broker");
        if is_legacy_broker {
            legacy_brokers.push(capture_process(pid, true)?);
        }
    }
    if electron_mains.len() != 1
        || electron_mains[0].pid != topology.electron_pid
        || electron_mains[0].start_ticks != topology.electron_start_ticks
        || electron_mains[0].executable_dev != topology.electron_executable_dev
        || electron_mains[0].executable_ino != topology.electron_executable_ino
        || legacy_brokers.len() != 1
        || legacy_brokers[0].pid != topology.broker_pid
        || legacy_brokers[0].start_ticks != topology.broker_start_ticks
        || legacy_brokers[0].executable_dev != topology.broker_executable_dev
        || legacy_brokers[0].executable_ino != topology.broker_executable_ino
    {
        bail!("legacy recovery requires one exact live Electron and broker generation");
    }
    ensure_bound_parent_live(topology)
}

pub fn journal_predates_current_generation(
    topology: &AuthenticatedTopology,
    modified_unix_seconds: i64,
    modified_nanoseconds: i64,
) -> Result<bool> {
    if read_boot_id()? != topology.boot_id {
        bail!("boot identity changed during legacy chronology verification");
    }
    let boot_seconds = fs::read_to_string("/proc/stat")?
        .lines()
        .find_map(|line| line.strip_prefix("btime "))
        .ok_or_else(|| anyhow::anyhow!("kernel boot time is unavailable"))?
        .parse::<i64>()
        .context("kernel boot time is invalid")?;
    let ticks_per_second = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
    if ticks_per_second <= 0 {
        bail!("kernel clock tick rate is unavailable");
    }
    if !(0..1_000_000_000).contains(&modified_nanoseconds) {
        bail!("continuation journal modification time is invalid");
    }
    let ticks_per_second = ticks_per_second as u64;
    let elapsed_seconds = topology.electron_start_ticks / ticks_per_second;
    let elapsed_nanoseconds = (topology.electron_start_ticks % ticks_per_second)
        .saturating_mul(1_000_000_000)
        / ticks_per_second;
    let start_seconds = boot_seconds
        .checked_add(elapsed_seconds as i64)
        .ok_or_else(|| anyhow::anyhow!("Electron start time overflowed"))?;
    Ok((modified_unix_seconds, modified_nanoseconds) < (start_seconds, elapsed_nanoseconds as i64))
}

fn read_boot_id() -> Result<String> {
    let value = fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
    let value = value.trim().to_string();
    let bytes = value.as_bytes();
    if bytes.len() != 36
        || !bytes.iter().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase(),
        })
    {
        bail!("boot identity is malformed");
    }
    Ok(value)
}

fn read_process_arguments(pid: u32) -> Result<Vec<Vec<u8>>> {
    const MAX_COMMAND_BYTES: u64 = 65_536;
    let path = format!("/proc/{pid}/cmdline");
    let metadata = fs::metadata(&path)?;
    if metadata.len() > MAX_COMMAND_BYTES {
        bail!("process command line exceeds the recovery census bound");
    }
    let payload = fs::read(path)?;
    if payload.is_empty() || payload.len() as u64 > MAX_COMMAND_BYTES {
        bail!("process command line is unavailable or oversized");
    }
    Ok(payload
        .split(|byte| *byte == 0)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .collect())
}

fn process_has_exact_argument(arguments: &[Vec<u8>], expected: &[u8]) -> bool {
    arguments.iter().any(|argument| {
        argument
            .split(|byte| byte.is_ascii_whitespace())
            .any(|token| token == expected)
    })
}

fn process_has_argument_prefix(arguments: &[Vec<u8>], expected_prefix: &[u8]) -> bool {
    arguments.iter().any(|argument| {
        argument
            .split(|byte| byte.is_ascii_whitespace())
            .any(|token| token.starts_with(expected_prefix))
    })
}

fn validate_shared_topology(
    helper: &ProcessIdentity,
    codex: &ProcessIdentity,
    electron: &ProcessIdentity,
    broker: &ProcessIdentity,
    effective_uid: u32,
) -> Result<()> {
    for identity in [helper, codex, electron, broker] {
        if identity.uid != effective_uid {
            bail!("process topology crosses a uid boundary");
        }
    }
    validate_electron(electron, effective_uid)?;
    let facts = IdentityFacts {
        helper_pid: helper.pid,
        helper_parent_pid: helper.parent_pid,
        helper_hash: helper
            .executable_sha256
            .ok_or_else(|| anyhow::anyhow!("requester executable hash is unavailable"))?,
        codex_pid: codex.pid,
        codex_parent_pid: codex.parent_pid,
        codex_path: codex.executable_path.clone(),
        electron_pid: electron.pid,
        electron_path: electron.executable_path.clone(),
        broker_pid: broker.pid,
        broker_parent_pid: broker.parent_pid,
        broker_hash: broker
            .executable_sha256
            .ok_or_else(|| anyhow::anyhow!("broker executable hash is unavailable"))?,
    };
    validate_facts(&facts)?;

    let expected_codex = electron
        .executable_path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("Electron executable has no application directory"))?
        .join("resources/codex");
    let expected_metadata =
        fs::metadata(&expected_codex).with_context(|| "bundled Codex executable is unavailable")?;
    if expected_metadata.dev() != codex.executable_dev
        || expected_metadata.ino() != codex.executable_ino
    {
        bail!("requester parent is not the exact Electron-bundled Codex executable");
    }
    Ok(())
}

fn validate_facts(facts: &IdentityFacts) -> Result<()> {
    if facts.helper_parent_pid != facts.codex_pid
        || facts.codex_parent_pid != facts.electron_pid
        || facts.broker_parent_pid != facts.electron_pid
    {
        bail!(
            "process ancestry does not match helper -> Codex -> Electron plus broker -> Electron"
        );
    }
    if facts.helper_pid == facts.broker_pid || facts.helper_hash != facts.broker_hash {
        bail!("requester and broker executable identities do not match");
    }
    if facts
        .electron_path
        .file_name()
        .and_then(|value| value.to_str())
        != Some("ChatGPT")
        || facts
            .codex_path
            .file_name()
            .and_then(|value| value.to_str())
            != Some("codex")
    {
        bail!("process executables do not match the packaged Electron/Codex identities");
    }
    Ok(())
}

fn validate_electron(identity: &ProcessIdentity, effective_uid: u32) -> Result<()> {
    if identity.uid != effective_uid
        || identity
            .executable_path
            .file_name()
            .and_then(|value| value.to_str())
            != Some("ChatGPT")
    {
        bail!("broker parent is not the same-uid ChatGPT Electron executable");
    }
    Ok(())
}

fn capture_process(pid: u32, hash_executable: bool) -> Result<ProcessIdentity> {
    let pidfd = open_pidfd(pid)?;
    capture_process_with_pidfd(pid, pidfd, hash_executable)
}

fn capture_process_with_pidfd(
    pid: u32,
    pidfd: OwnedFd,
    hash_executable: bool,
) -> Result<ProcessIdentity> {
    let before = read_process_stat(pid)?;
    if is_terminal_state(before.state) {
        bail!("process is not live");
    }
    let proc_metadata =
        fs::metadata(format!("/proc/{pid}")).with_context(|| "process metadata is unavailable")?;
    let executable_path = fs::read_link(format!("/proc/{pid}/exe"))
        .with_context(|| "process executable path is unavailable")?;
    if !executable_path.is_absolute()
        || executable_path
            .as_os_str()
            .to_string_lossy()
            .ends_with(" (deleted)")
    {
        bail!("process executable path is not immutable");
    }
    let executable = File::open(format!("/proc/{pid}/exe"))
        .with_context(|| "process executable descriptor is unavailable")?;
    let executable_metadata = executable
        .metadata()
        .with_context(|| "process executable metadata is unavailable")?;
    if !executable_metadata.is_file()
        || executable_metadata.mode() & 0o022 != 0
        || executable_metadata.len() == 0
        || executable_metadata.len() > MAX_EXECUTABLE_BYTES
    {
        bail!("process executable is not a non-group-writable regular file");
    }
    let executable_sha256 = hash_executable
        .then(|| hash_descriptor(&executable))
        .transpose()?;
    let after = read_process_stat(pid)?;
    if before != after || pidfd_exited(pidfd.as_raw_fd())? {
        bail!("process identity changed during authentication");
    }
    Ok(ProcessIdentity {
        pid,
        parent_pid: before.parent_pid,
        start_ticks: before.start_ticks,
        state: before.state,
        uid: proc_metadata.uid(),
        executable_path,
        executable_sha256,
        executable_dev: executable_metadata.dev(),
        executable_ino: executable_metadata.ino(),
        _pidfd: pidfd,
        _executable: executable,
    })
}

fn ensure_identity_live(identity: &ProcessIdentity) -> Result<()> {
    if pidfd_exited(identity._pidfd.as_raw_fd())? {
        bail!("authenticated process exited");
    }
    let current = read_process_stat(identity.pid)?;
    if current.start_ticks != identity.start_ticks
        || current.parent_pid != identity.parent_pid
        || is_terminal_state(current.state)
    {
        bail!("authenticated process identity changed");
    }
    let executable_metadata = identity
        ._executable
        .metadata()
        .with_context(|| "authenticated executable descriptor became unavailable")?;
    if executable_metadata.dev() != identity.executable_dev
        || executable_metadata.ino() != identity.executable_ino
    {
        bail!("authenticated executable descriptor changed");
    }
    Ok(())
}

fn read_process_stat(pid: u32) -> Result<ProcessStat> {
    let value = fs::read_to_string(format!("/proc/{pid}/stat"))
        .with_context(|| "process stat is unavailable")?;
    parse_process_stat(&value)
}

fn parse_process_stat(value: &str) -> Result<ProcessStat> {
    let (_, suffix) = value
        .rsplit_once(')')
        .ok_or_else(|| anyhow::anyhow!("malformed process stat"))?;
    let fields = suffix.split_whitespace().collect::<Vec<_>>();
    let state = fields
        .first()
        .and_then(|value| value.chars().next())
        .ok_or_else(|| anyhow::anyhow!("missing process state"))?;
    let parent_pid = fields
        .get(1)
        .ok_or_else(|| anyhow::anyhow!("missing parent pid"))?
        .parse()
        .context("invalid parent pid")?;
    let start_ticks = fields
        .get(19)
        .ok_or_else(|| anyhow::anyhow!("missing process start ticks"))?
        .parse()
        .context("invalid process start ticks")?;
    Ok(ProcessStat {
        state,
        parent_pid,
        start_ticks,
    })
}

fn is_terminal_state(state: char) -> bool {
    matches!(state, 'Z' | 'X' | 'x')
}

fn hash_descriptor(file: &File) -> Result<[u8; 32]> {
    let mut reader = file
        .try_clone()
        .context("failed to duplicate executable descriptor")?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; HASH_BUFFER_BYTES];
    loop {
        let count = reader
            .read(&mut buffer)
            .context("failed to hash executable descriptor")?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    Ok(hasher.finalize().into())
}

fn peer_credentials(fd: RawFd) -> Result<PeerCredentials> {
    let mut credentials = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut length = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let result = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut credentials as *mut libc::ucred).cast(),
            &mut length,
        )
    };
    if result != 0 || length as usize != std::mem::size_of::<libc::ucred>() {
        return Err(std::io::Error::last_os_error()).context("failed to read peer credentials");
    }
    if credentials.pid <= 0 {
        bail!("peer credentials did not contain a process id");
    }
    Ok(PeerCredentials {
        pid: credentials.pid as u32,
        uid: credentials.uid,
    })
}

fn open_pidfd(pid: u32) -> Result<OwnedFd> {
    let raw = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0_u32) };
    if raw < 0 {
        return Err(std::io::Error::last_os_error()).context("pidfd_open failed");
    }
    Ok(unsafe { OwnedFd::from_raw_fd(raw as RawFd) })
}

fn pidfd_exited(fd: RawFd) -> Result<bool> {
    let mut poll_fd = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    let result = unsafe { libc::poll(&mut poll_fd, 1, 0) };
    if result < 0 {
        return Err(std::io::Error::last_os_error()).context("pidfd poll failed");
    }
    Ok(result > 0)
}

fn effective_uid() -> u32 {
    unsafe { libc::geteuid() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn stat_line(name: &str, state: char, ppid: u32, start_ticks: u64) -> String {
        let mut fields = vec!["0".to_string(); 50];
        fields[0] = state.to_string();
        fields[1] = ppid.to_string();
        fields[19] = start_ticks.to_string();
        format!("42 ({name}) {}", fields.join(" "))
    }

    #[test]
    fn parses_parent_and_start_ticks_with_parentheses_in_comm() {
        assert_eq!(
            parse_process_stat(&stat_line("Codex (worker)", 'S', 41, 9001)).unwrap(),
            ProcessStat {
                state: 'S',
                parent_pid: 41,
                start_ticks: 9001,
            }
        );
    }

    #[test]
    fn pure_topology_seam_rejects_wrong_ancestry_hash_and_names() {
        let hash = [7_u8; 32];
        let valid = IdentityFacts {
            helper_pid: 30,
            helper_parent_pid: 20,
            helper_hash: hash,
            codex_pid: 20,
            codex_parent_pid: 10,
            codex_path: Path::new("/app/resources/codex").to_path_buf(),
            electron_pid: 10,
            electron_path: Path::new("/app/ChatGPT").to_path_buf(),
            broker_pid: 40,
            broker_parent_pid: 10,
            broker_hash: hash,
        };
        validate_facts(&valid).unwrap();

        let mut wrong = valid.clone();
        wrong.codex_parent_pid = 11;
        assert!(validate_facts(&wrong).is_err());
        wrong = valid.clone();
        wrong.broker_hash = [8_u8; 32];
        assert!(validate_facts(&wrong).is_err());
        wrong = valid;
        wrong.codex_path = Path::new("/app/resources/not-codex").to_path_buf();
        assert!(validate_facts(&wrong).is_err());
    }

    #[test]
    fn terminal_process_states_are_rejected() {
        assert!(is_terminal_state('Z'));
        assert!(is_terminal_state('X'));
        assert!(!is_terminal_state('S'));
    }

    #[test]
    fn peer_credential_capture_precedes_pidfd_and_procfs_in_production_sources() {
        let source = include_str!("legacy_thread_identity.rs");
        for function in ["authenticate_broker_peer_fd", "authenticate_helper_peer_fd"] {
            let start = source.find(&format!("pub fn {function}")).unwrap();
            let body = &source[start..];
            let peer = body.find("peer_credentials(").unwrap();
            let pidfd = body.find("open_pidfd(").unwrap();
            let uid = body.find("credentials.uid != effective_uid").unwrap();
            let capture = body.find("capture_process_with_pidfd(").unwrap();
            assert!(peer < pidfd && pidfd < uid && uid < capture);
        }
    }
}
