import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { computeCanvasRevision } from '../server/projects/canvas-revision.ts';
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

for (const grouped of [false, true]) {
  test('offline node edits retain all undo steps when groups are ' + (grouped ? 'rebuilt unchanged' : 'absent'), async t => {
    const { useAppStore, api, canvasSaves } = await loadCanvasStore(t);
    // An older document may serialize the same fields in a different order.
    const base = grouped ? scene({ id: 'A', nodeIds: ['0'], name: 'A', color: '#112233' }) : scene();
    if (!grouped) delete base.groups;
    useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base } });
    const state = useAppStore.getState();
    let offline = true, reads = 0, prompts = 0;
    api.getCanvas = async () => { reads++; return base; };
    api.saveCanvas = async (_: string, doc: CanvasDocument) => {
      if (offline) throw new TypeError('offline');
      return { ...doc, revision: 'two' };
    };
    window.confirm = () => { prompts++; return false; };
    const steps = grouped ? 3 : 5;
    for (let y = 1; y <= steps; y++) {
      const nodes = base.nodes.map(n => ({ ...n, position: { ...n.position, y } }));
      // Removing an ungrouped node normalizes the groups into a fresh array.
      if (grouped && y === steps) nodes.pop();
      state.setNodes(nodes, true, true);
      assert.equal(await canvasSaves.flushAll(), false);
    }
    const past = useAppStore.getState().historyPast['p:a'];
    assert.equal(past.length, steps);
    offline = false;
    assert.ok(await canvasSaves.flushAll());
    assert.equal(useAppStore.getState().historyPast['p:a'].length, steps);
    assert.equal(reads, grouped ? 0 : 1); // The five-attempt limit still forces a read.
    assert.equal(prompts, 0);
    for (let y = steps - 1; y >= 0; y--) {
      state.undo();
      assert.equal(state.getActiveCanvas().nodes[0].position.y, y);
    }
    assert.deepEqual(state.getActiveCanvas().nodes, base.nodes);
    assert.ok(await canvasSaves.flushAll());
  });
}

test('a failed retry read retains the group edit without a blind write', async t => {
  const { useAppStore, api, canvasSaves } = await loadCanvasStore(t);
  const base = scene(group('A', '0'));
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base } });
  const events: string[] = [];
  api.saveCanvas = async (_: string, doc: CanvasDocument) => {
    events.push('write');
    if (events.length === 1) throw new TypeError('response lost');
    return doc;
  };
  api.getCanvas = async () => { events.push('read'); throw new TypeError('offline'); };
  const state = useAppStore.getState();
  const local = group('A', '0', '1');
  state.editGroups([local]);
  assert.equal(await canvasSaves.flushAll(), false);
  assert.equal(await canvasSaves.flushAll(), false);
  assert.deepEqual(events, ['write', 'read']);
  assert.deepEqual(state.getActiveCanvas().groups, [local]);
  api.getCanvas = async () => ({ ...scene(local), revision: 'two' });
  assert.ok(await canvasSaves.flushAll());
});

test('a rename and independent remote color change merge without prompting', async t => {
  const a = group('A', '0');
  const remote = { ...a, color: '#abcdef' };
  const { state, flush, writes, prompts } = await conflict(t, scene(a), scene(remote), false);
  state.editGroups([{ ...a, name: 'Renamed' }]);
  assert.ok(await flush());
  assert.deepEqual(prompts, []);
  assert.deepEqual(writes[0].groups, [{ ...remote, name: 'Renamed' }]);
});

test('competing remote and local renames ask before overwriting the saved name', async t => {
  const a = group('A', '0');
  const remote = scene({ ...a, name: 'Remote' });
  const { state, flush, writes, prompts } = await conflict(t, scene(a), remote, false);
  state.editGroups([{ ...a, name: 'Local' }]);
  assert.ok(await flush());
  assert.equal(prompts.length, 1);
  assert.deepEqual(writes, []);
  assert.deepEqual(state.getActiveCanvas().groups, remote.groups);
});

for (const accept of [false, true]) {
  test('draft recovery asks before ungrouping a new remote member, accept=' + accept, async t => {
    const { useAppStore, api, canvasSaves } = await loadCanvasStore(t);
    const base = scene(group('A', '0'));
    const current = { ...scene(group('A', '0', '1')), revision: 'two' };
    useAppStore.setState({
      activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': current },
      accountStatus: { signedIn: false }, projects: [{ id: 'p', rootDir: '/films' }],
    });
    const state = useAppStore.getState();
    const writes: CanvasDocument[] = [];
    api.saveCanvas = async (_: string, doc: CanvasDocument) => { writes.push(doc); return doc; };
    const draft = { base, canvas: scene(), past: [], future: [] };
    let prompts = 0;
    const restored = state.restoreCanvasDraft(['local', '/films', 'p', 'a', 'writer'], draft, current,
      () => { prompts++; return accept; });
    assert.ok(await canvasSaves.flushAll());
    assert.equal(prompts, 1);
    assert.equal(restored, accept);
    assert.equal(writes.length, Number(accept));
    if (accept) {
      assert.deepEqual(writes[0].groups, []);
      state.undo();
      await canvasSaves.flushAll();
    }
    assert.deepEqual(state.getActiveCanvas().groups, current.groups);
  });

  for (const field of ['nodeIds', 'name', 'color', 'padding'] as const) {
    test('lost group response followed by remote reversal of ' + field + ', accept=' + accept, async t => {
      const { useAppStore, api, canvasSaves, ApiError } = await loadCanvasStore(t);
      const original = group('A', '0');
      const changes = { nodeIds: ['0', '1'], name: 'Renamed', color: '#abcdef', padding: { left: 1, top: 2, right: 3, bottom: 4 } };
      const edit = { ...original, [field]: changes[field] };
      const stamp = (doc: CanvasDocument) => ({ ...doc, revision: computeCanvasRevision(doc) });
      const base = stamp(scene(original));
      let disk = base;
      const events: string[] = [];
      useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': base }, locale: 'en-US' });
      window.confirm = message => { assert.match(String(message), /group/i); events.push('confirm'); return accept; };
      api.getCanvas = async () => { events.push('read'); return disk; };
      api.saveCanvas = async (_: string, doc: CanvasDocument) => {
        events.push('write');
        if (doc.revision !== disk.revision) throw new ApiError('conflict', 409);
        disk = stamp(doc);
        if (events.length === 1) throw new TypeError('response lost');
        return disk;
      };
      const state = useAppStore.getState();
      state.editGroups([edit]);
      assert.equal(await canvasSaves.flushAll(), false);
      assert.deepEqual(disk.groups, [edit]);
      // Membership returns to exactly the original revision. Other reversals
      // include a separate edit so that the revision conflict path runs too.
      disk = stamp({ ...disk, name: field === 'nodeIds' ? base.name : 'Remote', groups: [original] });
      assert.equal(disk.revision === base.revision, field === 'nodeIds');
      assert.ok(await canvasSaves.flushAll());
      assert.deepEqual(events, ['write', 'read', 'confirm', ...(accept ? ['write'] : [])]);
      assert.deepEqual(disk.groups, [accept ? edit : original]);
      assert.equal(disk.name, field === 'nodeIds' ? base.name : 'Remote');
      if (!accept) {
        state.undo();
        assert.deepEqual(state.getActiveCanvas().groups, [edit]);
        await canvasSaves.flushAll();
      }
    });
  }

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
