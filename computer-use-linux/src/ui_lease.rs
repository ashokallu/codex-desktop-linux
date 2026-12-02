use rmcp::schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    env,
    ffi::CString,
    fmt,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    os::{
        fd::AsRawFd,
        unix::{
            ffi::OsStrExt,
            fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
        },
    },
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{Mutex, OwnedMutexGuard};

const DEFAULT_LEASE_TTL_MS: u64 = 30_000;
const MIN_LEASE_TTL_MS: u64 = 250;
const MAX_LEASE_TTL_MS: u64 = 120_000;
const PAUSE_SCHEMA_VERSION: u32 = 1;
const MAX_PAUSE_RECORD_BYTES: u64 = 4_096;
const PAUSE_FILE_NAME: &str = "computer-use-ui.pause.json";
const PAUSE_LOCK_FILE_NAME: &str = "computer-use-ui.pause.lock";
const PAUSE_CLEARING_FILE_NAME: &str = "computer-use-ui.pause.clearing.json";
const PAUSE_CLEARED_FILE_NAME: &str = "computer-use-ui.pause.cleared.json";
const PAUSE_OWNER_FILE_NAME: &str = "computer-use-ui.pause.owner.json";
const PAUSE_LOCK_RETRY_COUNT: usize = 200;

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UiLeasePurpose {
    FreshTaskBootstrap,
    SemanticAppAction,
    PointerClick,
    PointerScroll,
    PointerDrag,
    WindowManagement,
    NonEnterKeyChord,
    ScreenshotCapture,
    BulkTextInsert,
}

impl UiLeasePurpose {
    pub const fn code(self) -> &'static str {
        match self {
            Self::FreshTaskBootstrap => "fresh_task_bootstrap",
            Self::SemanticAppAction => "semantic_app_action",
            Self::PointerClick => "pointer_click",
            Self::PointerScroll => "pointer_scroll",
            Self::PointerDrag => "pointer_drag",
            Self::WindowManagement => "window_management",
            Self::NonEnterKeyChord => "non_enter_key_chord",
            Self::ScreenshotCapture => "screenshot_capture",
            Self::BulkTextInsert => "bulk_text_insert",
        }
    }

    pub const fn fixed_label(self) -> &'static str {
        match self {
            Self::FreshTaskBootstrap => "create a fresh Codex task",
            Self::SemanticAppAction => "perform a target-bound application action",
            Self::PointerClick => "click a verified desktop target",
            Self::PointerScroll => "scroll a verified desktop target",
            Self::PointerDrag => "drag within a verified desktop target",
            Self::WindowManagement => "manage a verified desktop window",
            Self::NonEnterKeyChord => "send a non-submitting key chord",
            Self::ScreenshotCapture => "capture the verified desktop target",
            Self::BulkTextInsert => "commit one target-owned bulk text edit",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UiPauseReason {
    HumanInputDetected,
    InputOwnershipAmbiguous,
    InputMonitoringUnavailable,
}

impl UiPauseReason {
    pub const fn fixed_label(self) -> &'static str {
        match self {
            Self::HumanInputDetected => "physical or ambiguous pointer/focus activity was detected",
            Self::InputOwnershipAmbiguous => "input ownership could not be distinguished safely",
            Self::InputMonitoringUnavailable => "physical input monitoring became unavailable",
        }
    }
}

#[derive(Clone, Debug, Deserialize, JsonSchema)]
pub struct AcquireUiLeaseParams {
    pub ttl_ms: Option<u64>,
    pub purpose: UiLeasePurpose,
}

#[derive(Clone, Debug, Deserialize, JsonSchema)]
pub struct ReleaseUiLeaseParams {
    pub lease_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct LeaseMetadata {
    lease_id: String,
    owner_pid: u32,
    owner_instance: String,
    acquired_at_ms: u64,
    expires_at_ms: u64,
    purpose: UiLeasePurpose,
}

#[derive(Clone, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct UiPauseMetadata {
    pub schema_version: u32,
    pub pause_id: String,
    pub reason: UiPauseReason,
    pub purpose: UiLeasePurpose,
    pub created_at_wall_ms: u64,
    pub session_marker: String,
    pub source_generation: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct UiPauseOwner {
    pub schema_version: u32,
    pub pause_id: String,
    pub owner_pid: u32,
    pub owner_instance: String,
    /// Start time of `owner_pid`, so a reused PID is not mistaken for the owner.
    /// Records written before this field existed have no value.
    #[serde(default)]
    pub owner_process_start: Option<u64>,
}

#[derive(Clone, Debug, Eq, JsonSchema, PartialEq, Serialize)]
pub struct UiActiveLeaseMetadata {
    pub lease_id: String,
    pub purpose: UiLeasePurpose,
}

#[derive(Clone, Copy, Debug, Eq, JsonSchema, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UiLeaseStatusCode {
    Available,
    HeldByThisProcess,
    HeldByOtherProcess,
    Released,
    Paused,
    ReconciliationRequired,
    Cleared,
    NoPause,
    RecoveryRequired,
    Error,
}

