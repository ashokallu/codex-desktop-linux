//! Rebuild the custom native package from a verified official `.deb`.

use crate::{
    config::{effective_feature_config_path, RuntimeConfig, RuntimePaths},
    install::{self, PackageKind},
    rollback,
    state::{ArtifactPaths, PersistedState, UpdateStatus},
};
use anyhow::{Context, Result};
use chrono::Utc;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Seek, SeekFrom, Write},
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    },
    path::{Path, PathBuf},
};
use tokio::{
    fs as async_fs,
    io::{AsyncBufReadExt, BufReader},
    process::Command,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildArtifacts {
    pub workspace_dir: PathBuf,
    pub package_path: PathBuf,
}

const REQUIRED_BUNDLE_ENTRIES: &[&str] = &[
    "install.sh",
    "launcher",
    "scripts/build-deb.sh",
    "scripts/build-rpm.sh",
    "scripts/build-pacman.sh",
    "scripts/patch-linux-window-ui.js",
    "scripts/lib",
    "scripts/patches",
    "packaging/linux",
    "assets",
    "linux-features",
];

const ASAR_TOOLCHAIN_DIR: &str = "asar-toolchain";
const OPTIONAL_BUNDLE_ENTRIES: &[&str] = &[
    "target",
    "global-dictation-linux",
    "plugins",
    "scripts/acp",
    ASAR_TOOLCHAIN_DIR,
];

const BUILDER_SOURCE_INFO: &str = ".codex-linux/source-info.json";

const STRUCTURED_USER_DECISIONS_ARTIFACT_DIR: &str =
    "linux-features/structured-user-decisions/target/release";

#[derive(Deserialize)]
struct StructuredUserDecisionsProvenance {
    sha256: String,
}

pub async fn build_update(
    config: &RuntimeConfig,
    state: &mut PersistedState,
    paths: &RuntimePaths,
    candidate_version: &str,
    upstream_package: &Path,
) -> Result<BuildArtifacts> {
    let workspace = config
        .workspace_root
        .join("workspaces")
        .join(safe_component(candidate_version));
    if workspace.exists() {
        rollback::preserve_before_workspace_cleanup(state, paths, &workspace)?;
        fs::remove_dir_all(&workspace)?;
    }
    let bundle = workspace.join("builder");
    let app = workspace.join("codex-app");
    let dist = workspace.join("dist");
    let logs = workspace.join("logs");
    fs::create_dir_all(&logs)?;
    let temp = prepare_workspace_temp(&workspace)?;

    state.status = UpdateStatus::PreparingWorkspace;
    state.artifact_paths.workspace_dir = Some(workspace.clone());
    state.save_updater(&paths.state_file)?;
    copy_builder_bundle(&config.builder_bundle_root, &bundle)?;

    state.status = UpdateStatus::PatchingApp;
    state.save_updater(&paths.state_file)?;
    let mut install = Command::new(bundle.join("install.sh"));
    install
        .arg(upstream_package)
        .env("CODEX_APP_ID", install::PACKAGE_NAME)
        .env("CODEX_INSTALL_TRANSACTION_ACTIVE", "1")
        .env("CODEX_INSTALL_DIR", &app)
        .env("CODEX_UPSTREAM_LINUX_REPOSITORY", &config.repository_url)
        .env(
            "CODEX_PATCH_REPORT_JSON",
            workspace.join("reports/patch-report.json"),
        )
        .env("TMPDIR", &temp)
        .current_dir(&bundle);
    if let Some(config_path) = effective_feature_config_path(config) {
        install.env("CODEX_LINUX_FEATURES_CONFIG", config_path);
    }
    let structured_cli_sha256 = structured_user_decisions_expected_sha256(&bundle)?;
    configure_structured_user_decisions(&mut install, structured_cli_sha256.as_deref());
    configure_asar_toolchain(&mut install, &bundle, &config.app_executable_path)?;
    run_logged(&mut install, &logs.join("install.log")).await?;

    state.status = UpdateStatus::BuildingPackage;
    state.save_updater(&paths.state_file)?;
    let script = match PackageKind::detect() {
        PackageKind::Deb => "scripts/build-deb.sh",
        PackageKind::Rpm => "scripts/build-rpm.sh",
        PackageKind::Pacman => "scripts/build-pacman.sh",
    };
    let current_exe = std::env::current_exe()?;
    let updater_binary = install::resolve_updater_binary_for_build(&current_exe);
    let mut package = Command::new(bundle.join(script));
    package
        .env("PACKAGE_NAME", install::PACKAGE_NAME)
        .env("PACKAGE_WITH_UPDATER", "1")
        .env("PACKAGE_VERSION", package_version())
        .env("APP_DIR_OVERRIDE", &app)
        .env("DIST_DIR_OVERRIDE", &dist)
        .env("UPDATER_BINARY_SOURCE", updater_binary)
        .env(
            "UPDATER_SERVICE_SOURCE",
            bundle.join("packaging/linux/codex-update-manager.service"),
        )
        .env("TMPDIR", &temp)
        .current_dir(&bundle);
    if let Some(config_path) = effective_feature_config_path(config) {
        package.env("CODEX_LINUX_FEATURES_CONFIG", config_path);
    }
    configure_structured_user_decisions(&mut package, structured_cli_sha256.as_deref());
    configure_asar_toolchain(&mut package, &bundle, &config.app_executable_path)?;
    run_logged(&mut package, &logs.join("package.log")).await?;

    let package_path = find_package(&dist)?;
    state.status = UpdateStatus::ReadyToInstall;
    state.artifact_paths = ArtifactPaths {
        upstream_package_path: Some(upstream_package.to_path_buf()),
        workspace_dir: Some(workspace.clone()),
        package_path: Some(package_path.clone()),
        package_candidate_sha256: state.upstream_package_sha256.clone(),
        rollback_package_path: state.artifact_paths.rollback_package_path.clone(),
    };
    state.save_updater(&paths.state_file)?;
    Ok(BuildArtifacts {
        workspace_dir: workspace,
        package_path,
    })
}

fn prepare_workspace_temp(workspace: &Path) -> Result<PathBuf> {
    let temp = workspace.join("tmp");
    fs::create_dir_all(&temp)?;
    fs::set_permissions(&temp, fs::Permissions::from_mode(0o700))?;
    Ok(temp)
}

fn package_version() -> String {
    Utc::now().format("%Y.%m.%d.%H%M%S").to_string()
}

fn safe_component(value: &str) -> String {
    value
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || ".+-_".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn copy_builder_bundle(source: &Path, destination: &Path) -> Result<()> {
    fs::create_dir_all(destination)?;
    for relative in REQUIRED_BUNDLE_ENTRIES {
        let from = source.join(relative);
        anyhow::ensure!(from.exists(), "update-builder is missing {relative}");
        copy_path(&from, &destination.join(relative))?;
    }
    for relative in OPTIONAL_BUNDLE_ENTRIES {
        let from = source.join(relative);
        if from.exists() {
            copy_path(&from, &destination.join(relative))?;
        }
    }
    copy_builder_source_info(source, destination)?;
    Ok(())
}

fn copy_builder_source_info(source: &Path, destination: &Path) -> Result<()> {
    const MAX_SOURCE_INFO_BYTES: u64 = 64 * 1024;
    let source_info_name = Path::new(BUILDER_SOURCE_INFO)
        .file_name()
        .context("update-builder source-info path is invalid")?;
    let metadata_dir = source.join(".codex-linux");
    let metadata_dir_metadata = match fs::symlink_metadata(&metadata_dir) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    anyhow::ensure!(
        !metadata_dir_metadata.file_type().is_symlink(),
        "update-builder metadata directory cannot be a symlink: {}",
        metadata_dir.display()
    );
    anyhow::ensure!(
        metadata_dir_metadata.is_dir(),
        "update-builder metadata path is not a directory: {}",
        metadata_dir.display()
    );
    let source_dir = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&metadata_dir)?;
    let opened_source_dir = source_dir.metadata()?;
    anyhow::ensure!(
        opened_source_dir.dev() == metadata_dir_metadata.dev()
            && opened_source_dir.ino() == metadata_dir_metadata.ino(),
        "update-builder metadata directory changed while opening"
    );
    let source_info =
        PathBuf::from(format!("/proc/self/fd/{}", source_dir.as_raw_fd())).join(source_info_name);
    let source_info_metadata = match fs::symlink_metadata(&source_info) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    anyhow::ensure!(
        !source_info_metadata.file_type().is_symlink(),
        "update-builder source-info cannot be a symlink: {}",
        source_info.display()
    );
    anyhow::ensure!(
        source_info_metadata.is_file(),
        "update-builder source-info is not a regular file: {}",
        source_info.display()
    );
    let mut input = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(&source_info)?;
    let before = input.metadata()?;
    anyhow::ensure!(
        before.is_file()
            && before.nlink() == 1
            && before.len() <= MAX_SOURCE_INFO_BYTES
            && before.permissions().mode() & 0o7022 == 0
            && before.dev() == source_info_metadata.dev()
            && before.ino() == source_info_metadata.ino(),
        "update-builder source-info changed or is unsafe"
    );
    let mut bytes = Vec::new();
    (&mut input)
        .take(MAX_SOURCE_INFO_BYTES + 1)
        .read_to_end(&mut bytes)?;
    let after = input.metadata()?;
    let named_source = fs::symlink_metadata(&source_info)?;
    let current_source_dir = fs::symlink_metadata(&metadata_dir)?;
    anyhow::ensure!(
        bytes.len() as u64 == before.len()
            && before.dev() == after.dev()
            && before.ino() == after.ino()
            && before.len() == after.len()
            && before.mtime() == after.mtime()
            && before.mtime_nsec() == after.mtime_nsec()
            && before.ctime() == after.ctime()
            && before.ctime_nsec() == after.ctime_nsec()
            && before.mode() == after.mode()
            && before.nlink() == after.nlink()
            && before.dev() == named_source.dev()
            && before.ino() == named_source.ino()
            && before.mode() == named_source.mode()
            && before.len() == named_source.len()
            && before.mtime() == named_source.mtime()
            && before.mtime_nsec() == named_source.mtime_nsec()
            && before.ctime() == named_source.ctime()
            && before.ctime_nsec() == named_source.ctime_nsec()
            && !current_source_dir.file_type().is_symlink()
            && current_source_dir.dev() == opened_source_dir.dev()
            && current_source_dir.ino() == opened_source_dir.ino(),
        "update-builder source-info changed while reading"
    );

    let destination_dir = destination.join(".codex-linux");
    match fs::create_dir(&destination_dir) {
        Ok(()) => (),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(error) => return Err(error.into()),
    }
    let named_destination = fs::symlink_metadata(&destination_dir)?;
    anyhow::ensure!(
        named_destination.is_dir() && !named_destination.file_type().is_symlink(),
        "update-builder destination metadata directory is unsafe"
    );
    let destination_handle = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&destination_dir)?;
    let opened_destination = destination_handle.metadata()?;
    anyhow::ensure!(
        opened_destination.dev() == named_destination.dev()
            && opened_destination.ino() == named_destination.ino(),
        "update-builder destination metadata directory changed while opening"
    );
    let destination_info =
        PathBuf::from(format!("/proc/self/fd/{}", destination_handle.as_raw_fd()))
            .join(source_info_name);
    let mut output = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&destination_info)?;
    output.write_all(&bytes)?;
    output.set_permissions(before.permissions())?;
    output.sync_all()?;
    output.seek(SeekFrom::Start(0))?;
    let mut readback = Vec::new();
    (&mut output)
        .take(MAX_SOURCE_INFO_BYTES + 1)
        .read_to_end(&mut readback)?;
    let output_metadata = output.metadata()?;
    let named_output = fs::symlink_metadata(&destination_info)?;
    let current_destination = fs::symlink_metadata(&destination_dir)?;
    anyhow::ensure!(
        readback == bytes
            && output_metadata.is_file()
            && output_metadata.nlink() == 1
            && output_metadata.dev() == named_output.dev()
            && output_metadata.ino() == named_output.ino()
            && output_metadata.mode() == named_output.mode()
            && output_metadata.len() == named_output.len()
            && (output_metadata.permissions().mode() & 0o7777)
                == (before.permissions().mode() & 0o7777)
            && !current_destination.file_type().is_symlink()
            && current_destination.dev() == opened_destination.dev()
            && current_destination.ino() == opened_destination.ino(),
        "update-builder source-info changed while copying"
    );
    Ok(())
}

