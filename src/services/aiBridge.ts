import type { AiConfigState, Point2D, RelightingSettings, SceneSolveState } from '../types';

const STORAGE_KEY = 'nxk_compositor_ai_config_v3';

export function createDefaultAiConfig(): AiConfigState {
  return {
    provider: 'openai-compatible',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    apiKey: '',
    model: 'gpt-4o-mini',
    depthEndpoint: 'http://127.0.0.1:8000/predict_depth',
    depthModel: 'base',
  };
}

export function loadAiConfig(): AiConfigState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createDefaultAiConfig();
    return { ...createDefaultAiConfig(), ...JSON.parse(raw) };
  } catch {
    return createDefaultAiConfig();
  }
}

export function saveAiConfig(cfg: AiConfigState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // Ignore storage quota errors
  }
}

export function captureElementToDataUrl(
  el: HTMLImageElement | HTMLVideoElement,
  maxDim = 768,
  mime: 'image/jpeg' | 'image/png' = 'image/jpeg'
): string {
  const sw = el instanceof HTMLVideoElement ? el.videoWidth : el.naturalWidth;
  const sh = el instanceof HTMLVideoElement ? el.videoHeight : el.naturalHeight;
  const scale = Math.min(1, maxDim / Math.max(1, sw, sh));
  const w = Math.max(16, Math.round(sw * scale));
  const h = Math.max(16, Math.round(sh * scale));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.drawImage(el, 0, 0, w, h);
  return c.toDataURL(mime, mime === 'image/jpeg' ? 0.88 : undefined);
}

export interface AiVisionAnalysisResult {
  summary: string;
  relightingPatch: Partial<RelightingSettings>;
  suggestedFocal35mm?: number;
  suggestedSlopeDeg?: number;
}

const VISION_SYSTEM_PROMPT = `You are a senior VFX compositing & lighting supervisor helping composite a 2D anime character into a real campus photo/video.
Analyze the provided real scene image and return ONLY a valid JSON object (no markdown fences) with this exact schema:
{
  "summary": "2-sentence Chinese diagnosis of scene lighting, direction, color cast, and key compositing tips",
  "exposure": number (0.45..1.25),
  "contrast": number (0.85..1.30),
  "highlights": number (-0.7..0.4),
  "shadows": number (-0.5..0.5),
  "temperature": number (-0.6 cool blue .. 0.6 warm golden),
  "tint": number (-0.4 green .. 0.4 magenta),
  "saturation": number (0.65..1.20),
  "blackLiftStrength": number (0.05..0.50),
  "lightAzimuthDeg": number (-180..180, +right, -left, 180=backlit),
  "lightElevationDeg": number (10..80),
  "directionalShadeStrength": number (0.2..0.85),
  "castShadowOpacity": number (0.15..0.70),
  "castShadowSoftness": number (0.15..0.90),
  "shadowSplitEnabled": boolean,
  "lensFlareEnabled": boolean,
  "globalGradePreset": "none" | "natural-film" | "clean-japanese" | "cinematic-teal" | "warm-sun" | "rainy-cool",
  "suggestedFocal35mm": number (14..100, optional),
  "suggestedSlopeDeg": number (-30..30, optional, 0 if flat ground, positive if stairs/uphill)
}`;

async function proxyPostJson(url: string, headers: Record<string, string>, payload: unknown) {
  const resp = await fetch('/api/ai/proxy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, headers, body: payload }),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`AI 接口请求失败 (${resp.status}): ${text.slice(0, 260)}`);
  }
  return JSON.parse(text);
}

function extractJsonObject(raw: string): Record<string, unknown> {
  const cleaned = raw
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw new Error('模型返回内容不包含有效 JSON');
  }
  return JSON.parse(cleaned.slice(start, end + 1));
}

function clampNum(v: unknown, lo: number, hi: number): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  return Number(Math.max(lo, Math.min(hi, v)).toFixed(3));
}

/**
 * Sends current scene snapshot to configured Vision LLM (OpenAI-compatible / Gemini / Custom Webhook)
 * and translates structured JSON advice directly into compositor relighting & camera suggestions!
 */
