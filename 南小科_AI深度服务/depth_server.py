import base64
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

# Default to HF mirror in mainland China & disable Xet (prevents 0MB stalls on mirrors!)
if not os.environ.get("HF_ENDPOINT"):
    os.environ["HF_ENDPOINT"] = "https://hf-mirror.com"
os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

BASE_DIR = Path(__file__).resolve().parent
MODELS_DIR = BASE_DIR / "models"
MODELS_DIR.mkdir(parents=True, exist_ok=True)
os.environ.setdefault("HF_HOME", str(MODELS_DIR))

import numpy as np
import torch
from PIL import Image
from transformers import AutoImageProcessor, AutoModelForDepthEstimation

MODEL_PRESETS = {
    "small": {
        "id": "depth-anything/Depth-Anything-V2-Small-hf",
        "metric": False,
        "label": "Small (极速相对深度)",
    },
    "base": {
        "id": "depth-anything/Depth-Anything-V2-Base-hf",
        "metric": False,
        "label": "Base (日常高速相对深度)",
    },
    "large": {
        "id": "depth-anything/Depth-Anything-V2-Large-hf",
        "metric": False,
        "label": "Large (高精度细节相对深度)",
    },
    "metric-outdoor": {
        "id": "depth-anything/Depth-Anything-V2-Metric-Outdoor-Base-hf",
        "metric": True,
        "max_m": 80.0,
        "label": "Metric Outdoor (室外真实米制深度)",
    },
    "metric-indoor": {
        "id": "depth-anything/Depth-Anything-V2-Metric-Indoor-Base-hf",
        "metric": True,
        "max_m": 20.0,
        "label": "Metric Indoor (室内/楼道真实米制深度)",
    },
}

PORT = int(os.environ.get("NX_DEPTH_PORT", "8000"))
DEFAULT_MODEL_KEY = os.environ.get("NX_DEPTH_MODEL", "base").strip().lower()
if DEFAULT_MODEL_KEY not in MODEL_PRESETS:
    DEFAULT_MODEL_KEY = "base"

DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
DTYPE = torch.float16 if DEVICE == "cuda" else torch.float32

_loaded_key = None
_processor = None
_model = None
_MODEL_LOCK = threading.Lock()

# Dedicated ASCII-only temp root for COLMAP C++/SQLite (immune to Chinese Windows directory paths!)
def _get_ascii_sfm_root() -> Path:
    candidates = [
        Path(tempfile.gettempdir()) / "nxk_sfm_jobs",
        Path("C:/nxk_sfm_jobs"),
    ]
    for c in candidates:
        if str(c).isascii():
            c.mkdir(parents=True, exist_ok=True)
            return c
    fallback = Path("C:/nxk_sfm_jobs")
    fallback.mkdir(parents=True, exist_ok=True)
    return fallback


SFM_TEMP_ROOT = _get_ascii_sfm_root()
SFM_WORKER_SCRIPT = BASE_DIR / "sfm_worker.py"
_SFM_LOCK = threading.Lock()
_SFM_PROCS: dict[str, tuple[subprocess.Popen[bytes], Path]] = {}

try:
    import pycolmap as _pycolmap_check

    _SFM_AVAILABLE = True
    _PYCOLMAP_VERSION = str(getattr(_pycolmap_check, "__version__", "unknown"))
except Exception:
    _SFM_AVAILABLE = False
    _PYCOLMAP_VERSION = None


def _sweep_stale_sfm_dirs(max_age_sec: float = 7200.0) -> None:
    now = time.time()
    try:
        for child in SFM_TEMP_ROOT.iterdir():
            if not child.is_dir():
                continue
            try:
                if now - child.stat().st_mtime > max_age_sec:
                    shutil.rmtree(child, ignore_errors=True)
            except Exception:
                pass
    except Exception:
        pass


_sweep_stale_sfm_dirs()


