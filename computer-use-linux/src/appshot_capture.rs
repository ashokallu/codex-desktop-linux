use anyhow::{anyhow, Context, Result};
use std::fmt::Display;

pub(crate) trait AppshotCaptureOperations {
    type Capture;
    type MonitorFailure: Display;

    async fn validate(&mut self) -> Result<()>;
    async fn acquire(&mut self) -> Result<()>;
    async fn checkpoint(&mut self) -> std::result::Result<(), Self::MonitorFailure>;
    async fn preflight_focus(&mut self) -> Result<()>;
    async fn focus_selected(&mut self) -> Result<()>;
    async fn capture(&mut self) -> Result<Self::Capture>;
    async fn restore(&mut self) -> Result<()>;
    async fn release(&mut self) -> Result<()>;
    async fn pause(&mut self, failure: &Self::MonitorFailure) -> Result<()>;
}

enum TransactionFailure<M> {
    Operation(anyhow::Error),
    Monitor {
        failure: M,
        prior: Option<anyhow::Error>,
    },
}

pub(crate) async fn run_appshot_capture_transaction<O>(operations: &mut O) -> Result<O::Capture>
where
    O: AppshotCaptureOperations,
{
    operations.validate().await?;
    operations.acquire().await?;

    match run_acquired_transaction(operations).await {
        Ok(capture) => {
            operations.release().await.context(
                "AppShot capture completed, but the native UI lease did not close cleanly",
            )?;
            Ok(capture)
        }
        Err(TransactionFailure::Operation(error)) => match operations.release().await {
            Ok(()) => Err(error),
            Err(release_error) => Err(anyhow!(
                "{error:#}; native UI lease cleanup also failed: {release_error:#}"
            )),
        },
        Err(TransactionFailure::Monitor { failure, prior }) => {
            let pause_result = operations.pause(&failure).await;
            let message = match prior {
                Some(prior) => format!(
                    "{prior:#}; AppShot stopped after native takeover monitoring failed: {failure}"
                ),
                None => {
                    format!("AppShot stopped after native takeover monitoring failed: {failure}")
                }
            };
            match pause_result {
                Ok(()) => Err(anyhow!(message)),
                Err(pause_error) => Err(anyhow!(
                    "{message}; fail-closed monitor cleanup also failed: {pause_error:#}"
                )),
            }
        }
    }
}

async fn run_acquired_transaction<O>(
    operations: &mut O,
) -> std::result::Result<O::Capture, TransactionFailure<O::MonitorFailure>>
where
    O: AppshotCaptureOperations,
{
    operations
        .checkpoint()
        .await
        .map_err(|failure| TransactionFailure::Monitor {
            failure,
            prior: None,
        })?;

    if let Err(error) = operations.preflight_focus().await {
        return match operations.checkpoint().await {
            Ok(()) => Err(TransactionFailure::Operation(error)),
            Err(failure) => Err(TransactionFailure::Monitor {
                failure,
                prior: Some(error),
            }),
        };
    }

    if let Err(error) = operations.focus_selected().await {
        return Err(recover_after_focus(operations, error).await);
    }

    operations
        .checkpoint()
        .await
        .map_err(|failure| TransactionFailure::Monitor {
            failure,
            prior: None,
        })?;

    let capture = match operations.capture().await {
        Ok(capture) => capture,
        Err(error) => return Err(recover_after_focus(operations, error).await),
    };

    operations
        .checkpoint()
        .await
        .map_err(|failure| TransactionFailure::Monitor {
            failure,
            prior: None,
        })?;

    if let Err(error) = operations.restore().await {
        let error = error.context("could not restore the AppShot return window");
        return match operations.checkpoint().await {
            Ok(()) => Err(TransactionFailure::Operation(error)),
            Err(failure) => Err(TransactionFailure::Monitor {
                failure,
                prior: Some(error),
            }),
        };
    }

    operations
        .checkpoint()
        .await
        .map_err(|failure| TransactionFailure::Monitor {
            failure,
            prior: None,
        })?;
    Ok(capture)
}