#[derive(Clone, Debug, Serialize, JsonSchema)]
pub struct UiLeaseOutput {
    pub ok: bool,
    pub status_code: UiLeaseStatusCode,
    pub available: bool,
    pub held_by_this_process: bool,
    pub lease_id: Option<String>,
    pub owner_pid: Option<u32>,
    pub acquired_at_ms: Option<u64>,
    pub expires_at_ms: Option<u64>,
    pub purpose: Option<UiLeasePurpose>,
    pub pause: Option<UiPauseMetadata>,
    pub message: String,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct UiLeaseOperationError {
    pub status_code: UiLeaseStatusCode,
    pub pause: Option<UiPauseMetadata>,
    pub message: String,
}

impl fmt::Display for UiLeaseOperationError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for UiLeaseOperationError {}

struct HeldLease {
    file: File,
    metadata: LeaseMetadata,
}

pub struct UiLeaseOperationGuard {
    _guard: OwnedMutexGuard<Option<HeldLease>>,
}

pub struct UiMaintenanceGuard(File);

impl Drop for UiMaintenanceGuard {
    fn drop(&mut self) {
        unlock_file(&self.0);
    }
}

pub fn try_acquire_maintenance_guard() -> io::Result<Option<UiMaintenanceGuard>> {
    try_acquire_maintenance_guard_at(&maintenance_lock_path())
}

fn try_acquire_maintenance_guard_at(path: &Path) -> io::Result<Option<UiMaintenanceGuard>> {
    try_lock_file(path).map(|guard| guard.map(UiMaintenanceGuard))
}

impl UiLeaseOperationGuard {
    pub fn active_metadata(&self) -> Option<UiActiveLeaseMetadata> {
        self._guard.as_ref().map(|held| UiActiveLeaseMetadata {
            lease_id: held.metadata.lease_id.clone(),
            purpose: held.metadata.purpose,
        })
    }
}

pub enum UiMonitorLeaseState {
    Active(UiActiveLeaseMetadata),
    Busy,
    Inactive,
}

struct PauseLockGuard(File);

impl Drop for PauseLockGuard {
    fn drop(&mut self) {
        unlock_file(&self.0);
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PauseRecordSource {
    Active,
    Clearing,
}

enum PauseInspection {
    None,
    Active {
        metadata: UiPauseMetadata,
        source: PauseRecordSource,
    },
    RecoveryRequired(String),
}

#[derive(Clone)]
pub struct UiLeaseManager {
    inner: Arc<Mutex<Option<HeldLease>>>,
    lock_path: Arc<PathBuf>,
    pause_path: Arc<PathBuf>,
    pause_lock_path: Arc<PathBuf>,
    pause_clearing_path: Arc<PathBuf>,
    pause_cleared_path: Arc<PathBuf>,
    pause_owner_path: Arc<PathBuf>,
    /// Pause this manager created or recorded as held here. It backs the
    /// watcher's ownership check when the owner sidecar could not be written.
    claimed_pause_id: Arc<std::sync::Mutex<Option<String>>>,
    owner_instance: Arc<String>,
    session_marker: Arc<Result<String, String>>,
}

impl Default for UiLeaseManager {
    fn default() -> Self {
        Self::new(default_lock_path())
    }
}

impl UiLeaseManager {
    /// Each HTTP session owns its lease separately while sharing the same
    /// filesystem lock and pause records with every other session.
    pub(crate) fn fresh_session(&self) -> Self {
        let mut manager = Self::new((*self.lock_path).clone());
        manager.session_marker = Arc::clone(&self.session_marker);
        manager
    }

    fn new(lock_path: PathBuf) -> Self {
        let parent = lock_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        Self {
            inner: Arc::new(Mutex::new(None)),
            lock_path: Arc::new(lock_path),
            pause_path: Arc::new(parent.join(PAUSE_FILE_NAME)),
            pause_lock_path: Arc::new(parent.join(PAUSE_LOCK_FILE_NAME)),
            pause_clearing_path: Arc::new(parent.join(PAUSE_CLEARING_FILE_NAME)),
            pause_cleared_path: Arc::new(parent.join(PAUSE_CLEARED_FILE_NAME)),
            pause_owner_path: Arc::new(parent.join(PAUSE_OWNER_FILE_NAME)),
            claimed_pause_id: Arc::new(std::sync::Mutex::new(None)),
            owner_instance: Arc::new(random_id()),
            session_marker: Arc::new(current_session_marker().map_err(|error| error.to_string())),
        }
    }

    #[cfg(test)]
    pub(crate) fn for_test(lock_path: PathBuf) -> Self {
        let mut manager = Self::new(lock_path);
        manager.session_marker = Arc::new(Ok("test-login-session-v1".to_string()));
        manager
    }

    pub fn session_marker(&self) -> Result<&str, &str> {
        self.session_marker
            .as_ref()
            .as_ref()
            .map(String::as_str)
            .map_err(String::as_str)
    }

    pub(crate) fn owner_instance(&self) -> &str {
        self.owner_instance.as_str()
    }

    pub(crate) fn pause_owner(&self) -> Option<UiPauseOwner> {
        let metadata = fs::symlink_metadata(&*self.pause_owner_path).ok()?;
        if !metadata.file_type().is_file()
            || metadata.uid() != unsafe { libc::getuid() }
            || metadata.mode() & 0o077 != 0
            || metadata.len() > 4_096
        {
            return None;
        }
        let bytes = fs::read(&*self.pause_owner_path).ok()?;
        let owner = serde_json::from_slice::<UiPauseOwner>(&bytes).ok()?;
        (owner.schema_version == 1 && valid_pause_id(&owner.pause_id))
            .then_some(owner)
    }

    /// Whether this backend owns `pause_id` for automatic native-decision checks.
    pub(crate) fn pause_owned_by_this_backend(&self, pause_id: &str) -> bool {
        let owner = self.pause_owner();
        let claimed = self
            .claimed_pause_id
            .lock()
            .ok()
            .and_then(|claimed| (*claimed).clone());
        owner_is_this_backend(
            owner.as_ref(),
            claimed.as_deref(),
            pause_id,
            std::process::id(),
            self.owner_instance(),
        )
    }

    fn claim_pause_for_this_backend(&self, pause_id: &str) {
        if let Ok(mut claimed) = self.claimed_pause_id.lock() {
            *claimed = Some(pause_id.to_string());
        }
    }

    fn release_pause_claim(&self, pause_id: &str) {
        if let Ok(mut claimed) = self.claimed_pause_id.lock() {
            if claimed.as_deref() == Some(pause_id) {
                *claimed = None;
            }
        }
    }

    pub async fn acquire(&self, params: AcquireUiLeaseParams) -> UiLeaseOutput {
        self.acquire_with_maintenance(params).await.0
    }

    pub async fn acquire_with_maintenance(
        &self,
        params: AcquireUiLeaseParams,
    ) -> (UiLeaseOutput, Option<UiMaintenanceGuard>) {
        let _maintenance = match self.try_acquire_maintenance() {
            Ok(Some(guard)) => guard,
            Ok(None) => {
                return (
                    failure_output(
                        "Computer Use maintenance is active; no UI lease was acquired.".to_string(),
                    ),
                    None,
                )
            }
            Err(error) => {
                return (
                    failure_output(format!(
                        "Could not lock Computer Use maintenance state: {error}"
                    )),
                    None,
                )
            }
        };
        let output = self.acquire_under_maintenance(params).await;
        (output, Some(_maintenance))
    }

    pub(crate) fn try_acquire_maintenance(&self) -> io::Result<Option<UiMaintenanceGuard>> {
        let path = self.lock_path.parent().map_or_else(
            || PathBuf::from("computer-use-maintenance.lock"),
            |parent| parent.join("computer-use-maintenance.lock"),
        );
        try_acquire_maintenance_guard_at(&path)
    }

    async fn acquire_under_maintenance(&self, params: AcquireUiLeaseParams) -> UiLeaseOutput {
        let (_pause_lock, mut guard) = match self.lock_pause_and_lease().await {
            Ok(guards) => guards,
            Err(error) => return pause_lock_failure(error),
        };
        if let Some(output) = self.blocked_by_pause() {
            return output;
        }

        let ttl_ms = params
            .ttl_ms
            .unwrap_or(DEFAULT_LEASE_TTL_MS)
            .clamp(MIN_LEASE_TTL_MS, MAX_LEASE_TTL_MS);
        let now = unix_time_ms();
        release_if_expired(&mut guard, now);

        if let Some(held) = guard.as_mut() {
            held.metadata.expires_at_ms = now.saturating_add(ttl_ms);
            held.metadata.purpose = params.purpose;
            let metadata = held.metadata.clone();
            if let Err(error) = write_metadata(&mut held.file, &metadata) {
                let held = guard.take().expect("held lease disappeared");
                release_file(held);
                return failure_output(format!(
                    "Failed to renew the Computer Use UI lease: {error}"
                ));
            }
            drop(guard);
            self.schedule_expiry(metadata.lease_id.clone(), ttl_ms);
            return held_output(&metadata, "Renewed this task's Computer Use UI lease.");
        }

        let mut file = match try_lock_file(&self.lock_path) {
            Ok(Some(file)) => file,
            Ok(None) => {
                return busy_output(
                    read_metadata(&self.lock_path).ok().flatten(),
                    "Another Codex task currently owns the Computer Use UI lease.",
                );
            }
            Err(error) => {
                return failure_output(format!(
                    "Could not acquire the Computer Use UI lease: {error}"
                ));
            }
        };
        let metadata = LeaseMetadata {
            lease_id: random_id(),
            owner_pid: std::process::id(),
            owner_instance: (*self.owner_instance).clone(),
            acquired_at_ms: now,
            expires_at_ms: now.saturating_add(ttl_ms),
            purpose: params.purpose,
        };
        if let Err(error) = write_metadata(&mut file, &metadata) {
            unlock_file(&file);
            return failure_output(format!(
                "Could not record the Computer Use UI lease: {error}"
            ));
        }
        *guard = Some(HeldLease {
            file,
            metadata: metadata.clone(),
        });
        drop(guard);
        self.schedule_expiry(metadata.lease_id.clone(), ttl_ms);
        held_output(
            &metadata,
            "Acquired the Computer Use UI lease for this task.",
        )
    }

    pub async fn status(&self) -> UiLeaseOutput {
        let (_pause_lock, mut guard) = match self.lock_pause_and_lease().await {
            Ok(guards) => guards,
            Err(error) => return pause_lock_failure(error),
        };
        if let Some(output) = self.blocked_by_pause() {
            return output;
        }

        let now = unix_time_ms();
        release_if_expired(&mut guard, now);
        if let Some(held) = guard.as_ref() {
            return held_output(
                &held.metadata,
                "This task owns the active Computer Use UI lease.",
            );
        }
        match try_lock_file(&self.lock_path) {
            Ok(Some(file)) => {
                unlock_file(&file);
                available_output("The Computer Use UI lease is available.")
            }
            Ok(None) => busy_output(
                read_metadata(&self.lock_path).ok().flatten(),
                "Another Codex task owns the Computer Use UI lease.",
            ),
            Err(error) => failure_output(format!(
                "Could not inspect the Computer Use UI lease: {error}"
            )),
        }
    }

    pub async fn release(&self, params: ReleaseUiLeaseParams) -> UiLeaseOutput {
        let (_pause_lock, mut guard) = match self.lock_pause_and_lease().await {
            Ok(guards) => guards,
            Err(error) => return pause_lock_failure(error),
        };
        let pause = match self.inspect_pause_locked() {
            PauseInspection::None => None,
            PauseInspection::Active { metadata, .. } => Some(metadata),
            PauseInspection::RecoveryRequired(message) => return recovery_output(message),
        };
        let Some(held) = guard.as_ref() else {
            return failure_output(
                "This process does not own an unexpired Computer Use UI lease; the supplied lease may already have expired."
                    .to_string(),
            );
        };
        if held.metadata.lease_id != params.lease_id {
            return failure_output(
                "The supplied lease id does not belong to this Computer Use process.".to_string(),
            );
        }
        let held = guard.take().expect("held lease disappeared");
        let metadata = held.metadata.clone();
        release_file(held);
        UiLeaseOutput {
            ok: true,
            status_code: pause
                .as_ref()
                .map_or(UiLeaseStatusCode::Released, |_| UiLeaseStatusCode::Paused),
            available: pause.is_none(),
            held_by_this_process: false,
            lease_id: Some(metadata.lease_id),
            owner_pid: Some(metadata.owner_pid),
            acquired_at_ms: Some(metadata.acquired_at_ms),
            expires_at_ms: Some(metadata.expires_at_ms),
            purpose: Some(metadata.purpose),
            pause,
            message: "Released this task's Computer Use UI lease.".to_string(),
        }
    }

    pub async fn operation_guard(&self) -> Result<UiLeaseOperationGuard, UiLeaseOperationError> {
        let (_pause_lock, mut guard) = self.lock_pause_and_lease().await.map_err(|error| {
            operation_error(
                UiLeaseStatusCode::RecoveryRequired,
                None,
                format!("Could not lock the persistent Computer Use pause state: {error}"),
            )
        })?;
        match self.inspect_pause_locked() {
            PauseInspection::None => {}
            PauseInspection::Active { metadata, .. } => {
                return Err(operation_error(
                    UiLeaseStatusCode::Paused,
                    Some(metadata),
                    "Computer Use is paused for human control. Consume a native resume decision before acquiring another lease.".to_string(),
                ));
            }
            PauseInspection::RecoveryRequired(message) => {
                return Err(operation_error(
                    UiLeaseStatusCode::RecoveryRequired,
                    None,
                    message,
                ));
            }
        }
        let now = unix_time_ms();
        release_if_expired(&mut guard, now);
        if guard.is_some() {
            Ok(UiLeaseOperationGuard { _guard: guard })
        } else {
            Err(operation_error(
                UiLeaseStatusCode::Error,
                None,
                "This Computer Use process does not own an unexpired global UI lease. Complete broad target discovery before acquire_ui_lease, then invoke the bounded headed action before the returned expires_at_ms. A missing lease after that deadline is normal fail-closed expiry, not evidence that ownership moved to another process. No headed mutation was attempted.".to_string(),
            ))
        }
    }

    pub async fn active_metadata(&self) -> Result<UiActiveLeaseMetadata, UiLeaseOperationError> {
        let (_pause_lock, mut guard) = self.lock_pause_and_lease().await.map_err(|error| {
            operation_error(
                UiLeaseStatusCode::RecoveryRequired,
                None,
                format!("Could not lock the persistent Computer Use pause state: {error}"),
            )
        })?;
        match self.inspect_pause_locked() {
            PauseInspection::None => {}
            PauseInspection::Active { metadata, .. } => {
                return Err(operation_error(
                    UiLeaseStatusCode::Paused,
                    Some(metadata),
                    "Computer Use is paused for human control.".to_string(),
                ));
            }
            PauseInspection::RecoveryRequired(message) => {
                return Err(operation_error(
                    UiLeaseStatusCode::RecoveryRequired,
                    None,
                    message,
                ));
            }
        }
        release_if_expired(&mut guard, unix_time_ms());
        guard
            .as_ref()
            .map(|held| UiActiveLeaseMetadata {
                lease_id: held.metadata.lease_id.clone(),
                purpose: held.metadata.purpose,
            })
            .ok_or_else(|| {
                operation_error(
                    UiLeaseStatusCode::Error,
                    None,
                    "This process does not own an active Computer Use UI lease.".to_string(),
                )
            })
    }

    pub fn monitor_lease_state(&self) -> UiMonitorLeaseState {
        let Ok(mut guard) = self.inner.try_lock() else {
            return UiMonitorLeaseState::Busy;
        };
        release_if_expired(&mut guard, unix_time_ms());
        guard
            .as_ref()
            .map_or(UiMonitorLeaseState::Inactive, |held| {
                UiMonitorLeaseState::Active(UiActiveLeaseMetadata {
                    lease_id: held.metadata.lease_id.clone(),
                    purpose: held.metadata.purpose,
                })
            })
    }

    /// Persist a pause using the purpose of the currently held lease.
    ///
    /// Drop `UiLeaseOperationGuard` before awaiting this method. It takes the
    /// pause lock before the lease mutex, so retaining the guard while awaiting
    /// this call would wait on the caller's own guard.
    pub async fn pause_current(
        &self,
        reason: UiPauseReason,
        session_marker: &str,
        source_generation: u64,
        pause_id: Option<&str>,
    ) -> UiLeaseOutput {
        let current_session = match self.session_marker() {
            Ok(marker) => marker,
            Err(error) => {
                return recovery_output(format!(
                    "Could not derive the current boot/session marker: {error}"
                ));
            }
        };
        if session_marker != current_session {
            return recovery_output(
                "The input monitor's session marker does not match this backend session; no pause transition was attempted."
                    .to_string(),
            );
        }
        let (_pause_lock, mut guard) = match self.lock_pause_and_lease().await {
            Ok(guards) => guards,
            Err(error) => return pause_lock_failure(error),
        };
        match self.inspect_pause_locked() {
            PauseInspection::None => {}
            PauseInspection::Active { metadata, .. } => {
                // GNOME can persist the pause before the backend observes it.
                // If this process still holds the matching lease, retain the
                // owner sidecar so recovery is routed to this same backend.
                if let Some(held) = guard.as_ref() {
                    let matches_held_lease = metadata.session_marker == current_session
                        && metadata.purpose == held.metadata.purpose
                        && metadata.source_generation == source_generation
                        && pause_id.is_none_or(|id| id == metadata.pause_id);
                    if matches_held_lease && self.pause_owner().is_none() {
                        let owner = UiPauseOwner {
                            schema_version: 1,
                            pause_id: metadata.pause_id.clone(),
                            owner_pid: std::process::id(),
                            owner_instance: self.owner_instance().to_string(),
                            owner_process_start: crate::tree_spill::process_start(
                                std::process::id(),
                            ),
                        };
                        let _ = persist_pause_owner_record(&self.pause_owner_path, &owner);
                        // Claim the pause even if the sidecar write failed, so
                        // this backend still performs the automatic native checks.
                        self.claim_pause_for_this_backend(&metadata.pause_id);
                    }
                }
                if let Some(held) = guard.take() {
                    release_file(held);
                }
                return paused_output(metadata);
            }
            PauseInspection::RecoveryRequired(message) => return recovery_output(message),
        }
        let Some(held) = guard.as_ref() else {
            return failure_output(
                "Cannot persist a Computer Use pause without this process's held UI lease."
                    .to_string(),
            );
        };
        let pause_id = match pause_id {
            Some(pause_id) if valid_pause_id(pause_id) => pause_id.to_string(),
            Some(_) => {
                return recovery_output(
                    "The native takeover pause identifier was invalid; no pause transition was attempted."
                        .to_string(),
                );
            }
            None => random_id(),
        };
        let pause = UiPauseMetadata {
            schema_version: PAUSE_SCHEMA_VERSION,
            pause_id,
            reason,
            purpose: held.metadata.purpose,
            created_at_wall_ms: unix_time_ms(),
            session_marker: current_session.to_string(),
            source_generation,
        };
        if let Err(error) = persist_pause_record(&self.pause_path, &pause) {
            return recovery_output(format!(
                "Could not persist the Computer Use human-control pause: {error}"
            ));
        }
        let owner = UiPauseOwner {
            schema_version: 1,
            pause_id: pause.pause_id.clone(),
            owner_pid: std::process::id(),
            owner_instance: self.owner_instance().to_string(),
            owner_process_start: crate::tree_spill::process_start(std::process::id()),
        };
        let _ = persist_pause_owner_record(&self.pause_owner_path, &owner);
        // This manager created the pause, so it owns the automatic checks even
        // when the sidecar could not be written.
        self.claim_pause_for_this_backend(&pause.pause_id);
        if let Some(held) = guard.take() {
            release_file(held);
        }
        paused_output(pause)
    }

    pub async fn pending_pause(&self) -> UiLeaseOutput {
        let _pause_lock = match self.lock_pause_state().await {
            Ok(lock) => lock,
            Err(error) => return pause_lock_failure(error),
        };
        match self.inspect_pause_locked() {
            PauseInspection::None => no_pause_output(),
            PauseInspection::Active { metadata, .. } => paused_output(metadata),
            PauseInspection::RecoveryRequired(message) => recovery_output(message),
        }
    }

    pub async fn clear_pause_exact(&self, pause_id: &str, session_marker: &str) -> UiLeaseOutput {
        let _pause_lock = match self.lock_pause_state().await {
            Ok(lock) => lock,
            Err(error) => return pause_lock_failure(error),
        };
        let (pause, source) = match self.inspect_pause_locked() {
            PauseInspection::None => return no_pause_output(),
            PauseInspection::Active { metadata, source } => (metadata, source),
            PauseInspection::RecoveryRequired(message) => return recovery_output(message),
        };
        let current_session = match self.session_marker() {
            Ok(marker) => marker,
            Err(error) => {
                return recovery_output(format!(
                    "Could not derive the current boot/session marker: {error}"
                ));
            }
        };
        if pause.session_marker != current_session {
            return recovery_output(
                "The persisted Computer Use pause belongs to a different boot/session marker; recovery is required and the record was not changed.".to_string(),
            );
        }
        if pause.pause_id != pause_id || pause.session_marker != session_marker {
            return mismatched_clear_output(pause);
        }
        if let Err(error) = clear_pause_record(
            &self.pause_path,
            &self.pause_clearing_path,
            &self.pause_cleared_path,
            source,
        ) {
            return recovery_output(format!(
                "Could not complete the serialized Computer Use pause clear transition; the pause remains fail-closed: {error}"
            ));
        }
        let _ = fs::remove_file(&*self.pause_owner_path);
        self.release_pause_claim(&pause.pause_id);
        UiLeaseOutput {
            ok: true,
            status_code: UiLeaseStatusCode::Cleared,
            available: true,
            held_by_this_process: false,
            lease_id: None,
            owner_pid: None,
            acquired_at_ms: None,
            expires_at_ms: None,
            purpose: Some(pause.purpose),
            pause: Some(pause),
            message: "Cleared the exact persistent Computer Use pause after native decision consumption. A new UI lease is required before continuing."
                .to_string(),
        }
    }

    #[cfg(test)]
    pub async fn require_active(&self) -> Result<(), UiLeaseOperationError> {
        self.operation_guard().await.map(drop)
    }

    async fn lock_pause_state(&self) -> io::Result<PauseLockGuard> {
        for _ in 0..PAUSE_LOCK_RETRY_COUNT {
            match try_lock_file(&self.pause_lock_path)? {
                Some(file) => return Ok(PauseLockGuard(file)),
                None => tokio::time::sleep(Duration::from_millis(5)).await,
            }
        }
        Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "timed out waiting for the dedicated pause lock",
        ))
    }

