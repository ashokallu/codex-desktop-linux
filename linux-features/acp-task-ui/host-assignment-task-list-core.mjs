// The ACP feature stages its own copy of the shared task-list storage core,
// so it remains usable when the native task-list feature is disabled. Source
// tests use the canonical sibling files directly.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const featureDir = path.dirname(fileURLToPath(import.meta.url));
const staged = path.join(featureDir, 'task-list-core', 'coordinator.js');
const source = path.join(featureDir, '..', 'live-task-list', 'coordinator.js');
const require = createRequire(import.meta.url);
export const { createTaskListCoordinator } = require(fs.existsSync(staged) ? staged : source);
