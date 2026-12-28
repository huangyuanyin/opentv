import { FrameControls, useFrameTime } from './FrameControls';
import { ReviewCaptions } from './ReviewCaptions';
import { useAppStore } from '@/store/useAppStore';
import React, { useEffect, useState } from 'react';
import RiCloseLine from 'open-design-ui/icons/close-line';
import RiDownload2Line from 'open-design-ui/icons/download-2-line';
import { mediaFilename, projectMediaFile } from '@shared/media-download';
import { getHost, mediaSave } from '@/host';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { useI18n } from '@/store/useI18n';
import type { MediaPreviewPayload } from '@/utils/nodeVisuals';

export const MediaLightbox: React.FC = () => {
  const t = useI18n();
  const [saving, setSaving] = useState(false);
  const [payload, setPayload] = useState<MediaPreviewPayload | null>(null);

  useEffect(() => {
    const onPreview = (ev: Event) => {
      const detail = (ev as CustomEvent<MediaPreviewPayload>).detail;
      if (detail?.url) {
        setPayload(detail);
      }
    };
    const { uiEvents } = useAppStore.getState();
    uiEvents.addEventListener('opentv:preview-media', onPreview);
    return () => uiEvents.removeEventListener('opentv:preview-media', onPreview);
  }, []);

  useEffect(() => {
    if (!payload) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Delete' || e.key === 'Backspace') e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPayload(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [payload]);

  const videoRef = React.useRef<HTMLVideoElement>(null);
  const context = payload?.extractFrameContext;
  const clock = useFrameTime(videoRef, context && context.version + payload?.url, !!context);
  if (!payload) return null;

  const host = getHost();
  const file = projectMediaFile(payload.url);
  const nativeSave = host.available(mediaSave) && file?.standalone;
  const extension = file?.extension ?? (payload.kind === 'video' ? 'mp4' : 'png');
  const format = extension.toUpperCase();
  const save = async () => {
    setSaving(true);
    try {
      const result = await host.invoke<string | null | false>(mediaSave, 'save', {
        source: payload.url, title: payload.title ?? '',
      });
      const { pushToast } = useAppStore.getState();
      if (result.ok && result.data === null) return;
      if (result.ok && result.data) pushToast(`${t.app.mediaPreview.saved} · ${result.data}`, 'success');
      else pushToast(t.app.mediaPreview.failed, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="otv-lightbox-backdrop"
      data-window-controls={(host.surface === 'desktop' && host.platform === 'win32') || undefined}
      onClick={() => setPayload(null)}
      role="dialog"
      aria-modal="true"
      aria-label={payload.title ?? 'Media preview'}
    >
      <div className="otv-lightbox-shell" onClick={(e) => e.stopPropagation()}>
        <div className="otv-lightbox-bar">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-2)', minWidth: 0 }}>
            <strong style={{ fontSize: 'var(--od-text-md)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {payload.title || 'Preview'}
            </strong>
            {payload.subtitle && (
              <span className="otv-subtle" style={{ fontSize: 'var(--od-text-xs)' }}>
                {payload.subtitle}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--od-space-6)', flexShrink: 0 }}>
            {context && <FrameControls key={context.key + context.version} id={context.id} trigger="lightbox"
              preview={{ ...context, clock }} close={() => setPayload(null)} />}
            {nativeSave ? (
              <Button type="button" variant="secondary" size="sm" loading={saving} disabled={saving}
                onClick={save} icon={<RiDownload2Line size={13} aria-hidden="true" />}>
                {format}
              </Button>
            ) : (
              <a
                className="otv-btn"
                href={payload.url}
                download={payload.title ? mediaFilename(payload.title, extension) : undefined}
                style={{ height: 30 }}
              >
                <RiDownload2Line size={13} />
                <span>{format}</span>
              </a>
            )}
            <IconButton
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setPayload(null)}
              aria-label={t.app.close}
              icon={<RiCloseLine size={16} aria-hidden="true" />}
            />
          </div>
        </div>

        <div className="otv-lightbox-stage">
          {payload.kind === 'video' ? (
            <video ref={videoRef} key={payload.url} src={payload.url} controls autoPlay playsInline className="otv-lightbox-media">
              {payload.reviewCaptions && <ReviewCaptions src={payload.url} />}
            </video>
          ) : (
            <img src={payload.url} alt={payload.title ?? 'Preview'} className="otv-lightbox-media" />
          )}
        </div>
      </div>
    </div>
  );
};
