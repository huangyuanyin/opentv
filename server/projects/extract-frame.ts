import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import * as z from 'zod';
import type { CanvasDocument, CanvasNode } from '../../shared/types.ts';
import { isSafeRelativeAssetPath } from '../../shared/asset-urls.ts';
import { frameInput, frameNode, frameTime } from '../../shared/extracted-frame.ts';
import { assetResponse } from '../asset-response.ts';
import { emitEvent } from '../events.ts';
import { extractVideoFrame, FrameError } from '../media/extract-frame.ts';
import { templateMediaSource, toAssetRef } from './asset-paths.ts';
import type { SaveAssetBufferOptions } from './asset-save.ts';
import { resolveInputAsset, type ProjectAccess } from './source-access.ts';
import { CanvasRevisionConflictError, computeCanvasRevision, type ProjectStore } from './store.ts';

const id = z.string().min(1);
const selection = {
  target: z.enum(['first', 'last', 'time']),
  timestampSec: z.number().finite().optional(),
};
const body = z.object({
  ...selection, relativePath: id, sourceAssetId: id.optional(), sourceProjectId: id.optional(),
  sourceTakeId: id.optional(), canvasId: id.optional(), nodeId: id.optional(),
});

async function saveFrame(store: ProjectStore, projectId: string, input: z.infer<typeof body>,
  access: ProjectAccess, signal?: AbortSignal, node?: CanvasNode, deferCover?: SaveAssetBufferOptions['deferCover']) {
  const { relativePath, target, timestampSec, nodeId, canvasId } = input;
  const owner = input.sourceProjectId ?? projectId;
  if (!access(owner) || !access(projectId)) throw new FrameError('asset_forbidden');
  if (!isSafeRelativeAssetPath(relativePath) || (target === 'time' && timestampSec === undefined)) {
    throw new FrameError('invalid_frame_request');
  }
  if ((nodeId && !canvasId) || (input.sourceTakeId && !nodeId)) throw new FrameError('invalid_frame_request');
  if (nodeId && canvasId && !node) {
    const canvas = await store.getCanvas(projectId, canvasId);
    node = canvas.nodes.find(n => n.id === nodeId);
  }
  const current = frameInput(node?.data);
  const asset = current?.asset;
  if (nodeId && (!asset || (asset.sourceProjectId ?? projectId) !== owner || asset.relativePath !== relativePath
    || (input.sourceAssetId && input.sourceAssetId !== asset.id)
    || (input.sourceTakeId && input.sourceTakeId !== current.takeId))) {
    throw new FrameError('invalid_frame_request');
  }
  const cache = asset && templateMediaSource(asset);
  if (!cache && !relativePath.startsWith('assets/')) throw new FrameError('invalid_frame_request');
  const videoPath = await resolveInputAsset(store, owner, cache ? cache.cachePath : relativePath, access);
  const project = await store.getProject(owner);
  const indexed = cache ? asset : (await store.readAssetIndex(project.rootDir))[relativePath];
  const source = indexed ?? (await store.listProjectAssets(owner, { kind: 'video' })).find(a => a.relativePath === relativePath);
  const expectedAssetId = asset?.id ?? input.sourceAssetId;
  if (source?.kind !== 'video' || (expectedAssetId && source.id !== expectedAssetId)) {
    throw new FrameError('invalid_frame_request');
  }
  const before = await stat(videoPath);
  if (!before.isFile()) throw new FrameError('invalid_frame_request');
  const { buffer, width, height, actualTimeSec } = await extractVideoFrame({ videoPath, target, timestampSec, signal });
  const after = await stat(videoPath);
  if (before.ino !== after.ino || before.ctimeMs !== after.ctimeMs) throw new FrameError('source_changed');
  signal?.throwIfAborted();
  const suffix = target === 'time' ? `frame-${Number(actualTimeSec.toFixed(6))}s` : target + '-frame';
  const saved = await store.saveAssetBuffer(projectId, {
    filename: `${path.parse(relativePath).name.slice(0, 64)}-${suffix}.png`,
    buffer, width, height, canvasId, deferCover, kind: 'image', category: 'image', source: 'generated', mimeType: 'image/png',
    imageOrigin: { model: 'local:extracted-frame', mode: 'extracted-frame' },
    frameSource: { sourceProjectId: owner, sourceAssetId: source.id, sourceNodeId: node?.id, sourceTakeId: current?.takeId, target, actualTimeSec },
  });
  return { asset: toAssetRef(saved), actualTimeSec };
}

