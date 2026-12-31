import * as THREE from 'three';
import {
  createDefaultLayerAdjustments,
  hasCustomCurve,
  isLayerAdjustmentsActive,
} from '../math/layerAdjustments';
import type { LayerColorAdjustments } from '../types';

/**
 * Shared Photoshop-style Layer Color & Tone Adjustment GLSL block
 * (Brightness/Contrast, Levels, Exposure/Offset, Shadows/Highlights,
 *  5-Point Monotone Cubic Curves, Color Balance, Hue/Saturation/Vibrance).
 * 100% WebGL1 + WebGL2 compatible (no dynamic array indexing).
 */
const LAYER_COLOR_ADJ_GLSL = /* glsl */ `
  uniform float uAdjEnabled;
  uniform vec4 uAdjBasic;      // x=brightness(-100..100), y=contrast(-100..100), z=exposureEV, w=offset
  uniform vec3 uAdjLevelsIn;   // x=inBlack(0..1), y=gamma(0.2..3.5), z=inWhite(0..1)
  uniform vec2 uAdjLevelsOut;  // x=outBlack(0..1), y=outWhite(0..1)
  uniform vec4 uAdjTone;       // x=highlights(-100..100), y=shadows(-100..100), z=hueRad, w=saturation(-100..100)
  uniform float uAdjVibrance;  // -100..100
  uniform vec4 uAdjCurve03;    // y at x = [0, 0.25, 0.5, 0.75]
  uniform float uAdjCurve4;    // y at x = 1.0
  uniform float uAdjHasCurve;
  uniform vec3 uAdjBalSh;      // Color Balance Shadows (-1..1)
  uniform vec3 uAdjBalMid;     // Color Balance Midtones (-1..1)
  uniform vec3 uAdjBalHi;      // Color Balance Highlights (-1..1)

  float pchipSlope(float a, float b) {
    return (a * b <= 0.0) ? 0.0 : (2.0 * a * b) / (a + b);
  }

  float evalPchip5(float x, vec4 c03, float c4) {
    float cx = clamp(x, 0.0, 1.0);
    float d0 = (c03.y - c03.x) * 4.0;
    float d1 = (c03.z - c03.y) * 4.0;
    float d2 = (c03.w - c03.z) * 4.0;
    float d3 = (c4 - c03.w) * 4.0;

    float m0 = d0;
    float m1 = pchipSlope(d0, d1);
    float m2 = pchipSlope(d1, d2);
    float m3 = pchipSlope(d2, d3);
    float m4 = d3;

    float yA, yB, mA, mB, u;
    if (cx < 0.25) {
      yA = c03.x; yB = c03.y; mA = m0; mB = m1; u = cx * 4.0;
    } else if (cx < 0.5) {
      yA = c03.y; yB = c03.z; mA = m1; mB = m2; u = (cx - 0.25) * 4.0;
    } else if (cx < 0.75) {
      yA = c03.z; yB = c03.w; mA = m2; mB = m3; u = (cx - 0.5) * 4.0;
    } else {
      yA = c03.w; yB = c4;    mA = m3; mB = m4; u = (cx - 0.75) * 4.0;
    }

    float u2 = u * u;
    float u3 = u2 * u;
    float h00 = 2.0 * u3 - 3.0 * u2 + 1.0;
    float h10 = u3 - 2.0 * u2 + u;
    float h01 = -2.0 * u3 + 3.0 * u2;
    float h11 = u3 - u2;
    return clamp(h00 * yA + h10 * 0.25 * mA + h01 * yB + h11 * 0.25 * mB, 0.0, 1.0);
  }

  vec3 applyLayerColorAdjustments(vec3 col) {
    if (uAdjEnabled < 0.5) return col;
    col = clamp(col, 0.0, 1.0);

    // 1. Photoshop Exposure (EV stops in sRGB space + black Offset)
    if (abs(uAdjBasic.z) > 0.0005) {
      col = clamp(col * pow(2.0, uAdjBasic.z / 2.2), 0.0, 1.0);
    }
    if (abs(uAdjBasic.w) > 0.0005) {
      col = clamp(col + vec3(uAdjBasic.w), 0.0, 1.0);
    }

    // 2. Photoshop Levels (Input Black / Gamma / Input White -> Output Black / Output White)
    float inB = uAdjLevelsIn.x;
    float lvGamma = max(0.1, uAdjLevelsIn.y);
    float inW = max(inB + 0.004, uAdjLevelsIn.z);
    vec3 lv = clamp((col - vec3(inB)) / (inW - inB), 0.0, 1.0);
    if (abs(lvGamma - 1.0) > 0.001) {
      vec3 pw = pow(max(lv, vec3(0.000001)), vec3(1.0 / lvGamma));
      lv = mix(vec3(0.0), pw, step(vec3(0.00001), lv));
    }
    col = clamp(mix(vec3(uAdjLevelsOut.x), vec3(uAdjLevelsOut.y), lv), 0.0, 1.0);

    // 3. Modern Photoshop Brightness & Contrast
    float bNorm = uAdjBasic.x / 100.0;
    if (abs(bNorm) > 0.0005) {
      vec3 bell = 0.28 + 0.52 * (1.0 - abs(col * 2.0 - 1.0));
      col = clamp(col + bNorm * bell, 0.0, 1.0);
    }
    float cNorm = uAdjBasic.y / 100.0;
    if (cNorm > 0.0005) {
      vec3 sc = col * col * (3.0 - 2.0 * col);
      vec3 lin = clamp((col - 0.5) * (1.0 + cNorm * 1.45) + 0.5, 0.0, 1.0);
      col = mix(col, mix(sc, lin, 0.35), clamp(cNorm * 1.15, 0.0, 1.0));
    } else if (cNorm < -0.0005) {
      col = mix(col, vec3(0.5), clamp(-cNorm * 0.68, 0.0, 0.85));
    }

    // 4. Shadows & Highlights Sculpting (hue-preserving luma scaling)
    float hiA = uAdjTone.x / 100.0;
    float shA = uAdjTone.y / 100.0;
    if (abs(hiA) > 0.0005 || abs(shA) > 0.0005) {
      float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
      float hiW = smoothstep(0.35, 1.0, l);
      hiW = hiW * hiW;
      float shW = 1.0 - smoothstep(0.0, 0.65, l);
      shW = shW * shW;
      float d = hiA * 0.38 * hiW + shA * 0.42 * shW;
      float targetL = clamp(l + d, 0.0, 1.0);
      float ratio = l > 0.002 ? targetL / l : 1.0;
      col = clamp(mix(col + vec3(d), col * ratio, smoothstep(0.0, 0.12, l)), 0.0, 1.0);
    }

    // 5. 5-Point Monotone Cubic RGB Tone Curve
    if (uAdjHasCurve > 0.5) {
      col = vec3(
        evalPchip5(col.r, uAdjCurve03, uAdjCurve4),
        evalPchip5(col.g, uAdjCurve03, uAdjCurve4),
        evalPchip5(col.b, uAdjCurve03, uAdjCurve4)
      );
    }

    // 6. Photoshop Color Balance (Shadows / Midtones / Highlights, preserve luminosity)
    float cbL = dot(col, vec3(0.2126, 0.7152, 0.0722));
    float shM = clamp(1.0 - cbL * 2.0, 0.0, 1.0);
    shM = shM * shM;
    float hiM = clamp(cbL * 2.0 - 1.0, 0.0, 1.0);
    hiM = hiM * hiM;
    float midM = clamp(1.0 - abs(cbL * 2.0 - 1.0), 0.0, 1.0);
    vec3 balRaw = (uAdjBalSh * shM + uAdjBalMid * midM + uAdjBalHi * hiM) * 0.28;
    vec3 balOpp = balRaw - vec3(dot(balRaw, vec3(0.2126, 0.7152, 0.0722)));
    col = clamp(col + balOpp, 0.0, 1.0);

    // 7. Hue / Saturation / Vibrance
    if (abs(uAdjTone.z) > 0.001) {
      float cs = cos(uAdjTone.z);
      float sn = sin(uAdjTone.z);
      vec3 k = vec3(0.57735027);
      col = clamp(col * cs + cross(k, col) * sn + k * dot(k, col) * (1.0 - cs), 0.0, 1.0);
    }
    float satA = uAdjTone.w / 100.0;
    if (abs(satA) > 0.0005) {
      float sl = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = clamp(mix(vec3(sl), col, max(0.0, 1.0 + satA)), 0.0, 1.0);
    }
    float vibA = uAdjVibrance / 100.0;
    if (abs(vibA) > 0.0005) {
      float maxC = max(col.r, max(col.g, col.b));
      float minC = min(col.r, min(col.g, col.b));
      float curSat = maxC - minC;
      float skinDamp = smoothstep(0.02, 0.25, col.r - col.b) * smoothstep(0.3, 0.8, col.r) * 0.35;
      float effVib = vibA * (1.0 - clamp(curSat * 1.35, 0.0, 0.82)) * (1.0 - skinDamp * step(0.0, vibA));
      float vl = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = clamp(mix(vec3(vl), col, max(0.0, 1.0 + effVib)), 0.0, 1.0);
    }

    return clamp(col, 0.0, 1.0);
  }
`;

export function createLayerAdjUniforms(): Record<string, THREE.IUniform> {
  return {
    uAdjEnabled: { value: 0 },
    uAdjBasic: { value: new THREE.Vector4(0, 0, 0, 0) },
    uAdjLevelsIn: { value: new THREE.Vector3(0, 1, 1) },
    uAdjLevelsOut: { value: new THREE.Vector2(0, 1) },
    uAdjTone: { value: new THREE.Vector4(0, 0, 0, 0) },
    uAdjVibrance: { value: 0 },
    uAdjCurve03: { value: new THREE.Vector4(0, 0.25, 0.5, 0.75) },
    uAdjCurve4: { value: 1.0 },
    uAdjHasCurve: { value: 0 },
    uAdjBalSh: { value: new THREE.Vector3(0, 0, 0) },
    uAdjBalMid: { value: new THREE.Vector3(0, 0, 0) },
    uAdjBalHi: { value: new THREE.Vector3(0, 0, 0) },
  };
}

export function syncLayerAdjUniforms(
  uniforms: Record<string, THREE.IUniform>,
  adj?: LayerColorAdjustments | null,
  bypass = false
): void {
  const active = !bypass && isLayerAdjustmentsActive(adj);
  uniforms.uAdjEnabled.value = active ? 1 : 0;
  if (!active || !adj) return;

  const safe = adj ?? createDefaultLayerAdjustments();
  (uniforms.uAdjBasic.value as THREE.Vector4).set(
    safe.brightness,
    safe.contrast,
    safe.exposureEV,
    safe.offset
  );
  const inB = Math.max(0, Math.min(253, safe.levelsInBlack)) / 255;
  const inW = Math.max(safe.levelsInBlack + 2, Math.min(255, safe.levelsInWhite)) / 255;
  (uniforms.uAdjLevelsIn.value as THREE.Vector3).set(
    inB,
    Math.max(0.1, Math.min(9.99, safe.levelsGamma)),
    inW
  );
  (uniforms.uAdjLevelsOut.value as THREE.Vector2).set(
    Math.max(0, Math.min(255, safe.levelsOutBlack)) / 255,
    Math.max(0, Math.min(255, safe.levelsOutWhite)) / 255
  );
  (uniforms.uAdjTone.value as THREE.Vector4).set(
    safe.highlights,
    safe.shadows,
    (safe.hueDeg * Math.PI) / 180,
    safe.saturation
  );
  uniforms.uAdjVibrance.value = safe.vibrance;
  const customCurve = hasCustomCurve(safe.curvePoints);
  uniforms.uAdjHasCurve.value = customCurve ? 1 : 0;
  if (customCurve) {
    (uniforms.uAdjCurve03.value as THREE.Vector4).set(
      safe.curvePoints[0],
      safe.curvePoints[1],
      safe.curvePoints[2],
      safe.curvePoints[3]
    );
    uniforms.uAdjCurve4.value = safe.curvePoints[4];
  }
  (uniforms.uAdjBalSh.value as THREE.Vector3).set(
    safe.balanceShadows[0] / 100,
    safe.balanceShadows[1] / 100,
    safe.balanceShadows[2] / 100
  );
  (uniforms.uAdjBalMid.value as THREE.Vector3).set(
    safe.balanceMidtones[0] / 100,
    safe.balanceMidtones[1] / 100,
    safe.balanceMidtones[2] / 100
  );
  (uniforms.uAdjBalHi.value as THREE.Vector3).set(
    safe.balanceHighlights[0] / 100,
    safe.balanceHighlights[1] / 100,
    safe.balanceHighlights[2] / 100
  );
}

/**
 * ============================================================================
 *  溶 v2.0 Pro Cinematic Compositing Engine:
 *   1. CHARACTER_FRAG: Lift/Gamma/Gain, Background-Aware Light Wrap & Halo
 *      (dark eaves NEVER glow white!), Interactive Environment Shadow Split
 *      Line + SSS Warm Terminator, Edge Feathering, Lens Chromatic Aberration,
 *      Shadow-Weighted RGB CMOS Grain, Pseudo-3D Normals & Gobo Patterns.
 *   2. CAST_SHADOW_FRAG: True Multiply floor-texture shadow + tight feet contact.
 *   3. REFLECTION_FRAG: Progressive vertical blur wet/marble floor reflection.
 *   4. BG_DOF_FRAG: Thin-lens physical optical CoC bokeh (or crisp passthrough).
 *   5. GLOBAL_FINISHING_FRAG: Foreground occlusion composite + Cross-layer
 *      Sun Lens Flare + 6 Film Grading LUTs + Vignette + Pro VFX Check Views
 *      (Luminance Sketch Check & Saturation Heatmap Check).
 * ============================================================================
 */

export const CHARACTER_VERT = /* glsl */ `
  varying vec2 vUv;
  varying vec4 vClipPos;
  varying vec3 vViewPos;

  void main() {
    vUv = uv;
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vViewPos = mvPosition.xyz;
    vec4 clipPos = projectionMatrix * mvPosition;
    vClipPos = clipPos;
    gl_Position = clipPos;
  }
`;

