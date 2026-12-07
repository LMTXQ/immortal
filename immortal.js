/**
 * immortal —— 青龙面板模块化定时任务框架
 * ================================================
 * 本文件只是「框架」：配置解析、日志系统、模块发现、并行调度、模块级间隔。
 * 每个功能都是 modules/ 下的一个独立文件夹（入口 index.js），互不依赖、零共享状态；
 * 删除 modules/<名>/ 文件夹 = 删除一个功能，主脚本和定时任务都不用改。
 * 仓库自带一个最小示例：modules/example/（定时访问一组 URL）。
 *
 * ---------- 模块契约（modules/<名>/index.js，CommonJS）----------
 *   module.exports = {
 *     name: '示例',                        // 日志标签，缺省用文件夹名
 *     enabled(ctx) { return true; },      // 可选。返回 false 则本轮跳过，原因请自己打印
 *     intervalHours(ctx) { return 0; },   // 可选。模块级最小间隔（小时），数字或函数；0/缺省=每次都跑
 *     async run(ctx) {},                  // 必需。主流程；return false = 本次不算成功（不记录成功时间）
 *   };
 *   ctx = { raw, full, sleep, moduleDir, log(msg, verbose), logRaw(line, keep) }
 *   · raw       —— 环境变量 IMMORTAL_CONFIG 解析后的完整对象（没配置时为 null）
 *   · full      —— logMode 是否为 'full'
 *   · sleep(ms) —— 等待
 *   · moduleDir —— 本模块文件夹的绝对路径（放临时/状态文件用）
 *   · log()     —— 统一格式日志：[时间] [模块标签] 正文（控制台 + 汇总文件）；verbose=true 只在 full 模式输出
 *   · logRaw()  —— 转发自有格式的输出（如子进程日志），自动补统一时间戳和模块标签
 *   各模块并行执行，总耗时 = 最慢模块的耗时；单个模块抛错不影响其他模块。
 *
 * ---------- 青龙环境变量 ----------
 * 【IMMORTAL_CONFIG（JSON）】框架字段（全部可选）：
 *   {
 *     "randomDelay": 300,        // 启动随机延迟 0~N 秒，避免请求时间过于规律（默认 300，0=关闭）
 *     "logFile": "/ql/data/log/immortal.log",  // 汇总日志路径（默认脚本同目录 immortal.log）
 *     "logDays": 3,              // 汇总日志保留天数（默认 3，0=不自动清理）
 *     "logMode": "simple",       // simple=精简（默认）/ full=完整调试
 *   }
 *   其余字段由各模块自行解析。约定每个模块读自己的同名配置段，例如示例模块读 "example" 段。
 *
 * ---------- 启停约定 ----------
 *   模块配置段里的 "enable" 字段（缺省 true）是统一的启停开关，模块需在 enabled(ctx) 里读取它。
 *   配置生成器在 builder/ 下（不联网、不保存），扫描 modules/ 发现模块，
 *   每个模块的配置卡片由模块自己的 config-card.js 声明（可选文件），「模块启停」卡片
 *   就是通过写 enable 字段来控制模块的。
 *
 * ---------- 定时建议 ----------
 *   cron: 20 * * * *（按需调整。模块可用 intervalHours 自行节流，定时任务频率高对已节流的模块无害）
 *
 * ---------- 命令行调试 ----------
 *   node immortal.js <模块名...> [--force]
 *   只跑指定模块（按文件夹名或日志标签匹配）；--force = 调试模式：
 *   忽略启停与节流直接运行，且本次成功不记账（不影响正式节流节奏）
 *
 * 依赖：无第三方依赖（纯 Node 内置模块）
 */

'use strict';

const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ==================== 配置解析 ====================
// 整份 IMMORTAL_CONFIG（JSON）只在启动时解析一次：全局字段与各模块段都从 RAW 里读。
// 没设置或不是合法 JSON 时 RAW 为 null，模块应自行判断
let RAW_PARSE_ERROR = null; // JSON 非法时先记下原因，等日志系统就绪后再报告
function loadRawConfig() {
  const envRaw = process.env.IMMORTAL_CONFIG;
  if (!envRaw || !envRaw.trim()) return null;
  try {
    return JSON.parse(envRaw);
  } catch (e) {
    RAW_PARSE_ERROR = e.message;
    return null;
  }
}
const RAW = loadRawConfig();

// ==================== 日志系统 ====================
// 输出到控制台（青龙自动落盘）并追加写入统一汇总文件（默认脚本同目录 immortal.log，
// 可用配置项 "logFile" 指定路径）。自动清理：删除超过 "logDays" 天（默认3天，0=不清理）的旧行
const LOG_FILE =
  (RAW && typeof RAW.logFile === 'string' && RAW.logFile.trim()) || path.join(__dirname, 'immortal.log');
