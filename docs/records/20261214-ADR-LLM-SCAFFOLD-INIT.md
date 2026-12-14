# ADR：A8-LLM 本地便携推理脚手架初始化与运行边界

- **日期**：2026-12-14
- **状态**：已落地（当时有效）
- **域**：README.md
- **取代**：无

---

## 1. 问题与目标

- **约束与现象**：宿主机配置为 Windows x64 + NVIDIA RTX 4070 Ti（12 GiB 显存，Ada `sm_89` 架构）+ 64 GiB 系统内存。官方 Basalt 推理引擎仅支持 Blackwell 50 系显卡（`sm_120`），无法在 4070 Ti 运行；同时需避免安装全局桌面程序或污染系统 `PATH` 与 `C:\Users` 目录，并适配国内网络环境高速拉取数十 GB 模型权重。
- **目标与非目标**：构建零第三方依赖的 Node.js 便携脚手架（`manifest.json` + 5 个 `scripts/*.mjs`），覆盖硬件镜像体检、国内镜像断点下载与 SHA256 校验解压、隔离目录启停服务与吞吐测速；不将模型权重、引擎二进制及运行期缓存（`downloads/`、`engines/strata/`、`models/`、`packs/`、`runtime/`、`logs/`）纳入 Git 仓库。

## 2. 核心设计与结论

- **最终决定 / 契约**：
  - 采用便携版 **Strata**（`strata-control` + `strata-q4-lite`）配合 `Qwen4-35B-A3B`（默认 `Compact` 权重 + `PLE-Q4` 查找表 + `MTP` 草稿加速头），通过 `manifest.json` 锁定精确版本号、字节数、SHA256 与国内加速源清单。
  - `scripts/start.mjs` 仅保留内置 `control/python/python.exe` + `control/strata.py` 单一启动路径，并通过环境变量（`LOCALAPPDATA`、`APPDATA`、`STRATA_DATA_DIR`、`STRATA_NO_PATH=1`、`PYTHONNOUSERSITE=1`）完全隔离运行状态；`--detached` 脱离启动经 WMI 创建进程后，执行 90 秒有界探测 + launcher PID 存活监测 + 就绪后 2 秒防闪退复检，失败一律输出第一现场启动日志尾部。
  - `scripts/download.mjs` 与 `scripts/preflight.mjs` 共用 `scripts/lib/common.mjs` 唯一镜像排序（`orderMirrors`）与白名单校验（`assertMirrorMode`）；流式断点下载采用 Node.js 原生 `node:stream/promises` `pipeline` 防错误路径句柄泄漏；组件目录挂载优先使用原生 `fsp.symlink(..., 'junction')`，仅在文件系统明确不支持（`ENOTSUP` / `EOPNOTSUPP` / `EXDEV`）时降级复制；磁盘空间查询采用 Fail-Closed 策略，不静默放行查询失败。
  - `scripts/bench.mjs` 对流式请求设置 180 秒超时，SSE `data:` JSON 解析失败直接携带原始片段与 `cause` 抛错，不静默产出 `0 tok/s` 脏记录。
- **否决备选与代价**：
  - 否决 Basalt：硬件架构 `sm_120` 不兼容 RTX 4070 Ti（`sm_89`）。
  - 否决保留 `strata.cmd` / `cmd.exe` 回退分支：`strata.cmd` 在内置 Python 缺失时会回落查找宿主机全局 Python，击穿零污染隔离边界，且 `cmd.exe` 存在 `=` 参数拆分隐患。
- **重评触发条件**：宿主机更换为 50 系以上 Blackwell 显卡，或需并行托管 Strata 白名单之外的通用 GGUF / Embedding / Reranker 模型时，可在预留的 `engines/llama-cpp/` 槽位扩展评估。

## 3. 当时验证范围

- **已验证**：
  - 全部 5 个 `.mjs` 脚本通过 `node --check` 语法检查，`manifest.json` / `package.json` 通过 JSON 解析校验。
  - 实机运行 `node scripts/preflight.mjs`、`node scripts/start.mjs --plan`、`node scripts/download.mjs --dry-run` 均退出码 `0`（RTX 4070 Ti + CUDA 13.5 + ModelScope/gh-proxy 连通探测正常）。
  - 负向参数 Fail-Fast 冒烟：`--mirror badmode`、`--port 70000`、`--max-tokens 0` 均按预期报错并退出码 `1`。
  - 经 `arch-judge` 全量 4 维架构红线复检终审返回 `PASSED`。
- **未覆盖 / 依赖边界**：
  - 本次提交复检未重新触发 22.6 GB 全量重下载，也未在提交阶段重跑实机 `--detached` 启动与 `bench.mjs` 推理压测（依赖本机已有权重与独占显存状态）。

## 4. 对常青文档的影响

- 本仓为轻量独立工具仓，目前尚未建立 `docs/evergreen/` 目录，使用入口与目录契约已直接维护于根目录 [README.md](../../README.md) 与 [engines/README.md](../../engines/README.md)；后续若接入多引擎调度或复杂状态机，再按规范补齐 `AGENTS.md` 与 `docs/evergreen/`。
