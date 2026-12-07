/**
 * TeleAgent 星辰超级智能体 (agent.teleai.com.cn) 保活模块
 * ================================================
 * 云电脑「长时间未活跃」后会关机（实测约 1 小时，期间有真实操作则重新计时），更久不活跃会被回收。
 * 本模块用 cookie 重放网页前端对实例管理接口的调用，并模拟一次「AI 操作云电脑」的文件操作。
 * 接口与参数对齐前端 assets/ta-web/index-*.js（2026-12-04 核对）：
 *   1. GET  /teleagent                                  —— 模拟打开页面
 *   2. GET  /superCowork/sapi/cowork/user_info          —— 校验登录态（x-token 头）
 *   3. GET  /teleagent-manager/v1/instance/list         —— 查询实例状态，按前端枚举处理：
 *      · status 0/3/undefined/>100（未启动/已关机/失败）
 *        → POST /instance/start     拉起实例（前端同款行为；statusReason=12 已回收的除外）
 *      · status=3 时的 statusReason（前端 db()）：10=长时间未活跃已关机  12=已回收
 *        已回收的实例需要用户在站点重新创建，脚本不再 start
 *      · status 1/2/5（启动/排队中）→ POST /instance/heartbeat  排队期心跳（前端最多每 30s 一次）
 *      · status 4/100（运行中）     → heartbeat → connect → refresh → AI 实操
 *   4. POST /teleagent-manager/v1/instance/connect  body {"id":"<实例ID>"}
 *      → 返回 connectURL（远程桌面网页地址）。网页拿到地址后会打开桌面页面建立真实会话；
 *        本模块只确认地址是否返回，不建立桌面会话。
 *   5. POST /teleagent-manager/v1/instance/refresh  body {"id":"<实例ID>"}
 *      → 网页在「每个文件操作之前」都会先发一次。请求体缺 id 会被服务端拒绝（error.code=1）。
 *   6. AI 实操：签发 JWT → 发 aiuse action（链路见下方 v3）
 *   7. GET  /superCowork/sapi/user/portal/api/notify/unread_count —— 页面周期轮询
 * 请求头对齐前端：`X-Client-Platform: web`；start/connect/heartbeat/refresh 请求体均为 {"id":"<实例ID>"}。
 * 服务端约定（实测）：manager 接口的业务错误也返回 HTTP 200，结果在 body.error.{code,message}，
 * code=0 才是成功；error.code=4001 或 message 含"云端登录已失效"表示登录过期（另见 HTTP 401）。
 *
 * 【验证情况（截至 2026-12-04，如实记录）】
 *   已验证：AI 文件操作确实作用在云电脑上（建目录 → 列目录可见 → 删除 → 消失）。
 *   已修复：早期版本 refresh 请求体为 {}，每次都被服务端拒绝，却因只判 HTTP 状态码而打 ✅；
 *          现在统一判 error.code，失败会如实输出。
 *   未验证：修好的 refresh 能否重置"长时间未活跃"计时。此前脚本每 20 分钟运行一次（refresh 实际
 *          失效），实例仍会关机。若修复后仍关机，下一步方向是网页真实使用时的桌面会话
 *          （connectURL），脚本目前没有建立它。
 *
 * v3「AI 实操云电脑」：模拟网页的 AI 文件操作（网页每次文件操作前先发 refresh {id}，再发 action）。
 *   本模块用 cookie 签发 JWT，再发一次 aiuse 文件操作，全自动。完整链路（全部由 cookie 自动获取）：
 *     A. GET  https://gwyilian.ctyun.cn/gateway/v1/taSysInfo?version=none
 *          → data.aiuseproxy.paths[0] = { domain, secuPort }  → aiuse base = https://domain:port
 *     B. POST /teleagent-filecenter/v1/files/token   body:{instance_id, workspace?}
 *          头 = X-Token(=x-token)+X-Timestamp+X-Nonce+X-SuperAgent-Device-Id+X-App-Version+X-OS-Type
 *          → { jwt, expire_at(秒), workspace }   实测有效期约 48 小时；缓存剩余 ≤60s 即重签
 *     C. POST {aiuseBase}/aiuse/proxy/v1/action?actionName=ListFiles  body:{Path:workspace,All:true,SortBy:"name"}
 *          头 = aiuse-authorization: Bearer <jwt> + x-client-trace-id
 *          → 对云电脑工作区列目录（只读）。成功判定 = HTTP 2xx 且 resultCode=0
 *   【实测已验证 2026-12-04】全链路打通：user_info/instance/list/gateway/files/token 均 200，
 *   JWT scope=[workspace:read,proxy:invoke]，workspace=D:\Data\，aiuseBase=https://eshare-alpha.ctyun.cn。
 *   actionName 用 ListFiles（不是 ListDir，后者会 40403 Action not found）。files/token 有签发频控，
 *   重复现签返回 TOKEN_ISSUE_FAILED，故 JWT 按 instance 缓存复用（剩余>60s 复用）。
 *   实例刚开机、内部服务未就绪时 action 会返回 503（connection to daemon lost / 5003
 *   MAIN_CHANNEL_UNSUPPORTED），开机完成后可正常执行；此时如实记录失败，不替换成别的操作。
 *   可用 action（前端 listFiles/createDirectory/deleteFile/moveFile/searchFiles 入参已对齐）：
 *     ListFiles{Path,All,SortBy} / SearchFiles{Path,Pattern,Type,Recursive} /
 *     CreateDirectory{Path,Recursive,ExistOk} / DeleteFile{Path} / MoveFile{SourcePath,TargetPath,...}
 *     其中 DeleteFile / MoveFile 只在 CreateDelete 内部使用：单独配置这两个时没有目标路径，
 *     为避免对工作区根目录执行删除/移动，脚本会跳过。
 *   复合操作 CreateDelete：建随机名空文件夹→删之（零残留）。
 *
 * 配置优先级：IMMORTAL_CONFIG 的 "teleai" 段 > 环境变量 TELEAI_CONFIG(JSON) > TELEAI_COOKIE(单账号)
 *   "teleai": {
 *     "accounts": [{"cookie": "UM_distinctid=...; x-token=...; ...", "remark": "主号"}],
 *     "enable": true,
 *     "aiOperate": true,           // 可选，false 关闭「AI 实操」，只调用实例接口（默认 true）
 *     "aiAction": "ListFiles",     // 可选，aiuse 操作名，不填默认 ListFiles（只读）
 *                                 //   "CreateDelete"=建随机空文件夹再删（零残留）
 *     "aiCmd": "echo keepalive",   // 可选，命令类 action 的参数（预留）
 *     "aiPattern": "*",            // 可选，aiAction=SearchFiles 时的搜索模式（默认 *）
 *     "aiShowResult": false,       // 可选，true 时日志打印 action 响应片段（排错用）
 *     "interval": 1000             // 可选，多账号之间的间隔毫秒（默认 1000）
 *   }
 * cookie 获取：https://agent.teleai.com.cn/teleagent 登录后 F12 控制台执行
 *   document.cookie 整串复制（脚本自动提取 x-token）
 * x-token 有效期约 29 天，剩余不足 7 天告警；过期需重新复制 cookie。
 * 注意：status=3(关机)时 start 只是把实例重新排队开机（需 1~5 分钟），本轮不再做 connect/refresh/AI 实操；
 * 若实例被彻底释放（列表为空），需要用户在站点上重新创建云电脑，脚本无法代办。
 */

