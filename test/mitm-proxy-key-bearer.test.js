import { test } from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { generateCertChain } from '../src/x509.js';
import { createConnectHandler } from '../src/mitm.js';
import { allowLoopbackForward } from '../src/forward-target.js';
import { AccountManager } from '../src/account-manager.js';

// Inside a terminated tunnel the CONNECT has already authenticated, but a
// client may still send the proxy key as its bearer. On a path relayed with
// the client's own headers (/v1/code/*) nothing overwrites it, so it has to be
// dropped here, as the base listener drops it, or the proxy's own key reaches
// upstream.

const PROXY_KEY = 'tc-proxy-key';
const T = { timeout: 30000 };

function listen(server) { return new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port))); }

function closeHard(server) {
  server.closeAllConnections?.();
  try { server.close(); } catch { /* already closing */ }
}

function connectThroughProxy(proxyPort, target, caCertPem) {
  return new Promise((resolve, reject) => {
    const raw = net.connect(proxyPort, '127.0.0.1');
    raw.once('error', reject);
    raw.once('connect', () => raw.write(
      `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Bearer ${PROXY_KEY}\r\n\r\n`,
    ));
    let buf = Buffer.alloc(0);
    const onData = (/** @type {Buffer} */ d) => {
      buf = Buffer.concat([buf, d]);
      if (!buf.includes('\r\n\r\n')) return;
      raw.removeListener('data', onData);
      const status = buf.toString('utf8').split('\r\n')[0];
      if (!/ 200 /.test(status)) { raw.destroy(); reject(new Error(status)); return; }
      const sock = tls.connect({ socket: raw, servername: 'localhost', ca: [caCertPem], ALPNProtocols: ['h2'] }, () => resolve(sock));
      sock.once('error', reject);
    };
    raw.on('data', onData);
  });
}

/** @param {string} authorization */
async function relayedAuthorization(authorization) {
  const { caCertPem, leafCertPem, leafKeyPem } = generateCertChain('localhost');
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'x-saw-auth': req.headers.authorization || 'none' });
    res.end('{}');
  });
  const upPort = await listen(upstream);
  const proxy = http.createServer();
  allowLoopbackForward(proxy);
  proxy.on('connect', createConnectHandler({
    config: { upstream: `http://127.0.0.1:${upPort}`, proxy: { apiKey: PROXY_KEY } },
    accountManager: new AccountManager([{ name: 'a', type: 'oauth', accessToken: 'POOLED', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }], 0.98),
    ensureLeaf: async () => ({ key: leafKeyPem, cert: leafCertPem }),
    log: () => {},
  }));
  const proxyPort = await listen(proxy);
  const tlsSock = await connectThroughProxy(proxyPort, `127.0.0.1:${upPort}`, caCertPem);
  try {
    const client = http2.connect('https://localhost', { createConnection: () => tlsSock });
    const req = client.request({ ':method': 'GET', ':path': '/v1/code/whoami', authorization });
    /** @type {any} */
    let resp;
    req.on('response', (h) => { resp = h; });
    req.resume(); req.end();
    await once(req, 'close');
    client.close();
    return resp['x-saw-auth'];
  } finally {
    tlsSock.destroy(); closeHard(proxy); closeHard(upstream);
  }
}

test('a proxy key sent as a bearer inside a tunnel is not relayed upstream', T, async () => {
  assert.equal(await relayedAuthorization(`Bearer ${PROXY_KEY}`), 'none');
});

test('a client bearer inside a tunnel still reaches upstream on a relay path', T, async () => {
  assert.equal(await relayedAuthorization('Bearer client-own-token'), 'Bearer client-own-token');
});
