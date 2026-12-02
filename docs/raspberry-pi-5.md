# Historical Raspberry Pi 5 field test

An earlier community Linux wrapper was built and run on a 16 GB Raspberry Pi 5
with 64-bit Debian 13, NVMe storage, LightDM and the Labwc Wayland desktop.
ARM64 support came from the work of [@ilysenko](https://github.com/ilysenko) and
other upstream contributors. This test predates the current Rosterloom preview.
The current release's arm64 build and launch remain unverified.

The field test used the official signed OpenAI ARM64 payload, extracted without
executing upstream maintainer scripts. The generated Debian package, Electron
executable, native modules and bundled Codex CLI used AArch64. Observed checks
included launch, sign-in, workspace editing and integrated commands.

On that image, the separate Linux Computer Use test needed AT-SPI
accessibility and an input backend. Labwc window focus was supplied manually
during the test. See [Linux Computer Use](linux-computer-use.md) for current
backend requirements and readiness checks.

For the current source preview and platform coverage, see the
[Rosterloom README](../README.md).
