use crate::legacy_thread_identity::{
    authenticate_broker_peer_fd, authenticate_helper_peer_fd, capture_broker_parent,
    ensure_bound_parent_live, journal_predates_current_generation,
    verify_exclusive_legacy_generation, AuthenticatedTopology,
};
use crate::legacy_thread_ledger::{
    ContinuationOrigin, ContinueReserveOutcome, LedgerFailure, LegacyThreadLedger,
    RecoveryCertifyOutcome, RecoveryObservation, RecoveryPersistOutcome, RecoveryPrepareOutcome,
    ReserveOutcome,
};
use crate::legacy_thread_protocol::{
    launch_nonce_hash, random_lower_hex, read_frame, write_frame, BindConfirmed,
    BindConfirmedMessageType, BoundContinueRequest, BoundReadRequest, BoundRecoveryProbeRequest,
    BoundUnarchiveRequest, BoundWaitRequest, BridgeResult, BrokerFailureStage, BrokerReady,
    BrokerReadyMessageType, ClientRequest, ContinueMessageType, ContinueRequest, ContinueResult,
    CreateMessageType, CreateRequest, CreateResult, DispatchFailureStage, ElectronBind,
    ElectronRequest, ErrorCode, HelperAuthenticated, HelperAuthenticatedMessageType,
    ProjectedTurnStatus, ReachedState, ReadMessageType, ReadRequest, ReadResult,
    RecoverDisposition, RecoverMessageType, RecoverRequest, RecoverResult,
    RecoveryProbeMessageType, RecoveryUnsafeReason, TerminalTurnStatus, UnarchiveMessageType,
    UnarchiveRequest, UnarchiveResult, WaitMessageType, WaitRequest, WaitResult,
    MAX_WAIT_TIMEOUT_MS, NONCE_HEX_BYTES, REQUEST_ID_HEX_BYTES, SCHEMA_VERSION, SERVICE_KEY,
};
use anyhow::{bail, Context, Result};
use std::{
    collections::{HashMap, HashSet},
    env, fs,
    os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd},
    os::unix::{
        ffi::OsStrExt,
        fs::{FileTypeExt, MetadataExt, PermissionsExt},
    },
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{
    net::{UnixListener, UnixStream},
    sync::{mpsc, Mutex as AsyncMutex, Notify, Semaphore},
    task::JoinSet,
    time::{sleep, timeout, Instant},
};

const SOCKET_NAME: &str = "legacy-thread-parent-pull-v2.sock";
const UNIX_PATH_MAX_BYTES: usize = 107;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const CONTROL_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(20);
const CREATE_DISPATCH_TIMEOUT: Duration = Duration::from_secs(30);
const READ_DISPATCH_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_END_TO_END_TIMEOUT: Duration = Duration::from_secs(125);
const RESPONSE_MARGIN: Duration = Duration::from_secs(5);
const ELECTRON_WAIT_MARGIN: Duration = Duration::from_secs(2);
const PARENT_POLL_INTERVAL: Duration = Duration::from_millis(250);
const STALE_ENDPOINT_PROBE_TIMEOUT: Duration = Duration::from_millis(150);
const MAX_REPLAY_IDENTITIES: usize = 4_096;
const CONTROL_CHANNEL_CAPACITY: usize = 4;
const MAX_AUTHENTICATING_CLIENTS: usize = 4;
const PEER_AUTHENTICATION_ATTEMPTS: usize = 3;
const PEER_AUTHENTICATION_RETRY_DELAY: Duration = Duration::from_millis(25);
const CREATE_LEDGER_ACQUIRE_ATTEMPTS: usize = 10;
const CREATE_LEDGER_ACQUIRE_RETRY_DELAY: Duration = Duration::from_millis(25);
const WAIT_DISPATCH_SLICE_MS: u64 = 500;
const WAIT_TRANSIENT_UNAVAILABLE_RETRIES: usize = 2;

pub async fn bootstrap_legacy_thread(
    source_thread_id: String,
    prompt: String,
    title: Option<String>,
) -> CreateResult {
    let request_id = match random_lower_hex(REQUEST_ID_HEX_BYTES / 2) {
        Ok(value) => value,
        Err(_) => {
            return CreateResult::failure(
                "0".repeat(REQUEST_ID_HEX_BYTES),
                source_thread_id,
                ReachedState::NotDispatched,
                ErrorCode::InternalFailure,
            );
        }
    };
    let request = CreateRequest {
        schema_version: SCHEMA_VERSION,
        message_type: CreateMessageType::Create,
        request_id: request_id.clone(),
        nonce: match random_lower_hex(NONCE_HEX_BYTES / 2) {
            Ok(value) => value,
            Err(_) => {
                return CreateResult::failure(
                    request_id,
                    source_thread_id,
                    ReachedState::NotDispatched,
                    ErrorCode::InternalFailure,
                );
            }
        },
        source_thread_id: source_thread_id.clone(),
        prompt,
        title,
    };
    if request.validate().is_err() {
        return CreateResult::failure(
            request_id,
            source_thread_id,
            ReachedState::NotDispatched,
            ErrorCode::InvalidContext,
        );
    }

    let envelope = ClientRequest::Create(request.clone());
    match call_broker::<CreateResult>(&envelope, Duration::from_secs(35)).await {
        Ok(result)
            if result.validate().is_ok()
                && result.request_id == request.request_id
                && result.source_thread_id == request.source_thread_id =>
        {
            result
        }
        Err(CallFailure::BeforeDispatch(stage)) => {
            CreateResult::broker_failure(request_id, source_thread_id, stage)
        }
        Ok(_) => CreateResult::dispatch_failure(
            request_id,
            source_thread_id,
            DispatchFailureStage::ElectronBridgeInvalid,
        ),
        Err(CallFailure::AfterDispatch) => CreateResult::dispatch_failure(
            request_id,
            source_thread_id,
            DispatchFailureStage::BrokerResponseUnavailable,
        ),
    }
}

pub async fn read_legacy_thread(
    source_thread_id: String,
    cursor: Option<String>,
    turn_limit: u8,
) -> ReadResult {
    let (request_id, nonce) = match request_identity() {
        Ok(identity) => identity,
        Err(_) => {
            return ReadResult::failure(
                "0".repeat(REQUEST_ID_HEX_BYTES),
                source_thread_id,
                None,
                ErrorCode::InternalFailure,
            )
        }
    };
    let request = ReadRequest {
        schema_version: SCHEMA_VERSION,
        message_type: ReadMessageType::Read,
        request_id: request_id.clone(),
        nonce,
        source_thread_id: source_thread_id.clone(),
        cursor,
        turn_limit,
    };
    if request.validate().is_err() {
        return ReadResult::failure(
            request_id,
            source_thread_id,
            None,
            ErrorCode::InvalidContext,
        );
    }
    let envelope = ClientRequest::Read(request.clone());
    match call_broker::<ReadResult>(&envelope, Duration::from_secs(35)).await {
        Ok(result)
            if result.validate().is_ok()
                && result.request_id == request.request_id
                && result.source_thread_id == request.source_thread_id =>
        {
            result
        }
        Err(CallFailure::BeforeDispatch(stage)) => {
            ReadResult::broker_failure(request_id, source_thread_id, stage)
        }
        _ => ReadResult::failure(
            request_id,
            source_thread_id,
            None,
            ErrorCode::BrokerUnavailable,
        ),
    }
}

pub async fn continue_legacy_thread(source_thread_id: String, prompt: String) -> ContinueResult {
    let (request_id, nonce) = match request_identity() {
        Ok(identity) => identity,
        Err(_) => {
            return ContinueResult::failure(
                "0".repeat(REQUEST_ID_HEX_BYTES),
                source_thread_id,
                None,
                ReachedState::NotDispatched,
                ErrorCode::InternalFailure,
            )
        }
    };
    let request = ContinueRequest {
        schema_version: SCHEMA_VERSION,
        message_type: ContinueMessageType::Continue,
        request_id: request_id.clone(),
        nonce,
        source_thread_id: source_thread_id.clone(),
        prompt,
    };
    if request.validate().is_err() {
        return ContinueResult::failure(
            request_id,
            source_thread_id,
            None,
            ReachedState::NotDispatched,
            ErrorCode::InvalidContext,
        );
    }
    let envelope = ClientRequest::Continue(request.clone());
    match call_broker::<ContinueResult>(&envelope, Duration::from_secs(35)).await {
        Ok(result)
            if result.validate().is_ok()
                && result.request_id == request.request_id
                && result.source_thread_id == request.source_thread_id =>
        {
            result
        }
        Err(CallFailure::BeforeDispatch(stage)) => {
            ContinueResult::broker_failure(request_id, source_thread_id, stage)
        }
        _ => ContinueResult::failure(
            request_id,
            source_thread_id,
            None,
            ReachedState::DispatchUnknown,
            ErrorCode::DispatchUnknown,
        ),
    }
}

pub async fn unarchive_legacy_thread(
    source_thread_id: String,
    acknowledge_unarchive: bool,
) -> UnarchiveResult {
    let (request_id, nonce) = match request_identity() {
        Ok(identity) => identity,
        Err(_) => {
            return UnarchiveResult::failure(
                "0".repeat(REQUEST_ID_HEX_BYTES),
                source_thread_id,
                None,
                ErrorCode::InternalFailure,
            )
        }
    };
    let request = UnarchiveRequest {
        schema_version: SCHEMA_VERSION,
        message_type: UnarchiveMessageType::Unarchive,
        request_id: request_id.clone(),
        nonce,
        source_thread_id: source_thread_id.clone(),
        acknowledge_unarchive,
    };
    if request.validate().is_err() {
        return UnarchiveResult::failure(
            request_id,
            source_thread_id,
            None,
            ErrorCode::InvalidContext,
        );
    }
    let envelope = ClientRequest::Unarchive(request.clone());
    match call_broker::<UnarchiveResult>(&envelope, Duration::from_secs(35)).await {
        Ok(result)
            if result.validate().is_ok()
                && result.request_id == request.request_id
                && result.source_thread_id == request.source_thread_id =>
        {
            result
        }
        Err(CallFailure::BeforeDispatch(stage)) => {
            UnarchiveResult::broker_failure(request_id, source_thread_id, stage)
        }
        _ => UnarchiveResult::failure(
            request_id,
            source_thread_id,
            None,
            ErrorCode::LifecycleCommitUnknown,
        ),
    }
}

