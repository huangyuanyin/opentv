import type { CanvasNodeData, NodeTake } from './types.ts';

export function isOpenDesignVideoTake(take?: NodeTake): boolean {
  // Older adaptation retakes saved the model but omitted the dispatch provider.
  if (take?.providerId !== undefined) return take.providerId === 'opendesign-account';
  return take?.modelId?.startsWith('opendesign:') === true;
}

/** An upload can replace a node's output without clearing its previous takes. */
export function activeVisualTake(data: CanvasNodeData): NodeTake | undefined {
  const output = data.outputAssets?.[0];
  const takes = data.takeHistory;
  if (!output || !takes?.length || (output.kind !== 'image' && output.kind !== 'video')) return;
  const take = takes[data.activeTakeIndex ?? takes.length - 1];
  const file = take?.outputAssets?.[0];
  return file?.id === output.id && file.relativePath === output.relativePath ? take : undefined;
}
