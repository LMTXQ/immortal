/**
 * 移动云手机保活模块 (H5 web版 cloudphoneh5.buy.139.com)
 * ================================================
 * 接口逆向结论（2026-11 实抓验证），完整保活链路 = 点进云手机时前端的动作序列：
 *   ① POST /uniphone/device/bookRecord       设备列表（顺带校验 nToken）
 *   ② POST /uniphone/user/instance/auth      串流授权 {"phoneId":pid,"streamType":2,"channelCode":""}
 *                                            → 返回 JWT deviceToken + resource.deviceId(boxid)
 *   ③ POST /uniphone/instance/instancePrepare  真正开机 {"instanceIds":[pid],"platformType":1}（无V2后缀）
 *   ④ Socket.IO 长连接 wss://cpcommunication.buy.139.com:3000/socket.io/
 *      ?authtype=token&boxid=<deviceId>&token=<JWT>&platform=cloudphone&env=phone580
 *      &sessionid=<sessionid>&streamingid=<streamingid>
 *      引擎层每 pingInterval(~60s) 发 "2"；收 authorize 后发 42["start",{room:boxid,times:10}]，
 *      start(code=0) 返回 streamId 后完整复刻 H5 信令链（2026-11-22 网页实抓）：发 init →
 *      收 offer → 发 answer(伪SDP)+candidate×4 → 收 capturing → 发 streaming/volume/candidate_pair，
 *      holdSeconds 到点发 session_result(1401 用户主动关闭)+close(close.by.user)+41 规范退出
 * 鉴权 headers（所有 /uniphone/*）：token=nToken, appId=3099801, platform=h5,
 *   timestamp=毫秒, requestId=14位日期+13位毫秒+8位随机,
 *   sign=MD5(requestId+appId+token+secret+timestamp), secret='esdkabncgfsfkmlondn'
 * 响应统一 {"header":{"status":"200","errMsg":"OK"},"data":{...}}
 *
 * 配置（IMMORTAL_CONFIG 的 "phone" 段）：
 *   "phone": {
 *     "accounts": [
 *       {"nToken": "9179...", "mobile": "138xxxxxxxx", "deviceId": "数美设备指纹",
 *        "remark": "手机主号", "holdSeconds": 120}
 *     ],
 *     "webdav": {"url": "https://dav.jianguoyun.com/dav/", "user": "...", "pass": "...", "path": "/短信/sms.txt"},
 *     "holdSeconds": 120,      // 模拟串流在线秒数（0=只开机不挂连接），默认 120（账号级可覆盖）
 *     "phoneInterval": 360,    // 保活间隔分钟（默认 360=6小时，按账号节流；0=每次运行都保活）
 *     "interval": 1000,        // 模块内请求间隔毫秒（默认 1000）
 *     "enable": true           // false=禁用本模块
 *   }
 * 账号至少填 nToken 或 mobile 之一；mobile 用作本地 token 状态文件的 key。
 * nToken 获取：https://cloudphoneh5.buy.139.com/ 登录后 F12 → Application →
 *   Local Storage → https://cloudphoneh5.buy.139.com → 复制 nToken 的值
 *
 * token 取用优先级（本地 → 配置 → 短信登录）：
 *   ① 本地状态 .phone_token_state.json（按手机号存）→ bookRecord 校验，有效直接用
 *   ② 配置 nToken → 校验有效则写回本地状态
 *   ③ 配置也失效 → 短信登录：清空坚果云 WebDAV 文件 → sendCode → 轮询读取验证码
 *      → validateCode（deviceId 可选，填了才带）→ 新 token 写入本地状态
 *      sendCode 返回 00010004（滑块）→ 自动过滑块（getCaptcha/checkCaptcha，同 teleai AJ-Captcha）
 *      后带 verificateKey/verifyCode 重新发码；validateCode 返回 riskLevel=REJECT（需二次实名）时只告警放弃
 * 短信登录接口：POST /uniphone/user/login/sendCode {mobile: RSA(手机号)}
 *               POST /uniphone/user/login/validateCode {mobile: RSA(手机号), code: RSA(验证码), deviceId?}
 *               （RSA = JSEncrypt 同款 PKCS1 v1.5，公钥取自 H5 前端）
 *
 * 节流状态：本模块目录 .phone_state.json（每账号上次成功时间戳，mobile 作 key，无 mobile 用 nToken 前16位）
 * WS 为手工实现的 MiniWS（tls + RFC6455 帧协议）：Node<21 没有内置 WebSocket，青龙旧版 Node 也能跑
 */

'use strict';

const crypto = require('crypto');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// ==================== 常量 ====================
const PHONE_BASE = 'https://cloudphoneh5.buy.139.com';
const PHONE_APPID = '3099801';
const PHONE_SECRET = 'esdkabncgfsfkmlondn';
const PHONE_CLIENT_ID = 'X3qUAu6hA1yO6CegzcMSrQJknuZ7aEs1';
const PHONE_CLIENT_KEY = 'AqXZ3iQtf713yN70ydXRZkCkxdeGo3jo';
// H5 前端内嵌的 RSA 公钥（JSEncrypt，PKCS1 v1.5），用于短信登录加密手机号/验证码
const PHONE_RSA_PUBLIC_KEY =
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDWTcMq2b85z+Mmhe+gh4Y32M3EH/FZEGuEjDYEN/e0Ke+3emiQDIzF0l6+6BnSPDAykl5DIWeZ/rg7IQYvyKZPNxFd04Fw7/HnAvu7KyAlJKVObx6udtyLRnWJBFc71ZZZ7xMp+itV88ItkjbsY91ddnfgauZOnL+DYs448tWtoQIDAQAB';