pub async fn recover_legacy_thread(
    source_thread_id: String,
    acknowledge_unknown_outcome: bool,
) -> RecoverResult {
    let (request_id, nonce) = match request_identity() {
        Ok(identity) => identity,
        Err(_) => {
            return RecoverResult::failure(
                "0".repeat(REQUEST_ID_HEX_BYTES),
                source_thread_id,
                ErrorCode::InternalFailure,
            )
        }
    };
    let request = RecoverRequest {
        schema_version: SCHEMA_VERSION,
        message_type: RecoverMessageType::Recover,
        request_id: request_id.clone(),
        nonce,
        source_thread_id: source_thread_id.clone(),
        acknowledge_unknown_outcome,
    };
    if request.validate().is_err() {
        return RecoverResult::failure(request_id, source_thread_id, ErrorCode::InvalidContext);
    }
    let envelope = ClientRequest::Recover(request.clone());
    match call_broker::<RecoverResult>(&envelope, Duration::from_secs(35)).await {
        Ok(result)
            if result.validate().is_ok()
                && result.request_id == request.request_id
                && result.source_thread_id == request.source_thread_id =>
        {
            result
        }
        Err(CallFailure::BeforeDispatch(stage)) => {
            RecoverResult::broker_failure(request_id, source_thread_id, stage)
        }
        _ => RecoverResult::failure(
            request_id,
            source_thread_id,
            ErrorCode::RecoveryCommitUnknown,
        ),
    }
}

pub async fn wait_legacy_thread(
    source_thread_id: String,
    cursor: Option<String>,
    timeout_ms: u64,
) -> WaitResult {
    let (request_id, nonce) = match request_identity() {
        Ok(identity) => identity,
        Err(_) => {
            return WaitResult::failure(
                "0".repeat(REQUEST_ID_HEX_BYTES),
                source_thread_id,
                None,
                ErrorCode::InternalFailure,
            )
        }
    };
    let request = WaitRequest {
        schema_version: SCHEMA_VERSION,
        message_type: WaitMessageType::Wait,
        request_id: request_id.clone(),
        nonce,
        source_thread_id: source_thread_id.clone(),
        cursor,
        timeout_ms,
    };
    if request.validate().is_err() {
        return WaitResult::failure(
            request_id,
            source_thread_id,
            None,
            ErrorCode::InvalidContext,
        );
    }
    let envelope = ClientRequest::Wait(request.clone());
    let total_timeout = Duration::from_millis(timeout_ms).saturating_add(RESPONSE_MARGIN);
    match call_broker::<WaitResult>(&envelope, total_timeout.min(MAX_END_TO_END_TIMEOUT)).await {
        Ok(result)
            if result.validate().is_ok()
                && result.request_id == request.request_id
                && result.source_thread_id == request.source_thread_id =>
        {
            result
        }
        Err(CallFailure::BeforeDispatch(stage)) => {
            WaitResult::broker_failure(request_id, source_thread_id, stage)
        }
        _ => WaitResult::failure(
            request_id,
            source_thread_id,
            None,
            ErrorCode::BrokerUnavailable,
        ),
    }
}

fn request_identity() -> Result<(String, String)> {
    Ok((
        random_lower_hex(REQUEST_ID_HEX_BYTES / 2)?,
        random_lower_hex(NONCE_HEX_BYTES / 2)?,
    ))
}

enum CallFailure {
    BeforeDispatch(BrokerFailureStage),
    AfterDispatch,
}

async fn call_broker<T>(
    request: &ClientRequest,
    total_timeout: Duration,
) -> std::result::Result<T, CallFailure>
where
    T: serde::de::DeserializeOwned,
{
    let started = Instant::now();
    let deadline = started + total_timeout;
    let handshake_deadline = (started + HANDSHAKE_TIMEOUT).min(deadline);
    let endpoint = endpoint_path()
        .map_err(|_| CallFailure::BeforeDispatch(BrokerFailureStage::EndpointResolution))?;
    validate_socket_for_connect(&endpoint)
        .map_err(|_| CallFailure::BeforeDispatch(BrokerFailureStage::EndpointValidation))?;
    let mut stream = timeout(
        remaining(handshake_deadline).unwrap_or_default(),
        UnixStream::connect(&endpoint),
    )
    .await
    .map_err(|_| CallFailure::BeforeDispatch(BrokerFailureStage::Connect))?
    .map_err(|_| CallFailure::BeforeDispatch(BrokerFailureStage::Connect))?;
    let topology = authenticate_broker_async(&stream, handshake_deadline)
        .await
        .map_err(|_| CallFailure::BeforeDispatch(BrokerFailureStage::PeerAuthentication))?;
    let authenticated = timeout(
        remaining(handshake_deadline).unwrap_or_default(),
        read_frame::<_, HelperAuthenticated>(&mut stream),
    )
    .await
    .map_err(|_| CallFailure::BeforeDispatch(BrokerFailureStage::PeerAuthentication))?
    .map_err(|_| CallFailure::BeforeDispatch(BrokerFailureStage::PeerAuthentication))?
    .ok_or(CallFailure::BeforeDispatch(
        BrokerFailureStage::PeerAuthentication,
    ))?;
    if authenticated.schema_version != SCHEMA_VERSION
        || authenticated.message_type != HelperAuthenticatedMessageType::HelperAuthenticated
        || authenticated.broker_pid != topology.broker_pid
        || authenticated.broker_start_ticks != topology.broker_start_ticks
    {
        return Err(CallFailure::BeforeDispatch(
            BrokerFailureStage::PeerAuthentication,
        ));
    }
    timeout(
        remaining(deadline).map_err(|_| CallFailure::AfterDispatch)?,
        write_frame(&mut stream, request),
    )
    .await
    .map_err(|_| CallFailure::AfterDispatch)?
    .map_err(|_| CallFailure::AfterDispatch)?;
    let result = timeout(
        remaining(deadline).map_err(|_| CallFailure::AfterDispatch)?,
        read_frame::<_, T>(&mut stream),
    )
    .await
    .map_err(|_| CallFailure::AfterDispatch)?
    .map_err(|_| CallFailure::AfterDispatch)?
    .ok_or(CallFailure::AfterDispatch)?;
    ensure_bound_parent_live(&topology).map_err(|_| CallFailure::AfterDispatch)?;
    Ok(result)
}

pub async fn run_legacy_thread_broker() -> Result<()> {
    // This mode is a dedicated child process, so a process-wide restrictive
    // umask cannot affect Electron or the ordinary MCP server.
    unsafe {
        libc::umask(0o077);
    }
    let parent = capture_broker_parent()?;
    let protected_endpoint = ProtectedEndpoint::bind(endpoint_path()?).await?;

    let control = ControlRuntime::start();
    let mut stdout = tokio::io::stdout();
    let ready = BrokerReady {
        schema_version: SCHEMA_VERSION,
        message_type: BrokerReadyMessageType::BrokerReady,
        broker_pid: std::process::id(),
        broker_start_ticks: current_start_ticks()?,
    };
    let control_deadline = Instant::now() + CONTROL_HANDSHAKE_TIMEOUT;
    timeout(
        remaining(control_deadline)?,
        write_frame(&mut stdout, &ready),
    )
    .await
    .context("broker_ready write timed out")??;
    let bind_value = timeout(remaining(control_deadline)?, control.recv())
        .await
        .context("electron_bind timed out")??
        .ok_or_else(|| anyhow::anyhow!("control pipe closed before electron_bind"))?;
    let bind: ElectronBind = serde_json::from_value(bind_value)
        .context("electron_bind did not match the strict protocol")?;
    validate_electron_bind(&bind, &parent)?;
    let confirmed = BindConfirmed {
        schema_version: SCHEMA_VERSION,
        message_type: BindConfirmedMessageType::BindConfirmed,
        launch_nonce_hash: launch_nonce_hash(&bind.launch_nonce),
    };
    timeout(
        remaining(control_deadline)?,
        write_frame(&mut stdout, &confirmed),
    )
    .await
    .context("bind_confirmed write timed out")??;

    let state = Arc::new(BrokerState {
        electron_pid: parent.electron_pid,
        electron_start_ticks: parent.electron_start_ticks,
        parent,
        control_receiver: control.receiver,
        control_writer: AsyncMutex::new(stdout),
        control_alive: Arc::clone(&control.alive),
        control_closed: Arc::clone(&control.closed),
        dispatch_gate: AsyncMutex::new(()),
        source_gates: Mutex::new(HashMap::new()),
        auth_gate: Arc::new(Semaphore::new(MAX_AUTHENTICATING_CLIENTS)),
        replay: Mutex::new(ReplayLedger::default()),
    });
    let mut clients = JoinSet::new();
    loop {
        tokio::select! {
            accepted = protected_endpoint.listener.accept() => {
                let (stream, _) = accepted.context("legacy broker accept failed")?;
                let Ok(permit) = Arc::clone(&state.auth_gate).try_acquire_owned() else {
                    drop(stream);
                    continue;
                };
                let state = Arc::clone(&state);
                clients.spawn(async move {
                    let _permit = permit;
                    let _ = timeout(MAX_END_TO_END_TIMEOUT, handle_client(stream, state)).await;
                });
            }
            _ = control.closed.notified() => break,
            _ = sleep(PARENT_POLL_INTERVAL) => {
                if !control.alive.load(Ordering::Acquire)
                    || ensure_bound_parent_live(&state.parent).is_err()
                {
                    break;
                }
            }
            Some(_) = clients.join_next(), if !clients.is_empty() => {}
        }
    }
    clients.abort_all();
    while clients.join_next().await.is_some() {}
    drop(state);
    drop(protected_endpoint);
    Ok(())
}

struct BrokerState {
    electron_pid: u32,
    electron_start_ticks: u64,
    parent: AuthenticatedTopology,
    control_receiver: Arc<AsyncMutex<mpsc::Receiver<serde_json::Value>>>,
    control_writer: AsyncMutex<tokio::io::Stdout>,
    control_alive: Arc<AtomicBool>,
    control_closed: Arc<Notify>,
    dispatch_gate: AsyncMutex<()>,
    source_gates: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    auth_gate: Arc<Semaphore>,
    replay: Mutex<ReplayLedger>,
}

