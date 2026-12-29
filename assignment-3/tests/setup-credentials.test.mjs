import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkRepos, setRuntimeSecrets } from '../digest-extension/lib/setup.js';
import { b64encode } from '../digest-extension/lib/crypto.js';
import nacl from '../digest-extension/lib/vendor/tweetnacl.js';

const owner = 'sample';
const engine = 'digest-engine';
const state = 'digest-state';
const setup = 'test-browser-credential';
const stateToken = 'github_pat_sample_state';
const dispatchToken = 'github_pat_sample_dispatch';

function mockGitHub(t, { allowSibling = false, repositoryCount = 2 } = {}) {
  const key = b64encode(nacl.box.keyPair().publicKey);
  return t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    const token = options.headers.Authorization.replace(/^Bearer /, '');
    if (path === '/user') return Response.json({ login: owner });
    if (path === '/user/installations') return Response.json({
      installations: [{ id: 5, account: { login: owner }, repository_selection: 'selected' }],
    });
    if (path === '/user/installations/5/repositories') return Response.json({
      total_count: repositoryCount, repositories: [engine, state].map(name => ({ name, private: true })),
    });
    if (path.endsWith('/actions/secrets/public-key')) return Response.json({ key, key_id: 'test' });
    if (options.method === 'PUT') {
      assert.equal(token, setup);
      assert.deepEqual(Object.keys(JSON.parse(options.body)).sort(), ['encrypted_value', 'key_id']);
      return new Response(null, { status: 204 });
    }
    if (path === `/repos/${owner}/${state}` && token === stateToken
        || path === `/repos/${owner}/${engine}` && token === dispatchToken
        || allowSibling) return Response.json({ private: true });
    return Response.json({}, { status: 404 });
  });
}

test('workflow credential setup uses separate scoped tokens', async t => {
  const fetch = mockGitHub(t);
  await setRuntimeSecrets(setup, owner, engine, state, stateToken, dispatchToken);
  assert.deepEqual(fetch.mock.calls.filter(c => c.arguments[1].method === 'PUT')
    .map(c => new URL(c.arguments[0]).pathname), [
    `/repos/${owner}/${engine}/actions/secrets/STATE_TOKEN`,
    `/repos/${owner}/${state}/actions/secrets/ENGINE_DISPATCH_TOKEN`,
  ]);
});

test('workflow credentials with access to both repositories are rejected before saving', async t => {
  const fetch = mockGitHub(t, { allowSibling: true });
  await assert.rejects(setRuntimeSecrets(setup, owner, engine, state, stateToken, dispatchToken), /one|only/);
  assert.equal(fetch.mock.calls.some(c => c.arguments[1].method === 'PUT'), false);
});

test('reconnect checks the account and rejects incomplete repository listings', async t => {
  mockGitHub(t, { repositoryCount: 101 });
  await assert.rejects(checkRepos(setup, 'other'), /sign in/i);
  await assert.rejects(checkRepos(setup, owner), /two private Digest/);
});