export async function analyzeSceneWithAiVision(
  config: AiConfigState,
  bgElement: HTMLImageElement | HTMLVideoElement,
  footNorm: Point2D,
  headNorm: Point2D
): Promise<AiVisionAnalysisResult> {
  if (!config.endpoint.trim()) {
    throw new Error('请先填写 AI 接口地址 (Endpoint)');
  }
  const dataUrl = captureElementToDataUrl(bgElement, 768, 'image/jpeg');
  const base64Pure = dataUrl.split(',')[1] ?? '';
  const userText = `Character stands roughly between head (${headNorm.x.toFixed(2)}, ${headNorm.y.toFixed(
    2
  )}) and feet (${footNorm.x.toFixed(2)}, ${footNorm.y.toFixed(
    2
  )}) in normalized [0..1] image coordinates. Output JSON only.`;

  let rawJson: Record<string, unknown>;

  if (config.provider === 'gemini') {
    const url = config.endpoint.includes('key=')
      ? config.endpoint
      : `${config.endpoint.replace(/\/$/, '')}${
          config.endpoint.includes(':generateContent')
            ? ''
            : `/models/${encodeURIComponent(config.model || 'gemini-2.0-flash')}:generateContent`
        }${config.apiKey ? `?key=${encodeURIComponent(config.apiKey)}` : ''}`;
    const data = await proxyPostJson(url, { 'Content-Type': 'application/json' }, {
      contents: [
        {
          parts: [
            { text: `${VISION_SYSTEM_PROMPT}\n\n${userText}` },
            { inline_data: { mime_type: 'image/jpeg', data: base64Pure } },
          ],
        },
      ],
      generationConfig: { temperature: 0.2 },
    });
    const textOut =
      data?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text || '').join('') ??
      '';
    rawJson = extractJsonObject(textOut);
  } else if (config.provider === 'custom-webhook') {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`;
    rawJson = await proxyPostJson(config.endpoint, headers, {
      task: 'analyze_lighting',
      imageDataUrl: dataUrl,
      imageBase64: base64Pure,
      footNorm,
      headNorm,
    });
  } else {
    // OpenAI-compatible Chat Completions Vision (OpenAI / Qwen-VL / DeepSeek / Ollama / vLLM / SiliconFlow)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`;
    const data = await proxyPostJson(config.endpoint, headers, {
      model: config.model || 'gpt-4o-mini',
      temperature: 0.2,
      messages: [
        { role: 'system', content: VISION_SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: userText },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
    });
    const textOut = data?.choices?.[0]?.message?.content ?? '';
    rawJson = extractJsonObject(typeof textOut === 'string' ? textOut : JSON.stringify(textOut));
  }

  const patch: Partial<RelightingSettings> = { enabled: true };
  const assign = <K extends keyof RelightingSettings>(k: K, v: RelightingSettings[K] | undefined) => {
    if (v !== undefined) patch[k] = v;
  };
  assign('exposure', clampNum(rawJson.exposure, 0.4, 1.35));
  assign('contrast', clampNum(rawJson.contrast, 0.8, 1.4));
  assign('highlights', clampNum(rawJson.highlights, -0.8, 0.5));
  assign('shadows', clampNum(rawJson.shadows, -0.6, 0.6));
  assign('temperature', clampNum(rawJson.temperature, -0.7, 0.7));
  assign('tint', clampNum(rawJson.tint, -0.5, 0.5));
  assign('saturation', clampNum(rawJson.saturation, 0.55, 1.25));
  assign('blackLiftStrength', clampNum(rawJson.blackLiftStrength, 0.04, 0.55));
  assign('lightAzimuthDeg', clampNum(rawJson.lightAzimuthDeg, -180, 180));
  assign('lightElevationDeg', clampNum(rawJson.lightElevationDeg, 10, 82));
  assign('directionalShadeStrength', clampNum(rawJson.directionalShadeStrength, 0.1, 0.9));
  assign('castShadowOpacity', clampNum(rawJson.castShadowOpacity, 0.1, 0.8));
  assign('castShadowSoftness', clampNum(rawJson.castShadowSoftness, 0.1, 0.95));
  if (typeof rawJson.shadowSplitEnabled === 'boolean') {
    patch.shadowSplitEnabled = rawJson.shadowSplitEnabled;
  }
  if (typeof rawJson.lensFlareEnabled === 'boolean') {
    patch.lensFlareEnabled = rawJson.lensFlareEnabled;
  }
  const validGrades = new Set([
    'none',
    'natural-film',
    'clean-japanese',
    'cinematic-teal',
    'warm-sun',
    'rainy-cool',
  ]);
  if (typeof rawJson.globalGradePreset === 'string' && validGrades.has(rawJson.globalGradePreset)) {
    patch.globalGradePreset = rawJson.globalGradePreset as RelightingSettings['globalGradePreset'];
  }

  return {
    summary:
      typeof rawJson.summary === 'string' && rawJson.summary.trim()
        ? rawJson.summary.trim()
        : 'AI 视觉分析完成，已自动同步主光方向、曝光与色彩参数。',
    relightingPatch: patch,
    suggestedFocal35mm: clampNum(rawJson.suggestedFocal35mm, 14, 120),
    suggestedSlopeDeg: clampNum(rawJson.suggestedSlopeDeg, -35, 35),
  };
}