/** 与 H5 前端 JSEncrypt.encrypt 等价的 RSA 加密（PKCS1 v1.5，输出 base64） */
function phoneRsaEncrypt(text) {
  const pem =
    '-----BEGIN PUBLIC KEY-----\n' +
    PHONE_RSA_PUBLIC_KEY.match(/.{1,64}/g).join('\n') +
    '\n-----END PUBLIC KEY-----';
  return crypto
    .publicEncrypt({ key: pem, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(String(text), 'utf8'))
    .toString('base64');
}

function phoneRequestId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const date14 =
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  let rand8 = '';
  for (let i = 0; i < 8; i++) rand8 += chars[Math.floor(Math.random() * chars.length)];
  return date14 + Date.now() + rand8;
}

function phonePost(reqPath, bodyObj, nToken, extraHeaders) {
  return new Promise((resolve, reject) => {
    const ts = String(Date.now());
    const requestId = phoneRequestId();
    const sign = crypto
      .createHash('md5')
      .update(requestId + PHONE_APPID + (nToken || '') + PHONE_SECRET + ts, 'utf8')
      .digest('hex');
    const payload = JSON.stringify(bodyObj || {});
    const options = {
      hostname: 'cloudphoneh5.buy.139.com',
      path: reqPath,
      method: 'POST',
      headers: Object.assign(
        {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Origin: PHONE_BASE,
          Referer: PHONE_BASE + '/',
          token: nToken || '',
          appId: PHONE_APPID,
          platform: 'h5',
          timestamp: ts,
          requestId,
          sign,
          'x-kpcc-clientid': PHONE_CLIENT_ID,
          'x-kpcc-clientkey': PHONE_CLIENT_KEY,
        },
        extraHeaders || {}
      ),
    };
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let text = Buffer.concat(chunks).toString('utf8');
        if (res.headers['content-encoding'] === 'gzip') {
          text = require('zlib').gunzipSync(Buffer.concat(chunks)).toString('utf8');
        }
        try {
          resolve(JSON.parse(text));
        } catch (_) {
          resolve({ header: { status: '-1', errMsg: `响应非JSON: ${text.slice(0, 120)}` } });
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('请求超时')));
    req.write(payload);
    req.end();
  });
}

// ==================== 节流状态（本模块目录内持久化） ====================
// 云手机实例回收周期长（数天级），无需每次运行都保活。
// phoneInterval（分钟，默认360=6小时）：距上次成功保活不足该间隔则本次跳过该账号。
function stateFile(ctx) {
  return path.join(ctx.moduleDir, '.phone_state.json');
}
function loadPhoneState(ctx) {
  try { return JSON.parse(fs.readFileSync(stateFile(ctx), 'utf8')); } catch (_) { return {}; }
}
function savePhoneState(ctx, st) {
  try { fs.writeFileSync(stateFile(ctx), JSON.stringify(st)); } catch (_) {}
}

// ==================== 本地 token 状态（按手机号持久化） ====================
// 结构：{ "138xxxxxxxx": { nToken: "...", updatedAt: 1700000000000 } }
function tokenStateFile(ctx) {
  return path.join(ctx.moduleDir, '.phone_token_state.json');
}
function loadTokenState(ctx) {
  try { return JSON.parse(fs.readFileSync(tokenStateFile(ctx), 'utf8')) || {}; } catch (_) { return {}; }
}
function saveTokenState(ctx, st) {
  try { fs.writeFileSync(tokenStateFile(ctx), JSON.stringify(st, null, 2)); } catch (_) {}
}
function getLocalToken(ctx, mobile) {
  if (!mobile) return '';
  const rec = loadTokenState(ctx)[String(mobile)];
  return (rec && rec.nToken) || '';
}
function setLocalToken(ctx, mobile, nToken) {
  if (!mobile || !nToken) return;
  const st = loadTokenState(ctx);
  st[String(mobile)] = { nToken, updatedAt: Date.now() };
  saveTokenState(ctx, st);
}

// ==================== 坚果云 WebDAV（短信验证码文件） ====================
// 只用 Node 内置 https + Basic Auth：GET 读取、PUT 清空。文件内容就是验证码本身。
function phoneWebdav(ctx, cfg, method, body) {
  return new Promise((resolve, reject) => {
    if (!cfg || !cfg.url || !cfg.user || !cfg.pass || !cfg.path) {
      reject(new Error('webdav 配置不完整（需要 url/user/pass/path）'));
      return;
    }
    let u;
    try { u = new URL(cfg.url); } catch (e) { reject(new Error('webdav.url 无效: ' + cfg.url)); return; }
    // 把 url 的路径前缀与 cfg.path 拼接（坚果云 url 通常为 https://dav.jianguoyun.com/dav/）
    const prefix = u.pathname.replace(/\/+$/, '');
    const p = String(cfg.path).startsWith('/') ? String(cfg.path) : '/' + cfg.path;
    const payload = body === undefined || body === null ? '' : String(body);
    const auth = 'Basic ' + Buffer.from(String(cfg.user) + ':' + String(cfg.pass), 'utf8').toString('base64');
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: prefix + p,
        method,
        headers: Object.assign(
          {
            Authorization: auth,
            'User-Agent': 'immortal-phone/1.0',
          },
          method === 'PUT'
            ? { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(payload) }
            : {}
        ),
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 200 && res.statusCode < 300) resolve({ status: res.statusCode, text });
          else reject(new Error(`WebDAV ${method} ${res.statusCode} ${text.slice(0, 120)}`));
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('WebDAV 请求超时')));
    if (method === 'PUT') req.write(payload);
    req.end();
  });
}

