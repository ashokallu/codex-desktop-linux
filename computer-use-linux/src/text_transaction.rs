//! Target-owned conditional editor transaction client.
//!
//! A desktop application may expose this optional interface on the same
//! AT-SPI object that owns the editor. The application itself must compare the
//! complete draft, caret, selections, and authorized range against the values
//! supplied by the host, apply exactly one edit, and return the committed
//! state. A plain AT-SPI `EditableText` write is not a substitute: it cannot
//! order the mutation against user takeover or a stale selection.

use crate::atspi_tree::{accessibility_connection, object_ref_parts};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tokio::time::timeout;
use zbus::Proxy;

pub const TEXT_TRANSACTION_INTERFACE: &str = "org.codex.ComputerUse.TextTransaction1";
pub const TEXT_TRANSACTION_METHOD: &str = "Commit";
pub const TEXT_TRANSACTION_SCHEMA_VERSION: u32 = 1;
const TEXT_TRANSACTION_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, Deserialize, Serialize, JsonSchema, PartialEq, Eq)]
pub struct TextSelection {
    pub start_offset: i32,
    pub end_offset: i32,
}

#[derive(Debug, Clone, Serialize)]
pub struct TextTransactionCommitRequest {
    pub schema_version: u32,
    pub operation_id: String,
    pub task_id: String,
    pub turn_id: String,
    pub expected_text_sha256: String,
    pub expected_character_count: i32,
    pub expected_caret_offset: Option<i32>,
    pub expected_selections: Vec<TextSelection>,
    pub range_start: i32,
    pub range_end: i32,
    pub replacement_base64: String,
    pub replacement_sha256: String,
    pub replacement_character_count: i32,
    pub replace_authorized: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TextTransactionCommitResponse {
    #[serde(default)]
    pub schema_version: Option<u32>,
    #[serde(default)]
    pub committed: bool,
    #[serde(default)]
    pub text_sha256: Option<String>,
    #[serde(default)]
    pub character_count: Option<i32>,
    #[serde(default)]
    pub caret_offset: Option<i32>,
    #[serde(default)]
    pub selections: Option<Vec<TextSelection>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextTransactionError {
    /// The target does not expose the exact interface or method. No mutation
    /// was attempted by this client; the target may still have received an
    /// introspection request only.
    Unavailable,
    /// The target explicitly rejected the conditional transaction. The
    /// provider contract requires no mutation for this result.
    Rejected,
    /// The call may have been delivered and its outcome is unknown. Never
    /// retry it.
    Uncertain,
}

impl TextTransactionError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::Unavailable => "target_owned_transaction_unavailable",
            Self::Rejected => "target_owned_transaction_rejected",
            Self::Uncertain => "commit_unknown",
        }
    }
}

fn unavailable_error(error: &zbus::Error) -> bool {
    match error {
        zbus::Error::InterfaceNotFound => true,
        zbus::Error::MethodError(name, _, _) => matches!(
            name.as_str(),
            "org.freedesktop.DBus.Error.UnknownInterface"
                | "org.freedesktop.DBus.Error.UnknownMethod"
                | "org.freedesktop.DBus.Error.ServiceUnknown"
                | "org.freedesktop.DBus.Error.NameHasNoOwner"
                | "org.freedesktop.DBus.Error.NotSupported"
        ),
        _ => false,
    }
}

fn transaction_interface_from_introspection(
    result: Result<String, zbus::fdo::Error>,
) -> Result<bool, String> {
    match result {
        Ok(xml) => Ok(xml.contains(TEXT_TRANSACTION_INTERFACE)),
        // An absent service, owner, or introspection method does not prove
        // that the editor lacks the transaction interface. Do not silently
        // fall back to keyboard input after any introspection failure.
        Err(_) => Err("the target transaction interface could not be inspected".to_string()),
    }
}

/// Whether the resolved editor advertises the target-owned transaction
/// interface. Introspection is read-only and cannot mutate the editor.
pub async fn target_owned_transaction_available(object_ref_id: &str) -> Result<bool, String> {
    let connection = accessibility_connection()
        .await
        .map_err(|_| "the accessibility bus is unavailable".to_string())?;
    let (bus_name, object_path) = object_ref_parts(object_ref_id)
        .map_err(|_| "the resolved editor object reference is invalid".to_string())?;
    let proxy = Proxy::new(
        connection.connection(),
        bus_name,
        object_path,
        TEXT_TRANSACTION_INTERFACE,
    )
    .await
    .map_err(|error| {
        if unavailable_error(&error) {
            "the target does not expose the conditional editor transaction interface".to_string()
        } else {
            "the target transaction interface could not be inspected".to_string()
        }
    })?;
    transaction_interface_from_introspection(proxy.introspect().await)
}

