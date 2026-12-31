import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.NX_PORT || process.argv[2] || 18129);
const NO_BROWSER = process.env.NX_NO_BROWSER === '1' || process.argv.includes('--no-browser');
const DIST_DIR = path.join(__dirname, 'dist');
const EXPORTS_DIR = path.join(__dirname, 'exports');

fs.mkdirSync(EXPORTS_DIR, { recursive: true });

// Sweep stale temporary uploads (> 24h) on startup so exports/.tmp never bloats disk
try {
  const tmpDir = path.join(EXPORTS_DIR, '.tmp');
  if (fs.existsSync(tmpDir)) {
    const nowMs = Date.now();
    for (const name of fs.readdirSync(tmpDir)) {
      const full = path.join(tmpDir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && nowMs - st.mtimeMs > 24 * 3600 * 1000) fs.unlinkSync(full);
      } catch {}
    }
  }
} catch {}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
};

function probeEncoder(codec) {
  const res = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.05:r=24', '-c:v', codec, '-f', 'null', '-'],
    { stdio: 'ignore', timeout: 4000 }
  );
  return res.status === 0;
}

function detectFfmpeg() {
  const res = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  if (res.status !== 0) {
    return { available: false, version: null, h264Nvenc: false, hevcNvenc: false };
  }
  const firstLine = (res.stdout || '').split(/\r?\n/)[0] || 'ffmpeg';
  const h264Nvenc = probeEncoder('h264_nvenc');
  const hevcNvenc = probeEncoder('hevc_nvenc');
  return { available: true, version: firstLine.trim(), h264Nvenc, hevcNvenc };
}

const FFMPEG_INFO = detectFfmpeg();

/** Active video export sessions */
const sessions = new Map();

/** Active sequential FFmpeg video decoders (eliminates browser WebM seek crashes!) */
const decoders = new Map();

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBuffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBuffer(req);
  return JSON.parse(buf.toString('utf8'));
}

function safeTimestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(
    d.getMinutes()
  )}${pad(d.getSeconds())}`;
}

function sanitizeFileName(name, fallback = 'output') {
  const clean = String(name || fallback)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .trim();
  return clean || fallback;
}

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function pathToFileUrlXml(absPath) {
  const normalized = absPath.replace(/\\/g, '/');
  const encoded = normalized
    .split('/')
    .map((seg, idx) =>
      idx === 0 && /^[A-Za-z]:$/.test(seg) ? seg.replace(':', '%3a') : encodeURIComponent(seg)
    )
    .join('/');
  return `file://localhost/${encoded}`;
}

/**
 * Sequential FFmpeg Frame Decoder:
 * Decodes ANY video (including seekless MediaRecorder WebM VP9 with Alpha!) in a single
 * forward pass with bounded memory backpressure. Zero seeking, zero GPU decoder crashes!
 */
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

function probeVideoCodec(filePath) {
  const res = spawnSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', filePath],
    { encoding: 'utf8', timeout: 4000 }
  );
  return (res.stdout || '').trim().toLowerCase();
}