async fn handle_client(mut stream: UnixStream, state: Arc<BrokerState>) -> Result<()> {
    let handshake_deadline = Instant::now() + HANDSHAKE_TIMEOUT;
    let topology = authenticate_helper_async(
        &stream,
        state.electron_pid,
        state.electron_start_ticks,
        handshake_deadline,
    )
    .await?;
    let authenticated = HelperAuthenticated {
        schema_version: SCHEMA_VERSION,
        message_type: HelperAuthenticatedMessageType::HelperAuthenticated,
        broker_pid: topology.broker_pid,
        broker_start_ticks: topology.broker_start_ticks,
    };
    timeout(
        remaining(handshake_deadline)?,
        write_frame(&mut stream, &authenticated),
    )
    .await
    .context("helper authentication acknowledgement timed out")??;
    let request = timeout(
        remaining(handshake_deadline)?,
        read_frame::<_, ClientRequest>(&mut stream),
    )
    .await
    .context("client request timed out")??
    .ok_or_else(|| anyhow::anyhow!("client closed before a request"))?;
    request.validate()?;

    let replay_outcome = {
        let mut replay = state
            .replay
            .lock()
            .map_err(|_| anyhow::anyhow!("broker replay ledger is unavailable"))?;
        replay.observe(&request)
    };
    if let Err(code) = replay_outcome {
        return write_safe_failure(&mut stream, &request, code).await;
    }
    let source_gate = {
        let mut gates = state
            .source_gates
            .lock()
            .map_err(|_| anyhow::anyhow!("broker source gate registry is unavailable"))?;
        if let Some(gate) = gates.get(request.source_thread_id()) {
            Some(Arc::clone(gate))
        } else if gates.len() >= MAX_REPLAY_IDENTITIES {
            None
        } else {
            let gate = Arc::new(AsyncMutex::new(()));
            gates.insert(request.source_thread_id().to_string(), Arc::clone(&gate));
            Some(gate)
        }
    };
    let Some(source_gate) = source_gate else {
        return write_safe_failure(&mut stream, &request, ErrorCode::Busy).await;
    };
    let Ok(_source_guard) = source_gate.try_lock() else {
        return write_safe_failure(&mut stream, &request, ErrorCode::Busy).await;
    };
    match request {
        ClientRequest::Create(request) => {
            handle_create(&mut stream, &state, &topology, request).await
        }
        ClientRequest::Continue(request) => {
            handle_continue(&mut stream, &state, &topology, request).await
        }
        ClientRequest::Unarchive(request) => {
            handle_unarchive(&mut stream, &state, &topology, request).await
        }
        ClientRequest::Recover(request) => {
            handle_recover(&mut stream, &state, &topology, request).await
        }
        ClientRequest::Read(request) => handle_read(&mut stream, &state, &topology, request).await,
        ClientRequest::Wait(request) => handle_wait(&mut stream, &state, &topology, request).await,
    }
}

async fn handle_unarchive(
    stream: &mut UnixStream,
    state: &BrokerState,
    topology: &AuthenticatedTopology,
    request: UnarchiveRequest,
) -> Result<()> {
    if !request.acknowledge_unarchive {
        return write_frame(
            stream,
            &UnarchiveResult::failure(
                request.request_id,
                request.source_thread_id,
                None,
                ErrorCode::InvalidContext,
            ),
        )
        .await;
    }
    let binding = match resolve_binding(&request.source_thread_id) {
        Ok(binding) => binding,
        Err(error_code) => {
            return write_frame(
                stream,
                &UnarchiveResult::failure(
                    request.request_id,
                    request.source_thread_id,
                    None,
                    error_code,
                ),
            )
            .await;
        }
    };
    let child = binding.child_thread_id;
    let electron_request = ElectronRequest::Unarchive(BoundUnarchiveRequest {
        schema_version: request.schema_version,
        message_type: request.message_type,
        request_id: request.request_id.clone(),
        nonce: request.nonce,
        source_thread_id: request.source_thread_id.clone(),
        bound_thread_id: child.clone(),
    });
    let result = match dispatch_to_electron(state, &electron_request).await {
        Ok(BridgeResult::Unarchive(result))
            if ensure_bound_parent_live(&state.parent).is_ok()
                && ensure_bound_parent_live(topology).is_ok() =>
        {
            result
        }
        _ => UnarchiveResult::failure(
            request.request_id,
            request.source_thread_id,
            Some(child),
            ErrorCode::LifecycleCommitUnknown,
        ),
    };
    write_frame(stream, &result).await
}

async fn handle_recover(
    stream: &mut UnixStream,
    state: &BrokerState,
    topology: &AuthenticatedTopology,
    request: RecoverRequest,
) -> Result<()> {
    if !request.acknowledge_unknown_outcome {
        return write_frame(
            stream,
            &RecoverResult::failure(
                request.request_id,
                request.source_thread_id,
                ErrorCode::InvalidContext,
            ),
        )
        .await;
    }
    let mut ledger = match LegacyThreadLedger::open_from_environment() {
        Ok(value) => value,
        Err(failure) => {
            return write_frame(
                stream,
                &RecoverResult::failure(
                    request.request_id,
                    request.source_thread_id,
                    map_ledger_failure(failure),
                ),
            )
            .await
        }
    };
    let binding = match ledger.resolve_bound(&request.source_thread_id) {
        Ok(value) => value,
        Err(failure) => {
            return write_frame(
                stream,
                &RecoverResult::failure(
                    request.request_id,
                    request.source_thread_id,
                    map_ledger_failure(failure),
                ),
            )
            .await
        }
    };
    let prepared = match ledger.prepare_uncertain_recovery(&request.source_thread_id) {
        Ok(value) => value,
        Err(failure) => {
            if failure == LedgerFailure::BindingUncertain {
                return write_recovery_unsafe(
                    stream,
                    &request,
                    RecoveryUnsafeReason::ContinuationNotUncertain,
                )
                .await;
            }
            return write_frame(
                stream,
                &RecoverResult::failure(
                    request.request_id,
                    request.source_thread_id,
                    recovery_error_for_ledger(failure),
                ),
            )
            .await;
        }
    };
    if let RecoveryPrepareOutcome::Existing(audit) = prepared {
        let result = match ledger.certify_recovery_audit(&request.source_thread_id, &audit.audit_id)
        {
            Ok((RecoveryCertifyOutcome::Certified, certified)) => RecoverResult::success(
                request.request_id,
                request.source_thread_id,
                certified.audit_id,
                certified.uncertain_request_id,
                certified.observed_turn_id,
                certified.observed_turn_status,
                RecoverDisposition::Reconciled,
            ),
            _ => RecoverResult::failure(
                request.request_id,
                request.source_thread_id,
                ErrorCode::RecoveryCommitUnknown,
            ),
        };
        return write_frame(stream, &result).await;
    }
    let RecoveryPrepareOutcome::Active(candidate) = prepared else {
        unreachable!("existing recovery returned above")
    };
    if ensure_bound_parent_live(&state.parent).is_err() {
        return write_recovery_unsafe(
            stream,
            &request,
            RecoveryUnsafeReason::BrokerParentIdentityUnavailable,
        )
        .await;
    }
    if ensure_bound_parent_live(topology).is_err() {
        return write_recovery_unsafe(
            stream,
            &request,
            RecoveryUnsafeReason::RequesterIdentityUnavailable,
        )
        .await;
    }
    if verify_exclusive_legacy_generation(&state.parent).is_err() {
        return write_recovery_unsafe(
            stream,
            &request,
            RecoveryUnsafeReason::GenerationNotExclusive,
        )
        .await;
    }
    if candidate.legacy_v1 {
        match journal_predates_current_generation(
            &state.parent,
            candidate.journal_modified_unix_seconds,
            candidate.journal_modified_nanoseconds,
        ) {
            Ok(true) => {}
            Ok(false) => {
                return write_recovery_unsafe(
                    stream,
                    &request,
                    RecoveryUnsafeReason::LegacyJournalNotOlder,
                )
                .await
            }
            Err(_) => {
                return write_recovery_unsafe(
                    stream,
                    &request,
                    RecoveryUnsafeReason::LegacyJournalChronologyUnavailable,
                )
                .await
            }
        }
    }
    if candidate.origin.as_ref().is_some_and(|origin| {
        let same_boot = origin.boot_id == state.parent.boot_id;
        let same_electron = origin.electron_pid == state.parent.electron_pid
            && origin.electron_start_ticks == state.parent.electron_start_ticks
            && origin.electron_executable_dev == state.parent.electron_executable_dev
            && origin.electron_executable_ino == state.parent.electron_executable_ino;
        let same_broker = origin.broker_pid == state.parent.broker_pid
            && origin.broker_start_ticks == state.parent.broker_start_ticks
            && origin.broker_executable_dev == state.parent.broker_executable_dev
            && origin.broker_executable_ino == state.parent.broker_executable_ino;
        same_boot && (same_electron || same_broker)
    }) {
        return write_recovery_unsafe(
            stream,
            &request,
            RecoveryUnsafeReason::OriginGenerationStillActive,
        )
        .await;
    }
    let first = match recovery_probe(
        state,
        topology,
        &request.source_thread_id,
        &binding.child_thread_id,
    )
    .await
    {
        Ok(value) => value,
        Err(error_code) => {
            return write_frame(
                stream,
                &RecoverResult::failure(request.request_id, request.source_thread_id, error_code),
            )
            .await
        }
    };
    tokio::task::yield_now().await;
    let second = match recovery_probe(
        state,
        topology,
        &request.source_thread_id,
        &binding.child_thread_id,
    )
    .await
    {
        Ok(value) => value,
        Err(error_code) => {
            return write_frame(
                stream,
                &RecoverResult::failure(request.request_id, request.source_thread_id, error_code),
            )
            .await
        }
    };
    if first != second {
        return write_recovery_unsafe(stream, &request, RecoveryUnsafeReason::ObservationChanged)
            .await;
    }
    if ensure_bound_parent_live(&state.parent).is_err() {
        return write_recovery_unsafe(
            stream,
            &request,
            RecoveryUnsafeReason::BrokerParentIdentityUnavailable,
        )
        .await;
    }
    if ensure_bound_parent_live(topology).is_err() {
        return write_recovery_unsafe(
            stream,
            &request,
            RecoveryUnsafeReason::RequesterIdentityUnavailable,
        )
        .await;
    }
    if verify_exclusive_legacy_generation(&state.parent).is_err() {
        return write_recovery_unsafe(
            stream,
            &request,
            RecoveryUnsafeReason::GenerationNotExclusive,
        )
        .await;
    }
    let origin = continuation_origin(&state.parent);
    let (persisted, audit) = match ledger.begin_uncertain_recovery(
        &request.source_thread_id,
        &candidate.uncertain_request_id,
        &first,
        &origin,
    ) {
        Ok(value) => value,
        Err(failure) => {
            if failure == LedgerFailure::BindingUncertain {
                return write_recovery_unsafe(
                    stream,
                    &request,
                    RecoveryUnsafeReason::ContinuationStateChanged,
                )
                .await;
            }
            return write_frame(
                stream,
                &RecoverResult::failure(
                    request.request_id,
                    request.source_thread_id,
                    recovery_error_for_ledger(failure),
                ),
            )
            .await;
        }
    };
    if persisted != RecoveryPersistOutcome::PendingDurable {
        return write_frame(
            stream,
            &RecoverResult::failure(
                request.request_id,
                request.source_thread_id,
                ErrorCode::RecoveryCommitUnknown,
            ),
        )
        .await;
    }
    let result = match ledger.certify_recovery_audit(&request.source_thread_id, &audit.audit_id) {
        Ok((RecoveryCertifyOutcome::Certified, certified)) => RecoverResult::success(
            request.request_id,
            request.source_thread_id,
            certified.audit_id,
            certified.uncertain_request_id,
            certified.observed_turn_id,
            certified.observed_turn_status,
            RecoverDisposition::Recovered,
        ),
        _ => RecoverResult::failure(
            request.request_id,
            request.source_thread_id,
            ErrorCode::RecoveryCommitUnknown,
        ),
    };
    write_frame(stream, &result).await
}

