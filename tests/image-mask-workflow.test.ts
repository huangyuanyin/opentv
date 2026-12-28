import assert from 'node:assert/strict';
import test from 'node:test';
import { compatibleCatalog, readCompatibleCatalog } from '../shared/compatible-capabilities.ts';
import { maskDestination } from '../shared/image-mask.ts';
import { canvasFixture, loadUi } from './helpers/agent-context-fixture.ts';

const providerId = 'studio';
const baseUrl = 'https://studio.invalid/v1';
const provider = { id: providerId, kind: 'openai-compatible' as const, name: 'Studio', enabled: true,
  hasApiKey: true, baseUrl, updatedAt: '2026-01-01T00:00:00Z' };
const models = compatibleCatalog({ providerId, baseUrl }, readCompatibleCatalog([{ id: 'gpt-image-2' }]));
const data = { model: models[0].id, providerId, prompt: 'Sunrise' };
const source = { kind: 'image', relativePath: 'assets/sun.png', name: 'sun.png', id: 'sun' };
const ref = { ...source, relativePath: 'assets/moon.png', id: 'moon' };
const imageMask = { relativePath: 'assets/mask.png', source: source.relativePath,
  imageCount: 2, route: maskDestination(provider, models[0])!.route };

for (const locked of [false, true]) test('masked workflow stops before asking to send a planned ' +
  (locked ? 'locked reference' : 'connected source'), async t => {
  const { store, api } = await loadUi(t);
  const upstream = { id: 'actor', type: 'image', data: { ...data, outputAssets: [locked ? ref : source] } };
  const edit = { id: 'edit', type: 'image', data: { ...data, mode: 'image-to-image', imageMask, inputAssets: [locked ? source : ref] } };
  const canvas = { ...canvasFixture(), nodes: [upstream, edit], consistencyLock: { locked, characterIds: ['star'] },
    edges: locked ? [] : [{ source: upstream.id, target: edit.id }] };
  const confirmations: string[] = [];
  const messages: string[] = [];
  store.setState({
    activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': canvas }, locale: 'en-US',
    projects: [{ id: 'p', entities: [{ id: 'star', kind: 'character', name: 'Star', refNodeId: upstream.id }] }],
    providers: [provider], models, bootstrapped: true, modelsLoaded: true, modelsStatus: 'ready',
    pushToast: (message: string) => messages.push(message),
    requestConfirmation: (message: string) => { confirmations.push(message); return false; },
  });
  api.saveCanvas = async () => canvas;
  const submit = api.runWorkflow = t.mock.fn();
  await store.getState().runWorkflow({ nodeIds: [edit.id] });
  assert.match(confirmations.pop() ?? '', /studio\.invalid/);
  await store.getState().runWorkflow({ all: true });
  assert.deepEqual(confirmations, []);
  assert.match(messages.at(-1) ?? '', /reattach/i);
  assert.equal(submit.mock.callCount(), 0);
});

test('a canvas with only a detached mask still requests media health', async t => {
  const { store, api } = await loadUi(t);
  const doc = { ...canvasFixture(), nodes: [{ id: 'edit', type: 'image', data: { imageMask } }] };
  api.getProject = async () => ({ project: { id: 'p', activeCanvasId: 'a' }, activeCanvas: doc });
  const probe = api.checkCanvasMediaHealth = t.mock.fn(async () => ({ mediaHealth: {} }));
  store.setState({ refreshProjectAssets: async () => {}, loadSessions: async () => {} });
  assert.equal((await store.getState().openProject('p')).ok, true);
  assert.equal(probe.mock.callCount(), 1);
});
