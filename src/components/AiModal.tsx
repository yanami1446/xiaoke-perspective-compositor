import React, { useRef, useState } from 'react';
import {
  CheckCircle2,
  Compass,
  Cpu,
  Image as ImageIcon,
  Layers,
  Loader2,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  analyzeSceneWithAiVision,
  loadAiConfig,
  requestAiDepthMap,
  saveAiConfig,
  type DepthFetchResult,
} from '../services/aiBridge';
import type {
  AiConfigState,
  AiProviderKind,
  DepthMapState,
  DepthModelKey,
  Point2D,
  RelightingSettings,
} from '../types';

interface AiModalProps {
  open: boolean;
  onClose: () => void;
  bgElement: HTMLImageElement | HTMLVideoElement | null;
  footNorm: Point2D;
  headNorm: Point2D;
  depthMap: DepthMapState;
  onChangeDepthMap: (updater: (prev: DepthMapState) => DepthMapState) => void;
  onLoadDepthImageUrl: (
    url: string,
    name: string,
    meta?: Partial<Pick<DepthMapState, 'isMetric' | 'nearMeters' | 'farMeters' | 'whiteIsNear'>>,
    autoSolvePerspective?: boolean
  ) => void;
  onAutoSolvePerspectiveFromDepth: () => void;
  onClearDepthMap: () => void;
  onApplyAiLighting: (
    patch: Partial<RelightingSettings>,
    summary: string,
    suggestedFocal35mm?: number,
    suggestedSlopeDeg?: number
  ) => void;
}

type AiTab = 'depth' | 'vision';

