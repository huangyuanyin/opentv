import { api } from '@/api/client';
import { sheetDimensions, type StoryboardSheet } from '@shared/storyboard-sheet';
import { downloadExport } from '../common/ExportJobActions';
import { fileStem } from '../modals/exportPlan';

export async function stitchSheet(name: string, urls: string[], sheet: StoryboardSheet,
  size: 2048 | 4096, signal: AbortSignal) {
  const { width, height } = sheetDimensions(sheet, size);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  try {
    ctx.fillStyle = '#171717';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingQuality = 'high';
    const col = (n: number) => Math.round(n * width / sheet.columns);
    const row = (n: number) => Math.round(n * height / sheet.rows);
    // Decode one original at a time. Rounded cell edges are shared to avoid seams.
    for (const [index, url] of urls.entries()) {
      const blob = await api.readImage(url, signal);
      signal.throwIfAborted();
      const image = new Image();
      image.src = URL.createObjectURL(blob);
      try {
        await image.decode();
        signal.throwIfAborted();
        const c = index % sheet.columns, r = Math.floor(index / sheet.columns);
        const x = col(c), y = row(r), w = col(c + 1) - x, h = row(r + 1) - y;
        const scale = Math.max(w / image.naturalWidth, h / image.naturalHeight);
        const sw = w / scale, sh = h / scale;
        ctx.drawImage(image, (image.naturalWidth - sw) / 2, (image.naturalHeight - sh) / 2, sw, sh, x, y, w, h);
        if (sheet.showNumbers) {
          const font = Math.max(1, Math.round(Math.min(w, h) * 0.09));
          const text = String(index + 1);
          ctx.font = '600 ' + font + 'px system-ui, sans-serif';
          const label = ctx.measureText(text).width + font;
          const left = x + w - label - font * 0.4, top = y + h - font * 1.9;
          ctx.fillStyle = 'rgba(0,0,0,0.65)';
          ctx.fillRect(left, top, label, font * 1.5);
          ctx.fillStyle = 'white';
          ctx.fillText(text, left + font / 2, top + font * 1.1);
        }
      } finally {
        URL.revokeObjectURL(image.src);
        image.removeAttribute('src');
      }
    }
    const png = await new Promise<Blob | null>(done => canvas.toBlob(done, 'image/png'));
    signal.throwIfAborted();
    if (!png?.size) throw new Error('PNG encoding failed');
    const url = URL.createObjectURL(png);
    try {
      downloadExport(url, (fileStem(name) || 'Storyboard') + '.png');
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
  } finally {
    canvas.width = canvas.height = 0;
  }
}
