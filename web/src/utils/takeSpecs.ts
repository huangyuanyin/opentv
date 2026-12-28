import type { CanvasNodeData, NodeTake } from '../../../shared/types.ts';
import { activeVisualTake } from '../../../shared/video-take.ts';

export { activeVisualTake };

/** An empty list selects the general warning when the full set of failures is unknown. */
export function unrestoredImageNumbers(take: NodeTake, history: NodeTake[] = []) {
  const outputs = take.outputAssets ?? [];
  const numbers = outputs.flatMap((asset, i) => asset.originalMissing ? [i + 1] : []);
  if (!numbers.length) return [];

  // A resumed batch can mix new results with older takes that only flagged the whole take.
  const kept = new Set(outputs.map(asset => asset.id));
  const incomplete = history.some(prior => prior.originalMissing &&
    !prior.outputAssets?.some(asset => asset.originalMissing) &&
    prior.outputAssets?.some(asset => kept.has(asset.id)));
  return incomplete ? [] : numbers;
}

export function outputDuration(data: CanvasNodeData): number | undefined {
  const take = activeVisualTake(data);
  // Legacy video files can carry the requested duration after a failed probe.
  if (take && take.outputMetadataSource !== 'file') return;
  return data.outputAssets?.[0]?.durationSec;
}

export function measuredSpecs(
  kind: 'image' | 'video',
  isZh: boolean,
  width?: number,
  height?: number,
  duration?: number,
): string {
  const size = width && height ? width + '×' + height : isZh ? '尺寸未知' : 'Unknown size';
  if (kind === 'image') return size;
  const time = duration && duration > 0 ? Number(duration.toFixed(3)) + 's' : isZh ? '时长未知' : 'Unknown duration';
  return size + ' · ' + time;
}

export function requestSpecs(spec: Pick<NodeTake, 'aspectRatio' | 'resolution' | 'outscale' | 'durationSec'>, video: boolean) {
  return [
    spec.aspectRatio,
    spec.resolution,
    spec.outscale ? spec.outscale + '×' : '',
    video && spec.durationSec ? spec.durationSec + 's' : '',
  ].filter(Boolean).join(' · ');
}
