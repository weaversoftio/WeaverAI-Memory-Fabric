import assert from 'node:assert/strict';
import test from 'node:test';
import { addMembers } from '../src/components/team/addMembers.ts';

test('adds each new account once and skips existing members', async () => {
  const calls = [];
  const result = await addMembers(['a', 'b', 'b', 'c'], new Set(['a']), async id => calls.push(id));
  assert.deepEqual(calls, ['b', 'c']);
  assert.deepEqual(result, { added: ['b', 'c'], failed: [], skipped: 1 });
});

test('continues after an error and retries only missing members', async () => {
  const calls = [];
  const result = await addMembers(['a', 'b', 'c'], new Set(), async id => {
    if (id !== 'c') throw new Error('connection interrupted');
    calls.push(id);
  });
  assert.deepEqual(result.failed, ['a', 'b']);
  const retry = await addMembers(result.failed, new Set(['a', 'c']), async id => calls.push(id));
  assert.deepEqual(calls, ['c', 'b']);
  assert.deepEqual(retry, { added: ['b'], failed: [], skipped: 1 });
});
