import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  ROOT_DIR,
  STRATA_DATA_DIR,
  STRATA_HOME_LOCAL,
  STRATA_HOME_ROAMING,
  buildPortableStrataEnv,
  loadManifest,
  parseArgs,
  resolveStrataControlCmd,
} from './lib/common.mjs';

function printHelp() {
  console.log(`用法: node scripts/start.mjs [选项]

选项:
  --plan                     仅预览隔离环境变量与启动命令，不实际启动服务
  --status                   查询当前运行中的 Strata 服务状态
  --stop                     停止当前运行中的 Strata 服务
  --connect <app>            打印指定编程工具的接入配置（例如 opencode / claude-code）
  --detached                 通过 WMI 脱离当前终端/会话常驻启动并等待端口就绪
  --pack <compact|balanced>  选择启动的权重档位（默认 compact）
  --port <端口>              本地监听端口（默认 8080，仅绑定 127.0.0.1）
  --context <长度>           上下文窗口，例如 8k / 32k / 64k / 128k（默认 32k）
  --vram-reserve <MB>        为桌面/视频硬解预留的显存下限（默认 3584 MB，扣除 MTP/缓冲后约净留 1.3~1.5 GiB）
  --parallel <并发数>        并发槽位（12 GiB 显卡默认 1）
  --mtp <on|off>             是否开启 MTP 草稿加速（默认 on）
  --vision <off|cpu|gpu>     是否开启视觉模块（默认 off）
  --api-key <密钥>           指定 API Key（未传时默认 --no-api-key，仅本机访问）
  --restart                  若端口或同配置已有运行实例则重启
  --tui                      启用 Strata 自带终端监控面板（默认 --no-tui）
  --q4-lite-only             强制走 strata-q4-lite 路径（设置 STRATA_QWEN4_ON_MAIN=0）
  --help                     显示帮助
`);
}

function resolveBundledStrataRuntime(strataCmd) {
  const controlRoot = path.resolve(path.dirname(strataCmd), '..');
  const bundledPython = path.join(controlRoot, 'python', 'python.exe');
  const strataPy = path.join(controlRoot, 'strata.py');
  return { bundledPython, strataPy };
}

function assertBundledStrataReady(strataCmd) {
  const { bundledPython, strataPy } = resolveBundledStrataRuntime(strataCmd);
  const missing = [];
  if (!fs.existsSync(bundledPython)) {
    missing.push(path.relative(ROOT_DIR, bundledPython));
  }
  if (!fs.existsSync(strataPy)) {
    missing.push(path.relative(ROOT_DIR, strataPy));
  }
  if (missing.length > 0) {
    throw new Error(
      `便携 Strata 控制台不完整，缺少内置运行文件: ${missing.join(', ')}。请先执行: node scripts/download.mjs --target engine`
    );
  }
  return { bundledPython, strataPy };
}