    async fn lock_pause_and_lease(
        &self,
    ) -> io::Result<(PauseLockGuard, OwnedMutexGuard<Option<HeldLease>>)> {
        for _ in 0..PAUSE_LOCK_RETRY_COUNT {
            let pause_lock = match try_lock_file(&self.pause_lock_path)? {
                Some(file) => PauseLockGuard(file),
                None => {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                    continue;
                }
            };
            match Arc::clone(&self.inner).try_lock_owned() {
                Ok(lease_guard) => return Ok((pause_lock, lease_guard)),
                Err(_) => drop(pause_lock),
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "timed out waiting for the coupled pause and lease locks",
        ))
    }

    fn blocked_by_pause(&self) -> Option<UiLeaseOutput> {
        match self.inspect_pause_locked() {
            PauseInspection::None => None,
            PauseInspection::Active { metadata, .. } => Some(paused_output(metadata)),
            PauseInspection::RecoveryRequired(message) => Some(recovery_output(message)),
        }
    }

    fn inspect_pause_locked(&self) -> PauseInspection {
        let active_exists = path_entry_exists(&self.pause_path);
        let clearing_exists = path_entry_exists(&self.pause_clearing_path);
        if active_exists && clearing_exists {
            return PauseInspection::RecoveryRequired(
                "Both active and clearing Computer Use pause records exist; recovery is required and neither record was changed."
                    .to_string(),
            );
        }
        let (path, source) = if active_exists {
            (&*self.pause_path, PauseRecordSource::Active)
        } else if clearing_exists {
            (&*self.pause_clearing_path, PauseRecordSource::Clearing)
        } else {
            return PauseInspection::None;
        };
        let metadata = match read_pause_record(path) {
            Ok(metadata) => metadata,
            Err(error) => {
                return PauseInspection::RecoveryRequired(format!(
                    "The persistent Computer Use pause record is unreadable or unsafe: {error}. The record was not changed."
                ));
            }
        };
        if metadata.schema_version != PAUSE_SCHEMA_VERSION {
            return PauseInspection::RecoveryRequired(format!(
                "The persistent Computer Use pause record uses unsupported schema version {}. The record was not changed.",
                metadata.schema_version
            ));
        }
        let current_session = match self.session_marker() {
            Ok(marker) => marker,
            Err(error) => {
                return PauseInspection::RecoveryRequired(format!(
                    "Could not derive the current boot/session marker: {error}"
                ));
            }
        };
        if metadata.session_marker != current_session {
            return PauseInspection::RecoveryRequired(
                "The persistent Computer Use pause record belongs to a different boot/session marker. Runtime-directory cleanup was expected; recovery is required and the record was not changed."
                    .to_string(),
            );
        }
        PauseInspection::Active { metadata, source }
    }

