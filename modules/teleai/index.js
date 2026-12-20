/**
 * TeleAgent 星辰超级智能体 (agent.teleai.com.cn) 保活模块
 * ================================================
 * 云电脑「长时间未活跃」后会关机（实测约 1 小时，期间有真实操作则重新计时），更久不活跃会被回收。
 * 本模块用自动获取的 x-token 重放网页前端对实例管理接口的调用，并模拟一次「AI 操作云电脑」的文件操作。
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
 *   8. 积分福利社：GET /superCowork/sapi/user/portal/companyStore/v3/checkDayTask?theme=light
 *      → 若有 action_type=api 且 action_status!=completed 的活动，则 GET 其 jump_url（去掉 /superCowork/sapi 前缀）
 *        领取（如 /user/portal/companyStore/checkTask?type=daily_login，成功返回 code=200 且 data=[]），
 *        领完再查一次 checkDayTask 复核。无可领项时不发领取请求。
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
 * 配置优先级：IMMORTAL_CONFIG 的 "teleai" 段 > 环境变量 TELEAI_CONFIG(JSON)
 *   "teleai": {
 *     "accounts": [{"username": "your_account", "password": "***", "remark": "主号"}],
 *     "enable": true,
 *     "aiOperate": true,           // 可选，false 关闭「AI 实操」，只调用实例接口（默认 true）
 *     "aiAction": "ListFiles",     // 可选，aiuse 操作名，不填默认 ListFiles（只读）
 *                                 //   "CreateDelete"=建随机空文件夹再删（零残留）
 *     "aiCmd": "echo keepalive",   // 可选，命令类 action 的参数（预留）
 *     "aiPattern": "*",            // 可选，aiAction=SearchFiles 时的搜索模式（默认 *）
 *     "aiShowResult": false,       // 可选，true 时日志打印 action 响应片段（排错用）
 *     "welfare": true,             // 可选，false 关闭「积分福利社」每日领积分（默认 true）
 *     "interval": 1000             // 可选，多账号之间的间隔毫秒（默认 1000）
 *   }
 *
 * 【token 全自动托管（2026-12-15 起）】只需配置 username + password，不再需要手工复制 cookie。
 *   状态文件 modules/teleai/.token_state.json 按 username 保存 token，多账号互不干扰：
 *     { "version": 1, "accounts": { "<username>": { "token": "...", "exp": 1799810185, "updatedAt": 1797218185000 } } }
 *   每轮流程：状态文件有 token 且剩余 >7 天 → 直接复用；
 *             没有 / 剩余 ≤7 天 / 接口返回登录失效 → 用账号密码自动登录换新 token 并回写状态文件。
 *   登录链路见下方「账号密码登录」小节（滑块验证码自动识别，纯 Node 内置模块实现）。
 *   token 有效期约 29 天。
 * 注意：status=3(关机)时 start 只是把实例重新排队开机（需 1~5 分钟），本轮不再做 connect/refresh/AI 实操；
 * 若实例被彻底释放（列表为空），需要用户在站点上重新创建云电脑，脚本无法代办。
 */

'use strict';

const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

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