/// Invoke the target-owned conditional transaction exactly once. The response
/// is validated by the caller against the expected new draft before success is
/// reported.
pub async fn commit_target_owned_text_transaction(
    object_ref_id: &str,
    request: &TextTransactionCommitRequest,
) -> Result<TextTransactionCommitResponse, TextTransactionError> {
    let connection = accessibility_connection()
        .await
        .map_err(|_| TextTransactionError::Unavailable)?;
    let (bus_name, object_path) =
        object_ref_parts(object_ref_id).map_err(|_| TextTransactionError::Unavailable)?;
    let proxy = Proxy::new(
        connection.connection(),
        bus_name,
        object_path,
        TEXT_TRANSACTION_INTERFACE,
    )
    .await
    .map_err(|error| {
        if unavailable_error(&error) {
            TextTransactionError::Unavailable
        } else {
            TextTransactionError::Uncertain
        }
    })?;
    let request_json = serde_json::to_string(request).map_err(|_| TextTransactionError::Uncertain)?;
    let reply = match timeout(
        TEXT_TRANSACTION_TIMEOUT,
        proxy.call::<_, _, String>(TEXT_TRANSACTION_METHOD, &(request_json,)),
    )
    .await
    {
        Ok(Ok(reply)) => reply,
        Ok(Err(error)) => {
            return Err(if unavailable_error(&error) {
                TextTransactionError::Unavailable
            } else {
                TextTransactionError::Uncertain
            });
        }
        Err(_) => return Err(TextTransactionError::Uncertain),
    };
    let response: TextTransactionCommitResponse =
        serde_json::from_str(&reply).map_err(|_| TextTransactionError::Uncertain)?;
    if response.schema_version != Some(TEXT_TRANSACTION_SCHEMA_VERSION) {
        return Err(TextTransactionError::Uncertain);
    }
    if !response.committed {
        return Err(TextTransactionError::Rejected);
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_owned_transaction_codes_are_closed_and_stable() {
        assert_eq!(
            TextTransactionError::Unavailable.code(),
            "target_owned_transaction_unavailable"
        );
        assert_eq!(
            TextTransactionError::Rejected.code(),
            "target_owned_transaction_rejected"
        );
        assert_eq!(TextTransactionError::Uncertain.code(), "commit_unknown");
    }

    #[test]
    fn introspection_errors_never_become_a_practical_input_fallback() {
        assert_eq!(transaction_interface_from_introspection(Ok("<node/>".to_string())), Ok(false));
        assert_eq!(transaction_interface_from_introspection(Ok(TEXT_TRANSACTION_INTERFACE.to_string())), Ok(true));
        for error in [
            zbus::fdo::Error::ServiceUnknown("gone".into()),
            zbus::fdo::Error::NameHasNoOwner("gone".into()),
            zbus::fdo::Error::UnknownMethod("unavailable".into()),
            zbus::fdo::Error::NotSupported("unavailable".into()),
        ] {
            assert!(transaction_interface_from_introspection(Err(error)).is_err());
        }
    }

    #[test]
    fn commit_request_serializes_expected_state_without_private_target_selectors() {
        let request = TextTransactionCommitRequest {
            schema_version: TEXT_TRANSACTION_SCHEMA_VERSION,
            operation_id: "draft-1".to_string(),
            task_id: "00000000-0000-7000-8000-000000000001".to_string(),
            turn_id: "00000000-0000-7000-8000-000000000002".to_string(),
            expected_text_sha256: "a".repeat(64),
            expected_character_count: 5,
            expected_caret_offset: Some(5),
            expected_selections: vec![TextSelection {
                start_offset: 2,
                end_offset: 2,
            }],
            range_start: 5,
            range_end: 5,
            replacement_base64: "8J+agA==".to_string(),
            replacement_sha256: "b".repeat(64),
            replacement_character_count: 1,
            replace_authorized: false,
        };
        let value = serde_json::to_string(&request).unwrap();
        assert!(value.contains("\"schema_version\":1"));
        assert!(value.contains("\"range_start\":5"));
        assert!(!value.contains("editor"));
        assert!(!value.contains("context"));
    }

    #[test]
    fn provider_response_requires_commit_and_exact_schema() {
        let rejected: TextTransactionCommitResponse =
            serde_json::from_str(r#"{"schema_version":1,"committed":false}"#).unwrap();
        assert!(!rejected.committed);
        let malformed: Result<TextTransactionCommitResponse, _> =
            serde_json::from_str(r#"{"committed":true}"#);
        assert!(malformed.is_ok(), "schema is validated by the caller");
    }
}