'use strict';

const https = require('https');

// AI 实操云电脑相关（v3）：文件服务地址发现网关 + action 操作集
const GATEWAY_HOST = 'gwyilian.ctyun.cn';
const GATEWAY_PATH = '/gateway/v1/taSysInfo';
// action 名 → 日志里显示的中文名（未知 action 原样显示）
const ACTION_LABELS = {
  ListFiles: '列出文件',
  SearchFiles: '搜索文件',
  CreateDirectory: '新建目录',
  DeleteFile: '删除文件',
  MoveFile: '移动文件',
};

const HOST = 'agent.teleai.com.cn';
const ORIGIN = `https://${HOST}`;
const REFERER = `${ORIGIN}/teleagent`;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/131.0.0.0 Safari/537.36';

// ==================== 工具 ====================
function getCookieValue(cookieStr, name) {
  const m = cookieStr.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  return m ? m[1] : null;
}

/** 解析 JWT payload（不校验签名），返回 { exp, iat, accountId } 或 null */
function parseJwt(jwt) {
  try {
    const part = jwt.split(':')[1] || jwt; // 兼容 "Em9xR4:<jwt>" 前缀格式
    const payload = JSON.parse(Buffer.from(part.split('.')[1], 'base64').toString('utf8'));
    return payload;
  } catch (_) {
    return null;
  }
}