export const CHARACTER_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uCharTex;
  uniform sampler2D uBgTex;
  uniform float uHasBgTex;
  uniform vec2 uCharTexSize;
  uniform vec2 uBgTexSize;
  uniform float uOpacity;
  uniform float uEnabled;
  uniform float uMinVisY;
  uniform float uMaxVisY;
  uniform float uMinVisX;
  uniform float uMaxVisX;
  uniform float uCharDistMeters;
  uniform float uFlipX;
  uniform float uTime;

  // Lightroom-style Basic Tone & White Balance Controls
  uniform float uExposure;
  uniform float uGamma;
  uniform float uContrast;
  uniform float uHighlights;
  uniform float uShadows;
  uniform float uTemperature;
  uniform float uTint;
  uniform float uSaturation;
  uniform float uHighlightCeiling;
  uniform float uSkinProtectStrength;

  // Optional AI Depth Map for Deep Compositing (Automatic Pixel-Accurate Foreground Occlusion!)
  uniform sampler2D uDepthTex;
  uniform float uHasDepthTex;
  uniform float uDepthWhiteIsNear;
  uniform float uDepthNearM;
  uniform float uDepthFarM;
  uniform float uDepthOccEnabled;
  uniform float uDepthOccBiasM;
  uniform float uDepthOccSoftM;

  // Dual-Hemisphere Ambient + Ground Bounce + Ground AO + Aerial Haze
  uniform vec3 uAmbientColor;
  uniform float uAmbientStrength;
  uniform vec3 uSkyColor;
  uniform vec3 uGroundBounceColor;
  uniform float uGroundBounceStrength;
  uniform float uGroundAoStrength;
  uniform float uAerialHazeStrength;

  // Black Level Lift
  uniform vec3 uBlackLiftColor;
  uniform float uBlackLiftStrength;

  // Strictly Background-Aware Backlight Soft Contour Halo & Light Wrap
  uniform float uInnerGlowStrength;
  uniform float uInnerGlowRadiusPx;
  uniform float uOuterHaloStrength;
  uniform float uOuterHaloRadiusPx;
  uniform vec3 uHaloColor;
  uniform float uHaloUseBgColor;
  uniform float uLightWrapThreshold;
  uniform float uHaloDirectionalWeight;
  uniform float uHairTranslucency;
  uniform float uLightWrapStrength;
  uniform float uLightWrapRadiusPx;

  // Pseudo-3D Contour Normal Shading + Key/Fill Dual 3D Lights + SSS Warm Terminator + Edge Rim Light
  uniform float uDirShadeStrength;
  uniform float uKeyLightIntensity;
  uniform vec3 uShadowTintColor;
  uniform vec3 uSunKeyColor;
  uniform float uSssWarmth;
  uniform float uFillLightEnabled;
  uniform vec3 uFillLightDir3D;
  uniform float uFillLightIntensity;
  uniform vec3 uFillLightColor;
  uniform float uFillLightFaceFocus;
  uniform float uRimStrength;
  uniform float uRimFollowMain;
  uniform float uRimAngleRad;
  uniform float uRimSpreadDeg;
  uniform float uRimWidthPx;
  uniform float uRimSoftness;
  uniform vec3 uRimColor;
  uniform vec3 uLightDir3D;

  // Interactive On-Canvas Environment Shadow Split Line (Awning / Wall Shade!)
  uniform float uShadowSplitEnabled;
  uniform vec2 uShadowSplitA;     // WebGL UV (0..1, bottom=0, top=1)
  uniform vec2 uShadowSplitB;
  uniform float uShadowSplitInvert;
  uniform float uShadowSplitStrength;
  uniform float uShadowSplitSoftness;
  uniform float uShadowSplitSunBoost;

  // Local Real-Scene Light Field & Campus Gobo Patterns
  uniform float uLocalLightFieldStrength;
  uniform float uGoboMode;      // 0=none, 1=leaves, 2=window, 3=spotlight, 4=half-shadow
  uniform float uGoboStrength;
  uniform float uGoboScale;
  uniform float uGoboAngleRad;
  uniform float uGoboSoftness;

  // Optical & Sensor Matching
  uniform float uSoftnessPx;
  uniform float uEdgeFeatherPx;
  uniform float uChromaticAberration;
  uniform float uGrainStrength;
  uniform float uPreviewFast;

  ${LAYER_COLOR_ADJ_GLSL}

  varying vec2 vUv;
  varying vec4 vClipPos;
  varying vec3 vViewPos;

  float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  float valueNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = hash12(i);
    float b = hash12(i + vec2(1.0, 0.0));
    float c = hash12(i + vec2(0.0, 1.0));
    float d = hash12(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  }

  float fbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 3; i++) {
      v += a * valueNoise(p);
      p = p * 2.05 + vec2(17.1, 31.7);
      a *= 0.5;
    }
    return v;
  }

  vec4 sampleCharTap(vec2 uv, vec2 gradX, vec2 gradY) {
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return vec4(0.0);
    return texture2DGradEXT(uCharTex, uv, gradX, gradY);
  }

  // Screen-space Rotated-Grid Super-Sampling (RGSS) + Anisotropic Mipmap Filter in Premultiplied Alpha space.
  // Eliminates diagonal staircase aliasing & shimmering on thin anime lineart at any 3D scale/tilt with ZERO dark fringes!
  vec4 sampleCharAntiAliased(vec2 uv, vec2 duvdx, vec2 duvdy, float softnessPx) {
    if (uPreviewFast > 0.5 && softnessPx <= 0.1) {
      return texture2D(uCharTex, clamp(uv, 0.0, 1.0));
    }
    float maxFoot = max(length(duvdx * uCharTexSize), length(duvdy * uCharTexSize));
    float soft = max(0.0, softnessPx);
    // Engage full 9-tap Nyquist filter whenever minified (>1.05 texels/px) or optical softness > 0
    float outerMix = clamp(max(smoothstep(1.05, 1.75, maxFoot), smoothstep(0.02, 0.35, soft)), 0.0, 1.0);
    float spread = 1.0 + soft * 0.85;
    vec2 gradX = duvdx * (0.52 + soft * 0.20);
    vec2 gradY = duvdy * (0.52 + soft * 0.20);

    vec4 c0 = sampleCharTap(uv, gradX, gradY);
    vec2 p1 = (duvdx * 0.35 + duvdy * 0.14) * spread;
    vec2 p2 = (duvdx * -0.14 + duvdy * 0.35) * spread;
    vec4 innerSum =
      sampleCharTap(uv + p1, gradX, gradY) +
      sampleCharTap(uv - p1, gradX, gradY) +
      sampleCharTap(uv + p2, gradX, gradY) +
      sampleCharTap(uv - p2, gradX, gradY);
    vec4 rgss5 = c0 * 0.28 + innerSum * 0.18;

    if (uPreviewFast > 0.5 || outerMix <= 0.005) return rgss5;

    vec2 q1 = (duvdx * 0.68 - duvdy * 0.28) * spread;
    vec2 q2 = (duvdx * 0.28 + duvdy * 0.68) * spread;
    vec4 outerSum =
      sampleCharTap(uv + q1, gradX, gradY) +
      sampleCharTap(uv - q1, gradX, gradY) +
      sampleCharTap(uv + q2, gradX, gradY) +
      sampleCharTap(uv - q2, gradX, gradY);
    vec4 rgss9 = c0 * 0.22 + innerSum * 0.135 + outerSum * 0.06;
    return mix(rgss5, rgss9, outerMix);
  }

  // True VFX Optical Edge Blur: 25-tap interleaved 3-ring Gaussian disk in screen-pixel space.
  // Scales explicit mipmap gradient with radius so even large 10-24px blurs are 100% silky with ZERO ringing!
  vec4 sampleCharEdgeBlurScreen(vec2 uv, vec2 duvdx, vec2 duvdy, float radiusPx) {
    float tapGrad = max(0.65, radiusPx * 0.36);
    vec2 gX = duvdx * tapGrad;
    vec2 gY = duvdy * tapGrad;
    if (uPreviewFast > 0.5) {
      vec4 sumF = sampleCharTap(uv, gX, gY) * 0.24;
      float wF = 0.24;
      for (int i = 0; i < 8; i++) {
        float a = float(i) * 0.78539816;
        vec2 d = vec2(cos(a), sin(a)) * (radiusPx * 0.65);
        sumF += sampleCharTap(uv + duvdx * d.x + duvdy * d.y, gX, gY) * 0.095;
        wF += 0.095;
      }
      return sumF / wF;
    }
    vec4 sum = sampleCharTap(uv, gX, gY) * 0.115;
    float wSum = 0.115;
    for (int i = 0; i < 8; i++) {
      float a1 = float(i) * 0.78539816;
      float a2 = a1 + 0.26179939;
      float a3 = a1 + 0.52359878;
      vec2 d1 = vec2(cos(a1), sin(a1)) * (radiusPx * 0.33);
      vec2 d2 = vec2(cos(a2), sin(a2)) * (radiusPx * 0.66);
      vec2 d3 = vec2(cos(a3), sin(a3)) * (radiusPx * 1.00);
      vec2 off1 = duvdx * d1.x + duvdy * d1.y;
      vec2 off2 = duvdx * d2.x + duvdy * d2.y;
      vec2 off3 = duvdx * d3.x + duvdy * d3.y;
      sum += sampleCharTap(uv + off1, gX, gY) * 0.056;
      sum += sampleCharTap(uv + off2, gX, gY) * 0.036;
      sum += sampleCharTap(uv + off3, gX, gY) * 0.0185;
      wSum += 0.1105;
    }
    return sum / wSum;
  }

  vec3 sampleBgBlurred(vec2 bgUv, float radiusPx) {
    vec2 stepUv = radiusPx / max(uBgTexSize, vec2(64.0));
    if (uPreviewFast > 0.5) {
      vec3 sumF = texture2D(uBgTex, clamp(bgUv, 0.002, 0.998)).rgb * 0.28;
      for (int i = 0; i < 4; i++) {
        float ang = float(i) * 1.5707963 + 0.78539816;
        vec2 off = vec2(cos(ang), sin(ang)) * (stepUv * 1.35);
        sumF += texture2D(uBgTex, clamp(bgUv + off, 0.002, 0.998)).rgb * 0.18;
      }
      return sumF;
    }
    vec3 sum = texture2D(uBgTex, clamp(bgUv, 0.002, 0.998)).rgb * 0.2;
    for (int i = 0; i < 8; i++) {
      float ang = float(i) * 0.78539816;
      vec2 off = vec2(cos(ang), sin(ang)) * stepUv;
      sum += texture2D(uBgTex, clamp(bgUv + off, 0.002, 0.998)).rgb * 0.06;
      sum += texture2D(uBgTex, clamp(bgUv + off * 2.0, 0.002, 0.998)).rgb * 0.04;
    }
    return sum;
  }

  float sampleBlurredAlpha(vec2 uv, float radiusPx) {
    if (radiusPx <= 0.1) return texture2D(uCharTex, uv).a;
    vec2 stepUv = radiusPx / max(uCharTexSize, vec2(64.0));
    if (uPreviewFast > 0.5) {
      float sumF = texture2D(uCharTex, clamp(uv, 0.0, 1.0)).a * 0.24;
      for (int i = 0; i < 6; i++) {
        float ang = float(i) * 1.0471975;
        vec2 dir = vec2(cos(ang), sin(ang));
        sumF += texture2D(uCharTex, clamp(uv + dir * stepUv * 0.85, 0.0, 1.0)).a * 0.1266;
      }
      return clamp(sumF, 0.0, 1.0);
    }
    float sum = texture2D(uCharTex, clamp(uv, 0.0, 1.0)).a * 0.16;
    for (int i = 0; i < 8; i++) {
      float ang = float(i) * 0.78539816;
      vec2 dir = vec2(cos(ang), sin(ang));
      sum += texture2D(uCharTex, clamp(uv + dir * stepUv * 0.55, 0.0, 1.0)).a * 0.065;
      sum += texture2D(uCharTex, clamp(uv + dir * stepUv * 1.15, 0.0, 1.0)).a * 0.04;
    }
    return clamp(sum, 0.0, 1.0);
  }

  // Uniform 4x4 wide environmental light pool (ZERO sharp center-pixel stamp!)
  vec3 sampleBgEnvPool(vec2 bgUv) {
    if (uPreviewFast > 0.5) {
      vec3 s =
        texture2D(uBgTex, clamp(bgUv + vec2(-0.08, -0.08), 0.004, 0.996)).rgb +
        texture2D(uBgTex, clamp(bgUv + vec2( 0.08, -0.08), 0.004, 0.996)).rgb +
        texture2D(uBgTex, clamp(bgUv + vec2(-0.08,  0.08), 0.004, 0.996)).rgb +
        texture2D(uBgTex, clamp(bgUv + vec2( 0.08,  0.08), 0.004, 0.996)).rgb;
      return s * 0.25;
    }
    vec3 sum = vec3(0.0);
    for (int iy = 0; iy < 4; iy++) {
      float fy = (float(iy) - 1.5) * 0.095;
      for (int ix = 0; ix < 4; ix++) {
        float fx = (float(ix) - 1.5) * 0.095;
        sum += texture2D(uBgTex, clamp(bgUv + vec2(fx, fy), 0.004, 0.996)).rgb;
      }
    }
    return sum * 0.0625;
  }

  float sampleCharAlphaSafe(vec2 suv) {
    float inside = step(0.0, suv.x) * step(suv.x, 1.0) * step(0.0, suv.y) * step(suv.y, 1.0);
    return texture2D(uCharTex, clamp(suv, 0.0, 1.0)).a * inside;
  }

  // Sample an 8-direction ring of alpha to get smooth outward normal (xy) + ring avg alpha (z)
  vec3 sampleRingAlphaGrad(vec2 uv, vec2 radUv) {
    vec2 g = vec2(0.0);
    float aSum = 0.0;
    for (int i = 0; i < 8; i++) {
      float ang = float(i) * 0.78539816;
      vec2 dir = vec2(cos(ang), sin(ang));
      float a = sampleCharAlphaSafe(uv + dir * radUv);
      g -= dir * a;
      aSum += a;
    }
    return vec3(g * 0.25, aSum * 0.125);
  }

  // High-smoothness 12-direction ring sampler for crisp/silky rim light without serrated notches on thin strands
  vec3 sampleRingAlphaGrad12(vec2 uv, vec2 radUv) {
    vec2 g = vec2(0.0);
    float aSum = 0.0;
    for (int i = 0; i < 12; i++) {
      float ang = float(i) * 0.52359878;
      vec2 dir = vec2(cos(ang), sin(ang));
      float a = sampleCharAlphaSafe(uv + dir * radUv);
      g -= dir * a;
      aSum += a;
    }
    return vec3(g * 0.1666667, aSum * 0.0833333);
  }

  // Crisp narrow contour gradient used strictly for tight rim highlights & outer halo direction
  vec3 computeCrispContourNormal(vec2 uv, float visH) {
    float aspectYtoX = uCharTexSize.y / max(1.0, uCharTexSize.x);
    vec2 unitR = vec2(visH * aspectYtoX, visH);
    vec3 r1 = sampleRingAlphaGrad(uv, unitR * 0.0045);
    if (uPreviewFast > 0.5) return r1;
    vec3 r2 = sampleRingAlphaGrad(uv, unitR * 0.0105);
    return vec3(r1.xy * 0.60 + r2.xy * 0.40, r1.z * 0.55 + r2.z * 0.45);
  }

  // Legacy wrapper for outer halo normal
  vec2 computeOutwardContourNormal(vec2 uv) {
    float visH = max(0.08, uMaxVisY - uMinVisY);
    return computeCrispContourNormal(uv, visH).xy;
  }

  // Evaluates signed half-plane mask (0 = shaded under awning/wall, 1 = sunlit side)
  float evaluateShadowSplitMask(vec2 bgUv) {
    if (uShadowSplitEnabled < 0.5) return 1.0;
    float aspect = uBgTexSize.x / max(1.0, uBgTexSize.y);
    vec2 a = vec2(uShadowSplitA.x * aspect, uShadowSplitA.y);
    vec2 b = vec2(uShadowSplitB.x * aspect, uShadowSplitB.y);
    vec2 p = vec2(bgUv.x * aspect, bgUv.y);
    vec2 dir = b - a;
    float len = max(0.0001, length(dir));
    // Perpendicular normal pointing to the sunlit side (right-up when A is top, B is bottom)
    vec2 perp = vec2(-dir.y, dir.x) / len;
    float signedDist = dot(p - a, perp);
    if (uShadowSplitInvert > 0.5) signedDist = -signedDist;
    float soft = max(0.004, uShadowSplitSoftness * 0.24);
    return smoothstep(-soft, soft, signedDist);
  }

  // Procedural campus gobo shadow mask (returns 0 = in shadow, 1 = sunlit)
  float evaluateGobo(vec2 uv, float bodyH) {
    if (uGoboMode < 0.5 || uGoboStrength <= 0.005) return 1.0;
    float c = cos(uGoboAngleRad);
    float s = sin(uGoboAngleRad);
    vec2 p = vec2(uv.x - 0.5, bodyH - 0.5);
    vec2 rot = vec2(p.x * c - p.y * s, p.x * s + p.y * c);
    float soft = max(0.04, uGoboSoftness * 0.45);

    if (uGoboMode < 1.5) {
      float n = fbm(rot * (4.5 * uGoboScale) + vec2(2.3, 4.1));
      return smoothstep(0.46 - soft, 0.56 + soft, n);
    } else if (uGoboMode < 2.5) {
      float wave = sin(rot.x * 9.5 * uGoboScale + 0.6) * 0.5 + 0.5;
      return smoothstep(0.45 - soft, 0.55 + soft, wave);
    } else if (uGoboMode < 3.5) {
      float d = length(vec2((uv.x - 0.5) * 1.45, (bodyH - 0.85) * 0.85)) * uGoboScale;
      return 1.0 - smoothstep(0.42 - soft * 0.6, 0.85 + soft, d);
    } else {
      return smoothstep(-soft, soft, rot.x);
    }
  }

  void main() {
    vec2 ndc = vClipPos.xy / max(vClipPos.w, 0.0001);
    vec2 bgUv = ndc * 0.5 + 0.5;

    vec2 duvdx = dFdx(vUv);
    vec2 duvdy = dFdy(vUv);

    // Premultiplied-alpha RGSS + Anisotropic Mipmap sampling (always active for buttery-smooth edges!)
    vec4 baseSample = sampleCharAntiAliased(vUv, duvdx, duvdy, uEnabled > 0.5 ? uSoftnessPx : 0.0);

    // True VFX Edge Blur (blurs BOTH RGB and Alpha strictly along the outer silhouette boundary,
    // keeping interior face/eyes/clothes 100% sharp while melting the outline into the real background!)
    if (uEnabled > 0.5 && uEdgeFeatherPx > 0.03) {
      vec4 blurSample = sampleCharEdgeBlurScreen(vUv, duvdx, duvdy, uEdgeFeatherPx);
      float edgeBand = clamp((1.0 - blurSample.a) * 1.85, 0.0, 1.0);
      float edgeWeight = max(
        smoothstep(0.02, 0.72, edgeBand),
        1.0 - smoothstep(0.65, 0.99, baseSample.a)
      );
      baseSample = mix(baseSample, blurSample, edgeWeight);
    }

    float baseAlpha = baseSample.a;

    // Clean un-premultiply so semi-transparent hair/outline pixels keep true color with ZERO black fringe
    vec3 col = baseAlpha > 0.004 ? clamp(baseSample.rgb / baseAlpha, 0.0, 1.0) : vec3(0.0);

    // Subtle real-lens radial Chromatic Aberration (smooth screen-space alpha weighting -> ZERO jagged color step!)
    if (uEnabled > 0.5 && uChromaticAberration > 0.005 && baseAlpha >= 0.01) {
      vec2 radial = (bgUv - 0.5) * 2.0;
      float radialLen = max(0.25, length(radial));
      vec2 radialDir = normalize(radial + vec2(0.0001, 0.0));
      float shiftPx = radialLen * (uChromaticAberration * 1.15);
      vec2 caShift = (duvdx * radialDir.x + duvdy * radialDir.y) * shiftPx;
      vec2 caGradX = duvdx * 0.75;
      vec2 caGradY = duvdy * 0.75;
      vec4 rSamp = sampleCharTap(vUv + caShift, caGradX, caGradY);
      vec4 bSamp = sampleCharTap(vUv - caShift, caGradX, caGradY);
      float baseMask = smoothstep(0.12, 0.80, baseAlpha);
      if (rSamp.a > 0.01) {
        float rVal = clamp(rSamp.r / rSamp.a, 0.0, 1.0);
        col.r = mix(col.r, rVal, smoothstep(0.15, 0.85, rSamp.a) * baseMask * 0.65);
      }
      if (bSamp.a > 0.01) {
        float bVal = clamp(bSamp.b / bSamp.a, 0.0, 1.0);
        col.b = mix(col.b, bVal, smoothstep(0.15, 0.85, bSamp.a) * baseMask * 0.65);
      }
    }

    vec3 light3D = normalize(uLightDir3D + vec3(0.0001, 0.0001, 0.0001));
    vec2 light2D = normalize(light3D.xy + vec2(0.0001, 0.0));
    float sideSign = (uFlipX > 0.5) ? -1.0 : 1.0;

    // Evaluate environment shadow split once so both outer halo & body obey awning/wall shade!
    float splitLit = evaluateShadowSplitMask(bgUv);

    // ------------------------------------------------------------------------
    // STRICTLY BACKGROUND-AWARE OUTER HALATION / MIST GLOW
    // Never creates fake white edges in front of dark eaves/walls!
    // ------------------------------------------------------------------------
    if (uEnabled > 0.5 && baseAlpha < 0.008) {
      if (uOuterHaloStrength <= 0.005 || uOuterHaloRadiusPx <= 0.5) discard;
      float outerBlurA = sampleBlurredAlpha(vUv, uOuterHaloRadiusPx);
      if (outerBlurA < 0.015) discard;

      vec2 grad = computeOutwardContourNormal(vUv);
      vec2 n2d = length(grad) > 0.001 ? normalize(vec2(grad.x * sideSign, grad.y)) : light2D;
      float backAutoBoost = clamp(-light3D.z * 0.55, 0.0, 0.55);
      float effDirWeight = uHaloDirectionalWeight * (1.0 - backAutoBoost);
      float dirMask = mix(1.0, smoothstep(-0.3, 0.85, dot(n2d, light2D)), effDirWeight);

      vec3 haloCol = uHaloColor;
      float bgGate = 1.0;
      if (uHasBgTex > 0.5) {
        vec3 bgC = sampleBgBlurred(bgUv, max(6.0, uOuterHaloRadiusPx * 0.75));
        float bgLuma = dot(bgC, vec3(0.2126, 0.7152, 0.0722));
        // STRICT luma gate: dark background behind silhouette suppresses glow completely!
        bgGate = smoothstep(uLightWrapThreshold - 0.1, uLightWrapThreshold + 0.22, bgLuma);
        haloCol = mix(uHaloColor, clamp(bgC * 1.22 + 0.05, 0.0, 1.0), uHaloUseBgColor);
      }
      // Also suppress sun mist bloom on the shaded side of an awning split line
      float splitGate = mix(1.0, mix(0.15, 1.0, splitLit), uShadowSplitEnabled * uShadowSplitStrength);

      float haloAlpha = pow(outerBlurA, 1.45) * uOuterHaloStrength * 0.62 * dirMask * bgGate * splitGate * uOpacity;
      if (haloAlpha < 0.004) discard;
      haloCol = applyLayerColorAdjustments(haloCol);
      gl_FragColor = vec4(haloCol, clamp(haloAlpha, 0.0, 0.85));
      return;
    }

    float alpha = baseAlpha * uOpacity;
    if (alpha < 0.004) discard;

    // Deep Compositing: Automatic Per-Pixel Depth Map Foreground Occlusion!
    // Real objects closer than this character's 3D distance naturally occlude the character!
    if (uHasDepthTex > 0.5 && uDepthOccEnabled > 0.5) {
      float rawD = dot(texture2D(uDepthTex, clamp(bgUv, 0.002, 0.998)).rgb, vec3(0.3333));
      float nearFrac = uDepthWhiteIsNear > 0.5 ? rawD : (1.0 - rawD);
      float invNear = 1.0 / max(0.15, uDepthNearM);
      float invFar = 1.0 / max(uDepthNearM + 0.5, uDepthFarM);
      float sceneDepthM = 1.0 / mix(invFar, invNear, clamp(nearFrac, 0.0, 1.0));
      // Planar camera Z-depth (-vViewPos.z) matches AI Depth Map & thin-lens plane 1:1 even at wide-angle edges!
      float fragDepthZ = max(0.05, -vViewPos.z);
      float cutoff = max(0.1, fragDepthZ + uDepthOccBiasM);
      float soft = max(0.03, uDepthOccSoftM);
      float depthVis = smoothstep(cutoff - soft, cutoff + soft, sceneDepthM);
      alpha *= depthVis;
      if (alpha < 0.01) discard;
    }

    if (uEnabled > 0.5) {
      float bodyH = clamp((vUv.y - uMinVisY) / max(0.05, uMaxVisY - uMinVisY), 0.0, 1.0);
      float origLuma = dot(col, vec3(0.2126, 0.7152, 0.0722));

      // Ultra-gentle continuous warm-skin warmth guard (NO steep threshold -> NEVER creates blotches on bangs/cheeks!)
      float isWarmSkin =
        smoothstep(0.0, 0.22, col.r - col.b) *
        smoothstep(0.35, 0.85, origLuma);
      float skinGuard = isWarmSkin * uSkinProtectStrength * 0.22;

      // 1. Lightroom Basic Tone: Exposure -> Gamma -> Contrast -> Independent Highlights/Shadows -> White Balance -> Saturation
      col *= uExposure;
      col = pow(max(col, vec3(0.0001)), vec3(1.0 / max(0.4, uGamma)));
      col = (col - 0.5) * uContrast + 0.5;
      col = max(col, vec3(0.0));

      // Independent Highlights & Shadows recovery/sculpting
      float curL = dot(col, vec3(0.2126, 0.7152, 0.0722));
      float hiMask = pow(clamp((curL - 0.44) / 0.56, 0.0, 1.0), 1.45);
      float shMask = pow(clamp((0.56 - curL) / 0.56, 0.0, 1.0), 1.45);
      col += col * (uHighlights * 0.36 * hiMask) + vec3(uHighlights * 0.08 * hiMask);
      col += (col * 0.65 + vec3(0.12)) * (uShadows * 0.42 * shMask);
      col = max(col, vec3(0.0));

      // White Balance: Temperature (cool blue <-> warm golden) & Tint (green <-> magenta)
      float wbGuard = 1.0 - skinGuard * 0.32;
      vec3 wbGain = vec3(
        1.0 + uTemperature * 0.22 * wbGuard + uTint * 0.1 * wbGuard,
        1.0 - uTint * 0.16 * wbGuard,
        1.0 - uTemperature * 0.24 * wbGuard + uTint * 0.1 * wbGuard
      );
      col *= max(wbGain, vec3(0.35));

      float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(vec3(luma), col, mix(uSaturation, max(uSaturation, 0.94), skinGuard));

      // 2. Dual-Hemisphere Ambient (Top Sky/Ceiling + Bottom Ground Bounce + Ground AO)
      vec3 hemiTint = mix(uGroundBounceColor, uSkyColor, smoothstep(0.05, 0.85, bodyH));
      vec3 combinedAmbient = mix(uAmbientColor, hemiTint, 0.55);
      float effAmbientStr = uAmbientStrength * (1.0 - skinGuard * 0.55);
      col *= mix(vec3(1.0), combinedAmbient * 1.05, effAmbientStr);

      float bounceMask = (1.0 - smoothstep(0.0, 0.42, bodyH)) * uGroundBounceStrength;
      col = mix(col, col * (uGroundBounceColor * 1.12) + uGroundBounceColor * 0.04, bounceMask);

      // Tight ground contact ambient occlusion right near shoes
      float groundAo = mix(1.0 - 0.36 * uGroundAoStrength, 1.0, smoothstep(0.0, 0.18, bodyH));
      col *= groundAo;

      // 3. Mathematically Smooth (C-infinity) Analytic 3D Head-Sphere + Torso-Cylinder Shading
      // Zero sparse alpha-ring sampling -> ZERO silhouette/ahoge ghosting or blotches on face!
      float visH = max(0.08, uMaxVisY - uMinVisY);
      vec3 crispSample = computeCrispContourNormal(vUv, visH);
      vec2 screenGrad = vec2(crispSample.x * sideSign, crispSample.y);

      float visHalfW = max(0.05, (uMaxVisX - uMinVisX) * 0.5);
      float visCenterX = (uMinVisX + uMaxVisX) * 0.5;
      float bodyX = clamp((vUv.x - visCenterX) / visHalfW, -1.0, 1.0) * sideSign;

      // Smoothly model upright anatomy: rounded 3D head sphere blended cleanly into soft cylindrical torso
      float headBlend = smoothstep(0.71, 0.81, bodyH);
      float headNx = clamp(bodyX / 0.54, -1.0, 1.0);
      float headNy = clamp((bodyH - 0.85) / 0.15, -0.70, 0.88);
      float bodyNx = clamp(bodyX / 0.78, -1.0, 1.0);
      float bodyNy = smoothstep(0.60, 0.75, bodyH) * 0.24 - (1.0 - smoothstep(0.0, 0.18, bodyH)) * 0.12;

      float anNx = mix(bodyNx, headNx, headBlend);
      float anNy = mix(bodyNy, headNy, headBlend);
      float anNz = sqrt(max(0.25, 1.0 - 0.52 * (anNx * anNx + anNy * anNy)));
      vec3 pseudoN = normalize(vec3(anNx, anNy, anNz));

      // Smooth Half-Lambert wrap for Main Key Light (silky gradient, zero banding or muddy blotches!)
      float rawNdotL = dot(pseudoN, light3D);
      float halfLambert = clamp(rawNdotL * 0.5 + 0.5, 0.0, 1.0);
      float shapedDiffuse = pow(halfLambert, 1.15);

      // Clean luminous shadow floor (uniform across hair/bangs/skin so no color seams ever appear!)
      float inkProtect = smoothstep(0.08, 0.34, origLuma);
      vec3 shadeFloor = mix(vec3(0.56), uShadowTintColor * 0.92 + vec3(0.18), 0.62);

      // Key light intensity smoothly controls lit-side brightness (0 = key off, 1 = standard, 2 = bright key!)
      float keyLow = clamp(uKeyLightIntensity, 0.0, 1.0);
      float keyHigh = max(0.0, uKeyLightIntensity - 1.0);
      vec3 stdLitPeak = mix(vec3(1.10), uSunKeyColor * 1.14, 0.62);
      vec3 litPeak = mix(mix(shadeFloor, vec3(0.88), 0.45), stdLitPeak, keyLow);

      vec3 litMod = mix(shadeFloor, litPeak, shapedDiffuse);
      float shadeWeight = uDirShadeStrength * (0.45 + 0.55 * inkProtect);
      col *= mix(vec3(1.0), litMod, shadeWeight);

      // Extra key-light luminance boost when user cranks keyLightIntensity > 100%
      if (keyHigh > 0.005) {
        float keyBoostMask = pow(shapedDiffuse, 1.35) * (0.45 + 0.55 * inkProtect);
        col += (col * 0.72 + vec3(0.06) * inkProtect) * uSunKeyColor * keyHigh * keyBoostMask * 0.52;
      }

      // Delicate uniform Subsurface Scattering (SSS) warm glow right along the true light-shadow terminator
      if (uSssWarmth > 0.005 && keyLow > 0.05) {
        float term = exp(-pow((shapedDiffuse - 0.38) / 0.22, 2.0));
        float dirPresence = clamp(1.0 - max(0.0, light3D.z) * 0.55, 0.32, 1.0);
        float sssWeight = term * dirPresence * keyLow * uSssWarmth * uDirShadeStrength * (0.45 + 0.30 * inkProtect);
        vec3 sssTint = vec3(1.0, 0.48, 0.24);
        col += col * sssTint * sssWeight * 0.30;
      }

      // 3B. Secondary 3D Fill / Face Light (controlled with its own 3D Light Ball!)
      if (uFillLightEnabled > 0.5 && uFillLightIntensity > 0.005) {
        vec3 fillDir = normalize(uFillLightDir3D + vec3(0.0001, 0.0001, 0.0001));
        float fillDiffuse = pow(clamp(dot(pseudoN, fillDir) * 0.5 + 0.5, 0.0, 1.0), 1.05);

        // Soft elliptical face/upper-body spotlight mask (0 = full-body fill, 1 = focused beauty face fill!)
        float faceDist = length(vec2(bodyX * 0.68, (bodyH - 0.84) * 2.15));
        float faceSpot = exp(-faceDist * faceDist * 1.55);
        float fillArea = mix(1.0, 0.10 + 0.90 * faceSpot, clamp(uFillLightFaceFocus, 0.0, 1.0));

        // Albedo-respecting reflective fill: brightens dark faces naturally while keeping eyelashes/lineart crisp!
        float fillWeight = fillDiffuse * fillArea * uFillLightIntensity * (0.30 + 0.70 * inkProtect);
        col += (col * 0.76 + vec3(0.095) * inkProtect) * uFillLightColor * fillWeight * 0.62;
      }

      // 4. Interactive On-Canvas Environment Shadow Split Line (e.g., Awning / Corridor Shade!)
      if (uShadowSplitEnabled > 0.5 && uShadowSplitStrength > 0.005) {
        vec3 splitDark = mix(vec3(0.42), uShadowTintColor * 0.88 + vec3(0.08), 0.72);
        vec3 splitSun = mix(vec3(1.0), uSunKeyColor * (1.0 + uShadowSplitSunBoost * 0.38), 0.85);
        vec3 splitMod = mix(splitDark, splitSun, splitLit);
        col *= mix(vec3(1.0), splitMod, uShadowSplitStrength);

        // Warm SSS edge right along the awning sunlight boundary!
        if (uSssWarmth > 0.005) {
          float splitEdge = 4.0 * splitLit * (1.0 - splitLit);
          col += col * vec3(1.0, 0.44, 0.16) * pow(splitEdge, 1.2) * uSssWarmth * uShadowSplitStrength * 0.36;
        }
      }

      // Configurable Edge Rim Light (silky continuous softness, zero hard step cliff on thin ahoge/hair strands!)
      if (uRimStrength > 0.005) {
        float aspectYtoX = uCharTexSize.y / max(1.0, uCharTexSize.x);
        float rimWidthFrac = clamp(uRimWidthPx, 1.0, 32.0) / 1080.0;
        vec2 rimStepUv = vec2(visH * aspectYtoX, visH) * rimWidthFrac;
        float rimSoft = clamp(uRimSoftness, 0.0, 1.0);

        vec2 rimDir2D = (uRimFollowMain > 0.5)
          ? light2D
          : vec2(sin(uRimAngleRad), cos(uRimAngleRad));

        // 4 smooth concentric 12-direction rings (or fast 2-ring 8-dir during live playback!)
        vec3 r1;
        vec3 r2;
        float radialBlurA;
        if (uPreviewFast > 0.5) {
          r1 = sampleRingAlphaGrad(vUv, rimStepUv * 0.35);
          r2 = sampleRingAlphaGrad(vUv, rimStepUv * 0.90);
          radialBlurA = r1.z * 0.55 + r2.z * 0.45;
        } else {
          r1 = sampleRingAlphaGrad12(vUv, rimStepUv * 0.25);
          r2 = sampleRingAlphaGrad12(vUv, rimStepUv * 0.55);
          vec3 r3 = sampleRingAlphaGrad12(vUv, rimStepUv * 0.85);
          vec3 r4 = sampleRingAlphaGrad12(vUv, rimStepUv * 1.15);
          radialBlurA = r1.z * 0.30 + r2.z * 0.30 + r3.z * 0.24 + r4.z * 0.16;
        }
        float radialEdge = clamp(1.0 - radialBlurA, 0.0, 1.0);

        // Local tight normal (uses inner rings + crisp contour so thin curved ahoge never flips sign abruptly!)
        vec2 rimN2Raw = vec2(
          screenGrad.x * 0.55 + r1.x * sideSign * 0.30 + r2.x * sideSign * 0.15,
          screenGrad.y * 0.55 + r1.y * 0.30 + r2.y * 0.15
        );
        vec2 rimN2 = length(rimN2Raw) > 0.002 ? normalize(rimN2Raw) : rimDir2D;

        // Angular coverage arc around silhouette (from tight pinpoint highlight to full 360 deg wrap)
        float fullCircle = smoothstep(340.0, 358.0, uRimSpreadDeg);
        float halfRad = radians(clamp(uRimSpreadDeg, 20.0, 355.0) * 0.5);
        float cosCut = cos(halfRad);
        float angFeather = mix(0.12, 0.65, rimSoft);
        float rimFacing = mix(
          smoothstep(cosCut - angFeather, min(1.0, cosCut + angFeather * 0.80), dot(rimN2, rimDir2D)),
          1.0,
          fullCircle
        );

        // Smooth multi-step directional edge along rimDir (eliminates hard single-tap stencil cut!)
        vec2 texDir = vec2(rimDir2D.x * sideSign, rimDir2D.y);
        vec2 texPerp = vec2(-texDir.y, texDir.x);
        float sh1 = sampleCharAlphaSafe(vUv + texDir * rimStepUv * 0.35);
        float sh2 = sampleCharAlphaSafe(vUv + texDir * rimStepUv * 0.70);
        float sh3 = sampleCharAlphaSafe(vUv + texDir * rimStepUv * 1.05);
        float shBlur = 0.5 * (
          sampleCharAlphaSafe(vUv + texDir * rimStepUv * 0.65 + texPerp * rimStepUv * (0.35 * rimSoft)) +
          sampleCharAlphaSafe(vUv + texDir * rimStepUv * 0.65 - texPerp * rimStepUv * (0.35 * rimSoft))
        );
        float dirEdge = clamp(1.0 - (sh1 * 0.30 + sh2 * 0.30 + sh3 * 0.20 + shBlur * 0.20), 0.0, 1.0);

        // Smooth linear blend (no max() crease!)
        float dirMix = (1.0 - fullCircle) * smoothstep(260.0, 110.0, uRimSpreadDeg) * 0.45;
        float rawBand = mix(
          radialEdge * rimFacing,
          dirEdge * mix(0.35, 1.0, rimFacing),
          dirMix
        );

        // Single continuous softness curve (smoothstep width expands directly with rimSoft -> ZERO hard cliff!)
        float edgeLo = mix(0.24, 0.02, rimSoft);
        float edgeHi = mix(0.32, 0.96, rimSoft);
        float shapedRim = pow(smoothstep(edgeLo, edgeHi, rawBand), mix(1.0, 1.45, rimSoft));

        float followBoost = (uRimFollowMain > 0.5)
          ? (1.0 + clamp(-light3D.z, 0.0, 1.0) * 0.65) * mix(1.0, 0.52, smoothstep(0.38, 0.92, light3D.z))
          : 1.0;
        float splitRimGate = mix(1.0, mix(0.15, 1.0, splitLit), uShadowSplitEnabled * uShadowSplitStrength);
        float rimFactor = clamp(shapedRim * followBoost * splitRimGate * uRimStrength * 0.95, 0.0, 1.35);
        col += uRimColor * rimFactor * (1.0 - col * 0.28);
      }

      // 5. Uniform 4x4 Wide Environmental Light Pool (ZERO sharp center pixel -> NEVER stamps passersby onto face!)
      if (uHasBgTex > 0.5 && uLocalLightFieldStrength > 0.005) {
        vec3 envPool = sampleBgEnvPool(bgUv);
        float envLuma = dot(envPool, vec3(0.2126, 0.7152, 0.0722));
        float fieldGain = clamp(0.92 + envLuma * 0.16, 0.90, 1.08);
        col *= mix(vec3(1.0), vec3(fieldGain), uLocalLightFieldStrength * 0.75);
      }

      // 6. Procedural Campus Gobo Patterns (Leaves / Corridor Window / Spotlight / Split)
      if (uGoboMode > 0.5 && uGoboStrength > 0.005) {
        float goboMask = evaluateGobo(vUv, bodyH);
        vec3 goboDark = mix(vec3(0.42), uShadowTintColor * 0.78 + vec3(0.08), 0.62);
        vec3 goboMod = mix(goboDark, uSunKeyColor * 1.1, goboMask);
        col *= mix(vec3(1.0), goboMod, uGoboStrength);
      }

      // 7. Filmic Highlight Roll-Off (prevents white coat from blowing out unnaturally)
      float ceiling = clamp(uHighlightCeiling, 0.68, 1.0);
      float knee = ceiling * 0.8;
      vec3 overKnee = max(col - vec3(knee), vec3(0.0));
      float span = max(0.05, ceiling - knee);
      col = min(col, vec3(knee)) + (overKnee * span) / (overKnee + vec3(span));

      // 8. Real Camera Black Level Lift (subtle, never turns sunny shadows into gray fog!)
      vec3 liftFloor = uBlackLiftColor * uBlackLiftStrength * (1.0 - skinGuard * 0.45);
      col = liftFloor + col * (vec3(1.0) - liftFloor);

      // 9. Aerial Perspective Haze (only noticeable at medium/far distance > 4m)
      if (uAerialHazeStrength > 0.005 && uCharDistMeters > 4.0) {
        float hazeT = clamp((uCharDistMeters - 4.0) / 22.0, 0.0, 1.0) * uAerialHazeStrength * 0.4;
        vec3 hazeCol = mix(uSkyColor * 0.85, vec3(0.75, 0.82, 0.88), 0.4);
        col = mix(col, hazeCol, hazeT);
      }

      // 10. STRICTLY BACKGROUND-AWARE Soft Inner Contour Glow
      // Only glows where the real background behind the edge is ACTUALLY bright!
      if (uInnerGlowStrength > 0.005 && uInnerGlowRadiusPx > 0.5) {
        float innerBlurA = sampleBlurredAlpha(vUv, uInnerGlowRadiusPx);
        float innerEdge = pow(clamp(1.0 - innerBlurA, 0.0, 1.0), 0.9);

        vec2 n2d = length(screenGrad) > 0.001 ? normalize(screenGrad) : light2D;
        float dirMask = mix(1.0, smoothstep(-0.35, 0.85, dot(n2d, light2D)), uHaloDirectionalWeight);
        float hairBoost = mix(1.0, 0.55 + origLuma * 0.95, uHairTranslucency);

        vec3 glowCol = uHaloColor;
        float bgGate = 1.0;
        if (uHasBgTex > 0.5) {
          vec3 bgC = sampleBgBlurred(bgUv, max(6.0, uInnerGlowRadiusPx * 0.7));
          float bgLuma = dot(bgC, vec3(0.2126, 0.7152, 0.0722));
          // Strictly gated by real background luminance so dark eaves NEVER get white halos!
          bgGate = smoothstep(uLightWrapThreshold - 0.1, uLightWrapThreshold + 0.22, bgLuma);
          glowCol = mix(uHaloColor, clamp(bgC * 1.18 + 0.05, 0.0, 1.0), uHaloUseBgColor);
        }
        float splitGate = mix(1.0, mix(0.2, 1.0, splitLit), uShadowSplitEnabled * uShadowSplitStrength);

        float wGlow = clamp(innerEdge * dirMask * hairBoost * bgGate * splitGate * uInnerGlowStrength * 1.2, 0.0, 0.92);
        vec3 screened = 1.0 - (1.0 - col) * (1.0 - glowCol * wGlow);
        col = mix(col, screened, clamp(wGlow * 1.08, 0.0, 1.0));
      }

      // 11. Background-Aware Light Wrap (only bright sky/sun/water wraps around silhouette!)
      if (uHasBgTex > 0.5 && uLightWrapStrength > 0.005 && uLightWrapRadiusPx > 0.1) {
        vec3 bgBlur = sampleBgBlurred(bgUv, uLightWrapRadiusPx);
        float bgLuma = dot(bgBlur, vec3(0.2126, 0.7152, 0.0722));
        float charLumaNow = dot(col, vec3(0.2126, 0.7152, 0.0722));
        // Wrap only occurs when background is bright AND brighter than or comparable to edge!
        float brightGate =
          smoothstep(uLightWrapThreshold - 0.12, uLightWrapThreshold + 0.22, bgLuma) *
          smoothstep(-0.18, 0.15, bgLuma - charLumaNow * 0.65);

        float aBlur = sampleBlurredAlpha(vUv, uLightWrapRadiusPx * 1.1);
        float edgeMask = pow(clamp(1.0 - aBlur, 0.0, 1.0), 0.88) * brightGate;
        vec3 wrapped = 1.0 - (1.0 - col) * (1.0 - bgBlur * edgeMask * uLightWrapStrength);
        col = mix(col, wrapped, clamp(edgeMask * uLightWrapStrength * 1.25, 0.0, 1.0));
      }

      // 12. Real Camera Shadow-Weighted RGB CMOS Grain (more noise in shadows, cleaner in highlights!)
      if (uGrainStrength > 0.001) {
        float currLuma = dot(col, vec3(0.2126, 0.7152, 0.0722));
        float shadowNoiseWeight = mix(1.45, 0.35, currLuma);
        vec2 grainCoord = bgUv * uBgTexSize;
        float nLuma = hash12(grainCoord + vec2(uTime * 17.3, uTime * 31.7)) - 0.5;
        float nR = hash12(grainCoord + vec2(uTime * 23.1 + 5.7, 11.3)) - 0.5;
        float nB = hash12(grainCoord + vec2(41.9, uTime * 19.7 + 3.1)) - 0.5;
        vec3 rgbGrain = vec3(nLuma * 0.75 + nR * 0.25, nLuma, nLuma * 0.75 + nB * 0.25);
        col += rgbGrain * (uGrainStrength * shadowNoiseWeight);
      }
    }

    // Independent Photoshop-style Character Layer Grading (applies even if relighting is toggled off)
    col = applyLayerColorAdjustments(col);

    gl_FragColor = vec4(clamp(col, 0.0, 1.0), alpha);
  }