def load_model(model_key: str | None = None):
    global _loaded_key, _processor, _model
    key = (model_key or DEFAULT_MODEL_KEY).strip().lower()
    if key not in MODEL_PRESETS:
        key = DEFAULT_MODEL_KEY
    if _model is not None and _loaded_key == key:
        return key, MODEL_PRESETS[key]

    # Free previous GPU VRAM cleanly before switching models
    if _model is not None:
        del _model
        del _processor
        _model = None
        _processor = None
        if DEVICE == "cuda":
            torch.cuda.empty_cache()

    info = MODEL_PRESETS[key]
    model_id = info["id"]
    t0 = time.perf_counter()
    gpu_name = torch.cuda.get_device_name(0) if DEVICE == "cuda" else "CPU"
    print(f"[DepthService] Loading [{key}] {model_id} on {DEVICE.upper()} ({gpu_name}, {DTYPE})...")
    _processor = AutoImageProcessor.from_pretrained(model_id)
    _model = AutoModelForDepthEstimation.from_pretrained(model_id, dtype=DTYPE)
    _model.to(DEVICE)
    _model.eval()
    _loaded_key = key
    print(f"[DepthService] Model [{key}] ready in {time.perf_counter() - t0:.2f}s!")
    return key, info


@torch.inference_mode()
def predict_depth_pil(rgb_img: Image.Image, model_key: str | None = None) -> dict:
    with _MODEL_LOCK:
        key, info = load_model(model_key)
        t0 = time.perf_counter()
        img = rgb_img.convert("RGB")
        orig_w, orig_h = img.size

        inputs = _processor(images=img, return_tensors="pt")
        inputs = {
            k: v.to(device=DEVICE, dtype=DTYPE if v.is_floating_point() else None)
            for k, v in inputs.items()
        }
        outputs = _model(**inputs)
        predicted_depth = outputs.predicted_depth  # shape: [1, H', W']

        prediction = torch.nn.functional.interpolate(
            predicted_depth.unsqueeze(1).float(),
            size=(orig_h, orig_w),
            mode="bicubic",
            align_corners=False,
        ).squeeze()

        depth_np = prediction.detach().cpu().numpy()
    is_metric = bool(info["metric"])

    clipped_far = False
    if is_metric:
        # Metric model directly outputs physical planar camera Z-depth in METERS (smaller = closer)!
        max_cap = float(info.get("max_m", 60.0))
        clipped_frac = float(np.mean(depth_np >= max_cap * 0.98))
        clipped_far = clipped_frac >= 0.05
        z_meters = np.clip(depth_np, 0.25, max_cap)
        near_m = float(np.clip(np.percentile(z_meters, 1.0), 0.3, max_cap - 1.0))
        far_m = float(np.clip(np.percentile(z_meters, 99.0), near_m + 1.0, max_cap))
        # Encode exact inverse depth (1/Z) into white=near (255), black=far (0)
        # Matches Xiaoke WebGL shader 1:1 with centimeter precision in near/mid range!
        inv_near = 1.0 / near_m
        inv_far = 1.0 / far_m
        inv_z = 1.0 / np.clip(z_meters, near_m, far_m)
        norm = np.clip((inv_z - inv_far) / max(1e-6, inv_near - inv_far), 0.0, 1.0)
    else:
        # Relative model outputs affine-invariant disparity d ~ a/Z + b (larger = closer -> white = near).
        # Preserve the projective ratio hi / lo in (near_m, far_m) so frontend 1/Z decoding stays linear
        # even when no infinity sky is visible (avoids curved ground plane distortion!).
        disp_pos = np.maximum(depth_np, 0.0)
        lo = float(np.percentile(disp_pos, 0.5))
        hi = float(np.percentile(disp_pos, 99.5))
        if hi - lo < 1e-6:
            lo = float(disp_pos.min())
            hi = float(disp_pos.max())
        norm = np.clip((disp_pos - lo) / max(1e-6, hi - lo), 0.0, 1.0)
        near_m = 1.0
        # Match Z_far / Z_near to the actual disparity ratio hi / lo (clamped to a physically sane range)
        eff_lo = max(lo, hi * 0.025, 1e-4)
        far_ratio = float(np.clip(hi / eff_lo, 2.5, 45.0))
        far_m = near_m * far_ratio

    gray_u8 = (norm * 255.0).round().astype(np.uint8)
    out_img = Image.fromarray(gray_u8, mode="L")
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return {
        "image": out_img,
        "elapsed_ms": elapsed_ms,
        "model_key": key,
        "is_metric": is_metric,
        "near_m": round(near_m, 3),
        "far_m": round(far_m, 3),
        "white_is_near": True,
        "clipped_far": clipped_far,
    }


