import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LOGS_DIR, formatBytes, loadManifest, parseArgs, parseGpuInfo } from './lib/common.mjs';

function printHelp() {
  console.log(`用法: node scripts/bench.mjs [选项]

选项:
  --url <地址>          服务基础地址（默认 http://127.0.0.1:<manifest默认端口>）
  --port <端口>         服务端口（默认 8080）
  --model <模型名>      指定请求模型 ID（默认自动从 /v1/models 读取第一个）
  --max-tokens <数量>   测速最大输出 Token 数（默认 256）
  --api-key <密钥>      若启动时启用了 API Key 则传入
  --no-save             不写入 logs/bench-history.jsonl
  --help                显示帮助
`);
}

async function fetchJson(url, headers, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { headers, signal: controller.signal });
    const text = await resp.text();
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}: ${text.slice(0, 200)}`);
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

async function streamCompletion(baseUrl, headers, payload) {
  const started = performance.now();
  let firstTokenAt = null;
  let content = '';
  let reasoning = '';
  let usage = null;
  let timings = null;
  let chunkCount = 0;

  const resp = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, stream: true, stream_options: { include_usage: true } }),
    signal: AbortSignal.timeout(180_000),
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`HTTP ${resp.status}: ${body.slice(0, 300)}`);
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf8');
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) continue;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      let parsed;
      try {
        parsed = JSON.parse(dataStr);
      } catch (err) {
        throw new Error(`SSE 响应包含非法 JSON 载荷: ${dataStr.slice(0, 200)}`, { cause: err });
      }
      const delta = parsed.choices?.[0]?.delta;
      if (delta?.content) {
        if (firstTokenAt === null) firstTokenAt = performance.now();
        content += delta.content;
        chunkCount += 1;
      }
      if (delta?.reasoning_content) {
        if (firstTokenAt === null) firstTokenAt = performance.now();
        reasoning += delta.reasoning_content;
        chunkCount += 1;
      }
      if (parsed.usage) usage = parsed.usage;
      if (parsed.timings) timings = parsed.timings;
    }
  }

  const finished = performance.now();
  const totalMs = finished - started;
  const ttftMs = firstTokenAt !== null ? firstTokenAt - started : totalMs;
  const decodeMs = firstTokenAt !== null ? Math.max(finished - firstTokenAt, 1) : totalMs;
  const completionTokens = usage?.completion_tokens ?? chunkCount;
  const promptTokens = usage?.prompt_tokens ?? null;
  const decodeTokPerSec =
    timings?.predicted_per_second ??
    (completionTokens > 0 ? completionTokens / (decodeMs / 1000) : 0);
  const prefillTokPerSec =
    timings?.prompt_per_second ??
    (promptTokens && ttftMs > 0 ? promptTokens / (ttftMs / 1000) : null);

  return {
    content,
    reasoning,
    promptTokens,
    completionTokens,
    ttftMs,
    totalMs,
    prefillTokPerSec,
    decodeTokPerSec,
  };
}

async function main() {
  const { flags } = parseArgs(process.argv.slice(2));
  if (flags.help) {
    printHelp();
    return;
  }

  const manifest = await loadManifest();
  const port = Number(flags.port ?? manifest.defaults.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`无效的 --port 参数: ${flags.port}（必须为 1~65535 的整数）`);
  }
  const baseUrl = (typeof flags.url === 'string' ? flags.url : `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  const maxTokens = Number(flags['max-tokens'] ?? 256);
  if (!Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new Error(`无效的 --max-tokens 参数: ${flags['max-tokens']}（必须为正整数）`);
  }
  const headers = {};
  if (typeof flags['api-key'] === 'string' && flags['api-key'].length > 0) {
    headers.Authorization = `Bearer ${flags['api-key']}`;
  }

  console.log(`=== A8-LLM 本地服务验收与吞吐测速 ===`);
  console.log(`目标服务: ${baseUrl}`);

  // 1. 服务健康与模型列表探测
  let modelId = typeof flags.model === 'string' ? flags.model : null;
  try {
    const models = await fetchJson(`${baseUrl}/v1/models`, headers);
    const list = Array.isArray(models.data) ? models.data : [];
    console.log(`已发现模型 (${list.length}): ${list.map((m) => m.id).join(', ') || '无'}`);
    if (!modelId && list.length > 0) {
      modelId = list[0].id;
    }
  } catch (err) {
    console.error(`无法连接 ${baseUrl}/v1/models: ${err.message}`);
    console.error('请确认已运行 `node scripts/start.mjs` 且模型加载完成。');
    process.exit(1);
  }

  if (!modelId) {
    throw new Error('服务未返回可用模型，请通过 --model 指定模型 ID');
  }

  // 2. 轻量冒烟验收
  console.log(`\n[1/2] 连通性冒烟测试 (model=${modelId})...`);
  const smoke = await streamCompletion(baseUrl, headers, {
    model: modelId,
    messages: [{ role: 'user', content: '只回复 ready 两个字，不要任何解释。' }],
    max_tokens: 32,
    temperature: 0,
  });
  console.log(`  回复内容: ${JSON.stringify((smoke.content || smoke.reasoning).trim().slice(0, 80))}`);
  console.log(`  首字延迟: ${smoke.ttftMs.toFixed(0)} ms`);

  // 3. 标准吞吐测速 + 显存/内存采样
  const gpuBefore = parseGpuInfo();
  console.log(`\n[2/2] 生成吞吐压测 (max_tokens=${maxTokens})...`);
  const bench = await streamCompletion(baseUrl, headers, {
    model: modelId,
    messages: [
      {
        role: 'user',
        content:
          '用清晰的要点简要说明 Mixture-of-Experts (MoE) 模型在 12GB 显存 + 64GB 内存机器上如何做显存与内存协同卸载，字数控制在 220 字左右。',
      },
    ],
    max_tokens: maxTokens,
    temperature: 0.2,
  });
  const gpuAfter = parseGpuInfo();
  const usedRamBytes = os.totalmem() - os.freemem();

  console.log(`  输入 Token  : ${bench.promptTokens ?? '服务端未回报'}`);
  console.log(`  输出 Token  : ${bench.completionTokens}`);
  console.log(`  首字延迟    : ${bench.ttftMs.toFixed(0)} ms`);
  console.log(`  Prefill 速率: ${bench.prefillTokPerSec ? `${bench.prefillTokPerSec.toFixed(1)} tok/s` : '未回报'}`);
  console.log(`  Decode 速率 : ${bench.decodeTokPerSec.toFixed(1)} tok/s`);
  if (gpuAfter.available) {
    const peakVram = Math.max(gpuBefore.memoryUsedMiB ?? 0, gpuAfter.memoryUsedMiB ?? 0);
    console.log(`  显存占用    : ${peakVram} MiB / ${gpuAfter.vramMiB} MiB (${((peakVram / gpuAfter.vramMiB) * 100).toFixed(1)}%)`);
  }
  console.log(`  系统内存已用: ${formatBytes(usedRamBytes)} / ${formatBytes(os.totalmem())}`);

  if (!flags['no-save']) {
    await fsp.mkdir(LOGS_DIR, { recursive: true });
    const record = {
      timestamp: new Date().toISOString(),
      baseUrl,
      model: modelId,
      maxTokens,
      promptTokens: bench.promptTokens,
      completionTokens: bench.completionTokens,
      ttftMs: Math.round(bench.ttftMs),
      prefillTokPerSec: bench.prefillTokPerSec ? Number(bench.prefillTokPerSec.toFixed(2)) : null,
      decodeTokPerSec: Number(bench.decodeTokPerSec.toFixed(2)),
      vramUsedMiB: gpuAfter.available ? gpuAfter.memoryUsedMiB : null,
      vramTotalMiB: gpuAfter.available ? gpuAfter.vramMiB : null,
    };
    const logPath = path.join(LOGS_DIR, 'bench-history.jsonl');
    await fsp.appendFile(logPath, `${JSON.stringify(record)}\n`, 'utf8');
    console.log(`\n测速记录已追加至: ${path.relative(process.cwd(), logPath)}`);
  }
}

main().catch((err) => {
  console.error(`验收测速失败: ${err.message}`);
  process.exit(1);
});
