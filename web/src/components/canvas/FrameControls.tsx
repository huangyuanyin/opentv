import './frame-controls.css';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useInlineVideo } from '@/components/common/InlineVideo';
import { useStoreApi } from '@xyflow/react';
import Camera from 'open-design-ui/icons/camera-line';
import Loader from 'open-design-ui/icons/loader-4-line';
import { IconButton } from 'open-design-ui/icon-button';
import { Button } from 'open-design-ui/button';
import { isTemplateMedia } from '@shared/media-refs';
import type { CanvasNodeData } from '@shared/types';
import { frameTime } from '@shared/extracted-frame';
import { animateSpinner } from '@/utils/animateSpinner';
import { canvasKey, currentWorkflowContext, useAppStore } from '@/store/useAppStore';
import { useI18n } from '@/store/useI18n';
import { extractFrameToCanvas, frameKey, frameVersion, type FrameAction, type FrameTrigger, type Measurements } from './extractFrame';

type Clock = { version: string; resume: number; time: () => number | undefined; measured?: () => Measurements };
const players = new WeakMap<object, Map<string, Clock>>();

export function useFrameTime(ref: RefObject<HTMLVideoElement | null>, version: string | undefined, mounted: boolean, resume = 0) {
  const clock = useRef<Clock['time']>(() => resume);
  useLayoutEffect(() => { clock.current = () => resume; }, [version, resume]);
  useLayoutEffect(() => {
    const video = ref.current;
    if (!version || !mounted || !video) return;
    let presented: number | undefined;
    let callback: number | undefined;
    const capture = (_: number, meta: VideoFrameCallbackMetadata) => {
      if (!video.seeking) presented = meta.mediaTime;
      callback = video.requestVideoFrameCallback(capture);
    };
    const invalidate = () => { presented = undefined; };
    video.addEventListener('seeking', invalidate);
    callback = video.requestVideoFrameCallback?.(capture);
    clock.current = () => video.seeking || video.readyState < 2 ? undefined : presented ?? video.currentTime;
    return () => {
      const last = clock.current() ?? presented ?? video.currentTime;
      clock.current = () => last;
      if (callback !== undefined) video.cancelVideoFrameCallback(callback);
      video.removeEventListener('seeking', invalidate);
    };
  }, [ref, version, mounted]);
  return clock;
}

