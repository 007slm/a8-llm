import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..', '..');
export const MANIFEST_PATH = path.join(ROOT_DIR, 'manifest.json');
export const DOWNLOADS_DIR = path.join(ROOT_DIR, 'downloads');
export const ENGINES_DIR = path.join(ROOT_DIR, 'engines');
export const RUNTIME_DIR = path.join(ROOT_DIR, 'runtime');
export const LOGS_DIR = path.join(ROOT_DIR, 'logs');
export const STRATA_HOME_LOCAL = path.join(RUNTIME_DIR, 'strata-home', 'local');
export const STRATA_HOME_ROAMING = path.join(RUNTIME_DIR, 'strata-home', 'roaming');
export const STRATA_DATA_DIR = path.join(STRATA_HOME_LOCAL, 'Strata');

export async function loadManifest() {
  const raw = await fsp.readFile(MANIFEST_PATH, 'utf8');
  return JSON.parse(raw);
}

export function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const stripped = token.slice(2);
    const eqIndex = stripped.indexOf('=');
    if (eqIndex !== -1) {
      flags[stripped.slice(0, eqIndex)] = stripped.slice(eqIndex + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[stripped] = next;
      i += 1;
    } else {
      flags[stripped] = true;
    }
  }
  return { flags, positional };
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '未知';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / 1024 ** exp;
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[exp]}`;
}

export function parseGpuInfo() {
  const result = {
    available: false,
    name: null,
    vramMiB: null,
    driverVersion: null,
    cudaVersion: null,
    memoryUsedMiB: null,
    error: null,
  };
  try {
    const csv = execFileSync(
      'nvidia-smi',
      ['--query-gpu=name,memory.total,memory.used,driver_version', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', timeout: 5000 }
    ).trim();
    const firstLine = csv.split(/\r?\n/)[0];
    if (firstLine) {
      const [name, totalMiB, usedMiB, driver] = firstLine.split(',').map((s) => s.trim());
      result.available = true;
      result.name = name;
      result.vramMiB = Number(totalMiB);
      result.memoryUsedMiB = Number(usedMiB);
      result.driverVersion = driver;
    }
    const banner = execFileSync('nvidia-smi', [], { encoding: 'utf8', timeout: 5000 });
    const cudaMatch = banner.match(/CUDA(?:\s+UMD)?\s+Version:\s*([0-9]+\.[0-9]+)/i);
    if (cudaMatch) {
      result.cudaVersion = Number(cudaMatch[1]);
    }
  } catch (err) {
    result.error = err.message;
  }
  return result;
}

export function getFreeDiskBytes(targetPath = ROOT_DIR) {
  const stat = fs.statfsSync(targetPath);
  return stat.bavail * stat.bsize;
}

export function getHostSummary() {
  const gpu = parseGpuInfo();
  const totalRamBytes = os.totalmem();
  const freeRamBytes = os.freemem();
  let freeDiskBytes = null;
  let freeDiskError = null;
  try {
    freeDiskBytes = getFreeDiskBytes(ROOT_DIR);
  } catch (err) {
    freeDiskError = err.message;
  }
  const cpus = os.cpus();
  return {
    platform: `${process.platform}-${process.arch}`,
    nodeVersion: process.version,
    cpuModel: cpus[0]?.model?.trim() || '未知 CPU',
    cpuThreads: cpus.length,
    totalRamBytes,
    freeRamBytes,
    freeDiskBytes,
    freeDiskError,
    gpu,
  };
}

export function buildGithubUrl(originalUrl, mirror) {
  if (mirror.prefix) {
    const normalized = mirror.prefix.endsWith('/') ? mirror.prefix : `${mirror.prefix}/`;
    return `${normalized}${originalUrl}`;
  }
  return originalUrl;
}

export function buildHfResolveUrl(repo, revision, filePath, mirror) {
  const base = mirror.baseUrl.replace(/\/+$/, '');
  if (mirror.kind === 'modelscope') {
    const msRev = mirror.revision || 'master';
    return `${base}/models/${repo}/resolve/${msRev}/${filePath}`;
  }
  return `${base}/${repo}/resolve/${revision}/${filePath}`;
}

export async function probeUrl(url, timeoutMs = 6000) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': 'a8-llm-downloader/0.1' },
    });
    const elapsedMs = Date.now() - started;
    const contentLength = resp.headers.get('content-length');
    return {
      ok: resp.ok,
      status: resp.status,
      elapsedMs,
      contentLength: contentLength ? Number(contentLength) : null,
      acceptRanges: resp.headers.get('accept-ranges') || '',
      finalUrl: resp.url,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      elapsedMs: Date.now() - started,
      contentLength: null,
      acceptRanges: '',
      error: err.name === 'AbortError' ? `超时 (${timeoutMs}ms)` : err.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

export const VALID_MIRROR_MODES = ['cn', 'auto', 'direct'];

export function assertMirrorMode(mode) {
  if (!VALID_MIRROR_MODES.includes(mode)) {
    throw new Error(`不支持的 --mirror 参数: ${mode}（可选 ${VALID_MIRROR_MODES.join(' | ')}）`);
  }
  return mode;
}

export function orderMirrors(results, mode) {
  assertMirrorMode(mode);
  const okItems = results.filter((r) => r.probe.ok);
  const failedItems = results.filter((r) => !r.probe.ok);
  const rankByLatency = (list) => [...list].sort((a, b) => a.probe.elapsedMs - b.probe.elapsedMs);

  let orderedOk;
  if (mode === 'direct') {
    orderedOk = [
      ...rankByLatency(okItems.filter((r) => r.mirror.region === 'direct')),
      ...rankByLatency(okItems.filter((r) => r.mirror.region !== 'direct')),
    ];
  } else if (mode === 'auto') {
    orderedOk = rankByLatency(okItems);
  } else {
    orderedOk = [
      ...rankByLatency(okItems.filter((r) => r.mirror.region === 'cn')),
      ...rankByLatency(okItems.filter((r) => r.mirror.region !== 'cn')),
    ];
  }
  return [...orderedOk, ...failedItems];
}

export async function probeMirrors(manifest, mode = 'cn') {
  assertMirrorMode(mode);
  const customGh = process.env.GH_MIRROR_PREFIX?.trim();
  const customHf = process.env.HF_ENDPOINT?.trim();

  const ghList = [...manifest.mirrors.github];
  if (customGh) {
    ghList.unshift({ id: 'env-gh-mirror', label: `环境变量 GH_MIRROR_PREFIX`, region: 'cn', prefix: customGh });
  }
  const hfList = [...manifest.mirrors.huggingface];
  if (customHf) {
    hfList.unshift({ id: 'env-hf-endpoint', label: `环境变量 HF_ENDPOINT`, region: 'cn', baseUrl: customHf });
  }

  const strata = manifest.engines.strata;
  const ghSampleUrl = `https://github.com/${strata.repo}/releases/download/${strata.releaseTag}/${strata.probeFile}`;
  const model = manifest.models['qwen4-35b-a3b'];

  const [ghResults, hfResults] = await Promise.all([
    Promise.all(
      ghList.map(async (mirror) => {
        const probeTarget = buildGithubUrl(ghSampleUrl, mirror);
        const probe = await probeUrl(probeTarget);
        return { mirror, probeTarget, probe };
      })
    ),
    Promise.all(
      hfList.map(async (mirror) => {
        const probeTarget = buildHfResolveUrl(model.hfRepo, model.revision, model.probePath, mirror);
        const probe = await probeUrl(probeTarget);
        return { mirror, probeTarget, probe };
      })
    ),
  ]);

  const ghOrdered = orderMirrors(ghResults, mode);
  const hfOrdered = orderMirrors(hfResults, mode);

  return {
    github: {
      results: ghResults,
      ordered: ghOrdered,
      selected: ghOrdered.find((r) => r.probe.ok) ?? null,
    },
    huggingface: {
      results: hfResults,
      ordered: hfOrdered,
      selected: hfOrdered.find((r) => r.probe.ok) ?? null,
    },
  };
}

export async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export function buildPortableStrataEnv(hfBaseUrl) {
  const env = {
    ...process.env,
    LOCALAPPDATA: STRATA_HOME_LOCAL,
    APPDATA: STRATA_HOME_ROAMING,
    STRATA_DATA_DIR,
    STRATA_NO_PATH: '1',
    PYTHONUTF8: '1',
  };
  if (hfBaseUrl) {
    env.HF_ENDPOINT = hfBaseUrl;
  }
  return env;
}

export function resolveStrataControlCmd() {
  return path.join(ENGINES_DIR, 'strata', 'control', 'bin', 'strata.cmd');
}

export function resolveShapeEngineDir(folderName) {
  return path.join(STRATA_DATA_DIR, 'components', 'shapes', 'q4_lite', 'engine', folderName);
}

export function resolvePortableEngineDir(folderName) {
  return path.join(ENGINES_DIR, 'strata', 'q4-lite', folderName);
}