function runStrata(strataCmd, args, env) {
  const { bundledPython, strataPy } = assertBundledStrataReady(strataCmd);
  const runEnv = { ...env, PYTHONNOUSERSITE: '1' };
  delete runEnv.PYTHONHOME;
  delete runEnv.PYTHONPATH;

  return new Promise((resolve, reject) => {
    const child = spawn(bundledPython, [strataPy, ...args], {
      cwd: ROOT_DIR,
      env: runEnv,
      stdio: 'inherit',
      shell: false,
    });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function failDetachedWithLog(reason, launchLog) {
  console.error(`${reason}`);
  console.error(`第一现场日志文件: ${launchLog}`);
  if (fs.existsSync(launchLog)) {
    const content = await fsp.readFile(launchLog, 'utf8');
    const tail = content.trim().slice(-4000);
    if (tail) {
      console.error('--- 启动日志尾部 ---');
      console.error(tail);
    } else {
      console.error('（启动日志为空）');
    }
  } else {
    console.error('（启动日志文件尚未生成）');
  }
  process.exit(1);
}

async function main() {
  const { flags } = parseArgs(process.argv.slice(2));
  if (flags.help) {
    printHelp();
    return;
  }

  const manifest = await loadManifest();
  const strataCmd = resolveStrataControlCmd();
  const cnHf = manifest.mirrors.huggingface.find((m) => m.region === 'cn' && m.kind !== 'modelscope')?.baseUrl;
  const env = buildPortableStrataEnv(process.env.HF_ENDPOINT || cnHf);
  if (flags['q4-lite-only']) {
    env.STRATA_QWEN4_ON_MAIN = '0';
  }

  if (flags.status || flags.stop || flags.connect) {
    assertBundledStrataReady(strataCmd);
    const actionArgs = flags.connect
      ? ['connect', ...(typeof flags.connect === 'string' ? [flags.connect] : [])]
      : ['launch', flags.stop ? '--stop' : '--status'];
    const code = await runStrata(strataCmd, actionArgs, env);
    process.exit(code);
  }

  const packName = typeof flags.pack === 'string' ? flags.pack : manifest.defaults.pack;
  const model = manifest.models['qwen4-35b-a3b'];
  const pack = model.packs[packName];
  if (!pack) {
    throw new Error(`不支持的 --pack 参数: ${packName}（可选 compact | balanced）`);
  }

  const portNum = Number(flags.port ?? manifest.defaults.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error(`无效的 --port 参数: ${flags.port}（必须为 1~65535 的整数）`);
  }
  const port = String(portNum);
  const context = String(flags.context || manifest.defaults.context);
  const vramReserveMb = String(flags['vram-reserve'] ?? manifest.defaults.vramReserveMb ?? 3584);
  const parallel = String(flags.parallel || 1);
  const mtp = typeof flags.mtp === 'string' ? flags.mtp : 'on';
  const vision = typeof flags.vision === 'string' ? flags.vision : 'off';

  const modelDir = path.join(ROOT_DIR, model.localDir);
  const modelFile = path.join(modelDir, pack.path);

  const launchArgs = [
    'launch',
    '--model-path',
    modelFile,
    '--context',
    context,
    '--parallel',
    parallel,
    '--mtp',
    mtp,
    '--vision',
    vision,
    '--set',
    `vram-reserve=${vramReserveMb}`,
    '--access',
    'local',
    '--port',
    port,
    '--yes',
  ];

  if (!flags.tui) {
    launchArgs.push('--no-tui');
  }
  const apiKey = typeof flags['api-key'] === 'string' && flags['api-key'].length > 0 ? flags['api-key'] : null;
  if (apiKey) {
    launchArgs.push('--api-key', apiKey);
  } else {
    launchArgs.push('--no-api-key');
  }
  if (flags.restart) {
    launchArgs.push('--restart');
  }

  const { bundledPython, strataPy } = resolveBundledStrataRuntime(strataCmd);
  const bundledEngineReady = fs.existsSync(bundledPython) && fs.existsSync(strataPy);
  const planOnly = Boolean(flags.plan);
  if (planOnly) {
    console.log('=== A8-LLM 启动参数预览（--plan，未启动服务） ===');
    console.log(`便携引擎入口 : ${bundledPython} ${strataPy}`);
    console.log(`模型权重文件 : ${modelFile}`);
    console.log(`隔离数据目录 : ${STRATA_DATA_DIR}`);
    console.log(`HF 国内源    : ${env.HF_ENDPOINT || '未设置'}`);
    console.log(`启动参数     : ${launchArgs.join(' ')}`);
    console.log(`本地接口地址 : http://127.0.0.1:${port}/v1`);
    console.log(`引擎本地状态 : ${bundledEngineReady ? '已就位' : '尚未下载或不完整（需运行 node scripts/download.mjs）'}`);
    console.log(`模型本地状态 : ${fs.existsSync(modelFile) ? '已就位' : '尚未下载（需运行 node scripts/download.mjs）'}`);
    return;
  }

  const missing = [];
  if (!bundledEngineReady) {
    missing.push(`便携引擎不完整: 需同时存在 ${path.relative(ROOT_DIR, bundledPython)} 与 ${path.relative(ROOT_DIR, strataPy)}`);
  }
  if (!fs.existsSync(modelFile)) {
    missing.push(`模型权重缺失: ${path.relative(ROOT_DIR, modelFile)}`);
  }
  if (missing.length > 0) {
    console.error('无法启动，以下必需资源尚未下载：');
    for (const m of missing) console.error(`  - ${m}`);
    console.error(`\n请先手动执行下载：\n  node scripts/download.mjs --pack ${packName}`);
    process.exit(1);
  }

  await fsp.mkdir(STRATA_HOME_LOCAL, { recursive: true });
  await fsp.mkdir(STRATA_HOME_ROAMING, { recursive: true });

  console.log('=== 启动 A8-LLM 本地 Strata 推理服务 ===');
  console.log(`模型档位 : ${packName} (${path.basename(modelFile)})`);
  console.log(`监听地址 : http://127.0.0.1:${port}/v1 (OpenAI & Anthropic 兼容)`);
  console.log(`隔离目录 : ${STRATA_DATA_DIR}\n`);

  if (flags.detached) {
    if (flags.restart) {
      console.log('检测到 --restart，先停止旧服务实例以防端口探测误命中...');
      await runStrata(strataCmd, ['launch', '--stop'], env);
    }
    const logsDir = path.join(ROOT_DIR, 'logs');
    await fsp.mkdir(logsDir, { recursive: true });
    const launchLog = path.join(logsDir, `strata-launch-${port}.log`);
    const forwardArgs = process.argv.slice(2).filter((a) => a !== '--detached');
    const nodeExe = process.execPath;
    const startScript = path.join(ROOT_DIR, 'scripts', 'start.mjs');
    const argString = forwardArgs.map((a) => `"${a.replace(/"/g, '\\"')}"`).join(' ');
    const cmdLine = `cmd.exe /d /s /c ""${nodeExe}" "${startScript}" ${argString} > "${launchLog}" 2>&1"`;
    const psScript = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmdLine.replace(/'/g, "''")}'; CurrentDirectory = '${ROOT_DIR.replace(/'/g, "''")}' }; if ($r.ReturnValue -ne 0) { throw "WMI Create failed: $($r.ReturnValue)" }; Write-Output $r.ProcessId`;

    const launcherPid = await new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        cwd: ROOT_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d.toString()));
      child.stderr.on('data', (d) => (err += d.toString()));
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code !== 0) {
          reject(new Error(err.trim() || `WMI 启动失败 (code=${code})`));
          return;
        }
        const pid = Number(out.trim());
        if (!Number.isInteger(pid) || pid <= 0) {
          reject(new Error(`WMI 未返回有效 PID: ${JSON.stringify(out.trim())}`));
          return;
        }
        console.log(`已通过 WMI 脱离启动（launcher PID=${pid}），等待端口 ${port} 就绪...`);
        resolve(pid);
      });
    });

    const probeHeaders = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
    const probeModelsEndpoint = async (timeoutMs) => {
      const resp = await fetch(`http://127.0.0.1:${port}/v1/models`, {
        headers: probeHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return resp;
    };

    const deadline = Date.now() + 90_000;
    let ready = false;
    let lastProbeError = null;
    while (Date.now() < deadline) {
      try {
        const resp = await probeModelsEndpoint(2000);
        if (resp.ok) {
          ready = true;
          break;
        }
        lastProbeError = `HTTP ${resp.status}`;
      } catch (err) {
        lastProbeError = err.message;
      }

      if (!isProcessAlive(launcherPid)) {
        // 某些引擎会守护化后让 launcher 退出，给 1s 窗口复核端口是否已由子服务接管
        await new Promise((r) => setTimeout(r, 1000));
        try {
          const finalCheck = await probeModelsEndpoint(2000);
          if (finalCheck.ok) {
            ready = true;
            break;
          }
          lastProbeError = `HTTP ${finalCheck.status}`;
        } catch (err) {
          lastProbeError = err.message;
        }
        await failDetachedWithLog(
          `脱离启动进程 (PID=${launcherPid}) 已提前退出且端口 ${port} 未就绪（最后探测: ${lastProbeError}）`,
          launchLog
        );
      }
      await new Promise((r) => setTimeout(r, 1500));
    }

    if (!ready) {
      await failDetachedWithLog(
        `等待 90s 后端口 ${port} 仍未就绪（最后探测: ${lastProbeError || '无响应'}）`,
        launchLog
      );
    }

    await new Promise((r) => setTimeout(r, 2000));
    let recheck;
    try {
      recheck = await probeModelsEndpoint(3000);
    } catch (err) {
      await failDetachedWithLog(`端口 ${port} 延迟 2s 防闪退复检异常: ${err.message}`, launchLog);
    }
    if (!recheck.ok) {
      await failDetachedWithLog(`端口 ${port} 延迟 2s 防闪退复检失败 (HTTP ${recheck.status})`, launchLog);
    }
    console.log(`服务就绪且防闪退复检通过：http://127.0.0.1:${port}`);
    console.log(`启动日志：${launchLog}`);
    return;
  }

  const code = await runStrata(strataCmd, launchArgs, env);
  process.exit(code);
}

main().catch((err) => {
  console.error(`启动脚本失败: ${err.message}`);
  process.exit(1);
});
