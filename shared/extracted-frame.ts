import { activeVisualTake } from './video-take.ts';
import { computeQuickSpawnPosition } from './canvas-graph.ts';
import { inferAspectRatioFromDimensions } from './asset-drop.ts';
import { isTemplateMedia } from './media-refs.ts';
import { isExternalAssetUrl, isSafeRelativeAssetPath } from './asset-urls.ts';
import type { AssetRef, CanvasNode, CanvasNodeData } from './types.ts';

export function frameInput(data?: CanvasNodeData) {
  const asset = data?.outputAssets?.[0];
  if (!data || data.nodeType !== 'video' || asset?.kind !== 'video'
    || !isSafeRelativeAssetPath(asset.relativePath)
    || (!isTemplateMedia(asset) && (isExternalAssetUrl(asset.url) || !asset.relativePath.startsWith('assets/')))
    || data.uploadState === 'uploading' || ['running', 'queued', 'waiting'].includes(data.status)) return;
  return { asset, takeId: activeVisualTake(data)?.id };
}

export function frameTime(seconds: number) {
  const tenths = Math.round(seconds * 10);
  return `${String(Math.floor(tenths / 600)).padStart(2, '0')}:${((tenths % 600) / 10).toFixed(1).padStart(4, '0')}`;
}

export function frameNode(nodes: CanvasNode[], source: CanvasNode | undefined, asset: AssetRef,
  label: string, id: string, measured: Parameters<typeof computeQuickSpawnPosition>[4] = {}): CanvasNode {
  const aspectRatio = inferAspectRatioFromDimensions(asset.width, asset.height) ?? source?.data.aspectRatio;
  const anchor = source ?? nodes.at(-1);
  return {
    id, type: 'image',
    position: anchor ? computeQuickSpawnPosition(nodes, anchor, 'downstream', 'image', measured, aspectRatio) : { x: 160, y: 120 },
    data: {
      nodeType: 'image', status: 'completed', label, aspectRatio, outputAssets: [asset], activeTakeIndex: 0,
      takeHistory: [{ id: 'take-' + id, createdAt: asset.createdAt, modelId: 'local:extracted-frame',
        costUsd: 0, prompt: '', aspectRatio, outputMetadataSource: 'file', outputAssets: [asset] }],
    },
  };
}