fn continuation_origin(topology: &AuthenticatedTopology) -> ContinuationOrigin {
    ContinuationOrigin {
        electron_pid: topology.electron_pid,
        electron_start_ticks: topology.electron_start_ticks,
        electron_executable_dev: topology.electron_executable_dev,
        electron_executable_ino: topology.electron_executable_ino,
        broker_pid: topology.broker_pid,
        broker_start_ticks: topology.broker_start_ticks,
        broker_executable_dev: topology.broker_executable_dev,
        broker_executable_ino: topology.broker_executable_ino,
        boot_id: topology.boot_id.clone(),
    }
}

async fn write_recovery_unsafe(
    stream: &mut UnixStream,
    request: &RecoverRequest,
    reason: RecoveryUnsafeReason,
) -> Result<()> {
    write_frame(
        stream,
        &RecoverResult::unsafe_failure(
            request.request_id.clone(),
            request.source_thread_id.clone(),
            reason,
        ),
    )
    .await
}

async fn recovery_probe(
    state: &BrokerState,
    topology: &AuthenticatedTopology,
    source_thread_id: &str,
    bound_thread_id: &str,
) -> std::result::Result<RecoveryObservation, ErrorCode> {
    let (request_id, nonce) = request_identity().map_err(|_| ErrorCode::InternalFailure)?;
    let request = ElectronRequest::RecoveryProbe(BoundRecoveryProbeRequest {
        schema_version: SCHEMA_VERSION,
        message_type: RecoveryProbeMessageType::RecoveryProbe,
        request_id,
        nonce,
        source_thread_id: source_thread_id.to_string(),
        bound_thread_id: bound_thread_id.to_string(),
    });
    let result = match dispatch_to_electron(state, &request).await {
        Ok(BridgeResult::RecoveryProbe(value))
            if ensure_bound_parent_live(&state.parent).is_ok()
                && ensure_bound_parent_live(topology).is_ok() =>
        {
            value
        }
        _ => return Err(ErrorCode::BoundThreadUnavailable),
    };
    if !result.ok {
        return Err(result
            .error_code
            .unwrap_or(ErrorCode::BoundThreadUnavailable));
    }
    if result.bound_thread_id.as_deref() != Some(bound_thread_id) {
        return Err(ErrorCode::BindingInvalid);
    }
    Ok(RecoveryObservation {
        turn_id: result
            .observed_turn_id
            .ok_or(ErrorCode::BoundThreadUnavailable)?,
        status: result
            .observed_turn_status
            .ok_or(ErrorCode::BoundThreadUnavailable)?,
        has_non_empty_final: result
            .has_non_empty_final
            .ok_or(ErrorCode::BoundThreadUnavailable)?,
    })
}

fn recovery_error_for_ledger(failure: LedgerFailure) -> ErrorCode {
    match failure {
        LedgerFailure::Busy => ErrorCode::Busy,
        LedgerFailure::BindingUnavailable => ErrorCode::RecoveryUnavailable,
        LedgerFailure::BindingUncertain => ErrorCode::InternalFailure,
        LedgerFailure::CapacityExhausted => ErrorCode::CapacityExhausted,
        LedgerFailure::Invalid => ErrorCode::InternalFailure,
    }
}

async fn handle_continue(
    stream: &mut UnixStream,
    state: &BrokerState,
    topology: &AuthenticatedTopology,
    request: ContinueRequest,
) -> Result<()> {
    let mut ledger = match LegacyThreadLedger::open_from_environment() {
        Ok(ledger) => ledger,
        Err(failure) => {
            let error_code = map_ledger_failure(failure);
            return write_frame(
                stream,
                &ContinueResult::failure(
                    request.request_id,
                    request.source_thread_id,
                    None,
                    if error_code == ErrorCode::BindingUncertain {
                        ReachedState::DispatchUnknown
                    } else {
                        ReachedState::NotDispatched
                    },
                    error_code,
                ),
            )
            .await;
        }
    };
    let binding = match ledger.resolve_bound(&request.source_thread_id) {
        Ok(binding) => binding,
        Err(failure) => {
            let error_code = map_ledger_failure(failure);
            return write_frame(
                stream,
                &ContinueResult::failure(
                    request.request_id,
                    request.source_thread_id,
                    None,
                    if error_code == ErrorCode::BindingUncertain {
                        ReachedState::DispatchUnknown
                    } else {
                        ReachedState::NotDispatched
                    },
                    error_code,
                ),
            )
            .await;
        }
    };
    let origin = continuation_origin(&state.parent);
    match ledger.reserve_continue(&request.source_thread_id, &request.request_id, &origin) {
        Ok(ContinueReserveOutcome::Pending(turn_id)) => {
            return write_frame(
                stream,
                &ContinueResult::pending(
                    request.request_id,
                    request.source_thread_id,
                    binding.child_thread_id,
                    turn_id,
                ),
            )
            .await;
        }
        Ok(ContinueReserveOutcome::Blocked) => {
            return write_frame(
                stream,
                &ContinueResult::failure(
                    request.request_id,
                    request.source_thread_id,
                    Some(binding.child_thread_id),
                    ReachedState::DispatchUnknown,
                    ErrorCode::BindingUncertain,
                ),
            )
            .await;
        }
        Ok(ContinueReserveOutcome::Reserved) => {}
        Err(failure) => {
            return write_frame(
                stream,
                &ContinueResult::failure(
                    request.request_id,
                    request.source_thread_id,
                    Some(binding.child_thread_id),
                    ReachedState::NotDispatched,
                    map_ledger_failure(failure),
                ),
            )
            .await;
        }
    }

    let electron_request = ElectronRequest::Continue(BoundContinueRequest {
        schema_version: request.schema_version,
        message_type: request.message_type,
        request_id: request.request_id.clone(),
        nonce: request.nonce,
        source_thread_id: request.source_thread_id.clone(),
        bound_thread_id: binding.child_thread_id.clone(),
        prompt: request.prompt,
    });
    let dispatched = dispatch_to_electron(state, &electron_request).await;
    let authenticated = ensure_bound_parent_live(&state.parent).is_ok()
        && ensure_bound_parent_live(topology).is_ok();
    let result = match dispatched {
        Ok(BridgeResult::Continue(result)) if authenticated => result,
        _ => {
            let _ = ledger.mark_continue_uncertain(&request.source_thread_id);
            return write_frame(
                stream,
                &ContinueResult::failure(
                    request.request_id,
                    request.source_thread_id,
                    Some(binding.child_thread_id),
                    ReachedState::DispatchUnknown,
                    ErrorCode::DispatchUnknown,
                ),
            )
            .await;
        }
    };
    if ledger
        .record_continue_result(&request.source_thread_id, &result)
        .is_err()
    {
        let _ = ledger.mark_continue_uncertain(&request.source_thread_id);
        return write_frame(
            stream,
            &ContinueResult::failure(
                request.request_id,
                request.source_thread_id,
                Some(binding.child_thread_id),
                ReachedState::DispatchUnknown,
                ErrorCode::DispatchUnknown,
            ),
        )
        .await;
    }
    write_frame(stream, &result).await
}

async fn handle_create(
    stream: &mut UnixStream,
    state: &BrokerState,
    topology: &AuthenticatedTopology,
    request: CreateRequest,
) -> Result<()> {
    let mut ledger = match open_create_ledger().await {
        Ok(ledger) => ledger,
        Err(failure) => {
            return write_frame(stream, &create_failure_for_ledger(&request, failure)).await
        }
    };
    match ledger.reserve_create(&request.source_thread_id, &request.request_id) {
        Ok(ReserveOutcome::Reused(binding)) => {
            return write_frame(
                stream,
                &CreateResult::reused(
                    request.request_id,
                    request.source_thread_id,
                    binding.child_thread_id,
                    binding.created_turn_id,
                ),
            )
            .await;
        }
        Ok(ReserveOutcome::Uncertain) => {
            return write_frame(
                stream,
                &CreateResult::failure(
                    request.request_id,
                    request.source_thread_id,
                    ReachedState::DispatchUnknown,
                    ErrorCode::BindingUncertain,
                ),
            )
            .await;
        }
        Ok(ReserveOutcome::Reserved) => {}
        Err(failure) => {
            return write_frame(stream, &create_failure_for_ledger(&request, failure)).await;
        }
    }

    let electron_request = ElectronRequest::Create(request.clone());
    let dispatched = dispatch_to_electron(state, &electron_request).await;
    let authenticated = ensure_bound_parent_live(&state.parent).is_ok()
        && ensure_bound_parent_live(topology).is_ok();
    let result = match dispatched {
        Ok(BridgeResult::Create(result)) if authenticated => result,
        Ok(BridgeResult::Create(_)) => {
            let _ = ledger.mark_uncertain(&request.source_thread_id);
            return write_frame(
                stream,
                &CreateResult::dispatch_failure(
                    request.request_id,
                    request.source_thread_id,
                    DispatchFailureStage::ParentAuthenticationLost,
                ),
            )
            .await;
        }
        Ok(_) => {
            let _ = ledger.mark_uncertain(&request.source_thread_id);
            return write_frame(
                stream,
                &CreateResult::dispatch_failure(
                    request.request_id,
                    request.source_thread_id,
                    DispatchFailureStage::ElectronBridgeInvalid,
                ),
            )
            .await;
        }
        Err(ElectronDispatchFailure::Timeout) => {
            let _ = ledger.mark_uncertain(&request.source_thread_id);
            return write_frame(
                stream,
                &CreateResult::dispatch_failure(
                    request.request_id,
                    request.source_thread_id,
                    DispatchFailureStage::ElectronBridgeTimeout,
                ),
            )
            .await;
        }
        Err(ElectronDispatchFailure::Invalid) => {
            let _ = ledger.mark_uncertain(&request.source_thread_id);
            return write_frame(
                stream,
                &CreateResult::dispatch_failure(
                    request.request_id,
                    request.source_thread_id,
                    DispatchFailureStage::ElectronBridgeInvalid,
                ),
            )
            .await;
        }
    };
    if ledger
        .record_create_result(&request.source_thread_id, &result)
        .is_err()
    {
        let _ = ledger.mark_uncertain(&request.source_thread_id);
        return write_frame(
            stream,
            &CreateResult::dispatch_failure(
                request.request_id,
                request.source_thread_id,
                DispatchFailureStage::LedgerCommitFailed,
            ),
        )
        .await;
    }
    write_frame(stream, &result).await
}