const LOG_DAYS = (() => {
  const v = RAW && RAW.logDays;
  if (v === undefined || v === null) return 3; // 未配置用默认 3；配置为 0 表示不自动清理
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 3; // 非法值回退默认
  return Math.floor(n);
})();
function pruneLog() {
  try {
    if (LOG_DAYS === 0) return; // 0 = 不自动清理
    if (!fs.existsSync(LOG_FILE)) return;
    const cutoff = Date.now() - LOG_DAYS * 86400 * 1000;
    // 成块清理：一行带时间戳的日志 + 它后面跟的无时间戳行（续行/转发输出）算一个块，
    // 块头超期则整块删除；无时间戳的行跟随最近一个时间戳行的去留
    const kept = [];
    let keepBlock = true;
    let sawHeader = false;
    for (const line of fs.readFileSync(LOG_FILE, 'utf8').split('\n')) {
      const m = line.match(/^\[(\d{4})\/(\d{1,2})\/(\d{1,2})/);
      if (m) {
        sawHeader = true;
        keepBlock = new Date(+m[1], +m[2] - 1, +m[3]).getTime() >= cutoff;
      } else if (!sawHeader) {
        continue; // 文件开头就没有时间戳的孤儿行，直接清掉
      }
      if (keepBlock) kept.push(line);
    }
    fs.writeFileSync(LOG_FILE, kept.join('\n'));
  } catch (e) {
    // 清理失败（磁盘满/只读等）不能静默——否则会出现“看着在清理、实际啥也没干”的假象
    console.error(`[pruneLog] 日志清理失败: ${e && e.message ? e.message : e}`);
  }
}
pruneLog();
// 日志模式：simple=精简（默认）· full=完整调试。精简模式只保留关键动作/结果/异常，
// 流程明细仅 full 模式输出
const LOG_FULL = String((RAW && RAW.logMode) || '').toLowerCase() === 'full';
// 统一时间戳格式：月/日/时/分/秒固定位数补零（2026/06/07 08:09:05）。
// pruneLog 的清理正则依赖此格式，两处必须保持一致
const pad2 = (n) => String(n).padStart(2, '0');
const tsNow = (d = new Date()) =>
  `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ` +
  `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
// log(msg, who, verbose)：verbose=该行属流程明细（true=仅 full 模式输出）。
// 所有日志（框架、模块、转发输出）统一从这里落盘：格式 = [时间] [标签] 正文
const log = (msg, who, verbose) => {
  if (verbose && !LOG_FULL) return;
  const line = `[${tsNow()}] [${who || '主脚本'}] ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch (_) {}
};
// 转发子进程等自有格式的输出：统一补上时间戳和标签再落正文，
// 保证汇总日志时间格式统一、pruneLog 能正确识别块头。
// keep 参数：'always'=异常/结果行（精简模式保留）；'verbose'=明细（仅 full 模式）
const logRaw = (line, keep, who) => {
  if (keep === 'verbose' && !LOG_FULL) return;
  log(String(line).trimEnd(), who);
};
// 进程级兜底：模块里“发射后不管”的异步操作产生的拒绝/异常发生在 run() 返回之后，
// 框架的 try/catch 接不住；不兜底会打崩进程——轻则青龙任务标记失败，
// 重则崩在 saveState 之前导致成功记账丢失、模块节流失效
process.on('unhandledRejection', (e) => log(`❌ 未处理的Promise拒绝: ${e && e.message ? e.message : e}`));
process.on('uncaughtException', (e) => log(`❌ 未捕获异常: ${e && e.message ? e.message : e}`));

// ==================== 模块发现与调度 ====================
const MODULES_DIR = path.join(__dirname, 'modules');

// 扫描 modules/ 下的一级子文件夹，每个文件夹里的 index.js 即模块入口
function discoverModules() {
  if (!fs.existsSync(MODULES_DIR)) {
    log('⚠️ 未找到 modules 目录，无模块可运行');
    return [];
  }
  return fs
    .readdirSync(MODULES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map((d) => {
      try {
        const mod = require(path.join(MODULES_DIR, d.name, 'index.js'));
        if (!mod || typeof mod.run !== 'function') throw new Error('缺少 run(ctx) 导出');
        return {
          key: d.name, // 状态文件的键 = 文件夹名
          name: mod.name || d.name, // 日志标签
          enabled: typeof mod.enabled === 'function' ? mod.enabled : null,
          intervalHours: mod.intervalHours,
          run: mod.run,
          dir: path.join(MODULES_DIR, d.name),
        };
      } catch (e) {
        log(`❌ 模块 ${d.name} 加载失败: ${e.message}`);
        return null;
      }
    })
    .filter(Boolean);
}

// 模块级最小间隔的状态文件（记录各模块上次成功运行时间戳）
const STATE_FILE = path.join(__dirname, '.immortal_module_state.json');
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (_) {
    return {};
  }
}
function saveState(st) {
  try {
    // 先写临时文件再原子替换：进程被强杀/断电时不会留下写了一半的坏 JSON
    // （状态文件坏了的代价是 loadState 返回 {}，所有模块节流一次性失效）
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(st));
    fs.renameSync(tmp, STATE_FILE);
  } catch (_) {}
}