WEB_UI_HTML = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>南小科 · 本地 RTX 深度图直出服务</title>
<style>
  body { font-family: "Segoe UI", "Microsoft YaHei", sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 28px; }
  .box { max-width: 920px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 20px 24px; }
  h1 { margin: 0 0 6px; font-size: 20px; color: #38bdf8; }
  p { margin: 0 0 14px; color: #94a3b8; font-size: 13px; }
  .row { display: flex; gap: 10px; align-items: center; margin-bottom: 14px; }
  select { background: #0f172a; color: #e2e8f0; border: 1px solid #475569; border-radius: 8px; padding: 6px 10px; font-size: 13px; }
  .drop { border: 2px dashed #475569; border-radius: 12px; padding: 24px; text-align: center; cursor: pointer; transition: 0.15s; background: #0f172a; }
  .drop:hover { border-color: #38bdf8; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin-top: 16px; }
  .card { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 10px; text-align: center; }
  img { max-width: 100%; max-height: 420px; border-radius: 6px; display: block; margin: 8px auto 0; }
  .btn { background: #0891b2; color: #fff; border: none; border-radius: 8px; padding: 8px 16px; font-weight: 600; cursor: pointer; margin-top: 12px; text-decoration: none; display: inline-block; }
  .meta { font-size: 12px; color: #34d399; margin-top: 10px; }
</style>
</head>
<body>
<div class="box">
  <h1>南小科 · 本地 Depth-Anything-V2 (含 Metric 真实米制) 深度服务</h1>
  <p>接口地址：<code>http://127.0.0.1:__PORT__/predict_depth</code>（支持溶 v3.1 一键生成深度图并自动免拉线定透视）。</p>
  <div class="row">
    <label>深度模型：</label>
    <select id="modelSel">
      <option value="base">Base — 高速相对深度 (0.16s · 默认推荐)</option>
      <option value="metric-outdoor">Metric Outdoor — 室外真实米制深度 (校园/广场/竹林/山地)</option>
      <option value="metric-indoor">Metric Indoor — 室内真实米制深度 (楼道/教室)</option>
      <option value="large">Large — 高精度细节相对深度 (细树枝/栏杆)</option>
    </select>
  </div>
  <div class="drop" id="drop">点击选择或拖拽实拍照片到这里（JPG / PNG / WebP）</div>
  <input type="file" id="file" accept="image/*" hidden />
  <div class="meta" id="status"></div>
  <div class="grid" id="grid" style="display:none">
    <div class="card"><div>原图</div><img id="srcImg" /></div>
    <div class="card"><div>深度图（白近黑远）</div><img id="outImg" /><a id="dlBtn" class="btn" download="depth_map.png">下载灰度深度图 PNG</a></div>
  </div>
</div>
<script>
  const drop = document.getElementById('drop');
  const fileIn = document.getElementById('file');
  const modelSel = document.getElementById('modelSel');
  const statusEl = document.getElementById('status');
  const grid = document.getElementById('grid');
  const srcImg = document.getElementById('srcImg');
  const outImg = document.getElementById('outImg');
  const dlBtn = document.getElementById('dlBtn');

  drop.onclick = () => fileIn.click();
  drop.ondragover = e => { e.preventDefault(); drop.style.borderColor = '#38bdf8'; };
  drop.ondragleave = () => { drop.style.borderColor = '#475569'; };
  drop.ondrop = e => { e.preventDefault(); drop.style.borderColor = '#475569'; if (e.dataTransfer.files[0]) run(e.dataTransfer.files[0]); };
  fileIn.onchange = () => { if (fileIn.files[0]) run(fileIn.files[0]); };

  async function run(file) {
    const reader = new FileReader();
    reader.onload = async () => {
      const dataUrl = reader.result;
      srcImg.src = dataUrl;
      grid.style.display = 'grid';
      statusEl.textContent = 'RTX 显卡正在计算深度图（首次切换新模型会自动缓存权重）...';
      const resp = await fetch('/predict_depth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageDataUrl: dataUrl, model: modelSel.value })
      });
      if (!resp.ok) { statusEl.textContent = '推理失败: ' + await resp.text(); return; }
      const ms = resp.headers.get('X-Infer-Ms') || '?';
      const isM = resp.headers.get('X-Depth-Metric') === 'true';
      const nearM = resp.headers.get('X-Depth-Near-M') || '1';
      const farM = resp.headers.get('X-Depth-Far-M') || '25';
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      outImg.src = url;
      dlBtn.href = url;
      dlBtn.download = file.name.replace(/\\.[^.]+$/, '') + '_depth.png';
      statusEl.textContent = '完成！耗时 ' + ms + ' ms' + (isM ? (' · Metric真实米制 ' + nearM + 'm ~ ' + farM + 'm') : ' · 相对深度');
    };
    reader.readAsDataURL(file);
  }
</script>
</body>
</html>
"""


class DepthRequestHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print(f"[HTTP] {self.address_string()} - {fmt % args}")

    def _send_cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header(
            "Access-Control-Expose-Headers",
            "X-Infer-Ms, X-Depth-Metric, X-Depth-Near-M, X-Depth-Far-M, X-Depth-White-Is-Near, X-Depth-Model, X-Depth-Clipped",
        )

    def do_OPTIONS(self):
        self.send_response(204)
        self._send_cors()
        self.end_headers()

    def _send_json(self, status_code: int, obj: dict):
        payload = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self._send_cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        parsed = urlparse(self.path)
        pathname = parsed.path

        if pathname == "/health":
            return self._send_json(
                200,
                {
                    "ok": True,
                    "activeModel": _loaded_key or DEFAULT_MODEL_KEY,
                    "availableModels": list(MODEL_PRESETS.keys()),
                    "sfmAvailable": _SFM_AVAILABLE,
                    "pycolmapVersion": _PYCOLMAP_VERSION,
                    "device": DEVICE,
                    "gpu": torch.cuda.get_device_name(0) if DEVICE == "cuda" else None,
                    "dtype": str(DTYPE),
                },
            )

        if pathname.startswith("/sfm/jobs/"):
            job_id = pathname[len("/sfm/jobs/") :].strip("/")
            if not job_id or "/" in job_id or ".." in job_id:
                return self._send_json(400, {"error": "Invalid jobId"})
            job_dir = SFM_TEMP_ROOT / job_id
            status_file = job_dir / "status.json"
            if not status_file.is_file():
                return self._send_json(404, {"error": f"SfM 任务不存在: {job_id}"})
            try:
                st = json.loads(status_file.read_text(encoding="utf-8"))
            except Exception:
                st = {"status": "running", "stage": "busy", "progress": 5, "message": "正在更新状态..."}

            # Detect unexpected subprocess crash before status.json could be updated
            with _SFM_LOCK:
                entry = _SFM_PROCS.get(job_id)
                if entry is not None:
                    proc, _ = entry
                    rc = proc.poll()
                    if rc is not None:
                        _SFM_PROCS.pop(job_id, None)
                        if st.get("status") == "running" and rc != 0:
                            st = {
                                "status": "error",
                                "stage": "error",
                                "progress": 0,
                                "message": f"COLMAP 子进程异常退出 (code={rc})",
                                "error": f"Subprocess exited with code {rc}",
                            }

            result = None
            if st.get("status") == "done":
                res_file = job_dir / "result.json"
                if res_file.is_file():
                    result = json.loads(res_file.read_text(encoding="utf-8"))
            return self._send_json(
                200,
                {
                    "jobId": job_id,
                    "status": st.get("status", "running"),
                    "stage": st.get("stage", ""),
                    "progress": st.get("progress", 0),
                    "message": st.get("message", ""),
                    "error": st.get("error"),
                    "result": result,
                },
            )

        if pathname == "/" or pathname.startswith("/index"):
            html = WEB_UI_HTML.replace("__PORT__", str(PORT)).encode("utf-8")
            self.send_response(200)
            self._send_cors()
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)
            return

        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        parsed = urlparse(self.path)
        pathname = parsed.path

        # 1. Start isolated COLMAP 3D SfM subprocess job (zero-RAM chunked binary upload!)
        if pathname == "/sfm/jobs":
            if not _SFM_AVAILABLE:
                return self._send_json(503, {"error": "未安装 pycolmap（请运行 pip install pycolmap）"})
            if not SFM_WORKER_SCRIPT.is_file():
                return self._send_json(500, {"error": f"缺少 sfm_worker.py: {SFM_WORKER_SCRIPT}"})
            try:
                qs = parse_qs(parsed.query)
                job_id = f"sfm_{int(time.time() * 1000)}_{os.getpid() % 1000}"
                job_dir = SFM_TEMP_ROOT / job_id
                job_dir.mkdir(parents=True, exist_ok=True)
                video_dst = job_dir / "input.mp4"

                content_length = int(self.headers.get("Content-Length", "0"))
                if content_length <= 0:
                    shutil.rmtree(job_dir, ignore_errors=True)
                    return self._send_json(400, {"error": "空视频上传流"})

                # Stream binary video to ASCII temp dir in 1MB chunks (zero memory blowup on 4K video!)
                remaining = content_length
                with open(video_dst, "wb") as wf:
                    while remaining > 0:
                        chunk = self.rfile.read(min(1024 * 1024, remaining))
                        if not chunk:
                            break
                        wf.write(chunk)
                        remaining -= len(chunk)

                params = {
                    "fps": float((qs.get("fps") or ["30"])[0]),
                    "durationSec": float((qs.get("durationSec") or ["0"])[0]),
                    "focal35mm": float((qs.get("focal35mm") or ["22"])[0]),
                    "cameraHeight": float((qs.get("cameraHeight") or ["1.5"])[0]),
                    "cameraModel": (qs.get("cameraModel") or ["SIMPLE_PINHOLE"])[0],
                    "videoName": (qs.get("videoName") or ["video.mp4"])[0],
                }
                (job_dir / "params.json").write_text(json.dumps(params, ensure_ascii=False), encoding="utf-8")
                (job_dir / "status.json").write_text(
                    json.dumps(
                        {
                            "status": "running",
                            "stage": "init",
                            "progress": 2,
                            "message": "已接收视频，正在启动独立 COLMAP 3D 反求进程...",
                            "error": None,
                        },
                        ensure_ascii=False,
                    ),
                    encoding="utf-8",
                )

                proc = subprocess.Popen(
                    [sys.executable, str(SFM_WORKER_SCRIPT), "--job-dir", str(job_dir)],
                    cwd=str(job_dir),
                )
                with _SFM_LOCK:
                    _SFM_PROCS[job_id] = (proc, job_dir)
                print(f"[SfM] Started subprocess job {job_id} ({content_length // (1024 * 1024)} MB) in {job_dir}")
                return self._send_json(200, {"ok": True, "jobId": job_id})
            except Exception as exc:
                print(f"[SfM ERROR] {exc}", file=sys.stderr)
                return self._send_json(500, {"error": str(exc)})

        # 2. Cancel running COLMAP subprocess immediately
        if pathname.startswith("/sfm/jobs/") and pathname.endswith("/cancel"):
            job_id = pathname[len("/sfm/jobs/") : -len("/cancel")].strip("/")
            killed = False
            with _SFM_LOCK:
                entry = _SFM_PROCS.pop(job_id, None)
            if entry is not None:
                proc, job_dir = entry
                try:
                    proc.terminate()
                    try:
                        proc.wait(timeout=2.0)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                    killed = True
                except Exception:
                    pass
                try:
                    (job_dir / "status.json").write_text(
                        json.dumps({"status": "cancelled", "stage": "cancelled", "progress": 0, "message": "已取消 3D 反求"}),
                        encoding="utf-8",
                    )
                    shutil.rmtree(job_dir, ignore_errors=True)
                except Exception:
                    pass
            return self._send_json(200, {"ok": True, "cancelled": killed})

        if pathname != "/predict_depth":
            self.send_response(404)
            self.end_headers()
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            ctype = (self.headers.get("Content-Type") or "").lower()
            req_model = None

            if "application/json" in ctype:
                data = json.loads(raw.decode("utf-8"))
                req_model = data.get("model")
                b64 = data.get("imageBase64") or data.get("imageDataUrl") or ""
                if "," in b64:
                    b64 = b64.split(",", 1)[1]
                img_bytes = base64.b64decode(b64)
            else:
                img_bytes = raw

            pil_img = Image.open(io.BytesIO(img_bytes))
            res = predict_depth_pil(pil_img, model_key=req_model)
            depth_img = res["image"]

            buf = io.BytesIO()
            depth_img.save(buf, format="PNG", compress_level=3)
            png_bytes = buf.getvalue()

            print(
                f"[DepthService] [{res['model_key']}] {pil_img.size[0]}x{pil_img.size[1]} "
                f"metric={res['is_metric']} ({res['near_m']}m~{res['far_m']}m) "
                f"-> {len(png_bytes) // 1024} KB in {res['elapsed_ms']:.1f} ms"
            )

            self.send_response(200)
            self._send_cors()
            self.send_header("Content-Type", "image/png")
            self.send_header("X-Infer-Ms", f"{res['elapsed_ms']:.1f}")
            self.send_header("X-Depth-Model", str(res["model_key"]))
            self.send_header("X-Depth-Metric", "true" if res["is_metric"] else "false")
            self.send_header("X-Depth-Near-M", str(res["near_m"]))
            self.send_header("X-Depth-Far-M", str(res["far_m"]))
            self.send_header("X-Depth-White-Is-Near", "true")
            self.send_header("X-Depth-Clipped", "true" if res.get("clipped_far") else "false")
            self.send_header("Content-Length", str(len(png_bytes)))
            self.end_headers()
            self.wfile.write(png_bytes)
        except Exception as exc:
            err = json.dumps({"error": str(exc)}).encode("utf-8")
            print(f"[DepthService ERROR] {exc}", file=sys.stderr)
            self.send_response(500)
            self._send_cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(err)))
            self.end_headers()
            self.wfile.write(err)


def run_cli_batch(target_path: str, model_key: str | None = None):
    p = Path(target_path)
    files = (
        [p]
        if p.is_file()
        else sorted(
            f for f in p.iterdir() if f.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}
        )
    )
    load_model(model_key)
    for f in files:
        img = Image.open(f)
        res = predict_depth_pil(img, model_key=model_key)
        out_path = f.with_name(f"{f.stem}_depth.png")
        res["image"].save(out_path)
        print(f"Saved: {out_path} ({res['elapsed_ms']:.1f} ms, metric={res['is_metric']})")


def main():
    if len(sys.argv) >= 3 and sys.argv[1] == "--input":
        mkey = sys.argv[4] if len(sys.argv) >= 5 and sys.argv[3] == "--model" else None
        run_cli_batch(sys.argv[2], mkey)
        return

    load_model(DEFAULT_MODEL_KEY)
    server = ThreadingHTTPServer(("127.0.0.1", PORT), DepthRequestHandler)
    print("==========================================================")
    print(f"  Xiaoke Local Depth-Anything-V2 Server ({DEFAULT_MODEL_KEY.upper()})")
    print(f"  Supports: base / large / metric-outdoor / metric-indoor")
    print(f"  Web UI : http://127.0.0.1:{PORT}/")
    print(f"  API    : http://127.0.0.1:{PORT}/predict_depth")
    print("  Keep this window open while using v3.1 AI Depth feature.")
    print("==========================================================")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[DepthService] Shutting down.")
        server.server_close()


if __name__ == "__main__":
    main()