fn copy_path(source: &Path, destination: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(source)?;
    anyhow::ensure!(
        !metadata.file_type().is_symlink(),
        "update-builder entry cannot be a symlink: {}",
        source.display()
    );
    if metadata.is_dir() {
        fs::create_dir_all(destination)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            copy_path(&entry.path(), &destination.join(entry.file_name()))?;
        }
    } else {
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(source, destination)?;
        fs::set_permissions(destination, metadata.permissions())?;
    }
    Ok(())
}

fn structured_user_decisions_expected_sha256(bundle: &Path) -> Result<Option<String>> {
    let artifact_dir = bundle.join(STRUCTURED_USER_DECISIONS_ARTIFACT_DIR);
    if !artifact_dir.exists() {
        return Ok(None);
    }

    let binary = artifact_dir.join("codex");
    let provenance_path = artifact_dir.join("source-provenance.json");
    let provenance: StructuredUserDecisionsProvenance =
        serde_json::from_slice(&fs::read(&provenance_path).with_context(|| {
            format!(
                "Failed to read structured-user-decisions provenance {}",
                provenance_path.display()
            )
        })?)
        .context("Invalid structured-user-decisions source provenance")?;
    anyhow::ensure!(
        provenance.sha256.len() == 64
            && provenance
                .sha256
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
        "structured-user-decisions source provenance has an invalid sha256"
    );

    let mut source = fs::File::open(&binary).with_context(|| {
        format!(
            "Failed to open bundled structured-user-decisions CLI {}",
            binary.display()
        )
    })?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = source.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    let actual_sha256 = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    anyhow::ensure!(
        actual_sha256 == provenance.sha256,
        "bundled structured-user-decisions CLI does not match its source provenance"
    );

    Ok(Some(provenance.sha256))
}