`;

/**
 * Upgraded Planar Cast Shadow Shader:
 * Supports true Multiply-style floor texture preservation using uBgTex!
 */
export const CAST_SHADOW_VERT = /* glsl */ `
  varying vec2 vUv;
  varying float vHeightFrac;
  varying vec4 vClipPos;
  varying vec3 vViewPos;

  void main() {
    vUv = uv;
    vHeightFrac = uv.y;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vViewPos = mvPos.xyz;
    vec4 clipPos = projectionMatrix * mvPos;
    vClipPos = clipPos;
    gl_Position = clipPos;
  }
`;

export const CAST_SHADOW_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uCharTex;
  uniform sampler2D uBgTex;
  uniform float uHasBgTex;
  uniform float uUseMultiply;
  uniform vec2 uCharTexSize;
  uniform vec3 uShadowColor;
  uniform float uShadowOpacity;
  uniform float uShadowSoftness;
  uniform float uMinVisY;
  uniform float uMaxVisY;
  uniform float uMaxHeightCrop;

  // AI Depth-Map Foreground Occlusion for ground/slope cast shadows!
  uniform sampler2D uDepthTex;
  uniform float uHasDepthTex;
  uniform float uDepthWhiteIsNear;
  uniform float uDepthNearM;
  uniform float uDepthFarM;
  uniform float uDepthOccEnabled;
  uniform float uDepthOccBiasM;
  uniform float uDepthOccSoftM;

  varying vec2 vUv;
  varying float vHeightFrac;
  varying vec4 vClipPos;
  varying vec3 vViewPos;

  void main() {
    float h = clamp((vHeightFrac - uMinVisY) / max(0.05, uMaxVisY - uMinVisY), 0.0, 1.0);
    if (h > uMaxHeightCrop) discard;

    float cropFade = uMaxHeightCrop < 0.99 ? (1.0 - smoothstep(uMaxHeightCrop * 0.35, uMaxHeightCrop, h)) : 1.0;

    float blurPx = (1.5 + h * 26.0) * (0.25 + uShadowSoftness * 1.6);
    vec2 stepUv = blurPx / max(uCharTexSize, vec2(64.0));

    float aSum = texture2D(uCharTex, vUv).a * 0.2;
    for (int i = 0; i < 8; i++) {
      float ang = float(i) * 0.78539816;
      vec2 off = vec2(cos(ang), sin(ang)) * stepUv;
      aSum += texture2D(uCharTex, clamp(vUv + off, 0.0, 1.0)).a * 0.06;
      aSum += texture2D(uCharTex, clamp(vUv + off * 1.9, 0.0, 1.0)).a * 0.04;
    }

    float distFade = mix(1.0, 0.42, h * (0.35 + 0.65 * uShadowSoftness));
    float finalAlpha = clamp(aSum * uShadowOpacity * distFade * cropFade, 0.0, 0.92);
    if (finalAlpha < 0.005) discard;

    vec2 bgUv = (vClipPos.xy / max(vClipPos.w, 0.0001)) * 0.5 + 0.5;

    // Foreground objects closer than the ground shadow cleanly occlude the shadow!
    // Uses a floor-hugging tolerance so minor depth-map floor jitter never eats shadow on open ground.
    if (uHasDepthTex > 0.5 && uDepthOccEnabled > 0.5) {
      float rawD = dot(texture2D(uDepthTex, clamp(bgUv, 0.002, 0.998)).rgb, vec3(0.3333));
      float nearFrac = uDepthWhiteIsNear > 0.5 ? rawD : (1.0 - rawD);
      float invNear = 1.0 / max(0.15, uDepthNearM);
      float invFar = 1.0 / max(uDepthNearM + 0.5, uDepthFarM);
      float sceneDepthM = 1.0 / mix(invFar, invNear, clamp(nearFrac, 0.0, 1.0));
      float fragDepthZ = max(0.05, -vViewPos.z);
      float floorTol = max(0.18, fragDepthZ * 0.075);
      float cutoff = max(0.08, fragDepthZ + uDepthOccBiasM - floorTol);
      float soft = max(0.04, uDepthOccSoftM);
      float depthVis = smoothstep(cutoff - soft, cutoff + soft, sceneDepthM);
      finalAlpha *= depthVis;
      if (finalAlpha < 0.005) discard;
    }

    vec3 outCol = uShadowColor;
    if (uHasBgTex > 0.5 && uUseMultiply > 0.5) {
      vec3 bgCol = texture2D(uBgTex, clamp(bgUv, 0.002, 0.998)).rgb;
      vec3 tintFactor = clamp(uShadowColor * 2.2 + vec3(0.06), 0.04, 0.55);
      outCol = bgCol * tintFactor;
    }

    gl_FragColor = vec4(outCol, finalAlpha);
  }
`;