// ==================== 滑块验证码（AJ-Captcha blockPuzzle，对齐 H5 前端） ====================
// 发码返回 00010004 时触发：POST /uniphone/user/getCaptcha → 本地识别缺口
// → POST /uniphone/user/checkCaptcha {mobile, token, captchaType, pointJson=AES_ECB(secretKey,{x,y})}
// → 通过后再带 verificateKey(secretKey) + verifyCode(面板 x) 重新 sendCode
// 解码/识别算法与 teleai 模块同源（纯 Node 内置 zlib + crypto 实现）。
function aesEcbBase64(keyUtf8, plaintext) {
  const c = crypto.createCipheriv('aes-128-ecb', Buffer.from(keyUtf8, 'utf8'), null);
  return Buffer.concat([c.update(Buffer.from(plaintext, 'utf8')), c.final()]).toString('base64');
}

/** 解码 PNG（8bit、非交错，支持 colorType 2/3/6），返回 { width, height, data(RGBA) } */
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

/** 定位滑块缺口：取滑块图不透明像素作模板在底图滑动，按亮度线性拟合取残差最小者。返回底图坐标系 x */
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

/**
 * 自动通过滑块验证码，返回 { verificateKey, verifyCode }（失败抛错）。
 * 面板宽 300 与底图宽 310 的换算对齐 H5：checkCaptcha 的 x = 面板x*310/300，sendCode 的 verifyCode = 面板x。
 */
async function solvePhoneSlider(ctx, mobile, tag) {
  let lastErr = '未知原因';
  for (let attempt = 1; attempt <= 8; attempt++) {
    const g = await phonePost('/uniphone/user/getCaptcha', { mobile: phoneRsaEncrypt(mobile) }, '');
    const gStatus = g && g.header ? String(g.header.status) : '-1';
    if (gStatus !== '0000' || !g.data || !g.data.originalImageBase64 || !g.data.jigsawImageBase64) {
      lastErr = `getCaptcha status=${gStatus} errMsg=${(g.header && g.header.errMsg) || ''}`;
      await ctx.sleep(1000);
      continue;
    }
    const { originalImageBase64, jigsawImageBase64, token, secretKey } = g.data;
    let gapX;
    try {
      gapX = detectGap(
        decodePNG(Buffer.from(originalImageBase64, 'base64')),
        decodePNG(Buffer.from(jigsawImageBase64, 'base64'))
      );
    } catch (e) {
      lastErr = `缺口识别失败: ${e.message}`;
      await ctx.sleep(800);
      continue;
    }
    const point = { x: gapX, y: 5 };
    const pointJson = secretKey ? aesEcbBase64(secretKey, JSON.stringify(point)) : JSON.stringify(point);
    const ck = await phonePost(
      '/uniphone/user/checkCaptcha',
      { mobile: phoneRsaEncrypt(mobile), token, captchaType: 'blockPuzzle', pointJson },
      ''
    );
    const cStatus = ck && ck.header ? String(ck.header.status) : '-1';
    if (cStatus === '0000') {
      ctx.log(`${tag} 滑块第 ${attempt} 次通过（缺口 x=${gapX}）`);
      const verifyCode = Math.round((gapX * 300) / 310);
      return { verificateKey: secretKey, verifyCode };
    }
    lastErr = `checkCaptcha status=${cStatus} errMsg=${(ck.header && ck.header.errMsg) || ''}（识别 x=${gapX}）`;
    await ctx.sleep(700);
  }
  throw new Error(`滑块验证码未通过：${lastErr}`);
}

// ==================== 短信登录（token 失效兜底） ====================
// 流程：清空 WebDAV 文件 → sendCode → 轮询文件直到出现非空内容 → validateCode → 新 token
async function smsLogin(ctx, acc, webdav, tag) {
  const mobile = String(acc.mobile || '').trim();
  const deviceId = String(acc.deviceId || '').trim();
  if (!mobile) {
    ctx.log(`${tag} ❌ 短信登录需要 mobile，已跳过`);
    return '';
  }
  // deviceId 可选：填了才带（body/header 均带上），不填则完全省略
  const devHdr = deviceId ? { deviceId } : {};
  // ① 发码前先清空坚果云文件，避免读到旧验证码
  try {
    await phoneWebdav(ctx, webdav, 'PUT', '');
  } catch (e) {
    ctx.log(`${tag} ❌ 清空短信文件失败: ${e.message}`);
    return '';
  }
  // ② 发送验证码（返回 00010004 触发滑块 → 自动过滑块后带 verificateKey/verifyCode 重新发码）
  let sendRes = await phonePost(
    '/uniphone/user/login/sendCode',
    { mobile: phoneRsaEncrypt(mobile) },
    '',
    devHdr
  );
  let sStatus = sendRes && sendRes.header ? String(sendRes.header.status) : '-1';
  if (sStatus === '00010004') {
    ctx.log(`${tag} 发送验证码触发滑块验证（00010004），尝试自动通过...`);
    let slider;
    try {
      slider = await solvePhoneSlider(ctx, mobile, tag);
    } catch (e) {
      ctx.log(`${tag} ⚠️ 滑块验证未通过（${e.message}），放弃本次自动登录`);
      return '';
    }
    sendRes = await phonePost(
      '/uniphone/user/login/sendCode',
      { mobile: phoneRsaEncrypt(mobile), verificateKey: slider.verificateKey, verifyCode: slider.verifyCode },
      '',
      devHdr
    );
    sStatus = sendRes && sendRes.header ? String(sendRes.header.status) : '-1';
  }
  if (!(sStatus === '200' && sendRes.data && Number(sendRes.data.ret) === 1)) {
    ctx.log(`${tag} ❌ 发送验证码失败: status=${sStatus} errMsg=${(sendRes.header && sendRes.header.errMsg) || ''}`);
    return '';
  }
  ctx.log(`${tag} 短信验证码已发送，等待坚果云文件写入...`);
  // ③ 轮询 WebDAV 文件直到出现非空内容（文件里只剩验证码本身，最多 120s）
  const deadline = Date.now() + 120000;
  let code = '';
  while (Date.now() < deadline) {
    await ctx.sleep(3000);
    try {
      const r = await phoneWebdav(ctx, webdav, 'GET');
      const txt = String(r.text || '').trim();
      if (txt) { code = txt; break; }
    } catch (e) {
      // 文件可能刚被清空/暂不存在，继续轮询
    }
  }
  if (!code) {
    ctx.log(`${tag} ❌ 等待短信验证码超时（120s）`);
    return '';
  }
  // ④ 校验验证码换新 token（deviceId 可选，填了才带）
  const vBody = { mobile: phoneRsaEncrypt(mobile), code: phoneRsaEncrypt(code) };
  if (deviceId) vBody.deviceId = deviceId;
  const vRes = await phonePost(
    '/uniphone/user/login/validateCode',
    vBody,
    '',
    Object.assign({ 'X-EncryptMode': '1' }, devHdr)
  );
  const vStatus = vRes && vRes.header ? String(vRes.header.status) : '-1';
  const vData = (vRes && vRes.data) || {};
  if (vData.riskLevel === 'REJECT') {
    ctx.log(`${tag} ⚠️ 短信登录触发风控（riskLevel=REJECT，需二次实名认证），放弃本次自动登录`);
    return '';
  }
  if (vStatus === '200' && vData.token) {
    ctx.log(`${tag} ✅ 短信登录成功，已获取新 nToken`);
    return vData.token;
  }
  const errMsg = vStatus === '500019' ? '验证码错误或已失效' : (vRes.header && vRes.header.errMsg) || '';
  ctx.log(`${tag} ❌ 短信登录失败: status=${vStatus} errMsg=${errMsg}`);
  return '';
}

