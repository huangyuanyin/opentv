import type { AssetItem, AssetRef, CanvasDocument, CanvasNode } from '@shared/types';

export function assetTransforms(request: <T>(path: string, init?: RequestInit) => Promise<T>) {
  return {
    async extractVideoFrame(projectId: string, body: {
      canvasId: string; nodeId: string; target: 'first' | 'last' | 'time'; timestampSec?: number;
      relativePath: string; sourceAssetId: string; sourceTakeId?: string; sourceProjectId?: string;
    }): Promise<{ asset: AssetRef; actualTimeSec: number }> {
      return request(`/projects/${encodeURIComponent(projectId)}/assets/extract-frame`, { method: 'POST', body: JSON.stringify(body) });
    },
    async splitNodeGrid(projectId: string, canvasId: string, nodeId: string, body: { rows: number; cols: number; marginPx?: number; gutterPx?: number; createNodes?: boolean; expectedRevision?: string }): Promise<{ ok: true; canvas: CanvasDocument; canvasRevision?: string; rows: number; cols: number; tileWidth: number; tileHeight: number; assets: AssetItem[]; createdNodes: CanvasNode[] }> { return request(`/projects/${encodeURIComponent(projectId)}/canvases/${encodeURIComponent(canvasId)}/nodes/${encodeURIComponent(nodeId)}/split-grid`, { method: 'POST', body: JSON.stringify(body) }); },
  };
}