    fn schedule_expiry(&self, lease_id: String, ttl_ms: u64) {
        let manager = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ttl_ms)).await;
            manager.expire_if_current(&lease_id).await;
        });
    }

    async fn expire_if_current(&self, lease_id: &str) {
        let Ok((_pause_lock, mut guard)) = self.lock_pause_and_lease().await else {
            return;
        };
        let now = unix_time_ms();
        let should_release = guard.as_ref().is_some_and(|held| {
            held.metadata.lease_id == lease_id && held.metadata.expires_at_ms <= now
        });
        if !should_release {
            return;
        }
        if let Some(held) = guard.take() {
            release_file(held);
        }
    }
}

fn default_lock_path() -> PathBuf {
    let uid = unsafe { libc::geteuid() };
    let runtime_root = env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| PathBuf::from(format!("/run/user/{uid}")));
    runtime_root
        .join("codex-desktop")
        .join("computer-use-ui.lock")
}

fn maintenance_lock_path() -> PathBuf {
    default_lock_path().parent().map_or_else(
        || PathBuf::from("computer-use-maintenance.lock"),
        |parent| parent.join("computer-use-maintenance.lock"),
    )
}

fn current_session_marker() -> io::Result<String> {
    let boot_id = fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
    let boot_id = boot_id.trim();
    if boot_id.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "kernel boot id is empty",
        ));
    }
    let explicit_session_id = match env::var_os("XDG_SESSION_ID") {
        None => None,
        Some(value) => Some(value.into_string().map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "XDG_SESSION_ID is not valid Unicode session identity data",
            )
        })?),
    };
    let proc_session_id = fs::read_to_string("/proc/self/sessionid").ok();
    let shared_user_bus_present =
        env::var("DBUS_SESSION_BUS_ADDRESS").is_ok_and(|value| !value.trim().is_empty());
    let session_identity = resolve_login_session_identity(
        explicit_session_id.as_deref(),
        proc_session_id.as_deref(),
        shared_user_bus_present,
    )?;
    Ok(session_marker_digest(
        boot_id,
        unsafe { libc::geteuid() },
        &session_identity,
    ))
}

fn resolve_login_session_identity(
    explicit_session_id: Option<&str>,
    proc_session_id: Option<&str>,
    shared_user_bus_present: bool,
) -> io::Result<String> {
    if let Some(value) = explicit_session_id {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            if trimmed.len() != value.len() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "XDG_SESSION_ID contains ambiguous surrounding whitespace",
                ));
            }
            validate_session_token(trimmed, "XDG_SESSION_ID")?;
            return Ok(format!("logind:{trimmed}"));
        }
    }

    if let Some(value) = proc_session_id {
        let value = value.trim();
        if !value.is_empty() {
            let audit_session_id = value.parse::<u32>().map_err(|_| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "/proc/self/sessionid is not one unambiguous numeric session id",
                )
            })?;
            if audit_session_id != u32::MAX {
                return Ok(format!("audit:{audit_session_id}"));
            }
        }
    }

    let message = if shared_user_bus_present {
        "no unique graphical login-session identity is available; the shared user D-Bus address is not a session identity"
    } else {
        "no unique graphical login-session identity is available from XDG_SESSION_ID or /proc/self/sessionid"
    };
    Err(io::Error::new(io::ErrorKind::NotFound, message))
}

fn validate_session_token(value: &str, source: &str) -> io::Result<()> {
    if value.len() > 128
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{source} is not one unambiguous login-session token"),
        ));
    }
    Ok(())
}

fn session_marker_digest(boot_id: &str, uid: u32, session_identity: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(b"codex-computer-use-session-v2\0");
    digest.update(boot_id.as_bytes());
    digest.update(b"\0");
    digest.update(uid.to_le_bytes());
    digest.update(b"\0");
    digest.update(session_identity.as_bytes());
    digest
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn random_id() -> String {
    let mut bytes = [0_u8; 16];
    if getrandom::fill(&mut bytes).is_err() {
        return format!("{}-{}", std::process::id(), unix_time_ms());
    }
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn valid_pause_id(value: &str) -> bool {
    (value.len() == 32 || value.len() == 36)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
}

fn unix_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

fn ensure_private_parent(path: &Path) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "lease path has no parent"))?;
    if !parent.exists() {
        fs::create_dir_all(parent)?;
    }
    let metadata = fs::symlink_metadata(parent)?;
    if !metadata.file_type().is_dir() || metadata.file_type().is_symlink() {
        return Err(io::Error::other("lease parent is not a real directory"));
    }
    let uid = unsafe { libc::geteuid() };
    if metadata.uid() != uid {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "lease parent is not owned by the current user",
        ));
    }
    if metadata.permissions().mode() & 0o777 != 0o700 {
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))?;
        if fs::symlink_metadata(parent)?.permissions().mode() & 0o777 != 0o700 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "lease parent permissions are not 0700",
            ));
        }
    }
    Ok(())
}

fn open_lock_file(path: &Path) -> io::Result<File> {
    ensure_private_parent(path)?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW)
        .open(path)?;
    validate_open_regular_owner_file(&file, "lock file")?;
    file.set_permissions(fs::Permissions::from_mode(0o600))?;
    Ok(file)
}

fn try_lock_file(path: &Path) -> io::Result<Option<File>> {
    let file = open_lock_file(path)?;
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
        return Ok(Some(file));
    }
    let error = io::Error::last_os_error();
    if error
        .raw_os_error()
        .is_some_and(|code| code == libc::EAGAIN || code == libc::EWOULDBLOCK)
    {
        Ok(None)
    } else {
        Err(error)
    }
}

fn validate_open_regular_owner_file(file: &File, label: &str) -> io::Result<()> {
    let metadata = file.metadata()?;
    let uid = unsafe { libc::geteuid() };
    if !metadata.file_type().is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{label} is not a regular file"),
        ));
    }
    if metadata.uid() != uid {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("{label} is not owned by the current user"),
        ));
    }
    if metadata.nlink() != 1 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{label} has an unsafe hard-link count"),
        ));
    }
    Ok(())
}

fn release_if_expired(guard: &mut Option<HeldLease>, now: u64) {
    let expired = guard
        .as_ref()
        .is_some_and(|held| held.metadata.expires_at_ms <= now);
    if !expired {
        return;
    }
    if let Some(held) = guard.take() {
        release_file(held);
    }
}

fn write_metadata(file: &mut File, metadata: &LeaseMetadata) -> io::Result<()> {
    file.seek(SeekFrom::Start(0))?;
    file.set_len(0)?;
    serde_json::to_writer(&mut *file, metadata).map_err(io::Error::other)?;
    file.write_all(b"\n")?;
    file.flush()
}

fn read_metadata(path: &Path) -> io::Result<Option<LeaseMetadata>> {
    match fs::read(path) {
        Ok(bytes) if bytes.is_empty() => Ok(None),
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(io::Error::other),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn persist_pause_owner_record(path: &Path, owner: &UiPauseOwner) -> io::Result<()> {
    ensure_private_parent(path)?;
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "pause owner path has no parent"))?;
    let temp_path = parent.join(format!(".computer-use-ui.pause-owner.{}.tmp", random_id()));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW)
            .open(&temp_path)?;
        validate_open_regular_owner_file(&file, "pause owner temporary file")?;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        serde_json::to_writer(&mut file, owner).map_err(io::Error::other)?;
        file.write_all(b"\n")?;
        file.flush()?;
        file.sync_all()?;
        fs::rename(&temp_path, path)?;
        sync_parent(path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    result
}

fn persist_pause_record(path: &Path, metadata: &UiPauseMetadata) -> io::Result<()> {
    ensure_private_parent(path)?;
    match fs::symlink_metadata(path) {
        Ok(_) => {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "an active pause record already exists",
            ));
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "pause path has no parent"))?;
    let temp_path = parent.join(format!(".computer-use-ui.pause.{}.tmp", random_id()));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW)
            .open(&temp_path)?;
        validate_open_regular_owner_file(&file, "pause temporary file")?;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        serde_json::to_writer(&mut file, metadata).map_err(io::Error::other)?;
        file.write_all(b"\n")?;
        file.flush()?;
        file.sync_all()?;
        rename_noreplace(&temp_path, path)?;
        sync_parent(path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    result
}