// ==================== 账号密码登录（自动换取 x-token） ====================
// 链路（2026-12-15 实测打通，全部由账号密码自动完成）：
//   ① GET  agent.teleai.com.cn/superCowork/sapi/cowork/auth?source=01
//        → 302 aicloud-api/upms/public/auth/authorize → 301 www.teleai.com.cn → 302 /master-auth
//        从最终 /master-auth 的 query 里取 redirect_uri 与 client_id
//   ② 滑块验证码（AJ-Captcha blockPuzzle）：
//        POST /teleai-api/upms/public/captcha/get   {captchaType:"blockPuzzle"}
//          → repData{originalImageBase64, jigsawImageBase64, token, secretKey}
//        本地解码 PNG、模板匹配定位缺口 → POST .../captcha/check {pointJson: AES-ECB(secretKey, point), token}
//        repCode="0000" 通过；业务票据 = AES-128-ECB(secretKey, `${token}---${JSON.stringify(point)}`)
//   ③ GET  /teleai-api/upms/public/auth/getRsaPublicKey → {keyId, publicKey(spki base64)}
//   ④ POST /teleai-api/upms/public/auth/accountNameLogin
//        密码加密：随机 aesKey(16B)+iv(12B)，AES-128-GCM，
//                  AAD=`loginName=..&keyId=..&timestamp=..&requestId=..&clientId=..`（字段顺序固定）
//                  encryptedKeyIv = RSA-OAEP(SHA-256)(aesKey||iv)
//        captchaCheckResult 必须是对象 { captchaVerification: "②的票据" }（传裸字符串服务端会 500）
//        → code="10980001" 成功，data.redirectUri
//   ⑤ GET  data.redirectUri → 登录成功页，内嵌 teleai-cowork://auth?token=<JWT>
//        该 token 即 x-token（形如 "Em9xR4:<jwt>"），有效期约 29 天
//   实测：仅带 `x-token` 一个 cookie 字段即可通过 user_info / instance/list / unread_count / gateway。
const LOGIN_HOST = 'www.teleai.com.cn';
const LOGIN_ORIGIN = `https://${LOGIN_HOST}`;
const UPMS_API = `${LOGIN_ORIGIN}/teleai-api/upms/public`;
const ENTRY_URL = `${ORIGIN}/superCowork/sapi/cowork/auth?source=01`;

/** 简化 cookie jar：按域后缀存/取，用于跟随登录跳转（登录链路跨多个子域） */
class CookieJar {
  constructor() {
    this.map = new Map(); // domain -> { name: value }
  }
  absorb(url, setCookieList) {
    let host;
    try { host = new URL(url).hostname; } catch (_) { return; }
    for (const sc of setCookieList || []) {
      const first = String(sc).split(';')[0];
      const eq = first.indexOf('=');
      if (eq < 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      const dm = String(sc).match(/domain=([^;]+)/i);
      const domain = dm ? dm[1].trim().replace(/^\./, '') : host;
      if (!this.map.has(domain)) this.map.set(domain, {});
      // 空值不覆盖已有非空值（服务端常用空 cookie 做清除，会误伤同名有效值）
      if (value === '' && this.map.get(domain)[name]) continue;
      this.map.get(domain)[name] = value;
    }
  }
  header(url) {
    let host;
    try { host = new URL(url).hostname; } catch (_) { return ''; }
    const parts = [];
    for (const [domain, kv] of this.map) {
      if (host === domain || host.endsWith('.' + domain)) {
        for (const [k, v] of Object.entries(kv)) parts.push(`${k}=${v}`);
      }
    }
    return parts.join('; ');
  }
}

/** 跨域 HTTP（登录链路要访问多个 host，模块原有的 request 固定 HOST，不适用） */
function anyRequest(url, { method = 'GET', headers = {}, body = null, timeout = 20000 } = {}) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (e) { return resolve({ status: 0, headers: {}, body: String(e.message) }); }
    const h = { 'User-Agent': UA, Accept: '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', ...headers };
    let payload = null;
    if (body !== null && body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      if (!h['Content-Type']) h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = https.request(
      { hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method, headers: h },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', (e) => resolve({ status: 0, headers: {}, body: String(e.message) }));
    req.setTimeout(timeout, () => req.destroy(new Error('请求超时')));
    if (payload) req.write(payload);
    req.end();
  });
}

/** 跟随重定向，返回 { chain, final:{status, body, headers} }，沿途 cookie 写入 jar */
async function followRedirects(url, jar, max = 12) {
  const chain = [];
  let cur = url;
  for (let i = 0; i < max; i++) {
    const res = await anyRequest(cur, { headers: { Cookie: jar.header(cur), Referer: `${LOGIN_ORIGIN}/` } });
    jar.absorb(cur, res.headers['set-cookie']);
    chain.push({ url: cur, status: res.status, location: res.headers.location || null });
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      try { cur = new URL(res.headers.location, cur).toString(); } catch (_) { break; }
      continue;
    }
    return { chain, final: res };
  }
  return { chain, final: { status: 0, body: '重定向次数过多', headers: {} } };
}

