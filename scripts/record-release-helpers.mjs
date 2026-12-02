#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { git, readJson, recordStagedHelpers, requiredHelpers } from './lib/build-workflow.mjs';

const require = createRequire(import.meta.url);
const { enabledLinuxFeaturesConfig, linuxFeaturesConfigDigest } = require('./lib/linux-features.js');

try {
  const [flag, directory, ...extra] = process.argv.slice(2);
  if (flag !== '--attest-source-built' || !directory || extra.length) {
    throw Error('Usage: node scripts/record-release-helpers.mjs --attest-source-built APP_DIR');
  }
  const repo = fileURLToPath(new URL('../', import.meta.url));
  const app = path.resolve(directory);
  const info = readJson(path.join(app, '.codex-linux/build-info.json'));
  const commit = git(repo, 'rev-parse', 'HEAD');
  const featureConfig = enabledLinuxFeaturesConfig();
  if (git(repo, 'status', '--porcelain', '--untracked-files=no') ||
      info.source?.commit !== commit || info.source?.dirty !== false ||
      info.appIdentity?.id !== 'rosterloom' ||
      info.linuxFeatures?.configSha256 !== linuxFeaturesConfigDigest(featureConfig)) {
    throw Error('Expected a staged Rosterloom app from this clean source and effective feature profile.');
  }
  // Overrides may have supplied prebuilt or separately built inputs. Use
  // independently recorded rows for those builds rather than this workflow.
  for (const { env } of requiredHelpers(featureConfig.enabled)) {
    if (process.env[env]) throw Error('Source-built helper attestation does not accept ' + env);
  }
  const prior = JSON.parse(process.env.CODEX_NATIVE_HELPER_SOURCES ?? '{}');
  const helpers = recordStagedHelpers(app, featureConfig.enabled, commit, {
    gate: prior['acp-scope-gate'],
    cliSha256: process.env.CODEX_STRUCTURED_USER_DECISIONS_EXPECTED_SHA256,
  });
  process.stdout.write(JSON.stringify(helpers) + '\n');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
