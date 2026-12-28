import { runCommand } from '../child-processes.ts';
import { resolveMediaBinaries } from './ffmpeg.ts';
import { probeImageBufferDimensions } from './image-dimensions.ts';

export class FrameError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

const formats = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts,flv';
const inputs = ['-v', 'error', '-fflags', '+genpts', '-protocol_whitelist', 'file,pipe', '-format_whitelist', formats];
interface Options {
  videoPath: string;
  target: 'first' | 'last' | 'time';
  timestampSec?: number;
  signal?: AbortSignal;
}

export async function extractVideoFrame({ videoPath, target, timestampSec, signal }: Options) {
  if (target === 'time' && !Number.isFinite(timestampSec)) throw new FrameError('invalid_timestamp');
  const deadline = AbortSignal.timeout(15000);
  const options = { signal: signal ? AbortSignal.any([deadline, signal]) : deadline, maxBuffer: 8 * 1024 * 1024 };
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg || !ffprobe) throw new FrameError('ffmpeg_unavailable');

  const probe = async (args: string[]) => {
    const { stdout, stderr } = await runCommand(ffprobe, [
      ...inputs, '-select_streams', 'V:0', '-of', 'json', ...args, videoPath,
    ], options);
    if (stderr.trim()) throw new FrameError('extract_frame_failed');
    return JSON.parse(stdout);
  };
  const { streams, format } = await probe([
    '-show_entries', 'stream=time_base,start_time,duration,has_b_frames:format=format_name,start_time,duration',
  ]);
  const stream = streams?.[0];
  const [num, den] = String(stream?.time_base).split('/').map(Number);
  const tick = num / den;
  if (!Number.isFinite(tick) || tick <= 0) throw new FrameError('extract_frame_failed');
  const fileStart = Number(format?.start_time) || 0;
  const containers = format?.format_name?.split(',') ?? [];
  const matroska = containers.includes('matroska');
  // Browser mediaTime preserves MP4 presentation offsets and WebM cluster
  // timestamps. FFmpeg input seeks are still relative to fileStart.
  const origin = matroska || containers.includes('mp4') ? 0 : fileStart;
  const start = Number(stream.start_time) || 0;
  const time = target === 'time' ? Math.max(0, timestampSec!) + origin : undefined;
  const first = target === 'first' || (time !== undefined && time <= start);
  // Matroska often only declares a segment duration. Use it to seek near
  // the tail, never to infer the last picture (audio may run longer).
  const hint = Number(stream.duration) > 0 ? start + Number(stream.duration) : origin + Number(format?.duration);
  const end = hint > start ? hint : Infinity;
  const limit = first ? start : Math.min(time ?? Infinity, end);

  // Bound probes by video packets, not elapsed time: a held frame may span a long gap.
  async function probeTimestamp(from?: number) {
    for (let count = first ? 32 : 256; count <= 32_768; count *= 2) {
      const result = await probe(['-read_intervals', `${from ?? ''}%+#${count}`, '-count_packets',
        '-show_frames', '-show_entries', 'stream=nb_read_packets:frame=best_effort_timestamp']);
      const pts: number[] = result.frames.map((f: { best_effort_timestamp?: number }) => f.best_effort_timestamp ?? NaN);
      if (first) return pts[0];
      const eof = Number(result.streams[0]?.nb_read_packets ?? 0) < count;
      if (time !== undefined) {
        // Ignore the decoder's reorder buffer at a packet cutoff. Browser mediaTime is precise to 1 µs.
        const next = pts.findIndex(p => p * tick >= time + 1e-6);
        if (next >= 0 && (eof || next < pts.length - (stream.has_b_frames ?? 0))) return pts[next - 1];
      }
      if (eof) return pts.at(-1);
    }
    throw new FrameError('extract_frame_failed');
  }
  async function selectTimestamp() {
    if (!Number.isFinite(limit)) {
      // Live Matroska files may omit both durations. A backward seek beyond
      // EOF lands on the last keyframe. FFprobe uses microseconds internally.
      const tail = matroska ? Math.floor(Number.MAX_SAFE_INTEGER / 1e6) : undefined;
      return probeTimestamp(tail);
    }
    for (let span = 1; ; span *= 2) {
      const from = limit - start > span ? limit - span : undefined;
      const pts = await probeTimestamp(from);
      if (Number.isSafeInteger(pts) || from === undefined) return pts;
    }
  }
  const pts = await selectTimestamp();
  if (pts === undefined || !Number.isSafeInteger(pts)) throw new FrameError('extract_frame_failed');
  const actualTimeSec = Math.max(0, pts * tick - origin);
  const seekTime = pts * tick - fileStart - 0.25;
  // Match integer stream ticks, so the encoded PNG and reported PTS cannot drift.
  async function render(seek: boolean) {
    const { stdout } = await runCommand(ffmpeg!, [
      '-nostdin', '-xerror', ...inputs, '-copyts',
      ...(seek ? ['-ss', String(seekTime)] : []),
      '-i', videoPath, '-map', '0:V:0', '-an', '-vf', `select='eq(pts,${pts})'`,
      '-frames:v', '1', '-fps_mode', 'passthrough', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1',
    ], { ...options, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  }
  const seek = seekTime > 0;
  let buffer = await render(seek);
  if (!buffer.length && seek) buffer = await render(false);
  const dims = probeImageBufferDimensions(buffer);
  if (!dims || !buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    throw new FrameError('extract_frame_failed');
  }
  return { buffer, ...dims, actualTimeSec };
}
