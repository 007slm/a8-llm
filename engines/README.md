# 推理引擎目录（便携隔离槽位）

本目录按引擎隔离存放免安装二进制，严禁污染系统 `PATH` 与 `C:\Users` 全局状态：

- `engines/strata/` — 主力引擎槽位（已接入下载与启停脚本，适配 RTX 4070 Ti 12 GiB 跑 Qwen4-35B-A3B）
  - `control/`：`strata-control` 控制台与 `bin\strata.cmd`
  - `q4-lite/`：`strata-q4-lite` CUDA 推理核心（同时同步到 `runtime/strata-home/local/Strata/components/shapes/q4_lite/engine/`）
- `engines/llama-cpp/` — 预留扩展槽位（未来若需运行非 Strata 白名单的通用 GGUF / Embedding / Reranker，可在此并行接入并升级为单端口互斥热切换）
