import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { CanvasDocument, CanvasGroup } from '../shared/types.ts';
import { droppedGroups } from '../shared/group-layout.ts';
import { loadCanvasStore } from './helpers/canvas-store.ts';

function group(id: string, ...nodeIds: string[]): CanvasGroup {
  return { id, name: id, color: '#112233', nodeIds };
}

function scene(...groups: CanvasGroup[]): CanvasDocument {
  return {
    id: 'a', projectId: 'p', name: 'Scene', revision: 'one', createdAt: '', updatedAt: '',
    nodes: ['0', '1', '2', '3'].map((id, i) => ({
      id, type: 'image', position: { x: i * 500, y: 0 },
      data: { nodeType: 'image', label: id, status: 'idle' },
    })),
    edges: [], groups,
  };
}

async function conflict(t: TestContext, base: CanvasDocument, remote: CanvasDocument, accept = true, lost = false) {
  const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base }, locale: 'en-US' });
  const prompts: string[] = [];
  const writes: CanvasDocument[] = [];
  window.confirm = message => { prompts.push(String(message)); return accept; };
  api.getCanvas = async () => ({ ...remote, revision: 'two' });
  api.saveCanvas = async (_: string, canvas: CanvasDocument) => {
    if (lost) {
      lost = false;
      throw new TypeError('response lost');
    }
    if (canvas.revision === base.revision) throw new ApiError('conflict', 409);
    writes.push(canvas);
    return canvas;
  };
  return { state: useAppStore.getState(), prompts, writes, flush: () => canvasSaves.flushAll() };
}

test('deleting the last local members preserves a concurrent addition to the empty group', async t => {
  const base = scene(group('A', '0', '1'));
  const remote = scene({ ...group('A', '0', '1', '2'), name: 'Remote' });
  const { state, flush, writes, prompts } = await conflict(t, base, remote);
  state.deleteElements(['0', '1'], []);
  assert.ok(await flush());
  assert.deepEqual(writes[0].nodes.map(n => n.id), ['2', '3']);
  assert.deepEqual(writes[0].groups, [{ ...group('A', '2'), name: 'Remote' }]);
  assert.deepEqual(prompts, []);
});

test('dragging the last member out preserves a concurrent addition', async t => {
  const base = scene(group('A', '0'));
  const moved = base.nodes.map(n => n.id === '0' ? { ...n, position: { x: -1000, y: 0 } } : n);
  const groups = droppedGroups(base.groups!, base.nodes, moved, {});
  assert.deepEqual(groups, []);
  const { state, flush, writes, prompts } = await conflict(t, base, scene(group('A', '0', '1')));
  state.setNodes(moved);
  state.editGroups(groups, undefined, false);
  assert.ok(await flush());
  assert.deepEqual(writes[0].groups, [group('A', '1')]);
  assert.deepEqual(prompts, []);
});

test('opposite transfers survive when each editor empties a different frame', async t => {
  const base = scene(group('A', '0'), group('B', '1'));
  const { state, flush, writes, prompts } = await conflict(t, base, scene(group('A', '0', '1')));
  state.editGroups([group('B', '1', '0')]);
  assert.ok(await flush());
  assert.deepEqual(writes[0].groups, [group('B', '0'), group('A', '1')]);
  assert.deepEqual(prompts, []);
});

test('the chosen owner does not depend on group order during replay', async t => {
  const { server } = await loadCanvasStore(t);
  const { reconcileCanvas } = await server.ssrLoadModule('/src/store/reconcileCanvas.ts');
  const a = group('A', '0'), b = group('B', '1', '2');
  for (const local of [scene(a, b), scene(b, a)]) {
    const merged = reconcileCanvas(local, scene(group('A', '0', '1')), scene(a));
    assert.deepEqual(merged.groups, local.groups);
  }
});

test('a lost response with the intended membership on disk needs no prompt', async t => {
  const base = scene(group('A', '0'));
  const remote = scene(group('A', '0', '1', '2'));
  const { state, flush, writes, prompts } = await conflict(t, base, remote, false, true);
  state.editGroups([group('A', '0', '1')]);
  assert.equal(await flush(), false);
  assert.ok(await flush());
  assert.deepEqual(writes[0].groups, remote.groups);
  assert.deepEqual(prompts, []);
});

for (const accept of [false, true]) {
  test('explicit ungroup asks before removing a new remote member, accept=' + accept, async t => {
    const base = scene(group('A', '0'));
    const remote = scene(group('A', '0', '1'));
    const { state, flush, writes, prompts } = await conflict(t, base, remote, accept);
    state.editGroups([]);
    assert.ok(await flush());
    assert.equal(prompts.length, 1);
    assert.equal(writes.length, Number(accept));
    assert.deepEqual(state.getActiveCanvas().groups, accept ? [] : remote.groups);
  });

  test('a lost group save followed by a remote removal asks before retry, accept=' + accept, async t => {
    const base = scene(group('A', '0'));
    const remote = { ...base, name: 'Remote edit' };
    const { state, flush, writes, prompts } = await conflict(t, base, remote, accept, true);
    const local = [group('A', '0', '1')];
    state.editGroups(local);
    assert.equal(await flush(), false);
    assert.ok(await flush());
    assert.equal(prompts.length, 1);
    assert.equal(writes.length, Number(accept));
    assert.equal(state.getActiveCanvas().name, remote.name);
    assert.deepEqual(state.getActiveCanvas().groups, accept ? local : remote.groups);
  });

  test('competing assignments ask before retry, accept=' + accept, async t => {
    const base = scene(group('A', '0'));
    const remote = scene(group('A', '0', '1', '3'));
    const { state, flush, writes, prompts } = await conflict(t, base, remote, accept);
    const local = [group('A', '0'), group('B', '1', '2')];
    state.editGroups(local);
    assert.ok(await flush());
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /group/i);
    assert.equal(writes.length, Number(accept));
    if (accept) {
      assert.deepEqual(writes[0].groups, [group('A', '0', '3'), group('B', '1', '2')]);
    } else {
      assert.deepEqual(state.getActiveCanvas().groups, remote.groups);
      state.undo();
      assert.deepEqual(state.getActiveCanvas().groups, local);
      await flush();
    }
  });
}
