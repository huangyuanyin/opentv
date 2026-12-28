import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { computeUsageAnalytics } from '../server/projects/analytics.ts';
import { ProjectStore } from '../server/projects/store.ts';
import { WorkflowExecutor } from '../server/workflows/executor.ts';
import { frameNode } from '../shared/extracted-frame.ts';

async function setup(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'opentv-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ProjectStore(root);
  const { project, canvas } = await store.createProject({ name: 'Local usage' });
  const usage = () => computeUsageAnalytics(new ProjectStore(root));
  return { root, store, ids: [project.id, canvas.id] as const, usage };
}

test('local frames retain their take without adding usage or archiving a generation on deletion', async t => {
  const { store, ids, usage } = await setup(t);
  const frame = frameNode([], undefined, { id: 'png', kind: 'image', name: 'frame.png', relativePath: 'assets/images/frame.png',
    createdAt: new Date().toISOString(), frameSource: { sourceProjectId: ids[0], sourceAssetId: 'v', target: 'last', actualTimeSec: 2 },
  }, 'Frame', 'frame');
  const baseline = await usage();
  await store.updateCanvas(...ids, { nodes: [frame] });
  assert.equal((await store.getCanvas(...ids)).nodes[0].data.takeHistory?.length, 1);
  assert.deepEqual(await usage(), baseline);
  await store.deleteNode(...ids, frame.id);
  assert.equal((await store.getProject(ids[0])).archivedTakeUsage?.length ?? 0, 0);
  assert.deepEqual(await usage(), baseline);
});

test('OPEND-7242: copies, take selection, deletion and undo preserve historical usage', async t => {
  const { store, ids, usage } = await setup(t);
  const modelId = 'opendesign:happywan';
  const takeHistory = [0.0375, 0.015].map((costUsd, i) => ({
    id: `take-${i}`, createdAt: new Date(i).toISOString(), modelId, costUsd, prompt: 'private prompt',
    durationSec: i ? 10 : 5,
  }));
  const { node } = await store.addNode(...ids, {
    type: 'video', data: { model: modelId, takeHistory, activeTakeIndex: 1, status: 'completed' },
  });
  for (const take of takeHistory) await store.addProjectCost(ids[0], take.costUsd);
  const expected = await usage();
  assert.equal(expected.totalGenerations, 2);
  assert.equal(expected.totalCostUsd, 0.0525);
  assert.deepEqual(expected.byModel, [{ modelId, count: 2, costUsd: 0.0525 }]);
  node.data.activeTakeIndex = 0;
  await store.updateCanvas(...ids, { nodes: [node, { ...node, id: 'copy' }] });
  assert.deepEqual(await usage(), expected);
  await store.deleteNode(...ids, 'copy');
  const duplicate = await store.duplicateCanvas(...ids);
  assert.deepEqual(await usage(), expected);
  await store.deleteCanvas(ids[0], duplicate.id);
  await store.deleteNode(...ids, node.id);
  assert.deepEqual(await usage(), expected);
  assert.doesNotMatch(JSON.stringify(await store.getProject(ids[0])), /private prompt/);
  await store.updateCanvas(...ids, { nodes: [node] });
  assert.deepEqual(await usage(), expected);
});

test('OPEND-7242: deleting the only canvas with history retains even zero-cost takes', async t => {
  const { store, ids, usage } = await setup(t);
  await store.addNode(...ids, { type: 'video', data: {
    takeHistory: [{ id: 'take-free', createdAt: new Date().toISOString(), costUsd: 0, prompt: '' }],
  } });
  await store.createCanvas(ids[0], { name: 'Empty' });
  await store.deleteCanvas(...ids);
  assert.equal((await usage()).totalGenerations, 1);
});

test('OPEND-7250: concurrent project cost increments cannot overwrite one another', async t => {
  const { store, ids } = await setup(t);
  await Promise.all([0.0002, 0.0006, 0.0002, 0.0006].map(cost => store.addProjectCost(ids[0], cost)));
  assert.equal((await store.getProject(ids[0])).totalCostUsd, 0.0016);
});

test('OPEND-7250: independent server and MCP stores serialize accounting and canvas changes', async t => {
  const { root, store, ids, usage } = await setup(t);
  const mcp = new ProjectStore(root);
  const { node } = await store.addNode(...ids, { type: 'audio', data: {
    takeHistory: [{ id: 'take-1', createdAt: new Date().toISOString(), costUsd: 0.0002, prompt: '' }],
  } });
  await Promise.all([
    store.addProjectCost(ids[0], 0.0002),
    mcp.addProjectCost(ids[0], 0.0006),
    store.deleteNode(...ids, node.id),
    mcp.updateProject(ids[0], { name: 'Renamed' }),
  ]);
  const project = await mcp.getProject(ids[0]);
  assert.equal(project.totalCostUsd, 0.0008);
  assert.equal(project.name, 'Renamed');
  assert.equal(project.archivedTakeUsage?.length, 1);
  assert.equal((await usage()).totalGenerations, 1);
});