/**
 * Ground-Hugging Per-Foot Soft Contact AO Shader:
 * Replaces the old 84-deg projected boot sliver (which created two harsh dark horizontal bars
 * protruding under curved shoe soles) with a true soft elliptical Ambient Occlusion cushion
 * aligned to the ground/slope plane directly beneath the real left & right shoe soles.
 */
export const FEET_CONTACT_AO_VERT = /* glsl */ `
  varying vec2 vUv;
  varying vec4 vClipPos;
  varying vec3 vViewPos;

  void main() {
    vUv = uv;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vViewPos = mvPos.xyz;
    vec4 clipPos = projectionMatrix * mvPos;
    vClipPos = clipPos;
    gl_Position = clipPos;
  }
`;

export const FEET_CONTACT_AO_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uCharTex;
  uniform sampler2D uBgTex;
  uniform float uHasBgTex;
  uniform float uUseMultiply;
  uniform vec3 uShadowColor;
  uniform float uShadowOpacity;
  uniform float uMinVisY;
  uniform float uMaxVisY;
  uniform float uMinVisX;
  uniform float uMaxVisX;
  uniform float uFootLiftMeters;

  uniform sampler2D uDepthTex;
  uniform float uHasDepthTex;
  uniform float uDepthWhiteIsNear;
  uniform float uDepthNearM;
  uniform float uDepthFarM;
  uniform float uDepthOccEnabled;
  uniform float uDepthOccBiasM;
  uniform float uDepthOccSoftM;

  varying vec2 vUv;
  varying vec4 vClipPos;
  varying vec3 vViewPos;

  float sampleSoleBandAlpha(float u, float visH) {
    if (u < 0.0 || u > 1.0) return 0.0;
    float y0 = clamp(uMinVisY + visH * 0.008, 0.0, 1.0);
    float y1 = clamp(uMinVisY + visH * 0.026, 0.0, 1.0);
    float y2 = clamp(uMinVisY + visH * 0.052, 0.0, 1.0);
    float a0 = texture2D(uCharTex, vec2(u, y0)).a;
    float a1 = texture2D(uCharTex, vec2(u, y1)).a;
    float a2 = texture2D(uCharTex, vec2(u, y2)).a;
    return a0 * 0.48 + a1 * 0.34 + a2 * 0.18;
  }

  void main() {
    float visH = max(0.05, uMaxVisY - uMinVisY);
    float visW = max(0.05, uMaxVisX - uMinVisX);

    // vSigned: -1 = behind heels, 0 = directly under shoe arch/sole, +1 = front toward camera
    float vSigned = vUv.y * 2.0 - 1.0;
    // Tuck front falloff tighter so AO stays naturally underneath curved shoe soles (never pokes out in front!)
    float vEff = vSigned > 0.0 ? vSigned * 1.38 : vSigned * 0.90;
    float absV = abs(vSigned);
    float quadFade = smoothstep(1.0, 0.52, absV);
    if (quadFade < 0.004) discard;

    // Height lift softening when character jumps/hovers above ground
    float lift = max(0.0, uFootLiftMeters);
    float liftFade = exp(-lift * 4.2);

    // Smooth horizontal Gaussian blur across sole footprint (widens organically away from centerline)
    float coreBlurU = visW * (0.036 + abs(vEff) * 0.065 + lift * 0.08);
    float softBlurU = visW * (0.085 + abs(vEff) * 0.120 + lift * 0.14);

    float coreFoot =
      sampleSoleBandAlpha(vUv.x, visH) * 0.24 +
      (sampleSoleBandAlpha(vUv.x - coreBlurU * 0.45, visH) + sampleSoleBandAlpha(vUv.x + coreBlurU * 0.45, visH)) * 0.19 +
      (sampleSoleBandAlpha(vUv.x - coreBlurU * 0.95, visH) + sampleSoleBandAlpha(vUv.x + coreBlurU * 0.95, visH)) * 0.12 +
      (sampleSoleBandAlpha(vUv.x - coreBlurU * 1.55, visH) + sampleSoleBandAlpha(vUv.x + coreBlurU * 1.55, visH)) * 0.07;

    float softFoot =
      sampleSoleBandAlpha(vUv.x, visH) * 0.22 +
      (sampleSoleBandAlpha(vUv.x - softBlurU * 0.50, visH) + sampleSoleBandAlpha(vUv.x + softBlurU * 0.50, visH)) * 0.18 +
      (sampleSoleBandAlpha(vUv.x - softBlurU * 1.05, visH) + sampleSoleBandAlpha(vUv.x + softBlurU * 1.05, visH)) * 0.13 +
      (sampleSoleBandAlpha(vUv.x - softBlurU * 1.65, visH) + sampleSoleBandAlpha(vUv.x + softBlurU * 1.65, visH)) * 0.08;

    // Two-layer smooth Gaussian depth profile: tight sole contact + broad soft AO cushion
    float coreDepth = exp(-vEff * vEff * 6.5);
    float softDepth = exp(-vEff * vEff * 2.2);

    float occ = clamp(coreFoot * coreDepth * 0.68 + softFoot * softDepth * 0.36, 0.0, 1.0);
    float finalAlpha = clamp(occ * quadFade * liftFade * uShadowOpacity, 0.0, 0.82);
    if (finalAlpha < 0.004) discard;

    vec2 bgUv = (vClipPos.xy / max(vClipPos.w, 0.0001)) * 0.5 + 0.5;

    if (uHasDepthTex > 0.5 && uDepthOccEnabled > 0.5) {
      float rawD = dot(texture2D(uDepthTex, clamp(bgUv, 0.002, 0.998)).rgb, vec3(0.3333));
      float nearFrac = uDepthWhiteIsNear > 0.5 ? rawD : (1.0 - rawD);
      float invNear = 1.0 / max(0.15, uDepthNearM);
      float invFar = 1.0 / max(uDepthNearM + 0.5, uDepthFarM);
      float sceneDepthM = 1.0 / mix(invFar, invNear, clamp(nearFrac, 0.0, 1.0));
      float fragDepthZ = max(0.05, -vViewPos.z);
      float floorTol = max(0.18, fragDepthZ * 0.075);
      float cutoff = max(0.08, fragDepthZ + uDepthOccBiasM - floorTol);
      float soft = max(0.04, uDepthOccSoftM);
      finalAlpha *= smoothstep(cutoff - soft, cutoff + soft, sceneDepthM);
      if (finalAlpha < 0.004) discard;
    }

    vec3 outCol = uShadowColor;
    if (uHasBgTex > 0.5 && uUseMultiply > 0.5) {
      vec3 bgCol = texture2D(uBgTex, clamp(bgUv, 0.002, 0.998)).rgb;
      vec3 tintFactor = clamp(uShadowColor * 2.2 + vec3(0.06), 0.04, 0.55);
      outCol = bgCol * tintFactor;
    }

    gl_FragColor = vec4(outCol, finalAlpha);
  }
