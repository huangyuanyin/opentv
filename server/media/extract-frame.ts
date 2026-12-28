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
  const { streams, format } = await probe(['-show_entries', 'stream=time_base,start_time,duration:format=start_time']);
  const stream = streams?.[0];
  const [num, den] = String(stream?.time_base).split('/').map(Number);
  const tick = num / den;
  if (!Number.isFinite(tick) || tick <= 0) throw new FrameError('extract_frame_failed');
  const origin = Number(format?.start_time) || 0;
  const start = Number(stream.start_time) || 0;
  const end = start + Number(stream.duration);
  const time = target === 'time' ? Math.max(0, timestampSec!) + origin : undefined;
  const first = target === 'first' || (time !== undefined && time <= start);
  const limit = first ? start : Math.min(time ?? Infinity, Number.isFinite(end) ? end : Infinity);

  // Seek only to reduce decoding. Pick the last presentation timestamp at or
  // before the request, including for VFR. Never seek relative to audio EOF.
  async function timestamps(from?: number, throughEnd = false): Promise<number[]> {
    const until = first ? '+#32' : !throughEnd && time !== undefined && time < (Number.isFinite(end) ? end : Infinity)
      ? String(time + 1) : '';
    const range = from !== undefined || until ? ['-read_intervals', `${from ?? ''}%${until}`] : [];
    const { frames } = await probe([...range, '-show_frames', '-show_entries', 'frame=best_effort_timestamp']);
    // Keep untimed frames in display order so a missing final PTS cannot promote the preceding frame.
    const pts: number[] = frames.map((f: { best_effort_timestamp?: number }) => f.best_effort_timestamp ?? NaN);
    // Packet order can differ from display order. A future reference packet
    // may end the interval before an earlier B-frame has been decoded.
    const last = pts[pts.length - 1];
    if (!first && until && time !== undefined && (!Number.isSafeInteger(last) || last * tick < time)) {
      return timestamps(from, true);
    }
    return pts;
  }
  const from = Number.isFinite(limit) && limit - start > 1 ? limit - 1 : undefined;
  const pick = (pts: number[]) => {
    if (first) return pts[0];
    if (time === undefined) return pts.at(-1);
    // Browser frame callbacks report mediaTime at microsecond precision.
    const next = pts.findIndex(p => p * tick >= time + 1e-6);
    return next < 0 ? pts.at(-1) : pts[next - 1];
  };
  let pts = pick(await timestamps(from));
  if (!Number.isSafeInteger(pts) && from !== undefined) pts = pick(await timestamps());
  if (pts === undefined || !Number.isSafeInteger(pts)) throw new FrameError('extract_frame_failed');
  const actualTimeSec = Math.max(0, pts * tick - origin);
  // Match integer stream ticks, so the encoded PNG and reported PTS cannot drift.
  async function render(seek: boolean) {
    const { stdout } = await runCommand(ffmpeg!, [
      '-nostdin', '-xerror', ...inputs, '-copyts',
      ...(seek ? ['-ss', String(actualTimeSec - 0.25)] : []),
      '-i', videoPath, '-map', '0:V:0', '-an', '-vf', `select='eq(pts,${pts})'`,
      '-frames:v', '1', '-fps_mode', 'passthrough', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1',
    ], { ...options, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  }
  const seek = actualTimeSec > 0.25;
  let buffer = await render(seek);
  if (!buffer.length && seek) buffer = await render(false);
  const dims = probeImageBufferDimensions(buffer);
  if (!dims || !buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    throw new FrameError('extract_frame_failed');
  }
  return { buffer, ...dims, actualTimeSec };
}