/** AES-128-ECB + PKCS7，key 为 secretKey 原文 UTF-8（对齐 AJ-Captcha 前端） */
function aesEcbBase64(keyUtf8, plaintext) {
  const c = crypto.createCipheriv('aes-128-ecb', Buffer.from(keyUtf8, 'utf8'), null);
  return Buffer.concat([c.update(Buffer.from(plaintext, 'utf8')), c.final()]).toString('base64');
}

/** AES-128-GCM 加密，返回 { ciphertext, tag }（base64），AAD 参与认证 */
function aesGcmEncrypt(aesKey, iv, plaintext, aad) {
  const c = crypto.createCipheriv('aes-128-gcm', aesKey, iv, { authTagLength: 16 });
  c.setAAD(Buffer.from(aad, 'utf8'));
  const enc = Buffer.concat([c.update(Buffer.from(plaintext, 'utf8')), c.final()]);
  return { ciphertext: enc.toString('base64'), tag: c.getAuthTag().toString('base64') };
}

/** RSA-OAEP(SHA-256) 加密，公钥为 spki DER 的 base64 */
function rsaOaepBase64(spkiDer, data) {
  const keyObj = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  return crypto
    .publicEncrypt({ key: keyObj, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, data)
    .toString('base64');
}

/**
 * 解码 PNG（8bit、非交错，支持 colorType 2/3/6），返回 { width, height, data(RGBA) }。
 * 验证码图片是 PNG，Node 无内置解码器，这里手工解（zlib 解压 + 5 种行过滤器还原）。
 */
function decodePNG(buf) {
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  let plte = null, trns = null;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.slice(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error(`PNG 位深 ${bitDepth} 不支持`);
  if (interlace !== 0) throw new Error('PNG 交错格式不支持');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`PNG colorType=${colorType} 不支持`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const ft = raw[p++];
    const row = raw.slice(p, p + stride); p += stride;
    const cur = out.slice(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.slice((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev ? prev[i] : 0;
      const c = i >= channels && prev ? prev[i - channels] : 0;
      let v = row[i];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = v & 0xff;
    }
  }
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    if (colorType === 6) {
      rgba[i * 4] = out[i * 4]; rgba[i * 4 + 1] = out[i * 4 + 1];
      rgba[i * 4 + 2] = out[i * 4 + 2]; rgba[i * 4 + 3] = out[i * 4 + 3];
    } else if (colorType === 2) {
      rgba[i * 4] = out[i * 3]; rgba[i * 4 + 1] = out[i * 3 + 1];
      rgba[i * 4 + 2] = out[i * 3 + 2]; rgba[i * 4 + 3] = 255;
    } else if (colorType === 3) {
      const idx = out[i];
      rgba[i * 4] = plte[idx * 3]; rgba[i * 4 + 1] = plte[idx * 3 + 1]; rgba[i * 4 + 2] = plte[idx * 3 + 2];
      rgba[i * 4 + 3] = trns && idx < trns.length ? trns[idx] : 255;
    } else {
      throw new Error(`PNG colorType=${colorType} 未实现`);
    }
  }
  return { width, height, data: rgba };
}

/**
 * 定位滑块缺口：取滑块图不透明像素作模板，在底图上滑动。
 * 缺口区域 = 半透明黑影压暗的原图，故 bg ≈ k·piece（亮度线性相关），
 * 对每个候选 x 拟合系数 k 并取残差平方和最小者——不受缺口外图案干扰。
 * 返回 310 坐标系下的 x（调用方按实际面板宽度换算）。
 */
function detectGap(bg, piece) {
  const lum = (img, x, y) => {
    const o = (y * img.width + x) * 4;
    return 0.299 * img.data[o] + 0.587 * img.data[o + 1] + 0.114 * img.data[o + 2];
  };
  const alpha = (img, x, y) => img.data[(y * img.width + x) * 4 + 3];
  const solid = [];
  for (let y = 0; y < piece.height; y++) {
    for (let x = 0; x < piece.width; x++) {
      if (alpha(piece, x, y) > 200) solid.push([x, y]);
    }
  }
  if (!solid.length) throw new Error('滑块图无不透明区域');
  const pLum = solid.map(([x, y]) => lum(piece, x, y));
  let bestOx = 0, bestRes = Infinity;
  for (let ox = 0; ox <= bg.width - piece.width; ox++) {
    let num = 0, den = 0;
    for (let i = 0; i < solid.length; i++) {
      const [px, py] = solid[i];
      const b = lum(bg, ox + px, py);
      num += b * pLum[i];
      den += pLum[i] * pLum[i];
    }
    if (!den || solid.length < 100) continue;
    const k = num / den;
    let res = 0;
    for (let i = 0; i < solid.length; i++) {
      const [px, py] = solid[i];
      const d = lum(bg, ox + px, py) - k * pLum[i];
      res += d * d;
    }
    res /= solid.length;
    if (res < bestRes) { bestRes = res; bestOx = ox; }
  }
  return bestOx;
}

/** ② 滑块验证码：返回业务票据字符串（失败抛错） */
async function solveCaptcha(jar, log) {
  const headers = { Origin: LOGIN_ORIGIN, Referer: `${LOGIN_ORIGIN}/` };
  let lastErr = '未知原因';
  for (let attempt = 1; attempt <= 8; attempt++) {
    const g = await anyRequest(`${UPMS_API}/captcha/get`, {
      method: 'POST',
      headers: { ...headers, Cookie: jar.header(`${UPMS_API}/captcha/get`) },
      body: { captchaType: 'blockPuzzle' },
    });
    let gj = null;
    try { gj = JSON.parse(g.body); } catch (_) {}
    if (!gj || gj.repCode !== '0000' || !gj.repData) {
      lastErr = `captcha/get ${gj ? gj.repMsg || gj.repCode : `HTTP ${g.status}`}`;
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    const { originalImageBase64, jigsawImageBase64, token, secretKey } = gj.repData;
    let gapX;
    try {
      gapX = detectGap(
        decodePNG(Buffer.from(originalImageBase64, 'base64')),
        decodePNG(Buffer.from(jigsawImageBase64, 'base64'))
      );
    } catch (e) {
      lastErr = `缺口识别失败: ${e.message}`;
      await new Promise((r) => setTimeout(r, 800));
      continue;
    }
    const point = { x: gapX, y: 5 };
    const pointJson = secretKey ? aesEcbBase64(secretKey, JSON.stringify(point)) : JSON.stringify(point);
    const ck = await anyRequest(`${UPMS_API}/captcha/check`, {
      method: 'POST',
      headers: { ...headers, Cookie: jar.header(`${UPMS_API}/captcha/check`) },
      body: { captchaType: 'blockPuzzle', pointJson, token },
    });
    let cj = null;
    try { cj = JSON.parse(ck.body); } catch (_) {}
    if (cj && cj.repCode === '0000') {
      log(`   验证码第 ${attempt} 次通过（缺口 x=${gapX}）`);
      return secretKey ? aesEcbBase64(secretKey, `${token}---${JSON.stringify(point)}`) : `${token}---${JSON.stringify(point)}`;
    }
    lastErr = `captcha/check ${cj ? cj.repMsg || cj.repCode : `HTTP ${ck.status}`}（识别 x=${gapX}）`;
    await new Promise((r) => setTimeout(r, 700));
  }
  throw new Error(`滑块验证码未通过：${lastErr}`);
}

/**
 * 账号密码登录，返回 { token, exp } 或 { err }。
 * token 形如 "Em9xR4:<jwt>"，可直接作为 x-token 头与 cookie 使用。
 */
async function loginByPassword(username, password, log) {
  const jar = new CookieJar();
  try {
    // ① 取 redirect_uri / client_id
    const r1 = await followRedirects(ENTRY_URL, jar);
    const hop = [...r1.chain].reverse().find((c) => c.location && String(c.location).includes('master-auth'));
    if (!hop) return { err: '未拿到 master-auth 跳转（登录入口可能已变更）' };
    const loc = String(hop.location).startsWith('http') ? hop.location : new URL(hop.location, hop.url).toString();
    const mu = new URL(loc);
    const redirectUri = mu.searchParams.get('redirect_uri');
    const clientId = mu.searchParams.get('client_id');
    if (!redirectUri || !clientId) return { err: 'master-auth 缺少 redirect_uri / client_id' };
    log(`   登录入口就绪（client_id=${clientId.slice(0, 8)}…）`, true);

    // ② 滑块验证码
    const captchaCheckResult = await solveCaptcha(jar, log);

    // ③ 服务端 RSA 公钥
    const kp = await anyRequest(`${UPMS_API}/auth/getRsaPublicKey`, {
      headers: { Cookie: jar.header(`${UPMS_API}/auth/getRsaPublicKey`), Origin: LOGIN_ORIGIN, Referer: `${LOGIN_ORIGIN}/` },
    });
    let kpj = null;
    try { kpj = JSON.parse(kp.body); } catch (_) {}
    if (!kpj || String(kpj.code) !== '10980001' || !kpj.data || !kpj.data.publicKey) {
      return { err: `getRsaPublicKey 失败: ${String(kp.body).slice(0, 120)}` };
    }
    const { keyId, publicKey: serverPubB64 } = kpj.data;

    // ④ 加密密码并登录
    const loginName = String(username).trim().toLowerCase();
    const ts = Date.now();
    const requestId = randomUuid();
    const aesKey = crypto.randomBytes(16);
    const aesIv = crypto.randomBytes(12);
    const aad = `loginName=${loginName}&keyId=${keyId}&timestamp=${ts}&requestId=${requestId}&clientId=${clientId}`;
    const enc = aesGcmEncrypt(aesKey, aesIv, String(password), aad);
    const encryptedKeyIv = rsaOaepBase64(Buffer.from(serverPubB64, 'base64'), Buffer.concat([aesKey, aesIv]));
    // publicKey：前端每次登录临时生成的设备公钥（服务端不校验其私钥，仅作设备标识）
    const device = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'der' },
    });
    const loginBody = {
      loginName,
      keyId,
      timestamp: ts,
      requestId,
      redirectUri,
      clientId,
      encryptedKeyIv,
      ciphertext: enc.ciphertext,
      tag: enc.tag,
      invitationCode: '',
      captchaCheckResult: { captchaVerification: captchaCheckResult },
      publicKey: device.publicKey.toString('base64'),
    };
    const lg = await anyRequest(`${UPMS_API}/auth/accountNameLogin`, {
      method: 'POST',
      headers: {
        Cookie: jar.header(`${UPMS_API}/auth/accountNameLogin`),
        Origin: LOGIN_ORIGIN,
        Referer: `${LOGIN_ORIGIN}/master-auth`,
      },
      body: loginBody,
    });
    let lgj = null;
    try { lgj = JSON.parse(lg.body); } catch (_) {}
    if (!lgj || String(lgj.code) !== '10980001' || !lgj.data || !lgj.data.redirectUri) {
      const code = lgj ? String(lgj.code) : `HTTP ${lg.status}`;
      const msg = (lgj && (lgj.message || lgj.msg)) || String(lg.body).slice(0, 120);
      return { err: `登录失败 code=${code} ${msg}` };
    }

    // ⑤ 跟随 redirectUri，从登录成功页取 token 明文
    const r5 = await followRedirects(lgj.data.redirectUri, jar);
    const m = String(r5.final.body).match(/teleai-cowork:[\\/]+auth\?token=([^"'\s]+)/);
    if (!m) return { err: '登录成功但页面里没有 token（页面结构可能已变更）' };
    const token = decodeURIComponent(m[1]);
    const jwt = parseJwt(token);
    if (!jwt || !jwt.exp) return { err: '取到的 token 无法解析 exp' };
    return { token, exp: Number(jwt.exp) };
  } catch (e) {
    return { err: `登录异常: ${e.message}` };
  }
}

// ==================== token 状态文件（多账号） ====================
// 按 username 为键保存，避免账号增删/调整顺序时 token 错位。
// 结构：{ version:1, accounts:{ "<username>": { token, exp, updatedAt } } }
const TOKEN_STATE_FILE = '.token_state.json';

function loadTokenState(ctx) {
  const file = path.join(ctx.moduleDir, TOKEN_STATE_FILE);
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && typeof j === 'object' && j.accounts && typeof j.accounts === 'object') return j;
  } catch (_) {}
  return { version: 1, accounts: {} };
}

function saveTokenState(ctx, state) {
  const file = path.join(ctx.moduleDir, TOKEN_STATE_FILE);
  try {
    // 先写临时文件再原子替换，避免进程被强杀时留下坏 JSON（坏文件的代价是所有账号重新登录）
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, file);
    return null;
  } catch (e) {
    return e.message;
  }
}

