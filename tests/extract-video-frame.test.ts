import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import { TurnGuard } from '../server/agents/turn-guard.ts';
import type { AgentCanvasReceipt } from '../shared/types.ts';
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
      { projectId, target: 'last', ...extra }, { projectStore: store, providers, executor });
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

    const { node: next } = await store.addNode(projectId, canvas.id, { type: 'video', data: { label: 'Next' } });
    await store.createCanvas(projectId, { name: 'Other tab' });
    const ambiguous = await call({ nodeId: node.id });
    assert.ok(ambiguous.isError);
    assert.match(ambiguous.content[0].text, /Specify canvasId/);
    const assetOnly = await call({ canvasId: canvas.id, nodeId: node.id, createCanvasNode: false });
    assert.ok(!assetOnly.isError);
    assert.equal(assetOnly.structuredContent?.canvasRevision, undefined);

    const images = () => store.listProjectAssets(projectId, { kind: 'image' });
    const originals = await images();
    await store.updateProject(projectId, { coverAssetPath: undefined });
    const save = store.saveAssetBuffer.bind(store);
    const saveWithEdit = (name: string) => async (...args: Parameters<typeof save>) => {
      const image = await save(...args);
      await store.updateCanvas(projectId, canvas.id, { name });
      return image;
    };
    t.mock.method(store, 'saveAssetBuffer', saveWithEdit('Concurrent edit'), { times: 1 });
    const conflict = await call({ canvasId: canvas.id, nodeId: node.id });
    assert.equal(conflict.structuredContent?.code, 'CANVAS_REVISION_CONFLICT');
    assert.deepEqual((await images()).map(a => a.id).sort(), originals.map(a => a.id).sort());
    assert.equal((await store.getProject(projectId)).coverAssetPath, undefined);
    await store.saveAssetBuffer(projectId, { filename: 'after-conflict.mp4', kind: 'video', buffer: await readFile(videoPath) });
    const cover = (await store.getProject(projectId)).coverAssetPath;
    assert.ok(cover && (await readFile(join(project.rootDir, cover))).length > 0);

    await store.updateProject(projectId, { coverAssetPath: undefined });
    const before = await store.getCanvas(projectId, canvas.id);
    assert.equal(before.name, 'Concurrent edit');
    const receipts: AgentCanvasReceipt[] = [];
    const turn = new TurnGuard({
      projectId, canvasId: canvas.id, revision: before.revision!, mode: 'canvas-only',
      selectedNodeIds: [], initialNodeIds: before.nodes.map(n => n.id), requiredProviderIds: {},
    }, 'frame-continuation', undefined, receipt => receipts.push(receipt));
    const edit = async (tool: string, args: object) => {
      const response = await callOpenTvMcpTool(tool, { projectId, ...args }, { projectStore: store, providers, executor, turn });
      assert.ok(!response.isError, JSON.stringify(response.content));
      return response.structuredContent!;
    };
    const frame = await edit('opentv_extract_video_frame', { nodeId: node.id, target: 'last' });
    const saved = await store.getCanvas(projectId, canvas.id);
    const framePath = saved.nodes.find(n => n.id === frame.createdNodeId)?.data.outputAssets?.[0].relativePath;
    assert.ok(framePath && (await store.getProject(projectId)).coverAssetPath === framePath);
    assert.equal(frame.canvasRevision, saved.revision);
    assert.equal(turn.binding.revision, saved.revision);
    assert.deepEqual(receipts[0].changes?.added, [frame.createdNodeId]);
    assert.equal(receipts[0].revision, saved.revision);
    await edit('opentv_connect_nodes', { source: frame.createdNodeId, target: next.id, targetHandle: 'first_frame' });
    await edit('opentv_update_node', { nodeId: next.id, label: 'Continuation' });
    const final = await store.getCanvas(projectId, canvas.id);
    assert.equal((await images()).length, originals.length + 1);
    assert.equal(final.nodes.length, before.nodes.length + 1);
    assert.ok(final.edges.some(e => e.source === frame.createdNodeId && e.target === next.id && e.targetHandle === 'first_frame'));
    assert.equal(final.nodes.find(n => n.id === next.id)?.data.label, 'Continuation');

    await t.test('failed PNG cleanup preserves the revision conflict and closes the turn to writes', async t => {
      t.mock.method(store, 'saveAssetBuffer', saveWithEdit('Another edit'));
      const cleanup = t.mock.method(store, 'deleteAsset', async () => { throw new Error('PNG is locked'); });
      const response = await callOpenTvMcpTool('opentv_extract_video_frame',
        { projectId, nodeId: node.id, target: 'last' }, { projectStore: store, providers, executor, turn });
      assert.equal(cleanup.mock.callCount(), 1);
      assert.equal(response.structuredContent?.code, 'CANVAS_REVISION_CONFLICT');
      assert.equal(turn.writesClosed, true);
    });

    await t.test('a failed project metadata write keeps the PNG referenced by the committed canvas', async t => {
      const rename = fs.rename;
      t.mock.method(fs, 'rename', async (from: string, to: string) => {
        if (to === join(project.rootDir, 'project.json')) throw new Error('metadata write failed');
        await rename(from, to);
      });
      const partial = await call({ canvasId: canvas.id, nodeId: node.id });
      assert.ok(partial.isError);
      const reopened = await store.getCanvas(projectId, canvas.id);
      assert.equal(reopened.nodes.length, final.nodes.length + 1);
      const ref = reopened.nodes.at(-1)?.data.outputAssets?.[0];
      assert.ok(ref && (await images()).some(a => a.id === ref.id));
      assert.ok(PNG.sync.read(await readFile(join(project.rootDir, ref.relativePath))).data.equals(pixels(89)));
    });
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

