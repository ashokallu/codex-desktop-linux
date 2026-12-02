"use strict";

// Reads named entries from an installed asar without extracting the whole package.
const fs = require("node:fs");

function readInstalledAsarSubset(asarPath, targets) {
  const fd = fs.openSync(asarPath, "r");
  try {
    const pre = Buffer.alloc(16);
    fs.readSync(fd, pre, 0, 16, 0);
    const headerSize = pre.readUInt32LE(4);
    const jsonLen = pre.readUInt32LE(12);
    const jsonBuf = Buffer.alloc(jsonLen);
    fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
    const header = JSON.parse(jsonBuf.toString("utf8"));
    const dataStart = 8 + headerSize;
    const files = new Map();
    const readEntryContent = (entry) => {
      const buf = Buffer.allocUnsafe(Number(entry.size));
      fs.readSync(fd, buf, 0, buf.length, dataStart + Number(entry.offset));
      return buf.toString("utf8");
    };
    const walk = (node, dir) => {
      for (const [name, entry] of Object.entries(node.files || {})) {
        const rel = dir ? `${dir}/${name}` : name;
        if (entry.files) {
          walk(entry, rel);
        } else if (typeof targets === "function") {
          if (targets(rel, entry, () => readEntryContent(entry))) {
            if (!files.has(rel)) {
              files.set(rel, readEntryContent(entry));
            }
          }
        } else if (targets && typeof targets.has === "function" && targets.has(rel)) {
          files.set(rel, readEntryContent(entry));
        }
      }
    };
    walk(header, "");
    return files;
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { readInstalledAsarSubset };