async fn open_create_ledger() -> std::result::Result<LegacyThreadLedger, LedgerFailure> {
    for attempt in 0..CREATE_LEDGER_ACQUIRE_ATTEMPTS {
        match LegacyThreadLedger::open_from_environment() {
            Err(LedgerFailure::Busy) if attempt + 1 < CREATE_LEDGER_ACQUIRE_ATTEMPTS => {
                sleep(CREATE_LEDGER_ACQUIRE_RETRY_DELAY).await;
            }
            result => return result,
        }
    }
    Err(LedgerFailure::Busy)
}

async fn handle_read(
    stream: &mut UnixStream,
    state: &BrokerState,
    topology: &AuthenticatedTopology,
    request: ReadRequest,
) -> Result<()> {
    let binding = match resolve_binding(&request.source_thread_id) {
        Ok(binding) => binding,
        Err(error_code) => {
            return write_frame(
                stream,
                &ReadResult::failure(
                    request.request_id,
                    request.source_thread_id,
                    None,
                    error_code,
                ),
            )
            .await;
        }
    };
    let child = binding.child_thread_id;
    let electron_request = ElectronRequest::Read(BoundReadRequest {
        schema_version: request.schema_version,
        message_type: request.message_type,
        request_id: request.request_id.clone(),
        nonce: request.nonce,
        source_thread_id: request.source_thread_id.clone(),
        bound_thread_id: child.clone(),
        cursor: request.cursor,
        turn_limit: request.turn_limit,
    });
    let result = match dispatch_to_electron(state, &electron_request).await {
        Ok(BridgeResult::Read(result))
            if ensure_bound_parent_live(&state.parent).is_ok()
                && ensure_bound_parent_live(topology).is_ok() =>
        {
            result
        }
        _ => ReadResult::failure(
            request.request_id,
            request.source_thread_id.clone(),
            Some(child),
            ErrorCode::BoundThreadUnavailable,
        ),
    };
    if result.ok {
        // Item/content truncation never changes the exact turn id or closed
        // status carried by a returned turn. An omitted/mismatched turn still
        // cannot retire the journal because the ledger compares the exact id.
        if let Ok(mut ledger) = LegacyThreadLedger::open_from_environment() {
            for turn in &result.turns {
                let status = match turn.status {
                    ProjectedTurnStatus::Completed => TerminalTurnStatus::Completed,
                    ProjectedTurnStatus::Failed => TerminalTurnStatus::Failed,
                    ProjectedTurnStatus::Interrupted => TerminalTurnStatus::Interrupted,
                    ProjectedTurnStatus::InProgress | ProjectedTurnStatus::Other => continue,
                };
                if ledger
                    .retire_confirmed_turn(&request.source_thread_id, &turn.id, status)
                    .unwrap_or(false)
                {
                    break;
                }
            }
        }
    }
    write_frame(stream, &result).await
}

async fn handle_wait(
    stream: &mut UnixStream,
    state: &BrokerState,
    topology: &AuthenticatedTopology,
    request: WaitRequest,
) -> Result<()> {
    let binding = match resolve_binding(&request.source_thread_id) {
        Ok(binding) => binding,
        Err(error_code) => {
            return write_frame(
                stream,
                &WaitResult::failure(
                    request.request_id,
                    request.source_thread_id,
                    None,
                    error_code,
                ),
            )
            .await;
        }
    };
    let child = binding.child_thread_id;
    let electron_request = ElectronRequest::Wait(BoundWaitRequest {
        schema_version: request.schema_version,
        message_type: request.message_type,
        request_id: request.request_id.clone(),
        nonce: request.nonce,
        source_thread_id: request.source_thread_id.clone(),
        bound_thread_id: child.clone(),
        cursor: request.cursor,
        timeout_ms: request.timeout_ms,
    });
    let result = match dispatch_wait_to_electron(state, &electron_request).await {
        Ok(BridgeResult::Wait(result))
            if ensure_bound_parent_live(&state.parent).is_ok()
                && ensure_bound_parent_live(topology).is_ok() =>
        {
            result
        }
        _ => WaitResult::failure(
            request.request_id,
            request.source_thread_id.clone(),
            Some(child),
            ErrorCode::BoundThreadUnavailable,
        ),
    };
    if result.ok {
        if let (Some(turn_id), Some(status)) = (
            result.terminal_turn_id.as_deref(),
            result.terminal_turn_status,
        ) {
            if let Ok(mut ledger) = LegacyThreadLedger::open_from_environment() {
                let _ = ledger.retire_confirmed_turn(&request.source_thread_id, turn_id, status);
            }
        }
    }
    write_frame(stream, &result).await
}

fn resolve_binding(
    source_thread_id: &str,
) -> std::result::Result<crate::legacy_thread_ledger::BoundBinding, ErrorCode> {
    let ledger = LegacyThreadLedger::open_from_environment().map_err(map_ledger_failure)?;
    ledger
        .resolve_bound(source_thread_id)
        .map_err(map_ledger_failure)
}

fn map_ledger_failure(failure: LedgerFailure) -> ErrorCode {
    match failure {
        LedgerFailure::Busy => ErrorCode::Busy,
        LedgerFailure::BindingUnavailable => ErrorCode::BindingUnavailable,
        LedgerFailure::BindingUncertain => ErrorCode::BindingUncertain,
        LedgerFailure::CapacityExhausted => ErrorCode::CapacityExhausted,
        LedgerFailure::Invalid => ErrorCode::InternalFailure,
    }
}

fn create_failure_for_ledger(request: &CreateRequest, failure: LedgerFailure) -> CreateResult {
    let error_code = map_ledger_failure(failure);
    let reached_state = if error_code == ErrorCode::BindingUncertain {
        ReachedState::DispatchUnknown
    } else {
        ReachedState::NotDispatched
    };
    CreateResult::failure(
        request.request_id.clone(),
        request.source_thread_id.clone(),
        reached_state,
        error_code,
    )
}

enum ElectronDispatchFailure {
    Timeout,
    Invalid,
}

async fn dispatch_to_electron(
    state: &BrokerState,
    request: &ElectronRequest,
) -> std::result::Result<BridgeResult, ElectronDispatchFailure> {
    // This compile-time constant deliberately has no model-controlled wire
    // representation. Electron binds one private service with a closed
    // create/read/wait switch.
    let _fixed_private_target = SERVICE_KEY;
    let _dispatch_guard = state.dispatch_gate.lock().await;
    let operation = match timeout(dispatch_timeout(request), async {
        {
            let mut writer = state.control_writer.lock().await;
            write_frame(&mut *writer, request).await?;
        }
        let value = {
            let mut receiver = state.control_receiver.lock().await;
            receiver.recv().await
        }
        .ok_or_else(|| anyhow::anyhow!("control pipe closed during private dispatch"))?;
        let result: BridgeResult = serde_json::from_value(value)
            .context("private renderer result did not match the strict protocol")?;
        result.validate()?;
        if result.request_id() != request.request_id()
            || result.source_thread_id() != request.source_thread_id()
        {
            bail!("private renderer result identity mismatch");
        }
        match (&result, request) {
            (BridgeResult::Create(_), ElectronRequest::Create(_))
            | (BridgeResult::Continue(_), ElectronRequest::Continue(_))
            | (BridgeResult::Unarchive(_), ElectronRequest::Unarchive(_))
            | (BridgeResult::RecoveryProbe(_), ElectronRequest::RecoveryProbe(_))
            | (BridgeResult::Read(_), ElectronRequest::Read(_))
            | (BridgeResult::Wait(_), ElectronRequest::Wait(_)) => {}
            _ => bail!("private renderer returned the wrong operation result"),
        }
        if let (BridgeResult::Continue(result), ElectronRequest::Continue(request)) =
            (&result, request)
        {
            if result.bound_thread_id.as_deref() != Some(request.bound_thread_id.as_str()) {
                bail!("private renderer continuation binding mismatch");
            }
        }
        if let (BridgeResult::Unarchive(result), ElectronRequest::Unarchive(request)) =
            (&result, request)
        {
            if result.bound_thread_id.as_deref() != Some(request.bound_thread_id.as_str()) {
                bail!("private renderer unarchive binding mismatch");
            }
        }
        Ok::<BridgeResult, anyhow::Error>(result)
    })
    .await
    {
        Ok(Ok(operation)) => Ok(operation),
        Ok(Err(_)) => Err(ElectronDispatchFailure::Invalid),
        Err(_) => Err(ElectronDispatchFailure::Timeout),
    };
    if operation.is_err() {
        state.control_alive.store(false, Ordering::Release);
        state.control_closed.notify_waiters();
    }
    operation
}

