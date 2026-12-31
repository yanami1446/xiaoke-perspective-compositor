import React, { useEffect, useRef } from 'react';

interface LightBallWidgetProps {
  azimuthDeg: number;
  elevationDeg: number;
  skyColor: string;
  groundColor: string;
  shadowTintColor: string;
  haloColor: string;
  /** 'key' = main light with floor shadow bar; 'fill' = secondary face/fill light with cyan accent */
  variant?: 'key' | 'fill';
  /** Optional light intensity preview multiplier (0..2) */
  intensity?: number;
  onChange: (azimuthDeg: number, elevationDeg: number) => void;
}

/**
 * Interactive 3D Light Sphere + Top-Down Shadow Compass:
 * Lets the user visually drag the light around the character in 3D space!
 * - Left / Right / Upper / Lower / Front / Backlight are immediately visible on the shaded 3D sphere.
 * - Right side shows a live top-down radar of Camera -> Character -> Sun & Ground Cast Shadow direction.
 *
 * Coordinate convention (matching Three.js world space where camera looks down -Z, +X right, +Y up, +Z toward camera):
 *   Lx = cos(el) * sin(az)  -> +X = viewer's RIGHT
 *   Ly = sin(el)            -> +Y = UP (overhead)
 *   Lz = cos(el) * cos(az)  -> +Z = FRONT (from camera side), -Z = BACKLIGHT (behind character)
 */
