import assert from 'node:assert/strict';
import { test } from 'node:test';
import { b64encode, importAesKey, seal } from '../digest-extension/lib/crypto.js';
import { cancelCollect, lockCollect, resumeCollect } from '../digest-extension/collect.js';

function storage(values) {
  return {
    async get(names) {
      return Object.fromEntries((Array.isArray(names) ? names : [names]).map(name => [name, structuredClone(values[name])]));
    },
    async set(patch) { Object.assign(values, structuredClone(patch)); },
    async clear() { for (const key of Object.keys(values)) delete values[key]; },
  };
}

for (const operation of ['cancel', 'lock']) {
  test(`${operation} aborts a Reddit read and leaves the job cancelled`, async t => {
    const rawKey = new Uint8Array(32);
    const wrappedToken = await seal(await importAesKey(rawKey), 'local/token', 'test-token');
    const local = {
      wrappedToken, pairing: { owner: 'owner', repo: 'state' }, deviceId: 'test-device',
      collectJob: {
        id: 'job', state: 'running', index: 0, items: [], sources: [
          { id: 'one', platform: 'reddit', handle: 'r/Example' },
          { id: 'two', platform: 'reddit', handle: 'r/Another' },
        ],
      },
    };
    const session = storage({ rawKey: b64encode(rawKey) });
    globalThis.chrome = { storage: { local: storage(local), session }, permissions: { contains: async () => true } };
    t.after(() => { delete globalThis.chrome; });
    let started;
    const fetching = new Promise(resolve => { started = resolve; });
    const request = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
      started(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const run = resumeCollect();
    const signal = await fetching;
    if (operation === 'lock') {
      await session.clear();
      await lockCollect();
    } else {
      await cancelCollect();
    }
    await run;
    assert.equal(signal.aborted, true);
    assert.equal(local.collectJob.state, 'cancelled');
    assert.deepEqual(local.collectJob.items, []);
    assert.equal(request.mock.callCount(), 1);
  });
}