for (const parallel of [true, false]) {
  test(`OPEND-7250: two ${parallel ? 'parallel' : 'serial'} rounds of speech survive node deletion`, async t => {
    const { store, ids, usage } = await setup(t);
    const byte = 'opendesign:byteplus-tts-2';
    const eleven = 'opendesign:elevenlabs/v4-turbo/text-to-speech';
    const calls: string[] = [];
    const executor = new WorkflowExecutor(store, {
      async generateText() { throw new Error('unexpected text'); },
      async generateImage() { throw new Error('unexpected image'); },
      async generateVideo() { throw new Error('unexpected video'); },
      async generateAudio({ model, text }) {
        assert.equal(text, '列车即将进站');
        assert.ok(model === byte || model === eleven);
        calls.push(model);
        return { outputs: [], model, costUsd: model === byte ? 0.0002 : 0.0006 };
      },
    });
    const nodes = ['a', 'b', 'c', 'd'];
    for (const [i, id] of nodes.entries()) {
      await store.addNode(...ids, {
        id, type: 'audio', data: { model: i % 2 ? eleven : byte, dialogueText: '列车即将进站' },
      });
    }
    for (let round = 0; round < 2; round++) {
      if (parallel) await executor.runWorkflow(...ids, { all: true, guarded: true, concurrency: 4 });
      else for (const id of nodes) await executor.runNode(...ids, id, { guarded: true });
    }
    assert.equal(calls.length, 8);
    assert.equal((await store.getProject(ids[0])).totalCostUsd, 0.0032);
    const expected = await usage();
    assert.equal(expected.totalGenerations, 8);
    assert.equal(expected.totalCostUsd, 0.0032);
    assert.deepEqual(expected.byModel, [
      { modelId: eleven, count: 4, costUsd: 0.0024 },
      { modelId: byte, count: 4, costUsd: 0.0008 },
    ]);
    await store.updateCanvas(...ids, { nodes: [] });
    assert.deepEqual(await usage(), expected);
  });
}

test('project deletion waits for accounting and leaves no partial project', async t => {
  const { store, ids, root } = await setup(t);
  const mcp = new ProjectStore(root);
  const [updated] = await Promise.all([
    store.addProjectCost(ids[0], 0.0006),
    store.deleteProject(ids[0]),
  ]);
  assert.equal(updated.totalCostUsd, 0.0006);
  assert.deepEqual(await mcp.listProjects(), []);
  await assert.rejects(mcp.addProjectCost(ids[0], 0.0002), /Project not found/);
});

test('independent stores preserve concurrent folder registrations and unlinks', async t => {
  const { root, store } = await setup(t);
  const mcp = new ProjectStore(root);
  const external = await mkdtemp(path.join(os.tmpdir(), 'opentv-linked-'));
  t.after(() => rm(external, { recursive: true, force: true }));
  const [a, b] = await Promise.all([
    store.linkFolder(path.join(external, 'a')),
    mcp.linkFolder(path.join(external, 'b')),
  ]);
  assert.equal(await store.resolveProjectRoot(a.project.id), a.project.rootDir);
  assert.equal(await store.resolveProjectRoot(b.project.id), b.project.rootDir);
  const [, c] = await Promise.all([
    store.deleteProject(a.project.id),
    mcp.linkFolder(path.join(external, 'c')),
  ]);
  await assert.rejects(store.resolveProjectRoot(a.project.id), /Project not found/);
  assert.equal(await store.resolveProjectRoot(b.project.id), b.project.rootDir);
  assert.equal(await store.resolveProjectRoot(c.project.id), c.project.rootDir);
});

