import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  DOWNLOADS_DIR,
  ENGINES_DIR,
  ROOT_DIR,
  assertMirrorMode,
  buildGithubUrl,
  buildHfResolveUrl,
  formatBytes,
  getFreeDiskBytes,
  loadManifest,
  parseArgs,
  parseGpuInfo,
  probeMirrors,
  probeUrl,
  resolvePortableEngineDir,
  resolveShapeEngineDir,
  sha256File,
} from './lib/common.mjs';

function printHelp() {
  console.log(`用法: node scripts/download.mjs [选项]

选项:
  --dry-run               演练模式：解析国内加速直链并打印完整计划，不下载大文件、不落盘
  --verify-only           仅核验本地已落盘文件的字节数与 SHA256
  --target <all|engine|model>  下载目标（默认 all）
  --pack <compact|balanced>    模型权重档位（默认 compact，11.49 GB 适配 12 GiB 显卡）
  --ple <q4|q8>                PLE 查找表档位（默认 q4，11.52 GB；64 GiB 内存可选 q8 21.76 GB）
  --cuda <cuda13|cuda12>       CUDA 运行包版本（默认按本机驱动自动推荐 cuda13）
  --mirror <cn|auto|direct>    镜像策略：cn 国内镜像优先（默认）、auto 自动测速最快、direct 直连
  --no-mtp                     不下载 MTP 加速草稿头（默认下载，375 MB）
  --with-vision                额外下载 Vision 视觉模块（默认不下，893 MB）
  --probe-files                在 --dry-run 时额外对每个下载项执行一次远端 HEAD 校验
  --help                       显示帮助

环境变量:
  GH_MIRROR_PREFIX   自定义 GitHub 加速前缀（例如 https://gh-proxy.com/）
  HF_ENDPOINT        自定义 Hugging Face 镜像站（例如 https://hf-mirror.com）
`);
}

function selectCudaVariant(manifest, explicitCuda) {
  if (explicitCuda) {
    if (!manifest.engines.strata.shapeEngine.variants[explicitCuda]) {
      throw new Error(`不支持的 --cuda 参数: ${explicitCuda}（可选 cuda13 | cuda12）`);
    }
    return explicitCuda;
  }
  const gpu = parseGpuInfo();
  if (gpu.available && gpu.cudaVersion !== null && gpu.cudaVersion < 13.0) {
    return 'cuda12';
  }
  return manifest.defaults.cudaVariant;
}

function buildPlan(manifest, options, ghMirrors, hfMirrors) {
  const tasks = [];
  const strata = manifest.engines.strata;
  const model = manifest.models['qwen4-35b-a3b'];

  if (options.target === 'all' || options.target === 'engine') {
    const ctrl = strata.control;
    tasks.push({
      kind: 'engine-control',
      label: `Strata Control ${strata.componentVersion} (${strata.releaseTag})`,
      sourceType: 'github',
      candidateUrls: ghMirrors.map((m) => ({ mirror: m, url: buildGithubUrl(ctrl.url, m) })),
      destPath: path.join(DOWNLOADS_DIR, ctrl.filename),
      extractTo: path.join(ENGINES_DIR, 'strata', ctrl.extractSubdir),
      size: ctrl.size,
      sha256: ctrl.sha256,
      format: ctrl.format,
    });

    const shape = strata.shapeEngine.variants[options.cudaVariant];
    tasks.push({
      kind: 'engine-q4-lite',
      label: `Strata Q4-Lite 引擎 ${strata.componentVersion} (${options.cudaVariant})`,
      sourceType: 'github',
      candidateUrls: ghMirrors.map((m) => ({ mirror: m, url: buildGithubUrl(shape.url, m) })),
      destPath: path.join(DOWNLOADS_DIR, shape.filename),
      extractTo: resolvePortableEngineDir(shape.folderName),
      linkTo: resolveShapeEngineDir(shape.folderName),
      size: shape.size,
      sha256: shape.sha256,
      format: shape.format,
    });
  }

  if (options.target === 'all' || options.target === 'model') {
    const modelDir = path.join(ROOT_DIR, model.localDir);
    const pack = model.packs[options.pack];
    if (!pack) {
      throw new Error(`不支持的 --pack 参数: ${options.pack}（可选 compact | balanced）`);
    }
    const ple = model.pleTables[options.ple];
    if (!ple) {
      throw new Error(`不支持的 --ple 参数: ${options.ple}（可选 q4 | q8）`);
    }

    const addHfTask = (kind, label, entry) => {
      tasks.push({
        kind,
        label,
        sourceType: 'huggingface',
        candidateUrls: hfMirrors.map((m) => ({
          mirror: m,
          url: buildHfResolveUrl(model.hfRepo, model.revision, entry.path, m),
        })),
        destPath: path.join(modelDir, ...entry.path.split('/')),
        size: entry.size,
        sha256: entry.sha256,
      });
    };

    addHfTask('model-pack', `主模型权重 · ${pack.label}`, pack);
    addHfTask('model-ple', `查找表 · ${ple.label}`, ple);

    if (options.includeMtp) {
      addHfTask('model-mtp', `草稿加速头 · ${model.addons.mtp.label}`, model.addons.mtp);
    }
    if (options.includeVision) {
      addHfTask('model-vision', `视觉模块 · ${model.addons.vision.label}`, model.addons.vision);
    }
    for (const tok of model.tokenizer) {
      addHfTask('model-tokenizer', `Tokenizer (${path.basename(tok.path)})`, tok);
    }
  }

  return tasks;
}

