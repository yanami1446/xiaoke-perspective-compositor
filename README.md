# 南小科 · 溶 v3.3（多角色 3D 实景透视、多轨剪辑与电影级溶图工作台）

> 由 **南方科技大学学生新闻社（SUSTech Student News Agency）** 研发(并非) (哈基米神力说是)的本地 WebGL2 + Three.js 2D/3D 实景融合合成工作台。  
> 集成 **Premiere Pro 风格多轨素材剪辑时间轴**、**COLMAP 全局 3D 场景与 6DoF 运镜反求**、**Depth-Anything-V2 像素级自动遮挡与物理散景景深**、**Photoshop 级独立图层精修**、**Lightroom 级双直方图溶图打光**，以及 **本地 FFmpeg / NVENC 多格式视频渲染与 Premiere Pro `.xml` 分轨工程导出**。

> 本人计算机基础近乎棍木，纯swarm it开发，石山之处请多多海涵。也希望新闻社同学和南小科工作室的同学有机会帮忙多多优化。
<img width="1856" height="963" alt="image" src="https://github.com/user-attachments/assets/ed230594-f38d-4d5b-b685-3d63c3e2c2d3" />

---

## 一、核心功能一览

### 1. Premiere Pro 风格多轨素材剪辑时间轴
- **多轨可视化编排**
- **完整 NLE 剪辑操作**
- **全链路同步**

### 2. 大素材实时流畅渲染 & 一键 NVENC 轻量代理
- **60 FPS 零 React 重绘直接 GPU 播放**。
- **一键轻量代理**

### 3. COLMAP 3D 运镜反求 & AI 深度遮挡
- **COLMAP 全局 3D 反求**：针对实拍运镜视频一次性解算等效焦距、6DoF/3DoF 相机轨迹与稀疏 3D 地面点云，支持零重跑实时 `WorldAlign` 姿态微调。
- **Depth-Anything-V2 深度管线**：支持 Base / Large / Metric Outdoor / Metric Indoor 深度图推理，自动驱动像素级前景遮挡、深度自动透视标定与真实物理景深。

### 4. 溶图工作流
1. **透视与坡面标定**：一点/两点透视、自由地平线、楼梯/山地坡度倾角（`-35° ~ +35°`）、COLMAP 3D 反求或 AI 深度自动定透视。
2. **真实米制尺标定**：竖直参照物、地面距尺或机位离地高度三选一。
3. **多角色 3D 站位**：导入多个透明 PNG / WebM 角色立牌，脚底轴心三轴旋转（Yaw / Pitch / Roll），按 3D 距离自动前后遮挡。
4. **溶图光影 & PS 图层精修**：Lightroom 级双直方图自动打光、视频动态跟光、屋檐阴影分割线、色阶/5 点 RGB 曲线/色彩平衡、AI 深度与手动钢笔前景遮挡。
5. **构图裁剪与多格式导出**：PNG 原分辨率直出、本地 FFmpeg/NVENC 硬件加速渲染（H.264 / H.265 / ProRes 422 & 4444 / VP9 Alpha / PNG 序列）以及一键导出 Premiere Pro 分轨 `.xml` 工程包。

---

## 二、快速启动

### 环境要求
- **Node.js 18+**（前端构建与本地服务 `server.mjs`）
- **FFmpeg**（可选但强烈推荐：加入系统 `PATH` 后启用本地视频渲染、轻量代理、PR 工程导出与 COLMAP 抽帧；配备 NVIDIA 显卡自动启用 NVENC 硬件编码）
- **Python 3.10+**（可选：仅在使用本地 AI 深度图与 COLMAP 3D 运镜反求时需要）

### 1. 启动前端工作台与本地导出服务

```bash
npm install
npm run build
node server.mjs 18129
```

- Windows 用户也可直接双击根目录的 **`启动透视合成.cmd`**（首次未构建时会自动执行 `npm install && npm run build`）。
- 启动后在浏览器打开 `http://127.0.0.1:18129/`；导出成品默认保存在本地 `exports/` 目录（已被 `.gitignore` 忽略）。
- 前端开发热重载模式：`npm run dev`。

### 2. （可选）启动本地 AI 深度与 COLMAP 3D 服务

详见 [`南小科_AI深度服务/README.md`](./南小科_AI深度服务/README.md)：

```bash
cd 南小科_AI深度服务
pip install -r requirements.txt
python depth_server.py
```

首次运行将自动从 HuggingFace（或中国大陆镜像 `hf-mirror.com`）按需下载 Depth-Anything-V2 权重至 `南小科_AI深度服务/models/`，随后即可离线复用。

---

## 三、开源协议与版权声明

本仓库采用**代码与角色资产分离**的双重许可，详见 [`ASSETS_LICENSE.md`](./ASSETS_LICENSE.md)：

1. **源代码（[`LICENSE`](./LICENSE)）**：采用 **MIT License** 开源。
2. **默认角色立绘（`public/default_character.png`）**：人物形象版权归 **南方科技大学学生新闻社（SUSTech Student News Agency）** 所有，由 Google Gemini（Nano Banana 3）生成，采用 **`CC BY-NC 4.0`**，**仅限非商业使用，严禁商用**。
3. **第三方运行时模型**：Depth-Anything-V2 模型权重不包含在本仓库中，由用户按需拉取（`Small` 为 Apache-2.0，`Base`/`Large`/`Metric` 为 CC BY-NC 4.0）。