fn configure_structured_user_decisions(command: &mut Command, expected_sha256: Option<&str>) {
    const EXPECTED_SHA256: &str = "CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256";
    match expected_sha256 {
        Some(digest) => command.env(EXPECTED_SHA256, digest),
        None => command.env_remove(EXPECTED_SHA256),
    };
}

fn configure_asar_toolchain(
    command: &mut Command,
    bundle: &Path,
    app_executable: &Path,
) -> Result<()> {
    let toolchain = bundle.join(ASAR_TOOLCHAIN_DIR);
    if !toolchain.exists() {
        return Ok(());
    }
    let asar = toolchain.join("asar");
    let node_bin = app_executable
        .parent()
        .context("installed app executable has no parent directory")?
        .join("resources/cua_node/bin");
    for tool in [&asar, &node_bin.join("node")] {
        let metadata = tool
            .metadata()
            .with_context(|| format!("managed updater tool is missing: {}", tool.display()))?;
        anyhow::ensure!(
            metadata.is_file() && metadata.permissions().mode() & 0o111 != 0,
            "managed updater tool is not executable: {}",
            tool.display()
        );
    }
    let path = std::env::var_os("PATH").unwrap_or_else(|| "/usr/bin:/bin".into());
    let path = std::env::join_paths(std::iter::once(node_bin).chain(std::env::split_paths(&path)))?;
    command.env("PATH", path).env("CODEX_ASAR_BIN", asar);
    Ok(())
}