test('MP4 captures preserve positive presentation timestamps with and without audio', async t => {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg || !ffprobe) return t.skip('FFmpeg tools unavailable');
  const dir = await mkdtemp(join(tmpdir(), 'opentv-mp4-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['silent', 'audio', 'shifted']) {
    const videoPath = join(dir, name + '.mp4');
    const audio = name === 'audio' ? ['-f', 'lavfi', '-i', 'anullsrc=d=2', '-c:a', 'aac'] : [];
    const offset = name === 'shifted' ? ['-output_ts_offset', '0.52'] : ['-avoid_negative_ts', 'make_zero'];
    await runCommand(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i',
      'nullsrc=s=64x64:r=25:d=2,geq=lum=30+3*N:cb=128:cr=128', ...audio,
      '-c:v', 'libx264', '-bf', '2', '-b_strategy', '0', '-g', '10', ...offset, videoPath]);
    const { stdout } = await runCommand(ffmpeg, ['-v', 'error', '-i', videoPath, '-an',
      '-vf', 'select=eq(n\\,23)', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], { encoding: 'buffer' });
    const start = name === 'shifted' ? 0.52 : 0.08;
    const timestampSec = start + 23 / 25;
    const frame = await extractVideoFrame({ videoPath, target: 'time', timestampSec });
    assert.ok(PNG.sync.read(frame.buffer).data.equals(stdout), name);
    assert.ok(Math.abs(frame.actualTimeSec - timestampSec) < 1e-6, name);
    assert.ok(Math.abs((await extractVideoFrame({ videoPath, target: 'first' })).actualTimeSec - start) < 1e-6, name);
  }
});