`;

/**
 * Depth-Aware Soft Contact Shadow Shader (replaces MeshBasicMaterial so foreground occludes contact AO!)
 */
export const CONTACT_SHADOW_VERT = /* glsl */ `
  varying vec2 vUv;
  varying vec4 vClipPos;
  varying vec3 vViewPos;

  void main() {
    vUv = uv;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vViewPos = mvPos.xyz;
    vec4 clipPos = projectionMatrix * mvPos;
    vClipPos = clipPos;
    gl_Position = clipPos;
  }
`;

export const CONTACT_SHADOW_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uMap;
  uniform float uOpacity;
  uniform sampler2D uDepthTex;
  uniform float uHasDepthTex;
  uniform float uDepthWhiteIsNear;
  uniform float uDepthNearM;
  uniform float uDepthFarM;
  uniform float uDepthOccEnabled;
  uniform float uDepthOccBiasM;
  uniform float uDepthOccSoftM;

  varying vec2 vUv;
  varying vec4 vClipPos;
  varying vec3 vViewPos;

  void main() {
    vec4 tex = texture2D(uMap, vUv);
    float a = tex.a * uOpacity;
    if (a < 0.004) discard;

    if (uHasDepthTex > 0.5 && uDepthOccEnabled > 0.5) {
      vec2 bgUv = (vClipPos.xy / max(vClipPos.w, 0.0001)) * 0.5 + 0.5;
      float rawD = dot(texture2D(uDepthTex, clamp(bgUv, 0.002, 0.998)).rgb, vec3(0.3333));
      float nearFrac = uDepthWhiteIsNear > 0.5 ? rawD : (1.0 - rawD);
      float invNear = 1.0 / max(0.15, uDepthNearM);
      float invFar = 1.0 / max(uDepthNearM + 0.5, uDepthFarM);
      float sceneDepthM = 1.0 / mix(invFar, invNear, clamp(nearFrac, 0.0, 1.0));
      float fragDepthZ = max(0.05, -vViewPos.z);
      float floorTol = max(0.18, fragDepthZ * 0.075);
      float cutoff = max(0.08, fragDepthZ + uDepthOccBiasM - floorTol);
      float soft = max(0.04, uDepthOccSoftM);
      a *= smoothstep(cutoff - soft, cutoff + soft, sceneDepthM);
      if (a < 0.004) discard;
    }

    gl_FragColor = vec4(tex.rgb, a);
  }
`;

