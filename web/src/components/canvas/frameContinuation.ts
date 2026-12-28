import { createGraphId } from '../../../../shared/canvas-groups.ts';
import { computeQuickSpawnPosition } from '../../../../shared/canvas-graph.ts';
import { hasCredentialedNonAtlasProvider } from '../../../../shared/model-capabilities.ts';
import { activeVisualTake } from '../../../../shared/video-take.ts';
import type { CanvasEdge, CanvasNode, CanvasNodeData } from '../../../../shared/types.ts';
import {
  findCurrentModelForNode, isModelReadyForCurrentAccount, modelSupportsMode,
  resolveNodeModeSwitchPatch, type ResolveNodeModeSwitchInput,
} from './nodeModeSelection.ts';

type ModelOptions = Pick<ResolveNodeModeSwitchInput, 'models' | 'providers' | 'accountStatus' | 'defaultModels'>;

function nextShotData(
  draft: CanvasNodeData, model: string | undefined, providerId: string | undefined, options: ModelOptions,
): CanvasNodeData {
  const { accountStatus, providers } = options;
  const models = options.models.filter(m => {
    if (m.modality !== 'video' || !modelSupportsMode(m, 'video', 'image-to-video')
      || !isModelReadyForCurrentAccount(m, providers, accountStatus)) return false;
    const channel = providers.find(p => p.id === m.providerId && p.enabled);
    if (m.providerKind === 'opendesign-account') return channel && accountStatus?.signedIn;
    if (m.providerKind === 'atlascloud') return channel && (channel.hasApiKey || channel.apiKey?.trim());
    return hasCredentialedNonAtlasProvider(m, providers);
  });
  // A shot can be wired before a provider is configured. Never pin an unavailable source model.
  if (!models.length) return draft;
  const data = { ...draft, model, providerId };
  const patch = resolveNodeModeSwitchPatch({
    nodeType: 'video', nodeData: data, modeId: 'image-to-video', ...options, models,
  });
  const resolved = { ...data, ...patch };
  const chosen = findCurrentModelForNode('video', resolved, models);
  return chosen ? { ...resolved, providerId: chosen.providerId } : draft;
}

export function createFrameContinuation(
  nodes: CanvasNode[], image: CanvasNode, source: CanvasNodeData, label: string,
  measured: Parameters<typeof computeQuickSpawnPosition>[4], options: ModelOptions,
) {
  const take = activeVisualTake(source);
  const model = take?.modelId ?? source.model;
  const providerId = take?.providerId ?? source.providerId;
  const data = nextShotData({
    nodeType: 'video', status: 'idle', prompt: '', label, mode: 'image-to-video',
    aspectRatio: take?.aspectRatio ?? source.aspectRatio,
    resolution: take?.resolution ?? source.resolution,
    durationSec: take?.durationSec ?? source.durationSec ?? 5,
  }, model, providerId, options);
  const node: CanvasNode = {
    id: createGraphId('node'), type: 'video', data,
    position: computeQuickSpawnPosition(nodes, image, 'downstream', 'video', measured, data.aspectRatio),
  };
  const edge: CanvasEdge = {
    id: createGraphId('edge'), source: image.id, target: node.id,
    sourceHandle: 'out_image', targetHandle: 'first_frame',
  };
  const switched = !!model && !!data.model && (model !== data.model || (!!providerId && providerId !== data.providerId));
  return { node, edge, switched };
}
