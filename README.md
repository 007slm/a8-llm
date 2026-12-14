# A8-LLM 本地便携大模型推理环境

专为 **Windows x64 + RTX 4070 Ti（12 GiB 显存，Ada `sm_89`）+ 64 GiB 内存** 定制的零污染、国内镜像加速本地推理脚手架。

> **为什么没有用原推文里的 Basalt？**  
> Basalt 官方硬性要求 NVIDIA Blackwell 50 系显卡（`sm_120`），RTX 4070 Ti（`sm_89`）无法运行。本仓采用同一原帖推荐的 30/40 系高速引擎 **Strata**（便携 CLI，不装桌面 EXE、不污染 `C:\Users` 与全局 PATH），配合 **Qwen4-35B-A3B** 模型运行，同时在 `engines/` 预留扩展槽，后续随时可并行接入 `llama.cpp`。

## 目录结构

```text
e:\a8-llm\
├── manifest.json          # 锁定引擎/模型精确版本号、字节数、SHA256 与国内加速源
├── package.json           # npm 快捷指令（零外部依赖，直接用 Node.js 24 原生能力）
├── scripts/
│   ├── preflight.mjs      # 硬件/CUDA 驱动/磁盘与国内镜像延迟体检（只读）
│   ├── download.mjs       # 国内加速源下载、Range 断点续传、SHA256 校验与解压就位
│   ├── start.mjs          # 隔离环境变量启动 OpenAI + Anthropic 兼容本地服务
│   └── bench.mjs          # 健康探测、对话冒烟与 prefill/decode tok/s + 显存测速
├── engines/               # 便携引擎槽位（strata 主战，预留 llama-cpp 槽位）
├── models/                # 本地模型权重目录（Qwen4-35B-A3B + PLE + MTP + Tokenizer）
├── runtime/               # 隔离的 Strata 运行状态目录（LOCALAPPDATA/APPDATA 重定向）
└── logs/                  # 测速历史与运行日志
```

---

## 三步使用流程

### 第 1 步：体检与预览计划（不下载、不启动）

```powershell
# 1. 检查显卡/CUDA/内存/磁盘与国内加速源连通性
node scripts/preflight.mjs

# 2. 演练完整下载计划（确认国内镜像直链、文件大小与 SHA256，不落盘大文件）
node scripts/download.mjs --dry-run

# 如需对比高精度 Balanced 档位（借 64 GiB 内存卸载部分专家），可先演练：
node scripts/download.mjs --dry-run --pack balanced --ple q8
```

### 第 2 步：手动触发国内镜像下载（支持断点续传 + SHA256 强校验）

```powershell
# 默认下载：Strata 便携引擎 (CUDA 13) + Qwen4 Compact (11.49 GB) + PLE-Q4 (11.52 GB) + MTP (375 MB) + Tokenizer
node scripts/download.mjs

# 或者分步下载：先下引擎（约 782 MB），再下模型
node scripts/download.mjs --target engine
node scripts/download.mjs --target model --pack compact --ple q4
```

**国内源切换参数**：
- `--mirror cn`（默认）：模型优先走 **ModelScope 魔搭阿里云 CDN**（实测 25–45 MB/s），引擎走 `gh-proxy.org` / `gh-proxy.com`，失败自动回退 `hf-mirror.com` 或直连；
- `--mirror auto`：按实测 `HEAD` 延迟自动挑选最快的可用源；
- `--mirror direct`：直连 GitHub / Hugging Face；
- 支持环境变量 `GH_MIRROR_PREFIX` 与 `HF_ENDPOINT` 自定义镜像地址。

### 第 3 步：启动本地服务与吞吐验收

```powershell
# 预览启动参数（不启动）
node scripts/start.mjs --plan

# 脱离终端后台常驻启动（推荐，自动等待端口就绪并复检；默认监听 http://127.0.0.1:8080）
node scripts/start.mjs --detached

# 浏览器直接访问内置 Web UI：http://127.0.0.1:8080
# 另开终端执行健康检查与吞吐测速（输出 TTFT、tok/s 与 4070 Ti 显存占用）
node scripts/bench.mjs

# 查看 OpenCode / Claude Code 官方接入配置
node scripts/start.mjs --connect opencode

# 查看状态 / 停止服务
node scripts/start.mjs --status
node scripts/start.mjs --stop
```

## 档位选择建议（4070 Ti 12 GiB + 64 GiB DDR4）

| 档位 | 主权重 | 必配查找表（0 显存） | next-token 一致率 | 适用场景 |
| :--- | :---: | :---: | :---: | :--- |
| **`compact`（默认）** | `11.49 GB` | `PLE-Q4` (`11.52 GB`) | `89.3%` | 12 GiB 显存极限速度（日常编码/对话首选） |
| **`balanced`** | `22.64 GB` | `PLE-Q4` 或 `PLE-Q8_0` | `96.8%` | 质量极接近原版，溢出专家走 64 GiB 内存卸载（建议先用 `bench.mjs` 实测 DDR4 带宽下的 tok/s） |