/**
 * Wet / Glossy Floor Reflection Shader (with Depth-Map Foreground Occlusion!)
 */
export const REFLECTION_VERT = /* glsl */ `
  varying vec2 vUv;
  varying float vWorldY;
  varying vec4 vClipPos;
  varying vec3 vViewPos;

  void main() {
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldY = wp.y;
    vec4 mvPos = viewMatrix * wp;
    vViewPos = mvPos.xyz;
    vec4 clipPos = projectionMatrix * mvPos;
    vClipPos = clipPos;
    gl_Position = clipPos;
  }
`;

export const REFLECTION_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uCharTex;
  uniform vec2 uCharTexSize;
  uniform float uMinVisY;
  uniform float uMaxVisY;
  uniform float uOpacity;
  uniform float uBlurPx;
  uniform float uFade;
  uniform vec3 uTintColor;

  uniform sampler2D uDepthTex;
  uniform float uHasDepthTex;
  uniform float uDepthWhiteIsNear;
  uniform float uDepthNearM;
  uniform float uDepthFarM;
  uniform float uDepthOccEnabled;
  uniform float uDepthOccBiasM;
  uniform float uDepthOccSoftM;

  varying vec2 vUv;
  varying float vWorldY;
  varying vec4 vClipPos;
  varying vec3 vViewPos;

  void main() {
    if (vWorldY > 0.005) discard;

    float h = clamp((vUv.y - uMinVisY) / max(0.05, uMaxVisY - uMinVisY), 0.0, 1.0);
    float ripple = sin(h * 48.0) * 0.0018 * h;
    vec2 sampleUv = vec2(vUv.x + ripple, vUv.y);

    float rad = max(0.8, uBlurPx * (0.25 + h * 1.45));
    vec2 stepUv = rad / max(uCharTexSize, vec2(64.0));
    vec4 sum = texture2D(uCharTex, clamp(sampleUv, 0.0, 1.0)) * 0.24;
    for (int i = 1; i <= 3; i++) {
      float fi = float(i) * 0.55;
      sum += texture2D(uCharTex, clamp(sampleUv + vec2(0.0,  stepUv.y * fi * 1.4), 0.0, 1.0)) * 0.09;
      sum += texture2D(uCharTex, clamp(sampleUv + vec2(0.0, -stepUv.y * fi * 1.4), 0.0, 1.0)) * 0.09;
      sum += texture2D(uCharTex, clamp(sampleUv + vec2( stepUv.x * fi * 0.7, 0.0), 0.0, 1.0)) * 0.036;
      sum += texture2D(uCharTex, clamp(sampleUv + vec2(-stepUv.x * fi * 0.7, 0.0), 0.0, 1.0)) * 0.036;
    }

    float fadeCurve = pow(max(0.0, 1.0 - h * (0.65 + uFade * 0.85)), 1.65);
    float a = sum.a * uOpacity * fadeCurve;
    if (a < 0.006) discard;

    if (uHasDepthTex > 0.5 && uDepthOccEnabled > 0.5) {
      vec2 bgUv = (vClipPos.xy / max(vClipPos.w, 0.0001)) * 0.5 + 0.5;
      float rawD = dot(texture2D(uDepthTex, clamp(bgUv, 0.002, 0.998)).rgb, vec3(0.3333));
      float nearFrac = uDepthWhiteIsNear > 0.5 ? rawD : (1.0 - rawD);
      float invNear = 1.0 / max(0.15, uDepthNearM);
      float invFar = 1.0 / max(uDepthNearM + 0.5, uDepthFarM);
      float sceneDepthM = 1.0 / mix(invFar, invNear, clamp(nearFrac, 0.0, 1.0));
      float fragDepthZ = max(0.05, -vViewPos.z);
      float floorTol = max(0.18, fragDepthZ * 0.075);
      float cutoff = max(0.08, fragDepthZ + uDepthOccBiasM - floorTol);
      float soft = max(0.04, uDepthOccSoftM);
      a *= smoothstep(cutoff - soft, cutoff + soft, sceneDepthM);
      if (a < 0.006) discard;
    }

    vec3 unpremul = sum.a > 0.004 ? clamp(sum.rgb / sum.a, 0.0, 1.0) : vec3(0.0);
    vec3 col = unpremul * mix(vec3(1.0), uTintColor, 0.35) * 0.88;
    gl_FragColor = vec4(col, clamp(a, 0.0, 0.75));
  }
`;

export function hexToSrgbVec3(hex: string, target = new THREE.Vector3()): THREE.Vector3 {
  const clean = hex.replace('#', '').trim();
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return target.set(r, g, b);
    }
  }
  return target.set(1, 1, 1);
}

export function createCharacterShaderMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: CHARACTER_VERT,
    fragmentShader: CHARACTER_FRAG,
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
    uniforms: {
      uCharTex: { value: null },
      uBgTex: { value: null },
      uHasBgTex: { value: 0 },
      uCharTexSize: { value: new THREE.Vector2(512, 1024) },
      uBgTexSize: { value: new THREE.Vector2(1600, 900) },
      uOpacity: { value: 1 },
      uEnabled: { value: 1 },
      uMinVisY: { value: 0.0 },
      uMaxVisY: { value: 1.0 },
      uMinVisX: { value: 0.2 },
      uMaxVisX: { value: 0.8 },
      uCharDistMeters: { value: 5.0 },
      uFlipX: { value: 0 },
      uTime: { value: 0 },

      uExposure: { value: 0.96 },
      uGamma: { value: 1.0 },
      uContrast: { value: 1.05 },
      uHighlights: { value: 0.0 },
      uShadows: { value: 0.0 },
      uTemperature: { value: 0.0 },
      uTint: { value: 0.0 },
      uSaturation: { value: 0.95 },
      uHighlightCeiling: { value: 0.95 },
      uSkinProtectStrength: { value: 0.68 },

      uDepthTex: { value: null },
      uHasDepthTex: { value: 0 },
      uDepthWhiteIsNear: { value: 1 },
      uDepthNearM: { value: 1.0 },
      uDepthFarM: { value: 25.0 },
      uDepthOccEnabled: { value: 0 },
      uDepthOccBiasM: { value: 0.0 },
      uDepthOccSoftM: { value: 0.25 },

      uAmbientColor: { value: hexToSrgbVec3('#ebf4fb') },
      uAmbientStrength: { value: 0.2 },
      uSkyColor: { value: hexToSrgbVec3('#e8f3fc') },
      uGroundBounceColor: { value: hexToSrgbVec3('#c6d1d9') },
      uGroundBounceStrength: { value: 0.22 },
      uGroundAoStrength: { value: 0.32 },
      uAerialHazeStrength: { value: 0.14 },

      uBlackLiftColor: { value: hexToSrgbVec3('#1c2630') },
      uBlackLiftStrength: { value: 0.22 },

      uInnerGlowStrength: { value: 0.26 },
      uInnerGlowRadiusPx: { value: 14.0 },
      uOuterHaloStrength: { value: 0.16 },
      uOuterHaloRadiusPx: { value: 12.0 },
      uHaloColor: { value: hexToSrgbVec3('#fff6e8') },
      uHaloUseBgColor: { value: 0.78 },
      uLightWrapThreshold: { value: 0.56 },
      uHaloDirectionalWeight: { value: 0.32 },
      uHairTranslucency: { value: 0.58 },
      uLightWrapStrength: { value: 0.26 },
      uLightWrapRadiusPx: { value: 6.0 },

      uDirShadeStrength: { value: 0.48 },
      uKeyLightIntensity: { value: 1.0 },
      uShadowTintColor: { value: hexToSrgbVec3('#314966') },
      uSunKeyColor: { value: hexToSrgbVec3('#fff5e0') },
      uSssWarmth: { value: 0.38 },
      uFillLightEnabled: { value: 0 },
      uFillLightDir3D: { value: new THREE.Vector3(-0.45, 0.31, 0.84) },
      uFillLightIntensity: { value: 0.55 },
      uFillLightColor: { value: hexToSrgbVec3('#fff4e2') },
      uFillLightFaceFocus: { value: 0.55 },
      uRimStrength: { value: 0.26 },
      uRimFollowMain: { value: 1 },
      uRimAngleRad: { value: (35 * Math.PI) / 180 },
      uRimSpreadDeg: { value: 150 },
      uRimWidthPx: { value: 6 },
      uRimSoftness: { value: 0.45 },
      uRimColor: { value: hexToSrgbVec3('#fff6e3') },
      uLightDir3D: { value: new THREE.Vector3(0.55, 0.65, 0.52) },

      uShadowSplitEnabled: { value: 0 },
      uShadowSplitA: { value: new THREE.Vector2(0.45, 0.85) },
      uShadowSplitB: { value: new THREE.Vector2(0.55, 0.15) },
      uShadowSplitInvert: { value: 0 },
      uShadowSplitStrength: { value: 0.68 },
      uShadowSplitSoftness: { value: 0.22 },
      uShadowSplitSunBoost: { value: 0.45 },

      uLocalLightFieldStrength: { value: 0.22 },
      uGoboMode: { value: 0 },
      uGoboStrength: { value: 0.38 },
      uGoboScale: { value: 1.0 },
      uGoboAngleRad: { value: 0.3 },
      uGoboSoftness: { value: 0.45 },

      uSoftnessPx: { value: 0.28 },
      uEdgeFeatherPx: { value: 0.9 },
      uChromaticAberration: { value: 0.18 },
      uGrainStrength: { value: 0.016 },
      uPreviewFast: { value: 0 },
      ...createLayerAdjUniforms(),
    },
  });
}

export function createCastShadowMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: CAST_SHADOW_VERT,
    fragmentShader: CAST_SHADOW_FRAG,
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
    uniforms: {
      uCharTex: { value: null },
      uBgTex: { value: null },
      uHasBgTex: { value: 0 },
      uUseMultiply: { value: 1 },
      uCharTexSize: { value: new THREE.Vector2(512, 1024) },
      uShadowColor: { value: hexToSrgbVec3('#1c2a38') },
      uShadowOpacity: { value: 0.42 },
      uShadowSoftness: { value: 0.48 },
      uMinVisY: { value: 0.0 },
      uMaxVisY: { value: 1.0 },
      uMaxHeightCrop: { value: 1.0 },
      uDepthTex: { value: null },
      uHasDepthTex: { value: 0 },
      uDepthWhiteIsNear: { value: 1 },
      uDepthNearM: { value: 1.0 },
      uDepthFarM: { value: 25.0 },
      uDepthOccEnabled: { value: 0 },
      uDepthOccBiasM: { value: 0.0 },
      uDepthOccSoftM: { value: 0.25 },
    },
  });
}

export function createFeetContactAoMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: FEET_CONTACT_AO_VERT,
    fragmentShader: FEET_CONTACT_AO_FRAG,
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
    uniforms: {
      uCharTex: { value: null },
      uBgTex: { value: null },
      uHasBgTex: { value: 0 },
      uUseMultiply: { value: 1 },
      uShadowColor: { value: hexToSrgbVec3('#1c2a38') },
      uShadowOpacity: { value: 0.36 },
      uMinVisY: { value: 0.0 },
      uMaxVisY: { value: 1.0 },
      uMinVisX: { value: 0.2 },
      uMaxVisX: { value: 0.8 },
      uFootLiftMeters: { value: 0.0 },
      uDepthTex: { value: null },
      uHasDepthTex: { value: 0 },
      uDepthWhiteIsNear: { value: 1 },
      uDepthNearM: { value: 1.0 },
      uDepthFarM: { value: 25.0 },
      uDepthOccEnabled: { value: 0 },
      uDepthOccBiasM: { value: 0.0 },
      uDepthOccSoftM: { value: 0.25 },
    },
  });
}

export function updateFeetContactAoGeometry(
  geo: THREE.PlaneGeometry,
  groundFootPos: THREE.Vector3,
  charYawRad: number,
  quadW: number,
  localCenterX: number,
  flipX: boolean,
  charHeightMeters: number,
  planeY = 0.003,
  groundNormal: [number, number, number] = [0, 1, 0]
): void {
  const n = new THREE.Vector3(groundNormal[0], groundNormal[1], groundNormal[2]).normalize();
  const right = new THREE.Vector3(Math.cos(charYawRad), 0, -Math.sin(charYawRad));
  const rSlope = right.clone().addScaledVector(n, -right.dot(n));
  if (rSlope.lengthSq() < 1e-6) rSlope.set(1, 0, 0);
  else rSlope.normalize();
  // rSlope x n points toward the camera-facing front of the character along the slope plane
  const fSlope = new THREE.Vector3().crossVectors(rSlope, n).normalize();

  const depthM = Math.max(0.24, Math.min(0.56, charHeightMeters * 0.26));
  // Tuck AO center slightly behind the toe line (directly under shoe soles/arches)
  const centerShiftZ = -0.10 * depthM;
  const flipSign = flipX ? -1 : 1;

  const localCorners: [number, number][] = [
    [-0.5, 0.5],
    [0.5, 0.5],
    [-0.5, -0.5],
    [0.5, -0.5],
  ];

  const posAttr = geo.attributes.position as THREE.BufferAttribute;
  const p = new THREE.Vector3();
  for (let i = 0; i < 4; i++) {
    const uOff = localCorners[i][0] * quadW * flipSign + localCenterX;
    const vOff = localCorners[i][1] * depthM + centerShiftZ;
    p.copy(groundFootPos)
      .addScaledVector(n, planeY)
      .addScaledVector(rSlope, uOff)
      .addScaledVector(fSlope, vOff);
    posAttr.setXYZ(i, p.x, p.y, p.z);
  }
  posAttr.needsUpdate = true;
  geo.computeBoundingSphere();
}

export function createContactShadowMaterial(map: THREE.Texture): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: CONTACT_SHADOW_VERT,
    fragmentShader: CONTACT_SHADOW_FRAG,
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
    uniforms: {
      uMap: { value: map },
      uOpacity: { value: 0.45 },
      uDepthTex: { value: null },
      uHasDepthTex: { value: 0 },
      uDepthWhiteIsNear: { value: 1 },
      uDepthNearM: { value: 1.0 },
      uDepthFarM: { value: 25.0 },
      uDepthOccEnabled: { value: 0 },
      uDepthOccBiasM: { value: 0.0 },
      uDepthOccSoftM: { value: 0.25 },
    },
  });
}

export function createReflectionMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: REFLECTION_VERT,
    fragmentShader: REFLECTION_FRAG,
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
    uniforms: {
      uCharTex: { value: null },
      uCharTexSize: { value: new THREE.Vector2(512, 1024) },
      uMinVisY: { value: 0.0 },
      uMaxVisY: { value: 1.0 },
      uOpacity: { value: 0.28 },
      uBlurPx: { value: 5.0 },
      uFade: { value: 0.55 },
      uTintColor: { value: hexToSrgbVec3('#cfdbe5') },
      uDepthTex: { value: null },
      uHasDepthTex: { value: 0 },
      uDepthWhiteIsNear: { value: 1 },
      uDepthNearM: { value: 1.0 },
      uDepthFarM: { value: 25.0 },
      uDepthOccEnabled: { value: 0 },
      uDepthOccBiasM: { value: 0.0 },
      uDepthOccSoftM: { value: 0.25 },
    },
  });
}

export function updatePlanarCastShadowGeometry(
  geo: THREE.PlaneGeometry,
  charWorldPos: THREE.Vector3,
  charYawRad: number,
  quadW: number,
  quadH: number,
  localCenterX: number,
  localCenterY: number,
  flipX: boolean,
  azimuthDeg: number,
  elevationDeg: number,
  planeY = 0.002,
  groundNormal: [number, number, number] = [0, 1, 0],
  groundOrigin: [number, number, number] = [0, 0, 0],
  charPitchRad = 0,
  charRollRad = 0
): void {
  const az = THREE.MathUtils.degToRad(azimuthDeg);
  const el = THREE.MathUtils.degToRad(Math.max(10, Math.min(88, elevationDeg)));
  const lx = Math.cos(el) * Math.sin(az);
  const ly = Math.sin(el);
  const lz = Math.cos(el) * Math.cos(az);

  const nx = groundNormal[0];
  const ny = groundNormal[1];
  const nz = groundNormal[2];
  const lDotN = lx * nx + ly * ny + lz * nz;
  const safeDenom = Math.abs(lDotN) > 0.08 ? lDotN : lDotN >= 0 ? 0.08 : -0.08;

  // Offset plane slightly along normal to prevent Z-fighting on flat ground or slopes!
  const px0 = groundOrigin[0] + nx * planeY;
  const py0 = groundOrigin[1] + ny * planeY;
  const pz0 = groundOrigin[2] + nz * planeY;

  // Matches charGroup (R_y(yaw)) * charTiltPivot (R_x(pitch) * R_z(roll)) around the feet pivot!
  const rotQuat = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(charPitchRad, charYawRad, charRollRad, 'YXZ')
  );
  const flipSign = flipX ? -1 : 1;

  const localCorners: [number, number][] = [
    [-0.5, 0.5],
    [0.5, 0.5],
    [-0.5, -0.5],
    [0.5, -0.5],
  ];

  const posAttr = geo.attributes.position as THREE.BufferAttribute;
  const tmpCorner = new THREE.Vector3();
  for (let i = 0; i < 4; i++) {
    const lxLocal = localCorners[i][0] * quadW * flipSign + localCenterX;
    const lyLocal = localCorners[i][1] * quadH + localCenterY;

    tmpCorner.set(lxLocal, lyLocal, 0).applyQuaternion(rotQuat);
    const wx = charWorldPos.x + tmpCorner.x;
    const wy = charWorldPos.y + tmpCorner.y;
    const wz = charWorldPos.z + tmpCorner.z;

    const signedDist = (wx - px0) * nx + (wy - py0) * ny + (wz - pz0) * nz;
    const t = Math.max(0, signedDist) / safeDenom;
    posAttr.setXYZ(i, wx - t * lx, wy - t * ly, wz - t * lz);
  }
  posAttr.needsUpdate = true;
  geo.computeBoundingSphere();
}

export function computeShadowHeadTipWorld(
  charX: number,
  charY: number,
  charZ: number,
  charHeight: number,
  azimuthDeg: number,
  elevationDeg: number
): [number, number, number] {
  const az = THREE.MathUtils.degToRad(azimuthDeg);
  const el = THREE.MathUtils.degToRad(Math.max(10, Math.min(85, elevationDeg)));
  const lx = Math.cos(el) * Math.sin(az);
  const ly = Math.sin(el);
  const lz = Math.cos(el) * Math.cos(az);
  const totalH = Math.max(0.2, charY + charHeight);
  return [charX - (totalH * lx) / ly, 0, charZ - (totalH * lz) / ly];
}

/**
 * ============================================================================
 *  Physical Thin-Lens Optical Bokeh Depth-of-Field Background Shader
 *  Supports crisp passthrough (uBlurEnabled = 0) so the unified RenderTarget
 *  pipeline always holds background + shadows + character cleanly!
 * ============================================================================
 */
export const SENSOR_CROP_FACTORS: Record<
  'full-frame' | 'apsc' | 'one-inch' | 'phone',
  { crop: number; label: string }
> = {
  'full-frame': { crop: 1.0, label: '全画幅 (36mm)' },
  apsc: { crop: 1.5, label: 'APS-C 半画幅 (1.5×)' },
  'one-inch': { crop: 2.72, label: '1英寸手机大底 (2.7×)' },
  phone: { crop: 3.6, label: '常规手机主摄 (3.6×)' },
};

export function computePhysicalCoCPxAt1080(
  focal35mm: number,
  fNumber: number,
  cropFactor: number,
  focusDistM: number,
  objectDistM: number
): number {
  const fPhysM = (focal35mm * 0.001) / Math.max(0.5, cropFactor);
  const sensorWM = 0.036 / Math.max(0.5, cropFactor);
  const s1 = Math.max(fPhysM + 0.05, focusDistM);
  const s2 = Math.max(0.1, objectDistM);
  const cocM =
    ((fPhysM * fPhysM) / (Math.max(0.95, fNumber) * (s1 - fPhysM))) * (Math.abs(s2 - s1) / s2);
  return (cocM / sensorWM) * 1920;
}

export const BG_DOF_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy * 2.0, 0.9999, 1.0);
  }
`;

