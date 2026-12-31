import type { CalibrationState } from '../types';

/**
 * Generates a built-in synthetic 1-point corridor or 2-point plaza calibration test image
 * using exact perspective projection so the user can test & verify calibration immediately on first launch!
 */
export function createBuiltInCorridorScene(): {
  dataUrl: string;
  width: number;
  height: number;
  presetCalibration: Partial<CalibrationState>;
} {
  const width = 1600;
  const height = 900;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;

  // Exact pinhole camera: f35 = 24mm, camHeight = 1.50m, pitch = -3 deg, roll = 0
  const fPx = (24 / 36) * width;
  const camH = 1.5;
  const pitch = (-3 * Math.PI) / 180;
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);

  const project = (x: number, y: number, z: number): [number, number] | null => {
    // Camera at (0, camH, 0) looking down -Z with pitch
    const rx = x;
    const ry = y - camH;
    const rz = z;
    // Rotate world->cam by -pitch around X:
    const cx = rx;
    const cy = ry * cp - rz * sp;
    const cz = ry * sp + rz * cp;
    if (cz >= -0.05) return null;
    const sx = width / 2 + (fPx * cx) / -cz;
    const sy = height / 2 - (fPx * cy) / -cz;
    return [sx, sy];
  };

  const poly = (pts: [number, number, number][], fill: string, stroke?: string, lw = 1) => {
    const projected = pts.map((p) => project(p[0], p[1], p[2]));
    if (projected.some((p) => !p)) return;
    ctx.beginPath();
    projected.forEach((p, idx) => {
      if (idx === 0) ctx.moveTo(p![0], p![1]);
      else ctx.lineTo(p![0], p![1]);
    });
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lw;
      ctx.stroke();
    }
  };

  const corridorW = 2.8; // -1.4 to +1.4
  const ceilingH = 3.0;
  const farZ = -22;
  const nearZ = -0.3;

  // Base background
  ctx.fillStyle = '#dce5ec';
  ctx.fillRect(0, 0, width, height);

  // Far end wall
  poly(
    [
      [-corridorW / 2, 0, farZ],
      [corridorW / 2, 0, farZ],
      [corridorW / 2, ceilingH, farZ],
      [-corridorW / 2, ceilingH, farZ],
    ],
    '#cfdbe6'
  );
  // Far bright campus window
  poly(
    [
      [-0.85, 0.9, farZ + 0.01],
      [0.85, 0.9, farZ + 0.01],
      [0.85, 2.55, farZ + 0.01],
      [-0.85, 2.55, farZ + 0.01],
    ],
    '#eef7ff',
    '#7c94aa',
    3
  );

  // Floor base
  poly(
    [
      [-corridorW / 2, 0, nearZ],
      [corridorW / 2, 0, nearZ],
      [corridorW / 2, 0, farZ],
      [-corridorW / 2, 0, farZ],
    ],
    '#e4e9ee'
  );

  // Floor tiles (0.7m x 1.0m)
  for (let zi = 1; zi <= 21; zi++) {
    const z0 = -zi;
    const z1 = -(zi + 1);
    for (let xi = -2; xi < 2; xi++) {
      const x0 = xi * 0.7;
      const x1 = (xi + 1) * 0.7;
      const isAlt = (zi + xi) % 2 === 0;
      poly(
        [
          [x0, 0, z0],
          [x1, 0, z0],
          [x1, 0, z1],
          [x0, 0, z1],
        ],
        isAlt ? '#e7edf2' : '#d8e1e9',
        '#b8c5d2',
        1
      );
    }
  }

  // Ceiling
  poly(
    [
      [-corridorW / 2, ceilingH, nearZ],
      [corridorW / 2, ceilingH, nearZ],
      [corridorW / 2, ceilingH, farZ],
      [-corridorW / 2, ceilingH, farZ],
    ],
    '#edf2f6'
  );

  // Ceiling lights
  for (let zi = 2; zi <= 18; zi += 3) {
    poly(
      [
        [-0.35, ceilingH - 0.01, -zi],
        [0.35, ceilingH - 0.01, -zi],
        [0.35, ceilingH - 0.01, -(zi + 1.1)],
        [-0.35, ceilingH - 0.01, -(zi + 1.1)],
      ],
      '#ffffff',
      '#b7c7d6',
      1.5
    );
  }

  // Left & Right walls
  poly(
    [
      [-corridorW / 2, 0, nearZ],
      [-corridorW / 2, ceilingH, nearZ],
      [-corridorW / 2, ceilingH, farZ],
      [-corridorW / 2, 0, farZ],
    ],
    '#f2f6f9',
    '#9db0c2',
    2
  );
  poly(
    [
      [corridorW / 2, 0, nearZ],
      [corridorW / 2, ceilingH, nearZ],
      [corridorW / 2, ceilingH, farZ],
      [corridorW / 2, 0, farZ],
    ],
    '#e9eff5',
    '#9db0c2',
    2
  );

  // Skirting boards (baseboards)
  poly(
    [
      [-corridorW / 2 + 0.005, 0, nearZ],
      [-corridorW / 2 + 0.005, 0.14, nearZ],
      [-corridorW / 2 + 0.005, 0.14, farZ],
      [-corridorW / 2 + 0.005, 0, farZ],
    ],
    '#7d92a6'
  );
  poly(
    [
      [corridorW / 2 - 0.005, 0, nearZ],
      [corridorW / 2 - 0.005, 0.14, nearZ],
      [corridorW / 2 - 0.005, 0.14, farZ],
      [corridorW / 2 - 0.005, 0, farZ],
    ],
    '#7d92a6'
  );

  // Doors on left wall (2.10m tall, 1.0m wide) at z = -5.5 and z = -12
  for (const dz of [-5.5, -12]) {
    poly(
      [
        [-corridorW / 2 + 0.01, 0, dz],
        [-corridorW / 2 + 0.01, 2.1, dz],
        [-corridorW / 2 + 0.01, 2.1, dz - 1.0],
        [-corridorW / 2 + 0.01, 0, dz - 1.0],
      ],
      '#bfd4e3',
      '#58758e',
      2.5
    );
  }
  // Door on right wall (2.10m tall) at z = -7.5
  poly(
    [
      [corridorW / 2 - 0.01, 0, -7.5],
      [corridorW / 2 - 0.01, 2.1, -7.5],
      [corridorW / 2 - 0.01, 2.1, -8.5],
      [corridorW / 2 - 0.01, 0, -8.5],
    ],
    '#b8cedf',
    '#58758e',
    2.5
  );

  // Subtle watermark hint at top-left
  ctx.fillStyle = 'rgba(42, 74, 98, 0.55)';
  ctx.font = '600 18px system-ui, sans-serif';
  ctx.fillText('示例楼道空镜 (真实几何: 门高 2.10m / 走廊宽 2.80m / 焦距 24mm / 机位高 1.50m) — 请点击左上角替换你的实拍照片', 24, 34);

  // Compute exact normalized control points for the built-in scene so user immediately sees accurate alignment
  const toNorm = (pt: [number, number] | null) =>
    pt ? { x: pt[0] / width, y: pt[1] / height } : { x: 0.5, y: 0.5 };

  const zLeftA = toNorm(project(-corridorW / 2, 0, -2.5));
  const zLeftB = toNorm(project(-corridorW / 2, 0, -14));
  const zRightA = toNorm(project(corridorW / 2, 0, -2.5));
  const zRightB = toNorm(project(corridorW / 2, 0, -14));

  const doorBase = toNorm(project(-corridorW / 2 + 0.01, 0, -5.5));
  const doorTop = toNorm(project(-corridorW / 2 + 0.01, 2.1, -5.5));

  return {
    dataUrl: canvas.toDataURL('image/png'),
    width,
    height,
    presetCalibration: {
      mode: 'one-point',
      zLines: [
        { a: zLeftA, b: zLeftB },
        { a: zRightA, b: zRightB },
      ],
      focalLength35mm: 24,
      manualRollDeg: 0,
      useRollLine: false,
      scaleMode: 'vertical-ruler',
      verticalRuler: { a: doorBase, b: doorTop },
      verticalRealMeters: 2.1,
      manualCameraHeight: 1.5,
    },
  };
}
