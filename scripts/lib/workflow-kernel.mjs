import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

const policyReference = "references/routing-policy.md";
const links = text => [...text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map(match => match[1]);
const anchor = heading => heading.toLowerCase().replace(/[`*_~]/g, "")
  .replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s+/g, "-");

// The validator reads the whole preserved policy. Models read the small entry
// and only active sections; these are deliberately different consumers.
export function loadWorkflowKernel(root, { budget = 6144, requiredEntry = [], requiredPolicy = [], requiredAnchors = [] } = {}) {
  const errors = [];
  const read = file => {
    const path = resolve(root, file);
    if (!existsSync(path)) { errors.push(`missing kernel policy: ${file}`); return ""; }
    return readFileSync(path, "utf8");
  };
  const entry = read("SKILL.md"), policy = read(policyReference);
  const bytes = Buffer.byteLength(entry);
  if (bytes > budget) errors.push(`kernel budget exceeded: ${bytes} > ${budget} bytes`);
  if (!links(entry).some(link => link === policyReference || link.startsWith(policyReference + "#"))) {
    errors.push(`kernel must link its preserved policy: ${policyReference}`);
  }
  for (const text of requiredEntry) if (!entry.includes(text)) errors.push(`missing eager kernel guard: ${text}`);
  for (const text of requiredPolicy) if (!policy.includes(text)) errors.push(`missing preserved policy guard: ${text}`);
  const anchors = new Set([...entry.matchAll(/^#{1,6}\s+(.+)$/gm)].map(match => anchor(match[1])));
  for (const name of requiredAnchors) if (!anchors.has(name)) errors.push(`missing public kernel anchor: ${name}`);
  const normalizedPolicy = policy.replace(/\[[^\]]+\]\(([^)]+)\)/g, (match, link) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(link) || link.startsWith("/")) return match;
    const [file, hash] = link.split("#", 2);
    const target = relative(root, resolve(dirname(resolve(root, policyReference)), file || "routing-policy.md"))
      .replaceAll("\\", "/") + (hash === undefined ? "" : "#" + hash);
    return match.replace(`(${link})`, `(${target})`);
  });
  const text = entry + "\n" + normalizedPolicy;
  // Aggregator headings are not registered lane contracts. The repository's
  // ordinary link/anchor checks still validate those links in each real file.
  const contractLinks = new Set(links(text).filter(link =>
    link !== policyReference && !link.startsWith(policyReference + "#")));
  return { entry, policy, text, links: contractLinks, bytes, errors };
}

export function kernelMirrorFailures(roots) {
  const errors = [];
  for (const file of ["SKILL.md", policyReference]) {
    const canonical = resolve(roots[0], file);
    if (!existsSync(canonical)) { errors.push(`missing kernel mirror: ${canonical}`); continue; }
    for (const root of roots.slice(1)) {
      const path = resolve(root, file);
      if (!existsSync(path) || !readFileSync(canonical).equals(readFileSync(path))) {
        errors.push(`kernel mirror differs: ${path}`);
      }
    }
  }
  return errors;
}