fn read_pause_record(path: &Path) -> io::Result<UiPauseMetadata> {
    let symlink_metadata = fs::symlink_metadata(path)?;
    if symlink_metadata.file_type().is_symlink() || !symlink_metadata.file_type().is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "pause record is not a regular non-symlink file",
        ));
    }
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW)
        .open(path)?;
    validate_open_regular_owner_file(&file, "pause record")?;
    let metadata = file.metadata()?;
    if metadata.permissions().mode() & 0o777 != 0o600 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "pause record permissions are not 0600",
        ));
    }
    if metadata.len() == 0 || metadata.len() > MAX_PAUSE_RECORD_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "pause record size is invalid",
        ));
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.read_to_end(&mut bytes)?;
    serde_json::from_slice(&bytes).map_err(io::Error::other)
}

fn clear_pause_record(
    pause_path: &Path,
    clearing_path: &Path,
    cleared_path: &Path,
    source: PauseRecordSource,
) -> io::Result<()> {
    // Retire the previous tombstone before the active record leaves its slot.
    // A failure here must leave the pause in place, not stranded in the clearing
    // slot after a one-time native Resume has already been consumed.
    if path_entry_exists(cleared_path) {
        read_pause_record(cleared_path)?;
        fs::remove_file(cleared_path)?;
        sync_parent(cleared_path)?;
    }
    if source == PauseRecordSource::Active {
        rename_noreplace(pause_path, clearing_path)?;
        if let Err(error) = sync_parent(pause_path) {
            let _ = fs::rename(clearing_path, pause_path);
            let _ = sync_parent(pause_path);
            return Err(error);
        }
    }
    rename_noreplace(clearing_path, cleared_path)?;
    if let Err(error) = sync_parent(cleared_path) {
        let _ = fs::rename(cleared_path, pause_path);
        let _ = sync_parent(pause_path);
        return Err(error);
    }
    Ok(())
}

fn rename_noreplace(source: &Path, target: &Path) -> io::Result<()> {
    let source = CString::new(source.as_os_str().as_bytes()).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "source path contains a NUL byte",
        )
    })?;
    let target = CString::new(target.as_os_str().as_bytes()).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "target path contains a NUL byte",
        )
    })?;
    if unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            source.as_ptr(),
            libc::AT_FDCWD,
            target.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    } == 0
    {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn sync_parent(path: &Path) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "path has no parent"))?;
    File::open(parent)?.sync_all()
}