export const BG_DOF_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uBgTex;
  uniform vec2 uBgTexSize;
  uniform float uBlurEnabled;
  uniform float uBgOpacity;
  uniform float uPreviewFast;

  // Solved 3D Camera Basis & Intrinsics
  uniform vec3 uCamX;
  uniform vec3 uCamY;
  uniform vec3 uCamZ;
  uniform float uFocalPx;
  uniform float uFocal35mm;
  uniform float uCamHeight;

  // Physical Thin-Lens Optics + Optional Real AI Depth Map
  uniform sampler2D uDepthTex;
  uniform float uHasDepthTex;
  uniform float uDepthWhiteIsNear;
  uniform float uDepthNearM;
  uniform float uDepthFarM;
  uniform float uFocusDistM;
  uniform float uFNumber;
  uniform float uCropFactor;
  uniform float uBokehHighlight;
  uniform float uSceneModel;      // 0=ground-outdoor, 1=corridor-box, 2=flat, 3=depth-map
  uniform float uCorridorHalfW;
  uniform float uFarWallDistM;
  uniform float uManualBlurPx;

  ${LAYER_COLOR_ADJ_GLSL}

  varying vec2 vUv;

  float estimateSceneDistance(vec2 uv) {
    // Mode 3: Real Per-Pixel AI Depth Map (planar camera Z-depth in meters)
    if (uHasDepthTex > 0.5 && uSceneModel > 2.5) {
      float rawD = dot(texture2D(uDepthTex, clamp(uv, 0.002, 0.998)).rgb, vec3(0.3333));
      float nearFrac = uDepthWhiteIsNear > 0.5 ? rawD : (1.0 - rawD);
      float invNear = 1.0 / max(0.15, uDepthNearM);
      float invFar = 1.0 / max(uDepthNearM + 0.5, uDepthFarM);
      return 1.0 / mix(invFar, invNear, clamp(nearFrac, 0.0, 1.0));
    }

    vec2 centeredPx = (uv - 0.5) * uBgTexSize;
    vec3 dCam = normalize(vec3(centeredPx.x, centeredPx.y, -uFocalPx));
    vec3 dWorld = normalize(vec3(dot(uCamX, dCam), dot(uCamY, dCam), dot(uCamZ, dCam)));
    // Convert ray distance t to planar camera Z-depth (t * cosTheta) to match thin-lens focal plane!
    float cosToZ = max(0.2, -dCam.z);

    float zFar = (uFarWallDistM > 0.5 && uFarWallDistM < 59.0) ? uFarWallDistM : 10000.0;

    if (uSceneModel < 0.5) {
      float zGround = (dWorld.y < -0.0008) ? min(zFar, (uCamHeight / (-dWorld.y)) * cosToZ) : zFar;
      float horizBlend = smoothstep(-0.014, 0.004, dWorld.y);
      return mix(zGround, zFar, horizBlend);
    } else {
      float tMin = zFar / cosToZ;
      if (dWorld.y < -0.0008) {
        tMin = min(tMin, uCamHeight / (-dWorld.y));
      } else if (dWorld.y > 0.0008) {
        float ceilH = max(2.8, uCamHeight + 1.45);
        tMin = min(tMin, (ceilH - uCamHeight) / dWorld.y);
      }
      if (abs(dWorld.x) > 0.0008) {
        tMin = min(tMin, uCorridorHalfW / abs(dWorld.x));
      }
      if (dWorld.z < -0.0008) {
        tMin = min(tMin, zFar / (-dWorld.z));
      }
      return max(0.25, tMin * cosToZ);
    }
  }

  float computeCoCRadiusPx(float sceneDist) {
    float maxEdge = max(uBgTexSize.x, uBgTexSize.y);
    // Scale max bokeh radius proportionally to resolution so 4K & 1080p match angular bokeh!
    float maxRadiusPx = clamp(maxEdge * 0.024, 18.0, 96.0);
    if (uSceneModel > 1.5 && uSceneModel < 2.5) {
      return clamp(uManualBlurPx * (maxEdge / 1920.0), 0.0, maxRadiusPx);
    }
    float fPhysM = (uFocal35mm * 0.001) / max(0.5, uCropFactor);
    float sensorWM = 0.036 / max(0.5, uCropFactor);
    float s1 = max(fPhysM + 0.05, uFocusDistM);
    float s2 = max(0.2, sceneDist);
    float cocM = (fPhysM * fPhysM) / (max(0.95, uFNumber) * (s1 - fPhysM)) * abs(s2 - s1) / s2;
    float cocDiaPx = (cocM / sensorWM) * maxEdge;
    return clamp(cocDiaPx * 0.5, 0.0, maxRadiusPx);
  }

  void main() {
    if (uBgOpacity <= 0.002) {
      gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
      return;
    }
    if (uBlurEnabled < 0.5) {
      vec3 rawBg = texture2D(uBgTex, vUv).rgb;
      gl_FragColor = vec4(applyLayerColorAdjustments(rawBg) * uBgOpacity, 1.0);
      return;
    }

    float centerZ = estimateSceneDistance(vUv);
    float centerCoC = computeCoCRadiusPx(centerZ);
    bool isFlatMode = (uSceneModel > 1.5 && uSceneModel < 2.5);
    vec2 invSize = 1.0 / max(uBgTexSize, vec2(64.0));

    // Allow strongly blurred near-foreground objects to spill softly across sharper edges behind them
    float gatherRadius = centerCoC;
    if (!isFlatMode && uHasDepthTex > 0.5 && uSceneModel > 2.5) {
      float probeR = clamp(max(uBgTexSize.x, uBgTexSize.y) * 0.009, 4.0, 24.0);
      vec2 pOffs[4];
      pOffs[0] = vec2( probeR, 0.0) * invSize;
      pOffs[1] = vec2(-probeR, 0.0) * invSize;
      pOffs[2] = vec2(0.0,  probeR) * invSize;
      pOffs[3] = vec2(0.0, -probeR) * invSize;
      for (int p = 0; p < 4; p++) {
        float pz = estimateSceneDistance(clamp(vUv + pOffs[p], 0.002, 0.998));
        if (pz < centerZ - 0.15) {
          float pCoC = computeCoCRadiusPx(pz);
          if (pCoC > gatherRadius) gatherRadius = pCoC;
        }
      }
    }

    if (gatherRadius < 0.15) {
      vec3 sharpBg = texture2D(uBgTex, vUv).rgb;
      gl_FragColor = vec4(applyLayerColorAdjustments(sharpBg) * uBgOpacity, 1.0);
      return;
    }

    const float GOLDEN_ANGLE = 2.39996323;
    const int SAMPLES = 36;
    int activeSamples = uPreviewFast > 0.5 ? 14 : SAMPLES;

    vec3 acc = vec3(0.0);
    float wSum = 0.0;

    vec3 c0 = texture2D(uBgTex, vUv).rgb;
    float l0 = dot(c0, vec3(0.2126, 0.7152, 0.0722));
    float w0 = 1.0 + uBokehHighlight * pow(max(0.0, l0 - 0.62), 2.2) * 4.5;
    acc += c0 * w0;
    wSum += w0;

    float depthTol = max(0.08, centerZ * 0.035);

    for (int i = 1; i <= SAMPLES; i++) {
      if (i > activeSamples) break;
      float fi = float(i);
      float r = sqrt(fi / float(activeSamples)) * gatherRadius;
      float theta = fi * GOLDEN_ANGLE;
      vec2 offUv = vec2(cos(theta), sin(theta)) * r * invSize;
      vec2 tapUv = clamp(vUv + offUv, 0.002, 0.998);

      float depthW = 1.0;
      if (!isFlatMode) {
        float tapZ = estimateSceneDistance(tapUv);
        float tapCoC = computeCoCRadiusPx(tapZ);
        if (tapZ < centerZ - depthTol) {
          // Tap is closer than center: ONLY bleed if the foreground tap itself is blurred enough to reach here!
          // Prevents sharp in-focus foreground from leaking halos into blurred background!
          depthW = smoothstep(r * 0.6, r * 1.1 + 0.5, tapCoC);
        } else {
          // Tap is co-planar or behind center: only gather within center's own CoC radius
          depthW = 1.0 - smoothstep(centerCoC * 0.85, centerCoC + 0.8, r);
        }
      }

      if (depthW > 0.005) {
        vec3 c = texture2D(uBgTex, tapUv).rgb;
        float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
        float bokehW = 1.0 + uBokehHighlight * pow(max(0.0, luma - 0.62), 2.2) * 4.5;
        float w = bokehW * depthW;
        acc += c * w;
        wSum += w;
      }
    }

    vec3 blurred = clamp(acc / max(wSum, 0.001), 0.0, 1.0);
    float blurBlend = smoothstep(0.15, 0.75, gatherRadius);
    vec3 finalBg = mix(c0, blurred, blurBlend);
    gl_FragColor = vec4(applyLayerColorAdjustments(finalBg) * uBgOpacity, 1.0);
  }
