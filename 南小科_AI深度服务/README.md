# 南小科 · 本地 AI 深度图 & COLMAP 3D 场景反求服务

基于 **PyTorch + Transformers（Depth-Anything-V2）** 与 **pycolmap（COLMAP / GLOMAP）** 的本地推理服务，为 **南小科 · 溶 v3.3** 提供像素级单目深度估计与 6DoF/3DoF 相机运镜反求能力。

---

## 一、环境安装

建议 Python 3.10 ~ 3.12（推荐配备 NVIDIA CUDA 显卡以获得亚秒级推理速度；无独显也可自动回退至 CPU）。

```bash
# 1. 如使用 NVIDIA 显卡，请先按本机 CUDA 版本安装 PyTorch（见 https://pytorch.org/get-started/locally/）
# 2. 安装依赖
pip install -r requirements.txt
```

> 如需使用视频 3D 运镜反求（`sfm_worker.py`），还需确保系统已安装 **FFmpeg** 并加入环境变量 `PATH`。

---

## 二、启动方式

### 方式 A：在「南小科 · 溶 v3.3」工作台内一键直连（推荐）
1. Windows 可直接双击以下任一脚本启动服务（首次运行会自动从 HuggingFace 下载对应权重到本目录 `models/` 下，之后离线复用）：
   - **`启动AI深度服务.cmd`**：日常高速 `Base` 相对深度模型
   - **`启动AI深度服务_室外米制Metric.cmd`**：室外真实米制深度（0~80m）
   - **`启动AI深度服务_室内米制Metric.cmd`**：室内/楼道真实米制深度（0~20m）
   - **`启动AI深度服务_高精度Large.cmd`**：高精度 `Large` 相对深度模型（细节最锐利）
2. 跨平台命令行启动：
   ```bash
   NX_DEPTH_MODEL=base python depth_server.py
   ```
3. 保持服务终端开启，回到 **溶 v3.3** 前端工作台点击顶部 **`AI/深度`** 即可调用 `http://127.0.0.1:8000/predict_depth` 或在步骤 1 启动 COLMAP 3D 反求。

### 方式 B：浏览器拖图直出深度图 PNG
服务启动后，浏览器打开 `http://127.0.0.1:8000/`，拖入任意图片即可生成同分辨率灰度深度图 PNG（白近黑远）。

### 方式 C：命令行批量出图
```bash
python depth_server.py --input "照片或文件夹路径"
```
会在原文件旁生成 `*_depth.png`。

---

## 三、网络镜像与模型许可提示

- **HuggingFace 镜像设置**：`depth_server.py` 与 `.cmd` 脚本默认在未设置 `HF_ENDPOINT` 时使用中国大陆镜像 `https://hf-mirror.com` 以加速首次权重下载。如身处海外网络，启动前设置 `HF_ENDPOINT=https://huggingface.co` 即可直连官方源。
- **模型权重许可**：Depth-Anything-V2 的 `Small` 权重采用 Apache-2.0，`Base` / `Large` / `Metric` 权重采用 **CC BY-NC 4.0（非商业许可）**。本仓库不打包模型权重文件，由用户按需拉取并遵守上游许可。
