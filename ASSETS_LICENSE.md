# Assets & Third-Party Models License / 资产与第三方模型许可说明

本仓库采用**代码与角色美术资产分离**的双重许可模式：

---

## 1. 源代码许可（MIT）

本仓库中的所有程序源代码（包括 `src/`、`server.mjs`、`serve_dist.ps1`、`南小科_AI深度服务/depth_server.py`、`南小科_AI深度服务/sfm_worker.py` 及构建/启动脚本）采用 **MIT License** 开源，详见根目录 [`LICENSE`](./LICENSE)。

---

## 2. 默认角色立绘资产许可（CC BY-NC 4.0，禁止商用）

以下角色图片资产独立授权，**不适用 MIT 许可，严禁任何商业用途**：

- `public/default_character.png`（虚拟形象「南小科」默认立绘）

- **权利归属**：南方科技大学学生新闻社（SUSTech Student News Agency）
- **来源说明**：该角色正视基准立绘由 Google Gemini（Nano Banana 3）生成。
- **许可协议**：[Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)](https://creativecommons.org/licenses/by-nc/4.0/)
  - 允许：个人学习、学术研究、校园非营利宣传与保留署名的非商业开源展示。
  - 禁止：任何形式的商业用途、收费服务、商业广告或周边商品售卖。
  - 如需将本工具用于商业项目，请自行替换为拥有合法商用授权的人物/立牌素材，不要使用默认立绘。

---

## 3. 运行时按需下载的第三方 AI 模型与外部工具

本仓库**不包含**任何第三方模型权重或二进制安装包；在启用本地 AI 深度与 COLMAP 3D 反求服务时，相关组件由用户本机自行安装或在首次运行时从官方/镜像源按需拉取，请遵守各自的上游许可：

- **Depth-Anything-V2**（由 `transformers` 按需从 HuggingFace 拉取）：
  - `depth-anything/Depth-Anything-V2-Small-hf`：**Apache-2.0**
  - `depth-anything/Depth-Anything-V2-Base-hf`、`Large-hf`、`Metric-Indoor-Base-hf`、`Metric-Outdoor-Base-hf`：**CC BY-NC 4.0（仅限非商业使用）**
- **COLMAP / pycolmap**：**BSD-3-Clause**
- **FFmpeg**：由系统环境变量调用（未打包进本仓库），遵循其官网对应发行版许可（LGPL / GPL）。
- 前端核心依赖（React、Three.js、Vite）：**MIT**；Lucide React：**ISC**。