function makeCtx(m) {
  return {
    raw: RAW,
    full: LOG_FULL,
    sleep,
    moduleDir: m.dir,
    log: (msg, verbose) => log(msg, m.name, verbose),
    logRaw: (line, keep) => logRaw(line, keep, m.name),
  };
}

// 解析模块声明的最小间隔（小时）：支持数字或 (ctx)=>数字，<=0 视为每次都跑
function resolveIntervalHours(m, ctx) {
  try {
    const v = typeof m.intervalHours === 'function' ? m.intervalHours(ctx) : m.intervalHours;
    return Number(v) || 0;
  } catch (_) {
    return 0;
  }
}

// 命令行参数：node immortal.js [模块名...] [--force]
const ARGS = process.argv.slice(2);
const FORCE = ARGS.includes('--force');
const ONLY = ARGS.filter((a) => a !== '--force');

(async () => {
  log('========== immortal 启动（模块化框架） ==========');

  // 随机延迟 0~randomDelay 秒（0=关闭），避免整点请求特征过于规律
  const randomDelay = RAW && RAW.randomDelay !== undefined ? Number(RAW.randomDelay) || 0 : 300;
  if (randomDelay > 0) {
    const delay = Math.floor(Math.random() * randomDelay * 1000);
    log(`随机延迟 ${(delay / 1000).toFixed(0)}s 后开始发请求`);
    await sleep(delay);
  }
  if (RAW_PARSE_ERROR) {
    log(`❌ IMMORTAL_CONFIG 不是合法JSON: ${RAW_PARSE_ERROR}`);
  } else if (!RAW) {
    log('⚠️ 未设置 IMMORTAL_CONFIG：ctx.raw 为 null，没有自行兜底配置的模块会跳过');
  }

  // 1. 发现模块；命令行指定模块名时只保留匹配的（调试用）
  let mods = discoverModules();
  if (!mods.length) {
    log('❌ 没有可用模块，退出');
    return;
  }
  if (ONLY.length) {
    const wanted = mods.filter((m) => ONLY.includes(m.key) || ONLY.includes(m.name));
    const missing = ONLY.filter((n) => !wanted.some((m) => m.key === n || m.name === n));
    if (missing.length) {
      log(`❌ 找不到模块: ${missing.join(' / ')}（可用: ${mods.map((m) => m.key).join(' / ')}）`);
      return;
    }
    mods = wanted;
    log(`调试运行：只跑 ${wanted.map((m) => m.name).join(' / ')}`);
  }

  // 2. 逐模块判断启用与间隔，收集本轮要跑的任务
  //    --force 调试模式：跳过启停与节流判断直接运行
  const state = loadState();
  const tasks = [];
  let skippedThrottle = 0;
  for (const m of mods) {
    const ctx = makeCtx(m);
    if (!FORCE) {
      let on = false;
      try {
        on = m.enabled ? !!(await m.enabled(ctx)) : true;
      } catch (e) {
        ctx.log(`❌ enabled 判断异常: ${e.message}`);
      }
      if (!on) continue;
      const ih = resolveIntervalHours(m, ctx);
      if (ih > 0) {
        const last = state[m.key] || 0;
        const elapsedH = (Date.now() - last) / 3600000;
        if (last && elapsedH < ih) {
          skippedThrottle++;
          ctx.log(`距上次成功 ${elapsedH.toFixed(1)}h < 间隔 ${ih}h，跳过（约 ${(ih - elapsedH).toFixed(1)}h 后恢复）`, true);
          continue;
        }
      }
    }
    tasks.push({ m, ctx, forced: FORCE });
  }
  if (!tasks.length) {
    log('没有任何启用的模块需要运行，结束');
    return;
  }
  log(`启动模块（并行）：${tasks.map((t) => t.m.name).join(' / ')}`);

  // 3. 并行执行：allSettled 语义——单个模块抛错不影响其他模块
  const results = await Promise.all(
    tasks.map(async (t) => {
      const t0 = Date.now();
      const secs = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
      try {
        const r = await t.m.run(t.ctx);
        const ok = r !== false; // run() 显式 resolve(false) = 本次不算成功
        t.ctx.log(ok ? `✅ 完成，耗时 ${secs()}` : `⚠️ 返回 false，本次不计成功，耗时 ${secs()}`);
        return { t, ok, forced: t.forced };
      } catch (e) {
        t.ctx.log(`❌ 模块异常: ${e.message}（耗时 ${secs()}）`);
        return { t, ok: false, forced: t.forced };
      }
    })
  );

  // 4. 记录成功模块的时间戳（供模块级间隔判断）；--force 调试运行不记账
  let dirty = false;
  let okCount = 0;
  for (const { t, ok, forced } of results) {
    if (ok) {
      okCount++;
      if (!forced) {
        state[t.m.key] = Date.now();
        dirty = true;
      }
    }
  }
  if (dirty) saveState(state);

  log(
    `本轮结束：成功 ${okCount} · 失败 ${results.length - okCount}` +
      (skippedThrottle ? ` · 节流跳过 ${skippedThrottle}` : '') +
      (FORCE ? ' · 调试模式（不记账）' : '')
  );
  log('========== 全部完成 ==========');
})();
