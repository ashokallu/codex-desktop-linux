import { Agent, request as httpsRequest } from 'node:https';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { connect as tcpConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { Readable } from 'node:stream';

const officialEndpoint = 'https://api.deepseek.com/anthropic/v1/messages';

// The Agent owns the socket used for the provider connection.
export async function createDeepSeekUpstream({
  endpoint = officialEndpoint, connectTcp = tcpConnect, connectTls = tlsConnect,
  request = httpsRequest, requestHttp = httpRequest } = {}) {
  let parsed;
  try { parsed = new URL(endpoint); } catch { throw Error('DEEPSEEK_UPSTREAM_ENDPOINT_INVALID'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (!(parsed.protocol === 'https:' || parsed.protocol === 'http:' && loopback) ||
      parsed.username || parsed.password || parsed.search || parsed.hash)
    throw Error('DEEPSEEK_UPSTREAM_ENDPOINT_INVALID');
  const host = parsed.hostname.replace(/^\[|\]$/gu, '');
  const secure = parsed.protocol === 'https:';
  const authority = Object.freeze({ host, port: parsed.port ? Number(parsed.port) : secure ? 443 : 80,
    autoSelectFamily: false });
  const peers = new Set(), requests = new Set(), agents = new Set(), starts = new Set();
  let closing = false, activeResponses = 0, attempts = 0, closePromise;
  const own = peer => {
    peers.add(peer);
    peer.on('error', () => {});
    peer.once('close', () => peers.delete(peer));
    return peer;
  };
  const check = signal => {
    if (closing || signal?.aborted) throw Error('DEEPSEEK_UPSTREAM_REVOKED');
  };
  const revoke = () => {
    closing = true;
    for (const req of requests) req.destroy();
    for (const agent of agents) agent.destroy();
    for (const peer of peers) peer.destroy();
  };
  async function fetchUpstream(url, options = {}) {
    if (url !== endpoint || options.method !== 'POST' || options.redirect !== 'error' ||
        !(options.signal instanceof AbortSignal) || typeof options.body !== 'string') {
      throw Error('DEEPSEEK_UPSTREAM_REQUEST_INVALID');
    }
    check(options.signal);
    let assignedSocket, dialed = false;
    const localPeers = new Set();
    const keep = peer => { localPeers.add(own(peer)); return peer; };
    const agent = secure ? new Agent({ keepAlive: false, maxSockets: 1, maxCachedSessions: 0 })
      : new HttpAgent({ keepAlive: false, maxSockets: 1 });
    agents.add(agent);
    agent.createConnection = (_options, callback) => {
      const opening = (async () => {
        check(options.signal);
        if (dialed) throw Error('DEEPSEEK_UPSTREAM_REDIAL_REFUSED');
        dialed = true;
        check(options.signal);
        attempts++;
        const raw = keep(connectTcp({ ...authority }));
        assignedSocket = secure ? keep(connectTls({ socket: raw,
          servername: authority.host, rejectUnauthorized: true, ALPNProtocols: ['http/1.1'] })) : raw;
        return assignedSocket;
      })();
      starts.add(opening);
      opening.then(socket => {
        check(options.signal);
        callback(null, socket);
      }).catch(error => {
        for (const peer of localPeers) peer.destroy();
        callback(error);
      }).finally(() => starts.delete(opening));
      // Async Agent connection callbacks must not return a Promise as a socket.
      return undefined;
    };
    let req, response, active = false, finished = false;
    const retire = () => {
      if (finished) return;
      finished = true;
      if (active) activeResponses--;
      options.signal.removeEventListener('abort', abort);
      requests.delete(req); agents.delete(agent);
      agent.destroy();
      for (const peer of localPeers) peer.destroy();
    };
    const abort = () => {
      req?.destroy(Error('DEEPSEEK_UPSTREAM_REVOKED'));
      response?.destroy();
      retire();
    };
    return new Promise((resolve, reject) => {
      try {
        req = (secure ? request : requestHttp)(endpoint, { method: 'POST', headers: options.headers, agent }, value => {
          response = value;
          try { check(options.signal); }
          catch (error) { abort(); reject(error); return; }
          active = value.statusCode === 200;
          if (active) activeResponses++;
          value.once('end', retire); value.once('close', retire);
          resolve({ ok: value.statusCode >= 200 && value.statusCode < 300,
            status: value.statusCode, body: Readable.toWeb(value) });
        });
        requests.add(req);
        req.once('socket', socket => {
          if (!assignedSocket || socket !== assignedSocket || !localPeers.has(socket)) {
            req.destroy(Error('DEEPSEEK_UPSTREAM_SOCKET_UNOWNED'));
          }
        });
        req.once('error', error => { retire(); reject(error); });
        options.signal.addEventListener('abort', abort, { once: true });
        check(options.signal);
        req.end(options.body);
      } catch (error) { abort(); reject(error); }
    });
  }
  return Object.freeze({ fetchUpstream, revoke,
    snapshot: () => ({ attempts, activeResponses, activeRequests: requests.size,
      activePeers: peers.size, pendingStarts: starts.size, revoked: closing }),
    close() {
      return closePromise ??= (async () => {
        revoke();
        const deadline = Date.now() + 5000;
        while ((peers.size || starts.size || requests.size) && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        if (peers.size || starts.size || requests.size || activeResponses) throw Error('DEEPSEEK_UPSTREAM_CLEANUP_UNPROVEN');
        return { confirmedEmpty: true, attempts, activePeers: 0, pendingStarts: 0 };
      })();
    },
  });
}