async function isVerifiedLocalFile(destPath, expectedSize, expectedSha256) {
  let stat;
  try {
    stat = await fsp.stat(destPath);
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  if (stat.size !== expectedSize) return false;
  const actualHash = await sha256File(destPath);
  return actualHash.toLowerCase() === expectedSha256.toLowerCase();
}

async function downloadWithResume(task) {
  await fsp.mkdir(path.dirname(task.destPath), { recursive: true });

  if (await isVerifiedLocalFile(task.destPath, task.size, task.sha256)) {
    console.log(`  [跳过] 已存在且 SHA256 校验通过: ${path.relative(ROOT_DIR, task.destPath)}`);
    return;
  }

  const partPath = `${task.destPath}.part`;
  let lastError = null;

  for (const candidate of task.candidateUrls) {
    let existingBytes = 0;
    try {
      const st = await fsp.stat(partPath);
      if (st.size > 0 && st.size < task.size) {
        existingBytes = st.size;
      } else if (st.size >= task.size) {
        const h = await sha256File(partPath);
        if (st.size === task.size && h.toLowerCase() === task.sha256.toLowerCase()) {
          await fsp.rename(partPath, task.destPath);
          console.log(`  [恢复] 临时文件校验通过并落盘: ${path.relative(ROOT_DIR, task.destPath)}`);
          return;
        }
        await fsp.rm(partPath, { force: true });
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      existingBytes = 0;
    }

    const headers = { 'User-Agent': 'a8-llm-downloader/0.1' };
    if (existingBytes > 0) {
      headers.Range = `bytes=${existingBytes}-`;
    }

    console.log(`  [源: ${candidate.mirror.id}] ${candidate.url}`);
    if (existingBytes > 0) {
      console.log(`  [断点续传] 从 ${formatBytes(existingBytes)} / ${formatBytes(task.size)} 继续下载`);
    }

    try {
      const resp = await fetch(candidate.url, { redirect: 'follow', headers });
      if (!resp.ok && resp.status !== 206) {
        throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
      }

      const resumed = existingBytes > 0 && resp.status === 206;
      const startOffset = resumed ? existingBytes : 0;
      const writeStream = fs.createWriteStream(partPath, { flags: resumed ? 'a' : 'w' });
      const reader = Readable.fromWeb(resp.body);

      let downloaded = startOffset;
      let lastReportTime = Date.now();
      let lastReportBytes = startOffset;

      const progressStream = new Transform({
        transform(chunk, _encoding, callback) {
          downloaded += chunk.length;
          const now = Date.now();
          if (now - lastReportTime >= 1500) {
            const deltaBytes = downloaded - lastReportBytes;
            const speed = deltaBytes / ((now - lastReportTime) / 1000);
            const pct = ((downloaded / task.size) * 100).toFixed(1);
            const etaSec = speed > 0 ? Math.ceil((task.size - downloaded) / speed) : 0;
            process.stdout.write(
              `\r  进度: ${pct}% (${formatBytes(downloaded)} / ${formatBytes(task.size)}) | ${formatBytes(speed)}/s | 预计剩余 ${etaSec}s   `
            );
            lastReportTime = now;
            lastReportBytes = downloaded;
          }
          callback(null, chunk);
        },
      });

      await pipeline(reader, progressStream, writeStream);
      process.stdout.write('\n');

      const finalStat = await fsp.stat(partPath);
      if (finalStat.size !== task.size) {
        throw new Error(`文件字节数不匹配: 实际 ${finalStat.size}，预期 ${task.size}`);
      }

      console.log(`  [校验] 正在计算 SHA256...`);
      const actualHash = await sha256File(partPath);
      if (actualHash.toLowerCase() !== task.sha256.toLowerCase()) {
        await fsp.rm(partPath, { force: true });
        throw new Error(`SHA256 校验失败: 实际 ${actualHash}，预期 ${task.sha256}`);
      }

      await fsp.rename(partPath, task.destPath);
      console.log(`  [完成] 校验通过并原子落盘: ${path.relative(ROOT_DIR, task.destPath)}`);
      return;
    } catch (err) {
      process.stdout.write('\n');
      lastError = err;
      console.warn(`  [切换备用源] ${candidate.mirror.id} 失败: ${err.message}`);
    }
  }

  throw new Error(`所有镜像源均下载失败 (${task.label}): ${lastError?.message || '未知错误'}`);
}

async function unpackArchive(task) {
  if (!task.extractTo) return;
  const markerCheck =
    task.kind === 'engine-control'
      ? path.join(task.extractTo, 'bin', 'strata.cmd')
      : path.join(task.extractTo, 'strata-q4-lite.exe');

  if (fs.existsSync(markerCheck)) {
    console.log(`  [已解压] ${path.relative(ROOT_DIR, task.extractTo)}`);
  } else {
    const tmpDir = `${task.extractTo}.incoming-${Date.now()}`;
    await fsp.rm(tmpDir, { recursive: true, force: true });
    await fsp.mkdir(tmpDir, { recursive: true });
    try {
      console.log(`  [解压] ${path.basename(task.destPath)} -> ${path.relative(ROOT_DIR, task.extractTo)}`);
      execFileSync('tar', ['-xf', task.destPath, '-C', tmpDir], { stdio: 'inherit' });

      // 若压缩包内含单一外层目录，自动展平一层
      let sourceDir = tmpDir;
      const entries = await fsp.readdir(tmpDir, { withFileTypes: true });
      if (entries.length === 1 && entries[0].isDirectory()) {
        const inner = path.join(tmpDir, entries[0].name);
        if (
          fs.existsSync(path.join(inner, 'bin', 'strata.cmd')) ||
          fs.existsSync(path.join(inner, 'strata-q4-lite.exe')) ||
          fs.existsSync(path.join(inner, 'strata.exe'))
        ) {
          sourceDir = inner;
        }
      }

      await fsp.rm(task.extractTo, { recursive: true, force: true });
      await fsp.mkdir(path.dirname(task.extractTo), { recursive: true });
      await fsp.rename(sourceDir, task.extractTo);
      if (sourceDir !== tmpDir) {
        await fsp.rm(tmpDir, { recursive: true, force: true });
      }
    } catch (err) {
      await fsp.rm(tmpDir, { recursive: true, force: true });
      throw new Error(`解压失败 (${path.basename(task.destPath)}): ${err.message}`);
    }
  }

  if (task.linkTo) {
    await ensureDirectoryJunction(task.extractTo, task.linkTo);
  }
}

const JUNCTION_UNSUPPORTED_CODES = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EXDEV']);

async function ensureDirectoryJunction(targetDir, linkPath) {
  await fsp.mkdir(path.dirname(linkPath), { recursive: true });
  if (fs.existsSync(linkPath)) {
    return;
  }
  try {
    await fsp.symlink(targetDir, linkPath, 'junction');
    console.log(`  [挂载组件] Junction: ${path.relative(ROOT_DIR, linkPath)} -> ${path.relative(ROOT_DIR, targetDir)}`);
  } catch (err) {
    if (!JUNCTION_UNSUPPORTED_CODES.has(err.code)) {
      throw new Error(`创建组件目录 Junction 失败 (${err.code || 'UNKNOWN'}): ${err.message}`, { cause: err });
    }
    console.warn(`  [挂载组件] 当前文件系统不支持 Junction (${err.code}: ${err.message})，回退目录复制...`);
    await fsp.cp(targetDir, linkPath, { recursive: true });
    console.log(`  [挂载组件] 已复制到隔离组件目录: ${path.relative(ROOT_DIR, linkPath)}`);
  }
}

async function main() {
  const { flags } = parseArgs(process.argv.slice(2));
  if (flags.help) {
    printHelp();
    return;
  }

  const manifest = await loadManifest();
  const options = {
    dryRun: Boolean(flags['dry-run']),
    verifyOnly: Boolean(flags['verify-only']),
    probeFiles: Boolean(flags['probe-files']),
    target: typeof flags.target === 'string' ? flags.target : 'all',
    pack: typeof flags.pack === 'string' ? flags.pack : manifest.defaults.pack,
    ple: typeof flags.ple === 'string' ? flags.ple : manifest.defaults.ple,
    cudaVariant: selectCudaVariant(manifest, typeof flags.cuda === 'string' ? flags.cuda : undefined),
    mirrorMode: assertMirrorMode(typeof flags.mirror === 'string' ? flags.mirror : manifest.defaults.mirrorMode),
    includeMtp: flags['no-mtp'] ? false : manifest.defaults.includeMtp,
    includeVision: Boolean(flags['with-vision']) || manifest.defaults.includeVision,
  };

  if (!['all', 'engine', 'model'].includes(options.target)) {
    throw new Error(`不支持的 --target 参数: ${options.target}（可选 all | engine | model）`);
  }

  console.log('=== A8-LLM 资源下载与校验计划 ===');
  console.log(
    `配置: target=${options.target} | pack=${options.pack} | ple=${options.ple} | cuda=${options.cudaVariant} | mtp=${options.includeMtp} | vision=${options.includeVision} | mirror=${options.mirrorMode}`
  );

  let ghMirrors = manifest.mirrors.github;
  let hfMirrors = manifest.mirrors.huggingface;

  if (!options.verifyOnly) {
    console.log('\n[镜像探活] 正在检测国内加速源与备用源连通性...');
    const probe = await probeMirrors(manifest, options.mirrorMode);
    ghMirrors = probe.github.ordered.map((item) => item.mirror);
    hfMirrors = probe.huggingface.ordered.map((item) => item.mirror);

    const primaryGh = probe.github.selected;
    const primaryHf = probe.huggingface.selected;
    console.log(
      `  首选 GitHub 源      : ${primaryGh ? `${primaryGh.mirror.id} (${primaryGh.probe.elapsedMs}ms) - ${primaryGh.mirror.label}` : '全部探测失败，将按顺序尝试'}`
    );
    console.log(
      `  首选 HuggingFace 源 : ${primaryHf ? `${primaryHf.mirror.id} (${primaryHf.probe.elapsedMs}ms) - ${primaryHf.mirror.label}` : '全部探测失败，将按顺序尝试'}`
    );
  }

  const tasks = buildPlan(manifest, options, ghMirrors, hfMirrors);
  const totalBytes = tasks.reduce((sum, t) => sum + t.size, 0);

  console.log(`\n[清单明细] 共 ${tasks.length} 项，总计 ${formatBytes(totalBytes)}（${totalBytes} bytes）`);
  if (!options.verifyOnly) {
    const freeBytes = getFreeDiskBytes(ROOT_DIR);
    console.log(`  当前磁盘可用空间: ${formatBytes(freeBytes)}`);
    if (!options.dryRun && freeBytes < totalBytes * 1.15) {
      throw new Error(`磁盘剩余空间不足: 可用 ${formatBytes(freeBytes)}，建议至少预留 ${formatBytes(totalBytes * 1.15)}`);
    }
  }

  if (options.verifyOnly) {
    let okCount = 0;
    for (const t of tasks) {
      const ok = await isVerifiedLocalFile(t.destPath, t.size, t.sha256);
      console.log(`  [${ok ? 'OK' : '缺失/不匹配'}] ${path.relative(ROOT_DIR, t.destPath)} (${formatBytes(t.size)})`);
      if (ok) okCount += 1;
    }
    console.log(`\n校验汇总: ${okCount} / ${tasks.length} 通过。`);
    if (okCount !== tasks.length) process.exitCode = 1;
    return;
  }

  for (let i = 0; i < tasks.length; i += 1) {
    const t = tasks[i];
    const primary = t.candidateUrls[0];
    console.log(`\n  ${i + 1}. ${t.label}`);
    console.log(`     大小   : ${formatBytes(t.size)} (${t.size} B)`);
    console.log(`     SHA256 : ${t.sha256}`);
    console.log(`     主源   : [${primary.mirror.id}] ${primary.url}`);
    console.log(`     落盘   : ${path.relative(ROOT_DIR, t.destPath)}`);
    if (t.extractTo) {
      console.log(`     解压至 : ${path.relative(ROOT_DIR, t.extractTo)}`);
    }
    if (t.linkTo) {
      console.log(`     挂载至 : ${path.relative(ROOT_DIR, t.linkTo)}`);
    }
    if (options.dryRun && options.probeFiles) {
      const head = await probeUrl(primary.url, 8000);
      console.log(
        `     远端探活: ${head.ok ? `OK ${head.status} (${head.elapsedMs}ms, bytes=${head.contentLength ?? '未知'}, range=${head.acceptRanges || '未声明'})` : `失败 (${head.status || head.error})`}`
      );
    }
  }

  if (options.dryRun) {
    console.log('\n[DRY-RUN 完成] 以上为完整下载计划，未下载任何大文件，未修改磁盘目录。');
    console.log('准备就绪后，去掉 --dry-run 即可开始断点下载并自动校验解压。');
    return;
  }

  console.log('\n=== 开始执行下载与校验 ===');
  for (let i = 0; i < tasks.length; i += 1) {
    const t = tasks[i];
    console.log(`\n[${i + 1}/${tasks.length}] ${t.label}`);
    await downloadWithResume(t);
    await unpackArchive(t);
  }

  console.log('\n=== 全部资源下载、SHA256 校验与便携解压完成 ===');
  console.log('下一步可运行: node scripts/start.mjs --plan（预览启动参数）或 node scripts/start.mjs（启动本地服务）');
}

main().catch((err) => {
  console.error(`\n下载脚本执行失败: ${err.message}`);
  process.exit(1);
});
