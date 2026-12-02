import { isIP } from "node:net";

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_CLIENT_HELLO_BYTES = 16 * 1024;
function validConnectAuthority(authority) {
  if (typeof authority !== "string" || authority !== authority.toLowerCase() ||
      !authority.endsWith(":443")) return false;
  const host = authority.slice(0, -4);
  const labels = host.split(".");
  return host.length <= 253 && labels.length >= 2 && labels.every((label) => LABEL.test(label)) &&
    isIP(host) === 0 && host !== "localhost" && !host.endsWith(".local") &&
    !host.endsWith(".internal");
}

// A CONNECT tunnel is not an authority check by itself. Inspect the first TLS
// ClientHello record before dialing, and require its sole DNS SNI name to be
// the exact CONNECT host. This does not prove the remote certificate or Unix
// peer identity; those remain separate production-admission gates.
export function clientHelloSni(bytes, expectedHost) {
  if (!Buffer.isBuffer(bytes) || typeof expectedHost !== "string" ||
      bytes.length > MAX_CLIENT_HELLO_BYTES) return "invalid";
  if (bytes.length < 5) return "incomplete";
  if (bytes[0] !== 22 || bytes[1] !== 3 || bytes[2] < 1 || bytes[2] > 3) return "invalid";
  const recordLength = bytes.readUInt16BE(3);
  if (recordLength < 42 || recordLength + 5 > MAX_CLIENT_HELLO_BYTES) return "invalid";
  if (bytes.length < recordLength + 5) return "incomplete";
  const end = recordLength + 5;
  if (bytes[5] !== 1 || bytes.readUIntBE(6, 3) + 4 !== recordLength) return "invalid";
  let offset = 9 + 2 + 32;
  const advance = (length) => { if (offset + length > end) throw new Error("truncated");
    const current = offset; offset += length; return current; };
  try {
    const sessionLength = bytes[advance(1)]; advance(sessionLength);
    const cipherLength = bytes.readUInt16BE(advance(2)); advance(cipherLength);
    const compressionLength = bytes[advance(1)]; advance(compressionLength);
    const extensionsLength = bytes.readUInt16BE(advance(2));
    const extensionsEnd = offset + extensionsLength;
    if (extensionsEnd !== end) return "invalid";
    let observed = null;
    while (offset < extensionsEnd) {
      const type = bytes.readUInt16BE(advance(2));
      const length = bytes.readUInt16BE(advance(2));
      const extensionEnd = offset + length;
      if (extensionEnd > extensionsEnd) return "invalid";
      if (type === 0) {
        if (observed !== null || length < 5) return "invalid";
        const namesLength = bytes.readUInt16BE(advance(2));
        if (offset + namesLength !== extensionEnd || bytes[advance(1)] !== 0) return "invalid";
        const nameLength = bytes.readUInt16BE(advance(2));
        if (offset + nameLength !== extensionEnd) return "invalid";
        const nameBytes = bytes.subarray(advance(nameLength), extensionEnd);
        if (nameBytes.some((byte) => byte > 0x7f)) return "invalid";
        const name = nameBytes.toString("ascii");
        if (!validConnectAuthority(`${name}:443`) || name !== expectedHost) return "invalid";
        observed = name;
      }
      offset = extensionEnd;
    }
    return observed === expectedHost ? "valid" : "invalid";
  } catch { return "invalid"; }
}
