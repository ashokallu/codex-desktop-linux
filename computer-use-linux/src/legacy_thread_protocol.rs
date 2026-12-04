use anyhow::{bail, Context, Result};
use schemars::JsonSchema;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const SCHEMA_VERSION: u8 = 2;
pub const MAX_FRAME_BYTES: usize = 262_144;
pub const MAX_PROMPT_BYTES: usize = 131_072;
pub const MAX_TITLE_BYTES: usize = 512;
pub const MAX_CURSOR_BYTES: usize = 1_024;
pub const MAX_CONTENT_BYTES: usize = 8_192;
pub const MAX_TURN_ID_BYTES: usize = 128;
pub const MAX_READ_TURNS: u8 = 5;
pub const MAX_ITEMS_PER_TURN: usize = 4;
pub const MAX_WAIT_TIMEOUT_MS: u64 = 120_000;
pub const REQUEST_ID_HEX_BYTES: usize = 32;
pub const NONCE_HEX_BYTES: usize = 64;
pub const SERVICE_KEY: &str = "legacyThreadCoordination";

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CreateRequest {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: CreateMessageType,
    pub request_id: String,
    pub nonce: String,
    pub source_thread_id: String,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

impl fmt::Debug for CreateRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("CreateRequest")
            .field("schema_version", &self.schema_version)
            .field("message_type", &self.message_type)
            .field("request_id", &self.request_id)
            .field("nonce", &"<redacted>")
            .field("source_thread_id", &self.source_thread_id)
            .field("prompt", &"<redacted>")
            .field("title", &self.title.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CreateMessageType {
    Create,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ContinueRequest {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: ContinueMessageType,
    pub request_id: String,
    pub nonce: String,
    pub source_thread_id: String,
    pub prompt: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RecoverRequest {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: RecoverMessageType,
    pub request_id: String,
    pub nonce: String,
    pub source_thread_id: String,
    pub acknowledge_unknown_outcome: bool,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct UnarchiveRequest {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: UnarchiveMessageType,
    pub request_id: String,
    pub nonce: String,
    pub source_thread_id: String,
    pub acknowledge_unarchive: bool,
}

impl fmt::Debug for UnarchiveRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("UnarchiveRequest")
            .field("schema_version", &self.schema_version)
            .field("message_type", &self.message_type)
            .field("request_id", &self.request_id)
            .field("nonce", &"<redacted>")
            .field("source_thread_id", &self.source_thread_id)
            .field("acknowledge_unarchive", &self.acknowledge_unarchive)
            .finish()
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UnarchiveMessageType {
    Unarchive,
}

impl fmt::Debug for RecoverRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RecoverRequest")
            .field("schema_version", &self.schema_version)
            .field("message_type", &self.message_type)
            .field("request_id", &self.request_id)
            .field("nonce", &"<redacted>")
            .field("source_thread_id", &self.source_thread_id)
            .field(
                "acknowledge_unknown_outcome",
                &self.acknowledge_unknown_outcome,
            )
            .finish()
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoverMessageType {
    Recover,
}

impl fmt::Debug for ContinueRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ContinueRequest")
            .field("schema_version", &self.schema_version)
            .field("message_type", &self.message_type)
            .field("request_id", &self.request_id)
            .field("nonce", &"<redacted>")
            .field("source_thread_id", &self.source_thread_id)
            .field("prompt", &"<redacted>")
            .finish()
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ContinueMessageType {
    Continue,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ReadRequest {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: ReadMessageType,
    pub request_id: String,
    pub nonce: String,
    pub source_thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    pub turn_limit: u8,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadMessageType {
    Read,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WaitRequest {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: WaitMessageType,
    pub request_id: String,
    pub nonce: String,
    pub source_thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    pub timeout_ms: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitMessageType {
    Wait,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum ClientRequest {
    Create(CreateRequest),
    Continue(ContinueRequest),
    Unarchive(UnarchiveRequest),
    Recover(RecoverRequest),
    Read(ReadRequest),
    Wait(WaitRequest),
}

impl ClientRequest {
    pub fn validate(&self) -> Result<()> {
        match self {
            Self::Create(request) => request.validate(),
            Self::Continue(request) => request.validate(),
            Self::Unarchive(request) => request.validate(),
            Self::Recover(request) => request.validate(),
            Self::Read(request) => request.validate(),
            Self::Wait(request) => request.validate(),
        }
    }

    pub fn request_id(&self) -> &str {
        match self {
            Self::Create(request) => &request.request_id,
            Self::Continue(request) => &request.request_id,
            Self::Unarchive(request) => &request.request_id,
            Self::Recover(request) => &request.request_id,
            Self::Read(request) => &request.request_id,
            Self::Wait(request) => &request.request_id,
        }
    }

    pub fn nonce(&self) -> &str {
        match self {
            Self::Create(request) => &request.nonce,
            Self::Continue(request) => &request.nonce,
            Self::Unarchive(request) => &request.nonce,
            Self::Recover(request) => &request.nonce,
            Self::Read(request) => &request.nonce,
            Self::Wait(request) => &request.nonce,
        }
    }

    pub fn source_thread_id(&self) -> &str {
        match self {
            Self::Create(request) => &request.source_thread_id,
            Self::Continue(request) => &request.source_thread_id,
            Self::Unarchive(request) => &request.source_thread_id,
            Self::Recover(request) => &request.source_thread_id,
            Self::Read(request) => &request.source_thread_id,
            Self::Wait(request) => &request.source_thread_id,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BoundContinueRequest {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: ContinueMessageType,
    pub request_id: String,
    pub nonce: String,
    pub source_thread_id: String,
    pub bound_thread_id: String,
    pub prompt: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BoundRecoveryProbeRequest {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: RecoveryProbeMessageType,
    pub request_id: String,
    pub nonce: String,
    pub source_thread_id: String,
    pub bound_thread_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BoundUnarchiveRequest {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: UnarchiveMessageType,
    pub request_id: String,
    pub nonce: String,
    pub source_thread_id: String,
    pub bound_thread_id: String,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryProbeMessageType {
    RecoveryProbe,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BoundReadRequest {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: ReadMessageType,
    pub request_id: String,
    pub nonce: String,
    pub source_thread_id: String,
    pub bound_thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    pub turn_limit: u8,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BoundWaitRequest {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: WaitMessageType,
    pub request_id: String,
    pub nonce: String,
    pub source_thread_id: String,
    pub bound_thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    pub timeout_ms: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum ElectronRequest {
    Create(CreateRequest),
    Continue(BoundContinueRequest),
    Unarchive(BoundUnarchiveRequest),
    RecoveryProbe(BoundRecoveryProbeRequest),
    Read(BoundReadRequest),
    Wait(BoundWaitRequest),
}

impl ElectronRequest {
    pub fn request_id(&self) -> &str {
        match self {
            Self::Create(request) => &request.request_id,
            Self::Continue(request) => &request.request_id,
            Self::Unarchive(request) => &request.request_id,
            Self::RecoveryProbe(request) => &request.request_id,
            Self::Read(request) => &request.request_id,
            Self::Wait(request) => &request.request_id,
        }
    }

    pub fn source_thread_id(&self) -> &str {
        match self {
            Self::Create(request) => &request.source_thread_id,
            Self::Continue(request) => &request.source_thread_id,
            Self::Unarchive(request) => &request.source_thread_id,
            Self::RecoveryProbe(request) => &request.source_thread_id,
            Self::Read(request) => &request.source_thread_id,
            Self::Wait(request) => &request.source_thread_id,
        }
    }
}

impl CreateRequest {
    pub fn validate(&self) -> Result<()> {
        validate_identity(
            self.schema_version,
            &self.request_id,
            &self.nonce,
            &self.source_thread_id,
        )?;
        if self.prompt.is_empty() || self.prompt.len() > MAX_PROMPT_BYTES {
            bail!("prompt length is outside the protocol bounds");
        }
        if self
            .title
            .as_ref()
            .is_some_and(|title| title.is_empty() || title.len() > MAX_TITLE_BYTES)
        {
            bail!("title length is outside the protocol bounds");
        }
        Ok(())
    }
}

impl ContinueRequest {
    pub fn validate(&self) -> Result<()> {
        validate_identity(
            self.schema_version,
            &self.request_id,
            &self.nonce,
            &self.source_thread_id,
        )?;
        if self.prompt.is_empty() || self.prompt.len() > MAX_PROMPT_BYTES {
            bail!("continuation prompt length is outside the protocol bounds");
        }
        Ok(())
    }
}

impl RecoverRequest {
    pub fn validate(&self) -> Result<()> {
        validate_identity(
            self.schema_version,
            &self.request_id,
            &self.nonce,
            &self.source_thread_id,
        )?;
        if !self.acknowledge_unknown_outcome {
            bail!("unknown-outcome acknowledgement is required");
        }
        Ok(())
    }
}

impl UnarchiveRequest {
    pub fn validate(&self) -> Result<()> {
        validate_identity(
            self.schema_version,
            &self.request_id,
            &self.nonce,
            &self.source_thread_id,
        )?;
        if !self.acknowledge_unarchive {
            bail!("unarchive acknowledgement is required");
        }
        Ok(())
    }
}

impl ReadRequest {
    pub fn validate(&self) -> Result<()> {
        validate_identity(
            self.schema_version,
            &self.request_id,
            &self.nonce,
            &self.source_thread_id,
        )?;
        validate_cursor(self.cursor.as_deref())?;
        if !(1..=MAX_READ_TURNS).contains(&self.turn_limit) {
            bail!("read turn limit is outside the protocol bounds");
        }
        Ok(())
    }
}

impl WaitRequest {
    pub fn validate(&self) -> Result<()> {
        validate_identity(
            self.schema_version,
            &self.request_id,
            &self.nonce,
            &self.source_thread_id,
        )?;
        validate_cursor(self.cursor.as_deref())?;
        if self.timeout_ms > MAX_WAIT_TIMEOUT_MS {
            bail!("wait timeout is outside the protocol bounds");
        }
        Ok(())
    }
}

fn validate_identity(
    schema_version: u8,
    request_id: &str,
    nonce: &str,
    source_thread_id: &str,
) -> Result<()> {
    if schema_version != SCHEMA_VERSION {
        bail!("unsupported protocol version");
    }
    if !is_lower_hex(request_id, REQUEST_ID_HEX_BYTES) || !is_lower_hex(nonce, NONCE_HEX_BYTES) {
        bail!("invalid request identity");
    }
    if !is_canonical_local_thread_id(source_thread_id) {
        bail!("invalid source task identity");
    }
    Ok(())
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CreateResult {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: CreateResultMessageType,
    pub request_id: String,
    pub reached_state: ReachedState,
    pub ok: bool,
    pub source_thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_thread_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disposition: Option<CreateDisposition>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_dispatched: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<ErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub broker_failure_stage: Option<BrokerFailureStage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dispatch_failure_stage: Option<DispatchFailureStage>,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CreateResultMessageType {
    CreateResult,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CreateDisposition {
    Created,
    Reused,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReachedState {
    NotDispatched,
    DispatchUnknown,
    ThreadConfirmed,
    TurnConfirmed,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    InvalidContext,
    BrokerUnavailable,
    Busy,
    AlreadyDispatched,
    SourceNotVisible,
    SourceNotLocal,
    ProjectUnresolved,
    DispatchUnknown,
    ThreadUnconfirmed,
    TurnUnconfirmed,
    BindingUnavailable,
    BindingUncertain,
    BindingInvalid,
    CapacityExhausted,
    ChildNotIdle,
    ContinuationPending,
    RecoveryUnavailable,
    RecoveryUnsafe,
    RecoveryCommitUnknown,
    LifecycleCommitUnknown,
    BoundThreadArchived,
    BoundThreadNotArchived,
    BoundThreadUnavailable,
    InvalidCursor,
    ResponseTooLarge,
    InternalFailure,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BrokerFailureStage {
    EndpointResolution,
    EndpointValidation,
    Connect,
    PeerAuthentication,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DispatchFailureStage {
    NativeCreateException,
    NativeCreateReceiptInvalid,
    ElectronHostException,
    ElectronBridgeTimeout,
    ElectronBridgeInvalid,
    ParentAuthenticationLost,
    LedgerCommitFailed,
    BrokerResponseUnavailable,
}

impl CreateResult {
    pub fn validate(&self) -> Result<()> {
        validate_result_identity(
            self.schema_version,
            &self.request_id,
            &self.source_thread_id,
        )?;
        if self
            .created_thread_id
            .as_deref()
            .is_some_and(|value| !is_canonical_local_thread_id(value))
            || self.created_thread_id.as_deref() == Some(self.source_thread_id.as_str())
            || self
                .created_turn_id
                .as_deref()
                .is_some_and(|value| !is_safe_turn_id(value))
        {
            bail!("invalid created identity");
        }

        let shape_is_valid = match self.reached_state {
            ReachedState::NotDispatched => {
                !self.ok
                    && self.created_thread_id.is_none()
                    && self.created_turn_id.is_none()
                    && self.disposition.is_none()
                    && self.prompt_dispatched.is_none()
                    && matches!(
                        self.error_code,
                        Some(
                            ErrorCode::InvalidContext
                                | ErrorCode::BrokerUnavailable
                                | ErrorCode::Busy
                                | ErrorCode::SourceNotVisible
                                | ErrorCode::SourceNotLocal
                                | ErrorCode::ProjectUnresolved
                                | ErrorCode::CapacityExhausted
                                | ErrorCode::InternalFailure
                        )
                    )
            }
            ReachedState::DispatchUnknown => {
                !self.ok
                    && self.created_thread_id.is_none()
                    && self.created_turn_id.is_none()
                    && self.disposition.is_none()
                    && self.prompt_dispatched.is_none()
                    && matches!(
                        self.error_code,
                        Some(
                            ErrorCode::DispatchUnknown
                                | ErrorCode::AlreadyDispatched
                                | ErrorCode::ThreadUnconfirmed
                                | ErrorCode::BindingUncertain
                        )
                    )
            }
            ReachedState::ThreadConfirmed => {
                !self.ok
                    && self.created_thread_id.is_some()
                    && self.created_turn_id.is_none()
                    && matches!(
                        self.disposition,
                        Some(CreateDisposition::Created) | Some(CreateDisposition::Reused)
                    )
                    && ((self.disposition == Some(CreateDisposition::Created)
                        && self.prompt_dispatched.is_none())
                        || (self.disposition == Some(CreateDisposition::Reused)
                            && self.prompt_dispatched == Some(false)))
                    && self.error_code == Some(ErrorCode::TurnUnconfirmed)
            }
            ReachedState::TurnConfirmed => {
                self.ok
                    && self.created_thread_id.is_some()
                    && self.created_turn_id.is_some()
                    && matches!(
                        (self.disposition, self.prompt_dispatched),
                        (Some(CreateDisposition::Created), Some(true))
                            | (Some(CreateDisposition::Reused), Some(false))
                    )
                    && self.error_code.is_none()
            }
        };
        if !shape_is_valid {
            bail!("create result state fields are inconsistent");
        }
        validate_broker_stage(self.error_code, self.broker_failure_stage)?;
        validate_dispatch_stage(
            self.reached_state,
            self.error_code,
            self.dispatch_failure_stage,
        )?;
        validate_serialized_size(self)
    }

    pub fn failure(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        reached_state: ReachedState,
        error_code: ErrorCode,
    ) -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            message_type: CreateResultMessageType::CreateResult,
            request_id: request_id.into(),
            reached_state,
            ok: false,
            source_thread_id: source_thread_id.into(),
            created_thread_id: None,
            created_turn_id: None,
            disposition: None,
            prompt_dispatched: None,
            error_code: Some(error_code),
            broker_failure_stage: None,
            dispatch_failure_stage: None,
        }
    }

    pub fn reused(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        created_thread_id: impl Into<String>,
        created_turn_id: Option<String>,
    ) -> Self {
        let turn_confirmed = created_turn_id.is_some();
        Self {
            schema_version: SCHEMA_VERSION,
            message_type: CreateResultMessageType::CreateResult,
            request_id: request_id.into(),
            reached_state: if turn_confirmed {
                ReachedState::TurnConfirmed
            } else {
                ReachedState::ThreadConfirmed
            },
            ok: turn_confirmed,
            source_thread_id: source_thread_id.into(),
            created_thread_id: Some(created_thread_id.into()),
            created_turn_id,
            disposition: Some(CreateDisposition::Reused),
            prompt_dispatched: Some(false),
            error_code: if turn_confirmed {
                None
            } else {
                Some(ErrorCode::TurnUnconfirmed)
            },
            broker_failure_stage: None,
            dispatch_failure_stage: None,
        }
    }

    pub fn broker_failure(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        stage: BrokerFailureStage,
    ) -> Self {
        let mut value = Self::failure(
            request_id,
            source_thread_id,
            ReachedState::NotDispatched,
            ErrorCode::BrokerUnavailable,
        );
        value.broker_failure_stage = Some(stage);
        value
    }

    pub fn dispatch_failure(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        stage: DispatchFailureStage,
    ) -> Self {
        let mut value = Self::failure(
            request_id,
            source_thread_id,
            ReachedState::DispatchUnknown,
            ErrorCode::DispatchUnknown,
        );
        value.dispatch_failure_stage = Some(stage);
        value
    }
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ContinueResult {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: ContinueResultMessageType,
    pub request_id: String,
    pub reached_state: ReachedState,
    pub ok: bool,
    pub source_thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_thread_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disposition: Option<ContinueDisposition>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_dispatched: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<ErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub broker_failure_stage: Option<BrokerFailureStage>,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ContinueResultMessageType {
    ContinueResult,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ContinueDisposition {
    Dispatched,
    PendingConfirmation,
}

impl ContinueResult {
    pub fn validate(&self) -> Result<()> {
        validate_result_identity(
            self.schema_version,
            &self.request_id,
            &self.source_thread_id,
        )?;
        validate_bound_thread(self.bound_thread_id.as_deref(), &self.source_thread_id)?;
        if self
            .created_turn_id
            .as_deref()
            .is_some_and(|value| !is_safe_turn_id(value))
        {
            bail!("invalid continuation turn identity");
        }
        let shape_is_valid = match self.reached_state {
            ReachedState::NotDispatched => {
                !self.ok
                    && self.created_turn_id.is_none()
                    && self.disposition.is_none()
                    && self.prompt_dispatched.is_none()
                    && matches!(
                        self.error_code,
                        Some(
                            ErrorCode::InvalidContext
                                | ErrorCode::BrokerUnavailable
                                | ErrorCode::Busy
                                | ErrorCode::BindingUnavailable
                                | ErrorCode::BindingInvalid
                                | ErrorCode::CapacityExhausted
                                | ErrorCode::ChildNotIdle
                                | ErrorCode::BoundThreadArchived
                                | ErrorCode::BoundThreadUnavailable
                                | ErrorCode::InternalFailure
                        )
                    )
            }
            ReachedState::DispatchUnknown => {
                !self.ok
                    && self.created_turn_id.is_none()
                    && self.disposition.is_none()
                    && self.prompt_dispatched.is_none()
                    && matches!(
                        self.error_code,
                        Some(
                            ErrorCode::DispatchUnknown
                                | ErrorCode::AlreadyDispatched
                                | ErrorCode::BindingUncertain
                                | ErrorCode::ResponseTooLarge
                                | ErrorCode::TurnUnconfirmed
                        )
                    )
            }
            ReachedState::ThreadConfirmed => false,
            ReachedState::TurnConfirmed => {
                self.bound_thread_id.is_some()
                    && self.created_turn_id.is_some()
                    && matches!(
                        (
                            self.ok,
                            self.disposition,
                            self.prompt_dispatched,
                            self.error_code,
                        ),
                        (
                            true,
                            Some(ContinueDisposition::Dispatched),
                            Some(true),
                            None,
                        ) | (
                            false,
                            Some(ContinueDisposition::PendingConfirmation),
                            Some(false),
                            Some(ErrorCode::ContinuationPending),
                        )
                    )
            }
        };
        if !shape_is_valid {
            bail!("continuation result state fields are inconsistent");
        }
        validate_broker_stage(self.error_code, self.broker_failure_stage)?;
        validate_serialized_size(self)
    }

    pub fn failure(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        bound_thread_id: Option<String>,
        reached_state: ReachedState,
        error_code: ErrorCode,
    ) -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            message_type: ContinueResultMessageType::ContinueResult,
            request_id: request_id.into(),
            reached_state,
            ok: false,
            source_thread_id: source_thread_id.into(),
            bound_thread_id,
            created_turn_id: None,
            disposition: None,
            prompt_dispatched: None,
            error_code: Some(error_code),
            broker_failure_stage: None,
        }
    }

    pub fn pending(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        bound_thread_id: impl Into<String>,
        confirmed_turn_id: impl Into<String>,
    ) -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            message_type: ContinueResultMessageType::ContinueResult,
            request_id: request_id.into(),
            reached_state: ReachedState::TurnConfirmed,
            ok: false,
            source_thread_id: source_thread_id.into(),
            bound_thread_id: Some(bound_thread_id.into()),
            created_turn_id: Some(confirmed_turn_id.into()),
            disposition: Some(ContinueDisposition::PendingConfirmation),
            prompt_dispatched: Some(false),
            error_code: Some(ErrorCode::ContinuationPending),
            broker_failure_stage: None,
        }
    }

    pub fn broker_failure(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        stage: BrokerFailureStage,
    ) -> Self {
        let mut value = Self::failure(
            request_id,
            source_thread_id,
            None,
            ReachedState::NotDispatched,
            ErrorCode::BrokerUnavailable,
        );
        value.broker_failure_stage = Some(stage);
        value
    }
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct UnarchiveResult {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: UnarchiveResultMessageType,
    pub request_id: String,
    pub ok: bool,
    pub source_thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_thread_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_before: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_after: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_dispatched: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<ErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub broker_failure_stage: Option<BrokerFailureStage>,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UnarchiveResultMessageType {
    UnarchiveResult,
}

impl UnarchiveResult {
    pub fn validate(&self) -> Result<()> {
        validate_result_identity(
            self.schema_version,
            &self.request_id,
            &self.source_thread_id,
        )?;
        validate_bound_thread(self.bound_thread_id.as_deref(), &self.source_thread_id)?;
        let success = self.ok
            && self.bound_thread_id.is_some()
            && self.archived_before == Some(true)
            && self.archived_after == Some(false)
            && self.prompt_dispatched == Some(false)
            && self.error_code.is_none();
        let failure = !self.ok
            && self.archived_before.is_none()
            && self.archived_after.is_none()
            && self.prompt_dispatched.is_none()
            && matches!(
                self.error_code,
                Some(
                    ErrorCode::InvalidContext
                        | ErrorCode::BrokerUnavailable
                        | ErrorCode::Busy
                        | ErrorCode::BindingUnavailable
                        | ErrorCode::BindingUncertain
                        | ErrorCode::BindingInvalid
                        | ErrorCode::BoundThreadNotArchived
                        | ErrorCode::BoundThreadUnavailable
                        | ErrorCode::LifecycleCommitUnknown
                        | ErrorCode::CapacityExhausted
                        | ErrorCode::InternalFailure
                )
            );
        if !success && !failure {
            bail!("unarchive result state fields are inconsistent");
        }
        validate_broker_stage(self.error_code, self.broker_failure_stage)?;
        validate_serialized_size(self)
    }

    pub fn failure(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        bound_thread_id: Option<String>,
        error_code: ErrorCode,
    ) -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            message_type: UnarchiveResultMessageType::UnarchiveResult,
            request_id: request_id.into(),
            ok: false,
            source_thread_id: source_thread_id.into(),
            bound_thread_id,
            archived_before: None,
            archived_after: None,
            prompt_dispatched: None,
            error_code: Some(error_code),
            broker_failure_stage: None,
        }
    }

    pub fn success(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        bound_thread_id: impl Into<String>,
    ) -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            message_type: UnarchiveResultMessageType::UnarchiveResult,
            request_id: request_id.into(),
            ok: true,
            source_thread_id: source_thread_id.into(),
            bound_thread_id: Some(bound_thread_id.into()),
            archived_before: Some(true),
            archived_after: Some(false),
            prompt_dispatched: Some(false),
            error_code: None,
            broker_failure_stage: None,
        }
    }

    pub fn broker_failure(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        stage: BrokerFailureStage,
    ) -> Self {
        let mut value = Self::failure(
            request_id,
            source_thread_id,
            None,
            ErrorCode::BrokerUnavailable,
        );
        value.broker_failure_stage = Some(stage);
        value
    }
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RecoverResult {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: RecoverResultMessageType,
    pub request_id: String,
    pub ok: bool,
    pub source_thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audit_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uncertain_request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_turn_status: Option<TerminalTurnStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disposition: Option<RecoverDisposition>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outcome_unknown: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_dispatched: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<ErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unsafe_reason: Option<RecoveryUnsafeReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub broker_failure_stage: Option<BrokerFailureStage>,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoverResultMessageType {
    RecoverResult,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoverDisposition {
    Recovered,
    Reconciled,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryUnsafeReason {
    ContinuationNotUncertain,
    ContinuationStateChanged,
    RequestAlreadyDispatched,
    BrokerParentIdentityUnavailable,
    RequesterIdentityUnavailable,
    GenerationNotExclusive,
    LegacyJournalChronologyUnavailable,
    LegacyJournalNotOlder,
    OriginGenerationStillActive,
    ObservationChanged,
}

impl RecoverResult {
    pub fn validate(&self) -> Result<()> {
        validate_result_identity(
            self.schema_version,
            &self.request_id,
            &self.source_thread_id,
        )?;
        let success = self.ok
            && self
                .audit_id
                .as_deref()
                .is_some_and(|value| is_lower_hex(value, 64))
            && self
                .uncertain_request_id
                .as_deref()
                .is_some_and(|value| is_lower_hex(value, REQUEST_ID_HEX_BYTES))
            && self
                .observed_turn_id
                .as_deref()
                .is_some_and(is_safe_turn_id)
            && self.observed_turn_status.is_some()
            && self.disposition.is_some()
            && self.outcome_unknown == Some(true)
            && self.prompt_dispatched == Some(false)
            && self.error_code.is_none()
            && self.unsafe_reason.is_none();
        let failure = !self.ok
            && self.audit_id.is_none()
            && self.uncertain_request_id.is_none()
            && self.observed_turn_id.is_none()
            && self.observed_turn_status.is_none()
            && self.disposition.is_none()
            && self.outcome_unknown.is_none()
            && self.prompt_dispatched.is_none()
            && match self.error_code {
                Some(ErrorCode::RecoveryUnsafe) => self.unsafe_reason.is_some(),
                Some(_) => self.unsafe_reason.is_none(),
                None => false,
            }
            && matches!(
                self.error_code,
                Some(
                    ErrorCode::InvalidContext
                        | ErrorCode::BrokerUnavailable
                        | ErrorCode::Busy
                        | ErrorCode::BindingUnavailable
                        | ErrorCode::BindingUncertain
                        | ErrorCode::BindingInvalid
                        | ErrorCode::BoundThreadArchived
                        | ErrorCode::BoundThreadUnavailable
                        | ErrorCode::ChildNotIdle
                        | ErrorCode::RecoveryUnavailable
                        | ErrorCode::RecoveryUnsafe
                        | ErrorCode::RecoveryCommitUnknown
                        | ErrorCode::CapacityExhausted
                        | ErrorCode::InternalFailure
                )
            );
        if !success && !failure {
            bail!("recovery result state fields are inconsistent");
        }
        validate_broker_stage(self.error_code, self.broker_failure_stage)?;
        validate_serialized_size(self)
    }

    pub fn failure(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        error_code: ErrorCode,
    ) -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            message_type: RecoverResultMessageType::RecoverResult,
            request_id: request_id.into(),
            ok: false,
            source_thread_id: source_thread_id.into(),
            audit_id: None,
            uncertain_request_id: None,
            observed_turn_id: None,
            observed_turn_status: None,
            disposition: None,
            outcome_unknown: None,
            prompt_dispatched: None,
            error_code: Some(error_code),
            unsafe_reason: None,
            broker_failure_stage: None,
        }
    }

    pub fn unsafe_failure(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        unsafe_reason: RecoveryUnsafeReason,
    ) -> Self {
        let mut value = Self::failure(request_id, source_thread_id, ErrorCode::RecoveryUnsafe);
        value.unsafe_reason = Some(unsafe_reason);
        value
    }

    pub fn success(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        audit_id: impl Into<String>,
        uncertain_request_id: impl Into<String>,
        observed_turn_id: impl Into<String>,
        observed_turn_status: TerminalTurnStatus,
        disposition: RecoverDisposition,
    ) -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            message_type: RecoverResultMessageType::RecoverResult,
            request_id: request_id.into(),
            ok: true,
            source_thread_id: source_thread_id.into(),
            audit_id: Some(audit_id.into()),
            uncertain_request_id: Some(uncertain_request_id.into()),
            observed_turn_id: Some(observed_turn_id.into()),
            observed_turn_status: Some(observed_turn_status),
            disposition: Some(disposition),
            outcome_unknown: Some(true),
            prompt_dispatched: Some(false),
            error_code: None,
            unsafe_reason: None,
            broker_failure_stage: None,
        }
    }

    pub fn broker_failure(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        stage: BrokerFailureStage,
    ) -> Self {
        let mut value = Self::failure(request_id, source_thread_id, ErrorCode::BrokerUnavailable);
        value.broker_failure_stage = Some(stage);
        value
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RecoveryProbeResult {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: RecoveryProbeResultMessageType,
    pub request_id: String,
    pub ok: bool,
    pub source_thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_thread_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_turn_status: Option<TerminalTurnStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_non_empty_final: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<ErrorCode>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryProbeResultMessageType {
    RecoveryProbeResult,
}

impl RecoveryProbeResult {
    pub fn validate(&self) -> Result<()> {
        validate_result_identity(
            self.schema_version,
            &self.request_id,
            &self.source_thread_id,
        )?;
        validate_bound_thread(self.bound_thread_id.as_deref(), &self.source_thread_id)?;
        let success = self.ok
            && self.bound_thread_id.is_some()
            && self
                .observed_turn_id
                .as_deref()
                .is_some_and(is_safe_turn_id)
            && self.observed_turn_status.is_some()
            && self.has_non_empty_final.is_some()
            && (self.observed_turn_status != Some(TerminalTurnStatus::Completed)
                || self.has_non_empty_final == Some(true))
            && self.error_code.is_none();
        let failure = !self.ok
            && self.observed_turn_id.is_none()
            && self.observed_turn_status.is_none()
            && self.has_non_empty_final.is_none()
            && matches!(
                self.error_code,
                Some(
                    ErrorCode::InvalidContext
                        | ErrorCode::BindingInvalid
                        | ErrorCode::BoundThreadArchived
                        | ErrorCode::BoundThreadUnavailable
                        | ErrorCode::ChildNotIdle
                )
            );
        if !success && !failure {
            bail!("recovery probe result state fields are inconsistent");
        }
        validate_serialized_size(self)
    }
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BoundedText {
    pub text: String,
    pub truncated: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectedItemKind {
    UserMessage,
    AgentMessage,
    Plan,
    Reasoning,
    Tool,
    Other,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectedItem {
    pub kind: ProjectedItemKind,
    pub content: BoundedText,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectedTurnStatus {
    InProgress,
    Completed,
    Failed,
    Interrupted,
    Other,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectedTurn {
    pub id: String,
    pub status: ProjectedTurnStatus,
    pub items: Vec<ProjectedItem>,
    pub truncated: bool,
}

impl ProjectedTurn {
    fn validate(&self) -> Result<()> {
        if !is_safe_turn_id(&self.id) || self.items.len() > MAX_ITEMS_PER_TURN {
            bail!("projected turn is outside the protocol bounds");
        }
        for item in &self.items {
            if item.content.text.len() > MAX_CONTENT_BYTES {
                bail!("projected item exceeds the content bound");
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ReadResult {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: ReadResultMessageType,
    pub request_id: String,
    pub ok: bool,
    pub source_thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_thread_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    pub turns: Vec<ProjectedTurn>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<ErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub broker_failure_stage: Option<BrokerFailureStage>,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadResultMessageType {
    ReadResult,
}

impl ReadResult {
    pub fn validate(&self) -> Result<()> {
        validate_result_identity(
            self.schema_version,
            &self.request_id,
            &self.source_thread_id,
        )?;
        validate_bound_thread(self.bound_thread_id.as_deref(), &self.source_thread_id)?;
        validate_cursor(self.cursor.as_deref())?;
        if self.turns.len() > MAX_READ_TURNS as usize {
            bail!("read result exceeds the turn bound");
        }
        for turn in &self.turns {
            turn.validate()?;
        }
        if self.ok {
            if self.bound_thread_id.is_none() || self.error_code.is_some() {
                bail!("successful read result is inconsistent");
            }
        } else if !self.turns.is_empty()
            || self.cursor.is_some()
            || self.truncated
            || !self.error_code.is_some_and(is_parent_pull_read_error)
        {
            bail!("failed read result contains untrusted content");
        }
        validate_broker_stage(self.error_code, self.broker_failure_stage)?;
        validate_serialized_size(self)
    }

    pub fn failure(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        bound_thread_id: Option<String>,
        error_code: ErrorCode,
    ) -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            message_type: ReadResultMessageType::ReadResult,
            request_id: request_id.into(),
            ok: false,
            source_thread_id: source_thread_id.into(),
            bound_thread_id,
            cursor: None,
            turns: Vec::new(),
            truncated: false,
            error_code: Some(error_code),
            broker_failure_stage: None,
        }
    }

    pub fn broker_failure(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        stage: BrokerFailureStage,
    ) -> Self {
        let mut value = Self::failure(
            request_id,
            source_thread_id,
            None,
            ErrorCode::BrokerUnavailable,
        );
        value.broker_failure_stage = Some(stage);
        value
    }
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitWakeReason {
    TurnCompleted,
    NeedsAttention,
    Other,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectedThreadStatus {
    Active,
    Idle,
    NotLoaded,
    SystemError,
    Other,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalTurnStatus {
    Completed,
    Failed,
    Interrupted,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct WaitResult {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: WaitResultMessageType,
    pub request_id: String,
    pub ok: bool,
    pub source_thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_thread_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    pub timed_out: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wake_reason: Option<WaitWakeReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_status: Option<ProjectedThreadStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_assistant_text: Option<BoundedText>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_turn_status: Option<TerminalTurnStatus>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<ErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub broker_failure_stage: Option<BrokerFailureStage>,
}

#[derive(Clone, Copy, Debug, Deserialize, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitResultMessageType {
    WaitResult,
}

impl WaitResult {
    pub fn validate(&self) -> Result<()> {
        validate_result_identity(
            self.schema_version,
            &self.request_id,
            &self.source_thread_id,
        )?;
        validate_bound_thread(self.bound_thread_id.as_deref(), &self.source_thread_id)?;
        validate_cursor(self.cursor.as_deref())?;
        if self
            .latest_assistant_text
            .as_ref()
            .is_some_and(|value| value.text.len() > MAX_CONTENT_BYTES)
        {
            bail!("wait assistant text exceeds the content bound");
        }
        if self
            .terminal_turn_id
            .as_deref()
            .is_some_and(|value| !is_safe_turn_id(value))
            || self.terminal_turn_id.is_some() != self.terminal_turn_status.is_some()
        {
            bail!("wait terminal turn evidence is inconsistent");
        }
        if self.ok {
            if self.bound_thread_id.is_none() || self.error_code.is_some() {
                bail!("successful wait result is inconsistent");
            }
        } else if self.cursor.is_some()
            || self.timed_out
            || self.wake_reason.is_some()
            || self.thread_status.is_some()
            || self.latest_assistant_text.is_some()
            || self.terminal_turn_id.is_some()
            || self.terminal_turn_status.is_some()
            || self.truncated
            || !self.error_code.is_some_and(is_parent_pull_read_error)
        {
            bail!("failed wait result contains untrusted content");
        }
        validate_broker_stage(self.error_code, self.broker_failure_stage)?;
        validate_serialized_size(self)
    }

    pub fn failure(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        bound_thread_id: Option<String>,
        error_code: ErrorCode,
    ) -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            message_type: WaitResultMessageType::WaitResult,
            request_id: request_id.into(),
            ok: false,
            source_thread_id: source_thread_id.into(),
            bound_thread_id,
            cursor: None,
            timed_out: false,
            wake_reason: None,
            thread_status: None,
            latest_assistant_text: None,
            terminal_turn_id: None,
            terminal_turn_status: None,
            truncated: false,
            error_code: Some(error_code),
            broker_failure_stage: None,
        }
    }

    pub fn broker_failure(
        request_id: impl Into<String>,
        source_thread_id: impl Into<String>,
        stage: BrokerFailureStage,
    ) -> Self {
        let mut value = Self::failure(
            request_id,
            source_thread_id,
            None,
            ErrorCode::BrokerUnavailable,
        );
        value.broker_failure_stage = Some(stage);
        value
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum BridgeResult {
    Create(CreateResult),
    Continue(ContinueResult),
    Unarchive(UnarchiveResult),
    RecoveryProbe(RecoveryProbeResult),
    Read(ReadResult),
    Wait(WaitResult),
}

impl BridgeResult {
    pub fn validate(&self) -> Result<()> {
        match self {
            Self::Create(result) => result.validate(),
            Self::Continue(result) => result.validate(),
            Self::Unarchive(result) => result.validate(),
            Self::RecoveryProbe(result) => result.validate(),
            Self::Read(result) => result.validate(),
            Self::Wait(result) => result.validate(),
        }
    }

    pub fn request_id(&self) -> &str {
        match self {
            Self::Create(result) => &result.request_id,
            Self::Continue(result) => &result.request_id,
            Self::Unarchive(result) => &result.request_id,
            Self::RecoveryProbe(result) => &result.request_id,
            Self::Read(result) => &result.request_id,
            Self::Wait(result) => &result.request_id,
        }
    }

    pub fn source_thread_id(&self) -> &str {
        match self {
            Self::Create(result) => &result.source_thread_id,
            Self::Continue(result) => &result.source_thread_id,
            Self::Unarchive(result) => &result.source_thread_id,
            Self::RecoveryProbe(result) => &result.source_thread_id,
            Self::Read(result) => &result.source_thread_id,
            Self::Wait(result) => &result.source_thread_id,
        }
    }
}

fn validate_result_identity(schema_version: u8, request_id: &str, source: &str) -> Result<()> {
    if schema_version != SCHEMA_VERSION
        || !is_lower_hex(request_id, REQUEST_ID_HEX_BYTES)
        || !is_canonical_local_thread_id(source)
    {
        bail!("invalid result envelope");
    }
    Ok(())
}

fn validate_bound_thread(bound: Option<&str>, source: &str) -> Result<()> {
    if bound.is_some_and(|value| !is_canonical_local_thread_id(value) || value == source) {
        bail!("invalid bound task identity");
    }
    Ok(())
}

fn is_parent_pull_read_error(error: ErrorCode) -> bool {
    matches!(
        error,
        ErrorCode::InvalidContext
            | ErrorCode::BrokerUnavailable
            | ErrorCode::Busy
            | ErrorCode::AlreadyDispatched
            | ErrorCode::BindingUnavailable
            | ErrorCode::BindingUncertain
            | ErrorCode::BindingInvalid
            | ErrorCode::BoundThreadArchived
            | ErrorCode::BoundThreadUnavailable
            | ErrorCode::InvalidCursor
            | ErrorCode::ResponseTooLarge
            | ErrorCode::InternalFailure
    )
}

fn validate_broker_stage(
    error_code: Option<ErrorCode>,
    stage: Option<BrokerFailureStage>,
) -> Result<()> {
    if stage.is_some() && error_code != Some(ErrorCode::BrokerUnavailable) {
        bail!("broker failure stage is inconsistent");
    }
    Ok(())
}

fn validate_dispatch_stage(
    reached_state: ReachedState,
    error_code: Option<ErrorCode>,
    stage: Option<DispatchFailureStage>,
) -> Result<()> {
    if stage.is_some()
        && (reached_state != ReachedState::DispatchUnknown
            || error_code != Some(ErrorCode::DispatchUnknown))
    {
        bail!("dispatch failure stage is inconsistent");
    }
    Ok(())
}

fn validate_serialized_size<T: Serialize>(value: &T) -> Result<()> {
    let payload = serde_json::to_vec(value).context("failed to size protocol result")?;
    if payload.is_empty() || payload.len() > MAX_FRAME_BYTES {
        bail!("protocol result exceeds the total frame bound");
    }
    Ok(())
}

pub fn random_lower_hex(byte_count: usize) -> Result<String> {
    let mut bytes = vec![0_u8; byte_count];
    getrandom::fill(&mut bytes).context("secure random source is unavailable")?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub fn launch_nonce_hash(nonce: &str) -> String {
    Sha256::digest(nonce.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub fn is_canonical_local_thread_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'),
        })
}

pub fn is_safe_turn_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_TURN_ID_BYTES
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b':' | b'.'))
}

pub fn validate_cursor(value: Option<&str>) -> Result<()> {
    if value.is_some_and(|cursor| {
        cursor.is_empty() || cursor.len() > MAX_CURSOR_BYTES || cursor.chars().any(char::is_control)
    }) {
        bail!("cursor is outside the protocol bounds");
    }
    Ok(())
}

fn is_lower_hex(value: &str, bytes: usize) -> bool {
    value.len() == bytes
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BrokerReady {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: BrokerReadyMessageType,
    pub broker_pid: u32,
    pub broker_start_ticks: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BrokerReadyMessageType {
    BrokerReady,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ElectronBind {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: ElectronBindMessageType,
    pub electron_pid: u32,
    pub electron_start_ticks: u64,
    pub launch_nonce: String,
}

impl fmt::Debug for ElectronBind {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ElectronBind")
            .field("schema_version", &self.schema_version)
            .field("message_type", &self.message_type)
            .field("electron_pid", &self.electron_pid)
            .field("electron_start_ticks", &self.electron_start_ticks)
            .field("launch_nonce", &"<redacted>")
            .finish()
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ElectronBindMessageType {
    ElectronBind,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BindConfirmed {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: BindConfirmedMessageType,
    pub launch_nonce_hash: String,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BindConfirmedMessageType {
    BindConfirmed,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct HelperAuthenticated {
    pub schema_version: u8,
    #[serde(rename = "type")]
    pub message_type: HelperAuthenticatedMessageType,
    pub broker_pid: u32,
    pub broker_start_ticks: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HelperAuthenticatedMessageType {
    HelperAuthenticated,
}

pub async fn read_frame<R, T>(reader: &mut R) -> Result<Option<T>>
where
    R: AsyncRead + Unpin,
    T: DeserializeOwned,
{
    let mut prefix = [0_u8; 4];
    match reader.read(&mut prefix[..1]).await {
        Ok(0) => return Ok(None),
        Ok(1) => {}
        Ok(_) => unreachable!("one-byte prefix read returned more than one byte"),
        Err(error) => return Err(error).context("failed to read frame prefix"),
    }
    reader
        .read_exact(&mut prefix[1..])
        .await
        .context("truncated protocol frame prefix")?;
    let length = u32::from_be_bytes(prefix) as usize;
    if length == 0 || length > MAX_FRAME_BYTES {
        bail!("frame length is outside the protocol bounds");
    }
    let mut payload = vec![0_u8; length];
    reader
        .read_exact(&mut payload)
        .await
        .context("truncated protocol frame")?;
    let text = std::str::from_utf8(&payload).context("protocol frame is not UTF-8")?;
    serde_json::from_str(text)
        .context("protocol frame is not the expected strict JSON object")
        .map(Some)
}

pub async fn write_frame<W, T>(writer: &mut W, value: &T) -> Result<()>
where
    W: AsyncWrite + Unpin,
    T: Serialize,
{
    let payload = serde_json::to_vec(value).context("failed to serialize protocol frame")?;
    if payload.is_empty() || payload.len() > MAX_FRAME_BYTES {
        bail!("serialized frame exceeds the protocol bounds");
    }
    writer
        .write_all(&(payload.len() as u32).to_be_bytes())
        .await
        .context("failed to write frame prefix")?;
    writer
        .write_all(&payload)
        .await
        .context("failed to write frame payload")?;
    writer
        .flush()
        .await
        .context("failed to flush protocol frame")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SOURCE: &str = "00dc7289-3600-7000-8000-000000000001";
    const CHILD: &str = "00dc7289-3600-7000-8000-000000000002";
    const REQUEST: &str = "0123456789abcdef0123456789abcdef";

    // One well-formed value per test process, shared by requests and expectations.
    fn fixture_nonce() -> String {
        static VALUE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        VALUE.get_or_init(|| random_lower_hex(32).unwrap()).clone()
    }

    fn create_request() -> CreateRequest {
        CreateRequest {
            schema_version: SCHEMA_VERSION,
            message_type: CreateMessageType::Create,
            request_id: REQUEST.to_string(),
            nonce: fixture_nonce(),
            source_thread_id: SOURCE.to_string(),
            prompt: "secret sentinel prompt".to_string(),
            title: Some("secret sentinel title".to_string()),
        }
    }

    #[tokio::test]
    async fn framing_round_trips_all_closed_request_shapes() {
        for request in [
            ClientRequest::Create(create_request()),
            ClientRequest::Continue(ContinueRequest {
                schema_version: SCHEMA_VERSION,
                message_type: ContinueMessageType::Continue,
                request_id: REQUEST.to_string(),
                nonce: fixture_nonce(),
                source_thread_id: SOURCE.to_string(),
                prompt: "secret continuation prompt".to_string(),
            }),
            ClientRequest::Read(ReadRequest {
                schema_version: SCHEMA_VERSION,
                message_type: ReadMessageType::Read,
                request_id: REQUEST.to_string(),
                nonce: fixture_nonce(),
                source_thread_id: SOURCE.to_string(),
                cursor: Some("2:3".to_string()),
                turn_limit: MAX_READ_TURNS,
            }),
            ClientRequest::Wait(WaitRequest {
                schema_version: SCHEMA_VERSION,
                message_type: WaitMessageType::Wait,
                request_id: REQUEST.to_string(),
                nonce: fixture_nonce(),
                source_thread_id: SOURCE.to_string(),
                cursor: None,
                timeout_ms: MAX_WAIT_TIMEOUT_MS,
            }),
        ] {
            let mut bytes = Vec::new();
            write_frame(&mut bytes, &request).await.unwrap();
            let decoded: ClientRequest = read_frame(&mut bytes.as_slice()).await.unwrap().unwrap();
            decoded.validate().unwrap();
        }
    }

    #[tokio::test]
    async fn framing_rejects_zero_oversize_truncated_and_unknown_fields() {
        let zero = 0_u32.to_be_bytes().to_vec();
        assert!(read_frame::<_, ClientRequest>(&mut zero.as_slice())
            .await
            .is_err());

        let oversize = ((MAX_FRAME_BYTES + 1) as u32).to_be_bytes().to_vec();
        assert!(read_frame::<_, ClientRequest>(&mut oversize.as_slice())
            .await
            .is_err());

        let mut truncated = 10_u32.to_be_bytes().to_vec();
        truncated.extend_from_slice(b"{}");
        assert!(read_frame::<_, ClientRequest>(&mut truncated.as_slice())
            .await
            .is_err());

        let mut value = serde_json::to_value(create_request()).unwrap();
        value
            .as_object_mut()
            .unwrap()
            .insert("method".to_string(), json!("anything"));
        let payload = serde_json::to_vec(&value).unwrap();
        let mut frame = (payload.len() as u32).to_be_bytes().to_vec();
        frame.extend(payload);
        assert!(read_frame::<_, ClientRequest>(&mut frame.as_slice())
            .await
            .is_err());
    }

    #[test]
    fn request_validation_rejects_targets_versions_and_bounds() {
        let mut create = create_request();
        create.schema_version = 1;
        assert!(create.validate().is_err());
        create = create_request();
        create.prompt = "x".repeat(MAX_PROMPT_BYTES + 1);
        assert!(create.validate().is_err());

        let oversized_continue = ContinueRequest {
            schema_version: SCHEMA_VERSION,
            message_type: ContinueMessageType::Continue,
            request_id: REQUEST.to_string(),
            nonce: fixture_nonce(),
            source_thread_id: SOURCE.to_string(),
            prompt: "x".repeat(MAX_PROMPT_BYTES + 1),
        };
        assert!(oversized_continue.validate().is_err());

        let read = ReadRequest {
            schema_version: SCHEMA_VERSION,
            message_type: ReadMessageType::Read,
            request_id: REQUEST.to_string(),
            nonce: fixture_nonce(),
            source_thread_id: SOURCE.to_string(),
            cursor: None,
            turn_limit: MAX_READ_TURNS + 1,
        };
        assert!(read.validate().is_err());

        let wait = WaitRequest {
            schema_version: SCHEMA_VERSION,
            message_type: WaitMessageType::Wait,
            request_id: REQUEST.to_string(),
            nonce: fixture_nonce(),
            source_thread_id: SOURCE.to_string(),
            cursor: Some("x".repeat(MAX_CURSOR_BYTES + 1)),
            timeout_ms: MAX_WAIT_TIMEOUT_MS + 1,
        };
        assert!(wait.validate().is_err());
    }

    #[test]
    fn create_result_distinguishes_created_reused_and_unknown_prompt_state() {
        let created = CreateResult {
            schema_version: SCHEMA_VERSION,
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
        };
        created.validate().unwrap();

        let reused = CreateResult::reused(REQUEST, SOURCE, CHILD, Some("turn-1".to_string()));
        reused.validate().unwrap();
        assert_eq!(reused.prompt_dispatched, Some(false));

        let mut thread_confirmed = created;
        thread_confirmed.reached_state = ReachedState::ThreadConfirmed;
        thread_confirmed.ok = false;
        thread_confirmed.created_turn_id = None;
        thread_confirmed.prompt_dispatched = None;
        thread_confirmed.error_code = Some(ErrorCode::TurnUnconfirmed);
        thread_confirmed.validate().unwrap();
    }

    #[test]
    fn continuation_result_distinguishes_dispatch_from_pending_confirmation() {
        let dispatched = ContinueResult {
            schema_version: SCHEMA_VERSION,
            message_type: ContinueResultMessageType::ContinueResult,
            request_id: REQUEST.to_string(),
            reached_state: ReachedState::TurnConfirmed,
            ok: true,
            source_thread_id: SOURCE.to_string(),
            bound_thread_id: Some(CHILD.to_string()),
            created_turn_id: Some("turn-2".to_string()),
            disposition: Some(ContinueDisposition::Dispatched),
            prompt_dispatched: Some(true),
            error_code: None,
            broker_failure_stage: None,
        };
        dispatched.validate().unwrap();

        let pending = ContinueResult::pending(REQUEST, SOURCE, CHILD, "turn-2");
        pending.validate().unwrap();
        assert_eq!(pending.prompt_dispatched, Some(false));

        let mut invalid = dispatched;
        invalid.created_turn_id = Some("turn-1".to_string());
        invalid.prompt_dispatched = Some(false);
        assert!(invalid.validate().is_err());
    }

    #[test]
    fn read_and_wait_results_enforce_per_string_and_total_bounds() {
        let turn = ProjectedTurn {
            id: "turn-1".to_string(),
            status: ProjectedTurnStatus::Completed,
            items: vec![ProjectedItem {
                kind: ProjectedItemKind::AgentMessage,
                content: BoundedText {
                    text: "x".repeat(MAX_CONTENT_BYTES),
                    truncated: true,
                },
            }],
            truncated: true,
        };
        let read = ReadResult {
            schema_version: SCHEMA_VERSION,
            message_type: ReadResultMessageType::ReadResult,
            request_id: REQUEST.to_string(),
            ok: true,
            source_thread_id: SOURCE.to_string(),
            bound_thread_id: Some(CHILD.to_string()),
            cursor: Some("3:4".to_string()),
            turns: vec![turn],
            truncated: true,
            error_code: None,
            broker_failure_stage: None,
        };
        read.validate().unwrap();

        let wait = WaitResult {
            schema_version: SCHEMA_VERSION,
            message_type: WaitResultMessageType::WaitResult,
            request_id: REQUEST.to_string(),
            ok: true,
            source_thread_id: SOURCE.to_string(),
            bound_thread_id: Some(CHILD.to_string()),
            cursor: Some("3:5".to_string()),
            timed_out: false,
            wake_reason: Some(WaitWakeReason::TurnCompleted),
            thread_status: Some(ProjectedThreadStatus::Idle),
            latest_assistant_text: Some(BoundedText {
                text: "y".repeat(MAX_CONTENT_BYTES),
                truncated: true,
            }),
            terminal_turn_id: Some("turn-1".to_string()),
            terminal_turn_status: Some(TerminalTurnStatus::Completed),
            truncated: true,
            error_code: None,
            broker_failure_stage: None,
        };
        wait.validate().unwrap();

        let mut too_large = read;
        too_large.turns[0].items[0].content.text.push('x');
        assert!(too_large.validate().is_err());
    }
}