export function AiModal({
  open,
  onClose,
  bgElement,
  footNorm,
  headNorm,
  depthMap,
  onChangeDepthMap,
  onLoadDepthImageUrl,
  onAutoSolvePerspectiveFromDepth,
  onClearDepthMap,
  onApplyAiLighting,
}: AiModalProps) {
  const depthInputRef = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<AiTab>('depth');
  const [cfg, setCfg] = useState<AiConfigState>(() => loadAiConfig());
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [resultMsg, setResultMsg] = useState<string | null>(null);

  if (!open) return null;

  const updateCfg = (patch: Partial<AiConfigState>) => {
    setCfg((prev) => {
      const next = { ...prev, ...patch };
      saveAiConfig(next);
      return next;
    });
  };

  const handleDepthFile = (file: File) => {
    const url = URL.createObjectURL(file);
    onLoadDepthImageUrl(url, file.name);
    setResultMsg(`已加载本地深度图「${file.name}」，可立即开启自动前景遮挡或 AI 真实深度景深！`);
    setErrorMsg(null);
  };

  const handleFetchAiDepth = async (andSolvePerspective: boolean) => {
    if (!bgElement) {
      setErrorMsg('请先导入实拍背景素材');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setResultMsg(null);
    try {
      const res: DepthFetchResult = await requestAiDepthMap(cfg, bgElement);
      const label = res.isMetric
        ? `AI Metric真实米制 (${res.modelKey})`
        : `AI 深度图 (${res.modelKey})`;
      onLoadDepthImageUrl(
        res.url,
        label,
        {
          isMetric: res.isMetric,
          nearMeters: res.nearMeters,
          farMeters: res.farMeters,
          whiteIsNear: res.whiteIsNear,
        },
        andSolvePerspective
      );
      setResultMsg(
        `${label} 已生成${res.inferMs ? ` (${res.inferMs.toFixed(0)}ms)` : ''}！${
          res.isMetric ? `真实米制区间 ${res.nearMeters}m ~ ${res.farMeters}m，` : ''
        }${andSolvePerspective ? '已同步自动拟合地平线与3D地面！' : '可点下方一键免拉线自动定透视。'}${
          res.clippedFar
            ? ' ⚠️ 远景已触及 20m 上限截断，若为室外场景建议切换 Metric Outdoor (80m)！'
            : ''
        }`
      );
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRunVisionAnalysis = async () => {
    if (!bgElement) {
      setErrorMsg('请先导入实拍背景素材');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setResultMsg(null);
    try {
      const res = await analyzeSceneWithAiVision(cfg, bgElement, footNorm, headNorm);
      onApplyAiLighting(
        res.relightingPatch,
        res.summary,
        res.suggestedFocal35mm,
        res.suggestedSlopeDeg
      );
      setResultMsg(
        `AI 诊断已应用：${res.summary}${
          res.suggestedFocal35mm ? `（参考焦段 ${res.suggestedFocal35mm}mm` : ''
        }${
          res.suggestedSlopeDeg !== undefined
            ? `${res.suggestedFocal35mm ? ' · ' : '（'}参考坡度 ${res.suggestedSlopeDeg}°）`
            : res.suggestedFocal35mm
            ? '）'
            : ''
        }`
      );
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose()}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="card-title-left" style={{ fontSize: 15, fontWeight: 700 }}>
            <Cpu size={16} />
            AI 扩展接口 &amp; 深度图引擎 (可选插件)
          </div>
          {!busy && (
            <button className="btn btn-sm" onClick={onClose}>
              <X size={14} />
            </button>
          )}
        </div>

        <div className="seg-group">
          <button
            className={`seg-btn ${tab === 'depth' ? 'active' : ''}`}
            onClick={() => setTab('depth')}
          >
            <Layers size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
            深度图 (自动遮挡 + 真景深)
          </button>
          <button
            className={`seg-btn ${tab === 'vision' ? 'active' : ''}`}
            onClick={() => setTab('vision')}
          >
            <Sparkles size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
            视觉大模型智能打光接口
          </button>
        </div>

        <div className="modal-body">
          {tab === 'depth' ? (
            <>
              <div className="file-meta" style={{ lineHeight: 1.6 }}>
                导入一张灰度深度图（如手机人像深度、Depth-Anything-V2、ComfyUI 导出），即可解锁：
                <br />• <strong>全自动像素级前景遮挡</strong>（树枝/栏杆/楼梯扶手按 3D 距离自动挡住角色，多角色前后穿梭各自独立遮挡！）
                <br />• <strong>逐像素真实物理景深</strong>（竹林、山地、楼梯散景无懈可击）
              </div>

              <input
                ref={depthInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleDepthFile(f);
                  e.target.value = '';
                }}
              />

              <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8 }}>
                <button
                  className="btn btn-primary"
                  onClick={() => depthInputRef.current?.click()}
                >
                  <Upload size={14} />
                  导入本地深度图 PNG / JPG
                </button>
                {depthMap.url && (
                  <button className="btn btn-danger" onClick={onClearDepthMap}>
                    <Trash2 size={14} />
                    移除
                  </button>
                )}
              </div>

              {depthMap.url && (
                <div className="sub-feature-box">
                  <div className="card-title">
                    <span className="card-title-left" style={{ fontSize: 12 }}>
                      <ImageIcon size={13} />
                      已挂载：{depthMap.name}
                    </span>
                    <label className="toggle-row" style={{ gap: 5, fontSize: 11.5 }}>
                      <span>启用深度引擎</span>
                      <input
                        type="checkbox"
                        checked={depthMap.enabled}
                        onChange={(e) =>
                          onChangeDepthMap((p) => ({ ...p, enabled: e.target.checked }))
                        }
                      />
                    </label>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    <label className="toggle-row">
                      <span>自动深度前景遮挡</span>
                      <input
                        type="checkbox"
                        checked={depthMap.autoOcclusionEnabled}
                        onChange={(e) =>
                          onChangeDepthMap((p) => ({
                            ...p,
                            autoOcclusionEnabled: e.target.checked,
                          }))
                        }
                      />
                    </label>
                    <label className="toggle-row">
                      <span>驱动物理景深虚化</span>
                      <input
                        type="checkbox"
                        checked={depthMap.useForDof}
                        onChange={(e) =>
                          onChangeDepthMap((p) => ({ ...p, useForDof: e.target.checked }))
                        }
                      />
                    </label>
                  </div>

                  <label className="toggle-row">
                    <span>亮白代表近处 / 暗黑代表远处 (Depth-Anything 标准)</span>
                    <input
                      type="checkbox"
                      checked={depthMap.whiteIsNear}
                      onChange={(e) =>
                        onChangeDepthMap((p) => ({ ...p, whiteIsNear: e.target.checked }))
                      }
                    />
                  </label>

                  <div className="field-row">
                    <div className="field-label">
                      <span>最近距离 / 最远距离映射 (米)</span>
                      <span className="field-value">
                        {depthMap.nearMeters.toFixed(1)}m ~ {depthMap.farMeters.toFixed(0)}m
                      </span>
                    </div>
                    <div className="dual-slider">
                      <input
                        type="range"
                        min={0.3}
                        max={6}
                        step={0.1}
                        value={depthMap.nearMeters}
                        onChange={(e) =>
                          onChangeDepthMap((p) => ({ ...p, nearMeters: Number(e.target.value) }))
                        }
                      />
                      <input
                        type="range"
                        min={6}
                        max={80}
                        step={1}
                        value={depthMap.farMeters}
                        onChange={(e) =>
                          onChangeDepthMap((p) => ({ ...p, farMeters: Number(e.target.value) }))
                        }
                      />
                    </div>
                  </div>

                  {depthMap.autoOcclusionEnabled && (
                    <div className="field-row">
                      <div className="field-label">
                        <span>遮挡前后微调偏置 / 边缘羽化 (米)</span>
                        <span className="field-value">
                          {depthMap.occlusionBiasMeters >= 0 ? '+' : ''}
                          {depthMap.occlusionBiasMeters.toFixed(2)}m ·{' '}
                          {depthMap.occlusionSoftnessMeters.toFixed(2)}m
                        </span>
                      </div>
                      <div className="dual-slider">
                        <input
                          type="range"
                          min={-3}
                          max={3}
                          step={0.05}
                          value={depthMap.occlusionBiasMeters}
                          onChange={(e) =>
                            onChangeDepthMap((p) => ({
                              ...p,
                              occlusionBiasMeters: Number(e.target.value),
                            }))
                          }
                        />
                        <input
                          type="range"
                          min={0.03}
                          max={1.2}
                          step={0.02}
                          value={depthMap.occlusionSoftnessMeters}
                          onChange={(e) =>
                            onChangeDepthMap((p) => ({
                              ...p,
                              occlusionSoftnessMeters: Number(e.target.value),
                            }))
                          }
                        />
                      </div>
                    </div>
                  )}

                  <button
                    className="btn btn-primary btn-sm btn-block"
                    onClick={() => {
                      onAutoSolvePerspectiveFromDepth();
                      setResultMsg('已由深度图 3D 点云自动拟合地平线、机位高度并统一深度遮挡米制！');
                    }}
                  >
                    <Compass size={13} />
                    由当前深度图一键自动定透视 (免拉参考线 + 统一遮挡米制)
                  </button>
                </div>
              )}

              <hr className="panel-divider" />

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <div className="field-row">
                  <div className="field-label">
                    <span>本地 RTX 深度模型</span>
                  </div>
                  <select
                    className="modal-select"
                    value={cfg.depthModel}
                    onChange={(e) => updateCfg({ depthModel: e.target.value as DepthModelKey })}
                  >
                    <option value="base">Base — 高速相对深度 (0.16s 已缓存)</option>
                    <option value="metric-outdoor">Metric 室外真实米制 (广场/竹林/山地)</option>
                    <option value="metric-indoor">Metric 室内真实米制 (楼道/教室)</option>
                    <option value="large">Large — 高精度细节 (树枝/栏杆)</option>
                  </select>
                </div>
                <div className="field-row">
                  <div className="field-label">
                    <span>深度服务地址 (Endpoint)</span>
                  </div>
                  <input
                    type="text"
                    className="text-input"
                    placeholder="http://127.0.0.1:8000/predict_depth"
                    value={cfg.depthEndpoint}
                    onChange={(e) => updateCfg({ depthEndpoint: e.target.value })}
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <button
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => handleFetchAiDepth(true)}
                >
                  {busy ? <Loader2 size={14} className="spin" /> : <Compass size={14} />}
                  一键生成深度 + 自动定透视
                </button>
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() => handleFetchAiDepth(false)}
                >
                  {busy ? <Loader2 size={14} className="spin" /> : <Cpu size={14} />}
                  仅生成深度图 (保留当前透视)
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="file-meta" style={{ lineHeight: 1.6 }}>
                可接入任意支持视觉输入的 API（OpenAI 兼容接口如 Qwen-VL / GPT-4o / 本地 Ollama / SiliconFlow，或原生 Gemini API / 自定义 Webhook）。密钥仅保存在你本机浏览器中。
              </div>

              <div className="field-row">
                <div className="field-label">
                  <span>接口协议类型</span>
                </div>
                <select
                  className="modal-select"
                  value={cfg.provider}
                  onChange={(e) => {
                    const p = e.target.value as AiProviderKind;
                    if (p === 'gemini') {
                      updateCfg({
                        provider: p,
                        endpoint: 'https://generativelanguage.googleapis.com/v1beta',
                        model: 'gemini-2.0-flash',
                      });
                    } else if (p === 'openai-compatible') {
                      updateCfg({
                        provider: p,
                        endpoint: 'https://api.openai.com/v1/chat/completions',
                        model: 'gpt-4o-mini',
                      });
                    } else {
                      updateCfg({
                        provider: p,
                        endpoint: 'http://127.0.0.1:8188/webhook/analyze',
                      });
                    }
                  }}
                >
                  <option value="openai-compatible">OpenAI 兼容视觉接口 (GPT-4o / Qwen-VL / Ollama)</option>
                  <option value="gemini">Google Gemini 原生视觉接口</option>
                  <option value="custom-webhook">自定义本地 Webhook / ComfyUI 桥接</option>
                </select>
              </div>

              <div className="field-row">
                <div className="field-label">
                  <span>API 地址 (Endpoint URL)</span>
                </div>
                <input
                  type="text"
                  className="text-input"
                  value={cfg.endpoint}
                  onChange={(e) => updateCfg({ endpoint: e.target.value })}
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <div className="field-row">
                  <div className="field-label">
                    <span>模型名称 (Model)</span>
                  </div>
                  <input
                    type="text"
                    className="text-input"
                    value={cfg.model}
                    onChange={(e) => updateCfg({ model: e.target.value })}
                  />
                </div>
                <div className="field-row">
                  <div className="field-label">
                    <span>API Key (本地服务可留空)</span>
                  </div>
                  <input
                    type="password"
                    className="text-input"
                    placeholder="sk-..."
                    value={cfg.apiKey}
                    onChange={(e) => updateCfg({ apiKey: e.target.value })}
                  />
                </div>
              </div>

              <button
                className="btn btn-primary btn-block"
                disabled={busy}
                onClick={handleRunVisionAnalysis}
              >
                {busy ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
                发送当前实拍帧，由 AI 诊断并一键应用专业打光参数
              </button>
            </>
          )}

          {errorMsg && <div className="warn-banner">{errorMsg}</div>}
          {resultMsg && (
            <div className="success-box">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700 }}>
                <CheckCircle2 size={14} />
                {resultMsg}
              </div>
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button className="btn" disabled={busy} onClick={onClose}>
            完成关闭
          </button>
        </div>
      </div>
    </div>
  );
}