export interface DepthFetchResult {
  url: string;
  modelKey: string;
  isMetric: boolean;
  nearMeters: number;
  farMeters: number;
  whiteIsNear: boolean;
  inferMs: number | null;
  clippedFar?: boolean;
}

/**
 * Calls an external/local Depth Estimation HTTP service (e.g. local RTX Depth-Anything-V2 server).
 * Automatically parses Metric physical near/far meter metadata from X-Depth-* response headers!
 */
export async function requestAiDepthMap(
  config: AiConfigState,
  bgElement: HTMLImageElement | HTMLVideoElement,
  overrideModel?: AiConfigState['depthModel']
): Promise<DepthFetchResult> {
  if (!config.depthEndpoint.trim()) {
    throw new Error('请先填写深度估计服务地址 (Depth Endpoint)');
  }
  const dataUrl = captureElementToDataUrl(bgElement, 1280, 'image/jpeg');
  const base64Pure = dataUrl.split(',')[1] ?? '';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`;

  const reqModel = overrideModel ?? config.depthModel ?? 'base';
  const resp = await fetch('/api/ai/proxy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: config.depthEndpoint,
      headers,
      body: { imageBase64: base64Pure, imageDataUrl: dataUrl, model: reqModel },
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(
      `深度服务未响应或返回错误 (${resp.status})，请确认已双击「启动AI深度服务.cmd」：${errText.slice(0, 180)}`
    );
  }

  const isMetric = resp.headers.get('x-depth-metric') === 'true';
  const nearParsed = Number(resp.headers.get('x-depth-near-m'));
  const farParsed = Number(resp.headers.get('x-depth-far-m'));
  const inferParsed = Number(resp.headers.get('x-infer-ms'));
  const modelKey = resp.headers.get('x-depth-model') || reqModel;
  const whiteIsNear = resp.headers.get('x-depth-white-is-near') !== 'false';

  const nearMeters = Number.isFinite(nearParsed) && nearParsed > 0 ? nearParsed : 1.0;
  const farMeters = Number.isFinite(farParsed) && farParsed > nearMeters ? farParsed : 25.0;
  const inferMs = Number.isFinite(inferParsed) && inferParsed > 0 ? inferParsed : null;
  const clippedFar =
    resp.headers.get('x-depth-clipped') === 'true' ||
    (modelKey === 'metric-indoor' && farMeters >= 19.4);

  const ctype = resp.headers.get('content-type') || '';
  if (ctype.startsWith('image/')) {
    const blob = await resp.blob();
    return {
      url: URL.createObjectURL(blob),
      modelKey,
      isMetric,
      nearMeters,
      farMeters,
      whiteIsNear,
      inferMs,
      clippedFar,
    };
  }
  const data = await resp.json();
  const rawDepth: string | undefined = data.depthDataUrl || data.depthBase64 || data.image;
  if (!rawDepth) {
    throw new Error('深度接口返回 JSON 中缺少 depthBase64 / depthDataUrl 字段');
  }
  return {
    url: rawDepth.startsWith('data:') ? rawDepth : `data:image/png;base64,${rawDepth}`,
    modelKey,
    isMetric: Boolean(data.isMetric ?? isMetric),
    nearMeters: Number(data.nearMeters ?? nearMeters),
    farMeters: Number(data.farMeters ?? farMeters),
    whiteIsNear: data.whiteIsNear !== false,
    inferMs,
    clippedFar: Boolean(data.clippedFar ?? clippedFar),
  };
}

/** Derives local AI service base URL (e.g., http://127.0.0.1:8000) from configured depthEndpoint. */
export function getLocalAiBaseUrl(config: AiConfigState): string {
  const raw = (config.depthEndpoint || 'http://127.0.0.1:8000/predict_depth').trim();
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}`;
  } catch {
    return 'http://127.0.0.1:8000';
  }
}