/** 按优先级取有效 token：本地 → 配置 → 短信登录；并做一次 bookRecord 校验 */
async function resolveToken(ctx, acc, webdav, tag) {
  const mobile = String(acc.mobile || '').trim();
  const tryToken = async (tk) => {
    if (!tk) return false;
    const r = await phonePost('/uniphone/device/bookRecord', { pageNum: 1, pageSize: 20 }, tk);
    return r && r.header && String(r.header.status) === '200';
  };
  // ① 本地
  const local = getLocalToken(ctx, mobile);
  if (local && (await tryToken(local))) {
    ctx.log(`${tag} 使用本地 token ✅`);
    return local;
  }
  // ② 配置
  if (acc.nToken && (await tryToken(acc.nToken))) {
    ctx.log(`${tag} 本地 token 不可用，使用配置 nToken ✅`);
    setLocalToken(ctx, mobile, acc.nToken);
    return acc.nToken;
  }
  // ③ 短信登录（deviceId 可选）
  if (mobile && webdav) {
    ctx.log(`${tag} 本地与配置 token 均失效，尝试短信登录...`);
    const fresh = await smsLogin(ctx, acc, webdav, tag);
    if (fresh) {
      setLocalToken(ctx, mobile, fresh);
      return fresh;
    }
  } else {
    ctx.log(`${tag} ❌ token 失效且未配置 mobile/webdav，无法短信登录`);
  }
  return '';
}

/** 云手机是否该跳过本次保活（mobile 作 key，无 mobile 时退回 nToken 前16位） */
function phoneThrottled(ctx, tag, st, acc, intervalMin, token) {
  if (!intervalMin || intervalMin <= 0) return false;
  const key = acc.mobile ? String(acc.mobile) : String(token || acc.nToken || '').slice(0, 16);
  const last = st[key] || 0;
  const elapsedMin = (Date.now() - last) / 60000;
  if (elapsedMin < intervalMin) {
    const remainMin = Math.max(0, Math.ceil(intervalMin - elapsedMin));
    ctx.log(`${tag} 距上次保活 ${Math.floor(elapsedMin)}min < 间隔 ${intervalMin}min，跳过（约 ${remainMin}min 后恢复）`);
    return true;
  }
  return false;
}

// ==================== 单账号流程 ====================
// bookRecord 拉设备列表 → 逐台 串流auth → instancePrepare(开机) → [可选] Socket.IO 会话保持
/** 日志里的账号标签：手机1(备注) / 手机1 */
function accountTag(acc, idx) {
  return acc && acc.remark ? `手机${idx + 1}(${acc.remark})` : `手机${idx + 1}`;
}