fn path_entry_exists(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(_) => true,
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

/// A valid owner sidecar for the pause is authoritative. Without one, only a
/// pause this manager created or recorded as held counts, so a failed sidecar
/// write never silences the backend that owns the pause.
fn owner_is_this_backend(
    owner: Option<&UiPauseOwner>,
    claimed_pause_id: Option<&str>,
    pause_id: &str,
    owner_pid: u32,
    owner_instance: &str,
) -> bool {
    match owner.filter(|owner| owner.pause_id == pause_id) {
        Some(owner) => owner.owner_pid == owner_pid && owner.owner_instance == owner_instance,
        None => claimed_pause_id == Some(pause_id),
    }
}

fn release_file(mut held: HeldLease) {
    let _ = held.file.seek(SeekFrom::Start(0));
    let _ = held.file.set_len(0);
    let _ = held.file.flush();
    unlock_file(&held.file);
}

fn unlock_file(file: &File) {
    unsafe {
        libc::flock(file.as_raw_fd(), libc::LOCK_UN);
    }
}

fn held_output(metadata: &LeaseMetadata, message: &str) -> UiLeaseOutput {
    UiLeaseOutput {
        ok: true,
        status_code: UiLeaseStatusCode::HeldByThisProcess,
        available: false,
        held_by_this_process: true,
        lease_id: Some(metadata.lease_id.clone()),
        owner_pid: Some(metadata.owner_pid),
        acquired_at_ms: Some(metadata.acquired_at_ms),
        expires_at_ms: Some(metadata.expires_at_ms),
        purpose: Some(metadata.purpose),
        pause: None,
        message: message.to_string(),
    }
}

fn busy_output(metadata: Option<LeaseMetadata>, message: &str) -> UiLeaseOutput {
    UiLeaseOutput {
        ok: false,
        status_code: UiLeaseStatusCode::HeldByOtherProcess,
        available: false,
        held_by_this_process: false,
        lease_id: metadata.as_ref().map(|metadata| metadata.lease_id.clone()),
        owner_pid: metadata.as_ref().map(|metadata| metadata.owner_pid),
        acquired_at_ms: metadata.as_ref().map(|metadata| metadata.acquired_at_ms),
        expires_at_ms: metadata.as_ref().map(|metadata| metadata.expires_at_ms),
        purpose: metadata.map(|metadata| metadata.purpose),
        pause: None,
        message: message.to_string(),
    }
}

fn available_output(message: &str) -> UiLeaseOutput {
    empty_output(true, UiLeaseStatusCode::Available, true, message)
}

fn paused_output(metadata: UiPauseMetadata) -> UiLeaseOutput {
    UiLeaseOutput {
        ok: false,
        status_code: UiLeaseStatusCode::Paused,
        available: false,
        held_by_this_process: false,
        lease_id: None,
        owner_pid: None,
        acquired_at_ms: None,
        expires_at_ms: None,
        purpose: Some(metadata.purpose),
        pause: Some(metadata),
        message: "Computer Use is paused for human control. An exact native resume decision is required before a new UI lease can be acquired."
            .to_string(),
    }
}

fn mismatched_clear_output(metadata: UiPauseMetadata) -> UiLeaseOutput {
    let mut output = paused_output(metadata);
    output.message =
        "The resume decision did not match the exact active pause and changed nothing.".to_string();
    output
}

fn no_pause_output() -> UiLeaseOutput {
    empty_output(
        false,
        UiLeaseStatusCode::NoPause,
        true,
        "No persistent Computer Use pause is active.",
    )
}

fn pause_lock_failure(error: io::Error) -> UiLeaseOutput {
    recovery_output(format!(
        "Could not lock the persistent Computer Use pause state: {error}"
    ))
}

fn recovery_output(message: String) -> UiLeaseOutput {
    empty_output(false, UiLeaseStatusCode::RecoveryRequired, false, &message)
}

fn failure_output(message: String) -> UiLeaseOutput {
    empty_output(false, UiLeaseStatusCode::Error, false, &message)
}

fn empty_output(
    ok: bool,
    status_code: UiLeaseStatusCode,
    available: bool,
    message: &str,
) -> UiLeaseOutput {
    UiLeaseOutput {
        ok,
        status_code,
        available,
        held_by_this_process: false,
        lease_id: None,
        owner_pid: None,
        acquired_at_ms: None,
        expires_at_ms: None,
        purpose: None,
        pause: None,
        message: message.to_string(),
    }
}

fn operation_error(
    status_code: UiLeaseStatusCode,
    pause: Option<UiPauseMetadata>,
    message: String,
) -> UiLeaseOperationError {
    UiLeaseOperationError {
        status_code,
        pause,
        message,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn test_path(name: &str) -> PathBuf {
        let root = env::temp_dir().join(format!(
            "codex-ui-lease-{}-{}",
            std::process::id(),
            random_id()
        ));
        fs::create_dir(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        root.join(name)
    }

    fn acquire_params(purpose: UiLeasePurpose) -> AcquireUiLeaseParams {
        AcquireUiLeaseParams {
            ttl_ms: None,
            purpose,
        }
    }

    #[tokio::test]
    async fn separate_sessions_cannot_borrow_or_release_each_others_lease() {
        let path = test_path("lease.lock");
        let first = UiLeaseManager::for_test(path.clone());
        let second = first.fresh_session();
        let acquired = first.acquire(acquire_params(UiLeasePurpose::SemanticAppAction)).await;
        assert!(acquired.ok);
        let lease_id = acquired.lease_id.unwrap();
        assert!(!second.acquire(acquire_params(UiLeasePurpose::SemanticAppAction)).await.ok);
        assert!(second.operation_guard().await.is_err());
        assert!(!second.release(ReleaseUiLeaseParams { lease_id: lease_id.clone() }).await.ok);
        assert!(first.operation_guard().await.is_ok());
        assert!(first.release(ReleaseUiLeaseParams { lease_id }).await.ok);
        let acquired = second.acquire(acquire_params(UiLeasePurpose::SemanticAppAction)).await;
        assert!(acquired.ok);
        assert!(second.release(ReleaseUiLeaseParams { lease_id: acquired.lease_id.unwrap() }).await.ok);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn maintenance_guard_blocks_a_concurrent_new_ui_lease() {
        let path = test_path("lease.lock");
        let maintenance_path = path.parent().unwrap().join("computer-use-maintenance.lock");
        let maintenance = try_acquire_maintenance_guard_at(&maintenance_path)
            .unwrap()
            .expect("maintenance guard");
        let manager = UiLeaseManager::for_test(path.clone());
        let blocked = manager
            .acquire(acquire_params(UiLeasePurpose::PointerScroll))
            .await;
        assert!(!blocked.ok);
        assert!(blocked.message.contains("maintenance is active"));
        drop(maintenance);
        let acquired = manager
            .acquire(acquire_params(UiLeasePurpose::PointerScroll))
            .await;
        assert!(acquired.ok);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn monitor_binding_window_retains_maintenance_exclusion() {
        let path = test_path("lease.lock");
        let maintenance_path = path.parent().unwrap().join("computer-use-maintenance.lock");
        let manager = UiLeaseManager::for_test(path.clone());
        let (acquired, binding_guard) = manager
            .acquire_with_maintenance(acquire_params(UiLeasePurpose::PointerScroll))
            .await;
        assert!(acquired.ok);
        let binding_guard = binding_guard.expect("binding maintenance guard");
        assert!(try_acquire_maintenance_guard_at(&maintenance_path)
            .unwrap()
            .is_none());
        drop(binding_guard);
        let maintenance = try_acquire_maintenance_guard_at(&maintenance_path)
            .unwrap()
            .expect("maintenance after monitor binding");
        drop(maintenance);
        let released = manager
            .release(ReleaseUiLeaseParams {
                lease_id: acquired.lease_id.unwrap(),
            })
            .await;
        assert!(released.ok);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    async fn paused_manager(path: &Path) -> (UiLeaseManager, UiPauseMetadata) {
        let manager = UiLeaseManager::for_test(path.to_path_buf());
        let acquired = manager
            .acquire(acquire_params(UiLeasePurpose::PointerClick))
            .await;
        assert!(acquired.ok);
        let marker = manager.session_marker().unwrap().to_string();
        let paused = manager
            .pause_current(UiPauseReason::HumanInputDetected, &marker, 7, None)
            .await;
        assert_eq!(paused.status_code, UiLeaseStatusCode::Paused);
        (manager, paused.pause.unwrap())
    }

    #[tokio::test]
    async fn pause_owner_sidecar_identifies_the_creating_backend_without_changing_pause_identity() {
        let path = test_path("lease.lock");
        let (manager, pause) = paused_manager(&path).await;
        let owner = manager.pause_owner().expect("owner sidecar");
        assert_eq!(owner.pause_id, pause.pause_id);
        assert_eq!(owner.owner_pid, std::process::id());
        assert_eq!(owner.owner_instance, manager.owner_instance());
        assert!(owner.owner_process_start.is_some());
        assert_eq!(
            owner.owner_process_start,
            crate::tree_spill::process_start(std::process::id())
        );
        let cleared = manager
            .clear_pause_exact(&pause.pause_id, &pause.session_marker)
            .await;
        assert_eq!(cleared.status_code, UiLeaseStatusCode::Cleared);
        assert!(manager.pause_owner().is_none());
        cleanup(&path);
    }

    #[test]
    fn pause_owner_records_without_a_start_time_still_parse() {
        let owner: UiPauseOwner = serde_json::from_str(
            r#"{"schema_version":1,"pause_id":"pause-1","owner_pid":42,"owner_instance":"backend-a"}"#,
        )
        .unwrap();
        assert_eq!(owner.owner_pid, 42);
        assert_eq!(owner.owner_process_start, None);
    }

    #[tokio::test]
    async fn extension_first_pause_records_the_backend_that_held_the_matching_lease() {
        for matching in [true, false] {
            let path = test_path("lease.lock");
            let manager = UiLeaseManager::for_test(path.clone());
            assert!(manager.acquire(acquire_params(UiLeasePurpose::PointerClick)).await.ok);
            let marker = manager.session_marker().unwrap().to_string();
            let pause = UiPauseMetadata {
                schema_version: PAUSE_SCHEMA_VERSION,
                pause_id: random_id(),
                reason: UiPauseReason::HumanInputDetected,
                purpose: UiLeasePurpose::PointerClick,
                created_at_wall_ms: unix_time_ms(),
                session_marker: marker.clone(),
                source_generation: 12,
            };
            persist_pause_record(&manager.pause_path, &pause).unwrap();
            let observed = manager.pause_current(UiPauseReason::HumanInputDetected, &marker,
                if matching { 12 } else { 13 }, Some(&pause.pause_id)).await;
            assert_eq!(observed.status_code, UiLeaseStatusCode::Paused);
            let owner = manager.pause_owner();
            if matching {
                let owner = owner.expect("the matching backend owns the pause");
                assert_eq!(owner.pause_id, pause.pause_id);
                assert_eq!(owner.owner_instance, manager.owner_instance());
            } else {
                assert!(owner.is_none(), "a different generation must not be claimed");
            }
            cleanup(&path);
        }
    }

    fn cleanup(path: &Path) {
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn lease_purpose_is_required_and_closed_at_deserialization() {
        assert!(serde_json::from_str::<AcquireUiLeaseParams>(r#"{"ttl_ms":1000}"#).is_err());
        assert!(
            serde_json::from_str::<AcquireUiLeaseParams>(r#"{"purpose":"arbitrary_text"}"#)
                .is_err()
        );
        let parsed: AcquireUiLeaseParams =
            serde_json::from_str(r#"{"ttl_ms":1000,"purpose":"fresh_task_bootstrap"}"#).unwrap();
        assert_eq!(parsed.purpose, UiLeasePurpose::FreshTaskBootstrap);
        assert_eq!(parsed.purpose.code(), "fresh_task_bootstrap");
        assert_eq!(parsed.purpose.fixed_label(), "create a fresh Codex task");

        let schema = serde_json::to_value(schemars::schema_for!(AcquireUiLeaseParams)).unwrap();
        assert!(schema["required"]
            .as_array()
            .unwrap()
            .iter()
            .any(|field| field == "purpose"));
        let purpose_values = schema["$defs"]["UiLeasePurpose"]["enum"]
            .as_array()
            .unwrap();
        assert_eq!(purpose_values.len(), 9);
        assert!(purpose_values
            .iter()
            .any(|value| value == "fresh_task_bootstrap"));
    }

    #[test]
    fn all_purpose_and_pause_codes_are_stable_snake_case() {
        let purposes = [
            UiLeasePurpose::FreshTaskBootstrap,
            UiLeasePurpose::SemanticAppAction,
            UiLeasePurpose::PointerClick,
            UiLeasePurpose::PointerScroll,
            UiLeasePurpose::PointerDrag,
            UiLeasePurpose::WindowManagement,
            UiLeasePurpose::NonEnterKeyChord,
            UiLeasePurpose::ScreenshotCapture,
            UiLeasePurpose::BulkTextInsert,
        ];
        for purpose in purposes {
            assert_eq!(
                serde_json::to_string(&purpose).unwrap(),
                format!("\"{}\"", purpose.code())
            );
            assert!(!purpose.fixed_label().is_empty());
        }
        for reason in [
            UiPauseReason::HumanInputDetected,
            UiPauseReason::InputOwnershipAmbiguous,
            UiPauseReason::InputMonitoringUnavailable,
        ] {
            assert!(!reason.fixed_label().is_empty());
        }
    }

    #[test]
    fn explicit_logind_session_identity_is_preferred_and_stable() {
        let identity = resolve_login_session_identity(Some("c2"), Some("17\n"), true).unwrap();
        assert_eq!(identity, "logind:c2");
        assert_eq!(
            session_marker_digest("boot-id", 1000, &identity),
            session_marker_digest("boot-id", 1000, "logind:c2")
        );
        assert_ne!(
            session_marker_digest("boot-id", 1000, "logind:c2"),
            session_marker_digest("boot-id", 1000, "logind:c3")
        );
    }

    #[test]
    fn proc_audit_session_identity_is_used_when_explicit_id_is_absent() {
        assert_eq!(
            resolve_login_session_identity(None, Some("17\n"), true).unwrap(),
            "audit:17"
        );
        assert_eq!(
            resolve_login_session_identity(Some(""), Some("17\n"), true).unwrap(),
            "audit:17"
        );
    }

    #[test]
    fn missing_or_ambiguous_session_identity_fails_closed() {
        assert!(resolve_login_session_identity(None, None, false).is_err());
        assert!(resolve_login_session_identity(None, Some("4294967295\n"), false).is_err());
        assert!(resolve_login_session_identity(Some("c2 c3"), Some("17\n"), false).is_err());
        assert!(resolve_login_session_identity(Some(" c2"), Some("17\n"), false).is_err());
        assert!(resolve_login_session_identity(None, Some("17\n18\n"), false).is_err());
    }

    #[test]
    fn shared_user_bus_is_never_accepted_as_session_identity() {
        let error = resolve_login_session_identity(None, None, true).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
        assert!(error.to_string().contains("shared user D-Bus"));

        let unset_audit =
            resolve_login_session_identity(None, Some("4294967295\n"), true).unwrap_err();
        assert!(unset_audit.to_string().contains("shared user D-Bus"));
    }

    #[tokio::test]
    async fn lease_serializes_independent_mcp_process_models() {
        let path = test_path("lease.lock");
        let first = UiLeaseManager::for_test(path.clone());
        let second = UiLeaseManager::for_test(path.clone());
        let acquired = first
            .acquire(acquire_params(UiLeasePurpose::SemanticAppAction))
            .await;
        assert!(acquired.ok);
        assert_eq!(
            first.active_metadata().await.unwrap(),
            UiActiveLeaseMetadata {
                lease_id: acquired.lease_id.clone().unwrap(),
                purpose: UiLeasePurpose::SemanticAppAction,
            }
        );
        assert!(first.require_active().await.is_ok());
        let blocked = second
            .acquire(acquire_params(UiLeasePurpose::PointerClick))
            .await;
        assert_eq!(blocked.status_code, UiLeaseStatusCode::HeldByOtherProcess);
        assert!(second.require_active().await.is_err());
        let released = first
            .release(ReleaseUiLeaseParams {
                lease_id: acquired.lease_id.unwrap(),
            })
            .await;
        assert_eq!(released.status_code, UiLeaseStatusCode::Released);
        let acquired_second = second
            .acquire(acquire_params(UiLeasePurpose::PointerClick))
            .await;
        assert!(acquired_second.ok);
        second
            .release(ReleaseUiLeaseParams {
                lease_id: acquired_second.lease_id.unwrap(),
            })
            .await;
        cleanup(&path);
    }

    #[tokio::test]
    async fn expired_lease_is_released_automatically() {
        let path = test_path("lease.lock");
        let first = UiLeaseManager::for_test(path.clone());
        let second = UiLeaseManager::for_test(path.clone());
        first
            .acquire(AcquireUiLeaseParams {
                ttl_ms: Some(MIN_LEASE_TTL_MS),
                purpose: UiLeasePurpose::PointerScroll,
            })
            .await;
        tokio::time::sleep(Duration::from_millis(MIN_LEASE_TTL_MS + 100)).await;
        assert!(first.require_active().await.is_err());
        let acquired_second = second
            .acquire(acquire_params(UiLeasePurpose::PointerScroll))
            .await;
        assert!(acquired_second.ok);
        second
            .release(ReleaseUiLeaseParams {
                lease_id: acquired_second.lease_id.unwrap(),
            })
            .await;
        cleanup(&path);
    }

    #[tokio::test]
    async fn expiry_waits_for_an_active_headed_operation() {
        let path = test_path("lease.lock");
        let first = UiLeaseManager::for_test(path.clone());
        let second = UiLeaseManager::for_test(path.clone());
        first
            .acquire(AcquireUiLeaseParams {
                ttl_ms: Some(MIN_LEASE_TTL_MS),
                purpose: UiLeasePurpose::PointerDrag,
            })
            .await;
        let operation = first.operation_guard().await.unwrap();
        tokio::time::sleep(Duration::from_millis(MIN_LEASE_TTL_MS + 100)).await;
        let blocked = second
            .acquire(acquire_params(UiLeasePurpose::PointerDrag))
            .await;
        assert!(!blocked.ok, "another process entered during an operation");
        drop(operation);
        tokio::time::sleep(Duration::from_millis(20)).await;
        let acquired_second = second
            .acquire(acquire_params(UiLeasePurpose::PointerDrag))
            .await;
        assert!(acquired_second.ok);
        second
            .release(ReleaseUiLeaseParams {
                lease_id: acquired_second.lease_id.unwrap(),
            })
            .await;
        cleanup(&path);
    }

    #[tokio::test]
    async fn pause_contention_never_holds_pause_lock_while_waiting_for_operation() {
        let path = test_path("lease.lock");
        let first = UiLeaseManager::for_test(path.clone());
        let observer = UiLeaseManager::for_test(path.clone());
        let acquired = first
            .acquire(acquire_params(UiLeasePurpose::PointerScroll))
            .await;
        assert!(acquired.lease_id.is_some());
        let marker = first.session_marker().unwrap().to_string();
        let operation = first.operation_guard().await.unwrap();
        assert!(matches!(
            first.monitor_lease_state(),
            UiMonitorLeaseState::Busy
        ));

        let pausing = {
            let first = first.clone();
            tokio::spawn(async move {
                first
                    .pause_current(
                        UiPauseReason::HumanInputDetected,
                        &marker,
                        31,
                        Some("12345678-1234-1234-1234-123456789abc"),
                    )
                    .await
            })
        };
        tokio::time::sleep(Duration::from_millis(30)).await;
        let observed = tokio::time::timeout(Duration::from_millis(200), observer.status())
            .await
            .expect("pause lock was retained while waiting for the active operation");
        assert_eq!(observed.status_code, UiLeaseStatusCode::HeldByOtherProcess);

        drop(operation);
        let paused = pausing.await.unwrap();
        assert_eq!(paused.status_code, UiLeaseStatusCode::Paused);
        assert_eq!(
            observer.status().await.status_code,
            UiLeaseStatusCode::Paused
        );
        cleanup(&path);
    }

    #[tokio::test]
    async fn pause_rejects_wrong_arming_session_without_changing_lease() {
        let path = test_path("lease.lock");
        let manager = UiLeaseManager::for_test(path.clone());
        let acquired = manager
            .acquire(acquire_params(UiLeasePurpose::PointerClick))
            .await;
        let rejected = manager
            .pause_current(UiPauseReason::HumanInputDetected, "wrong-session", 1, None)
            .await;
        assert_eq!(rejected.status_code, UiLeaseStatusCode::RecoveryRequired);
        assert_eq!(
            manager.active_metadata().await.unwrap().lease_id,
            acquired.lease_id.unwrap()
        );
        assert!(!manager.pause_path.exists());
        cleanup(&path);
    }

    #[tokio::test]
    async fn persisted_pause_blocks_status_acquire_guard_and_active_metadata() {
        let path = test_path("lease.lock");
        let (_first, pause) = paused_manager(&path).await;
        let second = UiLeaseManager::for_test(path.clone());
        let status = second.status().await;
        assert_eq!(status.status_code, UiLeaseStatusCode::Paused);
        assert_eq!(status.pause.as_ref(), Some(&pause));
        let acquire = second
            .acquire(acquire_params(UiLeasePurpose::ScreenshotCapture))
            .await;
        assert_eq!(acquire.status_code, UiLeaseStatusCode::Paused);
        let guard_error = match second.operation_guard().await {
            Ok(_) => panic!("paused operation guard unexpectedly succeeded"),
            Err(error) => error,
        };
        assert_eq!(guard_error.status_code, UiLeaseStatusCode::Paused);
        assert_eq!(guard_error.pause.as_ref(), Some(&pause));
        let metadata_error = second.active_metadata().await.unwrap_err();
        assert_eq!(metadata_error.status_code, UiLeaseStatusCode::Paused);
        cleanup(&path);
    }

    #[tokio::test]
    async fn pause_survives_manager_recreation_and_lease_ttl() {
        let path = test_path("lease.lock");
        let first = UiLeaseManager::for_test(path.clone());
        first
            .acquire(AcquireUiLeaseParams {
                ttl_ms: Some(MIN_LEASE_TTL_MS),
                purpose: UiLeasePurpose::WindowManagement,
            })
            .await;
        let marker = first.session_marker().unwrap().to_string();
        let pause = first
            .pause_current(UiPauseReason::HumanInputDetected, &marker, 12, None)
            .await
            .pause
            .unwrap();
        drop(first);
        tokio::time::sleep(Duration::from_millis(MIN_LEASE_TTL_MS + 50)).await;
        let recreated = UiLeaseManager::for_test(path.clone());
        let inspected = recreated.pending_pause().await;
        assert_eq!(inspected.status_code, UiLeaseStatusCode::Paused);
        assert_eq!(inspected.pause.as_ref(), Some(&pause));
        cleanup(&path);
    }

    #[tokio::test]
    async fn pause_record_is_minimal_private_and_atomic() {
        let path = test_path("lease.lock");
        let (manager, pause) = paused_manager(&path).await;
        let file_metadata = fs::symlink_metadata(&*manager.pause_path).unwrap();
        assert!(file_metadata.file_type().is_file());
        assert_eq!(file_metadata.permissions().mode() & 0o777, 0o600);
        assert_eq!(
            fs::symlink_metadata(manager.pause_path.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        let value: serde_json::Value =
            serde_json::from_slice(&fs::read(&*manager.pause_path).unwrap()).unwrap();
        let object = value.as_object().unwrap();
        assert_eq!(object.len(), 7);
        for key in [
            "schema_version",
            "pause_id",
            "reason",
            "purpose",
            "created_at_wall_ms",
            "session_marker",
            "source_generation",
        ] {
            assert!(object.contains_key(key));
        }
        assert_eq!(object["pause_id"], pause.pause_id);
        assert!(fs::read_dir(manager.pause_path.parent().unwrap())
            .unwrap()
            .all(|entry| !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .ends_with(".tmp")));
        cleanup(&path);
    }

    #[tokio::test]
    async fn exact_clear_requires_id_and_session_then_requires_new_lease() {
        let path = test_path("lease.lock");
        let (manager, pause) = paused_manager(&path).await;
        let cleared = manager
            .clear_pause_exact(&pause.pause_id, &pause.session_marker)
            .await;
        assert_eq!(cleared.status_code, UiLeaseStatusCode::Cleared);
        assert!(manager.require_active().await.is_err());
        assert_eq!(
            manager.pending_pause().await.status_code,
            UiLeaseStatusCode::NoPause
        );
        assert!(
            manager
                .acquire(acquire_params(UiLeasePurpose::PointerClick))
                .await
                .ok
        );
        cleanup(&path);
    }

    #[tokio::test]
    async fn native_pause_identifier_is_preserved_exactly() {
        let path = test_path("lease.lock");
        let manager = UiLeaseManager::for_test(path.clone());
        let acquired = manager
            .acquire(acquire_params(UiLeasePurpose::PointerClick))
            .await;
        assert!(acquired.ok);
        let marker = manager.session_marker().unwrap().to_string();
        let native_pause_id = "12345678-1234-1234-1234-123456789abc";
        let paused = manager
            .pause_current(
                UiPauseReason::HumanInputDetected,
                &marker,
                17,
                Some(native_pause_id),
            )
            .await;

        assert_eq!(paused.pause.unwrap().pause_id, native_pause_id);
        assert!(manager.operation_guard().await.is_err());
        cleanup(&path);
    }

    #[tokio::test]
    async fn prepersisted_native_pause_releases_the_process_lease() {
        let path = test_path("lease.lock");
        let manager = UiLeaseManager::for_test(path.clone());
        let acquired = manager
            .acquire(acquire_params(UiLeasePurpose::PointerScroll))
            .await;
        assert!(acquired.ok);
        let marker = manager.session_marker().unwrap().to_string();
        let pause = UiPauseMetadata {
            schema_version: PAUSE_SCHEMA_VERSION,
            pause_id: "12345678-1234-1234-1234-123456789abc".to_string(),
            reason: UiPauseReason::HumanInputDetected,
            purpose: UiLeasePurpose::PointerScroll,
            created_at_wall_ms: unix_time_ms(),
            session_marker: marker.clone(),
            source_generation: 21,
        };
        persist_pause_record(&manager.pause_path, &pause).unwrap();

        let paused = manager
            .pause_current(
                UiPauseReason::HumanInputDetected,
                &marker,
                21,
                Some(&pause.pause_id),
            )
            .await;
        assert_eq!(paused.pause.as_ref(), Some(&pause));
        let inner = manager.inner.lock().await;
        assert!(
            inner.is_none(),
            "prepersisted pause retained the file lease"
        );
        drop(inner);
        cleanup(&path);
    }

    #[tokio::test]
    async fn wrong_or_stale_clear_decision_changes_nothing() {
        let path = test_path("lease.lock");
        let (manager, pause) = paused_manager(&path).await;
        let original = fs::read(&*manager.pause_path).unwrap();
        let wrong_id = manager
            .clear_pause_exact("wrong-pause-id", &pause.session_marker)
            .await;
        assert!(!wrong_id.ok);
        assert_eq!(fs::read(&*manager.pause_path).unwrap(), original);
        let wrong_session = manager
            .clear_pause_exact(&pause.pause_id, "wrong-session")
            .await;
        assert!(!wrong_session.ok);
        assert_eq!(fs::read(&*manager.pause_path).unwrap(), original);
        cleanup(&path);
    }

    #[tokio::test]
    async fn corrupt_unknown_and_extra_field_records_fail_closed_without_deletion() {
        let path = test_path("lease.lock");
        let manager = UiLeaseManager::for_test(path.clone());
        ensure_private_parent(&manager.pause_path).unwrap();
        fs::write(&*manager.pause_path, b"not-json\n").unwrap();
        fs::set_permissions(&*manager.pause_path, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            manager.status().await.status_code,
            UiLeaseStatusCode::RecoveryRequired
        );
        assert_eq!(fs::read(&*manager.pause_path).unwrap(), b"not-json\n");

        let marker = manager.session_marker().unwrap();
        let unknown_schema = format!(
            r#"{{"schema_version":2,"pause_id":"p","reason":"human_input_detected","purpose":"pointer_click","created_at_wall_ms":1,"session_marker":"{marker}","source_generation":1}}"#
        );
        fs::write(&*manager.pause_path, &unknown_schema).unwrap();
        assert_eq!(
            manager.pending_pause().await.status_code,
            UiLeaseStatusCode::RecoveryRequired
        );

        let extra_field = format!(
            r#"{{"schema_version":1,"pause_id":"p","reason":"human_input_detected","purpose":"pointer_click","created_at_wall_ms":1,"session_marker":"{marker}","source_generation":1,"event":"secret"}}"#
        );
        fs::write(&*manager.pause_path, &extra_field).unwrap();
        assert_eq!(
            manager.pending_pause().await.status_code,
            UiLeaseStatusCode::RecoveryRequired
        );
        assert_eq!(
            fs::read_to_string(&*manager.pause_path).unwrap(),
            extra_field
        );
        cleanup(&path);
    }

    #[tokio::test]
    async fn unsafe_permissions_symlink_and_pause_lock_symlink_fail_closed() {
        let path = test_path("lease.lock");
        let (manager, _pause) = paused_manager(&path).await;
        fs::set_permissions(&*manager.pause_path, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            manager.status().await.status_code,
            UiLeaseStatusCode::RecoveryRequired
        );
        fs::remove_file(&*manager.pause_path).unwrap();
        let external = path.parent().unwrap().join("external-record");
        fs::write(&external, b"private\n").unwrap();
        symlink(&external, &*manager.pause_path).unwrap();
        assert_eq!(
            manager.status().await.status_code,
            UiLeaseStatusCode::RecoveryRequired
        );
        assert_eq!(fs::read(&external).unwrap(), b"private\n");

        fs::remove_file(&*manager.pause_path).unwrap();
        fs::remove_file(&*manager.pause_lock_path).unwrap();
        symlink(&external, &*manager.pause_lock_path).unwrap();
        assert_eq!(
            manager.status().await.status_code,
            UiLeaseStatusCode::RecoveryRequired
        );
        assert_eq!(fs::read(&external).unwrap(), b"private\n");
        cleanup(&path);
    }

    #[tokio::test]
    async fn interrupted_clear_transition_remains_paused_and_resumes_exactly() {
        let path = test_path("lease.lock");
        let (manager, pause) = paused_manager(&path).await;
        rename_noreplace(&manager.pause_path, &manager.pause_clearing_path).unwrap();
        sync_parent(&manager.pause_path).unwrap();
        let recreated = UiLeaseManager::for_test(path.clone());
        let status = recreated.status().await;
        assert_eq!(status.status_code, UiLeaseStatusCode::Paused);
        assert_eq!(status.pause.as_ref(), Some(&pause));
        assert_eq!(
            recreated
                .clear_pause_exact(&pause.pause_id, &pause.session_marker)
                .await
                .status_code,
            UiLeaseStatusCode::Cleared
        );
        cleanup(&path);
    }

    #[tokio::test]
    async fn concurrent_clear_is_serialized_and_stale_retry_changes_nothing() {
        let path = test_path("lease.lock");
        let (manager, pause) = paused_manager(&path).await;
        let first = manager.clone();
        let second = manager.clone();
        let first_id = pause.pause_id.clone();
        let first_marker = pause.session_marker.clone();
        let second_id = pause.pause_id.clone();
        let second_marker = pause.session_marker.clone();
        let (left, right) = tokio::join!(
            first.clear_pause_exact(&first_id, &first_marker),
            second.clear_pause_exact(&second_id, &second_marker)
        );
        let codes = [left.status_code, right.status_code];
        assert!(codes.contains(&UiLeaseStatusCode::Cleared));
        assert!(codes.contains(&UiLeaseStatusCode::NoPause));
        assert!(!manager.pause_path.exists());
        cleanup(&path);
    }

    #[tokio::test]
    async fn failed_clear_after_consumed_decision_keeps_the_exact_pause_active_and_retryable() {
        let path = test_path("lease.lock");
        let (manager, pause) = paused_manager(&path).await;
        // A directory at the tombstone path makes the clear fail. The failure
        // must leave the active record in place for an exact retry.
        fs::create_dir(&*manager.pause_cleared_path).unwrap();
        let failed = manager
            .clear_pause_exact(&pause.pause_id, &pause.session_marker)
            .await;
        assert_eq!(failed.status_code, UiLeaseStatusCode::RecoveryRequired);
        assert!(manager.pause_path.exists(), "failed clear stranded the active record");
        assert!(!manager.pause_clearing_path.exists());
        assert_eq!(
            manager.pending_pause().await.status_code,
            UiLeaseStatusCode::Paused
        );
        fs::remove_dir(&*manager.pause_cleared_path).unwrap();
        let cleared = manager
            .clear_pause_exact(&pause.pause_id, &pause.session_marker)
            .await;
        assert_eq!(cleared.status_code, UiLeaseStatusCode::Cleared);
        assert_eq!(
            manager.pending_pause().await.status_code,
            UiLeaseStatusCode::NoPause
        );
        cleanup(&path);
    }

    #[tokio::test]
    async fn pause_cannot_complete_while_the_operation_holds_the_lease_mutex() {
        // Callers must drop their operation guard before pausing: pause takes
        // the pause lock before the lease mutex, so pausing while holding the
        // guard waits on this caller's own guard until the retry exhausts.
        let path = test_path("lease.lock");
        let manager = UiLeaseManager::for_test(path.clone());
        assert!(manager.acquire(acquire_params(UiLeasePurpose::PointerClick)).await.ok);
        let marker = manager.session_marker().unwrap().to_string();
        let operation = Arc::clone(&manager.inner)
            .try_lock_owned()
            .expect("the lease mutex starts free");
        let blocked = tokio::time::timeout(
            Duration::from_millis(250),
            manager.pause_current(UiPauseReason::HumanInputDetected, &marker, 7, None),
        )
        .await;
        assert!(
            blocked.is_err(),
            "pause must not complete promptly while the operation holds the lease mutex"
        );
        drop(operation);
        let paused = manager
            .pause_current(UiPauseReason::HumanInputDetected, &marker, 7, None)
            .await;
        assert_eq!(paused.status_code, UiLeaseStatusCode::Paused);
        cleanup(&path);
    }

    #[tokio::test]
    async fn owner_record_write_failure_keeps_the_creating_backend_as_the_watch_owner() {
        let path = test_path("lease.lock");
        let manager = UiLeaseManager::for_test(path.clone());
        assert!(manager.acquire(acquire_params(UiLeasePurpose::PointerClick)).await.ok);
        // A directory at the sidecar path makes its rename fail while the pause
        // record itself still persists.
        fs::create_dir(&*manager.pause_owner_path).unwrap();
        let marker = manager.session_marker().unwrap().to_string();
        let paused = manager
            .pause_current(UiPauseReason::HumanInputDetected, &marker, 7, None)
            .await;
        assert_eq!(paused.status_code, UiLeaseStatusCode::Paused);
        let pause = paused.pause.expect("paused metadata");
        assert!(manager.pause_owner().is_none());
        assert!(manager.pause_owned_by_this_backend(&pause.pause_id));
        let other_backend = UiLeaseManager::for_test(path.clone());
        assert!(!other_backend.pause_owned_by_this_backend(&pause.pause_id));
        cleanup(&path);
    }

    #[test]
    fn owner_match_prefers_the_exact_sidecar_and_falls_back_to_the_local_claim() {
        let owner = UiPauseOwner {
            schema_version: 1,
            pause_id: "pause-1".to_string(),
            owner_pid: 41,
            owner_instance: "instance-a".to_string(),
            owner_process_start: None,
        };
        assert!(owner_is_this_backend(Some(&owner), None, "pause-1", 41, "instance-a"));
        assert!(!owner_is_this_backend(Some(&owner), Some("pause-1"), "pause-1", 42, "instance-a"));
        assert!(!owner_is_this_backend(Some(&owner), Some("pause-1"), "pause-1", 41, "instance-b"));
        // A sidecar that names another pause does not decide this pause.
        assert!(owner_is_this_backend(Some(&owner), Some("pause-2"), "pause-2", 42, "instance-z"));
        assert!(!owner_is_this_backend(Some(&owner), Some("pause-3"), "pause-2", 42, "instance-z"));
        // Without a sidecar, only a locally claimed pause belongs to this backend.
        assert!(owner_is_this_backend(None, Some("pause-1"), "pause-1", 41, "instance-a"));
        assert!(!owner_is_this_backend(None, None, "pause-1", 41, "instance-a"));
        assert!(!owner_is_this_backend(None, Some("pause-2"), "pause-1", 41, "instance-a"));
    }
}