test('OPEND-7134: library assets add no usage until a successful generation', async t => {
  const { store, ids, usage } = await setup(t);
  const before = await usage();
  const model = 'google/gemini-3.1-flash-tts';
  for (const kind of ['image', 'audio', 'audio'] as const) {
    const name = kind === 'image' ? 'still.png' : 'voice.mp3';
    await store.addNode(...ids, { type: kind, data: {
      status: 'completed', model: kind === 'audio' ? model : 'opendesign:gpt-image-2',
      outputAssets: [{ id: name, name, relativePath: name, createdAt: new Date().toISOString(), kind }],
      dialogueText: '列车即将进站',
    } });
  }
  const { nodes } = await store.getCanvas(...ids);
  assert.equal(nodes.length, 3);
  assert.deepEqual(await usage(), before);

  const executor = new WorkflowExecutor(store, {
    async generateText() { throw new Error('unexpected text'); },
    async generateImage() { throw new Error('unexpected image'); },
    async generateVideo() { throw new Error('unexpected video'); },
    async generateAudio() { return { outputs: [], model, costUsd: 0.0006 }; },
  });
  await executor.runNode(...ids, nodes[1].id, { guarded: true });
  const after = await usage();
  assert.equal(after.totalGenerations, 1);
  assert.equal(after.totalCostUsd, 0.0006);
  assert.deepEqual(after.byModel, [{ modelId: model, count: 1, costUsd: 0.0006 }]);
});

test('OPEND-7143: unverified local costs and missing speech costs are not settlements', async t => {
  const { store, ids, usage } = await setup(t);
  const take = { id: 'speech', createdAt: new Date().toISOString(), modelId: 'tts', costUsd: 0, prompt: '' };
  await store.addNode(...ids, { type: 'audio', data: { takeHistory: [take] } });
  await store.addNode(...ids, { type: 'image', data: { lastCostUsd: 0.015 } });
  const summary = await usage();
  assert.equal(summary.settledCostUsd, undefined);
  assert.equal(summary.unknownCostCount, 1);
  assert.equal(summary.byModality.audio.unknownCostCount, 1);
  assert.equal(summary.byModality.audio.settledCostUsd, undefined);
  assert.equal(summary.byProject[0].unknownCostCount, 1);
  assert.equal(summary.byModel.find(m => m.modelId === 'tts')?.unknownCostCount, 1);
  assert.equal(summary.totalCostUsd, 0.015);
  assert.equal(summary.totalGenerations, 2);
});

test('OPEND-7143: a zero receipt replaces the recorded estimate without erasing legacy spend', async t => {
  const { store, ids, usage } = await setup(t);
  const take = {
    id: 'take-video', createdAt: new Date().toISOString(), modelId: 'opendesign:happywan',
    costUsd: 0.225, durationSec: 5, prompt: '',
  };
  const { node } = await store.addNode(...ids, { type: 'video', data: { takeHistory: [take] } });
  await store.addProjectCost(ids[0], take.costUsd, {
    id: 'job', taskId: 'task', accountHash: 'mock', canvasId: ids[1], nodeId: node.id,
    status: 'succeeded', actualCostUsd: 0, take,
  });
  const summary = await usage();
  assert.equal(summary.totalCostUsd, 0);
  assert.equal(summary.settledCostUsd, 0);
  assert.equal(summary.byProject[0].costUsd, 0);
  assert.equal(summary.byModality.video.costUsd, 0);
  assert.equal(summary.byModel[0].costUsd, 0);
  await store.addProjectCost(ids[0], 0.015);
  assert.equal((await usage()).totalCostUsd, 0.015);
});

const shot = { id: 'a', index: 1, title: 'Arrival', scene: 'Pier', visualPrompt: 'Boat', durationSec: 5 };

for (const manualFirst of [true, false]) {
  test(manualFirst ? 'manual script runs keep history without adding usage'
    : 'unpriced script generations survive switching to manual and deleting the node', async t => {
    const { store, ids, usage } = await setup(t);
    const model = 'unpriced-script-model';
    let calls = 0;
    const executor = new WorkflowExecutor(store, {
      async generateText() {
        calls++;
        return { text: JSON.stringify({ shots: [shot] }), model, costUsd: 0 };
      },
      async generateImage() { throw new Error('unexpected image'); },
      async generateVideo() { throw new Error('unexpected video'); },
      async generateAudio() { throw new Error('unexpected audio'); },
    });
    const { node } = await store.addNode(...ids, { type: 'script', data: {
      model, prompt: 'A boat arrives', mode: manualFirst ? 'manual' : 'script',
      scriptShots: manualFirst ? [shot] : [],
    } });
    const run = () => executor.runNode(...ids, node.id, { guarded: true });
    if (!manualFirst) {
      await run();
      assert.equal(calls, 1);
      await store.updateNode(...ids, node.id, { data: { mode: 'manual' } });
    }
    const before = await usage();
    assert.equal(before.totalGenerations, calls);
    assert.equal(before.unknownCostCount ?? 0, calls);
    await run();
    assert.equal(calls, manualFirst ? 0 : 1);
    assert.equal((await store.getCanvas(...ids)).nodes[0].data.takeHistory?.length, calls + 1);
    assert.deepEqual(await usage(), before);
    await store.deleteNode(...ids, node.id);
    assert.deepEqual(await usage(), before);
  });
}