async fn dispatch_wait_to_electron(
    state: &BrokerState,
    request: &ElectronRequest,
) -> std::result::Result<BridgeResult, ElectronDispatchFailure> {
    let ElectronRequest::Wait(original) = request else {
        return Err(ElectronDispatchFailure::Invalid);
    };
    let deadline = Instant::now() + Duration::from_millis(original.timeout_ms);
    let mut cursor = original.cursor.clone();
    let mut transient_unavailable_retries = 0;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let slice_timeout_ms = if original.timeout_ms == 0 {
            0
        } else {
            remaining
                .as_millis()
                .clamp(1, u128::from(WAIT_DISPATCH_SLICE_MS)) as u64
        };
        // Each renderer dispatch crosses the replay-protected private control
        // boundary independently. A long public Wait may require more than one
        // bounded renderer slice, so every slice needs its own internal
        // identity. The public helper still receives the original request id
        // after the terminal slice is selected below.
        let slice_request_id = random_lower_hex(REQUEST_ID_HEX_BYTES / 2)
            .map_err(|_| ElectronDispatchFailure::Invalid)?;
        let slice_nonce =
            random_lower_hex(NONCE_HEX_BYTES / 2).map_err(|_| ElectronDispatchFailure::Invalid)?;
        let sliced = ElectronRequest::Wait(BoundWaitRequest {
            schema_version: original.schema_version,
            message_type: original.message_type,
            request_id: slice_request_id,
            nonce: slice_nonce,
            source_thread_id: original.source_thread_id.clone(),
            bound_thread_id: original.bound_thread_id.clone(),
            cursor: cursor.clone(),
            timeout_ms: slice_timeout_ms,
        });
        let result = dispatch_to_electron(state, &sliced).await?;
        let BridgeResult::Wait(mut wait) = result else {
            return Err(ElectronDispatchFailure::Invalid);
        };
        if !wait.ok
            && wait.error_code == Some(ErrorCode::BoundThreadUnavailable)
            && original.timeout_ms > 0
            && Instant::now() < deadline
            && transient_unavailable_retries < WAIT_TRANSIENT_UNAVAILABLE_RETRIES
        {
            transient_unavailable_retries += 1;
            tokio::task::yield_now().await;
            continue;
        }
        if !wait.ok
            || !wait.timed_out
            || wait.terminal_turn_id.is_some()
            || original.timeout_ms == 0
            || Instant::now() >= deadline
        {
            wait.request_id = original.request_id.clone();
            return Ok(BridgeResult::Wait(wait));
        }
        cursor = wait.cursor.clone();
    }
}

fn dispatch_timeout(request: &ElectronRequest) -> Duration {
    match request {
        ElectronRequest::Create(_) => CREATE_DISPATCH_TIMEOUT,
        ElectronRequest::Continue(_) => CREATE_DISPATCH_TIMEOUT,
        ElectronRequest::Unarchive(_) => CREATE_DISPATCH_TIMEOUT,
        ElectronRequest::RecoveryProbe(_) => READ_DISPATCH_TIMEOUT,
        ElectronRequest::Read(_) => READ_DISPATCH_TIMEOUT,
        ElectronRequest::Wait(request) => Duration::from_millis(request.timeout_ms)
            .saturating_add(ELECTRON_WAIT_MARGIN)
            .min(Duration::from_millis(MAX_WAIT_TIMEOUT_MS) + ELECTRON_WAIT_MARGIN),
    }
}

async fn write_safe_failure(
    stream: &mut UnixStream,
    request: &ClientRequest,
    error_code: ErrorCode,
) -> Result<()> {
    match request {
        ClientRequest::Create(request) => {
            let reached_state = if error_code == ErrorCode::AlreadyDispatched {
                ReachedState::DispatchUnknown
            } else {
                ReachedState::NotDispatched
            };
            write_frame(
                stream,
                &CreateResult::failure(
                    request.request_id.clone(),
                    request.source_thread_id.clone(),
                    reached_state,
                    error_code,
                ),
            )
            .await
        }
        ClientRequest::Continue(request) => {
            let reached_state = if error_code == ErrorCode::AlreadyDispatched {
                ReachedState::DispatchUnknown
            } else {
                ReachedState::NotDispatched
            };
            write_frame(
                stream,
                &ContinueResult::failure(
                    request.request_id.clone(),
                    request.source_thread_id.clone(),
                    None,
                    reached_state,
                    error_code,
                ),
            )
            .await
        }
        ClientRequest::Unarchive(request) => {
            let lifecycle_code = if error_code == ErrorCode::AlreadyDispatched {
                ErrorCode::LifecycleCommitUnknown
            } else {
                error_code
            };
            write_frame(
                stream,
                &UnarchiveResult::failure(
                    request.request_id.clone(),
                    request.source_thread_id.clone(),
                    None,
                    lifecycle_code,
                ),
            )
            .await
        }
        ClientRequest::Recover(request) => {
            if error_code == ErrorCode::AlreadyDispatched {
                write_recovery_unsafe(
                    stream,
                    request,
                    RecoveryUnsafeReason::RequestAlreadyDispatched,
                )
                .await
            } else {
                write_frame(
                    stream,
                    &RecoverResult::failure(
                        request.request_id.clone(),
                        request.source_thread_id.clone(),
                        error_code,
                    ),
                )
                .await
            }
        }
        ClientRequest::Read(request) => {
            write_frame(
                stream,
                &ReadResult::failure(
                    request.request_id.clone(),
                    request.source_thread_id.clone(),
                    None,
                    error_code,
                ),
            )
            .await
        }
        ClientRequest::Wait(request) => {
            write_frame(
                stream,
                &WaitResult::failure(
                    request.request_id.clone(),
                    request.source_thread_id.clone(),
                    None,
                    error_code,
                ),
            )
            .await
        }
    }
}

#[derive(Default)]
struct ReplayLedger {
    request_ids: HashSet<String>,
    nonces: HashSet<String>,
}

impl ReplayLedger {
    fn observe(&mut self, request: &ClientRequest) -> std::result::Result<(), ErrorCode> {
        if self.request_ids.contains(request.request_id()) || self.nonces.contains(request.nonce())
        {
            return Err(ErrorCode::AlreadyDispatched);
        }
        if self.request_ids.len() >= MAX_REPLAY_IDENTITIES
            || self.nonces.len() >= MAX_REPLAY_IDENTITIES
        {
            return Err(ErrorCode::Busy);
        }
        self.request_ids.insert(request.request_id().to_string());
        self.nonces.insert(request.nonce().to_string());
        Ok(())
    }
}

struct ControlRuntime {
    receiver: Arc<AsyncMutex<mpsc::Receiver<serde_json::Value>>>,
    alive: Arc<AtomicBool>,
    closed: Arc<Notify>,
}

impl ControlRuntime {
    fn start() -> Self {
        let (sender, receiver) = mpsc::channel(CONTROL_CHANNEL_CAPACITY);
        let alive = Arc::new(AtomicBool::new(true));
        let closed = Arc::new(Notify::new());
        let reader_alive = Arc::clone(&alive);
        let reader_closed = Arc::clone(&closed);
        tokio::spawn(async move {
            let mut stdin = tokio::io::stdin();
            while let Ok(Some(value)) = read_frame::<_, serde_json::Value>(&mut stdin).await {
                if sender.try_send(value).is_err() {
                    break;
                }
            }
            reader_alive.store(false, Ordering::Release);
            reader_closed.notify_waiters();
        });
        Self {
            receiver: Arc::new(AsyncMutex::new(receiver)),
            alive,
            closed,
        }
    }

    async fn recv(&self) -> Result<Option<serde_json::Value>> {
        Ok(self.receiver.lock().await.recv().await)
    }
}

fn validate_electron_bind(bind: &ElectronBind, parent: &AuthenticatedTopology) -> Result<()> {
    if bind.schema_version != SCHEMA_VERSION
        || bind.electron_pid != parent.electron_pid
        || bind.electron_start_ticks != parent.electron_start_ticks
        || bind.launch_nonce.len() != NONCE_HEX_BYTES
        || !bind
            .launch_nonce
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    {
        bail!("electron_bind identity is invalid");
    }
    ensure_bound_parent_live(parent)
}

struct ProtectedEndpoint {
    listener: UnixListener,
    _cleanup: SocketCleanup,
}

impl ProtectedEndpoint {
    async fn bind(path: PathBuf) -> Result<Self> {
        let parent = path
            .parent()
            .ok_or_else(|| anyhow::anyhow!("legacy broker endpoint has no parent"))?;
        prepare_private_directory(parent)?;
        let parent_before = fs::symlink_metadata(parent)
            .context("legacy broker directory cannot be inspected before bind")?;
        prepare_socket_path_for_bind(&path).await?;
        let listener =
            UnixListener::bind(&path).with_context(|| "legacy broker endpoint bind failed")?;
        let bound_metadata =
            fs::symlink_metadata(&path).context("legacy broker endpoint disappeared after bind")?;
        let cleanup = SocketCleanup {
            path: path.clone(),
            dev: bound_metadata.dev(),
            ino: bound_metadata.ino(),
        };
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
            .context("legacy broker endpoint permissions could not be set")?;
        validate_socket_metadata(&path)?;
        let parent_after = fs::symlink_metadata(parent)
            .context("legacy broker directory disappeared after bind")?;
        if !parent_after.is_dir()
            || parent_after.uid() != effective_uid()
            || parent_after.mode() & 0o077 != 0
            || parent_after.dev() != parent_before.dev()
            || parent_after.ino() != parent_before.ino()
        {
            bail!("legacy broker directory changed during bind");
        }
        Ok(Self {
            listener,
            _cleanup: cleanup,
        })
    }
}

async fn prepare_socket_path_for_bind(path: &Path) -> Result<()> {
    let existing = match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Ok(metadata) => metadata,
        Err(error) => {
            return Err(error).context("legacy broker endpoint cannot be inspected");
        }
    };
    validate_socket_metadata_value(&existing)?;

    match timeout(STALE_ENDPOINT_PROBE_TIMEOUT, UnixStream::connect(path)).await {
        Ok(Ok(stream)) => {
            drop(stream);
            bail!("legacy broker endpoint has a live listener");
        }
        Ok(Err(error)) if error.raw_os_error() == Some(libc::ECONNREFUSED) => {}
        Ok(Err(_)) => bail!("legacy broker endpoint probe was ambiguous"),
        Err(_) => bail!("legacy broker endpoint probe timed out"),
    }

    unlink_stale_socket_if_unchanged(path, &existing)
}

fn unlink_stale_socket_if_unchanged(path: &Path, expected: &fs::Metadata) -> Result<()> {
    let current = fs::symlink_metadata(path)
        .context("legacy broker endpoint changed after the refused probe")?;
    validate_socket_metadata_value(&current)?;
    if current.dev() != expected.dev()
        || current.ino() != expected.ino()
        || current.ctime() != expected.ctime()
        || current.ctime_nsec() != expected.ctime_nsec()
    {
        bail!("legacy broker endpoint identity changed after the refused probe");
    }
    fs::remove_file(path).context("definitively stale legacy broker endpoint could not be unlinked")
}

struct SocketCleanup {
    path: PathBuf,
    dev: u64,
    ino: u64,
}

