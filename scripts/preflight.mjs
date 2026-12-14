import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  ROOT_DIR,
  assertMirrorMode,
  formatBytes,
  getHostSummary,
  loadManifest,
  parseArgs,
  probeMirrors,
  resolveStrataControlCmd,
} from './lib/common.mjs';

function hasTar() {
  try {
    execFileSync('tar', ['--version'], { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const { flags } = parseArgs(process.argv.slice(2));
  const mirrorMode = typeof flags.mirror === 'string' ? flags.mirror : undefined;
  const manifest = await loadManifest();
  const mode = assertMirrorMode(mirrorMode || manifest.defaults.mirrorMode);

  console.log('=== A8-LLM 本地硬件与镜像体检（只读，不下载不启动） ===');
  console.log(`工作目录: ${ROOT_DIR}`);

  const host = getHostSummary();
  console.log(`\n[1] 本机环境`);
  console.log(`  平台 / Node : ${host.platform} / ${host.nodeVersion}`);
  console.log(`  CPU         : ${host.cpuModel} (${host.cpuThreads} 线程)`);
  console.log(`  系统内存    : ${formatBytes(host.totalRamBytes)}（当前可用 ${formatBytes(host.freeRamBytes)}）`);
  console.log(
    `  磁盘剩余    : ${host.freeDiskBytes !== null ? formatBytes(host.freeDiskBytes) : `查询失败 (${host.freeDiskError})`}`
  );
  console.log(`  系统 tar    : ${hasTar() ? '可用（支持 .zip 与 .tar.gz 解压）' : '缺失（需手动安装 tar）'}`);

  let recommendedCuda = manifest.defaults.cudaVariant;
  console.log(`\n[2] 显卡与驱动`);
  if (!host.gpu.available) {
    console.log(`  状态        : 未检测到 NVIDIA GPU (${host.gpu.error || 'nvidia-smi 失败'})`);
  } else {
    const vramGiB = (host.gpu.vramMiB / 1024).toFixed(1);
    console.log(`  显卡型号    : ${host.gpu.name}`);
    console.log(`  显存总量    : ${host.gpu.vramMiB} MiB (${vramGiB} GiB，当前已用 ${host.gpu.memoryUsedMiB} MiB)`);
    console.log(`  驱动 / CUDA : ${host.gpu.driverVersion} / 最高支持 CUDA ${host.gpu.cudaVersion ?? '未知'}`);
    if (host.gpu.cudaVersion !== null && host.gpu.cudaVersion < 13.0) {
      recommendedCuda = 'cuda12';
      console.log(`  推荐引擎包  : cuda12（当前驱动 CUDA 上限低于 13.0）`);
    } else {
      recommendedCuda = 'cuda13';
      console.log(`  推荐引擎包  : cuda13（驱动支持 CUDA ${host.gpu.cudaVersion}，包体比 cuda12 小约 511 MB）`);
    }
    if (/RTX 40/i.test(host.gpu.name)) {
      console.log(`  架构提示    : Ada (sm_89) 与 Strata 完全兼容；不支持仅限 50 系 Blackwell 的 Basalt。`);
    }
  }

  console.log(`\n[3] 国内加速源与镜像连通性探活（模式: ${mode}，纯 HEAD 探测）`);
  const probe = await probeMirrors(manifest, mode);

  console.log('  GitHub Releases 源:');
  for (const item of probe.github.results) {
    const mark = probe.github.selected?.mirror.id === item.mirror.id ? '*' : ' ';
    const status = item.probe.ok ? `OK ${item.probe.status} (${item.probe.elapsedMs}ms)` : `不可用 (${item.probe.status || item.probe.error})`;
    console.log(`   [${mark}] ${item.mirror.id.padEnd(15)} ${status} | ${item.mirror.label}`);
  }

  console.log('  Hugging Face 模型源:');
  for (const item of probe.huggingface.results) {
    const mark = probe.huggingface.selected?.mirror.id === item.mirror.id ? '*' : ' ';
    const status = item.probe.ok ? `OK ${item.probe.status} (${item.probe.elapsedMs}ms)` : `不可用 (${item.probe.status || item.probe.error})`;
    console.log(`   [${mark}] ${item.mirror.id.padEnd(15)} ${status} | ${item.mirror.label}`);
  }

  const compactBytes =
    manifest.engines.strata.control.size +
    manifest.engines.strata.shapeEngine.variants[recommendedCuda].size +
    manifest.models['qwen4-35b-a3b'].packs.compact.size +
    manifest.models['qwen4-35b-a3b'].pleTables.q4.size +
    manifest.models['qwen4-35b-a3b'].addons.mtp.size;

  const balancedBytes =
    manifest.engines.strata.control.size +
    manifest.engines.strata.shapeEngine.variants[recommendedCuda].size +
    manifest.models['qwen4-35b-a3b'].packs.balanced.size +
    manifest.models['qwen4-35b-a3b'].pleTables.q4.size +
    manifest.models['qwen4-35b-a3b'].addons.mtp.size;

  console.log(`\n[4] 空间预算与就绪状态`);
  console.log(`  Compact + PLE-Q4 + MTP + 引擎 总下载约 : ${formatBytes(compactBytes)}（推荐 12 GiB 显卡速度优先）`);
  console.log(`  Balanced + PLE-Q4 + MTP + 引擎 总下载约: ${formatBytes(balancedBytes)}（高精度，依赖 64 GiB 内存卸载）`);
  const diskOk = host.freeDiskBytes !== null && host.freeDiskBytes > balancedBytes * 1.5;
  const diskStatusText =
    host.freeDiskBytes === null
      ? `查询失败（Fail-Closed，原因: ${host.freeDiskError}）`
      : diskOk
        ? '充足'
        : '偏紧，请清理磁盘后再下载';
  console.log(`  空间检查    : ${diskStatusText}`);
  console.log(`  引擎本地状态: ${fs.existsSync(resolveStrataControlCmd()) ? '已就位' : '未下载（符合预期，等待你手动执行下载）'}`);

  const allReady =
    host.gpu.available && hasTar() && diskOk && Boolean(probe.github.selected) && Boolean(probe.huggingface.selected);
  console.log(`\n结论: ${allReady ? '环境与镜像链路全部正常，可执行 `node scripts/download.mjs --dry-run` 预览完整下载计划。' : '存在异常项，请先检查上方标记。'}`);
  if (!allReady) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`体检失败: ${err.message}`);
  process.exit(1);
});