async fn recover_after_focus<O>(
    operations: &mut O,
    primary: anyhow::Error,
) -> TransactionFailure<O::MonitorFailure>
where
    O: AppshotCaptureOperations,
{
    if let Err(failure) = operations.checkpoint().await {
        return TransactionFailure::Monitor {
            failure,
            prior: Some(primary),
        };
    }

    match operations.restore().await {
        Ok(()) => TransactionFailure::Operation(primary),
        Err(restore_error) => {
            let combined = anyhow!(
                "{primary:#}; AppShot return-window restoration also failed: {restore_error:#}"
            );
            match operations.checkpoint().await {
                Ok(()) => TransactionFailure::Operation(combined),
                Err(failure) => TransactionFailure::Monitor {
                    failure,
                    prior: Some(combined),
                },
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct FakeOperations {
        events: Vec<&'static str>,
        checkpoint_count: usize,
        takeover_at_checkpoint: Option<usize>,
        fail_capture: bool,
        fail_focus_preflight: bool,
        fail_restore: bool,
        fail_release: bool,
    }

    impl AppshotCaptureOperations for FakeOperations {
        type Capture = &'static str;
        type MonitorFailure = &'static str;

        async fn validate(&mut self) -> Result<()> {
            self.events.push("validate");
            Ok(())
        }

        async fn acquire(&mut self) -> Result<()> {
            self.events.push("acquire");
            Ok(())
        }

        async fn checkpoint(&mut self) -> std::result::Result<(), Self::MonitorFailure> {
            self.checkpoint_count += 1;
            self.events.push("checkpoint");
            if self.takeover_at_checkpoint == Some(self.checkpoint_count) {
                Err("human takeover")
            } else {
                Ok(())
            }
        }

        async fn focus_selected(&mut self) -> Result<()> {
            self.events.push("focus");
            Ok(())
        }

        async fn preflight_focus(&mut self) -> Result<()> {
            self.events.push("focus-preflight");
            if self.fail_focus_preflight {
                Err(anyhow!("focus changed before transfer"))
            } else {
                Ok(())
            }
        }

        async fn capture(&mut self) -> Result<Self::Capture> {
            self.events.push("capture");
            if self.fail_capture {
                Err(anyhow!("capture failed"))
            } else {
                Ok("png")
            }
        }

        async fn restore(&mut self) -> Result<()> {
            self.events.push("restore");
            if self.fail_restore {
                Err(anyhow!("restore failed"))
            } else {
                Ok(())
            }
        }

        async fn release(&mut self) -> Result<()> {
            self.events.push("release");
            if self.fail_release {
                Err(anyhow!("release failed"))
            } else {
                Ok(())
            }
        }

        async fn pause(&mut self, _failure: &Self::MonitorFailure) -> Result<()> {
            self.events.push("pause");
            Ok(())
        }
    }

    #[tokio::test]
    async fn success_restores_focus_before_releasing_the_lease() {
        let mut operations = FakeOperations::default();

        let capture = run_appshot_capture_transaction(&mut operations)
            .await
            .unwrap();

        assert_eq!(capture, "png");
        assert_eq!(
            operations.events,
            [
                "validate",
                "acquire",
                "checkpoint",
                "focus-preflight",
                "focus",
                "checkpoint",
                "capture",
                "checkpoint",
                "restore",
                "checkpoint",
                "release",
            ]
        );
    }

    #[tokio::test]
    async fn capture_failure_restores_focus_and_releases_the_lease() {
        let mut operations = FakeOperations {
            fail_capture: true,
            ..Default::default()
        };

        let error = run_appshot_capture_transaction(&mut operations)
            .await
            .unwrap_err();

        assert!(error.to_string().contains("capture failed"));
        assert_eq!(
            operations.events,
            [
                "validate",
                "acquire",
                "checkpoint",
                "focus-preflight",
                "focus",
                "checkpoint",
                "capture",
                "checkpoint",
                "restore",
                "release",
            ]
        );
    }

    #[tokio::test]
    async fn takeover_after_focus_suppresses_automatic_restore_and_persists_pause() {
        let mut operations = FakeOperations {
            takeover_at_checkpoint: Some(2),
            ..Default::default()
        };

        let error = run_appshot_capture_transaction(&mut operations)
            .await
            .unwrap_err();

        assert!(error.to_string().contains("human takeover"));
        assert_eq!(
            operations.events,
            [
                "validate",
                "acquire",
                "checkpoint",
                "focus-preflight",
                "focus",
                "checkpoint",
                "pause",
            ]
        );
    }

    #[tokio::test]
    async fn focus_preflight_failure_releases_without_reclaiming_focus() {
        let mut operations = FakeOperations {
            fail_focus_preflight: true,
            ..Default::default()
        };

        let error = run_appshot_capture_transaction(&mut operations)
            .await
            .unwrap_err();

        assert!(error.to_string().contains("focus changed before transfer"));
        assert_eq!(
            operations.events,
            [
                "validate",
                "acquire",
                "checkpoint",
                "focus-preflight",
                "checkpoint",
                "release",
            ]
        );
    }

    #[tokio::test]
    async fn takeover_that_causes_preflight_failure_pauses_without_reclaiming_focus() {
        let mut operations = FakeOperations {
            takeover_at_checkpoint: Some(2),
            fail_focus_preflight: true,
            ..Default::default()
        };

        let error = run_appshot_capture_transaction(&mut operations)
            .await
            .unwrap_err();

        assert!(error.to_string().contains("human takeover"));
        assert_eq!(
            operations.events,
            [
                "validate",
                "acquire",
                "checkpoint",
                "focus-preflight",
                "checkpoint",
                "pause",
            ]
        );
    }

    #[tokio::test]
    async fn restoration_failure_still_releases_the_lease_without_delivering_capture() {
        let mut operations = FakeOperations {
            fail_restore: true,
            ..Default::default()
        };

        let error = run_appshot_capture_transaction(&mut operations)
            .await
            .unwrap_err();

        assert!(format!("{error:#}").contains("restore failed"));
        assert_eq!(operations.events.last(), Some(&"release"));
    }

    #[tokio::test]
    async fn lease_release_failure_invalidates_an_otherwise_complete_capture() {
        let mut operations = FakeOperations {
            fail_release: true,
            ..Default::default()
        };

        let error = run_appshot_capture_transaction(&mut operations)
            .await
            .unwrap_err();

        assert!(error.to_string().contains("lease did not close cleanly"));
    }
}