// ==================== HTTP（纯 https 模块） ====================
function request(method, reqPath, cookie, extraHeaders = {}, body = null) {
  return new Promise((resolve) => {
    const headers = {
      'User-Agent': UA,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Referer: REFERER,
      Origin: ORIGIN,
      Cookie: cookie,
      ...extraHeaders,
    };
    if (body) headers['Content-Length'] = Buffer.byteLength(body);
    const req = https.request(
      { hostname: HOST, path: reqPath, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
        });
      }
    );
    req.on('error', (e) => resolve({ status: 0, body: String(e.message) }));
    req.setTimeout(15000, () => req.destroy(new Error('请求超时')));
    if (body) req.write(body);
    req.end();
  });
}

/** 跨 host 请求（gateway / aiuse proxy 用），host 可为 "domain:port" */
function httpRequest(hostname, port, method, reqPath, headers, body) {
  return new Promise((resolve) => {
    const h = { ...headers };
    if (body) h['Content-Length'] = Buffer.byteLength(body);
    const req = https.request(
      { hostname, port, path: reqPath, method, headers: h },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', (e) => resolve({ status: 0, body: String(e.message) }));
    req.setTimeout(15000, () => req.destroy(new Error('请求超时')));
    if (body) req.write(body);
    req.end();
  });
}

/** 生成 UUID v4（x-client-trace-id，对齐前端 Rj()） */
function randomUuid() {
  const b = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** 实例管理接口（对齐前端：start/connect/heartbeat/refresh 请求体均为 {id}） */
const MANAGER_PATHS = {
  start: '/teleagent-manager/v1/instance/start',
  connect: '/teleagent-manager/v1/instance/connect',
  heartbeat: '/teleagent-manager/v1/instance/heartbeat',
  refresh: '/teleagent-manager/v1/instance/refresh',
};
// 需要带实例 id 的动作（对齐前端 Ny()：refresh 也必须带 id，缺失会被服务端以 error.code=1 拒绝）
const ID_ACTIONS = new Set(['start', 'connect', 'heartbeat', 'refresh', 'cancel', 'restart', 'rebuild']);
function managerPost(action, cookie, id) {
  const body = JSON.stringify(ID_ACTIONS.has(action) ? { id } : {});
  return request('POST', MANAGER_PATHS[action], cookie, {
    'Content-Type': 'application/json',
    'X-Client-Platform': 'web',
  }, body);
}

/**
 * 统一判定 manager 接口响应：返回错误描述或 null（正常）。
 * 服务端约定（2026-12-04 实测）：业务错误也返回 HTTP 200，结果在 body.error.{code,message}，
 * code=0 才是成功。只看 HTTP 状态码会把被拒绝的请求误判为成功。
 */
function respError(resp, parsed) {
  if (resp.status === 401) return 'HTTP 401 登录失效';
  let err = null;
  if (parsed && typeof parsed === 'object') {
    err = parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed;
  }
  const code = err && err.code !== undefined && err.code !== null ? String(err.code) : '';
  const msg = err ? String(err.message || err.msg || '') : '';
  if (code === '4001' || msg.includes('云端登录已失效')) return '登录已失效，请重新复制 cookie';
  if (resp.status < 200 || resp.status >= 300) return `HTTP ${resp.status}`;
  if (!err) return `响应格式异常: ${String(resp.body || '').slice(0, 80)}`;
  if (code !== '' && code !== '0') return `code=${code}${msg ? ` ${msg.slice(0, 100)}` : ''}`;
  return null;
}

// ==================== AI 实操云电脑（v3） ====================
// 三步：① 发现 aiuse base  ② files/token 签发 JWT  ③ 发一次无副作用 aiuse action。
// 全部由 cookie 自动完成，模拟"AI 智能体正在操作云电脑"——比心跳更强的活跃信号。

/** ① 解析 aiuse 文件服务地址：GET gwyilian gateway → data.aiuseproxy.paths[0] */
async function resolveAiuseBase(cookie, xToken) {
  const resp = await httpRequest(GATEWAY_HOST, 443, 'GET', `${GATEWAY_PATH}?version=none`, {
    'User-Agent': UA,
    Accept: 'application/json, text/plain, */*',
    Referer: REFERER,
    Origin: ORIGIN,
    Cookie: cookie,
    'X-Token': xToken,
    'X-Client-Platform': 'web',
  });
  let j = null;
  try { j = JSON.parse(resp.body); } catch (_) {}
  if (resp.status !== 200 || !j || Number(j.resultCode) !== 0) {
    return { base: null, err: `gateway HTTP ${resp.status} resultCode=${j ? j.resultCode : '解析失败'}` };
  }
  const p = j.data && j.data.aiuseproxy && j.data.aiuseproxy.paths && j.data.aiuseproxy.paths[0];
  if (!p || !p.domain || !p.secuPort) return { base: null, err: '响应缺少 aiuseproxy.paths[0]' };
  const base = String(p.secuPort) === '443' ? `https://${p.domain}` : `https://${p.domain}:${p.secuPort}`;
  return { base, sourceId: j.data && j.data.sourceId ? String(j.data.sourceId) : null, err: null };
}

/** ② files/token 签发短时效 JWT（对齐前端 YM() secret headers） */
async function issueFileToken(cookie, xToken, instanceId, workspace) {
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = randomUuid();
  const body = JSON.stringify({ instance_id: instanceId, ...(workspace ? { workspace } : {}) });
  const resp = await request('POST', '/teleagent-filecenter/v1/files/token', cookie, {
    'Content-Type': 'application/json',
    'X-Client-Platform': 'web',
    'X-Token': xToken,
    'X-Timestamp': ts,
    'X-Nonce': nonce,
    'X-SuperAgent-Device-Id': nonce,
    'X-App-Version': '',
    'X-OS-Type': '',
    'X-Channel-Id': '',
    'X-Runtime-Env': '',
  }, body);
  let j = null;
  try { j = JSON.parse(resp.body); } catch (_) {}
  const tok = j && (j.jwt ? j : (j.data && j.data.jwt ? j.data : null));
  if (resp.status !== 200 || !tok || !tok.jwt) {
    return { token: null, err: `files/token HTTP ${resp.status} ${resp.body.slice(0, 80)}` };
  }
  // 剩余 ≤30s 即判失效（对齐前端 expire_at*1e3 > now()+30000）
  const expireAt = Number(tok.expire_at);
  if (Number.isFinite(expireAt) && expireAt * 1000 <= Date.now() + 30000) {
    return { token: null, err: '签发的 JWT 即将过期(≤30s)' };
  }
  return {
    token: {
      jwt: tok.jwt,
      expireAt,
      workspace: tok.workspace || tok.default_workspace_dir || workspace || '',
    },
    err: null,
  };
}

/** ③ 发一次无副作用 aiuse action（默认 ListDir 只读列目录） */
async function aiuseAction(aiuseBase, jwt, actionName, params) {
  const u = new URL(`${aiuseBase}/aiuse/proxy/v1/action`);
  u.searchParams.set('actionName', actionName);
  const body = JSON.stringify({ ...params, Action: actionName });
  const resp = await httpRequest(u.hostname, u.port || 443, 'POST', u.pathname + u.search, {
    'User-Agent': UA,
    'Content-Type': 'application/json',
    'aiuse-authorization': `Bearer ${jwt}`,
    'x-client-trace-id': randomUuid(),
  }, body);
  return resp;
}

/**
 * 组合：对单个运行中实例执行一次"AI 实操"保活。
 * JWT 复用缓存（对齐前端 requestToken+expire_at）——files/token 有签发频控，重复现签会返回
 * TOKEN_ISSUE_FAILED，故剩余有效期 >60s 即复用，过期/失败才重签。
 */
const _jwtCache = new Map(); // instanceId -> { jwt, expireAt, workspace }
async function aiOperate(ctx, remark, cookie, xToken, inst) {
  const idShort = String(inst.id).slice(0, 8);
  // 实测确认正确 action：ListFiles（只读列目录，参数 {Path,All,SortBy}）；可配 SearchFiles/Execute 等
  const actionName = (inst.aiAction || 'ListFiles').trim() || 'ListFiles';

  // ① 发现 aiuse base
  const disc = await resolveAiuseBase(cookie, xToken);
  if (!disc.base) {
    ctx.log(`${remark} 🤖 实例 ${idShort}… AI实操跳过（未获取到文件服务地址）：${disc.err}`);
    return;
  }

  // ② 取 JWT：优先复用缓存，过期才重签
  let tok = _jwtCache.get(inst.id);
  if (!tok || !tok.jwt || (Number.isFinite(tok.expireAt) && tok.expireAt * 1000 <= Date.now() + 60000)) {
    const it = await issueFileToken(cookie, xToken, inst.id, inst.workspace);
    if (!it.token) {
      ctx.log(`${remark} 🤖 实例 ${idShort}… AI实操跳过（获取文件操作凭证失败）：${it.err}`);
      return;
    }
    tok = it.token;
    _jwtCache.set(inst.id, tok);
  }
  const ws = tok.workspace;

  // 单次 action 调用（返回 {ok, label, detail}）。成功 = HTTP 2xx 且 resultCode=0
  const doAction = async (act, params) => {
    const ar = await aiuseAction(disc.base, tok.jwt, act, params);
    let j = null;
    try { j = JSON.parse(ar.body); } catch (_) {}
    const rc = j && j.resultCode !== undefined && j.resultCode !== null ? Number(j.resultCode) : 0;
    const ok = ar.status >= 200 && ar.status < 300 && rc === 0;
    if (!ok && (ar.status === 401 || ar.status === 503)) _jwtCache.delete(inst.id);
    // 503 多为实例刚开机、内部服务未就绪（connection to daemon lost / MAIN_CHANNEL_UNSUPPORTED）
    const hint = !ok && ar.status === 503 ? '（实例可能刚开机、内部服务未就绪）' : '';
    return { ok, label: ACTION_LABELS[act] || act, detail: ok ? ar.body.slice(0, 60) : `HTTP ${ar.status}: ${ar.body.slice(0, 80)}${hint}` };
  };

  let results;
  if (actionName === 'CreateDelete') {
    // 复合操作：在工作区建一个随机名空文件夹，再删除它（零残留）
    const dirName = `.teleagent-keepalive-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
    const dirPath = `${ws || '/'}`.replace(/[\\/]+$/, '') + (String(ws).includes('\\') ? '\\' : '/') + dirName;
    const c = await doAction('CreateDirectory', { Path: dirPath, Recursive: false, ExistOk: false });
    const d = c.ok ? await doAction('DeleteFile', { Path: dirPath }) : { ok: false, label: 'DeleteFile', detail: '跳过(创建失败)' };
    results = [
      { ...c, label: 'CreateDirectory' },
      { ...d, label: 'DeleteFile' },
    ];
  } else if (actionName === 'DeleteFile' || actionName === 'MoveFile') {
    // 这两个操作需要明确的目标路径；单独配置时没有路径可传，为避免对工作区根目录执行，直接跳过
    ctx.log(`${remark} 🤖 实例 ${idShort}… aiAction=${actionName} 未指定目标路径，已跳过（请改用 CreateDelete）`);
    return;
  } else {
    const params =
      actionName === 'ListFiles' ? { Path: ws || '/', All: true, SortBy: 'name' } :
      actionName === 'SearchFiles' ? { Path: ws || '/', Pattern: inst.aiPattern || '*', Type: 'all', Recursive: true } :
      actionName === 'CreateDirectory' ? { Path: ws || '/', Recursive: false, ExistOk: true } :
      { Path: ws || '/' };
    results = [await doAction(actionName, params)];
  }

  for (const r of results) {
    ctx.log(
      r.ok
        ? `${remark} 🤖 实例 ${idShort}… AI实操（${r.label}）成功 ✅ 作用目录：${ws || '默认'}` +
          (inst.aiShowResult ? ` 结果=${r.detail}` : '')
        : `${remark} 🤖 实例 ${idShort}… AI实操（${r.label}）失败 ${r.detail}`
    );
  }
}

// ==================== 配置解析 ====================
// 优先级：IMMORTAL_CONFIG 的 teleai 段 > 环境变量 TELEAI_CONFIG(JSON) > TELEAI_COOKIE(单账号)
function resolveAccounts(ctx) {
  const sec = ctx.raw && ctx.raw.teleai && typeof ctx.raw.teleai === 'object' ? ctx.raw.teleai : null;
  if (sec && Array.isArray(sec.accounts)) {
    const list = sec.accounts.filter((a) => a && a.cookie);
    if (list.length) return list;
  }
  if (process.env.TELEAI_CONFIG && process.env.TELEAI_CONFIG.trim()) {
    try {
      const c = JSON.parse(process.env.TELEAI_CONFIG);
      if (Array.isArray(c.accounts) && c.accounts.length) {
        return c.accounts.filter((a) => a && a.cookie);
      }
      ctx.log('TELEAI_CONFIG.accounts 为空');
    } catch (e) {
      ctx.log(`TELEAI_CONFIG 不是合法 JSON: ${e.message}`);
    }
  }
  if (process.env.TELEAI_COOKIE && process.env.TELEAI_COOKIE.trim()) {
    return [{ cookie: process.env.TELEAI_COOKIE.trim() }];
  }
  return [];
}

// ==================== 单账号流程 ====================
async function keepalive(ctx, acc, index) {
  const remark = acc.remark || `账号${index}`;
  const cookie = String(acc.cookie || '').trim();
  if (!cookie) {
    ctx.log(`${remark} ❌ cookie 为空，跳过`);
    return;
  }
  const xToken = getCookieValue(cookie, 'x-token');
  if (!xToken) {
    ctx.log(`${remark} ❌ cookie 里找不到 x-token，请重新复制完整 cookie`);
    return;
  }

  // 0. JWT 过期时间检查
  const jwt = parseJwt(xToken);
  if (jwt && jwt.exp) {
    const remainDays = (jwt.exp * 1000 - Date.now()) / 86400000;
    if (remainDays <= 0) {
      ctx.log(`${remark} ❌ token 已过期，请重新登录并更新 cookie`);
      return;
    }
    if (remainDays < 7) {
      ctx.log(`${remark} ⚠️ token 剩余 ${remainDays.toFixed(1)} 天，即将过期，请尽快更新 cookie`);
    } else {
      ctx.log(`${remark} ✅ token有效 剩余${Math.floor(remainDays)}天`, true);
    }
  }

  // 1. 模拟打开页面
  const home = await request('GET', '/teleagent', cookie, {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  });
  ctx.log(`${remark} 🌐 打开页面 status=${home.status}${home.status !== 200 ? ' body=' + home.body.slice(0, 100) : ''}`, true);

  await ctx.sleep(800);

  // 2. 用户信息（校验登录态）
  const ui = await request('GET', '/superCowork/sapi/cowork/user_info', cookie, { 'x-token': xToken });
  try {
    const j = JSON.parse(ui.body);
    if (j.code === 200 && j.data) {
      const userName = j.data.userName || j.data.accountName || '';
      ctx.log(`${remark} 👤 用户 ${userName} (${j.data.phone || '手机号未知'}) 登录态有效 ✅`, true);
    } else {
      ctx.log(`${remark} ❌ user_info code=${j.code} msg=${j.msg || j.error || ui.body.slice(0, 120)}`);
    }
  } catch (_) {
    ctx.log(`${remark} ❌ user_info status=${ui.status} 响应异常: ${ui.body.slice(0, 120)}`);
  }

  await ctx.sleep(800);

  // 3. 实例状态 + 真正的保活（heartbeat/refresh/start）
  const inst = await request('GET', '/teleagent-manager/v1/instance/list', cookie);
  let list = [];
  try {
    const j = JSON.parse(inst.body);
    const err = respError(inst, j);
    if (err) {
      ctx.log(`${remark} ❌ instance/list ${err}: ${inst.body.slice(0, 120)}`);
    } else {
      const d = j.data;
      list = Array.isArray(d) ? d : Array.isArray(d && d.list) ? d.list : [];
      if (!list.length) ctx.log(`${remark} 🖥️ 实例列表为空（尚未创建云电脑）`);
    }
  } catch (_) {
    ctx.log(`${remark} ❌ instance/list status=${inst.status} 响应异常: ${inst.body.slice(0, 120)}`);
  }

  for (const it of list) {
    if (!it || !it.id) continue;
    const idShort = String(it.id).slice(0, 8);
    const st = it.status;
    const reason = Number(it.statusReason) || 0;
    // 状态枚举（来自前端）：0=未创建 3=已关机 1/2/5=启动/排队中 4/100=运行中 >100=失败
    // status=3 时的 statusReason（前端 db()）：10=长时间未活跃已关机 12=已回收
    const recycled = st === 3 && reason === 12;
    const statusLabel =
      st === 4 || st === 100 ? '运行中' :
      st === 3 ? (reason === 10 ? '已关机(长时间未活跃)' : recycled ? '已回收' : '已关机') :
      st === 0 ? '未启动' :
      [1, 2, 5].includes(st) ? '启动/排队中' :
      st > 100 ? `失败(${st})` : `未知(${st})`;

    // 已回收：前端不会再 start，需要用户在站点重新创建
    if (recycled) {
      ctx.log(`${remark} ❌ 实例 ${idShort}… 已回收（statusReason=12），脚本无法恢复，请在站点重新创建云电脑`);
      continue;
    }

    if (st === void 0 || st === 0 || st === 3 || st > 100) {
      // 前端行为：这些状态都调 start 拉起实例
      const sr = await managerPost('start', cookie, it.id);
      let pj = null;
      try { pj = JSON.parse(sr.body); } catch (_) {}
      const err = respError(sr, pj);
      ctx.log(
        err
          ? `${remark} ⏰ 实例 ${idShort}… ${statusLabel}，开机请求失败 ${err}: ${sr.body.slice(0, 120)}`
          : `${remark} ⏰ 实例 ${idShort}… ${statusLabel}，已发送开机请求 ✅（开机需 1~5 分钟，开机后的下一轮才会自动保活）`
      );
      await ctx.sleep(1500);
    }

    // heartbeat：前端只在排队期发（最多每 30s 一次）；这里每轮发一次，运行中也发。
    // 服务端会接受，但它是否计入"活跃"没有证据。
    const hb = await managerPost('heartbeat', cookie, it.id);
    let hj = null;
    try { hj = JSON.parse(hb.body); } catch (_) {}
    const herr = respError(hb, hj);
    ctx.log(
      herr
        ? `${remark} 💓 实例 ${idShort}… ${statusLabel} 心跳请求失败 ${herr}: ${hb.body.slice(0, 120)}`
        : `${remark} 💓 实例 ${idShort}… ${statusLabel}，心跳已发送 ✅`
    );

    // 运行中才做 connect / refresh / AI 实操
    if (st === 4 || st === 100) {
      // connect：返回 connectURL（远程桌面网页地址）。网页随后打开该地址建立桌面会话；
      // 本脚本只确认地址是否返回，不建立桌面会话。
      await ctx.sleep(800);
      const cn = await managerPost('connect', cookie, it.id);
      let cj = null;
      try { cj = JSON.parse(cn.body); } catch (_) {}
      const cerr = respError(cn, cj);
      const hasUrl = !cerr && !!(cj && cj.data && cj.data.connectURL);
      const cnMsg =
        cerr ? `获取远程桌面地址失败 ${cerr}: ${cn.body.slice(0, 120)}` :
        hasUrl ? '远程桌面已获取 ✅' :
        '远程桌面入口异常：接口未返回地址 ❌';
      ctx.log(`${remark} 🔌 实例 ${idShort}… ${cnMsg}`);

      // refresh：网页在每个文件操作之前都会先发一次（请求体必须带 id）
      await ctx.sleep(800);
      const rf = await managerPost('refresh', cookie, it.id);
      let rj = null;
      try { rj = JSON.parse(rf.body); } catch (_) {}
      const rerr = respError(rf, rj);
      ctx.log(
        rerr
          ? `${remark} 🔄 实例 ${idShort}… 活跃刷新失败 ${rerr}: ${rf.body.slice(0, 120)}`
          : `${remark} 🔄 实例 ${idShort}… 活跃状态已刷新 ✅`
      );

      // AI 实操云电脑（v3）：运行中才做
      const ta = (ctx.raw && ctx.raw.teleai) || {};
      if (ta.aiOperate !== false) {
        await ctx.sleep(800);
        try {
          await aiOperate(ctx, remark, cookie, xToken, {
            id: it.id,
            aiAction: ta.aiAction,
            aiCmd: ta.aiCmd,
            aiPattern: ta.aiPattern,
            aiShowResult: ta.aiShowResult === true,
          });
        } catch (e) {
          ctx.log(`${remark} 🤖 实例 ${idShort}… AI实操异常: ${e.message}`);
        }
      }
    }
    await ctx.sleep(800);
  }

  await ctx.sleep(800);

  // 4. 未读数轮询（页面周期性请求）
  const un = await request('GET', '/superCowork/sapi/user/portal/api/notify/unread_count', cookie);
  try {
    const j = JSON.parse(un.body);
    if (j.code === 200) {
      ctx.log(`${remark} 🔔 未读数轮询 ✅ total=${(j.data && j.data.total) || 0}`, true);
    } else {
      ctx.log(`${remark} ❌ unread_count code=${j.code}: ${un.body.slice(0, 120)}`, true);
    }
  } catch (_) {
    ctx.log(`${remark} ❌ unread_count status=${un.status} 响应异常: ${un.body.slice(0, 120)}`, true);
  }
}

module.exports = {
  name: 'TeleAgent',
  enabled(ctx) {
    if (ctx.raw && ctx.raw.teleai && typeof ctx.raw.teleai === 'object' && ctx.raw.teleai.enable === false) {
      ctx.log('配置中已禁用（teleai.enable=false），跳过');
      return false;
    }
    if (!resolveAccounts(ctx).length) {
      ctx.log('未配置（teleai.accounts / TELEAI_CONFIG / TELEAI_COOKIE 均为空），跳过');
      return false;
    }
    return true;
  },
  async run(ctx) {
    const accounts = resolveAccounts(ctx);
    const interval = Number(ctx.raw && ctx.raw.teleai && ctx.raw.teleai.interval) || 1000;
    ctx.log(`共 ${accounts.length} 个账号，开始逐个保活`);
    for (let i = 0; i < accounts.length; i++) {
      if (i > 0) await ctx.sleep(interval);
      await keepalive(ctx, accounts[i], i + 1);
    }
  },
};