function createSequentialDecoder({
  filePath,
  fps,
  withAlpha,
  maxDim = 1600,
  startSec = 0,
  speed = 1,
  loop = true,
}) {
  const id = `dec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const codec = withAlpha ? 'png' : 'mjpeg';
  const mime = withAlpha ? 'image/png' : 'image/jpeg';

  // CRITICAL: FFmpeg's built-in native vp8/vp9 decoder drops WebM alpha_mode=1 (turning transparent into black)!
  // Must explicitly pass -c:v libvpx-vp9 (or libvpx for vp8) BEFORE -i to preserve full RGBA alpha!
  const inputDecoderArgs = [];
  if (withAlpha) {
    const srcCodec = probeVideoCodec(filePath);
    if (srcCodec === 'vp9') inputDecoderArgs.push('-c:v', 'libvpx-vp9');
    else if (srcCodec === 'vp8') inputDecoderArgs.push('-c:v', 'libvpx');
  }

  const safeStart = Math.max(0, Number(startSec) || 0);
  const safeSpeed = Math.max(0.1, Math.min(8, Number(speed) || 1));

  // Build filter: exact PTS-normalized speed + fps + long-edge cap (works identically for 16:9 & 9:16 portrait!)
  const scaleExpr = `scale='if(gte(iw,ih),min(${maxDim},iw),-2)':'if(gte(iw,ih),-2,min(${maxDim},ih))':flags=lanczos`;
  const ptsExpr =
    Math.abs(safeSpeed - 1) > 0.005
      ? `setpts=(PTS-STARTPTS)/${safeSpeed.toFixed(4)}`
      : 'setpts=PTS-STARTPTS';
  const vf = withAlpha
    ? `${ptsExpr},fps=${fps},${scaleExpr},format=rgba`
    : `${ptsExpr},fps=${fps},${scaleExpr}`;

  const args = ['-hide_banner', '-loglevel', 'error'];
  if (loop && safeStart <= 0.005) {
    args.push('-stream_loop', '-1');
  }
  if (!withAlpha && safeStart > 0.005) {
    // Fast accurate input seek for opaque MP4/MOV clips!
    args.push('-ss', safeStart.toFixed(4));
  }
  args.push(...inputDecoderArgs, '-i', filePath);
  if (withAlpha && safeStart > 0.005) {
    // Output seek AFTER libvpx-vp9 input ensures 100% intact VP9 alpha keyframes!
    args.push('-ss', safeStart.toFixed(4));
  }
  args.push('-an', '-vf', vf, '-f', 'image2pipe', '-vcodec', codec);
  if (withAlpha) {
    // Fast PNG compression level 1 -> 200+ fps with 100% lossless alpha
    args.push('-compression_level', '1', '-pred', 'none');
  } else {
    args.push('-q:v', '3');
  }
  args.push('pipe:1');

  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const queue = [];
  const waiters = [];
  let buf = Buffer.alloc(0);
  let ended = false;
  let paused = false;

  const pushFrame = (frameBuf) => {
    if (waiters.length > 0) {
      const resolve = waiters.shift();
      resolve(frameBuf);
    } else {
      queue.push(frameBuf);
      if (queue.length >= 6 && !paused) {
        paused = true;
        proc.stdout.pause();
      }
    }
  };

  const extractFrames = () => {
    if (withAlpha) {
      // Split stream on exact PNG signature -> IEND trailer
      while (true) {
        const start = buf.indexOf(PNG_SIG);
        if (start < 0) {
          if (buf.length > 16) buf = buf.subarray(buf.length - 8);
          break;
        }
        const end = buf.indexOf(PNG_IEND, start + 8);
        if (end < 0) {
          if (start > 0) buf = buf.subarray(start);
          break;
        }
        const frameEnd = end + PNG_IEND.length;
        const frame = Buffer.from(buf.subarray(start, frameEnd));
        buf = buf.subarray(frameEnd);
        pushFrame(frame);
      }
    } else {
      // Split MJPEG stream on SOI (FFD8) -> EOI (FFD9)
      const SOI = Buffer.from([0xff, 0xd8]);
      const EOI = Buffer.from([0xff, 0xd9]);
      while (true) {
        const start = buf.indexOf(SOI);
        if (start < 0) {
          buf = Buffer.alloc(0);
          break;
        }
        const end = buf.indexOf(EOI, start + 2);
        if (end < 0) {
          if (start > 0) buf = buf.subarray(start);
          break;
        }
        const frameEnd = end + 2;
        const frame = Buffer.from(buf.subarray(start, frameEnd));
        buf = buf.subarray(frameEnd);
        pushFrame(frame);
      }
    }
  };

  proc.stdout.on('data', (chunk) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    extractFrames();
  });

  const finishAll = () => {
    ended = true;
    while (waiters.length > 0) {
      const resolve = waiters.shift();
      resolve(null);
    }
  };
  proc.stdout.on('end', finishAll);
  proc.on('close', finishAll);
  proc.on('error', finishAll);

  const decoder = {
    id,
    mime,
    proc,
    nextFrame() {
      if (queue.length > 0) {
        const f = queue.shift();
        if (paused && queue.length < 3) {
          paused = false;
          proc.stdout.resume();
        }
        return Promise.resolve(f);
      }
      if (ended) return Promise.resolve(null);
      return new Promise((resolve) => waiters.push(resolve));
    },
    close() {
      ended = true;
      try {
        proc.kill('SIGKILL');
      } catch {}
      queue.length = 0;
      buf = Buffer.alloc(0);
      decoders.delete(id);
    },
  };

  decoders.set(id, decoder);
  return decoder;
}

/**
 * Build FFmpeg arguments for fast multi-format encoding.
 * Uses compact MJPEG/PNG image2pipe input (30x-50x smaller than raw RGBA!) + RTX NVENC when available!
 */
function buildFfmpegArgs({ format, inputCodec, width, height, fps, outPath, audioPath }) {
  const needsEven = format === 'mp4-h264' || format === 'mp4-h265' || format === 'mov-prores422';
  const vfFilters = [];
  if (needsEven && (width % 2 !== 0 || height % 2 !== 0)) {
    const ew = width % 2 === 0 ? width : width - 1;
    const eh = height % 2 === 0 ? height : height - 1;
    vfFilters.push(`scale=${ew}:${eh}`);
  }
  if (format === 'mp4-h264' || format === 'mp4-h265') {
    vfFilters.push('scale=in_range=pc:out_range=tv,format=yuv420p');
  }

  const args = [
    '-y',
    '-hide_banner',
    '-framerate',
    String(fps),
    '-f',
    'image2pipe',
    '-vcodec',
    inputCodec, // 'mjpeg' or 'png'
    '-i',
    'pipe:0',
  ];

  if (audioPath && fs.existsSync(audioPath)) {
    args.push('-i', audioPath);
  }

  if (vfFilters.length > 0) {
    args.push('-vf', vfFilters.join(','));
  }

  args.push('-map', '0:v:0');
  if (audioPath && fs.existsSync(audioPath)) {
    args.push('-map', '1:a:0?');
  }

  switch (format) {
    case 'mp4-h264':
      if (FFMPEG_INFO.h264Nvenc) {
        args.push(
          '-c:v',
          'h264_nvenc',
          '-preset',
          'p4',
          '-rc',
          'vbr',
          '-cq',
          '19',
          '-b:v',
          '0',
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart'
        );
      } else {
        args.push(
          '-c:v',
          'libx264',
          '-preset',
          'fast',
          '-crf',
          '18',
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart'
        );
      }
      if (audioPath) args.push('-c:a', 'aac', '-b:a', '192k', '-shortest');
      break;

    case 'mp4-h265':
      if (FFMPEG_INFO.hevcNvenc) {
        args.push(
          '-c:v',
          'hevc_nvenc',
          '-preset',
          'p4',
          '-rc',
          'vbr',
          '-cq',
          '21',
          '-b:v',
          '0',
          '-pix_fmt',
          'yuv420p',
          '-tag:v',
          'hvc1',
          '-movflags',
          '+faststart'
        );
      } else {
        args.push(
          '-c:v',
          'libx265',
          '-preset',
          'fast',
          '-crf',
          '20',
          '-pix_fmt',
          'yuv420p',
          '-tag:v',
          'hvc1',
          '-movflags',
          '+faststart'
        );
      }
      if (audioPath) args.push('-c:a', 'aac', '-b:a', '192k', '-shortest');
      break;

    case 'mov-prores422':
      args.push('-c:v', 'prores_ks', '-profile:v', '3', '-vendor', 'apl0', '-pix_fmt', 'yuv422p10le');
      if (audioPath) args.push('-c:a', 'pcm_s16le', '-shortest');
      break;

    case 'mov-prores4444':
      args.push(
        '-c:v',
        'prores_ks',
        '-profile:v',
        '4',
        '-vendor',
        'apl0',
        '-bits_per_mb',
        '8000',
        '-pix_fmt',
        'yuva444p10le'
      );
      if (audioPath) args.push('-c:a', 'pcm_s16le', '-shortest');
      break;

    case 'webm-vp9':
      args.push(
        '-c:v',
        'libvpx-vp9',
        '-crf',
        '24',
        '-b:v',
        '0',
        '-deadline',
        'realtime',
        '-cpu-used',
        '4',
        '-row-mt',
        '1',
        '-pix_fmt',
        'yuva420p',
        '-auto-alt-ref',
        '0'
      );
      if (audioPath) args.push('-c:a', 'libopus', '-b:a', '160k', '-shortest');
      break;

    default:
      throw new Error(`Unsupported format: ${format}`);
  }

  args.push(outPath);
  return args;
}

function getFormatExtension(format) {
  switch (format) {
    case 'mp4-h264':
    case 'mp4-h265':
      return '.mp4';
    case 'mov-prores422':
    case 'mov-prores4444':
      return '.mov';
    case 'webm-vp9':
      return '.webm';
    case 'png-seq':
      return '';
    default:
      return '.mp4';
  }
}

function buildPremiereXml({
  sequenceName,
  width,
  height,
  fps,
  totalFrames,
  bgClip,
  bgClipSegments = null,
  fgClip,
  hasAudio,
  audioClip,
  markers,
}) {
  const timebase = Math.round(fps);
  const dur = Math.max(1, Math.round(totalFrames));

  const renderRate = () => `
          <rate>
            <timebase>${timebase}</timebase>
            <ntsc>FALSE</ntsc>
          </rate>`;

  const renderClipItem = ({
    id,
    fileId,
    name,
    absPath,
    trackHasAudio,
    startFrame = 0,
    endFrame = dur,
    inFrame = 0,
    outFrame = dur,
    includeFileDef = true,
  }) => {
    const segDur = Math.max(1, Math.round(endFrame - startFrame));
    const fileNode = includeFileDef
      ? `<file id="${xmlEscape(fileId)}">
                <name>${xmlEscape(name)}</name>
                <pathurl>${xmlEscape(pathToFileUrlXml(absPath))}</pathurl>${renderRate()}
                <duration>${Math.max(dur, Math.round(outFrame))}</duration>
                <media>
                  <video>
                    <samplecharacteristics>
                      <width>${width}</width>
                      <height>${height}</height>
                      <anamorphic>FALSE</anamorphic>
                      <pixelaspectratio>square</pixelaspectratio>
                      <fielddominance>none</fielddominance>
                    </samplecharacteristics>
                  </video>${
                    trackHasAudio
                      ? `
                  <audio>
                    <samplecharacteristics>
                      <depth>16</depth>
                      <samplerate>48000</samplerate>
                    </samplecharacteristics>
                    <channelcount>2</channelcount>
                  </audio>`
                      : ''
                  }
                </media>
              </file>`
      : `<file id="${xmlEscape(fileId)}" />`;
    return `
            <clipitem id="${xmlEscape(id)}">
              <name>${xmlEscape(name)}</name>
              <enabled>TRUE</enabled>
              <duration>${segDur}</duration>${renderRate()}
              <start>${Math.max(0, Math.round(startFrame))}</start>
              <end>${Math.max(1, Math.round(endFrame))}</end>
              <in>${Math.max(0, Math.round(inFrame))}</in>
              <out>${Math.max(1, Math.round(outFrame))}</out>
              <alphatype>straight</alphatype>
              ${fileNode}
            </clipitem>`;
  };

  const bgTrackItemsXml =
    Array.isArray(bgClipSegments) && bgClipSegments.length > 0
      ? bgClipSegments
          .map((seg, idx) => {
            const sF = Math.max(0, Math.round((seg.start || 0) * fps));
            const eF = Math.max(sF + 1, Math.min(dur, Math.round((seg.end || 0) * fps)));
            const inF = Math.max(0, Math.round((seg.sourceIn || 0) * fps));
            const outF = inF + Math.max(1, Math.round((eF - sF) * (seg.speed || 1)));
            return renderClipItem({
              id: `clip-bg-v1-${idx + 1}`,
              fileId: 'file-bg-1',
              name: seg.name || bgClip.name,
              absPath: bgClip.absPath,
              trackHasAudio: hasAudio && audioClip?.fileId === 'file-bg-1',
              startFrame: sF,
              endFrame: eF,
              inFrame: inF,
              outFrame: outF,
              includeFileDef: idx === 0,
            });
          })
          .join('')
      : renderClipItem({
          id: 'clip-bg-v1',
          fileId: 'file-bg-1',
          name: bgClip.name,
          absPath: bgClip.absPath,
          trackHasAudio: hasAudio && audioClip?.fileId === 'file-bg-1',
        });

  const markerXml = (markers || [])
    .map(
      (m) => `
      <marker>
        <name>${xmlEscape(m.name)}</name>
        <comment>${xmlEscape(m.comment || '')}</comment>
        <in>${Math.max(0, Math.round(m.frame))}</in>
        <out>-1</out>
      </marker>`
    )
    .join('');

  const audioTrackXml =
    hasAudio && audioClip
      ? `
        <track>
          <clipitem id="clip-audio-1">
            <name>${xmlEscape(audioClip.name)}</name>
            <enabled>TRUE</enabled>
            <duration>${dur}</duration>${renderRate()}
            <start>0</start>
            <end>${dur}</end>
            <in>0</in>
            <out>${dur}</out>
            <file id="${xmlEscape(audioClip.fileId)}" />
            <sourcetrack>
              <mediatype>audio</mediatype>
              <trackindex>1</trackindex>
            </sourcetrack>
          </clipitem>
        </track>`
      : `
        <track />`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmeml>
<xmeml version="4">
  <project>
    <name>${xmlEscape(sequenceName)}</name>
    <children>
      <sequence id="seq-xiaoke-1">
        <name>${xmlEscape(sequenceName)}</name>
        <duration>${dur}</duration>${renderRate()}
        <timecode>${renderRate()}
          <string>00:00:00:00</string>
          <frame>0</frame>
          <displayformat>NDF</displayformat>
        </timecode>
        <media>
          <video>
            <format>
              <samplecharacteristics>${renderRate()}
                <width>${width}</width>
                <height>${height}</height>
                <anamorphic>FALSE</anamorphic>
                <pixelaspectratio>square</pixelaspectratio>
                <fielddominance>none</fielddominance>
                <colordepth>32</colordepth>
              </samplecharacteristics>
            </format>
            <track>
              ${bgTrackItemsXml}
            </track>
            <track>
              ${renderClipItem({
                id: 'clip-fg-v2',
                fileId: 'file-fg-2',
                name: fgClip.name,
                absPath: fgClip.absPath,
                trackHasAudio: hasAudio && audioClip?.fileId === 'file-fg-2',
              })}
            </track>
          </video>
          <audio>
            <numOutputChannels>2</numOutputChannels>
            <format>
              <samplecharacteristics>
                <depth>16</depth>
                <samplerate>48000</samplerate>
              </samplecharacteristics>
            </format>${audioTrackXml}
          </audio>
        </media>${markerXml}
      </sequence>
    </children>
  </project>
</xmeml>
`;
}