/** 取该账号可用的 token（剩余 >7 天才算可用），没有则返回 null */
function getUsableToken(state, username) {
  const rec = state.accounts[String(username).toLowerCase()];
  if (!rec || !rec.token) return null;
  const jwt = parseJwt(rec.token);
  const exp = jwt && jwt.exp ? Number(jwt.exp) : Number(rec.exp) || 0;
  if (!exp) return null;
  if (exp * 1000 - Date.now() < 7 * 86400000) return null;
  return { token: rec.token, exp };
}

// ==================== HTTP（纯 https 模块） ====================
// cookie 参数约定为 "x-token=<token>"，这里自动把 token 同时放进 x-token 请求头：
// 部分接口（instance/* 等）只认请求头，只给 cookie 会返回 4001「当前令牌是否存在」。
function request(method, reqPath, cookie, extraHeaders = {}, body = null) {
  return new Promise((resolve) => {
    const m = String(cookie || '').match(/(?:^|;\s*)x-token=([^;]*)/);
    const headers = {
      'User-Agent': UA,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Referer: REFERER,
      Origin: ORIGIN,
      Cookie: cookie,
      ...(m ? { 'x-token': m[1] } : {}),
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
  if (code === '4001' || msg.includes('云端登录已失效')) return '登录已失效';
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
// 优先级：IMMORTAL_CONFIG 的 teleai 段 > 环境变量 TELEAI_CONFIG(JSON)
// 账号只需 username + password（cookie 由模块自动获取并托管在状态文件里）
function resolveAccounts(ctx) {
  const sec = ctx.raw && ctx.raw.teleai && typeof ctx.raw.teleai === 'object' ? ctx.raw.teleai : null;
  if (sec && Array.isArray(sec.accounts)) {
    const list = sec.accounts.filter((a) => a && a.username && a.password);
    if (list.length) return list;
  }
  if (process.env.TELEAI_CONFIG && process.env.TELEAI_CONFIG.trim()) {
    try {
      const c = JSON.parse(process.env.TELEAI_CONFIG);
      if (Array.isArray(c.accounts) && c.accounts.length) {
        const list = c.accounts.filter((a) => a && a.username && a.password);
        if (list.length) return list;
        ctx.log('TELEAI_CONFIG.accounts 里没有同时配置 username 和 password 的账号');
      } else {
        ctx.log('TELEAI_CONFIG.accounts 为空');
      }
    } catch (e) {
      ctx.log(`TELEAI_CONFIG 不是合法 JSON: ${e.message}`);
    }
  }
  return [];
}

/**
 * 取账号可用的 x-token：优先状态文件，没有/快过期则用账号密码登录换新并回写。
 * 返回 { token, exp, err }。force=true 时忽略现有 token 强制重新登录（登录态被判失效时用）。
 */
async function ensureToken(ctx, acc, remark, force) {
  const username = String(acc.username).trim();
  const key = username.toLowerCase();
  const state = loadTokenState(ctx);

  if (!force) {
    const cached = getUsableToken(state, username);
    if (cached) {
      const days = Math.floor((cached.exp * 1000 - Date.now()) / 86400000);
      ctx.log(`${remark} 🔑 复用状态文件中的 token（剩余 ${days} 天）`, true);
      return { token: cached.token, exp: cached.exp, err: null };
    }
  }

  ctx.log(`${remark} 🔑 ${force ? '登录态已失效，' : '状态文件里没有可用 token，'}正在用账号密码登录…`);
  const r = await loginByPassword(username, acc.password, (m, v) => ctx.log(`${remark}${m}`, v));
  if (r.err) return { token: null, exp: 0, err: r.err };

  state.accounts[key] = { token: r.token, exp: r.exp, updatedAt: Date.now() };
  const werr = saveTokenState(ctx, state);
  const days = Math.floor((r.exp * 1000 - Date.now()) / 86400000);
  if (werr) {
    ctx.log(`${remark} ⚠️ 登录成功（token 剩余 ${days} 天），但状态文件写入失败：${werr}`);
  } else {
    ctx.log(`${remark} ✅ 登录成功，token 已更新（剩余 ${days} 天）`);
  }
  return { token: r.token, exp: r.exp, err: null };
}

// ==================== 积分福利社（每日领积分） ====================
// 前端逻辑（assets/ta-web/index-*.js）：GET v3/checkDayTask 取活动列表；
// action_type=api 且 action_status!=completed 的项，jump_url 去掉 /superCowork/sapi 前缀后 GET 领取。
// 成功判定 code=200（data 为空数组也算成功）；无可领项时不发领取请求。领完再查一次复核。
async function claimWelfare(ctx, remark, cookie) {
  const ta = (ctx.raw && ctx.raw.teleai) || {};
  if (ta.welfare === false) return;
  const tag = `${remark} 🎁 积分福利社`;
  const stripHtml = (s) => String(s || '').replace(/<[^>]+>/g, '').trim();
  const fetchTasks = async () => {
    const r = await request('GET', '/superCowork/sapi/user/portal/companyStore/v3/checkDayTask?theme=light', cookie);
    let j = null;
    try { j = JSON.parse(r.body); } catch (_) {}
    if (r.status !== 200 || !j || j.code !== 200 || !j.data) {
      return { err: j ? `code=${j.code} ${j.msg || ''}`.trim() : `HTTP ${r.status} ${r.body.slice(0, 100)}` };
    }
    return { acts: Array.isArray(j.data.activity_data) ? j.data.activity_data : [] };
  };
  try {
    const t0 = await fetchTasks();
    if (t0.err) {
      ctx.log(`${tag} ❌ 查询失败：${t0.err}`);
      return;
    }
    const apiActs = t0.acts.filter((a) => a && a.action_type === 'api');
    const pending = apiActs.filter((a) => a.visible !== false && a.action_status !== 'completed' && a.jump_url);
    if (!pending.length) {
      const done = apiActs.filter((a) => a.action_status === 'completed').map((a) => stripHtml(a.activity_title));
      ctx.log(`${tag} 今日无可领${done.length ? `（已领：${done.join('、')}）` : '（无 api 活动）'}`);
      return;
    }
    for (const a of pending) {
      const title = stripHtml(a.activity_title) || a.action_text || '活动';
      const reqPath = String(a.jump_url).replace(/^\/superCowork\/sapi/, '');
      const r = await request('GET', reqPath, cookie);
      let j = null;
      try { j = JSON.parse(r.body); } catch (_) {}
      ctx.log(
        r.status === 200 && j && j.code === 200
          ? `${tag} ✅ ${title} 领取成功`
          : `${tag} ❌ ${title} 领取失败：${j ? `code=${j.code} ${j.msg || ''}`.trim() : `HTTP ${r.status} ${r.body.slice(0, 100)}`}`
      );
      await ctx.sleep(500);
    }
    const t1 = await fetchTasks();
    if (!t1.err) {
      const left = t1.acts.filter((a) => a && a.action_type === 'api' && a.action_status !== 'completed').map((a) => stripHtml(a.activity_title));
      const stat = t1.acts.filter((a) => a && a.action_type === 'api').map((a) => `${stripHtml(a.activity_title)}(${stripHtml(a.activity_subtitle) || a.action_text || a.action_status})`);
      ctx.log(`${tag} 复核：${left.length ? `仍有未领 ${left.join('、')}` : '全部已领'}${stat.length ? ` ｜ ${stat.join('；')}` : ''}`, true);
    }
  } catch (e) {
    ctx.log(`${tag} 异常：${e.message}`);
  }
}

// ==================== 单账号流程 ====================
async function keepalive(ctx, acc, index) {
  const remark = acc.remark || `账号${index}`;
  const username = String(acc.username || '').trim();
  if (!username || !acc.password) {
    ctx.log(`${remark} ❌ 缺少 username / password，跳过`);
    return;
  }

  // 0. 取 token（状态文件优先，过期/缺失则自动登录）
  const t = await ensureToken(ctx, acc, remark, false);
  if (t.err) {
    ctx.log(`${remark} ❌ 获取 token 失败：${t.err}`);
    return;
  }
  let xToken = t.token;
  // 仅 x-token 一个字段即可通过全部接口（2026-12-15 实测），无需其它 cookie
  let cookie = `x-token=${xToken}`;

  // 1. 模拟打开页面
  const home = await request('GET', '/teleagent', cookie, {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  });
  ctx.log(`${remark} 🌐 打开页面 status=${home.status}${home.status !== 200 ? ' body=' + home.body.slice(0, 100) : ''}`, true);

  await ctx.sleep(800);

  // 2. 用户信息（校验登录态）。token 未过期但被服务端吊销时，这里会暴露出来 →
  //    强制重新登录一次并重试（每账号每轮最多重登一次，避免死循环）
  const checkLogin = async () => {
    const r = await request('GET', '/superCowork/sapi/cowork/user_info', cookie, { 'x-token': xToken });
    let j = null;
    try { j = JSON.parse(r.body); } catch (_) {}
    const ok = r.status === 200 && j && j.code === 200 && !!j.data;
    return { ok, resp: r, json: j };
  };
  let ui = await checkLogin();
  if (!ui.ok) {
    ctx.log(`${remark} ⚠️ 登录态校验未通过（${ui.json ? `code=${ui.json.code}` : `HTTP ${ui.resp.status}`}），重新登录后重试`);
    const re = await ensureToken(ctx, acc, remark, true);
    if (re.err) {
      ctx.log(`${remark} ❌ 重新登录失败：${re.err}`);
      return;
    }
    xToken = re.token;
    cookie = `x-token=${xToken}`;
    await ctx.sleep(800);
    ui = await checkLogin();
  }
  if (ui.ok) {
    const userName = ui.json.data.userName || ui.json.data.accountName || '';
    ctx.log(`${remark} 👤 用户 ${userName} (${ui.json.data.phone || '手机号未知'}) 登录态有效 ✅`, true);
  } else {
    ctx.log(`${remark} ❌ user_info ${ui.json ? `code=${ui.json.code} msg=${ui.json.msg || ui.json.error || ui.resp.body.slice(0, 120)}` : `status=${ui.resp.status} 响应异常: ${ui.resp.body.slice(0, 120)}`}`);
    return;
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

  // 5. 积分福利社（每日领积分）
  await ctx.sleep(500);
  await claimWelfare(ctx, remark, cookie);
}

module.exports = {
  name: 'TeleAgent',
  enabled(ctx) {
    if (ctx.raw && ctx.raw.teleai && typeof ctx.raw.teleai === 'object' && ctx.raw.teleai.enable === false) {
      ctx.log('配置中已禁用（teleai.enable=false），跳过');
      return false;
    }
    if (!resolveAccounts(ctx).length) {
      ctx.log('未配置（teleai.accounts / TELEAI_CONFIG 里没有同时填 username 和 password 的账号），跳过');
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