export function LightBallWidget({
  azimuthDeg,
  elevationDeg,
  skyColor,
  groundColor,
  shadowTintColor,
  haloColor,
  variant = 'key',
  intensity = 1.0,
  onChange,
}: LightBallWidgetProps) {
  const isFill = variant === 'fill';
  const sphereCanvasRef = useRef<HTMLCanvasElement>(null);
  const radarCanvasRef = useRef<HTMLCanvasElement>(null);

  const azRad = (azimuthDeg * Math.PI) / 180;
  const elRad = (elevationDeg * Math.PI) / 180;
  const lx = Math.cos(elRad) * Math.sin(azRad);
  const ly = Math.sin(elRad);
  const lz = Math.cos(elRad) * Math.cos(azRad);
  const isFront = lz >= 0;

  // Render real-time shaded 3D preview sphere (exact match to how the character is lit!)
  useEffect(() => {
    const canvas = sphereCanvasRef.current;
    if (!canvas) return;
    const size = 126;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const img = ctx.createImageData(size, size);
    const data = img.data;

    const parseHex = (hex: string): [number, number, number] => {
      const c = hex.replace('#', '');
      if (c.length !== 6) return [220, 230, 240];
      return [
        parseInt(c.slice(0, 2), 16),
        parseInt(c.slice(2, 4), 16),
        parseInt(c.slice(4, 6), 16),
      ];
    };

    const sky = parseHex(skyColor);
    const gnd = parseHex(groundColor);
    const sh = parseHex(shadowTintColor);
    const rim = parseHex(haloColor);

    const cx = size / 2;
    const cy = size / 2;
    const R = size * 0.43;

    for (let py = 0; py < size; py++) {
      for (let px = 0; px < size; px++) {
        const nx = (px - cx) / R;
        const ny = (cy - py) / R;
        const r2 = nx * nx + ny * ny;
        const idx = (py * size + px) * 4;
        if (r2 > 1.0) {
          data[idx + 3] = 0;
          continue;
        }
        const nz = Math.sqrt(Math.max(0, 1 - r2));
        const ndotl = nx * lx + ny * ly + nz * lz;
        const diffuse = Math.max(0, Math.min(1, (ndotl + 0.25) / 1.25));

        // Hemisphere ambient base (top sky + bottom ground bounce)
        const hT = Math.max(0, Math.min(1, ny * 0.5 + 0.5));
        const ambR = gnd[0] * (1 - hT) + sky[0] * hT;
        const ambG = gnd[1] * (1 - hT) + sky[1] * hT;
        const ambB = gnd[2] * (1 - hT) + sky[2] * hT;

        const intGain = Math.max(0.15, Math.min(1.6, intensity));
        // Shadow side shifts smoothly to shadowTintColor; lit side warms cleanly with skyColor & intensity
        const litBaseR = sky[0] * 0.6 + 102;
        const litBaseG = sky[1] * 0.6 + 100;
        const litBaseB = sky[2] * 0.6 + 96;
        const litR = (sh[0] * 0.65 + 45) * (1 - diffuse) + Math.min(255, litBaseR * (0.55 + 0.45 * intGain)) * diffuse;
        const litG = (sh[1] * 0.65 + 48) * (1 - diffuse) + Math.min(255, litBaseG * (0.55 + 0.45 * intGain)) * diffuse;
        const litB = (sh[2] * 0.65 + 55) * (1 - diffuse) + Math.min(255, litBaseB * (0.55 + 0.45 * intGain)) * diffuse;

        // Specular highlight when front/side lit
        const hx = lx;
        const hy = ly;
        const hz = lz + 1;
        const hLen = Math.hypot(hx, hy, hz) || 1;
        const spec =
          Math.pow(Math.max(0, (nx * hx + ny * hy + nz * hz) / hLen), 24) * 0.52 * Math.min(1.3, intGain);

        // Backlight rim glow around silhouette edges
        const fresnel = Math.pow(1 - nz, 2.2);
        const backBoost = lz < 0 ? 0.55 - lz * 0.55 : 0.28;
        const rimAmt = fresnel * backBoost * Math.max(0.15, (nx * lx + ny * ly) * 0.5 + 0.65);

        const rr = Math.min(255, (litR * 0.72 + ambR * 0.28) + spec * 255 + rim[0] * rimAmt);
        const gg = Math.min(255, (litG * 0.72 + ambG * 0.28) + spec * 252 + rim[1] * rimAmt);
        const bb = Math.min(255, (litB * 0.72 + ambB * 0.28) + spec * 245 + rim[2] * rimAmt);

        // Anti-aliased edge
        const edgeAA = r2 > 0.94 ? Math.max(0, (1 - Math.sqrt(r2)) / 0.03) : 1;
        data[idx] = rr;
        data[idx + 1] = gg;
        data[idx + 2] = bb;
        data[idx + 3] = Math.round(255 * Math.min(1, edgeAA));
      }
    }

    ctx.clearRect(0, 0, size, size);
    ctx.putImageData(img, 0, 0);

    // Draw subtle equator & meridian wireframe lines for 3D orientation readability
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - R, cy);
    ctx.lineTo(cx + R, cy);
    ctx.moveTo(cx, cy - R);
    ctx.lineTo(cx, cy + R);
    ctx.stroke();

    // Draw Sun / Fill Light marker on the 3D sphere projection
    const sx = cx + lx * R;
    const sy = cy - ly * R;
    const dotMain = isFill ? '#38bdf8' : '#fbbf24';
    const dotBack = isFill ? 'rgba(56, 189, 248, 0.38)' : 'rgba(251, 191, 36, 0.35)';
    const dotStrokeBack = isFill ? '#0284c7' : '#f59e0b';

    ctx.beginPath();
    ctx.arc(sx, sy, isFront ? 7.5 : 6.5, 0, Math.PI * 2);
    ctx.fillStyle = isFront ? dotMain : dotBack;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = isFront ? '#ffffff' : dotStrokeBack;
    if (!isFront) ctx.setLineDash([2, 2]);
    ctx.stroke();
    ctx.restore();
  }, [lx, ly, lz, isFront, isFill, intensity, skyColor, groundColor, shadowTintColor, haloColor]);

  // Render Top-Down Radar Compass (shows Camera at bottom, Character at center, Sun & Shadow!)
  useEffect(() => {
    const canvas = radarCanvasRef.current;
    if (!canvas) return;
    const size = 126;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const cx = size / 2;
    const cy = size / 2;
    const R = size * 0.41;

    ctx.clearRect(0, 0, size, size);

    // Concentric elevation rings (outer = low horizon 15°, inner = overhead 80°)
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 1;
    for (const frac of [1.0, 0.66, 0.33]) {
      ctx.beginPath();
      ctx.arc(cx, cy, R * frac, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(cx - R, cy);
    ctx.lineTo(cx + R, cy);
    ctx.moveTo(cx, cy - R);
    ctx.lineTo(cx, cy + R);
    ctx.stroke();

    // Labels: Back / Front(Camera) / Left / Right
    ctx.fillStyle = '#64748b';
    ctx.font = '600 9.5px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('背光(后)', cx, 10);
    ctx.fillText('镜头(前)', cx, size - 3);
    ctx.textAlign = 'left';
    ctx.fillText('左', 2, cy + 3);
    ctx.textAlign = 'right';
    ctx.fillText('右', size - 2, cy + 3);

    // Sun position on top-down radar:
    // +X = right, +Z = bottom (camera side), -Z = top (behind character)
    // Radius = cos(elevation) * R
    const sunX = cx + lx * R;
    const sunY = cy + lz * R;

    // Ground shadow cast direction is OPPOSITE to (lx, lz) (only for main light when above ground)
    if (!isFill && elevationDeg > 4) {
      const shScale = Math.min(1.0, 0.42 / Math.max(0.25, Math.tan(elRad)));
      const shX = cx - Math.sin(azRad) * R * shScale;
      const shY = cy - Math.cos(azRad) * R * shScale;

      ctx.strokeStyle = 'rgba(30, 41, 59, 0.65)';
      ctx.lineWidth = 4;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(shX, shY);
      ctx.stroke();
    }

    // Draw light ray from Light to Character
    ctx.strokeStyle = isFill ? 'rgba(56, 189, 248, 0.72)' : 'rgba(245, 158, 11, 0.65)';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(sunX, sunY);
    ctx.lineTo(cx, cy);
    ctx.stroke();
    ctx.setLineDash([]);

    // Character center dot
    ctx.fillStyle = '#0891b2';
    ctx.beginPath();
    ctx.arc(cx, cy, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Draggable Light dot
    ctx.fillStyle = isFill
      ? elevationDeg >= 0
        ? '#0ea5e9'
        : '#a855f7'
      : elevationDeg >= 0
      ? '#f59e0b'
      : '#fb7185';
    ctx.beginPath();
    ctx.arc(sunX, sunY, 6.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.stroke();
  }, [azRad, elRad, lx, lz, elevationDeg, isFill]);

  // Drag anywhere on the FULL 3D Sphere (-82° to +82° elevation, keeping Front/Back hemisphere)!
  const handleSpherePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = sphereCanvasRef.current;
    if (!canvas) return;
    const hemiSign = isFront ? 1 : -1;

    const updateFromEvent = (ev: PointerEvent | React.PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      const R = rect.width * 0.43;
      let nx = (ev.clientX - (rect.left + rect.width / 2)) / R;
      let ny = (rect.top + rect.height / 2 - ev.clientY) / R;
      const len = Math.hypot(nx, ny);
      if (len > 0.992) {
        nx = (nx / len) * 0.992;
        ny = (ny / len) * 0.992;
      }
      const maxY = Math.sin((82 * Math.PI) / 180);
      ny = Math.max(-maxY, Math.min(maxY, ny));
      const maxX = Math.sqrt(Math.max(0.001, 1 - ny * ny));
      nx = Math.max(-maxX, Math.min(maxX, nx));
      const nz = hemiSign * Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));

      const nextAz = Math.round((Math.atan2(nx, nz) * 180) / Math.PI);
      const nextEl = Math.round((Math.asin(ny) * 180) / Math.PI);
      onChange(nextAz, Math.max(-82, Math.min(82, nextEl)));
    };

    updateFromEvent(e);
    const onMove = (ev: PointerEvent) => updateFromEvent(ev);
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Drag on Top-Down Radar -> sets full 360° Azimuth AND Elevation magnitude (preserving upper/lower sign)!
  const handleRadarPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = radarCanvasRef.current;
    if (!canvas) return;
    const elSign = elevationDeg < 0 ? -1 : 1;

    const updateFromEvent = (ev: PointerEvent | React.PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      const R = rect.width * 0.41;
      const dx = (ev.clientX - (rect.left + rect.width / 2)) / R;
      const dz = (ev.clientY - (rect.top + rect.height / 2)) / R;
      const dist = Math.min(0.99, Math.hypot(dx, dz));
      const magEl = Math.round(
        Math.max(4, Math.min(82, (Math.acos(Math.max(0.14, dist)) * 180) / Math.PI))
      );
      const nextAz = Math.round((Math.atan2(dx, dz) * 180) / Math.PI);
      onChange(nextAz, elSign * magEl);
    };

    updateFromEvent(e);
    const onMove = (ev: PointerEvent) => updateFromEvent(ev);
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const describeDirection = () => {
    const fb = lz > 0.25 ? '前' : lz < -0.25 ? '背' : '正侧';
    const lr = lx > 0.22 ? '右' : lx < -0.22 ? '左' : '中';
    const ud =
      elevationDeg >= 62
        ? '顶光'
        : elevationDeg >= 20
        ? '斜上'
        : elevationDeg >= -12
        ? '平射'
        : '下打光';
    return `${fb}${lr} · ${ud}`;
  };

  return (
    <div className="light-ball-panel">
      <div className="light-ball-grid">
        <div className="light-ball-col">
          <canvas
            ref={sphereCanvasRef}
            width={126}
            height={126}
            className="light-ball-canvas"
            onPointerDown={handleSpherePointerDown}
            title="拖拽 3D 光球上的太阳点，直接控制受光面（左右/高低）"
          />
          <div className="light-ball-caption">{isFill ? '3D 副光球 (拖补光)' : '3D 受光球 (拖太阳)'}</div>
        </div>
        <div className="light-ball-col">
          <canvas
            ref={radarCanvasRef}
            width={126}
            height={126}
            className="light-ball-canvas"
            onPointerDown={handleRadarPointerDown}
            title={
              isFill
                ? '俯视 360° 副光罗盘：自由设定面部补光方向'
                : '俯视 360° 光向罗盘：外圈低斜光、内圈顶灯，深色短线为地面阴影方向'
            }
          />
          <div className="light-ball-caption">{isFill ? '360° 副光罗盘' : '360° 俯视罗盘/影向'}</div>
        </div>
      </div>

      <div className="light-ball-footer">
        <span className="light-dir-tag">
          {describeDirection()} ({azimuthDeg}° / 仰{elevationDeg}°)
        </span>
        <div style={{ display: 'flex', gap: 4 }}>
          <button
            className={`chip ${isFront ? 'active' : ''}`}
            onClick={() => {
              if (!isFront) {
                const flipped = azimuthDeg >= 0 ? 180 - azimuthDeg : -180 - azimuthDeg;
                onChange(Math.round(flipped), elevationDeg);
              }
            }}
          >
            前侧光
          </button>
          <button
            className={`chip ${!isFront ? 'active' : ''}`}
            onClick={() => {
              if (isFront) {
                const flipped = azimuthDeg >= 0 ? 180 - azimuthDeg : -180 - azimuthDeg;
                onChange(Math.round(flipped), elevationDeg);
              }
            }}
          >
            背逆光
          </button>
        </div>
      </div>
    </div>
  );
}