export interface ColmapSfmStartRequest {
  config: AiConfigState;
  videoFile: Blob;
  videoName: string;
  fps: number;
  durationSec: number;
  focal35mmPrior: number;
  cameraHeight: number;
  cameraModel?: 'SIMPLE_PINHOLE' | 'SIMPLE_RADIAL';
}

export interface ColmapSfmStatusResponse {
  jobId: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  stage: string;
  progress: number;
  message: string;
  error?: string | null;
  result?: SceneSolveState | null;
}

/**
 * Streams the background video through Node's zero-buffer /api/sfm/jobs proxy directly to
 * the local Python COLMAP subprocess (zero base64 / JSON bloat!).
 */
export async function startColmapSfmJob(req: ColmapSfmStartRequest): Promise<string> {
  const baseUrl = getLocalAiBaseUrl(req.config);
  const qs = new URLSearchParams({
    target: baseUrl,
    fps: String(req.fps),
    durationSec: String(req.durationSec),
    focal35mm: String(req.focal35mmPrior),
    cameraHeight: String(req.cameraHeight),
    cameraModel: req.cameraModel || 'SIMPLE_PINHOLE',
    videoName: req.videoName,
  });
  const resp = await fetch(`/api/sfm/jobs?${qs.toString()}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: req.videoFile,
  });
  const text = await resp.text();
  if (!resp.ok) {
    let errMsg = text.slice(0, 220);
    try {
      const parsed = JSON.parse(text);
      if (parsed.error) errMsg = parsed.error;
    } catch {}
    throw new Error(errMsg || `启动 COLMAP 反求失败 (${resp.status})`);
  }
  const data = JSON.parse(text) as { ok?: boolean; jobId?: string; error?: string };
  if (!data.jobId) {
    throw new Error(data.error || 'COLMAP 服务未返回任务 ID');
  }
  return data.jobId;
}

export async function pollColmapSfmJob(
  config: AiConfigState,
  jobId: string
): Promise<ColmapSfmStatusResponse> {
  const baseUrl = getLocalAiBaseUrl(config);
  const qs = new URLSearchParams({ target: baseUrl });
  const resp = await fetch(`/api/sfm/jobs/${encodeURIComponent(jobId)}?${qs.toString()}`);
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`获取 COLMAP 进度失败 (${resp.status}): ${text.slice(0, 180)}`);
  }
  return JSON.parse(text) as ColmapSfmStatusResponse;
}

export async function cancelColmapSfmJob(config: AiConfigState, jobId: string): Promise<void> {
  const baseUrl = getLocalAiBaseUrl(config);
  const qs = new URLSearchParams({ target: baseUrl });
  await fetch(`/api/sfm/jobs/${encodeURIComponent(jobId)}/cancel?${qs.toString()}`, {
    method: 'POST',
  }).catch(() => {});
}
