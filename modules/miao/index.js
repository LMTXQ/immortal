/**
 * 喵喵内网穿透（frp.mcwxhx.xyz）每日签到模块
 * ================================================
 * 流程：GET 登录页拿 PHPSESSID → POST 账号密码登录 → GET 签到页提取 csrf_token → GET 执行签到。
 * 模块内多账号串行执行，账号间按 interval 间隔；单个账号失败不影响其他账号。
 *
 * 配置（IMMORTAL_CONFIG 的 "miao" 段，由配置生成器产出）：
 *   "miao": {
 *     "accounts": [
 *       {"username": "your_account", "password": "***", "remark": "主号"}
 *     ],
 *     "schedule": "daily",     // 可选，执行频率："daily"=每日一次（默认）/ "every"=每次项目运行都执行
 *     "interval": 1000,        // 可选，多账号之间的间隔毫秒（默认 1000；0=不等待）
 *     "expireRemind": {        // 可选，签到成功后检查隧道/节点到期并汇总发一条 QQ 消息
 *       "enable": true,
 *       "days": 7,             // 剩余天数小于该值时提醒
 *       "qqbot": { "appid": "...", "secret": "...", "targets": ["群openid"] }
 *     },
 *     "enable": true           // false=禁用本模块
 *   }
 * 说明：本项目每日多次运行，但签到每日只需一次。daily 模式下按账号在状态文件
 *   modules/miao/.miao_state.json 里记录最后一次成功签到的本地日期（YYYY-MM-DD）：
 *   当天已成功则下次运行跳过；登录/签到失败（含网络波动连不上网站）不记录日期，
 *   下次项目运行会继续重试；跨过零点后自动重新执行。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { URL, URLSearchParams } = require('url');
const qqbot = require('./qqbot');

const BASE_URL = 'https://frp.mcwxhx.xyz';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const TIMEOUT = 20000;

/* ------------------------------------------------------------------ */
/* 通用请求（手动管理 Cookie，不依赖第三方库）                          */
/* ------------------------------------------------------------------ */

function newCookieJar() {
  return { pairs: new Map(), cookie: '' };
}