`;

export function createBgDofMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: BG_DOF_VERT,
    fragmentShader: BG_DOF_FRAG,
    transparent: false,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      uBgTex: { value: null },
      uBgTexSize: { value: new THREE.Vector2(1600, 900) },
      uBlurEnabled: { value: 0 },
      uBgOpacity: { value: 1.0 },
      uPreviewFast: { value: 0 },
      uCamX: { value: new THREE.Vector3(1, 0, 0) },
      uCamY: { value: new THREE.Vector3(0, 1, 0) },
      uCamZ: { value: new THREE.Vector3(0, 0, 1) },
      uFocalPx: { value: 1000 },
      uFocal35mm: { value: 35 },
      uCamHeight: { value: 1.5 },
      uDepthTex: { value: null },
      uHasDepthTex: { value: 0 },
      uDepthWhiteIsNear: { value: 1 },
      uDepthNearM: { value: 1.0 },
      uDepthFarM: { value: 25.0 },
      uFocusDistM: { value: 4.0 },
      uFNumber: { value: 2.0 },
      uCropFactor: { value: 1.0 },
      uBokehHighlight: { value: 0.65 },
      uSceneModel: { value: 0 },
      uCorridorHalfW: { value: 1.6 },
      uFarWallDistM: { value: 100 },
      uManualBlurPx: { value: 8 },
      ...createLayerAdjUniforms(),
    },
  });
}

/**
 * Fullscreen Blit Shader (copies adjusted Background RenderTarget into Scene RenderTarget).
 */
export const BG_BLIT_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy * 2.0, 0.0, 1.0);
  }
`;

export const BG_BLIT_FRAG = /* glsl */ `
  precision highp float;
  uniform sampler2D uTex;
  varying vec2 vUv;
  void main() {
    gl_FragColor = texture2D(uTex, vUv);
  }
`;

export function createBgBlitMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: BG_BLIT_VERT,
    fragmentShader: BG_BLIT_FRAG,
    transparent: false,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      uTex: { value: null },
    },
  });
}

/**
 * Post-FX Flattened Actor Layer Composite Shader:
 * Composites an offscreen premultiplied RGBA actor layer (character + shadows + contact AO +
 * rim light + outer halo + reflection already flattened together!) onto the scene or transparent
 * export canvas using a single unified master opacity `uLayerOpacity` with ZERO shadow bleed-through!
 */
export const ACTOR_COMPOSITE_FRAG = /* glsl */ `
  precision highp float;
  uniform sampler2D uActorTex;
  uniform float uLayerOpacity;
  varying vec2 vUv;
  void main() {
    vec4 p = texture2D(uActorTex, vUv);
    if (p.a <= 0.0005 || uLayerOpacity <= 0.0005) discard;
    gl_FragColor = p * uLayerOpacity;
  }
`;

export function createActorCompositeMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: BG_BLIT_VERT,
    fragmentShader: ACTOR_COMPOSITE_FRAG,
    transparent: true,
    premultipliedAlpha: true,
    blending: THREE.NormalBlending,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      uActorTex: { value: null },
      uLayerOpacity: { value: 1.0 },
    },
  });
}

/**
 * ============================================================================
 *  Global Finishing & Pro VFX Check-View Shader (v2.0):
 *  Welds Character + Background + Foreground Occlusion into ONE unified lens!
 *   1. Composites crisp real foreground occlusion over character via uOccMaskTex
 *   2. Cross-layer Optical Sun Lens Flare & Anamorphic Streak & Ghost Rings
 *   3. 6 Film Grading Styles (Unifies highlight/shadow color science!)
 *   4. Optical Lens Vignette
 *   5. Live Pro Check Views: 0=Final, 1=Luminance B&W Sketch, 2=Saturation Map
 * ============================================================================
 */
export const GLOBAL_FINISHING_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy * 2.0, 0.0, 1.0);
  }
`;

export const GLOBAL_FINISHING_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D uSceneTex;
  uniform sampler2D uBgTex;
  uniform sampler2D uBgRtTex;
  uniform sampler2D uOccMaskTex;
  uniform float uHasBgTex;
  uniform float uHasBgRtTex;
  uniform float uHasOccMask;
  uniform float uBgOpacity;
  uniform vec2 uTexSize;

  uniform float uEnabled;
  uniform float uGradePreset;   // 0=none, 1=natural-film, 2=clean-japanese, 3=cinematic-teal, 4=warm-sun, 5=rainy-cool
  uniform float uGradeStrength;
  uniform float uVignette;

  uniform float uFlareEnabled;
  uniform vec2 uFlarePos;       // WebGL UV (bottom=0, top=1)
  uniform float uFlareStrength;
  uniform vec3 uFlareColor;

  uniform float uCheckViewMode; // 0=final, 1=luma (B&W sketch), 2=saturation map

  ${LAYER_COLOR_ADJ_GLSL}

  varying vec2 vUv;

  vec3 applyFilmGrade(vec3 c, float preset) {
    float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
    // Smooth Filmic S-curve contrast helper
    vec3 scurve = mix(c, c * c * (3.0 - 2.0 * c), 0.35);

    if (preset < 1.5) {
      // 1: Natural Film (Fuji Classic Chrome vibe: clean cyan sky, warm skin, gentle highlight roll)
      vec3 g = scurve;
      g += (1.0 - luma) * vec3(-0.015, 0.005, 0.025); // slightly cool shadows
      g += luma * vec3(0.022, 0.012, -0.008);        // subtle warm sunlit highs
      float gl = dot(g, vec3(0.2126, 0.7152, 0.0722));
      return clamp(mix(vec3(gl), g, 1.04), 0.0, 1.0);
    } else if (preset < 2.5) {
      // 2: Clean Japanese (Airy lifted cyan shadows, crisp bright highlights)
      vec3 g = pow(max(c, vec3(0.0001)), vec3(0.94));
      g = mix(g, g + vec3(-0.01, 0.022, 0.045) * (1.0 - luma), 0.85);
      float gl = dot(g, vec3(0.2126, 0.7152, 0.0722));
      return clamp(mix(vec3(gl), g, 0.92), 0.0, 1.0);
    } else if (preset < 3.5) {
      // 3: Cinematic Teal & Orange (Deep teal shadows + golden warm highlights)
      vec3 g = mix(c, c * c * (3.0 - 2.0 * c), 0.5);
      vec3 shadowTint = vec3(-0.04, 0.02, 0.055) * pow(1.0 - luma, 1.4);
      vec3 highTint = vec3(0.055, 0.02, -0.03) * pow(luma, 1.3);
      g = g + shadowTint + highTint;
      float gl = dot(g, vec3(0.2126, 0.7152, 0.0722));
      return clamp(mix(vec3(gl), g, 1.08), 0.0, 1.0);
    } else if (preset < 4.5) {
      // 4: Warm Golden Sun (Late afternoon campus warmth)
      vec3 g = scurve;
      g += vec3(0.045, 0.022, -0.025) * (0.35 + luma * 0.65);
      g += vec3(0.01, 0.005, 0.02) * pow(1.0 - luma, 2.0);
      return clamp(g, 0.0, 1.0);
    } else {
      // 5: Rainy Cool Mood (Subtle desaturated steel-blue mood)
      vec3 g = scurve;
      float gl = dot(g, vec3(0.2126, 0.7152, 0.0722));
      g = mix(vec3(gl), g, 0.82);
      g += vec3(-0.02, 0.008, 0.045) * (0.45 + (1.0 - luma) * 0.55);
      return clamp(g, 0.0, 1.0);
    }
  }

  vec3 evaluateLensFlare(vec2 uv, vec2 sunUv, float aspect, vec3 tint) {
    vec2 p = vec2((uv.x - sunUv.x) * aspect, uv.y - sunUv.y);
    float d = length(p);

    // 1. Soft atmospheric sun veiling glow (wraps smoothly across background & hair/shoulders!)
    float veil = exp(-d * 2.6) * 0.42 + exp(-d * 9.5) * 0.55;

    // 2. Subtle optical starburst rays
    float ang = atan(p.y, p.x);
    float rays = pow(abs(cos(ang * 3.0 + 0.35)), 14.0) * exp(-d * 5.2) * 0.35;

    // 3. Soft horizontal anamorphic lens streak
    float streak = exp(-abs(p.y) * 34.0) * exp(-abs(p.x) * 2.2) * 0.24;

    // 4. Symmetric lens ghost rings along axis through frame center (0.5, 0.5)
    vec2 center = vec2(0.5, 0.5);
    vec2 axis = center - sunUv;
    vec3 ghosts = vec3(0.0);

    vec2 g1Pos = center + axis * 0.45;
    float d1 = length(vec2((uv.x - g1Pos.x) * aspect, uv.y - g1Pos.y));
    float ring1 = smoothstep(0.11, 0.09, abs(d1 - 0.08)) * 0.07 + exp(-d1 * 18.0) * 0.08;
    ghosts += vec3(0.75, 0.92, 1.0) * ring1;

    vec2 g2Pos = center + axis * 1.15;
    float d2 = length(vec2((uv.x - g2Pos.x) * aspect, uv.y - g2Pos.y));
    float ring2 = smoothstep(0.06, 0.03, abs(d2 - 0.14)) * 0.06;
    ghosts += vec3(1.0, 0.78, 0.58) * ring2;

    vec2 g3Pos = center - axis * 0.35;
    float d3 = length(vec2((uv.x - g3Pos.x) * aspect, uv.y - g3Pos.y));
    float orb3 = exp(-d3 * 24.0) * 0.11;
    ghosts += vec3(1.0, 0.9, 0.72) * orb3;

    return tint * (veil + rays + streak) + ghosts * mix(vec3(1.0), tint, 0.45);
  }

  void main() {
    vec4 sceneCol = texture2D(uSceneTex, vUv);
    vec3 col = sceneCol.rgb;

    // 1. Composite crisp foreground occlusion cleanly in front of character & shadows
    //    Prefers bgRenderTarget (which already includes Background PS adjustments + DoF bokeh)
    //    so foreground occlusion is 100% seamless with the rendered background!
    if (uHasOccMask > 0.5 && (uHasBgRtTex > 0.5 || uHasBgTex > 0.5) && uBgOpacity > 0.002) {
      float occAlpha = texture2D(uOccMaskTex, vUv).a * uBgOpacity;
      if (occAlpha > 0.002) {
        vec3 fgCol = uHasBgRtTex > 0.5
          ? texture2D(uBgRtTex, vUv).rgb
          : applyLayerColorAdjustments(texture2D(uBgTex, vUv).rgb) * uBgOpacity;
        col = mix(col, fgCol, occAlpha);
      }
    }

    if (uEnabled > 0.5) {
      // 2. Cross-layer Optical Sun Lens Flare (Screen blend so highlights stay silky!)
      if (uFlareEnabled > 0.5 && uFlareStrength > 0.005) {
        float aspect = uTexSize.x / max(1.0, uTexSize.y);
        vec3 flare = evaluateLensFlare(vUv, uFlarePos, aspect, uFlareColor) * uFlareStrength;
        col = 1.0 - (1.0 - col) * (1.0 - clamp(flare, 0.0, 0.92));
      }

      // 3. Global Film Grade LUT (welds background + character + foreground into ONE color space!)
      if (uGradePreset > 0.5 && uGradeStrength > 0.005) {
        vec3 graded = applyFilmGrade(col, uGradePreset);
        col = mix(col, graded, uGradeStrength);
      }

      // 4. Natural Optical Lens Vignette
      if (uVignette > 0.005) {
        vec2 centered = (vUv - 0.5) * 2.0;
        float distSq = dot(centered, centered);
        float vig = 1.0 - smoothstep(0.45, 2.2, distSq) * (uVignette * 0.68);
        col *= vig;
      }
    }

    // 5. Pro VFX Check Views (Live Preview Inspection ONLY; always 0 during export!)
    if (uCheckViewMode > 0.5 && uCheckViewMode < 1.5) {
      // 1: Luminance B&W Sketch Check (instantly exposes black-point/contrast mismatch!)
      float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = vec3(luma);
    } else if (uCheckViewMode >= 1.5) {
      // 2: HSV Saturation Check Map (brighter = higher saturation, instantly exposes over-saturated anime skin/clothes!)
      float maxC = max(col.r, max(col.g, col.b));
      float minC = min(col.r, min(col.g, col.b));
      float sat = maxC > 0.001 ? (maxC - minC) / maxC : 0.0;
      // Subtle cyan-to-amber visual emphasis when saturation exceeds 0.65
      vec3 satVis = mix(vec3(sat), vec3(1.0, 0.45, 0.15), smoothstep(0.62, 0.95, sat) * 0.65);
      col = satVis;
    }

    gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
  }
`;

export function createGlobalFinishingMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: GLOBAL_FINISHING_VERT,
    fragmentShader: GLOBAL_FINISHING_FRAG,
    transparent: false,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      uSceneTex: { value: null },
      uBgTex: { value: null },
      uBgRtTex: { value: null },
      uOccMaskTex: { value: null },
      uHasBgTex: { value: 0 },
      uHasBgRtTex: { value: 0 },
      uHasOccMask: { value: 0 },
      uBgOpacity: { value: 1.0 },
      uTexSize: { value: new THREE.Vector2(1600, 900) },
      uEnabled: { value: 1 },
      uGradePreset: { value: 0 },
      uGradeStrength: { value: 0.45 },
      uVignette: { value: 0.15 },
      uFlareEnabled: { value: 0 },
      uFlarePos: { value: new THREE.Vector2(0.82, 0.84) },
      uFlareStrength: { value: 0.45 },
      uFlareColor: { value: hexToSrgbVec3('#fff3d6') },
      uCheckViewMode: { value: 0 },
      ...createLayerAdjUniforms(),
    },
  });
}