async function runPhoneAccount(ctx, sec, interval, acc, idx, token) {
  const tag = accountTag(acc, idx);
  // 模拟串流在线时长：账号级 > phone 段级 > 默认 120s；0=只开机不挂连接
  const holdSec = acc.holdSeconds !== undefined
    ? Number(acc.holdSeconds) || 0
    : sec.holdSeconds !== undefined ? Number(sec.holdSeconds) || 0 : 120;
  ctx.log(`${tag} 开始处理${holdSec > 0 ? `, 模拟串流在线 ${holdSec}s` : ''}`);
  let anyOk = false; // 本次是否有任一台成功（用于节流打点）

  // 1. 设备列表（bookRecord 顺带校验 nToken）
  const br = await phonePost('/uniphone/device/bookRecord', { pageNum: 1, pageSize: 20 }, token);
  const hStatus = br && br.header ? String(br.header.status) : '-1';
  if (hStatus !== '200') {
    ctx.log(`${tag} ❌ token失效或请求失败: status=${hStatus} errMsg=${(br.header && br.header.errMsg) || ''}`);
    return false;
  }
  const list = (br.data && br.data.phoneInstanceList) || [];
  if (list.length === 0) {
    ctx.log(`${tag} ⚠️ 未发现任何云手机实例`);
    return false;
  }

  // 2. 逐台：串流授权(拿deviceToken) → instancePrepare(开机) → [可选] Socket.IO 会话保持
  for (const ph of list) {
    const pid = ph.phoneId;
    const name = `${ph.phoneName || '云手机'}(${pid})`;
    await ctx.sleep(interval);

    // ② 串流授权：响应 data.deviceToken = WS 鉴权 token/sessionid；data.resource.deviceId = boxid
    const auth = await phonePost(
      '/uniphone/user/instance/auth',
      { phoneId: pid, streamType: 2, channelCode: '' },
      token
    );
    const aSt = auth && auth.header ? String(auth.header.status) : '-1';
    if (aSt !== '200') {
      ctx.log(`${tag} 📱 ${name} 串流授权 ⚠️ status=${aSt} errMsg=${(auth.header && auth.header.errMsg) || ''}`);
      continue;
    }
    const d = (auth && auth.data) || {};
    let deviceToken = d.deviceToken || '';
    let boxid = (d.resource && d.resource.deviceId) || '';
    ctx.log(`${tag} 📱 ${name} 串流授权 ✅ deviceToken=${deviceToken ? 'ok' : 'missing'} boxid=${boxid ? 'ok' : 'missing'}`);

    await ctx.sleep(interval);
    // ③ 开机：instancePrepareV2（浏览器进手机前必调，通知设备侧准备串流通道）+ instancePrepare
    const prepV2 = await phonePost(
      '/uniphone/device/instancePrepareV2',
      { instanceId: pid, platformType: '1' },
      token
    );
    const pv2St = prepV2 && prepV2.header ? String(prepV2.header.status) : '-1';
    ctx.log(
      `${tag} 📱 ${name} instancePrepareV2 ${pv2St === '200' ? '✅' : '⚠️'} status=${pv2St}` +
        (pv2St !== '200' ? ` errMsg=${(prepV2.header && prepV2.header.errMsg) || ''}` : '')
    );
    const prep = await phonePost(
      '/uniphone/instance/instancePrepare',
      { instanceIds: [pid], platformType: 1 },
      token
    );
    const pSt = prep && prep.header ? String(prep.header.status) : '-1';
    // prepare 的 data.devicePrepareInfos[0].status=0 表示"准备中"（异步开机），非最终态
    const pInfo = prep && prep.data && Array.isArray(prep.data.devicePrepareInfos) ? prep.data.devicePrepareInfos[0] : null;
    const prepStatus = pInfo && pInfo.status !== undefined ? pInfo.status : null;
    ctx.log(
      `${tag} 📱 ${name} 开机命令 ${pSt === '200' ? '✅' : '⚠️'} status=${pSt}` +
        (prepStatus !== null ? ` 准备码=${prepStatus}` : '') +
        (pSt !== '200' ? ` errMsg=${(prep.header && prep.header.errMsg) || ''}` : '')
    );

    // ③.5 等待设备真正上电：instancePrepare 是异步的，需轮询确认开机完成。
    //      "真开机"判据：串流 auth 能重新拿到有效 deviceToken/boxid，且 prepare 就绪。
    //      （bookRecord 不返回开关机状态，只能以串流通道可用作为上电铁证）
    let poweredOn = pSt === '200';
    if (pSt === '200') {
      for (let w = 0; w < 4; w++) {
        await ctx.sleep(Math.min(2500, interval * 25 || 2500));
        const chk = await phonePost('/uniphone/user/instance/auth', { phoneId: pid, streamType: 2, channelCode: '' }, token);
        const cSt = chk && chk.header ? String(chk.header.status) : '-1';
        const cd = (chk && chk.data) || {};
        if (cSt === '200' && (cd.deviceToken || (cd.resource && cd.resource.deviceId))) {
          poweredOn = true;
          // 用最新凭据覆盖（设备重启后 deviceToken/boxid 可能刷新）
          deviceToken = cd.deviceToken || deviceToken;
          boxid = (cd.resource && cd.resource.deviceId) || boxid;
          if (w > 0) ctx.log(`${tag} 📱 ${name} 设备已上电（第${w + 1}次确认）✅`);
          break;
        }
      }
      if (!poweredOn) ctx.log(`${tag} 📱 ${name} ⚠️ 开机命令已发但设备未就绪（串流凭据未获取），可能仍在启动或已掉线`);
    }

    // ④ Socket.IO 会话保持（holdSeconds>0 时模拟真实串流在线）
    if (holdSec > 0 && deviceToken && boxid) {
      const ok = await phoneSocketHold(ctx, { deviceToken, boxid, holdSec, tag: `${tag} 📱 ${name}` });
      ctx.log(`${tag} 📱 ${name} 会话保持 ${ok ? '✅' : '⚠️'} (${holdSec}s)`);
      // 会话真正建立 = 手机确实在跑 = 有效保活
      if (ok) anyOk = true;
    } else if (poweredOn && deviceToken && boxid) {
      anyOk = true; // holdSec=0：设备上电且串流通道就绪才算有效保活
    }
  }
  return anyOk;
}

