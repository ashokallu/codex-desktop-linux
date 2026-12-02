use crate::legacy_thread_protocol::{
    is_canonical_local_thread_id, is_safe_turn_id, random_lower_hex, ContinueDisposition,
    ContinueResult, CreateResult, ReachedState, TerminalTurnStatus, REQUEST_ID_HEX_BYTES,
};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    env,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::fd::AsRawFd,
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Component, Path, PathBuf},
};

const BINDING_LEDGER_SCHEMA_VERSION: u8 = 1;
const CONTINUATION_SCHEMA_VERSION: u8 = 2;
const LEGACY_CONTINUATION_SCHEMA_VERSION: u8 = 1;
const LEDGER_DIRECTORY: &str = "legacy-thread-parent-pull";
const LEDGER_FILE: &str = "bindings.json";
const LOCK_FILE: &str = "bindings.lock";
const CONTINUATIONS_FILE: &str = "continuations.json";
const MAX_BINDINGS: usize = 1_024;
const MAX_LEDGER_BYTES: u64 = 524_288;
const BINDING_ID_HEX_BYTES: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LedgerFailure {
    Busy,
    BindingUnavailable,
    BindingUncertain,
    CapacityExhausted,
    Invalid,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReserveOutcome {
    Reserved,
    Reused(BoundBinding),
    Uncertain,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ContinueReserveOutcome {
    Reserved,
    Pending(String),
    Blocked,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecoveryAuditState {
    PendingDurability,
    Certified,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ContinuationOrigin {
    pub electron_pid: u32,
    pub electron_start_ticks: u64,
    pub electron_executable_dev: u64,
    pub electron_executable_ino: u64,
    pub broker_pid: u32,
    pub broker_start_ticks: u64,
    pub broker_executable_dev: u64,
    pub broker_executable_ino: u64,
    pub boot_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UncertainRecoveryCandidate {
    pub uncertain_request_id: String,
    pub legacy_v1: bool,
    pub origin: Option<ContinuationOrigin>,
    pub journal_modified_unix_seconds: i64,
    pub journal_modified_nanoseconds: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecoveryObservation {
    pub turn_id: String,
    pub status: TerminalTurnStatus,
    pub has_non_empty_final: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecoveryAuditView {
    pub source_thread_id: String,
    pub audit_id: String,
    pub uncertain_request_id: String,
    pub original_schema_version: u8,
    pub observed_turn_id: String,
    pub observed_turn_status: TerminalTurnStatus,
    pub has_non_empty_final: bool,
    pub recovery_origin: ContinuationOrigin,
    pub state: RecoveryAuditState,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RecoveryPrepareOutcome {
    Active(UncertainRecoveryCandidate),
    Existing(RecoveryAuditView),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecoveryPersistOutcome {
    PendingDurable,
    NotCommitted,
    CommitUnknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecoveryCertifyOutcome {
    Certified,
    CommitUnknown,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BoundBinding {
    pub child_thread_id: String,
    pub created_turn_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct LedgerFile {
    schema_version: u8,
    bindings: Vec<BindingRecord>,
}

impl Default for LedgerFile {
    fn default() -> Self {
        Self {
            schema_version: BINDING_LEDGER_SCHEMA_VERSION,
            bindings: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct BindingRecord {
    source_thread_id: String,
    binding_id: String,
    request_id: String,
    state: BindingState,
    #[serde(skip_serializing_if = "Option::is_none")]
    child_thread_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    created_turn_id: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum BindingState {
    Dispatching,
    Uncertain,
    Bound,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
struct ContinuationFile {
    schema_version: u8,
    records: Vec<ContinuationRecord>,
    recovery_audits: Vec<RecoveryAuditRecord>,
}

impl Default for ContinuationFile {
    fn default() -> Self {
        Self {
            schema_version: CONTINUATION_SCHEMA_VERSION,
            records: Vec::new(),
            recovery_audits: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
struct ContinuationRecord {
    source_thread_id: String,
    request_id: String,
    state: ContinuationState,
    #[serde(skip_serializing_if = "Option::is_none")]
    confirmed_turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    origin: Option<ContinuationOriginRecord>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
struct ContinuationOriginRecord {
    electron_pid: u32,
    electron_start_ticks: u64,
    electron_executable_dev: u64,
    electron_executable_ino: u64,
    broker_pid: u32,
    broker_start_ticks: u64,
    broker_executable_dev: u64,
    broker_executable_ino: u64,
    boot_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
struct RecoveryAuditRecord {
    source_thread_id: String,
    audit_id: String,
    uncertain_request_id: String,
    original_schema_version: u8,
    observed_turn_id: String,
    observed_turn_status: TerminalTurnStatus,
    has_non_empty_final: bool,
    recovery_origin: ContinuationOriginRecord,
    state: RecoveryAuditRecordState,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum RecoveryAuditRecordState {
    PendingDurability,
    Certified,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyContinuationFileV1 {
    schema_version: u8,
    records: Vec<LegacyContinuationRecordV1>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyContinuationRecordV1 {
    source_thread_id: String,
    request_id: String,
    state: ContinuationState,
    #[serde(default)]
    confirmed_turn_id: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum ContinuationState {
    Dispatching,
    Uncertain,
    Confirmed,
}

pub struct LegacyThreadLedger {
    _lock: File,
    directory: PathBuf,
    ledger_path: PathBuf,
    continuation_path: PathBuf,
    data: LedgerFile,
    continuations: ContinuationFile,
    continuation_snapshot: Option<FileSnapshot>,
    continuation_source_schema: u8,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileSnapshot {
    dev: u64,
    ino: u64,
    size: u64,
    mtime: i64,
    mtime_nsec: i64,
    ctime: i64,
    ctime_nsec: i64,
    sha256: [u8; 32],
}

impl LegacyThreadLedger {
    pub fn open_from_environment() -> std::result::Result<Self, LedgerFailure> {
        let state_dir =
            env::var("CODEX_LINUX_APP_STATE_DIR").map_err(|_| LedgerFailure::Invalid)?;
        Self::open(Path::new(&state_dir))
    }

    pub fn open(state_dir: &Path) -> std::result::Result<Self, LedgerFailure> {
        let directory =
            prepare_private_ledger_directory(state_dir).map_err(|_| LedgerFailure::Invalid)?;
        let lock_path = directory.join(LOCK_FILE);
        let lock = open_owner_file(&lock_path, true).map_err(|_| LedgerFailure::Invalid)?;
        let lock_result = unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if lock_result != 0 {
            let error = io::Error::last_os_error();
            return if error
                .raw_os_error()
                .is_some_and(|code| code == libc::EAGAIN || code == libc::EWOULDBLOCK)
            {
                Err(LedgerFailure::Busy)
            } else {
                Err(LedgerFailure::Invalid)
            };
        }

        let ledger_path = directory.join(LEDGER_FILE);
        let data = read_ledger(&ledger_path).map_err(|_| LedgerFailure::Invalid)?;
        validate_ledger(&data).map_err(|_| LedgerFailure::Invalid)?;
        let continuation_path = directory.join(CONTINUATIONS_FILE);
        let (continuations, continuation_snapshot, continuation_source_schema) =
            read_continuations(&continuation_path).map_err(|_| LedgerFailure::Invalid)?;
        validate_continuations(&continuations).map_err(|_| LedgerFailure::Invalid)?;
        Ok(Self {
            _lock: lock,
            directory,
            ledger_path,
            continuation_path,
            data,
            continuations,
            continuation_snapshot,
            continuation_source_schema,
        })
    }

    pub fn reserve_create(
        &mut self,
        source_thread_id: &str,
        request_id: &str,
    ) -> std::result::Result<ReserveOutcome, LedgerFailure> {
        if !is_canonical_local_thread_id(source_thread_id)
            || !is_lower_hex(request_id, REQUEST_ID_HEX_BYTES)
        {
            return Err(LedgerFailure::Invalid);
        }
        if let Some(existing) = self
            .data
            .bindings
            .iter()
            .find(|binding| binding.source_thread_id == source_thread_id)
        {
            return match existing.state {
                BindingState::Dispatching | BindingState::Uncertain => {
                    Ok(ReserveOutcome::Uncertain)
                }
                BindingState::Bound => Ok(ReserveOutcome::Reused(BoundBinding {
                    child_thread_id: existing
                        .child_thread_id
                        .clone()
                        .ok_or(LedgerFailure::Invalid)?,
                    created_turn_id: existing.created_turn_id.clone(),
                })),
            };
        }
        if self.data.bindings.len() >= MAX_BINDINGS {
            return Err(LedgerFailure::CapacityExhausted);
        }
        let binding_id =
            random_lower_hex(BINDING_ID_HEX_BYTES / 2).map_err(|_| LedgerFailure::Invalid)?;
        self.data.bindings.push(BindingRecord {
            source_thread_id: source_thread_id.to_string(),
            binding_id,
            request_id: request_id.to_string(),
            state: BindingState::Dispatching,
            child_thread_id: None,
            created_turn_id: None,
        });
        self.persist().map_err(|_| LedgerFailure::Invalid)?;
        Ok(ReserveOutcome::Reserved)
    }

    pub fn resolve_bound(
        &self,
        source_thread_id: &str,
    ) -> std::result::Result<BoundBinding, LedgerFailure> {
        let Some(binding) = self
            .data
            .bindings
            .iter()
            .find(|binding| binding.source_thread_id == source_thread_id)
        else {
            return Err(LedgerFailure::BindingUnavailable);
        };
        match binding.state {
            BindingState::Dispatching | BindingState::Uncertain => {
                Err(LedgerFailure::BindingUncertain)
            }
            BindingState::Bound => Ok(BoundBinding {
                child_thread_id: binding
                    .child_thread_id
                    .clone()
                    .ok_or(LedgerFailure::Invalid)?,
                created_turn_id: binding.created_turn_id.clone(),
            }),
        }
    }

    pub fn reserve_continue(
        &mut self,
        source_thread_id: &str,
        request_id: &str,
        origin: &ContinuationOrigin,
    ) -> std::result::Result<ContinueReserveOutcome, LedgerFailure> {
        if !is_canonical_local_thread_id(source_thread_id)
            || !is_lower_hex(request_id, REQUEST_ID_HEX_BYTES)
        {
            return Err(LedgerFailure::Invalid);
        }
        self.resolve_bound(source_thread_id)?;
        if self.continuations.recovery_audits.iter().any(|audit| {
            audit.source_thread_id == source_thread_id
                && audit.state == RecoveryAuditRecordState::PendingDurability
        }) {
            return Ok(ContinueReserveOutcome::Blocked);
        }
        if let Some(existing) = self
            .continuations
            .records
            .iter()
            .find(|record| record.source_thread_id == source_thread_id)
        {
            return match existing.state {
                ContinuationState::Dispatching | ContinuationState::Uncertain => {
                    Ok(ContinueReserveOutcome::Blocked)
                }
                ContinuationState::Confirmed => Ok(ContinueReserveOutcome::Pending(
                    existing
                        .confirmed_turn_id
                        .clone()
                        .ok_or(LedgerFailure::Invalid)?,
                )),
            };
        }
        if self.continuations.records.len() + self.continuations.recovery_audits.len()
            >= MAX_BINDINGS
        {
            return Err(LedgerFailure::CapacityExhausted);
        }
        self.continuations.records.push(ContinuationRecord {
            source_thread_id: source_thread_id.to_string(),
            request_id: request_id.to_string(),
            state: ContinuationState::Dispatching,
            confirmed_turn_id: None,
            origin: Some(origin.into()),
        });
        self.persist_continuations()
            .map_err(|_| LedgerFailure::Invalid)?;
        Ok(ContinueReserveOutcome::Reserved)
    }

    pub fn record_continue_result(
        &mut self,
        source_thread_id: &str,
        result: &ContinueResult,
    ) -> std::result::Result<(), LedgerFailure> {
        result.validate().map_err(|_| LedgerFailure::Invalid)?;
        let binding = self.resolve_bound(source_thread_id)?;
        if result.bound_thread_id.as_deref() != Some(binding.child_thread_id.as_str()) {
            return Err(LedgerFailure::Invalid);
        }
        let Some(index) = self
            .continuations
            .records
            .iter()
            .position(|record| record.source_thread_id == source_thread_id)
        else {
            return Err(LedgerFailure::Invalid);
        };
        let record = &self.continuations.records[index];
        if record.state != ContinuationState::Dispatching
            || record.request_id != result.request_id
            || result.source_thread_id != source_thread_id
        {
            return Err(LedgerFailure::Invalid);
        }
        match result.reached_state {
            ReachedState::NotDispatched => {
                self.continuations.records.remove(index);
            }
            ReachedState::DispatchUnknown => {
                self.continuations.records[index].state = ContinuationState::Uncertain;
            }
            ReachedState::TurnConfirmed
                if result.disposition == Some(ContinueDisposition::Dispatched)
                    && result.prompt_dispatched == Some(true) =>
            {
                self.continuations.records[index].state = ContinuationState::Confirmed;
                self.continuations.records[index].confirmed_turn_id =
                    result.created_turn_id.clone();
            }
            _ => return Err(LedgerFailure::Invalid),
        }
        self.persist_continuations()
            .map_err(|_| LedgerFailure::Invalid)
    }

    pub fn mark_continue_uncertain(
        &mut self,
        source_thread_id: &str,
    ) -> std::result::Result<(), LedgerFailure> {
        let Some(record) = self
            .continuations
            .records
            .iter_mut()
            .find(|record| record.source_thread_id == source_thread_id)
        else {
            return Err(LedgerFailure::Invalid);
        };
        if record.state != ContinuationState::Dispatching {
            return Err(LedgerFailure::Invalid);
        }
        record.state = ContinuationState::Uncertain;
        self.persist_continuations()
            .map_err(|_| LedgerFailure::Invalid)
    }

    pub fn retire_confirmed_turn(
        &mut self,
        source_thread_id: &str,
        turn_id: &str,
        _status: TerminalTurnStatus,
    ) -> std::result::Result<bool, LedgerFailure> {
        let Some(index) = self
            .continuations
            .records
            .iter()
            .position(|record| record.source_thread_id == source_thread_id)
        else {
            return Ok(false);
        };
        let record = &self.continuations.records[index];
        if record.state != ContinuationState::Confirmed
            || record.confirmed_turn_id.as_deref() != Some(turn_id)
        {
            return Ok(false);
        }
        self.continuations.records.remove(index);
        self.persist_continuations()
            .map_err(|_| LedgerFailure::Invalid)?;
        Ok(true)
    }

    pub fn record_create_result(
        &mut self,
        source_thread_id: &str,
        result: &CreateResult,
    ) -> std::result::Result<(), LedgerFailure> {
        result.validate().map_err(|_| LedgerFailure::Invalid)?;
        let Some(index) = self
            .data
            .bindings
            .iter()
            .position(|binding| binding.source_thread_id == source_thread_id)
        else {
            return Err(LedgerFailure::Invalid);
        };
        if self.data.bindings[index].state != BindingState::Dispatching {
            return Err(LedgerFailure::Invalid);
        }
        if result.source_thread_id != source_thread_id
            || result.request_id != self.data.bindings[index].request_id
        {
            return Err(LedgerFailure::Invalid);
        }
        match result.reached_state {
            ReachedState::NotDispatched => {
                self.data.bindings.remove(index);
            }
            ReachedState::DispatchUnknown => {
                self.data.bindings[index].state = BindingState::Uncertain;
            }
            ReachedState::ThreadConfirmed | ReachedState::TurnConfirmed => {
                self.data.bindings[index].state = BindingState::Bound;
                self.data.bindings[index].child_thread_id = result.created_thread_id.clone();
                self.data.bindings[index].created_turn_id = result.created_turn_id.clone();
            }
        }
        self.persist().map_err(|_| LedgerFailure::Invalid)
    }

    pub fn mark_uncertain(
        &mut self,
        source_thread_id: &str,
    ) -> std::result::Result<(), LedgerFailure> {
        let Some(binding) = self
            .data
            .bindings
            .iter_mut()
            .find(|binding| binding.source_thread_id == source_thread_id)
        else {
            return Err(LedgerFailure::Invalid);
        };
        if binding.state != BindingState::Dispatching {
            return Err(LedgerFailure::Invalid);
        }
        binding.state = BindingState::Uncertain;
        self.persist().map_err(|_| LedgerFailure::Invalid)
    }

    fn persist(&self) -> Result<()> {
        validate_ledger(&self.data)?;
        persist_private_json(&self.directory, &self.ledger_path, "bindings", &self.data)
    }

    fn persist_continuations(&self) -> Result<()> {
        validate_continuations(&self.continuations)?;
        persist_private_json(
            &self.directory,
            &self.continuation_path,
            "continuations",
            &self.continuations,
        )
    }

    pub fn prepare_uncertain_recovery(
        &self,
        source_thread_id: &str,
    ) -> std::result::Result<RecoveryPrepareOutcome, LedgerFailure> {
        if !is_canonical_local_thread_id(source_thread_id) {
            return Err(LedgerFailure::Invalid);
        }
        self.resolve_bound(source_thread_id)?;
        let active = self
            .continuations
            .records
            .iter()
            .find(|record| record.source_thread_id == source_thread_id);
        if active.is_none() {
            if let Some(audit) = self
                .continuations
                .recovery_audits
                .iter()
                .rev()
                .find(|audit| audit.source_thread_id == source_thread_id)
            {
                return Ok(RecoveryPrepareOutcome::Existing(audit.into()));
            }
            return Err(LedgerFailure::BindingUnavailable);
        }
        let record = active.expect("active continuation checked above");
        if record.state != ContinuationState::Uncertain || record.confirmed_turn_id.is_some() {
            return Err(LedgerFailure::BindingUncertain);
        }
        let snapshot = self
            .continuation_snapshot
            .as_ref()
            .ok_or(LedgerFailure::Invalid)?;
        let legacy_v1 = record.origin.is_none();
        if legacy_v1
            && (self.continuation_source_schema != LEGACY_CONTINUATION_SCHEMA_VERSION
                || self.continuations.records.len() != 1
                || !self.continuations.recovery_audits.is_empty())
        {
            return Err(LedgerFailure::Invalid);
        }
        Ok(RecoveryPrepareOutcome::Active(UncertainRecoveryCandidate {
            uncertain_request_id: record.request_id.clone(),
            legacy_v1,
            origin: record.origin.as_ref().map(Into::into),
            journal_modified_unix_seconds: snapshot.mtime,
            journal_modified_nanoseconds: snapshot.mtime_nsec,
        }))
    }

    pub fn begin_uncertain_recovery(
        &mut self,
        source_thread_id: &str,
        expected_uncertain_request_id: &str,
        observation: &RecoveryObservation,
        recovery_origin: &ContinuationOrigin,
    ) -> std::result::Result<(RecoveryPersistOutcome, RecoveryAuditView), LedgerFailure> {
        if !is_safe_turn_id(&observation.turn_id)
            || (observation.status == TerminalTurnStatus::Completed
                && !observation.has_non_empty_final)
        {
            return Err(LedgerFailure::Invalid);
        }
        self.verify_continuation_snapshot()?;
        let Some(index) = self.continuations.records.iter().position(|record| {
            record.source_thread_id == source_thread_id
                && record.request_id == expected_uncertain_request_id
                && record.state == ContinuationState::Uncertain
                && record.confirmed_turn_id.is_none()
        }) else {
            return Err(LedgerFailure::BindingUncertain);
        };
        if self.continuations.recovery_audits.iter().any(|audit| {
            audit.audit_id == expected_uncertain_request_id
                || audit.uncertain_request_id == expected_uncertain_request_id
        }) {
            return Err(LedgerFailure::Invalid);
        }
        let audit_id = random_lower_hex(32).map_err(|_| LedgerFailure::Invalid)?;
        let original_schema_version = if self.continuations.records[index].origin.is_none() {
            LEGACY_CONTINUATION_SCHEMA_VERSION
        } else {
            CONTINUATION_SCHEMA_VERSION
        };
        let before = self.continuations.clone();
        self.continuations.records.remove(index);
        self.continuations
            .recovery_audits
            .push(RecoveryAuditRecord {
                source_thread_id: source_thread_id.to_string(),
                audit_id,
                uncertain_request_id: expected_uncertain_request_id.to_string(),
                original_schema_version,
                observed_turn_id: observation.turn_id.clone(),
                observed_turn_status: observation.status,
                has_non_empty_final: observation.has_non_empty_final,
                recovery_origin: recovery_origin.into(),
                state: RecoveryAuditRecordState::PendingDurability,
            });
        let audit = self
            .continuations
            .recovery_audits
            .last()
            .map(Into::into)
            .ok_or(LedgerFailure::Invalid)?;
        let persisted = self.persist_recovery_state(&before, &audit)?;
        Ok((persisted, audit))
    }

    pub fn certify_recovery_audit(
        &mut self,
        source_thread_id: &str,
        audit_id: &str,
    ) -> std::result::Result<(RecoveryCertifyOutcome, RecoveryAuditView), LedgerFailure> {
        self.reload_continuations()?;
        let Some(index) = self.continuations.recovery_audits.iter().position(|audit| {
            audit.source_thread_id == source_thread_id && audit.audit_id == audit_id
        }) else {
            return Err(LedgerFailure::BindingUncertain);
        };
        let existing = self.continuations.recovery_audits[index].clone();
        if self
            .continuations
            .records
            .iter()
            .any(|record| record.source_thread_id == source_thread_id)
        {
            return Err(LedgerFailure::Invalid);
        }
        if existing.state == RecoveryAuditRecordState::Certified {
            let outcome = if sync_directory(&self.directory).is_ok()
                && self.reload_continuations().is_ok()
                && self
                    .continuations
                    .recovery_audits
                    .iter()
                    .any(|audit| audit == &existing)
            {
                RecoveryCertifyOutcome::Certified
            } else {
                RecoveryCertifyOutcome::CommitUnknown
            };
            return Ok((outcome, (&existing).into()));
        }
        let before = self.continuations.clone();
        self.continuations.recovery_audits[index].state = RecoveryAuditRecordState::Certified;
        let certified = self.continuations.recovery_audits[index].clone();
        let expected: RecoveryAuditView = (&certified).into();
        let persist = self.persist_recovery_state(&before, &expected)?;
        let outcome = match persist {
            RecoveryPersistOutcome::PendingDurable => RecoveryCertifyOutcome::Certified,
            RecoveryPersistOutcome::NotCommitted | RecoveryPersistOutcome::CommitUnknown => {
                RecoveryCertifyOutcome::CommitUnknown
            }
        };
        Ok((outcome, expected))
    }

    fn persist_recovery_state(
        &mut self,
        before: &ContinuationFile,
        expected_audit: &RecoveryAuditView,
    ) -> std::result::Result<RecoveryPersistOutcome, LedgerFailure> {
        validate_continuations(&self.continuations).map_err(|_| LedgerFailure::Invalid)?;
        let write = persist_private_json(
            &self.directory,
            &self.continuation_path,
            "continuations",
            &self.continuations,
        );
        if write.is_ok() {
            return if self.reload_continuations().is_ok()
                && self.exact_audit_present(expected_audit)
            {
                Ok(RecoveryPersistOutcome::PendingDurable)
            } else {
                Ok(RecoveryPersistOutcome::CommitUnknown)
            };
        }
        let Ok(reloaded) = read_continuations(&self.continuation_path) else {
            return Ok(RecoveryPersistOutcome::CommitUnknown);
        };
        self.continuations = reloaded.0;
        self.continuation_snapshot = reloaded.1;
        self.continuation_source_schema = reloaded.2;
        if &self.continuations == before {
            return Ok(RecoveryPersistOutcome::NotCommitted);
        }
        if sync_directory(&self.directory).is_ok()
            && self.reload_continuations().is_ok()
            && self.exact_audit_present(expected_audit)
        {
            return Ok(RecoveryPersistOutcome::PendingDurable);
        }
        Ok(RecoveryPersistOutcome::CommitUnknown)
    }

    fn exact_audit_present(&self, expected: &RecoveryAuditView) -> bool {
        !self
            .continuations
            .records
            .iter()
            .any(|record| record.source_thread_id == expected.source_thread_id)
            && self
                .continuations
                .recovery_audits
                .iter()
                .filter(|audit| audit.audit_id == expected.audit_id)
                .count()
                == 1
            && self
                .continuations
                .recovery_audits
                .iter()
                .any(|audit| RecoveryAuditView::from(audit) == *expected)
    }

    fn verify_continuation_snapshot(&self) -> std::result::Result<(), LedgerFailure> {
        let expected = self
            .continuation_snapshot
            .as_ref()
            .ok_or(LedgerFailure::Invalid)?;
        let current = snapshot_file(&self.continuation_path).map_err(|_| LedgerFailure::Invalid)?;
        if &current != expected {
            return Err(LedgerFailure::BindingUncertain);
        }
        Ok(())
    }

    fn reload_continuations(&mut self) -> std::result::Result<(), LedgerFailure> {
        let (value, snapshot, source_schema) =
            read_continuations(&self.continuation_path).map_err(|_| LedgerFailure::Invalid)?;
        validate_continuations(&value).map_err(|_| LedgerFailure::Invalid)?;
        self.continuations = value;
        self.continuation_snapshot = snapshot;
        self.continuation_source_schema = source_schema;
        Ok(())
    }
}

fn persist_private_json<T: Serialize>(
    directory: &Path,
    destination: &Path,
    prefix: &str,
    value: &T,
) -> Result<()> {
    let payload = serde_json::to_vec(value).context("ledger serialization failed")?;
    if payload.is_empty() || payload.len() as u64 > MAX_LEDGER_BYTES {
        bail!("ledger exceeds its size bound");
    }
    let temporary_path = directory.join(format!(".{prefix}.{}.tmp", random_lower_hex(8)?));
    let write_result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW)
            .open(&temporary_path)
            .context("ledger temporary file could not be created")?;
        validate_open_file(&file)?;
        file.write_all(&payload)?;
        file.write_all(b"\n")?;
        file.flush()?;
        file.sync_all()?;
        fs::rename(&temporary_path, destination)?;
        File::open(directory)?.sync_all()?;
        validate_path_file(destination)?;
        Ok::<(), anyhow::Error>(())
    })();
    if write_result.is_err() {
        let _ = fs::remove_file(&temporary_path);
    }
    write_result
}

impl Drop for LegacyThreadLedger {
    fn drop(&mut self) {
        unsafe {
            libc::flock(self._lock.as_raw_fd(), libc::LOCK_UN);
        }
    }
}

fn prepare_private_ledger_directory(state_dir: &Path) -> Result<PathBuf> {
    let canonical_state = fs::canonicalize(state_dir).context("state directory is unavailable")?;
    if !state_dir.is_absolute()
        || state_dir
            .components()
            .any(|component| matches!(component, Component::ParentDir | Component::CurDir))
        || canonical_state != state_dir
    {
        bail!("state directory is not canonical");
    }
    let state_metadata =
        fs::symlink_metadata(state_dir).context("state directory is unavailable")?;
    if !state_metadata.file_type().is_dir()
        || state_metadata.file_type().is_symlink()
        || state_metadata.uid() != current_uid()
    {
        bail!("state directory is not an owner directory");
    }

    let directory = state_dir.join(LEDGER_DIRECTORY);
    match fs::create_dir(&directory) {
        Ok(()) => fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))?,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error).context("ledger directory could not be created"),
    }
    let metadata = fs::symlink_metadata(&directory)?;
    if !metadata.file_type().is_dir()
        || metadata.file_type().is_symlink()
        || metadata.uid() != current_uid()
        || metadata.permissions().mode() & 0o777 != 0o700
    {
        bail!("ledger directory is not private");
    }
    Ok(directory)
}

fn open_owner_file(path: &Path, create: bool) -> Result<File> {
    let mut options = OpenOptions::new();
    options
        .read(true)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW);
    if create {
        options.create(true);
    }
    let file = options.open(path)?;
    validate_open_file(&file)?;
    if file.metadata()?.permissions().mode() & 0o777 != 0o600 {
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    Ok(file)
}

fn validate_open_file(file: &File) -> Result<()> {
    let metadata = file.metadata()?;
    if !metadata.file_type().is_file() || metadata.uid() != current_uid() || metadata.nlink() != 1 {
        bail!("ledger file identity is unsafe");
    }
    if metadata.permissions().mode() & 0o777 != 0o600 {
        bail!("ledger file permissions are not 0600");
    }
    Ok(())
}

fn validate_path_file(path: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink()
        || !metadata.file_type().is_file()
        || metadata.uid() != current_uid()
        || metadata.nlink() != 1
        || metadata.permissions().mode() & 0o777 != 0o600
    {
        bail!("ledger path is unsafe");
    }
    Ok(())
}

fn read_ledger(path: &Path) -> Result<LedgerFile> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(LedgerFile::default()),
        Err(error) => return Err(error.into()),
        Ok(_) => validate_path_file(path)?,
    }
    let mut file = open_owner_file(path, false)?;
    let metadata = file.metadata()?;
    if metadata.len() == 0 || metadata.len() > MAX_LEDGER_BYTES {
        bail!("ledger size is invalid");
    }
    let mut payload = Vec::with_capacity(metadata.len() as usize);
    file.read_to_end(&mut payload)?;
    serde_json::from_slice(&payload).context("ledger schema is invalid")
}

fn read_continuations(path: &Path) -> Result<(ContinuationFile, Option<FileSnapshot>, u8)> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok((
                ContinuationFile::default(),
                None,
                CONTINUATION_SCHEMA_VERSION,
            ))
        }
        Err(error) => return Err(error.into()),
        Ok(_) => validate_path_file(path)?,
    }
    let mut file = open_owner_file(path, false)?;
    let metadata = file.metadata()?;
    if metadata.len() == 0 || metadata.len() > MAX_LEDGER_BYTES {
        bail!("continuation journal size is invalid");
    }
    let mut payload = Vec::with_capacity(metadata.len() as usize);
    file.read_to_end(&mut payload)?;
    let schema_version = serde_json::from_slice::<serde_json::Value>(&payload)
        .context("continuation journal schema is invalid")?
        .get("schema_version")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(|| anyhow::anyhow!("continuation journal schema version is missing"))?;
    let value = match schema_version {
        value if value == u64::from(CONTINUATION_SCHEMA_VERSION) => {
            serde_json::from_slice(&payload).context("continuation journal schema is invalid")?
        }
        value if value == u64::from(LEGACY_CONTINUATION_SCHEMA_VERSION) => {
            let legacy: LegacyContinuationFileV1 = serde_json::from_slice(&payload)
                .context("legacy continuation journal schema is invalid")?;
            if legacy.schema_version != LEGACY_CONTINUATION_SCHEMA_VERSION {
                bail!("legacy continuation journal version is invalid");
            }
            ContinuationFile {
                schema_version: CONTINUATION_SCHEMA_VERSION,
                records: legacy
                    .records
                    .into_iter()
                    .map(|record| ContinuationRecord {
                        source_thread_id: record.source_thread_id,
                        request_id: record.request_id,
                        state: record.state,
                        confirmed_turn_id: record.confirmed_turn_id,
                        origin: None,
                    })
                    .collect(),
                recovery_audits: Vec::new(),
            }
        }
        _ => bail!("continuation journal version is unsupported"),
    };
    let snapshot = Some(snapshot_from_payload(&metadata, &payload));
    Ok((value, snapshot, schema_version as u8))
}

fn validate_ledger(ledger: &LedgerFile) -> Result<()> {
    if ledger.schema_version != BINDING_LEDGER_SCHEMA_VERSION
        || ledger.bindings.len() > MAX_BINDINGS
    {
        bail!("ledger version or capacity is invalid");
    }
    let mut sources = HashSet::new();
    let mut binding_ids = HashSet::new();
    for binding in &ledger.bindings {
        if !is_canonical_local_thread_id(&binding.source_thread_id)
            || !is_lower_hex(&binding.binding_id, BINDING_ID_HEX_BYTES)
            || !is_lower_hex(&binding.request_id, REQUEST_ID_HEX_BYTES)
            || !sources.insert(binding.source_thread_id.as_str())
            || !binding_ids.insert(binding.binding_id.as_str())
        {
            bail!("ledger binding identity is invalid or duplicated");
        }
        match binding.state {
            BindingState::Dispatching | BindingState::Uncertain => {
                if binding.child_thread_id.is_some() || binding.created_turn_id.is_some() {
                    bail!("unbound ledger state contains a child identity");
                }
            }
            BindingState::Bound => {
                let Some(child) = binding.child_thread_id.as_deref() else {
                    bail!("bound ledger state is missing its child identity");
                };
                if !is_canonical_local_thread_id(child)
                    || child == binding.source_thread_id
                    || binding
                        .created_turn_id
                        .as_deref()
                        .is_some_and(|turn| !is_safe_turn_id(turn))
                {
                    bail!("bound ledger identity is invalid");
                }
            }
        }
    }
    Ok(())
}

fn validate_continuations(journal: &ContinuationFile) -> Result<()> {
    if journal.schema_version != CONTINUATION_SCHEMA_VERSION
        || journal.records.len() + journal.recovery_audits.len() > MAX_BINDINGS
    {
        bail!("continuation journal version or capacity is invalid");
    }
    let mut sources = HashSet::new();
    let mut request_ids = HashSet::new();
    for record in &journal.records {
        if !is_canonical_local_thread_id(&record.source_thread_id)
            || !is_lower_hex(&record.request_id, REQUEST_ID_HEX_BYTES)
            || !sources.insert(record.source_thread_id.as_str())
            || !request_ids.insert(record.request_id.as_str())
        {
            bail!("continuation journal identity is invalid or duplicated");
        }
        match record.state {
            ContinuationState::Dispatching | ContinuationState::Uncertain => {
                if record.confirmed_turn_id.is_some() {
                    bail!("unconfirmed continuation contains a turn identity");
                }
            }
            ContinuationState::Confirmed => {
                if record
                    .confirmed_turn_id
                    .as_deref()
                    .is_none_or(|turn| !is_safe_turn_id(turn))
                {
                    bail!("confirmed continuation turn identity is invalid");
                }
            }
        }
        if let Some(origin) = record.origin.as_ref() {
            validate_origin(origin)?;
        }
    }
    let mut audit_ids = HashSet::new();
    let mut audited_requests = HashSet::new();
    for audit in &journal.recovery_audits {
        if !is_canonical_local_thread_id(&audit.source_thread_id)
            || !is_lower_hex(&audit.audit_id, 64)
            || !is_lower_hex(&audit.uncertain_request_id, REQUEST_ID_HEX_BYTES)
            || !is_safe_turn_id(&audit.observed_turn_id)
            || !audit_ids.insert(audit.audit_id.as_str())
            || !audited_requests.insert(audit.uncertain_request_id.as_str())
            || request_ids.contains(audit.uncertain_request_id.as_str())
            || !matches!(
                audit.original_schema_version,
                LEGACY_CONTINUATION_SCHEMA_VERSION | CONTINUATION_SCHEMA_VERSION
            )
            || (audit.observed_turn_status == TerminalTurnStatus::Completed
                && !audit.has_non_empty_final)
        {
            bail!("recovery audit identity or terminal evidence is invalid");
        }
        validate_origin(&audit.recovery_origin)?;
        if audit.state == RecoveryAuditRecordState::PendingDurability
            && journal
                .records
                .iter()
                .any(|record| record.source_thread_id == audit.source_thread_id)
        {
            bail!("pending recovery audit conflicts with an active continuation");
        }
    }
    Ok(())
}

fn validate_origin(origin: &ContinuationOriginRecord) -> Result<()> {
    if origin.electron_pid == 0
        || origin.electron_start_ticks == 0
        || origin.electron_executable_dev == 0
        || origin.electron_executable_ino == 0
        || origin.broker_pid == 0
        || origin.broker_start_ticks == 0
        || origin.broker_executable_dev == 0
        || origin.broker_executable_ino == 0
        || !is_canonical_boot_id(&origin.boot_id)
    {
        bail!("continuation origin identity is invalid");
    }
    Ok(())
}

fn is_canonical_boot_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase(),
        })
}

fn snapshot_from_payload(metadata: &fs::Metadata, payload: &[u8]) -> FileSnapshot {
    FileSnapshot {
        dev: metadata.dev(),
        ino: metadata.ino(),
        size: metadata.len(),
        mtime: metadata.mtime(),
        mtime_nsec: metadata.mtime_nsec(),
        ctime: metadata.ctime(),
        ctime_nsec: metadata.ctime_nsec(),
        sha256: Sha256::digest(payload).into(),
    }
}

fn snapshot_file(path: &Path) -> Result<FileSnapshot> {
    validate_path_file(path)?;
    let mut file = open_owner_file(path, false)?;
    let metadata = file.metadata()?;
    if metadata.len() == 0 || metadata.len() > MAX_LEDGER_BYTES {
        bail!("continuation journal size is invalid");
    }
    let mut payload = Vec::with_capacity(metadata.len() as usize);
    file.read_to_end(&mut payload)?;
    let after = file.metadata()?;
    let before_snapshot = snapshot_from_payload(&metadata, &payload);
    let after_snapshot = snapshot_from_payload(&after, &payload);
    if before_snapshot != after_snapshot {
        bail!("continuation journal changed while it was read");
    }
    Ok(before_snapshot)
}

fn sync_directory(directory: &Path) -> Result<()> {
    File::open(directory)?.sync_all()?;
    Ok(())
}

impl From<&ContinuationOrigin> for ContinuationOriginRecord {
    fn from(value: &ContinuationOrigin) -> Self {
        Self {
            electron_pid: value.electron_pid,
            electron_start_ticks: value.electron_start_ticks,
            electron_executable_dev: value.electron_executable_dev,
            electron_executable_ino: value.electron_executable_ino,
            broker_pid: value.broker_pid,
            broker_start_ticks: value.broker_start_ticks,
            broker_executable_dev: value.broker_executable_dev,
            broker_executable_ino: value.broker_executable_ino,
            boot_id: value.boot_id.clone(),
        }
    }
}

impl From<&ContinuationOriginRecord> for ContinuationOrigin {
    fn from(value: &ContinuationOriginRecord) -> Self {
        Self {
            electron_pid: value.electron_pid,
            electron_start_ticks: value.electron_start_ticks,
            electron_executable_dev: value.electron_executable_dev,
            electron_executable_ino: value.electron_executable_ino,
            broker_pid: value.broker_pid,
            broker_start_ticks: value.broker_start_ticks,
            broker_executable_dev: value.broker_executable_dev,
            broker_executable_ino: value.broker_executable_ino,
            boot_id: value.boot_id.clone(),
        }
    }
}

impl From<&RecoveryAuditRecord> for RecoveryAuditView {
    fn from(value: &RecoveryAuditRecord) -> Self {
        Self {
            source_thread_id: value.source_thread_id.clone(),
            audit_id: value.audit_id.clone(),
            uncertain_request_id: value.uncertain_request_id.clone(),
            original_schema_version: value.original_schema_version,
            observed_turn_id: value.observed_turn_id.clone(),
            observed_turn_status: value.observed_turn_status,
            has_non_empty_final: value.has_non_empty_final,
            recovery_origin: (&value.recovery_origin).into(),
            state: match value.state {
                RecoveryAuditRecordState::PendingDurability => {
                    RecoveryAuditState::PendingDurability
                }
                RecoveryAuditRecordState::Certified => RecoveryAuditState::Certified,
            },
        }
    }
}

fn current_uid() -> u32 {
    unsafe { libc::geteuid() }
}

fn is_lower_hex(value: &str, bytes: usize) -> bool {
    value.len() == bytes
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::legacy_thread_protocol::{
        ContinueDisposition, ContinueResultMessageType, CreateDisposition, CreateResultMessageType,
        ErrorCode,
    };
    use std::io::{BufRead, BufReader};
    use std::os::unix::fs::symlink;
    use std::process::{Command, Stdio};
    use std::time::{SystemTime, UNIX_EPOCH};

    const SOURCE: &str = "00dc7289-3600-7000-8000-000000000001";
    const CHILD: &str = "00dc7289-3600-7000-8000-000000000002";
    const REQUEST: &str = "0123456789abcdef0123456789abcdef";

    struct TestRoot(PathBuf);

    impl TestRoot {
        fn new() -> Self {
            let root = env::temp_dir().join(format!(
                "legacy-thread-ledger-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir(&root).unwrap();
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
            Self(root)
        }
    }

    impl Drop for TestRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn created_result() -> CreateResult {
        CreateResult {
            schema_version: crate::legacy_thread_protocol::SCHEMA_VERSION,
            message_type: CreateResultMessageType::CreateResult,
            request_id: REQUEST.to_string(),
            reached_state: ReachedState::TurnConfirmed,
            ok: true,
            source_thread_id: SOURCE.to_string(),
            created_thread_id: Some(CHILD.to_string()),
            created_turn_id: Some("turn-1".to_string()),
            disposition: Some(CreateDisposition::Created),
            prompt_dispatched: Some(true),
            error_code: None,
            broker_failure_stage: None,
            dispatch_failure_stage: None,
        }
    }

    fn continued_result(request_id: &str, turn_id: &str) -> ContinueResult {
        ContinueResult {
            schema_version: crate::legacy_thread_protocol::SCHEMA_VERSION,
            message_type: ContinueResultMessageType::ContinueResult,
            request_id: request_id.to_string(),
            reached_state: ReachedState::TurnConfirmed,
            ok: true,
            source_thread_id: SOURCE.to_string(),
            bound_thread_id: Some(CHILD.to_string()),
            created_turn_id: Some(turn_id.to_string()),
            disposition: Some(ContinueDisposition::Dispatched),
            prompt_dispatched: Some(true),
            error_code: None,
            broker_failure_stage: None,
        }
    }

    fn continuation_origin() -> ContinuationOrigin {
        ContinuationOrigin {
            electron_pid: 101,
            electron_start_ticks: 1_001,
            electron_executable_dev: 2_001,
            electron_executable_ino: 3_001,
            broker_pid: 102,
            broker_start_ticks: 1_002,
            broker_executable_dev: 2_002,
            broker_executable_ino: 3_002,
            boot_id: "01234567-89ab-cdef-0123-456789abcdef".to_string(),
        }
    }

    #[test]
    fn reservation_is_fsynced_and_reused_across_reopen() {
        let root = TestRoot::new();
        {
            let mut ledger = LegacyThreadLedger::open(&root.0).unwrap();
            assert_eq!(
                ledger.reserve_create(SOURCE, REQUEST).unwrap(),
                ReserveOutcome::Reserved
            );
            ledger
                .record_create_result(SOURCE, &created_result())
                .unwrap();
        }
        let mut reopened = LegacyThreadLedger::open(&root.0).unwrap();
        assert_eq!(
            reopened
                .reserve_create(SOURCE, "fedcba9876543210fedcba9876543210")
                .unwrap(),
            ReserveOutcome::Reused(BoundBinding {
                child_thread_id: CHILD.to_string(),
                created_turn_id: Some("turn-1".to_string()),
            })
        );
    }

    #[test]
    fn dispatch_unknown_stays_uncertain_without_recovery_or_adoption() {
        let root = TestRoot::new();
        let mut ledger = LegacyThreadLedger::open(&root.0).unwrap();
        ledger.reserve_create(SOURCE, REQUEST).unwrap();
        let unknown = CreateResult::failure(
            REQUEST,
            SOURCE,
            ReachedState::DispatchUnknown,
            ErrorCode::DispatchUnknown,
        );
        ledger.record_create_result(SOURCE, &unknown).unwrap();
        assert_eq!(
            ledger
                .reserve_create(SOURCE, "fedcba9876543210fedcba9876543210")
                .unwrap(),
            ReserveOutcome::Uncertain
        );
        assert_eq!(
            ledger.resolve_bound(SOURCE),
            Err(LedgerFailure::BindingUncertain)
        );
    }

    #[test]
    fn create_commit_requires_the_exact_reserved_source_and_request() {
        let root = TestRoot::new();
        let mut ledger = LegacyThreadLedger::open(&root.0).unwrap();
        ledger.reserve_create(SOURCE, REQUEST).unwrap();
        let mut wrong_request = created_result();
        wrong_request.request_id = "fedcba9876543210fedcba9876543210".to_string();
        assert_eq!(
            ledger.record_create_result(SOURCE, &wrong_request),
            Err(LedgerFailure::Invalid)
        );
        assert_eq!(
            ledger.resolve_bound(SOURCE),
            Err(LedgerFailure::BindingUncertain)
        );
    }

    #[test]
    fn confirmed_continuation_survives_reopen_and_retry_never_dispatches() {
        let root = TestRoot::new();
        let continue_request = "2223456789abcdef0123456789abcdef";
        {
            let mut ledger = LegacyThreadLedger::open(&root.0).unwrap();
            ledger.reserve_create(SOURCE, REQUEST).unwrap();
            ledger
                .record_create_result(SOURCE, &created_result())
                .unwrap();
            assert_eq!(
                ledger
                    .reserve_continue(SOURCE, continue_request, &continuation_origin())
                    .unwrap(),
                ContinueReserveOutcome::Reserved
            );
            ledger
                .record_continue_result(SOURCE, &continued_result(continue_request, "turn-2"))
                .unwrap();
        }
        let mut reopened = LegacyThreadLedger::open(&root.0).unwrap();
        assert_eq!(
            reopened
                .reserve_continue(
                    SOURCE,
                    "3333456789abcdef0123456789abcdef",
                    &continuation_origin(),
                )
                .unwrap(),
            ContinueReserveOutcome::Pending("turn-2".to_string())
        );
    }

    #[test]
    fn exact_terminal_outcomes_retire_confirmed_and_allow_next_command() {
        for status in [
            TerminalTurnStatus::Completed,
            TerminalTurnStatus::Failed,
            TerminalTurnStatus::Interrupted,
        ] {
            let root = TestRoot::new();
            let continue_request = "2223456789abcdef0123456789abcdef";
            let mut ledger = LegacyThreadLedger::open(&root.0).unwrap();
            ledger.reserve_create(SOURCE, REQUEST).unwrap();
            ledger
                .record_create_result(SOURCE, &created_result())
                .unwrap();
            ledger
                .reserve_continue(SOURCE, continue_request, &continuation_origin())
                .unwrap();
            ledger
                .record_continue_result(SOURCE, &continued_result(continue_request, "turn-2"))
                .unwrap();
            assert!(ledger
                .retire_confirmed_turn(SOURCE, "turn-2", status)
                .unwrap());
            assert_eq!(
                ledger
                    .reserve_continue(
                        SOURCE,
                        "3333456789abcdef0123456789abcdef",
                        &continuation_origin(),
                    )
                    .unwrap(),
                ContinueReserveOutcome::Reserved
            );
        }
    }

    #[test]
    fn mismatched_terminal_evidence_retains_confirmation() {
        let root = TestRoot::new();
        let continue_request = "2223456789abcdef0123456789abcdef";
        let mut ledger = LegacyThreadLedger::open(&root.0).unwrap();
        ledger.reserve_create(SOURCE, REQUEST).unwrap();
        ledger
            .record_create_result(SOURCE, &created_result())
            .unwrap();
        ledger
            .reserve_continue(SOURCE, continue_request, &continuation_origin())
            .unwrap();
        ledger
            .record_continue_result(SOURCE, &continued_result(continue_request, "turn-2"))
            .unwrap();
        assert!(!ledger
            .retire_confirmed_turn(SOURCE, "turn-other", TerminalTurnStatus::Completed)
            .unwrap());
        assert_eq!(
            ledger
                .reserve_continue(
                    SOURCE,
                    "3333456789abcdef0123456789abcdef",
                    &continuation_origin(),
                )
                .unwrap(),
            ContinueReserveOutcome::Pending("turn-2".to_string())
        );
    }

    #[test]
    fn ambiguous_continuation_is_durable_and_blocks_retry() {
        let root = TestRoot::new();
        let continue_request = "2223456789abcdef0123456789abcdef";
        let mut ledger = LegacyThreadLedger::open(&root.0).unwrap();
        ledger.reserve_create(SOURCE, REQUEST).unwrap();
        ledger
            .record_create_result(SOURCE, &created_result())
            .unwrap();
        ledger
            .reserve_continue(SOURCE, continue_request, &continuation_origin())
            .unwrap();
        ledger.mark_continue_uncertain(SOURCE).unwrap();
        drop(ledger);
        let mut reopened = LegacyThreadLedger::open(&root.0).unwrap();
        assert_eq!(
            reopened
                .reserve_continue(
                    SOURCE,
                    "3333456789abcdef0123456789abcdef",
                    &continuation_origin(),
                )
                .unwrap(),
            ContinueReserveOutcome::Blocked
        );
    }

    #[test]
    fn deterministic_presend_rejection_clears_reservation() {
        let root = TestRoot::new();
        let continue_request = "2223456789abcdef0123456789abcdef";
        let mut ledger = LegacyThreadLedger::open(&root.0).unwrap();
        ledger.reserve_create(SOURCE, REQUEST).unwrap();
        ledger
            .record_create_result(SOURCE, &created_result())
            .unwrap();
        ledger
            .reserve_continue(SOURCE, continue_request, &continuation_origin())
            .unwrap();
        let rejected = ContinueResult::failure(
            continue_request,
            SOURCE,
            Some(CHILD.to_string()),
            ReachedState::NotDispatched,
            ErrorCode::ChildNotIdle,
        );
        ledger.record_continue_result(SOURCE, &rejected).unwrap();
        assert_eq!(
            ledger
                .reserve_continue(
                    SOURCE,
                    "3333456789abcdef0123456789abcdef",
                    &continuation_origin(),
                )
                .unwrap(),
            ContinueReserveOutcome::Reserved
        );
    }

    #[test]
    fn concurrent_open_fails_busy_and_never_dispatches_twice() {
        let root = TestRoot::new();
        let _first = LegacyThreadLedger::open(&root.0).unwrap();
        assert!(matches!(
            LegacyThreadLedger::open(&root.0),
            Err(LedgerFailure::Busy)
        ));
    }

    #[test]
    fn a_separate_process_holding_the_lock_blocks_create_reservation() {
        let root = TestRoot::new();
        drop(LegacyThreadLedger::open(&root.0).unwrap());
        let lock_path = root.0.join(LEDGER_DIRECTORY).join(LOCK_FILE);
        let mut child = Command::new("flock")
            .arg(&lock_path)
            .args(["sh", "-c", "printf 'locked\\n'; read ready"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        assert_eq!(line, "locked\n");
        assert!(matches!(
            LegacyThreadLedger::open(&root.0),
            Err(LedgerFailure::Busy)
        ));
        child.stdin.take().unwrap().write_all(b"done\n").unwrap();
        assert!(child.wait().unwrap().success());
    }

    #[test]
    fn symlink_and_permission_drift_fail_closed() {
        let root = TestRoot::new();
        let directory = root.0.join(LEDGER_DIRECTORY);
        fs::create_dir(&directory).unwrap();
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(matches!(
            LegacyThreadLedger::open(&root.0),
            Err(LedgerFailure::Invalid)
        ));

        fs::remove_dir(&directory).unwrap();
        symlink(&root.0, &directory).unwrap();
        assert!(matches!(
            LegacyThreadLedger::open(&root.0),
            Err(LedgerFailure::Invalid)
        ));
    }

    #[test]
    fn continuation_journal_rejects_wrong_mode_and_symlink_replacement() {
        let root = TestRoot::new();
        {
            let mut ledger = LegacyThreadLedger::open(&root.0).unwrap();
            ledger.reserve_create(SOURCE, REQUEST).unwrap();
            ledger
                .record_create_result(SOURCE, &created_result())
                .unwrap();
            ledger
                .reserve_continue(
                    SOURCE,
                    "2223456789abcdef0123456789abcdef",
                    &continuation_origin(),
                )
                .unwrap();
        }
        let journal = root.0.join(LEDGER_DIRECTORY).join(CONTINUATIONS_FILE);
        fs::set_permissions(&journal, fs::Permissions::from_mode(0o640)).unwrap();
        assert!(matches!(
            LegacyThreadLedger::open(&root.0),
            Err(LedgerFailure::Invalid)
        ));

        fs::remove_file(&journal).unwrap();
        let target = root.0.join("continuation-target");
        fs::write(&target, b"{}").unwrap();
        symlink(&target, &journal).unwrap();
        assert!(matches!(
            LegacyThreadLedger::open(&root.0),
            Err(LedgerFailure::Invalid)
        ));
    }

    #[test]
    fn duplicate_sources_and_capacity_exhaustion_are_deterministic() {
        let root = TestRoot::new();
        let mut ledger = LegacyThreadLedger::open(&root.0).unwrap();
        ledger.data.bindings = (0..MAX_BINDINGS)
            .map(|index| BindingRecord {
                source_thread_id: format!("00000000-0000-0000-0000-{index:012x}"),
                binding_id: format!("{index:032x}"),
                request_id: format!("{:032x}", index + 1),
                state: BindingState::Uncertain,
                child_thread_id: None,
                created_turn_id: None,
            })
            .collect();
        assert_eq!(
            ledger.reserve_create(SOURCE, REQUEST),
            Err(LedgerFailure::CapacityExhausted)
        );

        ledger.data.bindings.truncate(1);
        ledger.data.bindings.push(ledger.data.bindings[0].clone());
        assert!(validate_ledger(&ledger.data).is_err());
    }

    #[test]
    fn continuation_capacity_and_duplicate_sources_fail_closed() {
        let root = TestRoot::new();
        let mut ledger = LegacyThreadLedger::open(&root.0).unwrap();
        ledger.reserve_create(SOURCE, REQUEST).unwrap();
        ledger
            .record_create_result(SOURCE, &created_result())
            .unwrap();
        ledger.continuations.records = (0..MAX_BINDINGS)
            .map(|index| ContinuationRecord {
                source_thread_id: format!("00000000-0000-0000-0000-{index:012x}"),
                request_id: format!("{:032x}", index + 1),
                state: ContinuationState::Uncertain,
                confirmed_turn_id: None,
                origin: Some((&continuation_origin()).into()),
            })
            .collect();
        assert_eq!(
            ledger.reserve_continue(
                SOURCE,
                "2223456789abcdef0123456789abcdef",
                &continuation_origin(),
            ),
            Err(LedgerFailure::CapacityExhausted)
        );
        ledger.continuations.records.truncate(1);
        let duplicate = ledger.continuations.records[0].clone();
        ledger.continuations.records.push(duplicate);
        assert!(validate_continuations(&ledger.continuations).is_err());
    }
}