impl Drop for SocketCleanup {
    fn drop(&mut self) {
        let Ok(metadata) = fs::symlink_metadata(&self.path) else {
            return;
        };
        if metadata.file_type().is_socket()
            && metadata.dev() == self.dev
            && metadata.ino() == self.ino
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn endpoint_path() -> Result<PathBuf> {
    let runtime = env::var_os("XDG_RUNTIME_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| anyhow::anyhow!("XDG_RUNTIME_DIR is unavailable"))?;
    let app_id = env::var("CODEX_LINUX_APP_ID")
        .ok()
        .or_else(|| env::var("CODEX_APP_ID").ok())
        .unwrap_or_else(|| "codex-desktop".to_string());
    endpoint_path_from(&runtime, &app_id)
}

fn endpoint_path_from(runtime: &Path, app_id: &str) -> Result<PathBuf> {
    if !runtime.is_absolute()
        || runtime
            .components()
            .any(|component| matches!(component, Component::ParentDir | Component::CurDir))
    {
        bail!("XDG_RUNTIME_DIR is not an absolute normalized path");
    }
    validate_runtime_root(runtime)?;
    let app_component = sanitize_app_id(app_id);
    let path = runtime.join(app_component).join(SOCKET_NAME);
    if path.as_os_str().as_bytes().len() > UNIX_PATH_MAX_BYTES {
        bail!("legacy broker endpoint exceeds sockaddr_un bounds");
    }
    Ok(path)
}

fn sanitize_app_id(value: &str) -> String {
    let mut result = String::new();
    let mut previous_separator = false;
    for character in value.trim().chars().take(64) {
        let accepted = character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-');
        let next = if accepted { character } else { '-' };
        if next == '-' && previous_separator {
            continue;
        }
        previous_separator = next == '-';
        result.push(next);
    }
    let trimmed = result.trim_matches(['.', '-']).to_string();
    if trimmed.is_empty() || trimmed == ".." {
        "codex-desktop".to_string()
    } else {
        trimmed
    }
}

fn validate_runtime_root(path: &Path) -> Result<()> {
    ensure_no_symlink_components(path)?;
    let metadata = fs::symlink_metadata(path).context("XDG_RUNTIME_DIR is unavailable")?;
    if !metadata.is_dir()
        || metadata.file_type().is_symlink()
        || metadata.uid() != effective_uid()
        || metadata.mode() & 0o077 != 0
    {
        bail!("XDG_RUNTIME_DIR is not an owner-private real directory");
    }
    Ok(())
}

fn prepare_private_directory(path: &Path) -> Result<()> {
    let runtime = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("legacy broker directory has no runtime root"))?;
    validate_runtime_root(runtime)?;
    match fs::create_dir(path) {
        Ok(()) => {
            fs::set_permissions(path, fs::Permissions::from_mode(0o700))
                .context("legacy broker directory permissions could not be set")?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error).context("legacy broker directory could not be created"),
    }
    let metadata =
        fs::symlink_metadata(path).context("legacy broker directory cannot be inspected")?;
    if !metadata.is_dir()
        || metadata.file_type().is_symlink()
        || metadata.uid() != effective_uid()
        || metadata.mode() & 0o077 != 0
    {
        bail!("legacy broker directory is not owner-private");
    }
    ensure_no_symlink_components(path)?;
    Ok(())
}

fn ensure_no_symlink_components(path: &Path) -> Result<()> {
    let mut current = PathBuf::new();
    for component in path.components() {
        current.push(component.as_os_str());
        let metadata = fs::symlink_metadata(&current)
            .with_context(|| "runtime path component cannot be inspected")?;
        if metadata.file_type().is_symlink() {
            bail!("runtime path contains a symbolic link");
        }
    }
    Ok(())
}

fn validate_socket_metadata(path: &Path) -> Result<fs::Metadata> {
    let metadata = fs::symlink_metadata(path).context("legacy broker socket is unavailable")?;
    validate_socket_metadata_value(&metadata)?;
    Ok(metadata)
}

fn validate_socket_metadata_value(metadata: &fs::Metadata) -> Result<()> {
    if !metadata.file_type().is_socket()
        || metadata.uid() != effective_uid()
        || metadata.mode() & 0o777 != 0o600
    {
        bail!("legacy broker endpoint is not an exact same-uid 0600 Unix socket");
    }
    Ok(())
}

fn validate_socket_for_connect(path: &Path) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!("legacy broker endpoint has no parent"))?;
    let runtime = parent
        .parent()
        .ok_or_else(|| anyhow::anyhow!("legacy broker endpoint has no runtime root"))?;
    validate_runtime_root(runtime)?;
    let parent_metadata =
        fs::symlink_metadata(parent).context("legacy broker directory is unavailable")?;
    if !parent_metadata.is_dir()
        || parent_metadata.file_type().is_symlink()
        || parent_metadata.uid() != effective_uid()
        || parent_metadata.mode() & 0o077 != 0
    {
        bail!("legacy broker directory is not owner-private");
    }
    validate_socket_metadata(path).map(|_| ())
}

fn current_start_ticks() -> Result<u64> {
    let value = fs::read_to_string("/proc/self/stat").context("broker stat is unavailable")?;
    let (_, suffix) = value
        .rsplit_once(')')
        .ok_or_else(|| anyhow::anyhow!("broker stat is malformed"))?;
    suffix
        .split_whitespace()
        .nth(19)
        .ok_or_else(|| anyhow::anyhow!("broker start ticks are missing"))?
        .parse()
        .context("broker start ticks are invalid")
}

async fn authenticate_broker_async(
    stream: &UnixStream,
    deadline: Instant,
) -> Result<AuthenticatedTopology> {
    let mut last_error = None;
    for attempt in 0..PEER_AUTHENTICATION_ATTEMPTS {
        match authenticate_broker_once(stream, deadline).await {
            Ok(topology) => return Ok(topology),
            Err(error) => last_error = Some(error),
        }
        if attempt + 1 < PEER_AUTHENTICATION_ATTEMPTS {
            let Some(delay) = peer_authentication_retry_delay(deadline) else {
                break;
            };
            sleep(delay).await;
        }
    }
    Err(last_error.unwrap_or_else(|| anyhow::anyhow!("broker authentication failed")))
}

async fn authenticate_broker_once(
    stream: &UnixStream,
    deadline: Instant,
) -> Result<AuthenticatedTopology> {
    let budget = remaining(deadline)?.min(HANDSHAKE_TIMEOUT);
    let duplicated = duplicate_fd(stream.as_raw_fd())?;
    timeout(
        budget,
        tokio::task::spawn_blocking(move || authenticate_broker_peer_fd(duplicated.as_raw_fd())),
    )
    .await
    .context("broker authentication timed out")?
    .context("broker authentication worker failed")?
}

fn peer_authentication_retry_delay(deadline: Instant) -> Option<Duration> {
    remaining(deadline)
        .ok()
        .and_then(bounded_peer_authentication_retry_delay)
}

fn bounded_peer_authentication_retry_delay(remaining_budget: Duration) -> Option<Duration> {
    (remaining_budget > PEER_AUTHENTICATION_RETRY_DELAY).then_some(PEER_AUTHENTICATION_RETRY_DELAY)
}

async fn authenticate_helper_async(
    stream: &UnixStream,
    electron_pid: u32,
    electron_start_ticks: u64,
    deadline: Instant,
) -> Result<AuthenticatedTopology> {
    let mut last_error = None;
    for attempt in 0..PEER_AUTHENTICATION_ATTEMPTS {
        match authenticate_helper_once(stream, electron_pid, electron_start_ticks, deadline).await {
            Ok(topology) => return Ok(topology),
            Err(error) => last_error = Some(error),
        }
        if attempt + 1 < PEER_AUTHENTICATION_ATTEMPTS {
            let Some(delay) = peer_authentication_retry_delay(deadline) else {
                break;
            };
            sleep(delay).await;
        }
    }
    Err(last_error.unwrap_or_else(|| anyhow::anyhow!("requester authentication failed")))
}

async fn authenticate_helper_once(
    stream: &UnixStream,
    electron_pid: u32,
    electron_start_ticks: u64,
    deadline: Instant,
) -> Result<AuthenticatedTopology> {
    let duplicated = duplicate_fd(stream.as_raw_fd())?;
    timeout(
        remaining(deadline)?,
        tokio::task::spawn_blocking(move || {
            authenticate_helper_peer_fd(duplicated.as_raw_fd(), electron_pid, electron_start_ticks)
        }),
    )
    .await
    .context("requester authentication timed out")?
    .context("requester authentication worker failed")?
}

fn duplicate_fd(fd: RawFd) -> Result<OwnedFd> {
    let duplicated = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0) };
    if duplicated < 0 {
        return Err(std::io::Error::last_os_error())
            .context("failed to duplicate authenticated socket descriptor");
    }
    Ok(unsafe { OwnedFd::from_raw_fd(duplicated) })
}

fn remaining(deadline: Instant) -> Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|value| !value.is_zero())
        .ok_or_else(|| anyhow::anyhow!("legacy bootstrap deadline expired"))
}