async fn run_logged(command: &mut Command, log_path: &Path) -> Result<()> {
    if let Some(parent) = log_path.parent() {
        async_fs::create_dir_all(parent).await?;
    }
    command
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut child = command
        .spawn()
        .context("Failed to start update build command")?;
    let stdout = child.stdout.take().context("missing stdout")?;
    let stderr = child.stderr.take().context("missing stderr")?;
    let (out, err) = tokio::join!(read_stream(stdout), read_stream(stderr));
    let mut text = out?;
    text.push_str(&err?);
    async_fs::write(log_path, &text).await?;
    let status = child.wait().await?;
    anyhow::ensure!(
        status.success(),
        "update build command failed; see {}",
        log_path.display()
    );
    Ok(())
}

async fn read_stream<R: tokio::io::AsyncRead + Unpin>(stream: R) -> Result<String> {
    let mut reader = BufReader::new(stream);
    let mut value = String::new();
    while reader.read_line(&mut value).await? != 0 {}
    Ok(value)
}

fn find_package(dist: &Path) -> Result<PathBuf> {
    let mut matches = Vec::new();
    for entry in fs::read_dir(dist).with_context(|| format!("Failed to read {}", dist.display()))? {
        let entry = entry?;
        // Package builders may also emit a `latest` symlink. Count only the
        // actual package files, without following aliases or accepting directories.
        if !entry.file_type()?.is_file() {
            continue;
        }
        let path = entry.path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if name.ends_with(".deb")
            || name.ends_with(".rpm")
            || crate::install::is_pacman_package_file_name(name)
        {
            matches.push(path);
        }
    }
    anyhow::ensure!(
        matches.len() == 1,
        "expected one rebuilt package, found {}",
        matches.len()
    );
    Ok(matches.remove(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::os::unix::fs::symlink;
    use tempfile::tempdir;

    fn write_required_bundle_entries(source: &Path) {
        for relative in REQUIRED_BUNDLE_ENTRIES {
            let path = source.join(relative);
            if relative.ends_with(".sh") || relative.ends_with(".js") {
                fs::create_dir_all(path.parent().expect("required entry parent"))
                    .expect("required entry parent");
                fs::write(path, "fixture").expect("required file");
            } else {
                fs::create_dir_all(path).expect("required directory");
            }
        }
    }

    fn write_structured_user_decisions_artifact(bundle: &Path, binary: &[u8]) -> String {
        let artifact_dir = bundle.join(STRUCTURED_USER_DECISIONS_ARTIFACT_DIR);
        fs::create_dir_all(&artifact_dir).expect("artifact directory");
        fs::write(artifact_dir.join("codex"), binary).expect("binary");
        let sha256 = Sha256::digest(binary)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        fs::write(
            artifact_dir.join("source-provenance.json"),
            serde_json::to_vec(&json!({ "sha256": sha256 })).expect("provenance json"),
        )
        .expect("provenance");
        sha256
    }

    #[test]
    fn rebuild_verification_uses_the_configured_repository() -> Result<()> {
        let _env_guard = crate::test_util::env_lock();
        let _restore_env = crate::test_util::EnvRestoreGuard::capture(&[
            "CODEX_UPSTREAM_LINUX_REPOSITORY",
            "UPSTREAM_DEB",
        ]);
        std::env::set_var(
            "CODEX_UPSTREAM_LINUX_REPOSITORY",
            "https://unrelated-inherited.invalid/deb",
        );
        std::env::remove_var("UPSTREAM_DEB");
        let runtime = tokio::runtime::Runtime::new()?;
        let root = tempdir()?;
        let paths = RuntimePaths {
            config_file: root.path().join("config/config.toml"),
            state_file: root.path().join("state/state.json"),
            log_file: root.path().join("state/service.log"),
            cache_dir: root.path().join("cache"),
            state_dir: root.path().join("state"),
            config_dir: root.path().join("config"),
        };
        paths.ensure_dirs()?;
        let source = root.path().join("builder-source");
        for relative in REQUIRED_BUNDLE_ENTRIES {
            let path = source.join(relative);
            if path.extension().is_some() {
                fs::create_dir_all(path.parent().unwrap())?;
                fs::write(&path, "fixture")?;
            } else {
                fs::create_dir_all(path)?;
            }
        }
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        for helper in ["install-helpers.sh", "upstream-linux-package.sh"] {
            fs::copy(
                repo.join("scripts/lib").join(helper),
                source.join("scripts/lib").join(helper),
            )?;
        }
        // Exercise the production shell resolver through the real build_update
        // command path. External package/control verification is a fixture spy;
        // the source-verifier tests cover its cryptographic checks separately.
        fs::write(
            source.join("install.sh"),
            r#"#!/bin/bash
set -euo pipefail
SCRIPT_DIR="$PWD"
WORK_DIR="$(mktemp -d)"
ARCH=amd64
. "$SCRIPT_DIR/scripts/lib/install-helpers.sh"
. "$SCRIPT_DIR/scripts/lib/upstream-linux-package.sh"
dpkg-deb() {
    case "$3" in
        Package) printf 'chatgpt\n' ;;
        Version) printf '26.1021.22027\n' ;;
        Architecture) printf 'amd64\n' ;;
        *) return 1 ;;
    esac
}
parse_args "$@"
mkdir -p "$CODEX_INSTALL_DIR"
resolve_upstream_linux_package "$CODEX_INSTALL_DIR/upstream.json"
"#,
        )?;
        fs::set_permissions(source.join("install.sh"), fs::Permissions::from_mode(0o755))?;
        fs::write(
            source.join("scripts/lib/upstream-linux-package.js"),
            r#"const fs = require('node:fs');
const args = process.argv.slice(2);
const option = name => args[args.indexOf(name) + 1];
fs.writeFileSync(process.env.CODEX_INSTALL_DIR + '/verifier-args.json', JSON.stringify(args));
fs.writeFileSync(option('--metadata'), '{}');
console.log(option('--local-package'));
"#,
        )?;
        for script in ["build-deb.sh", "build-rpm.sh", "build-pacman.sh"] {
            let script = source.join("scripts").join(script);
            fs::write(
                &script,
                "#!/bin/sh\nset -eu\nmkdir -p \"$DIST_DIR_OVERRIDE\"\nprintf fixture > \"$DIST_DIR_OVERRIDE/candidate.deb\"\n",
            )?;
            fs::set_permissions(script, fs::Permissions::from_mode(0o755))?;
        }
        let upstream = root.path().join("upstream.deb");
        fs::write(&upstream, b"package fixture")?;
        let mut config = RuntimeConfig::default_with_paths(&paths);
        config.builder_bundle_root = source;
        for repository in [
            "https://review-mirror.invalid/openai".to_owned(),
            RuntimeConfig::default().repository_url,
        ] {
            config.repository_url = repository;
            let artifacts = runtime.block_on(build_update(
                &config,
                &mut PersistedState::new(true),
                &paths,
                "repository-fixture",
                &upstream,
            ))?;
            let args: Vec<String> = serde_json::from_slice(&fs::read(
                artifacts.workspace_dir.join("codex-app/verifier-args.json"),
            )?)?;
            let repository_index = args.iter().position(|arg| arg == "--repository").unwrap();
            assert_eq!(args[repository_index + 1], config.repository_url);
            let package_index = args
                .iter()
                .position(|arg| arg == "--local-package")
                .unwrap();
            assert_eq!(args[package_index + 1], upstream.to_str().unwrap());
            assert!(artifacts.package_path.is_file());
        }
        Ok(())
    }

    #[test]
    fn find_package_accepts_each_supported_native_format() -> Result<()> {
        for suffix in [
            ".deb",
            ".rpm",
            ".pkg.tar.zst",
            ".pkg.tar.xz",
            ".pkg.tar.gz",
            ".pkg.tar.bz2",
            ".pkg.tar.lz",
            ".pkg.tar.lz4",
            ".pkg.tar.lz5",
        ] {
            let dist = tempdir()?;
            let package = dist.path().join(format!("rosterloom-1{suffix}"));
            fs::write(&package, b"package fixture")?;
            assert_eq!(find_package(dist.path())?, package);
        }
        Ok(())
    }

    #[test]
    fn find_package_ignores_package_named_directories() -> Result<()> {
        let dist = tempdir()?;
        let package = dist.path().join("rosterloom-1.deb");
        fs::write(&package, b"package fixture")?;
        for name in ["staging.deb", "staging.rpm", "staging.pkg.tar.zst"] {
            fs::create_dir(dist.path().join(name))?;
        }
        assert_eq!(find_package(dist.path())?, package);
        Ok(())
    }

    #[test]
    fn find_package_ignores_sidecars_and_unrelated_files() -> Result<()> {
        let dist = tempdir()?;
        let package = dist.path().join("rosterloom-1.pkg.tar.zst");
        fs::write(&package, b"package fixture")?;
        for name in [
            "rosterloom-1.pkg.tar.zst.sig",
            "rosterloom-1.pkg.tar.zst.sha256",
            "rosterloom-1.pkg.tar.zst.part",
            "report.pkg.tar.json",
            "rosterloom-1.deb.sig",
            "rosterloom-1.rpm.sig",
            "build.log",
        ] {
            fs::write(dist.path().join(name), b"not a package")?;
        }
        assert_eq!(find_package(dist.path())?, package);
        Ok(())
    }

    #[test]
    fn find_package_rejects_missing_or_symlink_only_packages() -> Result<()> {
        let root = tempdir()?;
        let dist = root.path().join("dist");
        fs::create_dir(&dist)?;
        assert_eq!(
            find_package(&dist).unwrap_err().to_string(),
            "expected one rebuilt package, found 0"
        );

        let outside = root.path().join("outside.pkg.tar.zst");
        fs::write(&outside, b"outside fixture")?;
        symlink(&outside, dist.join("rosterloom-latest.pkg.tar.zst"))?;
        assert_eq!(
            find_package(&dist).unwrap_err().to_string(),
            "expected one rebuilt package, found 0"
        );
        Ok(())
    }

    #[test]
    fn workspace_component_never_contains_separators() {
        assert_eq!(safe_component("26.1/../../x"), "26.1_.._.._x");
    }

    #[test]
    fn build_temp_directory_is_private_and_workspace_scoped() {
        let workspace = scratch_dir("workspace-temp");
        let temp = prepare_workspace_temp(&workspace).expect("workspace temp");
        assert_eq!(temp, workspace.join("tmp"));
        assert_eq!(
            fs::metadata(&temp)
                .expect("temp metadata")
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        fs::remove_dir_all(workspace).expect("cleanup");
    }

    fn scratch_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "codex-find-package-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos(),
        ));
        fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    #[test]
    #[cfg(unix)]
    fn find_package_ignores_latest_alias_symlink() {
        // build-pacman.sh writes rosterloom-latest.pkg.tar.zst as a symlink
        // next to the real artifact; it must not count as a second package.
        let dist = scratch_dir("latest-alias");
        let real = dist.join("rosterloom-2026.09.03.120000-1-x86_64.pkg.tar.zst");
        fs::write(&real, b"package").expect("real package");
        std::os::unix::fs::symlink(
            real.file_name().expect("file name"),
            dist.join("rosterloom-latest.pkg.tar.zst"),
        )
        .expect("latest symlink");

        let found = find_package(&dist).expect("exactly one real package");
        assert_eq!(found, real);

        fs::remove_dir_all(&dist).expect("cleanup");
    }

    #[test]
    fn find_package_still_rejects_two_real_packages() {
        let dist = scratch_dir("two-real");
        fs::write(
            dist.join("rosterloom-2026.09.03.120000-1-x86_64.pkg.tar.zst"),
            b"a",
        )
        .expect("first package");
        fs::write(
            dist.join("rosterloom-2026.09.03.130000-1-x86_64.pkg.tar.zst"),
            b"b",
        )
        .expect("second package");

        let error = find_package(&dist).expect_err("ambiguous dist must fail");
        assert!(
            error.to_string().contains("found 2"),
            "unexpected error: {error}"
        );

        fs::remove_dir_all(&dist).expect("cleanup");
    }

    #[test]
    fn builder_bundle_copies_optional_prebuilt_artifacts_without_requiring_them() {
        let root = std::env::temp_dir().join(format!(
            "codex-builder-bundle-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos(),
        ));
        let source = root.join("source");
        let empty_destination = root.join("empty");
        write_required_bundle_entries(&source);
        copy_builder_bundle(&source, &empty_destination).expect("feature-free bundle copy");
        assert!(!empty_destination.join("target").exists());
        assert!(!empty_destination.join("global-dictation-linux").exists());
        assert!(!empty_destination.join("scripts/acp").exists());

        let helper = source.join("target/release/helper");
        fs::create_dir_all(helper.parent().expect("helper parent")).expect("helper directory");
        fs::write(&helper, "binary").expect("helper");
        fs::create_dir_all(source.join("scripts/acp")).expect("ACP closure directory");
        fs::write(source.join("scripts/acp/project-tools-bundle.mjs"), "fixture closure")
            .expect("ACP closure");
        let enabled_destination = root.join("enabled");
        copy_builder_bundle(&source, &enabled_destination).expect("feature bundle copy");
        assert_eq!(
            fs::read_to_string(enabled_destination.join("scripts/acp/project-tools-bundle.mjs"))
                .expect("copied ACP closure"),
            "fixture closure"
        );
        assert_eq!(
            fs::read_to_string(enabled_destination.join("target/release/helper"))
                .expect("copied helper"),
            "binary"
        );
        fs::remove_dir_all(root).expect("cleanup");
    }

    #[test]
    fn builder_bundle_copies_source_info_bytes_without_other_metadata() -> Result<()> {
        let root = tempdir()?;
        let source = root.path().join("source");
        let destination = root.path().join("destination");
        write_required_bundle_entries(&source);
        let metadata_dir = source.join(".codex-linux");
        fs::create_dir_all(&metadata_dir)?;
        let source_info: &[u8] = b"\x00source-info\xff\n";
        fs::write(metadata_dir.join("source-info.json"), source_info)?;
        fs::set_permissions(
            metadata_dir.join("source-info.json"),
            fs::Permissions::from_mode(0o640),
        )?;
        fs::write(metadata_dir.join("unrelated.json"), b"not copied")?;
        fs::create_dir_all(metadata_dir.join("features"))?;
        fs::write(metadata_dir.join("features/unrelated"), b"not copied")?;

        copy_builder_bundle(&source, &destination)?;

        assert_eq!(
            fs::read(destination.join(BUILDER_SOURCE_INFO)).expect("copied source-info"),
            source_info
        );
        assert_eq!(
            fs::metadata(destination.join(BUILDER_SOURCE_INFO))?
                .permissions()
                .mode()
                & 0o7777,
            0o640
        );
        assert!(!destination.join(".codex-linux/unrelated.json").exists());
        assert!(!destination.join(".codex-linux/features").exists());
        Ok(())
    }

    #[test]
    fn builder_bundle_allows_absent_source_info() -> Result<()> {
        let root = tempdir()?;
        let source = root.path().join("source");
        let destination = root.path().join("destination");
        write_required_bundle_entries(&source);
        let metadata_dir = source.join(".codex-linux");
        fs::create_dir_all(&metadata_dir)?;
        fs::write(metadata_dir.join("unrelated.json"), b"not copied")?;

        copy_builder_bundle(&source, &destination)?;

        assert!(!destination.join(".codex-linux").exists());
        Ok(())
    }

    #[test]
    fn builder_bundle_refuses_source_info_symlink() -> Result<()> {
        let root = tempdir()?;
        let source = root.path().join("source");
        let destination = root.path().join("destination");
        write_required_bundle_entries(&source);
        let metadata_dir = source.join(".codex-linux");
        fs::create_dir_all(&metadata_dir)?;
        let outside = root.path().join("outside-source-info.json");
        fs::write(&outside, b"outside")?;
        symlink(&outside, metadata_dir.join("source-info.json"))?;

        let error = copy_builder_bundle(&source, &destination)
            .expect_err("source-info symlink must fail closed");

        assert!(
            error
                .to_string()
                .contains("source-info cannot be a symlink"),
            "unexpected error: {error:#}"
        );
        assert!(!destination.join(BUILDER_SOURCE_INFO).exists());
        Ok(())
    }

    #[test]
    fn builder_bundle_refuses_non_regular_source_info() -> Result<()> {
        let root = tempdir()?;
        let source = root.path().join("source");
        let destination = root.path().join("destination");
        write_required_bundle_entries(&source);
        let metadata_dir = source.join(".codex-linux");
        fs::create_dir_all(metadata_dir.join("source-info.json"))?;

        let error = copy_builder_bundle(&source, &destination)
            .expect_err("non-regular source-info must fail closed");

        assert!(
            error
                .to_string()
                .contains("source-info is not a regular file"),
            "unexpected error: {error:#}"
        );
        assert!(!destination.join(BUILDER_SOURCE_INFO).exists());
        Ok(())
    }

    #[test]
    fn builder_bundle_refuses_symlinked_metadata_parent() -> Result<()> {
        let root = tempdir()?;
        let source = root.path().join("source");
        let destination = root.path().join("destination");
        write_required_bundle_entries(&source);
        let outside_metadata = root.path().join("outside-metadata");
        fs::create_dir_all(&outside_metadata)?;
        fs::write(outside_metadata.join("source-info.json"), b"outside")?;
        symlink(&outside_metadata, source.join(".codex-linux"))?;

        let error = copy_builder_bundle(&source, &destination)
            .expect_err("metadata parent symlink must fail closed");

        assert!(
            error
                .to_string()
                .contains("metadata directory cannot be a symlink"),
            "unexpected error: {error:#}"
        );
        assert!(!destination.join(BUILDER_SOURCE_INFO).exists());
        Ok(())
    }

    #[test]
    fn builder_bundle_refuses_symlinked_destination_metadata_parent() -> Result<()> {
        let root = tempdir()?;
        let source = root.path().join("source");
        let destination = root.path().join("destination");
        write_required_bundle_entries(&source);
        fs::create_dir_all(source.join(".codex-linux"))?;
        fs::write(source.join(BUILDER_SOURCE_INFO), b"incoming")?;
        fs::create_dir_all(&destination)?;
        let outside = root.path().join("outside");
        fs::create_dir_all(&outside)?;
        fs::write(outside.join("source-info.json"), b"retain")?;
        symlink(&outside, destination.join(".codex-linux"))?;

        let result = copy_builder_bundle(&source, &destination);
        assert_eq!(fs::read(outside.join("source-info.json"))?, b"retain");
        assert!(result.is_err());
        Ok(())
    }

    #[test]
    fn builder_bundle_refuses_existing_destination_source_info() -> Result<()> {
        let root = tempdir()?;
        let source = root.path().join("source");
        let destination = root.path().join("destination");
        write_required_bundle_entries(&source);
        fs::create_dir_all(source.join(".codex-linux"))?;
        fs::write(source.join(BUILDER_SOURCE_INFO), b"incoming")?;
        fs::create_dir_all(destination.join(".codex-linux"))?;
        fs::write(destination.join(BUILDER_SOURCE_INFO), b"retain")?;
        assert!(copy_builder_bundle(&source, &destination).is_err());
        assert_eq!(fs::read(destination.join(BUILDER_SOURCE_INFO))?, b"retain");
        Ok(())
    }

    #[test]
    fn builder_bundle_refuses_oversized_source_info() -> Result<()> {
        let root = tempdir()?;
        let source = root.path().join("source");
        let destination = root.path().join("destination");
        write_required_bundle_entries(&source);
        fs::create_dir_all(source.join(".codex-linux"))?;
        fs::write(source.join(BUILDER_SOURCE_INFO), vec![0; 64 * 1024 + 1])?;
        assert!(copy_builder_bundle(&source, &destination).is_err());
        assert!(!destination.join(BUILDER_SOURCE_INFO).exists());
        Ok(())
    }

    #[test]
    fn structured_user_decisions_digest_is_absent_when_feature_is_not_bundled() {
        let bundle = tempdir().expect("bundle");
        assert_eq!(
            structured_user_decisions_expected_sha256(bundle.path()).expect("feature-free bundle"),
            None
        );
    }

    #[test]
    fn structured_user_decisions_digest_requires_matching_bundled_bytes() {
        let bundle = tempdir().expect("bundle");
        let binary = b"source-pinned codex fixture";
        let sha256 = write_structured_user_decisions_artifact(bundle.path(), binary);

        assert_eq!(
            structured_user_decisions_expected_sha256(bundle.path()).expect("matching artifact"),
            Some(sha256)
        );

        fs::write(
            bundle
                .path()
                .join(STRUCTURED_USER_DECISIONS_ARTIFACT_DIR)
                .join("codex"),
            b"changed",
        )
        .expect("changed binary");
        let error = structured_user_decisions_expected_sha256(bundle.path())
            .expect_err("digest mismatch must fail closed");
        assert!(
            error
                .to_string()
                .contains("does not match its source provenance"),
            "unexpected error: {error:#}"
        );
    }

    #[test]
    fn structured_user_decisions_digest_is_bound_to_both_rebuild_commands() {
        const DIGEST_ENV: &str = "CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256";
        let bundle = tempdir().expect("bundle");
        let binary = b"source-pinned codex fixture";
        let sha256 = write_structured_user_decisions_artifact(bundle.path(), binary);
        let expected = structured_user_decisions_expected_sha256(bundle.path())
            .expect("verified bundled CLI");
        let mut install = Command::new("install.sh");
        let mut package = Command::new("build-deb.sh");

        for command in [&mut install, &mut package] {
            command.env_clear();
            configure_structured_user_decisions(command, expected.as_deref());
            let configured = command.as_std().get_envs()
                .find(|(name, _)| *name == DIGEST_ENV)
                .and_then(|(_, value)| value)
                .expect("expected digest environment")
                .to_str()
                .expect("utf-8 digest");
            assert_eq!(configured, sha256);
        }
        configure_structured_user_decisions(&mut package, None);
        assert!(!package
            .as_std()
            .get_envs()
            .any(|(name, value)| name == DIGEST_ENV && value.is_some()));
    }
}