test('WebM captures use the displayed mediaTime despite Opus preroll or a shifted start', async t => {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg || !ffprobe) return t.skip('FFmpeg tools unavailable');
  const dir = await mkdtemp(join(tmpdir(), 'opentv-webm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const encoders = (await runCommand(ffmpeg, ['-hide_banner', '-encoders'])).stdout;
  if (!encoders.includes('libvpx-vp9') || !encoders.includes('libopus')) return t.skip('WebM encoders unavailable');
  for (const name of ['preroll', 'shifted']) {
    const videoPath = join(dir, name + '.webm');
    const offset = name === 'preroll'
      ? ['-itsoffset', '-0.007', '-f', 'lavfi', '-i', 'anullsrc=d=2', '-c:a', 'libopus', '-avoid_negative_ts', 'disabled']
      : ['-output_ts_offset', '0.407'];
    await runCommand(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i',
      'nullsrc=s=64x64:r=25:d=2,geq=lum=30+3*N:cb=128:cr=128', ...offset,
      '-c:v', 'libvpx-vp9', '-lossless', '1', '-speed', '8', '-g', '10', videoPath]);
    const { stdout } = await runCommand(ffmpeg, ['-v', 'error', '-i', videoPath, '-an',
      '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], { encoding: 'buffer' });
    const size = 64 * 64 * 4;
    const index = name === 'preroll' ? 35 : 25;
    const timestampSec = name === 'preroll' ? 1.4 : 1.407;
    const frame = await extractVideoFrame({ videoPath, target: 'time', timestampSec });
    assert.ok(Math.abs(frame.actualTimeSec - timestampSec) < 1e-6, name);
    assert.ok(PNG.sync.read(frame.buffer).data.equals(stdout.subarray(index * size, (index + 1) * size)), name);
  }
});

test('a packet cutoff must not skip a reordered frame in a long GOP', async t => {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg || !ffprobe) return t.skip('FFmpeg tools unavailable');
  const dir = await mkdtemp(join(tmpdir(), 'opentv-frame-cutoff-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const videoPath = join(dir, 'reordered.mp4');
  await runCommand(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x64:r=30:d=12',
    '-c:v', 'libx264', '-g', '360', '-sc_threshold', '0', '-bf', '3', '-b_strategy', '0', videoPath]);
  for (const index of [255, 256, 300]) {
    const frame = await extractVideoFrame({ videoPath, target: 'time', timestampSec: index / 30 + 0.005 });
    assert.ok(Math.abs(frame.actualTimeSec - index / 30) < 1e-6);
  }
});

test('last frame and held frames in a 50-minute 60 fps Matroska recording without stream duration', async t => {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg || !ffprobe) return t.skip('FFmpeg tools unavailable');
  const dir = await mkdtemp(join(tmpdir(), 'opentv-long-frame-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const second = join(dir, 'second.mp4');
  const videoPath = join(dir, 'long.mkv');
  await runCommand(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'nullsrc=s=32x32:r=60:d=1,geq=lum=30+3*N:cb=128:cr=128',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', second]);
  await runCommand(ffmpeg, ['-v', 'error', '-stream_loop', '2999', '-i', second, '-c', 'copy', videoPath]);
  const { stdout } = await runCommand(ffmpeg, ['-v', 'error', '-sseof', '-1', '-i', videoPath,
    '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], { encoding: 'buffer' });
  const last = await extractVideoFrame({ videoPath, target: 'last' });
  assert.ok(Math.abs(last.actualTimeSec - (3000 - 1 / 60)) < 0.001, String(last.actualTimeSec));
  assert.ok(PNG.sync.read(last.buffer).data.equals(stdout.subarray(-32 * 32 * 4)));
  const live = join(dir, 'live.mkv');
  await runCommand(ffmpeg, ['-v', 'error', '-i', videoPath, '-c', 'copy', '-live', '1', live]);
  assert.deepEqual(await extractVideoFrame({ videoPath: live, target: 'last' }), last);

  const gap = join(dir, 'gap.mkv');
  await runCommand(ffmpeg, ['-v', 'error', '-i', videoPath, '-c', 'copy',
    '-bsf:v', 'setts=ts=TS+3000*gte(N\\,30)', gap]);
  const held = await extractVideoFrame({ videoPath: gap, target: 'time', timestampSec: 0.75 });
  assert.equal(held.actualTimeSec, 0.483);
  assert.deepEqual(held, await extractVideoFrame({ videoPath, target: 'time', timestampSec: 0.483 }));
  assert.equal((await extractVideoFrame({ videoPath: gap, target: 'time', timestampSec: 3.5 })).actualTimeSec, 3.5);
});