// ==================== Socket.IO (engine.io v3 / EIO=3) 会话保持 ====================
// 真实 WS 连接 → authorize → start → 每61s发 "2"。
// 客户端行为复刻自 H5 前端实抓：不发 40，收 authorize 后发 start，心跳仅 "2"，服务端回 "3"
class MiniWS {
  constructor(url) {
    const u = new URL(url);
    if (u.protocol !== 'wss:') throw new Error('MiniWS 仅支持 wss');
    this.readyState = 0; // 0 CONNECTING 1 OPEN 2 CLOSING 3 CLOSED
    this.onopen = this.onmessage = this.onclose = this.onerror = null;
    const key = crypto.randomBytes(16).toString('base64');
    this.sock = require('tls').connect(
      { host: u.hostname, port: u.port || 443, servername: u.hostname },
      () => {
        const p = u.pathname + u.search;
        this.sock.write(
          `GET ${p} HTTP/1.1\r\n` +
          `Host: ${u.hostname}:${u.port || 443}\r\n` +
          `Upgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
        );
      }
    );
    this.sock.setTimeout(0);
    this.sock.on('error', (e) => { this.readyState = 3; if (this.onerror) this.onerror(e); });
    let buf = Buffer.alloc(0);
    this.sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (this.readyState === 0) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const head = buf.slice(0, idx).toString();
        if (!/HTTP\/1\.1 101/.test(head)) {
          const err = new Error(`握手失败: ${head.split('\r\n')[0]}`);
          this.readyState = 3;
          if (this.onerror) this.onerror(err);
          return;
        }
        buf = buf.slice(idx + 4);
        this.readyState = 1;
        if (this.onopen) this.onopen();
      }
      while (this.readyState >= 1) {
        const frame = MiniWS.parseFrame(buf);
        if (!frame) break;
        buf = buf.slice(frame.total);
        if (frame.opcode === 1) {
          if (this.onmessage) this.onmessage({ data: frame.payload.toString('utf8') });
        } else if (frame.opcode === 8) {
          this.readyState = 3;
          try { this.sock.end(); } catch (_) {}
          if (this.onclose) this.onclose();
          return;
        } else if (frame.opcode === 9) {
          this.sendRaw(MiniWS.buildFrame(frame.payload, 10)); // ping → pong
        }
      }
    });
  }
  static parseFrame(buf, masked = false) {
    if (buf.length < 2) return null;
    const len0 = buf[1] & 0x7f;
    let off = 2, len = len0;
    if (len0 === 126) { if (buf.length < 4) return null; len = buf.readUInt16BE(2); off = 4; }
    else if (len0 === 127) { if (buf.length < 10) return null; len = Number(buf.readBigUInt64BE(2)); off = 10; }
    let mask = null;
    if (masked) { // 客户端→服务器帧带 4 字节掩码
      if (buf.length < off + 4) return null;
      mask = buf.slice(off, off + 4);
      off += 4;
    }
    if (buf.length < off + len) return null;
    let payload = buf.slice(off, off + len);
    if (mask) payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
    return { opcode: buf[0] & 0x0f, payload, total: off + len };
  }
  static buildFrame(payload, opcode = 1) {
    // 客户端帧必须带 MASK
    const mask = crypto.randomBytes(4);
    const len = payload.length;
    let head;
    if (len < 126) head = Buffer.from([0x80 | opcode, 0x80 | len]);
    else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 0x80 | 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(len), 2); }
    const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
    return Buffer.concat([head, mask, masked]);
  }
  sendRaw(buf) { if (this.readyState === 1) this.sock.write(buf); }
  send(str) { this.sendRaw(MiniWS.buildFrame(Buffer.from(str, 'utf8'), 1)); }
  close() {
    this.readyState = 2;
    try { this.sendRaw(MiniWS.buildFrame(Buffer.alloc(0), 8)); } catch (_) {}
    try { this.sock.destroy(); } catch (_) {}
    this.readyState = 3;
  }
}

function phoneSocketHold(ctx, { deviceToken, boxid, holdSec, tag }) {
  return new Promise((resolve) => {
    const streamingid = crypto.randomUUID();
    const url =
      'wss://cpcommunication.buy.139.com:3000/socket.io/' +
      '?authtype=token' +
      `&boxid=${encodeURIComponent(boxid)}` +
      `&token=${encodeURIComponent(deviceToken)}` +
      '&platform=cloudphone&env=phone580' +
      `&sessionid=${encodeURIComponent(deviceToken)}` +
      `&streamingid=${streamingid}` +
      '&EIO=3&transport=websocket';
    let ws;
    try {
      ws = new MiniWS(url);
    } catch (e) {
      ctx.log(`${tag} WS创建失败: ${e.message}`);
      resolve(false);
      return;
    }
    let authorized = false;
    let started = false;
    let streamed = false; // 已发 streaming 标记（真实串流信令链走完）
    let pongCount = 0;
    const startSent = { v: false };
    const streamId = { v: '' }; // start(code=0) 响应里的 streamId（信令对端）
    let streamingTimer = null;
    const pingTimer = setInterval(() => {
      if (ws.readyState === 1) ws.send('2');
    }, 61000);
    const finish = (ok) => {
      cleared = true;
      clearTimeout(guard);
      clearInterval(holdTimer);
      clearInterval(pingTimer);
      if (streamingTimer) clearTimeout(streamingTimer);
      try { ws.close(); } catch (_) {}
      resolve(ok);
    };
    let cleared = false;
    const guard = setTimeout(() => {
      if (!cleared) {
        ctx.log(`${tag} WS超时: authorized=${authorized} started=${started} streamed=${streamed} pong=${pongCount}`);
        finish(started);
      }
    }, Math.max(holdSec * 1000 + 30000, 90000));

    // —— 客户端 init 帧（复刻 H5 js-sdk-1.2.36.8，base64 JSON；抓包实值仅 UA/browser 随环境变化）——
    const b64 = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
    const initPayload = {
      sole: false,
      mode: 'screen_share',
      role: 'master',
      profile_name: 'master',
      network_type: 'wifi',
      profile: 2,
      volume: 0,
      vcodec: 'h264',
      venctype: 0,
      frame_aspect: '16:9',
      keeping_time: 60,
      user_agent: 'win32',
      browser: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      uuid: 49681,
      sessionid: deviceToken,
      room_session: '',
      streamingid,
      client_version: 'js-sdk-1.2.36.8',
      prefer_ipv6: true,
    };
    const sendMsg = (msg) => {
      const s = `42["message",${JSON.stringify(msg)}]`;
      dumpFrame('OUT', s);
      ws.send(s);
    };
    const sendInit = () =>
      sendMsg({ to: streamId.v, type: 'init', data: b64(initPayload) });
    // 客户端 answer（伪 SDP：结构与真实 answer 一致，仅 audio/video/data 三 m-line + recvonly；
    // ICE 媒体链路本方案不建立，若服务器强校验 DTLS 则需升级真 WebRTC）
    const fakeAnswerSdp =
      'v=0\r\no=- 4740309625644678513 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' +
      'a=group:BUNDLE audio video data\r\na=msid-semantic: WMS\r\n' +
      'm=audio 9 UDP/TLS/RTP/SAVPF 96 110\r\nc=IN IP4 0.0.0.0\r\na=rtcp:9 IN IP4 0.0.0.0\r\n' +
      'a=ice-ufrag:1ZEi\r\na=ice-pwd:E7t07PeCzjPZAkkUdGN+1gUv\r\na=ice-options:trickle\r\n' +
      'a=fingerprint:sha-256 F2:6C:D0:7B:DD:56:73:8A:E0:9D:42:7F:65:DF:4E:63:C7:4A:00:20:6A:A0:BD:C0:F1:69:A8:18:EA:4F:CC:3B\r\n' +
      'a=setup:active\r\na=mid:audio\r\na=recvonly\r\na=rtcp-mux\r\n' +
      'a=rtpmap:96 opus/48000/2\r\na=rtcp-fb:96 transport-cc\r\n' +
      'a=fmtp:96 cbr=1;minptime=10;stereo=1;useinbandfec=1\r\na=rtpmap:110 telephone-event/48000\r\na=ptime:10\r\n' +
      'm=video 9 UDP/TLS/RTP/SAVPF 127 97 98 99 100\r\nc=IN IP4 0.0.0.0\r\na=rtcp:9 IN IP4 0.0.0.0\r\n' +
      'a=ice-ufrag:1ZEi\r\na=ice-pwd:E7t07PeCzjPZAkkUdGN+1gUv\r\na=ice-options:trickle\r\n' +
      'a=fingerprint:sha-256 F2:6C:D0:7B:DD:56:73:8A:E0:9D:42:7F:65:DF:4E:63:C7:4A:00:20:6A:A0:BD:C0:F1:69:A8:18:EA:4F:CC:3B\r\n' +
      'a=setup:active\r\na=mid:video\r\na=recvonly\r\na=rtcp-mux\r\na=rtcp-rsize\r\n' +
      'a=rtpmap:127 VP8/90000\r\na=rtcp-fb:127 goog-remb\r\na=rtcp-fb:127 transport-cc\r\n' +
      'a=rtcp-fb:127 ccm fir\r\na=rtcp-fb:127 nack\r\na=rtcp-fb:127 nack pli\r\n' +
      'a=rtpmap:97 rtx/90000\r\na=fmtp:97 apt=127\r\na=rtpmap:98 red/90000\r\n' +
      'a=rtpmap:99 rtx/90000\r\na=fmtp:99 apt=98\r\na=rtpmap:100 ulpfec/90000\r\n' +
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\n' +
      'a=ice-ufrag:1ZEi\r\na=ice-pwd:E7t07PeCzjPZAkkUdGN+1gUv\r\na=ice-options:trickle\r\n' +
      'a=fingerprint:sha-256 F2:6C:D0:7B:DD:56:73:8A:E0:9D:42:7F:65:DF:4E:63:C7:4A:00:20:6A:A0:BD:C0:F1:69:A8:18:EA:4F:CC:3B\r\n' +
      'a=setup:active\r\na=mid:data\r\na=sctp-port:5000\r\na=max-message-size:262144\r\n';
    const sendAnswer = () => {
      sendMsg({ to: streamId.v, type: 'answer', payload: { type: 'answer', sdp: fakeAnswerSdp } });
      // 假 ICE 无法完成媒体层协商，设备侧不会推 capturing；复刻真实客户端行为，
      // answer+candidates 后约 1s 主动发 streaming（服务器以此判定真实串流会话）
      streamingTimer = setTimeout(() => sendStreaming(), 1000);
    };
    const sendStreaming = () => {
      if (streamed) return;
      streamed = true;
      sendMsg({ to: streamId.v, type: 'streaming', payload: null });
      sendMsg({ to: streamId.v, type: 'volume', data: b64({ value: 0 }) });
      sendMsg({ to: streamId.v, type: 'candidate_pair', data: b64({ rtc_client_addr: 'unknown', rtc_server_addr: 'unknown' }) });
      ctx.log(`${tag} WS信令链完成 ✅ (init/answer/candidates/streaming)`);
    };
    const sendCandidates = () => {
      // 复刻 H5 客户端 4 条 host candidate（audio 通道，本机私网/IPv6 形态）
      const cands = [
        'candidate:1216728204 1 udp 2122129151 192.168.1.4 51960 typ host generation 0 ufrag 1ZEi network-id 1 network-cost 10',
        'candidate:2297047393 1 udp 2122063615 192.168.137.1 51961 typ host generation 0 ufrag 1ZEi network-id 4 network-cost 10',
        'candidate:4122607983 1 udp 2122262783 2409:8a50:630:2830:9d4b:8a0f:4358:99c1 51962 typ host generation 0 ufrag 1ZEi network-id 2 network-cost 10',
        'candidate:696456085 1 udp 2122197247 2409:8a50:630:2830:9d2a:f256:f1f4:325f 51963 typ host generation 0 ufrag 1ZEi network-id 3 network-cost 10',
      ];
      for (const c of cands) {
        sendMsg({ to: streamId.v, type: 'candidate', payload: { label: 0, id: 'audio', candidate: c } });
      }
    };
    const sendClosing = () => {
      // 退出告别帧（抓包：session_result 1401 用户主动关闭 → close close.by.user → 41）
      sendMsg({ to: streamId.v, type: 'session_result', data: b64({ code: 1401, message: '用户主动关闭', master: true }) });
      sendMsg({ to: streamId.v, type: 'close', data: b64({ code: 1401, reason: 'close.by.user', extra: 0 }) });
      ws.send('41');
    };

    // holdSec 到点：走规范退出后关闭
    const holdTimer = setTimeout(() => {
      if (started && ws.readyState === 1) {
        try { sendClosing(); } catch (_) {}
        setTimeout(() => finish(streamed || started), 500);
      } else {
        finish(started);
      }
    }, holdSec * 1000);

    ws.onopen = () => {};
    const wsDebug = !!process.env.IMMORTAL_WS_DEBUG;
    const dumpFrame = (dir, s) => {
      if (!wsDebug) return;
      ctx.log(`${tag} [WS-${dir}] ${String(s).slice(0, 300)}`);
    };
    ws.onmessage = (ev) => {
      const raw = String(ev.data);
      dumpFrame('IN', raw);
      if (raw.startsWith('0{')) {
        // engine.io open 包，含 sid/pingInterval/pingTimeout
        return;
      }
      if (raw === '3') { pongCount++; return; }
      if (raw === '40') return; // 服务端推的 namespace connect，无需回应
      if (raw.startsWith('42[')) {
        let frame;
        try { frame = JSON.parse(raw.slice(2)); } catch (_) { return; }
        const [evt, payload] = frame;
        if (evt === 'authorize' && payload && payload.authorized && !startSent.v) {
          authorized = true;
          startSent.v = true;
          ws.send(`42["start",{"room":"${boxid}","times":10}]`);
          return;
        }
        if (evt === 'start') {
          started = payload && payload.code === 0;
          ctx.log(`${tag} WS串流 start code=${payload ? payload.code : '?'}${started ? ' ✅' : ''}`);
          if (started) {
            // streamId 字段容错（streamId/streamid/id），并打印响应键名便于排查
            const sid = payload.streamId || payload.streamid || payload.id || '';
            ctx.log(`${tag} start响应键=[${Object.keys(payload).join(',')}] streamId=${sid || '缺失'}`);
            if (sid) {
              streamId.v = sid;
              // 完整信令链：init → （等 offer 到来后回 answer+candidates → capturing 后 streaming）
              sendInit();
            }
          }
          return;
        }
        if (evt === 'message' && payload && payload.type) {
          if (payload.type === 'offer') {
            // 服务器发 offer，客户端回 answer + candidates（复刻真实顺序）
            sendAnswer();
            sendCandidates();
            return;
          }
          if (payload.type === 'capturing') {
            // 设备侧确认截屏（真实媒体链路建立后才出现；方案A假ICE下通常不会到来）
            if (streamingTimer) clearTimeout(streamingTimer);
            sendStreaming();
            return;
          }
          // 其余帧（orientation/init 回显等）忽略
        }
      }
    };
    const guardRef = guard;
    ws.onerror = () => {
      ctx.log(`${tag} WS错误`);
      clearTimeout(guardRef);
      clearInterval(holdTimer);
      finish(false);
    };
    ws.onclose = () => {
      clearTimeout(guardRef);
      clearInterval(holdTimer);
      clearInterval(pingTimer);
      resolve(started);
    };
  });
}

module.exports = {
  name: '云手机',
  enabled(ctx) {
    const sec = ctx.raw && ctx.raw.phone && typeof ctx.raw.phone === 'object' ? ctx.raw.phone : null;
    if (!sec) {
      ctx.log('未配置 phone 段（IMMORTAL_CONFIG.phone.accounts 为空），跳过');
      return false;
    }
    if (sec.enable === false) {
      ctx.log('配置中已禁用（phone.enable=false），跳过');
      return false;
    }
    if (!Array.isArray(sec.accounts) || !sec.accounts.filter((a) => a && (a.nToken || a.mobile)).length) {
      ctx.log('phone.accounts 为空（或账号缺少 nToken/mobile），跳过');
      return false;
    }
    return true;
  },
  async run(ctx) {
    const sec = ctx.raw.phone;
    // interval：模块内请求间隔毫秒（phone 段级配置，默认 1000）
    const interval = Number(sec.interval) || 1000;
    // phoneInterval：保活间隔分钟数，默认 360=6小时（云手机回收周期长，无需每次运行都保活）；0=每次都保活
    const phoneInterval = sec.phoneInterval !== undefined ? Number(sec.phoneInterval) || 0 : 360;
    const accounts = sec.accounts.filter((a) => a && (a.nToken || a.mobile));
    const webdav = sec.webdav && typeof sec.webdav === 'object' ? sec.webdav : null;
    ctx.log(`${accounts.length} 个账号, 保活间隔=${phoneInterval > 0 ? phoneInterval + 'min' : '每次'}`);
    const st = loadPhoneState(ctx);
    for (let i = 0; i < accounts.length; i++) {
      const tag = accountTag(accounts[i], i);
      try {
        if (!phoneThrottled(ctx, tag, st, accounts[i], phoneInterval)) {
          // 取有效 token：本地 → 配置 → 短信登录
          const token = await resolveToken(ctx, accounts[i], webdav, tag);
          if (!token) continue;
          const ok = await runPhoneAccount(ctx, sec, interval, accounts[i], i, token);
          if (ok) {
            const key = accounts[i].mobile ? String(accounts[i].mobile) : String(token).slice(0, 16);
            st[key] = Date.now();
            savePhoneState(ctx, st);
          }
        }
      } catch (e) {
        ctx.log(`${tag} 异常: ${e.message}`);
      }
      if (i < accounts.length - 1) await ctx.sleep(2000);
    }
  },
};