function notifyFrameSaved(projectId: string, canvasId?: string) {
  emitEvent({ type: 'assets:updated', projectId, canvasId, payload: { source: 'extracted-frame' } });
}

export function registerFrameRoute(api: Hono, store: ProjectStore, allowed: (c: Context, id: string) => boolean) {
  api.post('/projects/:id/assets/extract-frame', async c => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_frame_request' }, 400);
    }
    const input = body.safeParse(raw);
    if (!input.success) return c.json({ error: 'invalid_frame_request' }, 400);
    try {
      const projectId = c.req.param('id');
      const result = await saveFrame(store, projectId, input.data, owner => allowed(c, owner), c.req.raw.signal);
      notifyFrameSaved(projectId, input.data.canvasId);
      return assetResponse(c, result);
    } catch (error) {
      const code = error instanceof FrameError ? error.code : '';
      if (code === 'asset_forbidden') return c.json({ error: code }, 403);
      if (code === 'invalid_frame_request') return c.json({ error: code }, 400);
      if (code === 'source_changed') return c.json({ error: code }, 409);
      if (code === 'ffmpeg_unavailable') return c.json({ error: code }, 503);
      return c.json({ error: 'extract_frame_failed' }, 422);
    }
  });
}

const inputShape = {
  ...selection, label: z.string().optional(), projectId: id, canvasId: id.optional(), nodeId: id.optional(), videoRelativePath: id.optional(),
  createCanvasNode: z.boolean().optional(), expectedRevision: id.optional(),
};

export type ExtractFrameArgs = z.output<z.ZodObject<typeof inputShape>>;

export const extractFrameTool = {
  name: 'opentv_extract_video_frame',
  title: 'Extract Video Frame',
  description: 'Extract a local video frame as PNG. Supply either nodeId or videoRelativePath. For time, supply timestampSec. Creates an image node by default.',
  inputShape,
  async run(args: ExtractFrameArgs, store: ProjectStore, access: ProjectAccess, signal?: AbortSignal, committed?: (canvas: CanvasDocument) => void) {
    const { projectId, nodeId, videoRelativePath, target } = args;
    if (!!nodeId === !!videoRelativePath) throw new FrameError('Specify either nodeId or videoRelativePath.');
    const initial = await store.getCanvas(projectId, args.canvasId);
    const canvasId = initial.id;
    const revision = initial.revision ?? computeCanvasRevision(initial);
    const createNode = args.createCanvasNode !== false;
    if (createNode && args.expectedRevision && args.expectedRevision !== revision) {
      throw new CanvasRevisionConflictError(args.expectedRevision, revision);
    }
    const source = initial.nodes.find(n => n.id === nodeId);
    const asset = source?.data.outputAssets?.[0];
    if (nodeId && !asset) throw new FrameError('No ready local video on this node.');
    const location = videoRelativePath ?? asset!.relativePath;
    let publishCover: (() => Promise<void>) | undefined;
    const result = await saveFrame(store, projectId, {
      ...args, canvasId, relativePath: location, sourceProjectId: asset?.sourceProjectId,
    }, access, signal, source, createNode ? publish => { publishCover = publish; } : undefined);
    if (!createNode) {
      notifyFrameSaved(projectId, canvasId);
      return result;
    }
    const suffix = target === 'time' ? frameTime(result.actualTimeSec) : target === 'last' ? 'Last Frame' : 'First Frame';
    const label = args.label || `${source?.data.label || path.parse(location).name} · ${suffix}`;
    let canvasCommitted = false;
    try {
      const { canvas, meta } = await store.mutateCanvas(projectId, canvasId, current => {
        signal?.throwIfAborted();
        const node = frameNode(current.nodes, source, result.asset, label, 'node-' + randomUUID());
        return { patch: { nodes: [...current.nodes, node] }, meta: node.id };
      }, {
        expectedRevision: revision,
        onCanvasCommit() {
          canvasCommitted = true;
          notifyFrameSaved(projectId, canvasId);
        },
      });
      committed?.(canvas);
      emitEvent({ type: 'canvas:updated', projectId, canvasId, payload: { canvas } });
      await publishCover?.();
      return { ...result, createdNodeId: meta, canvasRevision: canvas.revision };
    } catch (error) {
      // A project metadata write can fail after the canvas already references the PNG.
      if (!canvasCommitted) {
        // fail-open: cleanup must preserve the original error for TurnGuard's conflict handling.
        await store.deleteAsset(projectId, result.asset.relativePath).catch(() => undefined);
      }
      throw error;
    }
  },
};
