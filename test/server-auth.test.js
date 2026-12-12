import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function oauth() {
  return {
    name: 'primary',
    type: 'oauth',
    accessToken: 'upstream-oauth-token',
    refreshToken: 'refresh-token',
    expiresAt: Date.now() + 3600_000,
  };
}

async function withRemoteProxy(run, proxyConfig = { apiKey: 'sk-ant-oat-proxy-key' }) {
  let upstreamAuthorization;
  let upstreamRequests = 0;
  const upstream = http.createServer((req, res) => {
    upstreamRequests += 1;
    upstreamAuthorization = req.headers.authorization;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const upstreamPort = await listen(upstream);

  const proxy = createProxyServer(new AccountManager([oauth()], 0.98), {
    proxy: proxyConfig,
    upstream: `http://127.0.0.1:${upstreamPort}`,
  });
  proxy.on('connection', socket => {
    Object.defineProperty(socket, 'remoteAddress', { value: '203.0.113.9' });
  });
  const proxyPort = await listen(proxy);

  try {
    await run({
      request: headers => fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-opus-5', messages: [] }),
      }),
      // A path this proxy relays with the CLIENT's own headers instead of a
      // pooled credential. On `/v1/messages` the account's token overwrites
      // `Authorization` on its way out, which masks anything left in that slot;
      // here nothing does, so it is the path that shows what the auth gate
      // actually consumed.
      relayRequest: headers => fetch(`http://127.0.0.1:${proxyPort}/v1/code/whoami`, { headers }),
      upstream: () => ({ authorization: upstreamAuthorization, requests: upstreamRequests }),
      port: proxyPort,
    });
  } finally {
    proxy.close();
    upstream.close();
  }
}

test('a remote base-URL client may present the proxy API key as Bearer auth', async () => {
  await withRemoteProxy(async ({ request, upstream }) => {
    const response = await request({ authorization: 'Bearer sk-ant-oat-proxy-key' });
    await response.text();

    assert.equal(response.status, 200);
    assert.deepEqual(upstream(), { authorization: 'Bearer upstream-oauth-token', requests: 1 });
  });
});

test('a remote base-URL client may still present the proxy API key as x-api-key', async () => {
  await withRemoteProxy(async ({ request, upstream }) => {
    const response = await request({ 'x-api-key': 'sk-ant-oat-proxy-key' });
    await response.text();

    assert.equal(response.status, 200);
    assert.deepEqual(upstream(), { authorization: 'Bearer upstream-oauth-token', requests: 1 });
  });
});

test('a remote base-URL client with the wrong Bearer key is rejected before upstream', async () => {
  await withRemoteProxy(async ({ request, upstream }) => {
    const response = await request({ authorization: 'Bearer wrong-key' });
    await response.text();

    assert.equal(response.status, 401);
    assert.deepEqual(upstream(), { authorization: undefined, requests: 0 });
  });
});

