#!/usr/bin/env python3
import importlib.util
import json
import os
import pathlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch

MODULE_PATH = pathlib.Path(__file__).with_name("feature-picker.py")
REPO_ROOT = MODULE_PATH.parent.parent
MANIFEST_CASES = json.loads(
    (REPO_ROOT / "tests/fixtures/linux-features/manifest-validation.json").read_text()
)
SPEC = importlib.util.spec_from_file_location("feature_picker", MODULE_PATH)
feature_picker = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
import sys
sys.modules[SPEC.name] = feature_picker
SPEC.loader.exec_module(feature_picker)


class FeaturePickerModelTests(unittest.TestCase):
    def test_internal_accepts_only_omission_or_booleans_for_repository_and_local_manifests(self):
        for origin in ("repo", "local"):
            for case in MANIFEST_CASES["internal"]:
                with self.subTest(origin=origin, case=case["label"]), tempfile.TemporaryDirectory() as temp:
                    root = pathlib.Path(temp)
                    directory = root / ("local/probe" if origin == "local" else "probe")
                    directory.mkdir(parents=True)
                    data = {"id": "probe"}
                    if "value" in case:
                        data["internal"] = case["value"]
                    (directory / "feature.json").write_text(json.dumps(data))
                    (directory / "README.md").write_text("# Internal fixture\n")
                    if "error" in case:
                        with self.assertRaises(feature_picker.SelectionError) as failure:
                            feature_picker.discover_features(root)
                        self.assertIn(case["error"], str(failure.exception))
                    else:
                        features = feature_picker.discover_features(root)
                        self.assertEqual(list(features), [] if case.get("value") is True else ["probe"])

    def test_default_enabled_types_for_repository_local_and_internal_features(self):
        for origin in ("repo", "local", "internal"):
            for case in MANIFEST_CASES["defaultEnabled"]:
                with self.subTest(origin=origin, case=case["label"]), tempfile.TemporaryDirectory() as temp:
                    root = pathlib.Path(temp)
                    directory = root / ("local/probe" if origin == "local" else "probe")
                    directory.mkdir(parents=True)
                    data = {"id": "probe", "internal": origin == "internal"}
                    if "value" in case:
                        data["defaultEnabled"] = case["value"]
                    (directory / "feature.json").write_text(json.dumps(data))
                    (directory / "README.md").write_text("# Default fixture\n")
                    if "error" in case:
                        with self.assertRaises(feature_picker.SelectionError) as failure:
                            feature_picker.discover_features(root)
                        self.assertIn(case["error"], str(failure.exception))
                    else:
                        features = feature_picker.discover_features(root)
                        self.assertEqual(list(features), [] if origin == "internal" else ["probe"])
                        self.assertEqual(feature_picker.SelectionModel(features).ordered_selected(), [])

    def test_feature_ids_match_public_local_and_alternate_directories(self):
        for case in MANIFEST_CASES["directories"]:
            with self.subTest(case=case["label"]), tempfile.TemporaryDirectory() as temp:
                root = pathlib.Path(temp) / case.get("root", "linux-features")
                directory = root / case["directory"]
                directory.mkdir(parents=True)
                (directory / "feature.json").write_text(json.dumps({"id": case["id"]}))
                (directory / "README.md").write_text("# Directory fixture\n")
                if case.get("error"):
                    with self.assertRaises(feature_picker.SelectionError) as failure:
                        feature_picker.discover_features(root)
                    self.assertIn(case["id"], str(failure.exception))
                    self.assertIn(directory.name, str(failure.exception))
                    self.assertIn("must match", str(failure.exception))
                else:
                    features = feature_picker.discover_features(root)
                    self.assertEqual(list(features), [case["id"]])
                    self.assertEqual(features[case["id"]].local, case["directory"].startswith("local/"))

    def test_directory_matching_uses_declaration_path_and_preserves_discovery_rules(self):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp) / "features"
            target = pathlib.Path(temp) / "differently-named-target"
            root.mkdir()
            target.mkdir()
            (target / "feature.json").write_text('{"id":"linked"}')
            (target / "README.md").write_text("# Linked\n")
            (root / "linked").symlink_to(target, target_is_directory=True)
            for name in (".ignored", "README.md"):
                (root / name).mkdir()
                (root / name / "feature.json").write_text('{"id":"INVALID"}')
            self.assertEqual(list(feature_picker.discover_features(root)), ["linked"])
            local = root / "local/linked"
            local.mkdir(parents=True)
            (local / "feature.json").write_text('{"id":"linked"}')
            (local / "README.md").write_text("# Linked local\n")
            with self.assertRaisesRegex(feature_picker.SelectionError, "Duplicate feature id: linked"):
                feature_picker.discover_features(root)

    def test_manifest_entrypoint_declarations_without_executing_modules(self):
        for case in MANIFEST_CASES["entrypoints"]:
            with self.subTest(case=case["label"]), tempfile.TemporaryDirectory() as temp:
                root = pathlib.Path(temp)
                directory = root / "probe"
                directory.mkdir()
                manifest = directory / "feature.json"
                data = {"id": "probe", "featureOwned": {"keep": True}}
                if "entrypoints" in case:
                    data["entrypoints"] = case["entrypoints"]
                manifest.write_text(json.dumps(data))
                (directory / "README.md").write_text("# Probe\n")
                (directory / "patch.js").write_text("throw Error('must not execute');")
                if "error" in case:
                    with self.assertRaises(feature_picker.SelectionError) as failure:
                        feature_picker.discover_features(root)
                    self.assertIn(str(manifest), str(failure.exception))
                    self.assertIn(case["error"], str(failure.exception))
                    if "must be an object" not in case["error"]:
                        self.assertIn("patchDescriptors, stageHook, cleanupHook", str(failure.exception))
                else:
                    self.assertEqual(list(feature_picker.discover_features(root)), ["probe"])

    def test_global_shortcut_features_are_independent_and_leave_no_derived_selection(self):
        features = feature_picker.discover_features(REPO_ROOT / "linux-features")
        for feature_id in ("global-dictation", "wayland-global-shortcuts"):
            with self.subTest(feature=feature_id):
                model = feature_picker.SelectionModel(features)
                model.enable(feature_id)
                self.assertEqual(model.ordered_selected(), [feature_id])
                model.disable(feature_id)
                self.assertEqual(model.ordered_selected(), [])

    def test_cli_disabling_last_shortcut_feature_leaves_empty_selection(self):
        wizard = (REPO_ROOT / "scripts/bootstrap-wizard.sh").read_text()
        marker = '"$output_mode" <<\'PY\'\n'
        embedded = wizard.split(marker, 1)[1].split("\nPY\n", 1)[0]
        for feature_id in ("global-dictation", "wayland-global-shortcuts"):
            with self.subTest(feature=feature_id), tempfile.TemporaryDirectory() as temp:
                config = pathlib.Path(temp) / "features.json"
                config.write_text(json.dumps({"enabled": [feature_id]}))
                result = subprocess.run(
                    [sys.executable, "-", str(REPO_ROOT / "linux-features"), str(config),
                     "", feature_id, "1", ""], input=embedded, text=True, capture_output=True,
                    check=True,
                )
                self.assertEqual(json.loads(config.read_text())["enabled"], [])
                self.assertNotIn("not found", result.stderr)

    def feature(self, feature_id, *, requires=(), conflicts=()):
        return feature_picker.Feature(
            id=feature_id,
            title=feature_id.upper(),
            description="",
            requires=tuple(requires),
            conflicts=tuple(conflicts),
        )

    def test_untouched_selection_preserves_configured_order(self):
        model = feature_picker.SelectionModel(
            {"first-feature": self.feature("first-feature"),
             "second-feature": self.feature("second-feature")},
            ["second-feature", "first-feature"],
        )
        self.assertEqual(model.ordered_selected(), ["second-feature", "first-feature"])

    def test_last_selection_wins_and_blocks_conflict(self):
        features = {
            "isolation": self.feature("isolation", conflicts=("socket",)),
            "socket": self.feature("socket"),
        }
        model = feature_picker.SelectionModel(features, ["socket"])
        changes = model.enable("isolation")

        self.assertEqual(model.ordered_selected(), ["isolation"])
        self.assertEqual(changes["disabled"], ["socket"])
        self.assertEqual(model.blocked_by("socket"), ["isolation"])

    def test_dependency_is_automatic_and_locked(self):
        features = {
            "base": self.feature("base"),
            "consumer": self.feature("consumer", requires=("base",)),
        }
        model = feature_picker.SelectionModel(features)
        changes = model.enable("consumer")

        self.assertEqual(model.ordered_selected(), ["base", "consumer"])
        self.assertEqual(changes["required"], ["base"])
        self.assertEqual(model.required_by("base"), ["consumer"])
        self.assertNotIn("base", model.requested)

    def test_disabling_dependency_disables_dependents(self):
        features = {
            "base": self.feature("base"),
            "consumer": self.feature("consumer", requires=("base",)),
        }
        model = feature_picker.SelectionModel(features, ["consumer"])
        changes = model.disable("base")

        self.assertEqual(model.ordered_selected(), [])
        self.assertEqual(changes["disabled"], ["consumer"])

    def test_conflict_with_dependency_disables_requesting_root(self):
        features = {
            "base": self.feature("base"),
            "consumer": self.feature("consumer", requires=("base",)),
            "exclusive": self.feature("exclusive", conflicts=("base",)),
        }
        model = feature_picker.SelectionModel(features, ["consumer"])
        changes = model.enable("exclusive")

        self.assertEqual(model.ordered_selected(), ["exclusive"])
        self.assertEqual(changes["disabled"], ["consumer"])

    def test_conflicts_are_symmetric_for_ui(self):
        features = {
            "a": self.feature("a", conflicts=("b",)),
            "b": self.feature("b"),
        }
        model = feature_picker.SelectionModel(features, ["a"])
        self.assertEqual(model.blocked_by("b"), ["a"])

    def test_dependency_conflict_blocks_feature_row(self):
        features = {
            "a": self.feature("a", conflicts=("base",)),
            "base": self.feature("base"),
            "consumer": self.feature("consumer", requires=("base",)),
        }
        model = feature_picker.SelectionModel(features, ["a"])
        self.assertEqual(model.blocked_by("consumer"), ["a"])

    def test_feature_display_order_is_case_insensitive_by_title_then_id(self):
        features = {
            "z-id": feature_picker.Feature(
                id="z-id",
                title="alpha",
                description="",
                requires=(),
                conflicts=(),
            ),
            "a-id": feature_picker.Feature(
                id="a-id",
                title="Alpha",
                description="",
                requires=(),
                conflicts=(),
            ),
            "beta": feature_picker.Feature(
                id="beta",
                title="Beta",
                description="",
                requires=(),
                conflicts=(),
            ),
        }
        model = feature_picker.SelectionModel(features)
        self.assertEqual(
            feature_picker.sorted_feature_ids(model),
            ["a-id", "z-id", "beta"],
        )

    def test_feature_search_matches_title_id_description_and_multiple_terms(self):
        feature = feature_picker.Feature(
            id="community-profile-isolation",
            title="Community Profile Isolation",
            description="Separate Electron and Codex state",
            requires=(),
            conflicts=(),
        )
        self.assertTrue(feature_picker.feature_matches_query(feature, "profile"))
        self.assertTrue(feature_picker.feature_matches_query(feature, "COMMUNITY isolation"))
        self.assertTrue(feature_picker.feature_matches_query(feature, "electron state"))
        self.assertTrue(
            feature_picker.feature_matches_query(feature, "community-profile-isolation")
        )
        self.assertFalse(feature_picker.feature_matches_query(feature, "shared socket"))

    def test_release_profile_seeds_picker_first_save(self):
        root = REPO_ROOT / "linux-features"
        profile = json.loads((root / "features.release.json").read_text())
        self.assertEqual(len(profile["enabled"]), 27)
        self.assertIn("acp-task-ui", profile["enabled"])
        features = feature_picker.discover_features(root)

        with tempfile.TemporaryDirectory() as work:
            config = pathlib.Path(work) / "features.json"
            current = feature_picker.read_current_selection(config, features, features_root=root)
            model = feature_picker.SelectionModel(features, current)
            selected = model.ordered_selected()
            self.assertEqual(selected, profile["enabled"])
            self.assertFalse(config.exists())

            feature_picker.write_feature_config(config, selected, {"withUpdater": False}, features_root=root)
            saved = json.loads(config.read_text())
            self.assertEqual(saved["settings"], profile["settings"])
            self.assertEqual(saved["installer"], {"withUpdater": False})
            self.assertEqual(saved["enabled"], profile["enabled"])

            node = """
const features = require("./scripts/lib/linux-features.js");
const digest = file => features.linuxFeaturesConfigDigest(features.enabledLinuxFeaturesConfig({featuresConfigPath: file}));
if (digest(process.argv[1]) !== digest(process.argv[2])) process.exit(1);
"""
            subprocess.run(
                ["node", "-e", node, str(root / "features.release.json"), str(config)],
                cwd=REPO_ROOT, check=True,
            )

            config.write_text('{"enabled": []}')
            self.assertEqual(feature_picker.read_current_selection(config, features, features_root=root), [])
            feature_picker.write_feature_config(config, [], features_root=root)
            self.assertEqual(json.loads(config.read_text()), {"enabled": []})

    def test_release_profile_seeds_terminal_wizard_first_save(self):
        root = REPO_ROOT / "linux-features"
        profile = json.loads((root / "features.release.json").read_text())
        with tempfile.TemporaryDirectory() as work:
            config = pathlib.Path(work) / "features.json"
            env = dict(
                os.environ,
                CODEX_LINUX_FEATURES_ROOT=str(root),
                CODEX_LINUX_FEATURES_CONFIG=str(config),
                CODEX_LINUX_FEATURES="",
                CODEX_LINUX_DISABLE_FEATURES="memory-access",
                CODEX_BOOTSTRAP_NONINTERACTIVE="1",
                CODEX_BOOTSTRAP_INSTALL_DEPS="0",
                CODEX_BOOTSTRAP_INSTALL_NATIVE="0",
                CODEX_BOOTSTRAP_CLEANUP_FEATURES="",
            )
            subprocess.run(
                ["bash", str(REPO_ROOT / "scripts/bootstrap-wizard.sh")],
                env=env, cwd=REPO_ROOT, capture_output=True, check=True,
            )
            saved = json.loads(config.read_text())
            expected = set(profile["enabled"]) - {"memory-access"}
            self.assertCountEqual(saved["enabled"], expected)
            self.assertIn("acp-task-ui", saved["enabled"])
            self.assertEqual(saved["settings"], profile["settings"])

            config.write_text('{"enabled": []}')
            subprocess.run(
                ["bash", str(REPO_ROOT / "scripts/bootstrap-wizard.sh")],
                env=env, cwd=REPO_ROOT, capture_output=True, check=True,
            )
            self.assertEqual(json.loads(config.read_text()), {"enabled": []})

    def test_feature_config_writer_preserves_unrelated_settings(self):
        with tempfile.TemporaryDirectory() as temp:
            config = pathlib.Path(temp) / "features.json"
            config.write_text(json.dumps({
                "enabled": ["old"],
                "settings": {
                    "ui-tweaks": {"keep": True},
                    "community-profile-isolation": {"codexHome": "~/.old"},
                },
                "installer": {
                    "packageName": "legacy-custom-name",
                    "withUpdater": True,
                    "installDependencies": False,
                },
            }))
            feature_picker.write_feature_config(
                config,
                ["community-profile-isolation"],
                {
                    "withUpdater": False,
                    "installDependencies": True,
                },
            )
            data = json.loads(config.read_text())
            self.assertEqual(data["enabled"], ["community-profile-isolation"])
            self.assertEqual(data["settings"]["ui-tweaks"], {"keep": True})
            self.assertEqual(
                data["settings"]["community-profile-isolation"],
                {"codexHome": "~/.old"},
            )
            self.assertEqual(
                data["installer"],
                {"withUpdater": False, "installDependencies": True},
            )

    def test_install_plan_keeps_fixed_package_identity_with_updater(self):
        stages = feature_picker.build_install_stages({
            "withUpdater": True,
            "installDependencies": False,
            "packageFormat": "deb",
        })
        self.assertEqual(
            [command for _, command in stages],
            [["make", "build-app"], ["make", "package-native-install", "PACKAGE_WITH_UPDATER=1"]],
        )

    def test_guided_deb_attests_before_packaging_and_stops_on_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            (root / "Makefile").write_bytes((REPO_ROOT / "Makefile").read_bytes())
            programs = {
                "detector": "#!/bin/sh\nprintf 'deb\\n'\n",
                "node": """#!/bin/sh
test "$1 $2" = 'scripts/record-release-helpers.mjs --attest-source-built' || exit 90
test "$3" = "$PWD/codex-app" || exit 91
printf 'attest\\n' >> trace
[ "$ATTEST_FAIL" = 0 ] || exit 1
printf '{"fixture":{}}\\n'
""",
                "recursive-make": """#!/bin/sh
[ "$*" = package ] || exit 92
printf 'package %s\\n' "${CODEX_NATIVE_HELPER_SOURCES-}" >> trace
""",
            }
            for name, content in programs.items():
                tool = root / name
                tool.write_text(content)
                tool.chmod(0o700)
            trace = root / "trace"
            for updater, fail, expected, ok in (
                ("1", "0", ['attest', 'package {"fixture":{}}'], True),
                ("0", "0", ["package "], True),
                ("1", "1", ["attest"], False),
            ):
                with self.subTest(updater=updater, attestation_fails=fail):
                    trace.write_text("")
                    env = os.environ.copy()
                    env["PATH"] = str(root) + os.pathsep + env["PATH"]
                    env["ATTEST_FAIL"] = fail
                    env.pop("CODEX_NATIVE_HELPER_SOURCES", None)
                    result = subprocess.run(
                        ["make", "--no-print-directory", "package-native-install",
                         "MAKE=./recursive-make", "PACKAGE_FORMAT_DETECTOR=./detector",
                         f"PACKAGE_WITH_UPDATER={updater}"],
                        cwd=root, env=env, capture_output=True, text=True, timeout=5,
                    )
                    self.assertEqual(result.returncode == 0, ok)
                    self.assertEqual(trace.read_text().splitlines(), expected)

    def test_install_plan_keeps_fixed_package_identity_without_updater(self):
        stages = feature_picker.build_install_stages({
            "withUpdater": False,
            "installDependencies": True,
            "packageFormat": "pacman",
        })
        self.assertEqual(stages[0][1], ["bash", "scripts/install-deps.sh"])
        self.assertEqual(
            stages[-1][1],
            ["make", "pacman", "PACKAGE_WITH_UPDATER=0"],
        )
        self.assertEqual(feature_picker.PACKAGE_NAME, "rosterloom")
        self.assertEqual(feature_picker.INSTALL_ROOT, "/opt/rosterloom")

    def test_latest_package_ignores_noncanonical_package_names(self):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            dist = root / "dist"
            dist.mkdir()
            canonical = dist / "rosterloom_2026.10.02_amd64.deb"
            custom = dist / "codex-team_2026.10.02_amd64.deb"
            canonical.write_bytes(b"canonical")
            custom.write_bytes(b"custom")

            self.assertEqual(
                feature_picker.latest_package(root, "deb"),
                canonical,
            )

    def test_wizard_checks_deb_identity_before_privilege(self):
        package = REPO_ROOT / "dist" / "rosterloom_fixture.deb"
        inspection = ["dpkg-deb", "-f", str(package), "Package"]
        with (
            patch.object(feature_picker.subprocess, "run") as run,
            patch.object(feature_picker.os, "geteuid", return_value=1000),
            patch.object(feature_picker.shutil, "which", return_value="/mock/pkexec") as which,
        ):
            for identity in ("chatgpt", "rosterloom"):
                run.return_value = subprocess.CompletedProcess(inspection, 0, f"{identity}\n")
                if identity == "chatgpt":
                    with self.assertRaisesRegex(feature_picker.SelectionError, "Expected a Rosterloom"):
                        feature_picker.install_artifact_command(package, "deb")
                    which.assert_not_called()
                else:
                    self.assertEqual(
                        feature_picker.install_artifact_command(package, "deb"),
                        ["/mock/pkexec", "apt-get", "install", "--no-remove", "-y", str(package)],
                    )
                run.assert_called_once_with(
                    inspection, capture_output=True, text=True, errors="replace", check=True,
                )
                run.reset_mock()

    def test_make_install_checks_deb_identity_before_privilege(self):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp).resolve()
            scripts = root / "scripts"
            scripts.mkdir()
            mocks = {
                scripts / "detect-format": 'printf "%s\\n" deb',
                root / "dpkg-deb": '[ "$1" = -f ] && [ "$3" = Package ] && cat "$2"',
                scripts / "sudo-with-alert.sh": 'printf "%s\\n" "$@" > "$APT_ARGS"',
            }
            for executable, body in mocks.items():
                executable.write_text(f"#!/bin/sh\n{body}\n")
                executable.chmod(0o755)

            package = root / "rosterloom_fixture.deb"
            captured = root / "apt-args"
            env = {**os.environ, "PATH": f"{root}:{os.environ['PATH']}", "APT_ARGS": str(captured)}
            command = [
                "make", "--no-print-directory", "-f", str(REPO_ROOT / "Makefile"),
                f"CURDIR={root}", f"PACKAGE_FORMAT_DETECTOR={scripts / 'detect-format'}",
                f"DEB={package}", "install",
            ]
            package.write_text("chatgpt\n")
            rejected = subprocess.run(command, cwd=root, env=env, capture_output=True, text=True)
            self.assertNotEqual(rejected.returncode, 0)
            self.assertIn("Expected a Rosterloom Debian package.", rejected.stderr)
            self.assertFalse(captured.exists())

            package.write_text("rosterloom\n")
            subprocess.run(command, cwd=root, env=env, capture_output=True, text=True, check=True)
            self.assertEqual(
                captured.read_text().splitlines(),
                ["apt-get", "install", "--no-remove", "-y", str(package)],
            )

    def test_package_format_uses_repository_detector(self):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            helper = root / "scripts" / "lib" / "detect-package-format.sh"
            helper.parent.mkdir(parents=True)
            helper.write_text('#!/bin/sh\nprintf "%s\\n" rpm\n')
            helper.chmod(0o755)
            self.assertEqual(feature_picker.detect_package_format(root), "rpm")

            helper.write_text('#!/bin/sh\nprintf "%s\\n" unknown\n')
            helper.chmod(0o755)
            with self.assertRaises(feature_picker.SelectionError):
                feature_picker.detect_package_format(root)

    def test_make_package_matches_shared_detector_on_mixed_toolchains(self):
        cases = [
            ("artix", "arch", "pacman"),
            ("sles", "suse opensuse", "rpm"),
            ("ubuntu", "debian", "deb"),
        ]
        detector = REPO_ROOT / "scripts" / "lib" / "detect-package-format.sh"

        with tempfile.TemporaryDirectory() as temp:
            temp_root = pathlib.Path(temp)
            fake_make = temp_root / "capture-make"
            capture = temp_root / "capture.txt"
            fake_bin = temp_root / "bin"
            fake_bin.mkdir()
            fake_dpkg = fake_bin / "dpkg-deb"
            fake_dpkg.write_text("#!/bin/sh\nexit 0\n")
            fake_dpkg.chmod(0o755)
            fake_make.write_text(
                '#!/bin/sh\nprintf "%s\\n" "$@" > "$PACKAGE_FORMAT_CAPTURE"\n'
            )
            fake_make.chmod(0o755)

            for distro_id, id_like, expected in cases:
                with self.subTest(distro=distro_id):
                    release = temp_root / f"os-release-{distro_id}"
                    release.write_text(
                        f'ID={distro_id}\nID_LIKE="{id_like}"\nVERSION_ID=1\n'
                    )
                    env = os.environ.copy()
                    env["OS_RELEASE_FILE"] = str(release)
                    env["PATH"] = f"{fake_bin}:{env.get('PATH', '')}"
                    env["PACKAGE_FORMAT_CAPTURE"] = str(capture)

                    detected = subprocess.run(
                        [str(detector)],
                        cwd=REPO_ROOT,
                        env=env,
                        capture_output=True,
                        text=True,
                        check=True,
                    ).stdout.strip()
                    self.assertEqual(detected, expected)

                    capture.unlink(missing_ok=True)
                    subprocess.run(
                        [
                            "make",
                            "--no-print-directory",
                            f"MAKE={fake_make}",
                            "package",
                        ],
                        cwd=REPO_ROOT,
                        env=env,
                        capture_output=True,
                        text=True,
                        check=True,
                    )
                    recursive_args = capture.read_text().splitlines()
                    self.assertIn(expected, recursive_args)
                    self.assertNotIn(
                        {"pacman": "deb", "rpm": "deb", "deb": "rpm"}[expected],
                        recursive_args,
                    )

    def test_impossible_dependency_conflict_is_rejected(self):
        features = {
            "a": self.feature("a", requires=("b",), conflicts=("b",)),
            "b": self.feature("b"),
        }
        with self.assertRaises(feature_picker.SelectionError):
            feature_picker.SelectionModel(features)

    def test_manifest_discovery_rejects_invalid_public_contracts(self):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            directory = root / "bad"
            directory.mkdir()
            (directory / "README.md").write_text("# bad\n")
            manifest = directory / "feature.json"

            manifest.write_text(json.dumps({
                "id": "bad",
                "title": "Bad",
                "description": "",
                "defaultEnabled": True,
            }))
            with self.assertRaises(feature_picker.SelectionError):
                feature_picker.discover_features(root)

            manifest.write_text(json.dumps({
                "id": "bad",
                "title": "Bad",
                "description": "",
                "defaultEnabled": False,
                "internal": "yes",
            }))
            with self.assertRaises(feature_picker.SelectionError):
                feature_picker.discover_features(root)

    def test_current_config_ignores_retired_aliases_and_rejects_unknown_ids(self):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            feature_dir = root / "live-feature"
            feature_dir.mkdir()
            (feature_dir / "README.md").write_text("# live\n")
            (feature_dir / "feature.json").write_text(json.dumps({
                "id": "live-feature",
                "title": "Live Feature",
                "description": "",
                "defaultEnabled": False,
            }))
            (root / "compatibility.json").write_text(json.dumps({
                "aliases": {"legacy-alias": "retired-feature"},
                "retired": ["retired-feature"],
            }))

            features = feature_picker.discover_features(root)
            config = root / "features.json"
            config.write_text(json.dumps({
                "enabled": ["legacy-alias", "live-feature"],
            }))
            self.assertEqual(
                feature_picker.read_current_selection(
                    config,
                    features,
                    features_root=root,
                ),
                ["live-feature"],
            )

            config.write_text(json.dumps({
                "enabled": ["live-feature", "typo-feature"],
            }))
            with self.assertRaises(feature_picker.SelectionError):
                feature_picker.read_current_selection(
                    config,
                    features,
                    features_root=root,
                )

    def test_manifest_discovery_and_current_config(self):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            for feature_id in ("a", "b"):
                directory = root / feature_id
                directory.mkdir()
                (directory / "README.md").write_text("# feature\n")
                manifest = {
                    "id": feature_id,
                    "title": feature_id.upper(),
                    "description": f"{feature_id} description",
                    "defaultEnabled": False,
                }
                if feature_id == "a":
                    manifest["conflicts"] = ["b"]
                (directory / "feature.json").write_text(json.dumps(manifest))

            config = root / "features.json"
            config.write_text(json.dumps({"enabled": ["b"]}))

            features = feature_picker.discover_features(root)
            current = feature_picker.read_current_selection(config, features)

            self.assertEqual(list(features), ["a", "b"])
            self.assertEqual(current, ["b"])


if __name__ == "__main__":
    unittest.main()
