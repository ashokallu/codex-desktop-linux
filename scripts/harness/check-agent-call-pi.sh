#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
cd "$repo_root"

shellcheck scripts/harness/agent-call-pi.sh scripts/harness/check-agent-call-pi.sh
python3 -m py_compile \
  scripts/harness/pi_harness.py \
  scripts/harness/pi-sandbox.py \
  scripts/harness/test_pi_harness.py
node --check scripts/harness/pi-broker.mjs
node --test scripts/harness/test-pi-broker.mjs
python3 scripts/harness/test_pi_harness.py
python3 - <<'PY'
from pathlib import Path
import json

root = Path.cwd()
policy = json.loads((root / "scripts/harness/pi-harness-policy.json").read_text())
sandbox = (root / "scripts/harness/pi-sandbox.py").read_text()
assert policy["cli_policy"] == "current-with-capability-probes"
assert not any(key in policy for key in ("pi_version", "runtime_sha256", "node_sha256"))
assert policy["status"] == "candidate-only"
assert policy["provider"] == "openai-codex"
assert policy["models"] == ["gpt-6-luna", "gpt-5.6-terra", "gpt-6.1-sol"]
assert "if config['role'] == 'contributor' else 'read,grep,ls'" in sandbox
assert "read,bash,edit,write,grep,find,ls" not in sandbox

sections = []
for runtime in (".codex", ".agents", ".claude"):
    skill = root / runtime / "skills/cross-harness-workflow"
    entry = (skill / "SKILL.md").read_text()
    assert "Muse, Claude, Grok, Pi, OpenCode, Codex" in entry
    direct = (skill / "references/direct-collaboration.md").read_text()
    section = direct.split("## Local Harness Adapters\n", 1)[1]
    assert "scripts/harness/agent-call-pi.sh" in section
    assert "adapter-smoke-contracts.md" in section
    sections.append(section)
assert len(set(sections)) == 1, "local adapter contract mirror drift"
print("Pi candidate policy and mirrored adapter routing contracts passed")
PY