// Drawing directly keeps cross-origin previews visible without reading their pixels.
function drawPausedFrame(canvas: HTMLCanvasElement | null, video: HTMLVideoElement) {
  if (!canvas || !video.currentTime || video.seeking || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return false;
  const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  return true;
}

export function useNodeFramePlayer(id: string, version: string | undefined, url: string) {
  const flow = useStoreApi();
  const { store } = currentWorkflowContext();
  const key = useAppStore(s => frameKey(s, id));
  const previous = players.get(store)?.get(key);
  const resume = previous && previous.version === version ? previous.resume : 0;
  const posterRef = useRef<HTMLCanvasElement>(null);
  const [hasPoster, setHasPoster] = useState(false);
  useLayoutEffect(() => setHasPoster(false), [url, version]);
  const player = useInlineVideo(url, false, resume, video => {
    setHasPoster(drawPausedFrame(posterRef.current, video));
  });
  const clock = useFrameTime(player.videoRef, version, player.mounted, resume);
  useLayoutEffect(() => {
    const map = players.get(store) ?? new Map<string, Clock>();
    if (!version) {
      map.delete(key);
      return;
    }
    players.set(store, map);
    const time = () => clock.current();
    map.set(key, {
      version, resume, time,
      measured: () => Object.fromEntries([...flow.getState().nodeLookup].map(([k, n]) => [k, n.measured])),
    });
    return () => {
      // React Flow unmounts offscreen nodes. Keep only the timestamp, never the player or flow.
      const last = time();
      if (last && frameKey(store.getState(), id) === key) map.set(key, { version, resume: last, time: () => last });
      else map.delete(key);
    };
  }, [clock, key, id, version, flow, store, resume]);
  return { ...player, resume, posterRef, hasPoster };
}

interface Props {
  id: string;
  trigger: FrameTrigger;
  nodeData?: CanvasNodeData;
  close?: () => void;
  preview?: { key: string; version: string; clock: RefObject<Clock['time']> };
}

const actions = ['current', 'last', 'last_continue_video', 'first'] as const;

export function FrameControls({ id, trigger, nodeData, close, preview }: Props) {
  const t = useI18n().extractFrame;
  const key = useAppStore(s => frameKey(s, id));
  const busy = useAppStore(s => s.extractingFrames?.has(key));
  const data = useAppStore(s => nodeData ?? s.getActiveCanvas()?.nodes.find(n => n.id === id)?.data);
  const { store } = currentWorkflowContext();
  const version = frameVersion(data);
  const asset = data?.outputAssets?.[0];
  const template = asset?.kind === 'video' && isTemplateMedia(asset);
  const cached = useAppStore(s => !!(template && s.activeProjectId && s.activeCanvasId &&
    s.cachedTemplateVideos?.[canvasKey(s.activeProjectId, s.activeCanvasId)]?.has(id)));
  const [open, setOpen] = useState(false);
  const [time, setTime] = useState<number>();
  const [saved, setSaved] = useState<{ id: string; suffix: string }>();
  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(undefined), 5000);
    return () => clearTimeout(timer);
  }, [saved]);
  const root = useRef<HTMLDivElement>(null);
  const player = () => players.get(store)?.get(key);
  const context = trigger === 'context_menu';
  useEffect(() => {
    if (!open) return;
    const update = () => setTime(players.get(store)?.get(key)?.time());
    update();
    const timer = window.setInterval(update, 100);
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      clearInterval(timer);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape);
    };
  }, [open, store, key]);
  const uploading = data?.nodeType === 'video' && data.uploadState === 'uploading';
  if (template && !cached) return null;
  if ((!version && !uploading) || (preview && (preview.key !== key || preview.version !== version))) return null;
  const submit = (action: FrameAction) => {
    if (preview) setSaved(undefined);
    const timestamp = preview ? preview.clock.current() : player()?.time();
    setOpen(false);
    if (context) {
      store.getState().selectNode(id);
      close?.();
    }
    void extractFrameToCanvas(id, action, trigger, timestamp, () => player()?.measured?.() ?? {}).then(result => {
      if (preview && result) setSaved(result);
    });
  };
  const icon = busy ? <Loader size={15} ref={animateSpinner} /> : <Camera size={15} />;
  const direct = !!preview || trigger === 'transport_hud';
  const title = uploading ? t.upload : busy ? t.busy : direct ? t.current : t.menu;
  const disabled = busy || uploading;
  if (direct) return <>
    <IconButton type="button" size="xs" variant="ghost" className={preview ? undefined : 'otv-video-hud-btn'}
      disabled={disabled} title={title} aria-label={title} icon={icon} onClick={() => submit('current')} />
    {preview && saved && <div role="status" className="otv-frame-notice">
      {t.saved} · {saved.suffix}
      <Button variant="plain" size="sm" onClick={() => {
        const state = store.getState();
        if (!state.getActiveCanvas()?.nodes.some(n => n.id === saved.id)) return;
        close?.();
        state.selectNode(saved.id);
        state.requestFocusNode(saved.id);
      }}>{t.view}</Button>
    </div>}
  </>;
  return <div ref={root} className={context ? undefined : 'otv-frame-anchor'}>
    {context ? <Button role="menuitem" type="button" variant="plain" className="otv-ctx-item"
      disabled={disabled} aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="otv-ctx-item-main">{icon}{title}</span><span aria-hidden="true">{open ? '▾' : '▸'}</span>
    </Button> : <IconButton type="button" size="xs" variant="ghost" icon={icon} disabled={disabled}
      title={title} aria-label={title} aria-expanded={open} onClick={() => {
        store.getState().selectNode(id);
        setOpen(!open);
      }} />}
    {open && <div role="menu" aria-label={t.menu} className={context ? 'otv-frame-submenu' : 'otv-frame-menu'}>
      {actions.map(action => <Button key={action} type="button" role="menuitem" variant="plain"
        className="otv-ctx-item" disabled={disabled || (action === 'current' && time === undefined)}
        onClick={() => submit(action)}>
        {t[action]}{action === 'current' && time !== undefined && ` (${frameTime(time)})`}
      </Button>)}
    </div>}
  </div>;
}
