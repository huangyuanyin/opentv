import { createGraphId } from '../../../../shared/canvas-groups.ts';
import { api, ApiError } from '@/api/client';
import { getTranslations } from '@/i18n';
import { canvasKey, currentWorkflowContext, type AppState } from '@/store/useAppStore';
import { trackUiClick } from '@/tracking/tracert';
import { computeQuickSpawnPosition } from '@shared/canvas-graph';
import { frameInput, frameNode, frameTime } from '@shared/extracted-frame';
import type { CanvasNodeData } from '@shared/types';
import { createFrameContinuation } from './frameContinuation';

export type FrameAction = 'current' | 'first' | 'last' | 'last_continue_video';
export type FrameTrigger = 'transport_hud' | 'node_actions' | 'context_menu' | 'lightbox';
export type Measurements = NonNullable<Parameters<typeof computeQuickSpawnPosition>[4]>;
export function frameKey(state: AppState, id: string) {
  return JSON.stringify([state.activeProjectId, state.activeCanvasId, id]);
}

export function frameVersion(data?: CanvasNodeData) {
  const input = frameInput(data);
  if (input) return JSON.stringify([input.asset.sourceProjectId, input.asset.id, input.asset.relativePath, input.takeId,
    input.asset.relativePath.startsWith('remote/') ? input.asset.url : undefined]);
}

export async function extractFrameToCanvas(id: string, action: FrameAction, trigger: FrameTrigger,
  timestampSec: number | undefined, measured: () => Measurements) {
  const { store, signal, flushBeforeMutation } = currentWorkflowContext();
  const initial = store.getState();
  const { activeProjectId: projectId, activeCanvasId: canvasId } = initial;
  const key = frameKey(initial, id);
  const data = initial.getActiveCanvas()?.nodes.find(n => n.id === id)?.data;
  const input = frameInput(data);
  if (!input || !projectId || !canvasId || signal.aborted || initial.extractingFrames?.has(key)) return;
  const copy = getTranslations(initial.locale).extractFrame;
  if (action === 'current' && timestampSec === undefined) {
    initial.pushToast(copy.seek, 'info');
    return;
  }
  const version = frameVersion(data);
  const target = action === 'current' ? 'time' : action === 'first' ? 'first' : 'last';
  store.setState({ extractingFrames: new Set(initial.extractingFrames).add(key) });
  try {
    trackUiClick('canvas_create', 'extract_video_frame', { work_id: projectId, trigger, option_value: action });
    if (!await flushBeforeMutation(projectId, canvasId) || signal.aborted) return;
    const { asset, actualTimeSec } = await api.extractVideoFrame(projectId, {
      canvasId, nodeId: id, sourceAssetId: input.asset.id, sourceTakeId: input.takeId,
      relativePath: input.asset.relativePath, sourceProjectId: input.asset.sourceProjectId,
      target, timestampSec: target === 'time' ? timestampSec : undefined,
    });
    if (signal.aborted) return;
    const state = store.getState();
    if (frameKey(state, id) !== key) return;
    const canvas = state.getActiveCanvas();
    const source = canvas?.nodes.find(n => n.id === id);
    if (!canvas || !source || version !== frameVersion(source.data)) {
      state.pushToast(copy.changed, 'info');
      return;
    }
    const suffix = target === 'time' ? frameTime(actualTimeSec) : target === 'last' ? copy.lastLabel : copy.firstLabel;
    const dimensions = measured();
    const image = frameNode(canvas.nodes, source, asset, `${source.data.label} · ${suffix}`, createGraphId('node'), dimensions);
    const nodes = [...canvas.nodes, image];
    const edges = [...canvas.edges];
    const next = action === 'last_continue_video'
      ? createFrameContinuation(nodes, image, source.data, `${source.data.label} · ${copy.next}`, dimensions, {
          models: state.models, providers: state.providers, accountStatus: state.accountStatus,
          defaultModels: state.userSettings.defaultModels,
        })
      : undefined;
    const focus = next?.node.id ?? image.id;
    if (next) {
      nodes.push(next.node);
      edges.push(next.edge);
    }
    const updated = { ...canvas, nodes, edges, updatedAt: new Date().toISOString() };
    state.pushHistorySnapshot();
    store.setState({ canvases: { ...state.canvases, [canvasKey(projectId, canvasId)]: updated } });
    void state.saveActiveCanvas();
    void state.refreshCanvasMediaHealth(projectId, canvasId, updated);
    if (trigger !== 'lightbox') {
      state.selectNode(focus);
      state.requestFocusNode(focus);
      if (next?.switched) state.pushToast(`${copy.switched} · ${next.node.data.model}`, 'info');
      else state.pushToast(next ? copy.connected : `${copy.saved} · ${suffix}`, 'success');
    }
    return { id: image.id, suffix };
  } catch (error) {
    if (!signal.aborted && frameKey(store.getState(), id) === key) {
      initial.pushToast(error instanceof ApiError && error.status === 503 ? copy.unavailable : copy.failed, 'error');
    }
  } finally {
    const remaining = new Set(store.getState().extractingFrames);
    remaining.delete(key);
    store.setState({ extractingFrames: remaining });
  }
}