function request(method, path, { body, headers = {}, cookieJar } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE_URL);
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : require('http');

    const reqHeaders = {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Referer: BASE_URL + '/?page=login',
      ...headers,
    };
    if (cookieJar && cookieJar.cookie) {
      reqHeaders['Cookie'] = cookieJar.cookie;
    }
    if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
      reqHeaders['Content-Length'] = Buffer.byteLength(body);
    }

    const req = lib.request(
      {
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method,
        headers: reqHeaders,
      },
      (res) => {
        // 记录 Set-Cookie 到 jar
        if (cookieJar) {
          const setCookies = res.headers['set-cookie'] || [];
          for (const sc of setCookies) {
            const kv = sc.split(';')[0];
            const name = kv.split('=')[0].trim();
            cookieJar.pairs.set(name, kv);
          }
          cookieJar.cookie = [...cookieJar.pairs.values()].join('; ');
        }

        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      }
    );

    req.setTimeout(TIMEOUT, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/* ------------------------------------------------------------------ */
/* 业务流程                                                            */
/* ------------------------------------------------------------------ */

/** 模拟登录，成功后 session cookie 存于 jar */
async function login(username, password) {
  const jar = newCookieJar();

  // 1. GET 登录页，拿 PHPSESSID
  const page = await request('GET', '/?page=login', { cookieJar: jar });
  if (page.status !== 200) {
    throw new Error(`登录页请求失败 HTTP ${page.status}`);
  }

  // 2. POST 登录（g-recaptcha-response 站点未启用验证码，留空）
  const payload = new URLSearchParams({
    username,
    password,
    'g-recaptcha-response': '',
  }).toString();

  const loginRes = await request('POST', '/?action=login&page=login', {
    body: payload,
    cookieJar: jar,
    headers: {
      Origin: BASE_URL,
      Referer: BASE_URL + '/?page=login',
    },
  });

  // 登录成功后端会跳转 /?page=panel；未跳转说明账号密码错误
  if (loginRes.status !== 302 && loginRes.status !== 200) {
    throw new Error(`登录请求异常 HTTP ${loginRes.status}`);
  }
  if (loginRes.status === 200 && loginRes.body.includes('id="login-form"')) {
    // 仍在登录页 → 登录失败（密码错误等），提取错误提示
    const errMatch = loginRes.body.match(/<div[^>]*class="[^"]*alert[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const errMsg = errMatch ? errMatch[1].replace(/<[^>]+>/g, '').trim() : '未知错误（返回了登录页）';
    throw new Error(`登录失败：${errMsg}`);
  }

  return jar;
}

/** 每日签到 */
async function dailySign(jar) {
  // 1. 打开签到页提取 csrf_token
  const signPage = await request('GET', '/?page=panel&module=sign', {
    cookieJar: jar,
    headers: { Referer: BASE_URL + '/?page=panel' },
  });
  if (signPage.status !== 200) {
    throw new Error(`签到页请求失败 HTTP ${signPage.status}（可能登录态失效）`);
  }
  if (signPage.body.includes('id="login-form"')) {
    throw new Error('签到页被重定向回登录页，登录态无效');
  }

  const csrfMatch = signPage.body.match(/var\s+csrf_token\s*=\s*"([^"]+)"/);
  if (!csrfMatch) {
    throw new Error('未能在签到页找到 csrf_token');
  }
  const csrf = csrfMatch[1];

  // 2. GET 执行签到
  const signRes = await request('GET', `/?page=panel&module=sign&sign&csrf=${encodeURIComponent(csrf)}`, {
    cookieJar: jar,
    headers: { Referer: BASE_URL + '/?page=panel&module=sign' },
  });

  return signRes.body.trim();
}

/* ------------------------------------------------------------------ */
/* 配置解析                                                            */
/* ------------------------------------------------------------------ */

// 只读 IMMORTAL_CONFIG 的 miao 同名配置段
function resolveAccounts(ctx) {
  const sec = ctx.raw && ctx.raw.miao && typeof ctx.raw.miao === 'object' ? ctx.raw.miao : null;
  if (sec && Array.isArray(sec.accounts)) {
    return sec.accounts.filter((a) => a && a.username && a.password);
  }
  return [];
}

// 执行频率："daily"=每日一次（默认）/ "every"=每次项目运行都执行
function resolveSchedule(ctx) {
  const sec = ctx.raw && ctx.raw.miao && typeof ctx.raw.miao === 'object' ? ctx.raw.miao : {};
  const v = String(sec.schedule || '').trim().toLowerCase();
  return v === 'every' ? 'every' : 'daily';
}

/* ------------------------------------------------------------------ */
/* 每日成功记录（本模块目录内持久化，按账号隔离）                       */
/* ------------------------------------------------------------------ */
// 结构：{ version:1, accounts:{ "<username小写>": "YYYY-MM-DD" } }
const STATE_FILE = '.miao_state.json';

function todayStr(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function loadState(ctx) {
  const file = path.join(ctx.moduleDir, STATE_FILE);
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && typeof j === 'object' && j.accounts && typeof j.accounts === 'object') return j;
  } catch (_) {}
  return { version: 1, accounts: {} };
}

function saveState(ctx, state) {
  const file = path.join(ctx.moduleDir, STATE_FILE);
  try {
    // 先写临时文件再原子替换，避免进程被强杀时留下坏 JSON
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, file);
    return null;
  } catch (e) {
    return e.message;
  }
}

function accountKey(username) {
  return String(username).trim().toLowerCase();
}

