import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import { runCommand } from '../server/child-processes.ts';
import { resolveMediaBinaries } from '../server/media/ffmpeg.ts';
import { extractVideoFrame } from '../server/media/extract-frame.ts';
import { callOpenTvMcpTool } from '../server/mcp/tools.ts';
import { frameInput, frameNode } from '../shared/extracted-frame.ts';
import { isWorkflowSource } from '../shared/media-refs.ts';
import { templateMediaSource } from '../server/projects/asset-paths.ts';
import { createServer } from './fixtures/server.ts';
import { canvasFixture, loadUi } from './helpers/agent-context-fixture.ts';

test('AVI with reordered frames extracts the final decoded picture, including past EOF', async t => {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg || !ffprobe) return t.skip('FFmpeg tools unavailable');
  const dir = await mkdtemp(join(tmpdir(), 'opentv-avi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const videoPath = join(dir, 'reordered.avi');
  await runCommand(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=30:d=4',
    '-c:v', 'mpeg4', '-bf', '2', videoPath]);
  const { stdout } = await runCommand(ffmpeg, ['-v', 'error', '-i', videoPath, '-vf', 'select=gte(n\\,118)',
    '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], { encoding: 'buffer' });
  const size = 160 * 90 * 4;
  assert.equal(stdout.length, 2 * size);
  assert.ok(!stdout.subarray(0, size).equals(stdout.subarray(size)));
  const last = await extractVideoFrame({ videoPath, target: 'last' });
  assert.ok(PNG.sync.read(last.buffer).data.equals(stdout.subarray(size)));
  assert.deepEqual(await extractVideoFrame({ videoPath, target: 'time', timestampSec: 10 }), last);
});

test('frame asset events refresh the library and only the updated canvas is checked', async t => {
  const { store, api, vite } = await loadUi(t);
  const { extractFrameToCanvas } = await vite.ssrLoadModule('/src/components/canvas/extractFrame.ts');
  const video = { id: 'v', kind: 'video', relativePath: 'assets/videos/v.mp4' };
  const node = { id: 'shot', type: 'video', position: { x: 0, y: 0 },
    data: { nodeType: 'video', label: 'Shot', status: 'completed', outputAssets: [video] } };
  const refreshProjectAssets = t.mock.fn(async () => {});
  const refreshCanvasMediaHealth = t.mock.fn(async () => ({}));
  store.setState({ activeProjectId: 'p', activeCanvasId: 'a', canvases: { 'p:a': { ...canvasFixture(), nodes: [node] } },
    refreshProjectAssets, refreshCanvasMediaHealth, saveActiveCanvas: async () => {}, pushToast: () => {} });
  const event = { type: 'assets:updated', projectId: 'p', canvasId: 'a' };
  api.extractVideoFrame = async () => {
    store.getState().handleAppEvent({ ...event, payload: { source: 'extracted-frame' } });
    return { asset: { id: 'image', kind: 'image', relativePath: 'assets/images/frame.png' }, actualTimeSec: 1 };
  };
  await extractFrameToCanvas('shot', 'last_continue_video', 'node_actions', undefined, () => ({}));
  assert.equal(refreshProjectAssets.mock.callCount(), 1);
  assert.equal(refreshCanvasMediaHealth.mock.callCount(), 1);
  const updated = store.getState().getActiveCanvas();
  assert.equal(updated.nodes.length, 3);
  assert.equal(updated.edges.length, 1);
  assert.deepEqual(refreshCanvasMediaHealth.mock.calls[0].arguments, ['p', 'a', updated]);
  store.getState().handleAppEvent({ ...event, payload: {} });
  assert.equal(refreshCanvasMediaHealth.mock.callCount(), 2);
});

test('video frames preserve presentation time, ownership and the original pixels', async t => {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg || !ffprobe) return t.skip('FFmpeg tools unavailable');
  const dir = await mkdtemp(join(tmpdir(), 'opentv-frames-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const videoPath = join(dir, 'shot 1.mp4');
  await runCommand(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i',
    'nullsrc=s=160x90:r=30:d=3,geq=lum=50+N+floor(X/4)+floor(Y/4):cb=128:cr=128', '-f', 'lavfi', '-i', 'anullsrc=d=7',
    '-c:v', 'libx264', '-qp', '0', '-c:a', 'aac', videoPath]);
  const { stdout } = await runCommand(ffmpeg, ['-v', 'error', '-i', videoPath, '-an',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], { encoding: 'buffer', maxBuffer: 6000000 });
  const frameBytes = 160 * 90 * 4;
  const pixels = (index: number) => stdout.subarray(index * frameBytes, (index + 1) * frameBytes);
  for (const [timestampSec, index] of [[-1, 0], [2.4, 72], [2.41, 72], [2.45, 73], [3, 89], [6, 89]]) {
    const frame = await extractVideoFrame({ videoPath, target: 'time', timestampSec });
    assert.ok(Math.abs(frame.actualTimeSec - index / 30) < 1e-8);
    assert.ok(PNG.sync.read(frame.buffer).data.equals(pixels(index)), `Frame mismatch at ${timestampSec}s`);
  }
  const modern = (await runCommand(ffmpeg, ['-version'])).stdout.match(/version (\d+)/);
  for (const angle of ['90', '270']) {
    const rotated = join(dir, `rotated-${angle}.mp4`);
    const rotation = Number(modern?.[1]) >= 6 ? ['-display_rotation', angle, '-i', videoPath]
      : ['-i', videoPath, '-metadata:s:v:0', `rotate=${angle}`];
    await runCommand(ffmpeg, ['-v', 'error', ...rotation, '-c', 'copy', rotated]);
    const first = await extractVideoFrame({ videoPath: rotated, target: 'first' });
    assert.deepEqual([first.width, first.height, first.actualTimeSec], [90, 160, 0]);
    const reference = await runCommand(ffmpeg, ['-v', 'error', '-i', rotated, '-frames:v', '1',
      '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], { encoding: 'buffer' });
    assert.ok(PNG.sync.read(first.buffer).data.equals(reference.stdout), `Rotation mismatch at ${angle}°`);
  }
  const handle = await createServer({ projectsDir: join(dir, 'projects'), configPath: join(dir, 'config.json'),
    enableWatcher: false, canAccessProject: (_, owner) => owner !== 'denied' });
  try {
    const { store, providers, executor } = handle;
    const { project, canvas } = await store.createProject({ name: 'Frames', kind: 'short-drama' });
    const projectId = project.id;
    const video = await store.saveAssetBuffer(projectId, { filename: 'clip.mp4', kind: 'video', buffer: await readFile(videoPath) });
    const { node } = await store.addNode(projectId, canvas.id, { type: 'video', position: { x: 0, y: 0 },
      data: { status: 'completed', label: 'Shot', outputAssets: [video], takeHistory: [
        { id: 'take-1', createdAt: video.createdAt, prompt: '', outputAssets: [video] },
        { id: 'take-2', createdAt: video.createdAt, prompt: '', outputAssets: [video] },
      ], activeTakeIndex: 0 } });
    const post = (extra: object) => handle.app.request(`/api/projects/${projectId}/assets/extract-frame`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relativePath: video.relativePath, target: 'last', ...extra }),
    });
    assert.equal((await post({ relativePath: '../clip.mp4' })).status, 400);
    assert.equal((await post({ sourceProjectId: 'denied' })).status, 403);
    assert.equal((await post({ sourceAssetId: 'wrong' })).status, 400);
    assert.equal((await post({ target: 'time' })).status, 400);
    const binding = { canvasId: canvas.id, nodeId: node.id, sourceAssetId: video.id };
    assert.equal((await post({ ...binding, sourceProjectId: 'different' })).status, 400);
    assert.equal((await post({ ...binding, nodeId: 'missing' })).status, 400);
    assert.equal((await post({ ...binding, sourceTakeId: 'take-2' })).status, 400);
    assert.equal((await post({ sourceTakeId: 'orphan' })).status, 400);
    assert.equal((await post({ nodeId: node.id })).status, 400);
    const otherVideo = await store.saveAssetBuffer(projectId, {
      filename: 'other.mp4', kind: 'video', buffer: await readFile(join(dir, 'rotated-90.mp4')),
    });
    assert.equal((await post({ ...binding, relativePath: otherVideo.relativePath, sourceAssetId: otherVideo.id })).status, 400);
    assert.equal((await store.listProjectAssets(projectId, { kind: 'image' })).length, 0);
    const res = await post({ ...binding, sourceTakeId: 'take-1' });
    assert.equal(res.status, 200);
    const last = await res.json();
    assert.equal(last.asset.frameSource.sourceNodeId, node.id);
    assert.equal(last.asset.frameSource.sourceTakeId, 'take-1');
    assert.ok(Math.abs(last.actualTimeSec - 89 / 30) < 1e-8);
    assert.equal((await store.getCanvas(projectId, canvas.id)).nodes.length, 1);
    const call = (extra: object) => callOpenTvMcpTool('opentv_extract_video_frame',
      { projectId, canvasId: canvas.id, target: 'last', ...extra }, { projectStore: store, providers, executor });
    assert.ok((await call({ nodeId: node.id, videoRelativePath: video.relativePath })).isError);
    assert.ok((await call({})).isError);
    assert.ok((await call({ nodeId: node.id, target: 'invalid' })).isError);
    const result = await call({ nodeId: node.id });
    assert.ok(!result.isError, JSON.stringify(result.content));
    const created = (await store.getCanvas(projectId, canvas.id)).nodes[1];
    assert.equal(created.data.outputAssets?.[0].frameSource?.sourceTakeId, 'take-1');
    assert.equal(created.data.status, 'completed');
    const doc = await store.getCanvas(projectId, canvas.id);
    assert.equal(isWorkflowSource(doc, created), true);
    assert.equal(isWorkflowSource(doc, { ...created, data: { ...created.data, prompt: 'Edit' } }), false);
    const other = frameNode(doc.nodes, node, last.asset, 'Next', 'frame-2');
    assert.equal(other.position.x, created.position.x);
    assert.ok(other.position.y > created.position.y);
    assert.equal(frameInput({ ...node.data, uploadState: 'uploading' }), undefined);
    assert.equal(frameInput({ ...node.data, status: 'queued' }), undefined);
    assert.equal(frameInput({ ...node.data, outputAssets: [{ ...video, url: 'https://example.org/file.mp4' }] }), undefined);
    assert.equal(created.data.takeHistory?.[0].outputAssets?.[0].frameSource?.sourceAssetId, video.id);
    assert.equal(created.data.outputAssets?.[0].frameSource?.actualTimeSec, last.actualTimeSec);
    for (const output of [last.asset, created.data.outputAssets?.[0]]) {
      const png = await readFile(join(project.rootDir, output.relativePath));
      assert.ok(PNG.sync.read(png).data.equals(pixels(89)), 'Expected the last video frame');
    }
    assert.ok(!(await call({ videoRelativePath: video.relativePath, createCanvasNode: false })).isError);
    assert.equal((await store.getCanvas(projectId, canvas.id)).nodes.length, 2);
    assert.equal((await store.listProjectAssets(projectId, { kind: 'image' })).filter(a => a.frameSource).length, 3);
    const pathOnly = await post({});
    assert.equal(pathOnly.status, 200);
    const { asset: { frameSource } } = await pathOnly.json();
    assert.equal(frameSource.sourceAssetId, video.id);
    assert.equal(frameSource.sourceNodeId, undefined);
    assert.equal(frameSource.sourceTakeId, undefined);
    assert.ok((await call({ nodeId: node.id, expectedRevision: 'old' })).isError);
    const remote = { ...video, relativePath: 'remote/movie.mp4', url: 'https://files.tapnow.art/movie.mp4' };
    const cached = templateMediaSource(remote);
    assert.ok(cached);
    const placeholder = await store.addNode(projectId, canvas.id, { type: 'video', position: { x: 0, y: 500 },
      data: { label: 'Sample', status: 'completed', outputAssets: [remote] } });
    const cachedNodes = async () => {
      const response = await handle.app.request(`/api/projects/${projectId}/canvases/${canvas.id}/media-health`);
      assert.equal(response.status, 200);
      const report = await response.json();
      assert.doesNotMatch(JSON.stringify(report), /files\.tapnow|template-media/);
      return report.cachedTemplateVideos;
    };
    assert.deepEqual(await cachedNodes(), []);
    const templateCall = () => call({ nodeId: placeholder.node.id, createCanvasNode: false });
    assert.ok((await templateCall()).isError);
    await mkdir(join(project.rootDir, 'assets/.template-media'), { recursive: true });
    await writeFile(join(project.rootDir, cached.cachePath), await readFile(videoPath));
    assert.deepEqual(await cachedNodes(), [placeholder.node.id]);
    await store.addNode(projectId, canvas.id, { type: 'video', data: { label: 'Different URL',
      status: 'completed', outputAssets: [{ ...remote, url: 'https://files.tapnow.art/other.mp4' }] } });
    assert.deepEqual(await cachedNodes(), [placeholder.node.id]);
    assert.ok(!(await templateCall()).isError);
  } finally {
    await handle.close();
  }
});

test('variable frame intervals, single-frame clips, cancellation and unreadable media', async t => {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg || !ffprobe) return t.skip('FFmpeg tools unavailable');
  const dir = await mkdtemp(join(tmpdir(), 'opentv-vfr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const videoPath = join(dir, 'intervals.mkv');
  await runCommand(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x64:r=10:d=3',
    '-vf', "select='eq(n,0)+eq(n,2)+eq(n,16)+eq(n,25)'", '-fps_mode', 'vfr', '-c:v', 'libx264', videoPath]);
  for (const [timestampSec, expected] of [[0.2, 0.2], [1.55, 0.2], [1.63, 1.6], [30, 2.5]]) {
    const result = await extractVideoFrame({ videoPath, target: 'time', timestampSec });
    assert.ok(Math.abs(result.actualTimeSec - expected) < 1e-7);
  }
  const single = join(dir, 'single.mp4');
  await runCommand(ffmpeg, ['-v', 'error', '-i', videoPath, '-frames:v', '1', '-c:v', 'libx264', single]);
  const first = await extractVideoFrame({ videoPath: single, target: 'first' });
  assert.deepEqual(await extractVideoFrame({ videoPath: single, target: 'last' }), first);
  await assert.rejects(extractVideoFrame({ videoPath, target: 'last', signal: AbortSignal.abort() }));
  await writeFile(single, 'broken');
  await assert.rejects(extractVideoFrame({ videoPath: single, target: 'last' }));
});
