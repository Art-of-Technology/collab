const { assert, test, load } = require('./helpers.cjs');
const http = require('node:http');

// The key set address of an app comes from its author, so only public internet addresses are accepted.
function modules(env) {
  const globals = { process: { env }, URL, AbortSignal, Buffer, Headers, Response, Uint8Array };
  const safeFetch = load('src/lib/apps/safe-fetch.ts', {
    'node:dns/promises': require('node:dns/promises'), 'node:http': http, 'node:https': require('node:https'), 'node:net': require('node:net'),
  }, globals);
  const jwks = load('src/lib/apps/jwks.ts', { zod: require('zod'), './safe-fetch': safeFetch }, { ...globals, console: { ...console, error() {} } });
  const assertion = load('src/lib/apps/jwt-assertion.ts', { jose: {}, './safe-fetch': safeFetch }, { ...globals, console: { ...console, error() {} } });
  return { ...jwks, ...assertion };
}

async function localServer(t) {
  const seen = { connections: 0 };
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end('{"keys":[{"kty":"RSA","kid":"k1","n":"n","e":"AQAB"}]}');
  });
  server.on('connection', () => { seen.connections += 1; });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, port: server.address().port };
}

test('a key set is not fetched from a private, loopback or link-local address', async t => {
  const { seen, port } = await localServer(t);
  const { getJWKSKeyIds, isJWKSReachable, validateJWKS, validateClientAssertion } = modules({ NODE_ENV: 'production' });
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `2130706433:${port}`, `[::ffff:127.0.0.1]:${port}`, '169.254.169.254', '10.0.0.5', '[fd00::1]']) {
    for (const scheme of ['http', 'https']) {
      const uri = `${scheme}://${host}/jwks.json`;
      assert.equal(await isJWKSReachable(uri), false, uri);
      assert.equal((await getJWKSKeyIds(uri)).length, 0, uri);
      assert.equal((await validateJWKS(uri)).valid, false, uri);
      assert.equal((await validateClientAssertion('a.b.c', 'client', uri, 'https://collab.example/token')).valid, false, uri);
    }
  }
  assert.equal(seen.connections, 0, 'nothing was connected to');
});

test('a key set on an allowed host is still read', async t => {
  const { seen, port } = await localServer(t);
  const { getJWKSKeyIds, isJWKSReachable } = modules({ NODE_ENV: 'production', SAFE_FETCH_ALLOWED_HOSTS: `127.0.0.1:${port}` });
  const uri = `http://127.0.0.1:${port}/jwks.json`;
  assert.equal(await isJWKSReachable(uri), true);
  assert.equal((await getJWKSKeyIds(uri)).join(), 'k1');
  assert.equal(seen.connections, 2);
});