/* ------------------------------------------------------------------ */
/* 到期信息解析（隧道列表页 + 主页节点卡片）                            */
/* ------------------------------------------------------------------ */

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function stripTags(html) {
  return decodeEntities(String(html).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** 从含「日期 + 剩 N 天」的文本中提取到期信息；解析失败返回 null */
function parseExpireText(text) {
  const s = String(text || '');
  const dateMatch = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (!dateMatch) return null;
  const date = dateMatch[0];
  let daysLeft = null;
  const dayMatch = s.match(/剩\s*(-?\d+)\s*天/);
  if (dayMatch) {
    daysLeft = Number(dayMatch[1]);
  } else {
    const target = new Date(Number(dateMatch[1]), Number(dateMatch[2]) - 1, Number(dateMatch[3]));
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    daysLeft = Math.round((target - today) / 86400000);
  }
  return { date, daysLeft };
}

/** 解析隧道列表页：返回 [{ name, nodeName, date, daysLeft }] */
function parseProxies(html) {
  const out = [];
  const tbodyMatch = String(html).match(/<table[^>]*class="[^"]*proxy-table[^"]*"[^>]*>[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/i);
  if (!tbodyMatch) return out;
  const rows = tbodyMatch[1].match(/<tr[\s>][\s\S]*?<\/tr>/gi) || [];
  for (const row of rows) {
    const tds = row.match(/<td[\s>][\s\S]*?<\/td>/gi) || [];
    if (tds.length < 8) continue;
    const name = stripTags(tds[2]);
    const nodeName = stripTags(tds[5]);
    const exp = parseExpireText(stripTags(tds[7]));
    if (!name || !exp) continue;
    out.push({ name, nodeName, date: exp.date, daysLeft: exp.daysLeft });
  }
  return out;
}

/** 解析主页节点卡片：返回 Map<节点名, { name, date, daysLeft }>（无到期时间的节点不入 Map） */
function parseNodes(html) {
  const out = new Map();
  const src = String(html);
  const cardRe = /<div[^>]*class="[^"]*sp-hm-ncard[^"]*"[^>]*data-node-id="(\d+)"[^>]*>/gi;
  const starts = [];
  let m;
  while ((m = cardRe.exec(src))) starts.push({ index: m.index, id: m[1] });
  for (let i = 0; i < starts.length; i++) {
    const chunk = src.slice(starts[i].index, i + 1 < starts.length ? starts[i + 1].index : src.length);
    const nameMatch = chunk.match(/<p[^>]*class="[^"]*sp-hm-ncard-name[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
    const name = nameMatch ? stripTags(nameMatch[1]) : '';
    if (!name) continue;

    // 找包含「到期时间」的 p.sp-hm-ncard-groups，再取其中 span.v 的文本
    let expireText = '';
    const groups = chunk.match(/<p[^>]*class="[^"]*sp-hm-ncard-groups[^"]*"[^>]*>[\s\S]*?<\/p>/gi) || [];
    for (const g of groups) {
      if (!/到期时间/.test(stripTags(g))) continue;
      const vIdx = g.search(/<span[^>]*class="[^"]*\bv\b[^"]*"[^>]*>/i);
      if (vIdx < 0) continue;
      const gt = g.indexOf('>', vIdx);
      expireText = stripTags(g.slice(gt + 1));
      break;
    }
    const exp = parseExpireText(expireText);
    if (exp) out.set(name, { name, date: exp.date, daysLeft: exp.daysLeft });
  }
  return out;
}

/** 用已登录的 session 拉取隧道列表与主页节点信息 */
async function fetchExpiryInfo(jar) {
  const proxiesRes = await request('GET', '/?page=panel&module=proxies', {
    cookieJar: jar,
    headers: { Referer: BASE_URL + '/?page=panel' },
  });
  if (proxiesRes.status !== 200) throw new Error(`隧道列表页请求失败 HTTP ${proxiesRes.status}`);
  if (proxiesRes.body.includes('id="login-form"')) throw new Error('隧道列表页被重定向回登录页，登录态无效');

  const homeRes = await request('GET', '/?page=panel', {
    cookieJar: jar,
    headers: { Referer: BASE_URL + '/?page=panel&module=proxies' },
  });
  if (homeRes.status !== 200) throw new Error(`主页请求失败 HTTP ${homeRes.status}`);

  return { proxies: parseProxies(proxiesRes.body), nodes: parseNodes(homeRes.body) };
}

function resolveExpireRemind(ctx) {
  const sec = ctx.raw && ctx.raw.miao && typeof ctx.raw.miao === 'object' ? ctx.raw.miao : {};
  const er = sec.expireRemind && typeof sec.expireRemind === 'object' ? sec.expireRemind : null;
  if (!er) return null;
  const q = er.qqbot && typeof er.qqbot === 'object' ? er.qqbot : {};
  const appid = String(q.appid || '').trim();
  const secret = String(q.secret || '').trim();
  const targets = (Array.isArray(q.targets) ? q.targets : [])
    .map((t) => String(t || '').trim())
    .filter(Boolean);
  // enable 显式 false 关闭；未显式配置时，填齐 qqbot 凭据与目标即视为开启
  if (er.enable === false) return null;
  if (er.enable !== true && !(appid && secret && targets.length)) return null;
  if (!(appid && secret && targets.length)) return null;
  let days = Number(er.days);
  if (!Number.isFinite(days) || days < 0) days = 7;
  return { days, appid, secret, targets };
}

/** 汇总所有账号的到期信息，返回剩余天数小于阈值的节点/隧道条目 */
function collectExpiryItems(accountsInfo, days) {
  const nodeItems = []; // { account, node, date, daysLeft, tunnels: [name] }
  const proxyItems = []; // { account, name, nodeName, date, daysLeft }
  for (const info of accountsInfo) {
    const account = info.remark;
    // 该账号隧道用到的节点（按名字归组），节点到期只在被账号隧道使用时才检查
    const nodeToTunnels = new Map();
    for (const p of info.proxies) {
      if (!nodeToTunnels.has(p.nodeName)) nodeToTunnels.set(p.nodeName, []);
      nodeToTunnels.get(p.nodeName).push(p.name);
    }
    for (const [nodeName, tunnels] of nodeToTunnels) {
      const node = info.nodes.get(nodeName);
      if (!node) continue; // 无该节点或节点无到期时间，跳过
      if (node.daysLeft < days) {
        nodeItems.push({
          account,
          node: nodeName,
          date: node.date,
          daysLeft: node.daysLeft,
          tunnels,
        });
      }
    }
    for (const p of info.proxies) {
      if (p.daysLeft < days) {
        proxyItems.push({
          account,
          name: p.name,
          nodeName: p.nodeName,
          date: p.date,
          daysLeft: p.daysLeft,
        });
      }
    }
  }
  return { nodeItems, proxyItems };
}

function buildSummaryMessage(nodeItems, proxyItems) {
  const lines = ['**【喵喵到期提醒】**'];
  if (nodeItems.length) {
    lines.push('');
    lines.push('**节点到期：**');
    for (const n of nodeItems) {
      lines.push(`- ${n.account} / ${n.node}：${n.date}（剩 ${n.daysLeft} 天）`);
      lines.push(`  受影响隧道：${n.tunnels.join('、')}`);
    }
  }
  if (proxyItems.length) {
    lines.push('');
    lines.push('**隧道到期：**');
    for (const p of proxyItems) {
      lines.push(`- ${p.account} / ${p.name}（${p.nodeName}）：${p.date}（剩 ${p.daysLeft} 天）`);
    }
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* 单账号流程                                                          */
/* ------------------------------------------------------------------ */

async function keepalive(ctx, acc, index) {
  const remark = acc.remark || `账号${index}`;
  const username = String(acc.username || '').trim();
  if (!username || !acc.password) {
    ctx.log(`${remark} ❌ 缺少 username / password，跳过`);
    return { ok: false, jar: null };
  }
  try {
    const jar = await login(username, acc.password);
    ctx.log(`${remark} 登录成功`, true);
    const result = await dailySign(jar);
    ctx.log(`${remark} 签到结果：${(result || '（无返回内容）').slice(0, 200)}`);
    return { ok: true, jar };
  } catch (e) {
    ctx.log(`${remark} ❌ 失败：${e.message}`);
    return { ok: false, jar: null };
  }
}

module.exports = {
  name: '喵喵内网穿透',
  enabled(ctx) {
    const sec = ctx.raw && ctx.raw.miao && typeof ctx.raw.miao === 'object' ? ctx.raw.miao : null;
    if (sec && sec.enable === false) {
      ctx.log('配置中已禁用（miao.enable=false），跳过');
      return false;
    }
    if (!resolveAccounts(ctx).length) {
      ctx.log('未配置（miao.accounts 里没有同时填 username 和 password 的账号），跳过');
      return false;
    }
    return true;
  },
  intervalHours() {
    // 恒返回 0：框架级节流按模块整体记录上次成功时间，只要有一个账号成功就会挡住
    // 失败账号下次重试；因此节流交给模块内按账号+日期自行判断（见 run 中的 daily 逻辑）
    return 0;
  },
  async run(ctx) {
    const accounts = resolveAccounts(ctx);
    const sec = ctx.raw && ctx.raw.miao && typeof ctx.raw.miao === 'object' ? ctx.raw.miao : {};
    // interval 缺省 1000；显式填 0 表示账号之间不等待
    const rawInterval = sec.interval;
    const interval =
      rawInterval === undefined || rawInterval === null || rawInterval === ''
        ? 1000
        : Math.max(0, Number(rawInterval) || 0);
    const schedule = resolveSchedule(ctx);
    const today = todayStr();
    const state = loadState(ctx);
    ctx.log(`共 ${accounts.length} 个账号，开始签到（模式：${schedule === 'every' ? '每次执行' : '每日执行'}）`, true);

    let okCount = 0;
    let failCount = 0;
    let skipCount = 0;
    const remindCfg = resolveExpireRemind(ctx);
    const accountsInfo = []; // 签到成功且拿到 session 的账号，用于到期检查

    for (let i = 0; i < accounts.length; i++) {
      const remark = accounts[i].remark || `账号${i + 1}`;
      const key = accountKey(accounts[i].username);
      if (schedule === 'daily' && state.accounts[key] === today) {
        skipCount++;
        ctx.log(`${remark} 今日（${today}）已签到成功，跳过`, true);
        continue;
      }
      if (okCount + failCount > 0 && interval > 0) await ctx.sleep(interval);
      const res = await keepalive(ctx, accounts[i], i + 1);
      if (res.ok) {
        okCount++;
        state.accounts[key] = today;
        const werr = saveState(ctx, state);
        if (werr) ctx.log(`${remark} ⚠️ 签到成功但状态文件写入失败：${werr}`);
        if (remindCfg) accountsInfo.push({ remark, jar: res.jar });
      } else {
        failCount++;
      }
    }
    ctx.log(`签到完成：成功 ${okCount} · 失败 ${failCount} · 今日已签跳过 ${skipCount} / 共 ${accounts.length}`, true);

    // 到期检查：仅对本次签到成功的账号执行；全部账号收集后只发一条汇总
    if (remindCfg && accountsInfo.length) {
      const infos = [];
      for (const acc of accountsInfo) {
        try {
          const { proxies, nodes } = await fetchExpiryInfo(acc.jar);
          infos.push({ remark: acc.remark, proxies, nodes });
        } catch (e) {
          ctx.log(`${acc.remark} ⚠️ 到期信息获取失败：${e.message}`);
        }
      }
      const { nodeItems, proxyItems } = collectExpiryItems(infos, remindCfg.days);
      if (nodeItems.length || proxyItems.length) {
        const msg = buildSummaryMessage(nodeItems, proxyItems);
        ctx.log(`到期提醒：节点 ${nodeItems.length} 个、隧道 ${proxyItems.length} 条低于 ${remindCfg.days} 天，发送 QQ 消息`);
        for (const target of remindCfg.targets) {
          const r = await qqbot.sendGroup(target, msg, remindCfg.appid, remindCfg.secret);
          if (!r.ok) ctx.log(`⚠️ QQ 提醒发送失败（${target}）：${r.msg}`);
        }
      } else {
        ctx.log(`到期检查：没有低于 ${remindCfg.days} 天的节点或隧道`);
      }
    }

    if (failCount > 0) return false; // 有账号失败：本次不算成功，下次项目运行继续重试
  },
};