fn effective_uid() -> u32 {
    unsafe { libc::geteuid() }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::legacy_thread_protocol::MAX_FRAME_BYTES;
    use std::os::unix::fs::symlink;

    const SOURCE: &str = "00dc7289-3600-7000-8000-000000000001";
    const REQUEST: &str = "0123456789abcdef0123456789abcdef";
    const NONCE: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn test_root(_label: &str) -> PathBuf {
        // Leave room for the real endpoint below a disk-backed TMPDIR.
        let path = env::temp_dir().join(random_lower_hex(4).unwrap());
        fs::create_dir(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        path
    }

    fn request(source: &str) -> CreateRequest {
        CreateRequest {
            schema_version: SCHEMA_VERSION,
            message_type: CreateMessageType::Create,
            request_id: REQUEST.to_string(),
            nonce: NONCE.to_string(),
            source_thread_id: source.to_string(),
            prompt: "secret prompt sentinel".to_string(),
            title: Some("secret title sentinel".to_string()),
        }
    }

    #[tokio::test]
    async fn endpoint_is_private_collision_safe_and_exactly_cleaned() {
        let root = test_root("endpoint");
        let path = endpoint_path_from(&root, "codex/desktop").unwrap();
        assert_eq!(path.file_name().unwrap(), SOCKET_NAME);
        let endpoint = ProtectedEndpoint::bind(path.clone()).await.unwrap();
        let live_metadata = fs::symlink_metadata(&path).unwrap();
        assert!(ProtectedEndpoint::bind(path.clone()).await.is_err());
        let retained_metadata = fs::symlink_metadata(&path).unwrap();
        assert_eq!(retained_metadata.dev(), live_metadata.dev());
        assert_eq!(retained_metadata.ino(), live_metadata.ino());
        let metadata = fs::symlink_metadata(&path).unwrap();
        assert!(metadata.file_type().is_socket());
        assert_eq!(metadata.mode() & 0o777, 0o600);
        drop(endpoint);
        assert!(!path.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn refused_stale_socket_is_removed_and_rebound() {
        let root = test_root("stale");
        let path = endpoint_path_from(&root, "codex-desktop").unwrap();
        prepare_private_directory(path.parent().unwrap()).unwrap();
        let stale = std::os::unix::net::UnixListener::bind(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        drop(stale);

        let endpoint = ProtectedEndpoint::bind(path.clone()).await.unwrap();
        let rebound_metadata = fs::symlink_metadata(&path).unwrap();
        assert!(rebound_metadata.file_type().is_socket());
        assert!(ProtectedEndpoint::bind(path.clone()).await.is_err());
        drop(endpoint);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn endpoint_rejects_symlink_parent_and_overlong_path() {
        let root = test_root("symlink");
        let target = root.join("target");
        fs::create_dir(&target).unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o700)).unwrap();
        let link = root.join("linked");
        symlink(&target, &link).unwrap();
        assert!(ProtectedEndpoint::bind(link.join(SOCKET_NAME))
            .await
            .is_err());

        let long_root = root.join("x".repeat(UNIX_PATH_MAX_BYTES));
        fs::create_dir(&long_root).unwrap();
        fs::set_permissions(&long_root, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(endpoint_path_from(&long_root, "codex-desktop").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn regular_symlink_and_wrong_mode_collisions_are_retained() {
        let root = test_root("shapes");
        let path = endpoint_path_from(&root, "codex-desktop").unwrap();
        prepare_private_directory(path.parent().unwrap()).unwrap();

        fs::write(&path, b"regular collision").unwrap();
        assert!(ProtectedEndpoint::bind(path.clone()).await.is_err());
        assert_eq!(fs::read(&path).unwrap(), b"regular collision");

        fs::remove_file(&path).unwrap();
        let target = path.parent().unwrap().join("target");
        fs::write(&target, b"symlink target").unwrap();
        symlink(&target, &path).unwrap();
        assert!(ProtectedEndpoint::bind(path.clone()).await.is_err());
        assert!(fs::symlink_metadata(&path)
            .unwrap()
            .file_type()
            .is_symlink());

        fs::remove_file(&path).unwrap();
        let listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        let wrong_mode = fs::symlink_metadata(&path).unwrap();
        assert!(ProtectedEndpoint::bind(path.clone()).await.is_err());
        let retained = fs::symlink_metadata(&path).unwrap();
        assert_eq!(retained.dev(), wrong_mode.dev());
        assert_eq!(retained.ino(), wrong_mode.ino());
        drop(listener);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn stale_recheck_rejects_inode_and_shape_changes_without_unlinking() {
        let root = test_root("stale-swap");
        let path = endpoint_path_from(&root, "codex-desktop").unwrap();
        prepare_private_directory(path.parent().unwrap()).unwrap();
        let original = std::os::unix::net::UnixListener::bind(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let original_metadata = fs::symlink_metadata(&path).unwrap();
        drop(original);

        fs::remove_file(&path).unwrap();
        let replacement = std::os::unix::net::UnixListener::bind(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(unlink_stale_socket_if_unchanged(&path, &original_metadata).is_err());
        assert!(fs::symlink_metadata(&path).unwrap().file_type().is_socket());
        drop(replacement);

        let replacement_metadata = fs::symlink_metadata(&path).unwrap();
        fs::remove_file(&path).unwrap();
        fs::write(&path, b"shape swap").unwrap();
        assert!(unlink_stale_socket_if_unchanged(&path, &replacement_metadata).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"shape swap");

        fs::remove_file(&path).unwrap();
        let permission_changed = std::os::unix::net::UnixListener::bind(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let exact_metadata = fs::symlink_metadata(&path).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        assert!(unlink_stale_socket_if_unchanged(&path, &exact_metadata).is_err());
        assert!(fs::symlink_metadata(&path).unwrap().file_type().is_socket());
        drop(permission_changed);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn cleanup_never_removes_a_replaced_inode() {
        let root = test_root("inode");
        let path = endpoint_path_from(&root, "codex-desktop").unwrap();
        let endpoint = ProtectedEndpoint::bind(path.clone()).await.unwrap();
        fs::remove_file(&path).unwrap();
        fs::write(&path, b"replacement").unwrap();
        drop(endpoint);
        assert!(path.is_file());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn replay_ledger_blocks_exact_request_but_not_a_new_parent_pull_call() {
        let first = ClientRequest::Create(request(SOURCE));
        let mut ledger = ReplayLedger::default();
        ledger.observe(&first).unwrap();
        assert_eq!(ledger.observe(&first), Err(ErrorCode::AlreadyDispatched));

        let mut second_request = request(SOURCE);
        second_request.request_id = "1123456789abcdef0123456789abcdef".to_string();
        second_request.nonce =
            "1123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string();
        let second = ClientRequest::Create(second_request);
        assert_eq!(ledger.observe(&second), Ok(()));
    }

    #[test]
    fn nonce_replay_is_rejected_across_operation_types() {
        let first = ClientRequest::Create(request(SOURCE));
        let mut ledger = ReplayLedger::default();
        ledger.observe(&first).unwrap();
        let mut second = ReadRequest {
            schema_version: SCHEMA_VERSION,
            message_type: ReadMessageType::Read,
            request_id: "1123456789abcdef0123456789abcdef".to_string(),
            nonce: NONCE.to_string(),
            source_thread_id: SOURCE.to_string(),
            cursor: None,
            turn_limit: 5,
        };
        assert_eq!(
            ledger.observe(&ClientRequest::Read(second.clone())),
            Err(ErrorCode::AlreadyDispatched)
        );
        second.nonce =
            "1123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string();
        assert_eq!(ledger.observe(&ClientRequest::Read(second)), Ok(()));
    }

    #[test]
    fn replay_ledger_does_not_retain_secret_payload() {
        let value = request(SOURCE);
        let mut ledger = ReplayLedger::default();
        ledger
            .observe(&ClientRequest::Create(value.clone()))
            .unwrap();
        let ledger_debug = format!("{:?}{:?}", ledger.request_ids, ledger.nonces);
        assert!(!ledger_debug.contains("secret"));
        let result = CreateResult::failure(
            value.request_id,
            value.source_thread_id,
            ReachedState::NotDispatched,
            ErrorCode::Busy,
        );
        assert!(!serde_json::to_string(&result).unwrap().contains("secret"));
    }

    #[test]
    fn fixed_service_is_not_a_request_field() {
        let encoded = serde_json::to_value(request(SOURCE)).unwrap();
        assert_eq!(SERVICE_KEY, "legacyThreadCoordination");
        assert!(encoded.get("service").is_none());
        assert!(encoded.get("method").is_none());
        assert!(encoded.get("host").is_none());
        assert!(encoded.get("path").is_none());
        assert!(encoded.get("project").is_none());
        assert!(encoded.get("thread_id").is_none());
    }

    #[test]
    fn wait_dispatch_deadline_reserves_positive_response_margin() {
        let request = ElectronRequest::Wait(BoundWaitRequest {
            schema_version: SCHEMA_VERSION,
            message_type: WaitMessageType::Wait,
            request_id: REQUEST.to_string(),
            nonce: NONCE.to_string(),
            source_thread_id: SOURCE.to_string(),
            bound_thread_id: "00dc7289-3600-7000-8000-000000000002".to_string(),
            cursor: None,
            timeout_ms: MAX_WAIT_TIMEOUT_MS,
        });
        assert_eq!(
            dispatch_timeout(&request),
            Duration::from_millis(MAX_WAIT_TIMEOUT_MS) + ELECTRON_WAIT_MARGIN
        );
        assert!(MAX_END_TO_END_TIMEOUT > dispatch_timeout(&request));
    }

    #[test]
    fn old_source_request_never_accepts_a_caller_child_target() {
        let mut second = request(SOURCE);
        second.request_id = "1123456789abcdef0123456789abcdef".to_string();
        second.nonce =
            "1123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string();
        let mut encoded = serde_json::to_value(second).unwrap();
        encoded
            .as_object_mut()
            .unwrap()
            .insert("bound_thread_id".to_string(), serde_json::json!(SOURCE));
        assert!(serde_json::from_value::<CreateRequest>(encoded).is_err());
    }

    #[test]
    fn control_handshake_is_strict_and_hashes_the_launch_nonce() {
        let nonce = NONCE.to_string();
        let value = serde_json::json!({
            "schema_version": SCHEMA_VERSION,
            "type": "electron_bind",
            "electron_pid": 42,
            "electron_start_ticks": 99,
            "launch_nonce": nonce,
        });
        let parsed: ElectronBind = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(parsed.launch_nonce.len(), NONCE_HEX_BYTES);
        let hash = launch_nonce_hash(&parsed.launch_nonce);
        assert_eq!(hash.len(), 64);
        assert_ne!(hash, parsed.launch_nonce);

        let mut unknown = value;
        unknown
            .as_object_mut()
            .unwrap()
            .insert("method".to_string(), serde_json::json!("create"));
        assert!(serde_json::from_value::<ElectronBind>(unknown).is_err());
    }

    #[tokio::test]
    async fn dispatch_gate_allows_only_one_global_in_flight_request() {
        let gate = AsyncMutex::new(());
        let _first = gate.try_lock().unwrap();
        assert!(gate.try_lock().is_err());
    }

    #[test]
    fn constants_match_the_accepted_protocol_caps() {
        assert_eq!(MAX_FRAME_BYTES, 262_144);
        assert_eq!(HANDSHAKE_TIMEOUT, Duration::from_secs(5));
        assert_eq!(CONTROL_HANDSHAKE_TIMEOUT, Duration::from_secs(20));
        assert_eq!(CREATE_DISPATCH_TIMEOUT, Duration::from_secs(30));
        assert_eq!(READ_DISPATCH_TIMEOUT, Duration::from_secs(30));
        assert_eq!(MAX_END_TO_END_TIMEOUT, Duration::from_secs(125));
        assert_eq!(RESPONSE_MARGIN, Duration::from_secs(5));
        assert_eq!(PEER_AUTHENTICATION_ATTEMPTS, 3);
        assert_eq!(PEER_AUTHENTICATION_RETRY_DELAY, Duration::from_millis(25));
    }

    #[test]
    fn peer_authentication_retry_delay_never_crosses_the_remaining_budget() {
        assert_eq!(
            bounded_peer_authentication_retry_delay(Duration::ZERO),
            None
        );
        assert_eq!(
            bounded_peer_authentication_retry_delay(Duration::from_millis(24)),
            None
        );
        assert_eq!(
            bounded_peer_authentication_retry_delay(Duration::from_millis(25)),
            None
        );
        assert_eq!(
            bounded_peer_authentication_retry_delay(Duration::from_millis(26)),
            Some(Duration::from_millis(25))
        );
    }
}