function serveStaticFile(req, res, fullFile) {
  const stat = fs.statSync(fullFile);
  const ext = path.extname(fullFile).toLowerCase();
  const contentType = MIME[ext] || 'application/octet-stream';

  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      const start = m[1] ? parseInt(m[1], 10) : 0;
      const end = m[2] ? parseInt(m[2], 10) : stat.size - 1;
      const clampedEnd = Math.min(end, stat.size - 1);
      if (start <= clampedEnd) {
        res.writeHead(206, {
          'Content-Type': contentType,
          'Content-Range': `bytes ${start}-${clampedEnd}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': clampedEnd - start + 1,
        });
        fs.createReadStream(fullFile, { start, end: clampedEnd }).pipe(res);
        return;
      }
    }
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
  });
  fs.createReadStream(fullFile).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    const pathname = urlObj.pathname;

    // 1. Capabilities
    if (req.method === 'GET' && pathname === '/api/capabilities') {
      return sendJson(res, 200, {
        ffmpeg: FFMPEG_INFO.available,
        ffmpegVersion: FFMPEG_INFO.version,
        nvenc: FFMPEG_INFO.h264Nvenc,
        hevcNvenc: FFMPEG_INFO.hevcNvenc,
        exportsDir: EXPORTS_DIR,
      });
    }

    // 2. Upload media/audio file
    if (req.method === 'POST' && pathname === '/api/export/upload-asset') {
      const fileName = sanitizeFileName(urlObj.searchParams.get('name') || 'asset.bin');
      const role = sanitizeFileName(urlObj.searchParams.get('role') || 'asset');
      const id = `${role}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const tmpDir = path.join(EXPORTS_DIR, '.tmp');
      await fsp.mkdir(tmpDir, { recursive: true });
      const filePath = path.join(tmpDir, `${id}_${fileName}`);
      const buf = await readBuffer(req);
      await fsp.writeFile(filePath, buf);
      return sendJson(res, 200, { assetId: id, filePath, fileName, bytes: buf.length });
    }

    // 2a. Fast Local FFmpeg+NVENC Proxy Generator for smooth large-asset preview & scrubbing
    // Streams uploaded video directly to disk (zero RAM bloat!), transcodes short-GOP lightweight proxy!
    if (req.method === 'POST' && pathname === '/api/proxy/create') {
      if (!FFMPEG_INFO.available) {
        return sendJson(res, 500, { error: '本机未检测到 FFmpeg，无法生成轻量预览代理。' });
      }
      const origName = sanitizeFileName(urlObj.searchParams.get('name') || 'video.mp4');
      const withAlpha = urlObj.searchParams.get('withAlpha') === '1';
      const maxDim = Math.max(480, Math.min(1280, Number(urlObj.searchParams.get('maxDim')) || 960));

      const proxyDir = path.join(EXPORTS_DIR, '.tmp', 'proxies');
      await fsp.mkdir(proxyDir, { recursive: true });
      const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const srcPath = path.join(proxyDir, `src_${stamp}_${origName}`);

      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(srcPath);
        req.pipe(ws);
        ws.on('finish', resolve);
        ws.on('error', reject);
        req.on('error', reject);
      });

      const outExt = withAlpha ? '.webm' : '.mp4';
      const outFileName = `proxy_${stamp}${outExt}`;
      const outPath = path.join(proxyDir, outFileName);

      const inputDecoderArgs = [];
      if (withAlpha) {
        const srcCodec = probeVideoCodec(srcPath);
        if (srcCodec === 'vp9') inputDecoderArgs.push('-c:v', 'libvpx-vp9');
        else if (srcCodec === 'vp8') inputDecoderArgs.push('-c:v', 'libvpx');
      }

      const scaleExpr = `scale='if(gte(iw,ih),min(${maxDim},iw),-2)':'if(gte(iw,ih),-2,min(${maxDim},ih))'`;
      const ffArgs = ['-y', '-hide_banner', '-loglevel', 'error', ...inputDecoderArgs, '-i', srcPath];

      if (withAlpha) {
        ffArgs.push(
          '-vf',
          `${scaleExpr},format=yuva420p`,
          '-c:v',
          'libvpx-vp9',
          '-crf',
          '32',
          '-b:v',
          '0',
          '-deadline',
          'realtime',
          '-cpu-used',
          '6',
          '-row-mt',
          '1',
          '-g',
          '15',
          '-auto-alt-ref',
          '0',
          '-c:a',
          'libopus',
          '-b:a',
          '96k',
          outPath
        );
      } else if (FFMPEG_INFO.h264Nvenc) {
        ffArgs.push(
          '-vf',
          `${scaleExpr},format=yuv420p`,
          '-c:v',
          'h264_nvenc',
          '-preset',
          'p1',
          '-rc',
          'vbr',
          '-cq',
          '26',
          '-b:v',
          '0',
          '-g',
          '15',
          '-bf',
          '0',
          '-movflags',
          '+faststart',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          outPath
        );
      } else {
        ffArgs.push(
          '-vf',
          `${scaleExpr},format=yuv420p`,
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-crf',
          '25',
          '-g',
          '15',
          '-bf',
          '0',
          '-movflags',
          '+faststart',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          outPath
        );
      }

      const ffRes = await new Promise((resolve) => {
        const p = spawn('ffmpeg', ffArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
        let errTxt = '';
        p.stderr.on('data', (d) => {
          errTxt += d.toString('utf8');
          if (errTxt.length > 4000) errTxt = errTxt.slice(-4000);
        });
        p.on('close', (code) => resolve({ code, errTxt }));
        p.on('error', (e) => resolve({ code: -1, errTxt: String(e) }));
      });

      // Always clean up temporary raw upload so disk doesn't duplicate giant source files
      try {
        if (fs.existsSync(srcPath)) await fsp.unlink(srcPath);
      } catch {}

      if (ffRes.code !== 0 || !fs.existsSync(outPath)) {
        return sendJson(res, 500, {
          error: `代理转码失败: ${ffRes.errTxt.slice(-300) || `code=${ffRes.code}`}`,
        });
      }

      const rel = path.relative(EXPORTS_DIR, outPath).replace(/\\/g, '/');
      return sendJson(res, 200, {
        ok: true,
        proxyUrl: `/exports/${rel.split('/').map(encodeURIComponent).join('/')}`,
      });
    }

    // 2b. Sequential FFmpeg Decoder endpoints (zero browser video seek! Supports clip startSec/speed/loop!)
    if (req.method === 'POST' && pathname === '/api/decode/start') {
      const {
        filePath,
        fps = 30,
        withAlpha = true,
        maxDim = 1600,
        startSec = 0,
        speed = 1,
        loop = true,
      } = await readJson(req);
      if (!filePath || !fs.existsSync(filePath)) {
        return sendJson(res, 400, { error: 'Decoder source file not found' });
      }
      const dec = createSequentialDecoder({
        filePath,
        fps,
        withAlpha,
        maxDim,
        startSec,
        speed,
        loop,
      });
      return sendJson(res, 200, { decoderId: dec.id, mime: dec.mime });
    }

    if (req.method === 'GET' && pathname === '/api/decode/frame') {
      const id = urlObj.searchParams.get('id');
      const dec = decoders.get(id);
      if (!dec) return sendJson(res, 404, { error: 'Decoder not found' });
      const frameBuf = await dec.nextFrame();
      if (!frameBuf) {
        res.writeHead(204);
        return res.end();
      }
      res.writeHead(200, {
        'Content-Type': dec.mime,
        'Content-Length': frameBuf.length,
        'Cache-Control': 'no-store',
      });
      return res.end(frameBuf);
    }

    if (req.method === 'POST' && pathname === '/api/decode/stop') {
      const { decoderId } = await readJson(req);
      const dec = decoders.get(decoderId);
      if (dec) dec.close();
      return sendJson(res, 200, { ok: true });
    }

    // 3. Start export session (accepts compact JPEG or PNG frames!)
    if (req.method === 'POST' && pathname === '/api/export/start') {
      const cfg = await readJson(req);
      const {
        format = 'mp4-h264',
        inputCodec = 'mjpeg', // 'mjpeg' for opaque formats, 'png' for alpha formats
        width,
        height,
        fps = 30,
        projectName = '南小科实景合成',
        audioAssetPath = null,
        customOutDir = null,
        customFileName = null,
      } = cfg;

      if (!width || !height) {
        return sendJson(res, 400, { error: 'Missing width or height' });
      }
      if (format !== 'png-seq' && !FFMPEG_INFO.available) {
        return sendJson(res, 500, { error: '本机未检测到 FFmpeg。' });
      }

      const id = `job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const baseName = sanitizeFileName(customFileName || `${projectName}_${safeTimestamp()}`);
      const targetDir = customOutDir ? path.resolve(customOutDir) : EXPORTS_DIR;
      await fsp.mkdir(targetDir, { recursive: true });

      if (format === 'png-seq') {
        const seqDir = path.join(targetDir, `${baseName}_PNG序列`);
        await fsp.mkdir(seqDir, { recursive: true });
        sessions.set(id, {
          id,
          format,
          inputCodec: 'png',
          width,
          height,
          fps,
          seqDir,
          outPath: seqDir,
          frameCount: 0,
          proc: null,
        });
        return sendJson(res, 200, { sessionId: id, outPath: seqDir });
      }

      const ext = getFormatExtension(format);
      const outPath = path.join(targetDir, baseName.endsWith(ext) ? baseName : `${baseName}${ext}`);
      const ffArgs = buildFfmpegArgs({
        format,
        inputCodec,
        width,
        height,
        fps,
        outPath,
        audioPath: audioAssetPath,
      });

      const proc = spawn('ffmpeg', ffArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      proc.stderr.on('data', (d) => {
        stderr += d.toString('utf8');
        if (stderr.length > 16000) stderr = stderr.slice(-16000);
      });

      const exitPromise = new Promise((resolve) => {
        proc.on('close', (code) => resolve(code));
        proc.on('error', () => resolve(-1));
      });

      sessions.set(id, {
        id,
        format,
        inputCodec,
        width,
        height,
        fps,
        outPath,
        frameCount: 0,
        proc,
        exitPromise,
        getStderr: () => stderr,
      });

      return sendJson(res, 200, { sessionId: id, outPath });
    }

    // 4. Push one compact JPEG or PNG frame
    if (req.method === 'POST' && pathname === '/api/export/frame') {
      const id = urlObj.searchParams.get('id');
      const session = sessions.get(id);
      if (!session) return sendJson(res, 404, { error: 'Export session not found' });

      const buf = await readBuffer(req);
      session.frameCount += 1;

      if (session.format === 'png-seq') {
        const idxStr = String(session.frameCount).padStart(5, '0');
        await fsp.writeFile(path.join(session.seqDir, `frame_${idxStr}.png`), buf);
        return sendJson(res, 200, { ok: true, frameCount: session.frameCount });
      }

      if (buf.length < 64) {
        return sendJson(res, 400, { error: 'Empty frame payload' });
      }

      const ok = session.proc.stdin.write(buf);
      if (!ok) {
        await new Promise((resolve) => session.proc.stdin.once('drain', resolve));
      }
      return sendJson(res, 200, { ok: true, frameCount: session.frameCount });
    }

    // 5. Finalize export
    if (req.method === 'POST' && pathname === '/api/export/finish') {
      const { sessionId } = await readJson(req);
      const session = sessions.get(sessionId);
      if (!session) return sendJson(res, 404, { error: 'Export session not found' });
      sessions.delete(sessionId);

      if (session.format === 'png-seq') {
        return sendJson(res, 200, {
          ok: true,
          outPath: session.outPath,
          frameCount: session.frameCount,
          downloadUrl: null,
        });
      }

      session.proc.stdin.end();
      const code = await session.exitPromise;
      if (code !== 0) {
        return sendJson(res, 500, {
          error: `FFmpeg 编码失败 (code=${code})`,
          details: session.getStderr().slice(-1500),
        });
      }

      const rel = path.relative(EXPORTS_DIR, session.outPath).replace(/\\/g, '/');
      return sendJson(res, 200, {
        ok: true,
        outPath: session.outPath,
        frameCount: session.frameCount,
        downloadUrl: `/exports/${rel.split('/').map(encodeURIComponent).join('/')}`,
      });
    }

    // 6. Cancel export
    if (req.method === 'POST' && pathname === '/api/export/cancel') {
      const { sessionId } = await readJson(req);
      const session = sessions.get(sessionId);
      if (session) {
        sessions.delete(sessionId);
        if (session.proc) {
          try {
            session.proc.kill('SIGKILL');
          } catch {}
        }
      }
      return sendJson(res, 200, { ok: true });
    }

    // 7. Create Premiere Pro Project Package
    if (req.method === 'POST' && pathname === '/api/export/pr-package') {
      const body = await readJson(req);
      const {
        projectName = '南小科实景合成',
        width,
        height,
        fps = 30,
        totalFrames = 150,
        bgAssetPath,
        bgAssetName,
        fgVideoPath,
        cropRect = null,
        hasAudio = false,
        audioSource = 'none',
        markers = [],
        bgClipSegments = null,
        projectBackupJson = null,
      } = body;

      const safeTitle = sanitizeFileName(projectName);
      const pkgDir = path.join(EXPORTS_DIR, `${safeTitle}_PR工程_${safeTimestamp()}`);
      const mediaDir = path.join(pkgDir, 'media');
      await fsp.mkdir(mediaDir, { recursive: true });

      const bgExt = path.extname(bgAssetName || bgAssetPath || '.png') || '.png';
      const bgDestName = `01_实拍背景${bgExt}`;
      const bgDestPath = path.join(mediaDir, bgDestName);
      if (bgAssetPath && fs.existsSync(bgAssetPath)) {
        // If user enabled final composition crop, crop V1 background cleanly so V1 & V2 align 1:1 in Premiere!
        if (cropRect && FFMPEG_INFO.available && (cropRect.w < 0.999 || cropRect.h < 0.999)) {
          const isImg = ['.png', '.jpg', '.jpeg', '.webp'].includes(bgExt.toLowerCase());
          const vf = `crop=iw*${cropRect.w}:ih*${cropRect.h}:iw*${cropRect.x}:ih*${cropRect.y},scale=${width}:${height}`;
          const ffArgs = isImg
            ? ['-y', '-hide_banner', '-loglevel', 'error', '-i', bgAssetPath, '-vf', vf, '-frames:v', '1', bgDestPath]
            : ['-y', '-hide_banner', '-loglevel', 'error', '-i', bgAssetPath, '-vf', vf, '-c:v', FFMPEG_INFO.h264Nvenc ? 'h264_nvenc' : 'libx264', '-c:a', 'copy', bgDestPath];
          const resCrop = spawnSync('ffmpeg', ffArgs);
          if (resCrop.status !== 0 || !fs.existsSync(bgDestPath)) {
            await fsp.copyFile(bgAssetPath, bgDestPath);
          }
        } else {
          await fsp.copyFile(bgAssetPath, bgDestPath);
        }
      }

      const fgExt = path.extname(fgVideoPath || '.mov') || '.mov';
      const fgDestName = `02_角色透视溶图层${fgExt}`;
      const fgDestPath = path.join(mediaDir, fgDestName);
      if (fgVideoPath && fs.existsSync(fgVideoPath)) {
        await fsp.copyFile(fgVideoPath, fgDestPath);
      }

      const audioClip =
        audioSource === 'bg'
          ? { name: bgDestName, fileId: 'file-bg-1' }
          : audioSource === 'fg'
          ? { name: fgDestName, fileId: 'file-fg-2' }
          : null;

      const xml = buildPremiereXml({
        sequenceName: `${safeTitle}_实景合成序列`,
        width,
        height,
        fps,
        totalFrames,
        bgClip: { name: bgDestName, absPath: bgDestPath },
        bgClipSegments,
        fgClip: { name: fgDestName, absPath: fgDestPath },
        hasAudio: Boolean(hasAudio && audioClip),
        audioClip,
        markers,
      });

      const xmlName = `${safeTitle}_PR时间轴.xml`;
      const xmlPath = path.join(pkgDir, xmlName);
      await fsp.writeFile(xmlPath, xml, 'utf8');

      if (projectBackupJson) {
        await fsp.writeFile(
          path.join(pkgDir, '工作台工程备份.json'),
          JSON.stringify(projectBackupJson, null, 2),
          'utf8'
        );
      }

      const guideTxt = [
        '=== Adobe Premiere Pro 导入指引 ===',
        '',
        '1. 打开 Premiere Pro，新建或打开任意项目；',
        `2. 按 Ctrl+I（文件 -> 导入），选中本文件夹内的 "${xmlName}"；`,
        '3. 双击导入后生成的序列，即可看到自动排好的多轨时间轴：',
        `   - V1 轨道：${bgDestName}（原汁原味未二次压缩的实拍素材）`,
        `   - V2 轨道：${fgDestName}（带透明通道的 3D 透视 + 阴影 + 溶图 + 遮挡镂空角色层）`,
        '   - 时间轴顶部彩色标记点：对应工作台里打下的所有背景透视/人物关键帧节点。',
      ].join('\r\n');
      await fsp.writeFile(path.join(pkgDir, 'PR导入说明.txt'), guideTxt, 'utf8');

      const relXml = path.relative(EXPORTS_DIR, xmlPath).replace(/\\/g, '/');
      return sendJson(res, 200, {
        ok: true,
        pkgDir,
        xmlPath,
        xmlDownloadUrl: `/exports/${relXml.split('/').map(encodeURIComponent).join('/')}`,
      });
    }

    // 8. Open folder in Explorer
    if (req.method === 'POST' && pathname === '/api/open-folder') {
      const { folderPath } = await readJson(req);
      const target = folderPath && fs.existsSync(folderPath) ? folderPath : EXPORTS_DIR;
      spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' }).unref();
      return sendJson(res, 200, { ok: true });
    }

    // 8b. Pluggable AI Bridge Proxy (eliminates browser CORS issues for local ComfyUI/Depth/Ollama or Vision APIs)
    if (req.method === 'POST' && pathname === '/api/ai/proxy') {
      const { url: targetUrl, headers = {}, body } = await readJson(req);
      if (typeof targetUrl !== 'string' || !/^https?:\/\//i.test(targetUrl)) {
        return sendJson(res, 400, { error: 'Invalid target URL (must start with http:// or https://)' });
      }
      const fwdHeaders = {};
      for (const [k, v] of Object.entries(headers || {})) {
        if (typeof v === 'string') fwdHeaders[k] = v;
      }
      if (!fwdHeaders['Content-Type'] && !fwdHeaders['content-type']) {
        fwdHeaders['Content-Type'] = 'application/json';
      }
      const bodyStr = typeof body === 'string' ? body : JSON.stringify(body);
      const parsedTarget = new URL(targetUrl);
      const isLocalLoopback =
        parsedTarget.protocol === 'http:' &&
        (parsedTarget.hostname === '127.0.0.1' || parsedTarget.hostname === 'localhost');

      if (isLocalLoopback) {
        // Use direct Node http.request for loopback so system HTTP_PROXY never intercepts local AI services!
        const payloadBuf = Buffer.from(bodyStr, 'utf8');
        fwdHeaders['Content-Length'] = String(payloadBuf.length);
        const localResp = await new Promise((resolve, reject) => {
          const r = http.request(
            {
              hostname: parsedTarget.hostname,
              port: parsedTarget.port || 80,
              path: parsedTarget.pathname + parsedTarget.search,
              method: 'POST',
              headers: fwdHeaders,
            },
            (up) => {
              const chunks = [];
              up.on('data', (c) => chunks.push(c));
              up.on('end', () =>
                resolve({
                  status: up.statusCode || 500,
                  ctype: up.headers['content-type'] || 'application/octet-stream',
                  extraHeaders: {
                    'x-infer-ms': up.headers['x-infer-ms'],
                    'x-depth-model': up.headers['x-depth-model'],
                    'x-depth-metric': up.headers['x-depth-metric'],
                    'x-depth-near-m': up.headers['x-depth-near-m'],
                    'x-depth-far-m': up.headers['x-depth-far-m'],
                    'x-depth-white-is-near': up.headers['x-depth-white-is-near'],
                    'x-depth-clipped': up.headers['x-depth-clipped'],
                  },
                  buf: Buffer.concat(chunks),
                })
              );
            }
          );
          r.on('error', reject);
          r.write(payloadBuf);
          r.end();
        });
        const outHeaders = { 'Content-Type': localResp.ctype };
        for (const [hk, hv] of Object.entries(localResp.extraHeaders || {})) {
          if (typeof hv === 'string') outHeaders[hk] = hv;
        }
        res.writeHead(localResp.status, outHeaders);
        return res.end(localResp.buf);
      }

      const upstream = await fetch(targetUrl, {
        method: 'POST',
        headers: fwdHeaders,
        body: bodyStr,
      });
      const ctype = upstream.headers.get('content-type') || 'application/octet-stream';
      const outHeaders = { 'Content-Type': ctype };
      for (const hk of [
        'x-infer-ms',
        'x-depth-model',
        'x-depth-metric',
        'x-depth-near-m',
        'x-depth-far-m',
        'x-depth-white-is-near',
        'x-depth-clipped',
      ]) {
        const hv = upstream.headers.get(hk);
        if (hv) outHeaders[hk] = hv;
      }
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(upstream.status, outHeaders);
      return res.end(buf);
    }

    // 8c. Zero-Buffer Streaming Proxy for Local COLMAP 3D SfM Jobs (/api/sfm/* -> local AI server /sfm/*)
    // Pipes 200MB-1GB 4K DJI Pocket videos directly without Node RAM buffering or system HTTP_PROXY interference!
    if (pathname.startsWith('/api/sfm/')) {
      const targetBaseRaw = urlObj.searchParams.get('target') || 'http://127.0.0.1:8000';
      let parsedBase;
      try {
        parsedBase = new URL(targetBaseRaw);
      } catch {
        parsedBase = new URL('http://127.0.0.1:8000');
      }
      const isLoopback =
        parsedBase.protocol === 'http:' &&
        (parsedBase.hostname === '127.0.0.1' || parsedBase.hostname === 'localhost');
      if (!isLoopback) {
        return sendJson(res, 400, { error: 'SfM streaming proxy only allows local loopback service' });
      }
      const fwdParams = new URLSearchParams(urlObj.searchParams);
      fwdParams.delete('target');
      const qs = fwdParams.toString();
      const targetPath = pathname.slice('/api'.length) + (qs ? `?${qs}` : '');
      const fwdHeaders = {};
      if (req.headers['content-type']) fwdHeaders['content-type'] = req.headers['content-type'];
      if (req.headers['content-length']) fwdHeaders['content-length'] = req.headers['content-length'];

      await new Promise((resolve) => {
        const upReq = http.request(
          {
            hostname: parsedBase.hostname,
            port: parsedBase.port || 8000,
            path: targetPath,
            method: req.method,
            headers: fwdHeaders,
          },
          (upRes) => {
            res.writeHead(upRes.statusCode || 500, {
              'Content-Type': upRes.headers['content-type'] || 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            });
            upRes.pipe(res);
            upRes.on('end', resolve);
          }
        );
        upReq.on('error', (err) => {
          if (!res.headersSent) {
            sendJson(res, 502, {
              error: `无法连接本地 AI/COLMAP 服务 (${parsedBase.host})，请确认已重启最新「启动AI深度服务.cmd」：${err.message}`,
            });
          }
          resolve();
        });
        req.pipe(upReq);
      });
      return;
    }

    // 9. Serve exports
    if (req.method === 'GET' && pathname.startsWith('/exports/')) {
      const rel = decodeURIComponent(pathname.slice('/exports/'.length));
      const full = path.resolve(EXPORTS_DIR, rel);
      if (!full.startsWith(EXPORTS_DIR) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
        res.writeHead(404);
        return res.end('Not Found');
      }
      return serveStaticFile(req, res, full);
    }

    // 10. Serve dist/
    const reqRel = decodeURIComponent(pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''));
    const fullDist = path.resolve(DIST_DIR, reqRel);
    if (!fullDist.startsWith(DIST_DIR) || !fs.existsSync(fullDist) || !fs.statSync(fullDist).isFile()) {
      res.writeHead(404);
      return res.end('Not Found');
    }
    return serveStaticFile(req, res, fullDist);
  } catch (err) {
    console.error('[server error]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err?.message || 'Internal Server Error' });
    }
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${PORT}/`;
  console.log('========================================================');
  console.log('  Xiaoke Perspective & Relighting Studio Server');
  console.log(`  URL:    ${url}`);
  console.log(
    `  FFmpeg: ${FFMPEG_INFO.available ? FFMPEG_INFO.version : 'NOT FOUND'} (NVENC: ${
      FFMPEG_INFO.h264Nvenc ? 'ON' : 'OFF'
    })`
  );
  console.log(`  Export: ${EXPORTS_DIR}`);
  console.log('  Keep this window open while using. Close to exit.');
  console.log('========================================================');

  if (!NO_BROWSER) {
    spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  }
});