async function upgradeThroughRemoteProxy(headers) {
  let upstreamAuthorization;
  let upstreamHeaders;
  let upstreamRequests = 0;
  const upstream = http.createServer();
  upstream.on('upgrade', (req, socket) => {
    upstreamRequests += 1;
    upstreamAuthorization = req.headers.authorization;
    upstreamHeaders = req.headers;
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.end();
  });
  const upstreamPort = await listen(upstream);

  const proxy = createProxyServer(new AccountManager([oauth()], 0.98), {
    proxy: { apiKey: 'sk-ant-oat-proxy-key' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
  });
  proxy.on('connection', socket => {
    Object.defineProperty(socket, 'remoteAddress', { value: '203.0.113.9' });
  });
  const proxyPort = await listen(proxy);
  const client = net.connect(proxyPort, '127.0.0.1');

  try {
    await once(client, 'connect');
    client.write(
      'GET /v1/session_ingress/ws/test HTTP/1.1\r\n' +
      'Host: 127.0.0.1\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      Object.entries(headers).map(([key, value]) => `${key}: ${value}\r\n`).join('') +
      '\r\n',
    );
    const [response] = await once(client, 'data');
    return {
      response: response.toString(),
      upstream: { authorization: upstreamAuthorization, requests: upstreamRequests },
      upstreamHeaders,
    };
  } finally {
    client.destroy();
    proxy.close();
    upstream.close();
    upstream.closeAllConnections();
  }
}

test('a remote Upgrade without a proxy key is rejected before upstream', async () => {
  const result = await upgradeThroughRemoteProxy({});

  assert.match(result.response, /401 Unauthorized/);
  assert.deepEqual(result.upstream, { authorization: undefined, requests: 0 });
});

test('a remote Upgrade consumes a matching Bearer proxy key', async () => {
  const result = await upgradeThroughRemoteProxy({ authorization: 'Bearer sk-ant-oat-proxy-key' });

  assert.match(result.response, /101 Switching Protocols/);
  assert.deepEqual(result.upstream, { authorization: undefined, requests: 1 });
});

test('a remote Upgrade authenticated by x-api-key preserves client Authorization', async () => {
  const result = await upgradeThroughRemoteProxy({
    'x-api-key': 'sk-ant-oat-proxy-key',
    authorization: 'Bearer client-own-token',
  });

  assert.match(result.response, /101 Switching Protocols/);
  assert.deepEqual(result.upstream, { authorization: 'Bearer client-own-token', requests: 1 });
});

// A client can present the proxy credential BOTH ways round — an SDK that sets
// `x-api-key` from config while a wrapper adds `Authorization` from the same
// value. Authenticating on one and forwarding the other hands this proxy's own
// key to upstream, and only the pooled routes would have hidden it: they
// overwrite `Authorization` with the account's token, while a relay route
// forwards the client's headers verbatim.
test('a proxy key presented twice is consumed, not forwarded upstream', async () => {
  await withRemoteProxy(async ({ relayRequest, upstream }) => {
    const response = await relayRequest({
      'x-api-key': 'sk-ant-oat-proxy-key',
      authorization: 'Bearer sk-ant-oat-proxy-key',
    });
    await response.text();

    assert.equal(response.status, 200);
    assert.equal(upstream().requests, 1);
    assert.equal(upstream().authorization, undefined, 'the proxy key must not reach upstream');
  });
});

// The mirror case, which the consumption above must not break: a bearer that is
// NOT the proxy key is the client's own upstream credential, and a relay route
// exists precisely to carry it through untouched.
test('a client-owned bearer still reaches upstream when x-api-key authenticated', async () => {
  await withRemoteProxy(async ({ relayRequest, upstream }) => {
    const response = await relayRequest({
      'x-api-key': 'sk-ant-oat-proxy-key',
      authorization: 'Bearer client-own-token',
    });
    await response.text();

    assert.equal(response.status, 200);
    assert.equal(upstream().authorization, 'Bearer client-own-token');
  });
});

// With no proxy key configured every presented value "resolves", so none of
// them is ours: consuming on that answer stripped the client's own credential
// from every relay route of an open proxy.
test('with no proxy key configured a client bearer reaches upstream on a relay route', async () => {
  await withRemoteProxy(async ({ relayRequest, upstream }) => {
    const response = await relayRequest({ authorization: 'Bearer client-own-token' });
    await response.text();

    assert.equal(response.status, 200);
    assert.equal(upstream().authorization, 'Bearer client-own-token');
  }, {});
});

// A client key authenticates as a bearer like the shared key does, scope and
// all: an inference-scoped one is still refused the control plane.
test('an inference-scoped client key presented as a bearer is refused the control plane', async () => {
  const proxyConfig = { apiKey: 'sk-ant-oat-proxy-key', clientKeys: [{ name: 'agent', key: 'tc-agent', scope: 'inference' }] };
  await withRemoteProxy(async ({ request, relayRequest, upstream, port }) => {
    const relayed = await relayRequest({ authorization: 'Bearer tc-agent' });
    await relayed.text();
    assert.equal(relayed.status, 200);
    assert.equal(upstream().authorization, undefined, 'the client key must not reach upstream');

    const control = await fetch(`http://127.0.0.1:${port}/teamclaude/status`, { headers: { authorization: 'Bearer tc-agent' } });
    await control.text();
    assert.equal(control.status, 403);

    const inference = await request({ authorization: 'Bearer tc-agent' });
    await inference.text();
    assert.equal(inference.status, 200);
  }, proxyConfig);
});

// Proxy-Authorization authenticates the hop to this proxy (a client may send it
// on a plain base-URL handshake too). Like every other hop-by-hop header but the
// two the handshake is made of, it stops here; the client's own Authorization
// is for the destination and passes.
test('a remote Upgrade drops Proxy-Authorization and the other hop-by-hop headers', async () => {
  const result = await upgradeThroughRemoteProxy({
    'x-api-key': 'sk-ant-oat-proxy-key',
    authorization: 'Bearer client-own-token',
    'proxy-authorization': 'Basic cHJveHk6a2V5',
    'keep-alive': 'timeout=5',
    'sec-websocket-key': 'test-ws-key',
    'sec-websocket-version': '13',
  });
  assert.match(result.response, /101 Switching Protocols/);
  const seen = result.upstreamHeaders;
  assert.equal(seen['proxy-authorization'], undefined, 'the proxy-hop credential must not reach upstream');
  assert.equal(seen['keep-alive'], undefined);
  assert.equal(seen['x-api-key'], undefined);
  assert.equal(seen.authorization, 'Bearer client-own-token');
  assert.equal(seen.upgrade, 'websocket');
  assert.match(seen.connection, /upgrade/i);
  assert.equal(seen['sec-websocket-key'], 'test-ws-key');
  assert.equal(seen['sec-websocket-version'], '13');
});
