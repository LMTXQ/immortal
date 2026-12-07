/**
 * 移动云电脑模块 —— 纯 HTTP 开机 + 会话保持（无 SDK 版）
 * ================================================
 * 供 immortal.js 框架调用的 modules/<名>/index.js，契约：
 *   module.exports = { name, enabled(ctx), intervalHours, async run(ctx) }
 *
 * 功能（2026-12-07 真机全流程验证通过：开机成功=2 失败=0 会话保持=2）：
 *   1. token 校验 → 云电脑列表（主账号 + 已分配子账号）→ getFirmAuth 取连接凭证
 *   2. 纯 HTTP 真开机：对 https://<cagIp>:<cagPort>/cs/* 走 ZTE CSAP 五步链
 *      （cs_sysConfig → cs_getToken → cs_getDesktopList → cs_startDesktop →
 *        cs_startDesktop_async_query 轮询），拿到 connectStr 即判定开机成功。
 *      实测 4s 内完成，connectStr 解出内层 172.17.x.x 数据面地址（仅日志，不建连）
 *   3. 会话保持：复刻客户端"每 30s 心跳(heartbeat/v2) + 设备上报(infoReport/v2)"
 *      循环，持续 pcHoldMinutes 分钟（默认 5）。开机与心跳并发执行（时序对齐旧版）。
 *      心跳流停止约 1h 后服务端自动关机（2026-11-19 实测）—— 防回收由心跳兜底
 *
 * 实现来源：
 *   - SOHO REST 部分（签名/加密/API/心跳）复刻官方客户端 request.js / utils/pages.js
 *   - CAG 开机部分移植自 ctyun-dashboard 项目 app/ydpc/cag_boot.js（真机验证实现）
 *
 * 【2026-12-07 实测结论】推翻此前"纯 HTTP 无法开机"的旧判断：
 *   旧结论针对的是"getFirmAuth 只是取凭证"——正确；但凭证里下发的 CAG 材料
 *   （cagIp:8899）本身就是一个完整的 HTTPS 开机通道，五步 CSAP 协议复刻
 *   官方客户端【连接】动作，无需任何 SDK。
 *
 * 配置（IMMORTAL_CONFIG JSON；兼容顶层写法，也可全部挪进 "cloudPC": { ... } 显式段）：
 *   "accounts": [
 *     {"userId": "21080001", "token": "xxx", "remark": "主号",
 *      "devices": [32980001],        // 开机名单：只开机这几台（可省=全部）
 *      "skipDevices": [32980002]}    // 跳过名单：与全局取并集，优先于一切名单
 *   ],
 *   "open": true,                    // 是否执行 CAG 开机流程（默认 true）
 *   "pcHoldMinutes": 5,              // 开机后心跳保持分钟数（每30s心跳+设备上报）；0=只发单次心跳
 *   "onlyDevices": [32980001],       // 全局开机名单（账号级 devices 优先）
 *   "skipDevices": [32980002],       // 全局跳过名单
 *   "bootWait": 180,                 // CAG 开机轮询等待上限秒（默认 180）
 *   "forceBoot": false,              // true=对运行中机器也执行 CAG 开机流程（默认关）
 *   "wireLog": true,                 // CAG 报文级明细（仅 logMode=full 时输出，默认开）
 *   "enable": true                   // false=禁用本模块（框架统一启停开关）
 *
 * 边界（诚实声明）：
 *   - 深信服 SCG 底座机器（getFirmAuth 下发 scAuthCode 有值）的开机路线未实现，
 *     判定后跳过开机、仅做会话保持
 *   - CAG startDesktop 是否刷新服务端 30min 存活期未经实测；防自动关机由心跳流兜底
 *
 * token 获取：抓包请求头 X-SOHO-SohoToken，或 PC 端 %APPDATA%\CMCC-JTYDN\config.json 的 sohoToken
 */

'use strict';

const crypto = require('crypto');
const https = require('https');
const zlib = require('zlib');
const os = require('os');

/* ============================================================================
 * Part A SOHO REST 控制面（复刻官方客户端 request.js 签名/加密与 utils/pages.js 接口）
 * ==========================================================================*/

const APP_KEY = 'b866539514246c187171f759ff409de25149407fcdada3c678a0c39c233cefb1';
const APP_SECRET = 'b5630ba3e5e95defd08306b2c1069c8b4b791098d726f107ad747a216f57eaf5';
const CLIENT_VERSION = '2.23.1';
const VERSION_NUM = '2230100';

// 签名参与顺序 = 客户端 request.js HEADER 对象字面量插入顺序
const HEADER_ORDER = [
  'X-SOHO-AppKey', 'X-SOHO-AppType', 'X-SOHO-ClientVersion', 'X-SOHO-DeviceId',
  'X-SOHO-RomVersion', 'X-SOHO-SohoToken', 'X-SOHO-Timestamp', 'X-SOHO-UserId',
  'X-SOHO-Uuid', 'X-SOHO-VersionNum',
];

function genUuid() {
  const hex = '0123456789ABCDEF';
  const s = Array.from({ length: 32 }, () => hex[Math.floor(Math.random() * 16)]);
  s[12] = '4';
  s[16] = hex[(parseInt(s[16], 16) & 3) | 8];
  return 'uuid_' + s.join('');
}

function userAgent() {
  const mmdd = new Date().toISOString().slice(5, 10).replace('-', '');
  return `jtydn-Windows-${CLIENT_VERSION}(1.dd2313e.${mmdd})`;
}

// RSA 公钥备份（客户端 config.json 中拿到的）
const FALLBACK_PUBLIC_KEY =
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQChT7QBLcPBG/WaK7U6jl2HnrCx5CObL360yNVGFXjb' +
  'y+nIoJa/LIEibElj2ZwZj7xo7Hph4uTI2V/VVDDHETJSRnQt2gDL5BKHAXL3Wm0A5RAfOfxN9dol8z' +
  'JuUvkAA9mUx13rNuG4I42/K/NXo081YO2chYea2tg8fMqJfCjtwQIDAQAB';

let pubCache = null; // { keyB64, keyObj }

function loadPublicKey(pubB64) {
  if (pubCache && pubCache.keyB64 === pubB64) return pubCache;
  const der = Buffer.from(pubB64, 'base64');
  const keyObj = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  pubCache = { keyB64: pubB64, keyObj };
  return pubCache;
}

/** 复刻 createEncryptData：JSON -> 117字节分块 -> 左补零到128 -> RSA_NO_PADDING -> base64 */
function encryptData(data, pubB64) {
  const raw = Buffer.from(JSON.stringify(data), 'utf8');
  const { keyObj } = loadPublicKey(pubB64);
  const chunks = [];
  for (let i = 0; i < raw.length; i += 117) {
    const block = raw.slice(i, i + 117);
    const padded = Buffer.concat([Buffer.alloc(128 - block.length), block]);
    const enc = crypto.publicEncrypt(
      { key: keyObj, padding: crypto.constants.RSA_NO_PADDING },
      padded
    );
    chunks.push(enc);
  }
  return Buffer.concat(chunks).toString('base64');
}

/** 复刻 createSign：HMAC-SHA256，APP_SECRET hex 作 key */
function makeSign(method, oppUrl, header, bodyB64) {
  const arr = HEADER_ORDER.filter((k) => header[k]).map((k) => `${k}=${header[k]}`);
  let s = `${method}&${oppUrl}&${arr.join('&')}`;
  if (bodyB64) s += `&body=${bodyB64}`;
  return crypto.createHmac('sha256', Buffer.from(APP_SECRET, 'hex')).update(s, 'utf8').digest('hex');
}

function post(reqPath, bodyObj, token, userId) {
  return new Promise((resolve, reject) => {
    const header = {
      'X-SOHO-AppKey': APP_KEY,
      'X-SOHO-AppType': 'windows|10.0.17763|21CSA1F0CD|1|-1|PF3X6XGE-a0:80:69:96:03:89|',
      'X-SOHO-ClientVersion': CLIENT_VERSION,
      'X-SOHO-DeviceId': 'PF3X6XGE-a0:80:69:96:03:89',
      'X-SOHO-RomVersion': 'LENOVO-10.0.17763',
      'X-SOHO-SohoToken': token || '',
      'X-SOHO-Timestamp': String(Date.now()),
      'X-SOHO-UserId': userId || '',
      'X-SOHO-Uuid': genUuid(),
      'X-SOHO-VersionNum': VERSION_NUM,
    };
    const bodyB64 = bodyObj ? encryptData(bodyObj, FALLBACK_PUBLIC_KEY) : null;
    const payload = bodyB64 ? JSON.stringify({ data: bodyB64 }) : '';

    const sig = makeSign('POST', reqPath, header, bodyB64);
    const options = {
      hostname: 'soho.komect.com',
      path: `/terminal${reqPath}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': userAgent(),
        ...header,
        'X-SOHO-Signature': sig,
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-Mode': 'no-cors',
        'Sec-Fetch-Dest': 'empty',
      },
    };
    if (payload) options.headers['Content-Length'] = Buffer.byteLength(payload);
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        let text = raw.toString('utf8');
        if (res.headers['content-encoding'] === 'gzip') {
          text = zlib.gunzipSync(raw).toString('utf8');
        }
        try {
          resolve(JSON.parse(text));
        } catch (e) {
          resolve({ code: -1, msg: `响应非JSON: ${text.slice(0, 200)}` });
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('请求超时')));
    if (payload) req.write(payload);
    req.end();
  });
}

const api = {
  checkToken: (acc) => post('/token/checkToken/v1', null, acc.token, acc.userId),
  cloudList: (acc, pageNum = 1) =>
    post('/cc/cloudPc/list/v6', { pageNum }, acc.token, acc.userId),
  subCloudList: (acc, pageNum = 1) =>
    post('/cc/cloudPc/sublist/v3', { pageNum }, acc.token, acc.userId),
  firmAuth: (acc, userServiceId) =>
    post('/cc/getFirmAuth/v1', { userServiceId }, acc.token, acc.userId),
  heartbeat: (acc, userServiceId) =>
    post('/cc/cloudPc/heartbeat/v2', { userServiceId }, acc.token, acc.userId),
  // 设备信息上报：客户端连接成功后与心跳一样每 30s 循环一次（utils/pages.js infoReport）
  infoReport: (acc, deviceInfo) =>
    post('/cc/cloudPc/infoReport/v2', deviceInfo, acc.token, acc.userId),
};

// 设备信息模板（与客户端 utils/pages.js 上报字段一致）
const PC_DEVICE_INFO = {
  cpuModel: 'Intel(R) Core(TM) i7-10700 CPU @ 2.90GHz',
  cpuUsageRate: '12%',
  memory: '16GB',
  memoryUsageRate: '45%',
  storage: '512GB',
  storageUsageRate: '63%',
  deviceResolutionRatio: '1920*1080',
  width: '1920',
  height: '1080',
  deviceIp: '192.168.1.100',
};

// 心跳正常码：2000 + 各类锁屏/状态码均属正常会话（对齐参考实现 HB_OK）
const HB_OK = new Set([2000, 4039, 4040, 4041, 4042]);

/* ============================================================================
 * Part B ZTE CAG HTTPS 开机（移植自 ref_cag_boot.js，2026-12-07 真机验证通过）
 * ==========================================================================*/

const DEFAULT_CAG_PORT = 8899;
const DEFAULT_BOOT_WAIT = 180;
const DEFAULT_REQ_TIMEOUT = 15000;

// 官方客户端版本号（真机实测 V7.25.22；CAG2.0 边缘亦见 V7.25.40-HY）
const CSAP_VERSION = 'V7.25.22';
const CSAP_REQUEST_FROM = 9;
const CSAP_LANGUAGE = 'zh';

// 错误码：token / 会话失效。官方做法是重新登录（重取 token）后重试一次。
const CSAP_TOKEN_RETRY_CODES = new Set(['1000100']);

// 对称密钥：官方客户端 installinfo.ini [PublicKey] 段（随安装包分发的共享约定）
const ZTE_UAS_KEY = '56Acf4c3498fD4c5a0B1fb26947e2daB'; // 32B → AES-256-CBC
const ZTE_UAS_IV = '3498fD4c5a0B1fbA';                  // 16B → AES-CBC IV
const ZTE_CSAP_ID = '3fec8a54-7e49-48';                 // 16B → AES-128-ECB

// 【实测结论】CAG 服务端证书链不完整（只发叶证书不下发中间 CA）。
// 策略：默认严格校验；仅当失败属于"证书链完整性"类时留证后对该次请求降级重试。
const CERT_CHAIN_ERROR_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID'
]);

function isCertChainError(err) {
  let cur = err;
  for (let i = 0; i < 5 && cur; i++) {
    if (cur.code && CERT_CHAIN_ERROR_CODES.has(cur.code)) return cur.code;
    cur = cur.cause;
  }
  return null;
}

// 降级留证去重键（进程内）：同一 host:port 只在首次详述
const _certChainWarned = new Set();

// 日志脱敏字段
const SENSITIVE_KEYS = ['password', 'accessToken', 'token', 'vmPassword', 'secret'];

function redactForLog(value, maxLen = 1200) {
  const walk = (v) => {
    if (v === null || v === undefined) return v;
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (SENSITIVE_KEYS.some((s) => k.toLowerCase() === s.toLowerCase())) {
          const sv = val === null || val === undefined ? '' : String(val);
          out[k] = sv ? `<redacted len=${sv.length}>` : sv;
        } else {
          out[k] = walk(val);
        }
      }
      return out;
    }
    return v;
  };
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(walk(value));
  } catch (e) {
    text = String(value);
  }
  if (text === undefined || text === null) text = '';
  if (text.length > maxLen) text = text.slice(0, maxLen) + `...<truncated total=${text.length}>`;
  return text;
}

/** 稳定序列化：按 key 字典序排序后 JSON 化（对齐 Python sort_keys=True，顺序敏感） */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  const parts = keys
    .filter((k) => value[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`);
  return '{' + parts.join(',') + '}';
}

/** AES-256-CBC 加密（PKCS#7），输出大写 hex —— 加密请求体 */
function zteEncryptBody(body) {
  let plain;
  if (typeof body === 'string') {
    plain = body;
  } else {
    plain = stableStringify(body === undefined || body === null ? '' : body);
  }
  const cipher = crypto.createCipheriv(
    'aes-256-cbc',
    Buffer.from(ZTE_UAS_KEY, 'utf8'),
    Buffer.from(ZTE_UAS_IV, 'utf8')
  );
  const enc = Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()]);
  return enc.toString('hex').toUpperCase();
}

/** ZTE 要求"无 body 参数"的 action 也发一个加密后的空字符串 */
function zteEncryptEmptyBody() {
  return zteEncryptBody('');
}

/** AES-256-CBC 解密 ZTE_Security_Params → 明文 JSON 对象 */
function zteDecryptSecurityParams(hex) {
  const buf = Buffer.from(String(hex), 'hex');
  const decipher = crypto.createDecipheriv(
    'aes-256-cbc',
    Buffer.from(ZTE_UAS_KEY, 'utf8'),
    Buffer.from(ZTE_UAS_IV, 'utf8')
  );
  const dec = Buffer.concat([decipher.update(buf), decipher.final()]);
  const text = dec.toString('utf8').replace(/\0+$/, '');
  return JSON.parse(text);
}

/** csapId AES-128-ECB：编码 getToken 的 password（先 URL 转义 → 加密 → base64，+ 换 %2B） */
function zteCsapEncryptQueryValue(value) {
  const escaped = encodeURIComponent(String(value));
  const cipher = crypto.createCipheriv(
    'aes-128-ecb',
    Buffer.from(ZTE_CSAP_ID, 'utf8'),
    null
  );
  cipher.setAutoPadding(true);
  const enc = Buffer.concat([cipher.update(Buffer.from(escaped, 'utf8')), cipher.final()]);
  return enc.toString('base64').replace(/\+/g, '%2B');
}

/** csapId AES-128-ECB：解密 connectStr → 启动命令行文本（解密后再 URL decode） */
function zteDecodeConnectStr(hex) {
  const buf = Buffer.from(String(hex), 'hex');
  const decipher = crypto.createDecipheriv(
    'aes-128-ecb',
    Buffer.from(ZTE_CSAP_ID, 'utf8'),
    null
  );
  decipher.setAutoPadding(true);
  const dec = Buffer.concat([decipher.update(buf), decipher.final()]);
  let text = dec.toString('utf8').replace(/\0+$/, '');
  try {
    text = decodeURIComponent(text);
  } catch (e) {
    // 已是明文则原样返回
  }
  return text;
}

/** 解析 ZTE CSAP 裸 RSA 参数（`N = <hex>\nE = <hex>`，非 PEM） */
function parseZteRsaParams(text) {
  if (typeof text !== 'string' || !text) return null;
  const found = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z][A-Za-z0-9_]*)\s*=\s*([0-9A-Fa-f]+)\s*$/);
    if (m) found[m[1].toUpperCase()] = m[2];
  }
  const nRaw = found.N || found.MODULUS;
  const eRaw = found.E || found.EXPONENT || '010001';
  if (!nRaw) return null;
  const norm = (h) => {
    let s = h.replace(/^0+/, '');
    if (!s) return null;
    if (s.length % 2) s = '0' + s;
    return s;
  };
  const n = norm(nRaw);
  const e = norm(eRaw) || '010001';
  if (!n || n.length < 16) return null;
  return { n, e };
}

function hexToB64url(hex) {
  let h = hex.replace(/^0+/, '');
  if (!h) return '';
  if (h.length % 2) h = '0' + h;
  return Buffer.from(h, 'hex').toString('base64url');
}

/** 从 CAG 响应里尽力解出 JSON（纯 JSON 或截取首尾大括号容错） */
function tryParseCagJson(text) {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch (e) {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch (e2) {
        return null;
      }
    }
    return null;
  }
}

/**
 * CAG 响应规整：A) 明文 JSON 直接用；B) {"ZTE_Security_Params":"<hex>"} 用 UasKey/UasIv 解密。
 * 官方客户端走 B（带 RspSecurity=1）。
 */
function decodeCagResponse(text) {
  const outer = tryParseCagJson(text);
  if (!outer) return { json: null, decrypted: false, securityParams: null };

  const sp = outer.ZTE_Security_Params;
  if (typeof sp === 'string' && sp.length) {
    try {
      const inner = zteDecryptSecurityParams(sp);
      inner._securityParams = sp;
      return { json: inner, decrypted: true, securityParams: sp };
    } catch (e) {
      return { json: outer, decrypted: false, securityParams: sp, decryptError: e };
    }
  }
  return { json: outer, decrypted: false, securityParams: null };
}

/** 递归寻找 RSA 公钥字段（rsapub / rsaPub / publicKey 等） */
function findRsaPublicKey(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return null;
  const keys = ['rsapub', 'rsaPub', 'RsaPub', 'rsa_public_key', 'publicKey', 'pubKey'];
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.length > 16) return v;
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const found = findRsaPublicKey(v, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/** 公钥规整成 PEM：支持 PEM / ZTE 裸参数（JWK 构造）/ 裸 base64 三种输入 */
function normalizeRsaPublicKeyPem(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  if (s.includes('BEGIN')) return s;

  const params = parseZteRsaParams(s);
  if (params) {
    try {
      const keyObj = crypto.createPublicKey({
        key: { kty: 'RSA', n: hexToB64url(params.n), e: hexToB64url(params.e) },
        format: 'jwk'
      });
      const pem = keyObj.export({ type: 'spki', format: 'pem' });
      if (pem && pem.includes('BEGIN')) return pem;
    } catch (e) {
      // 落到"裸 base64 包 PEM 头"分支再试
    }
  }

  const body = s.replace(/\s+/g, '');
  const lines = body.match(/.{1,64}/g) || [];
  return `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----`;
}

/** 本机真实标识（不硬编码第三方客户端 ID） */
function localIdentity() {
  let mac = '';
  try {
    const nics = os.networkInterfaces();
    for (const list of Object.values(nics)) {
      for (const ni of list || []) {
        if (!ni.internal && ni.mac && ni.mac !== '00:00:00:00:00:00') {
          mac = ni.mac.replace(/:/g, '-');
          break;
        }
      }
      if (mac) break;
    }
  } catch (e) {
    mac = '';
  }
  if (!mac) mac = '00-00-00-00-00-00';

  let ip = '127.0.0.1';
  try {
    const nics = os.networkInterfaces();
    for (const list of Object.values(nics)) {
      for (const ni of list || []) {
        if (!ni.internal && ni.family === 'IPv4') {
          ip = ni.address;
          break;
        }
      }
      if (ip !== '127.0.0.1') break;
    }
  } catch (e) {
    // 保持 127.0.0.1
  }

  return {
    hostName: os.hostname(),
    mac,
    clientIp: ip,
    snCode: crypto.randomUUID().toUpperCase()
  };
}

/** cs_startDesktop.action 的 query string（业务参数全在 query，body 只发加密空串） */
function buildConnectDesktopQuery({ vmId, vmUserName, accessToken, identity, desktop }) {
  const id = identity || localIdentity();
  const d = desktop || {};
  const userId = Number(d.userId || 0);
  const groupId = Number(d.groupId !== undefined && d.groupId !== null ? d.groupId : -1);
  const poolId = Number(d.poolId || 0);
  const connectionType = Number(d.connectionType || 0);
  const desktopType = Number(d.desktopType || 1);
  const desktopUuid = String(d.uuid || '');
  const q = [
    ['accessToken', accessToken || ''],
    ['uuid', desktopUuid],
    ['vmid', vmId],
    ['type', String(desktopType)],
    ['connectionType', String(connectionType)],
    ['assignRelationtoString', `${userId},${groupId},${poolId}`],
    ['version', CSAP_VERSION],
    ['language', CSAP_LANGUAGE],
    ['requestFrom', String(CSAP_REQUEST_FROM)],
    ['isvm', '0'],
    ['encryption', '1'],
    ['prover', '1'],
    ['supportAsync', '1'],
    ['allowSwitchRap', '1'],
    ['raptype', connectionType === 0 ? '2' : '1'],
    ['SNcode', id.snCode],
    ['hostName', id.hostName],
    ['localipandmac', `${id.clientIp},${id.mac}`],
    ['diskNo', id.snCode],
    ['newpara', '1'],
    ['newcharsetparse', '1'],
    ['upmnew', '1'],
    ['watermarkType', '1'],
    ['allowExtUSBPolicy', '1'],
    ['verifyTerminalBind', '11'],
    // 官方客户端全链路都带它；启用响应加密信封，配合 decodeCagResponse 解密
    ['RspSecurity', '1']
  ];
  return q
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');
}

/** cs_startDesktop_async_query.action 的 query string */
function buildAsyncQuery({ vmId, accessToken }) {
  return [
    ['accessToken', accessToken || ''],
    ['language', CSAP_LANGUAGE],
    ['isvm', '0'],
    ['vmid', vmId],
    ['prover', '1'],
    ['allowSwitchRap', '1'],
    ['RspSecurity', '1']
  ]
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');
}

function findConnectStr(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return null;
  if (typeof obj.connectStr === 'string' && obj.connectStr) return obj.connectStr;
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const found = findConnectStr(v, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function findAccessToken(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return null;
  if (typeof obj.accessToken === 'string' && obj.accessToken) return obj.accessToken;
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const found = findAccessToken(v, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/** 递归找桌面列表（数组），优先匹配 vmId */
function findDesktopList(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return null;
  for (const [, v] of Object.entries(obj)) {
    if (Array.isArray(v) && v.length && v[0] && typeof v[0] === 'object' && ('uuid' in v[0] || 'vmId' in v[0])) {
      return v;
    }
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const found = findDesktopList(v, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/** ZTE 用 result=0 表示成功 */
function getResult(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of ['result', 'resultCode', 'code']) {
    if (obj[k] !== undefined && obj[k] !== null) return String(obj[k]);
  }
  return null;
}

function getMessage(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const k of ['mesg', 'msg', 'message', 'unifiedErrorCode']) {
    if (typeof obj[k] === 'string' && obj[k]) return obj[k];
  }
  return '';
}

/** 展开错误根因链 */
function describeErr(err) {
  if (!err) return 'unknown';
  const parts = [];
  let cur = err;
  const seen = new Set();
  for (let i = 0; i < 5 && cur; i++) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const bits = [];
    if (cur.code) bits.push(`code=${cur.code}`);
    if (cur.syscall) bits.push(`syscall=${cur.syscall}`);
    if (cur.message) bits.push(String(cur.message).slice(0, 160));
    parts.push(`[${i}] ${bits.join(' ')}`);
    cur = cur.cause;
  }
  return parts.join(' → ');
}

/**
 * 发起一次 CAG HTTPS 请求。
 * 默认保留证书校验；握手因"证书链不完整"失败时留证后对该次请求降级重试一次。
 * session 用于跨请求透传会话 Cookie（CAG 用会话状态串联五步，缺失会报 7090003）。
 */
function cagHttpsRequest(host, port, pathWithQuery, body, timeoutMs = DEFAULT_REQ_TIMEOUT, wireLog = null, session = null, extraHeaders = null) {
  return new Promise((resolve, reject) => {
    if (!host || !port) {
      reject(new Error('CAG host/port 缺失，无法发起请求'));
      return;
    }

    const payload = typeof body === 'string' ? body : (body ? JSON.stringify(body) : '');
    const payloadBuf = Buffer.from(payload, 'utf8');

    const headers = {
      'Accept': '*/*',
      'Content-Type': 'application/xml',
      'Content-Length': payloadBuf.length
    };

    if (extraHeaders && typeof extraHeaders === 'object') {
      for (const [k, v] of Object.entries(extraHeaders)) {
        if (v !== undefined && v !== null && String(v) !== '') headers[k] = String(v);
      }
    }

    if (session && session.cookies && Object.keys(session.cookies).length) {
      headers['Cookie'] = Object.entries(session.cookies)
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
    }

    const startedAt = Date.now();
    if (wireLog) wireLog(`→ POST https://${host}:${port}${pathWithQuery}`);

    const attempt = (allowInsecure, onCertError) => {
      const reqOpts = {
        host,
        port,
        path: pathWithQuery,
        method: 'POST',
        headers,
        timeout: timeoutMs
      };
      if (allowInsecure) reqOpts.rejectUnauthorized = false;

      const req = https.request(reqOpts, (res) => {
        if (session) {
          const rawSet = res.headers['set-cookie'];
          if (rawSet && rawSet.length) {
            session.cookies = session.cookies || {};
            for (const c of rawSet) {
              const kv = String(c).split(';')[0];
              const idx = kv.indexOf('=');
              if (idx > 0) {
                const k = kv.slice(0, idx).trim();
                const v = kv.slice(idx + 1).trim();
                if (k) session.cookies[k] = v;
              }
            }
            if (wireLog) wireLog(`  ↳ 会话 Cookie：${Object.keys(session.cookies).join(', ')}`);
          }
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (wireLog) {
            const cost = Date.now() - startedAt;
            wireLog(`← HTTP ${res.statusCode} (${cost}ms, ${Buffer.byteLength(text)}B)`);
            wireLog(`  响应体: ${redactForLog(text)}`);
          }
          resolve({ status: res.statusCode, text });
        });
      });

      req.on('timeout', () => {
        if (wireLog) wireLog(`✖ 请求超时 (${timeoutMs}ms)：POST ${pathWithQuery}`);
        req.destroy(new Error(`CAG 请求超时 (${timeoutMs}ms)`));
      });
      req.on('error', (err) => {
        const certCode = isCertChainError(err);
        if (certCode && !allowInsecure) {
          onCertError(certCode, err);
          return;
        }
        if (wireLog) wireLog(`✖ 请求错误：${describeErr(err)}`);
        reject(err);
      });

      if (payloadBuf.length) req.write(payloadBuf);
      req.end();
    };

    attempt(false, (certCode, err) => {
      const warnKey = `${host}:${port}`;
      if (!_certChainWarned.has(warnKey)) {
        _certChainWarned.add(warnKey);
        if (wireLog) {
          wireLog(`⚠️ TLS 证书链验证失败 (code=${certCode})：${describeErr(err)}`);
          wireLog(`⚠️ 判定为服务端证书链不完整（同一 CAG 端点的 ZTEC 保活走裸 TCP，不经 TLS），已对该请求降级重试（host=${host}:${port}）`);
        }
      }
      attempt(true, () => {
        // allowInsecure 分支不会再走这里（certCode 存在但 allowInsecure=true）
      });
    });
  });
}

/**
 * 通过 CAG HTTPS 通道拉起一台已关机的移动云电脑（ZTE CSAP 协议五步）：
 *   1. cs_sysConfig.action     → 取 rsapub（动态）+ 会话 Cookie
 *   2. cs_getToken.action      → accessToken（密码 AES-ECB 编码）
 *   3. cs_getDesktopList.action→ 桌面 uuid / userId / groupId / poolId
 *   4. cs_startDesktop.action  → connectStr（业务参数全在 query，body 加密空串）
 *   5. cs_startDesktop_async_query.action → 轮询；404 则回到 4 重试
 *
 * @param {object} firmAuth  getFirmAuth 响应的 data（含 cagIp/cagPort/vmcIp/vmcPort/vmId/vmUserName/vmPassword）
 * @param {object} opts      { bootWait(秒,默认180), timeout(ms,默认15000), log(msg,verbose)(必填), wireLog(默认true), connectRetries(默认3) }
 * @returns {Promise<{success: boolean, message: string, connectStr?: string, accessToken?: string, waitedSeconds?: number}>}
 */
async function cagBootVm(firmAuth, opts = {}) {
  const out = typeof opts.log === 'function' ? opts.log : () => {};
  const bootWait = Number.isFinite(opts.bootWait) ? opts.bootWait : DEFAULT_BOOT_WAIT;
  const reqTimeout = Number.isFinite(opts.timeout) ? opts.timeout : DEFAULT_REQ_TIMEOUT;
  const wire = opts.wireLog === false ? null : (msg) => out(msg, true);

  // 整个开机流程共享一个会话容器：CAG 用会话状态串联"查配置→取token→提交→轮询"，
  // 不传 Cookie 会报 7090003 "Client need query system configuration again"
  const session = { cookies: {} };

  const cagHost = String(firmAuth?.cagIp || firmAuth?.cagHost || '');
  const cagPort = Number(firmAuth?.cagPort) || DEFAULT_CAG_PORT;
  const vmId = String(firmAuth?.vmId || firmAuth?.vmID || firmAuth?.uuid || '');
  const vmUserName = String(firmAuth?.vmUserName || '');
  const vmPassword = String(firmAuth?.vmPassword || '');
  const vmcHost = String(firmAuth?.vmcIp || '');
  const vmcPort = String(firmAuth?.vmcPort || '');

  const identity = localIdentity();
  const extraHeaders = {
    'process_id': '2',
    'serialNum': identity.snCode,
    'otlp_trace_id': crypto.randomBytes(16).toString('hex'),
    'otlp_parent_id': crypto.randomBytes(8).toString('hex')
  };
  if (vmcHost) {
    extraHeaders['X-Ap-sHost'] = `${vmcHost}${vmcPort ? ':' + vmcPort : ''}`;
  }

  if (wire) {
    wire(`firm-auth 材料：cagIp=${cagHost || '(空)'} cagPort=${cagPort} vmcIp=${vmcHost || '(空)'} ` +
      `vmId=${vmId || '(空)'} vmUserName=${vmUserName || '(空)'} ` +
      `vmPassword=${vmPassword ? `<len=${vmPassword.length}>` : '(空)'}`);
    wire(`本机标识：hostName=${identity.hostName} mac=${identity.mac} ip=${identity.clientIp}`);
  }

  if (!cagHost) {
    return { success: false, message: '该机器未暴露 CAG 连接材料（cagIp 缺失），无法开机' };
  }
  if (!vmId || !vmUserName || !vmPassword) {
    return { success: false, message: '机器凭据不完整（缺少 vmId / vmUserName / vmPassword），无法开机' };
  }

  out(`正在通过 CAG 通道拉起机器 (${cagHost}:${cagPort})...`);

  // ---- 步骤 1：取 CAG 的 RSA 公钥 + 系统配置 ----
  let rsaPublicKeyPem;
  {
    // 官方客户端全链路都带 RspSecurity=1；正确做法是带着它并用 UasKey/UasIv 解密响应
    const sysPath =
      '/cs/cs_sysConfig.action?version=' + encodeURIComponent(CSAP_VERSION) +
      '&language=' + encodeURIComponent(CSAP_LANGUAGE) +
      '&requestFrom=' + CSAP_REQUEST_FROM +
      '&name=' + encodeURIComponent(vmUserName) +
      '&RspSecurity=1';
    if (wire) wire('[步骤 1/5] 取 CAG RSA 公钥 (cs_sysConfig.action)');
    let sysRes;
    try {
      sysRes = await cagHttpsRequest(cagHost, cagPort, sysPath, zteEncryptEmptyBody(), reqTimeout, wire, session, extraHeaders);
    } catch (err) {
      return { success: false, message: `获取 CAG 系统配置异常：${describeErr(err)}` };
    }

    const decoded = decodeCagResponse(sysRes.text);
    if (!decoded.json) {
      return {
        success: false,
        message: `获取 CAG 系统配置失败：响应不是可解析的 JSON (HTTP ${sysRes.status})` +
          `，响应原文前 200 字：${String(sysRes.text).slice(0, 200)}`
      };
    }
    if (wire) {
      wire(`  响应解密：${decoded.decrypted ? 'ZTE_Security_Params → 已解密' : '明文 JSON'}` +
        `${decoded.securityParams ? ` (密文 len=${decoded.securityParams.length})` : ''}`);
    }
    if (decoded.decryptError && wire) {
      wire(`  ⚠️ ZTE_Security_Params 解密失败，已退回外层对象：${describeErr(decoded.decryptError)}`);
    }

    const rawPub = findRsaPublicKey(decoded.json);
    const pubParams = rawPub ? parseZteRsaParams(rawPub) : null;
    if (wire) {
      wire(`  公钥字段：${rawPub ? `已找到 (len=${rawPub.length}` +
        `${pubParams ? `, N=${pubParams.n.length * 4}bit, E=${pubParams.e}` : ''})` : '未找到'}；` +
        `响应顶层键：${Object.keys(decoded.json).join(', ')}`);
    }
    rsaPublicKeyPem = normalizeRsaPublicKeyPem(rawPub);
    if (!rsaPublicKeyPem) {
      return {
        success: false,
        message: 'CAG 系统配置中未找到可用的 RSA 公钥（cs_sysConfig 返回异常）' +
          (rawPub ? `，已取到字段但无法规整为公钥：${String(rawPub).slice(0, 120)}` : '')
      };
    }
  }

  // ---- 步骤 2：取 accessToken（密码用 AES-ECB 编码进 query）----
  let accessToken = null;
  {
    const encPassword = zteCsapEncryptQueryValue(vmPassword);
    const tokenQuery = [
      ['username', vmUserName],
      ['password', encPassword],
      ['version', CSAP_VERSION],
      ['language', CSAP_LANGUAGE],
      ['clientId', ''],
      ['encrypt', '4'],
      ['token', ''],
      ['requestFrom', String(CSAP_REQUEST_FROM)],
      ['mac', identity.mac],
      ['clientIp', identity.clientIp],
      ['hostName', identity.hostName],
      ['newVersionCtrl', '1'],
      ['netflags', '1'],
      ['unityType', '1'],
      ['isvm', '0'],
      ['RspSecurity', '1']
    ]
      .filter(([, v]) => v !== undefined && v !== null && String(v) !== '')
      .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
      .join('&');

    // getToken 是唯一"body 有辅助参数"的 action：clienttype/hardware/nettype/ostype
    const tokenBody = zteEncryptBody({ clienttype: 5, hardware: 25, nettype: 2, ostype: 10 });

    if (wire) wire('[步骤 2/5] 换取 accessToken (cs_getToken.action)');
    let tokenRes;
    try {
      tokenRes = await cagHttpsRequest(
        cagHost, cagPort, '/cs/cs_getToken.action?' + tokenQuery,
        tokenBody, reqTimeout, wire, session, extraHeaders
      );
    } catch (err) {
      return { success: false, message: `CAG 取 accessToken 异常：${describeErr(err)}` };
    }

    const decoded = decodeCagResponse(tokenRes.text);
    if (wire && decoded.json) {
      wire(`  响应解密：${decoded.decrypted ? 'ZTE_Security_Params → 已解密' : '明文 JSON'}；` +
        `result=${getResult(decoded.json)} mesg=${getMessage(decoded.json) || '(空)'}`);
    }

    accessToken = findAccessToken(decoded.json);
    const result = getResult(decoded.json);

    if (!accessToken) {
      // token 失效是可重试的（官方归类 tokenRetry）；部分部署下 startDesktop 可无 token 直连
      if (wire) {
        wire(`  ⚠️ 未取得 accessToken (result=${result} ${getMessage(decoded.json)})，` +
          `将尝试无 token 直连（CAG2.0 connectDesktop 路径）`);
      }
    } else if (wire) {
      wire(`  ✅ accessToken 已取得 (len=${accessToken.length})`);
    }
  }

  // ---- 步骤 3：取桌面列表（拿 uuid / userId / groupId / poolId）----
  let desktop = null;
  if (accessToken) {
    const listQuery = [
      ['accessToken', accessToken],
      ['language', CSAP_LANGUAGE],
      ['requestFrom', String(CSAP_REQUEST_FROM)],
      ['isvm', '0'],
      ['RspSecurity', '1']
    ]
      .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
      .join('&');

    if (wire) wire('[步骤 3/5] 取桌面列表 (cs_getDesktopList.action)');
    try {
      const listRes = await cagHttpsRequest(
        cagHost, cagPort, '/cs/cs_getDesktopList.action?' + listQuery,
        zteEncryptEmptyBody(), reqTimeout, wire, session, extraHeaders
      );
      const decoded = decodeCagResponse(listRes.text);
      const result = getResult(decoded.json);
      if (wire) {
        wire(`  响应解密：${decoded.decrypted ? 'ZTE_Security_Params → 已解密' : '明文 JSON'}；` +
          `result=${result} mesg=${getMessage(decoded.json) || '(空)'}`);
      }
      if (CSAP_TOKEN_RETRY_CODES.has(String(result))) {
        if (wire) wire(`  ⚠️ 命中 token 失效码 ${result}（官方归类为可重试），将继续按无 token 路径尝试`);
      } else {
        const list = findDesktopList(decoded.json);
        if (list && list.length) {
          // 优先匹配本机 vmId 对应的桌面，否则取第一台
          desktop = list.find((d) => String(d.vmId || d.vmid || '') === vmId) || list[0];
          if (wire) {
            wire(`  桌面列表 ${list.length} 台，已选中 uuid=${desktop.uuid || '(空)'} ` +
              `userId=${desktop.userId} groupId=${desktop.groupId} poolId=${desktop.poolId}`);
          }
        } else if (wire) {
          wire('  未解析出桌面列表（将使用无 uuid 的连接请求）');
        }
      }
    } catch (err) {
      out(`取桌面列表失败（继续尝试连接）：${describeErr(err)}`, true);
    }
  }

  // ---- 步骤 4 / 5：提交启动请求 → 轮询 ----
  const connectRetries = Number.isFinite(opts.connectRetries) ? opts.connectRetries : 3;
  const startedAt = Date.now();
  let lastMessage = '';
  let pollCount = 0;
  let connectStr = null;

  const connectQuery = buildConnectDesktopQuery({
    vmId, vmUserName, accessToken, identity, desktop
  });

  const doConnect = async () => {
    if (wire) wire('[步骤 4/5] 提交启动请求 (cs_startDesktop.action，参数全在 query，body 加密空串)');
    const res = await cagHttpsRequest(
      cagHost, cagPort, '/cs/cs_startDesktop.action?' + connectQuery,
      zteEncryptEmptyBody(), reqTimeout, wire, session, extraHeaders
    );
    const decoded = decodeCagResponse(res.text);
    const result = getResult(decoded.json);
    if (wire) {
      wire(`  result=${result} mesg=${getMessage(decoded.json) || '(空)'} ` +
        `解密=${decoded.decrypted ? '是' : '否'}`);
    }
    if (result !== null && result !== '0') {
      lastMessage = `${result} ${getMessage(decoded.json)}`.trim();
      if (CSAP_TOKEN_RETRY_CODES.has(String(result)) && wire) {
        wire(`  ⚠️ 命中 token 失效码 ${result}（官方做法：重取 token 后重试一次）`);
      }
    }
    return decoded.json;
  };

  try {
    const first = await doConnect();
    connectStr = findConnectStr(first);
    if (connectStr) {
      const waited = Math.round((Date.now() - startedAt) / 1000);
      out(`✅ CAG 开机成功，桌面已在运行 (${waited}s)`);
      return { success: true, message: '机器已处于运行状态', connectStr, accessToken, waitedSeconds: waited };
    }
  } catch (err) {
    lastMessage = describeErr(err);
    if (wire) wire(`✖ cs_startDesktop 异常：${lastMessage}`);
  }

  // 轮询阶段：优先 walk async_query；若该端点不存在（CAG2.0 边缘恒 404），
  // 则改为重试 cs_startDesktop（connectRetries 次上限）。
  const asyncQuery = buildAsyncQuery({ vmId, accessToken });
  let asyncUnavailable = false;
  let connectAttempts = 0;

  if (wire) wire('[步骤 5/5] 轮询等待桌面就绪 (cs_startDesktop_async_query.action)');

  while (Date.now() - startedAt < bootWait * 1000) {
    await new Promise((r) => setTimeout(r, Math.max(1000, Number(opts.pollIntervalMs) || 3000)));
    pollCount++;

    if (asyncUnavailable) {
      if (connectAttempts >= connectRetries) break;
      connectAttempts++;
      try {
        const j = await doConnect();
        connectStr = findConnectStr(j);
        if (wire) wire(`  重试 connectDesktop #${connectAttempts}：connectStr=${connectStr ? '已就绪' : '未就绪'}`);
        if (connectStr) break;
      } catch (err) {
        out(`重试 connectDesktop 失败：${describeErr(err)}`, true);
      }
      continue;
    }

    try {
      const pollRes = await cagHttpsRequest(
        cagHost, cagPort, '/cs/cs_startDesktop_async_query.action?' + asyncQuery,
        zteEncryptEmptyBody(), reqTimeout, wire, session, extraHeaders
      );

      if (pollRes.status === 404) {
        asyncUnavailable = true;
        if (wire) {
          wire('  ⚠️ cs_startDesktop_async_query.action 返回 404（CAG2.0 边缘常见），' +
            `改为重试 cs_startDesktop（最多 ${connectRetries} 次）`);
        }
        continue;
      }

      const decoded = decodeCagResponse(pollRes.text);
      const result = getResult(decoded.json);
      if (result !== null && result !== '0') {
        lastMessage = `${result} ${getMessage(decoded.json)}`.trim();
      }
      connectStr = findConnectStr(decoded.json);
      if (wire) {
        wire(`  轮询 #${pollCount} (第 ${Math.round((Date.now() - startedAt) / 1000)}s)：` +
          `result=${result} connectStr=${connectStr ? '已就绪' : '未就绪'}` +
          `${decoded.json ? `，顶层键=${Object.keys(decoded.json).join(', ')}` : '，响应非 JSON'}`);
      }
      if (connectStr) break;
    } catch (err) {
      out(`开机轮询单次失败，将继续重试：${describeErr(err)}`, true);
    }
  }

  if (connectStr) {
    const waited = Math.round((Date.now() - startedAt) / 1000);
    out(`✅ CAG 开机成功，桌面已就绪 (等待 ${waited}s)`);
    return { success: true, message: 'CAG 开机成功，桌面已就绪', connectStr, accessToken, waitedSeconds: waited };
  }

  return {
    success: false,
    message: `CAG 开机超时：等待 ${bootWait}s（轮询 ${pollCount} 次）后仍未取得 connectStr` +
      (lastMessage ? `。网关最后返回：${lastMessage}` : ''),
    waitedSeconds: bootWait
  };
}

/* ============================================================================
 * Part C 模块流程（契约：enabled / run(ctx)）
 * ==========================================================================*/

// ==================== 配置解析（accounts/cloudPC 段 + CAG 新增项） ====================
function parseConfig(ctx) {
  const raw = ctx.raw;
  if (!raw) return null;
  const sec = raw.cloudPC && typeof raw.cloudPC === 'object' ? raw.cloudPC : raw;
  const accounts = (Array.isArray(sec.accounts) ? sec.accounts : sec.accounts ? [sec.accounts] : [])
    .filter((a) => a && a.token)
    .map((a) => ({
      userId: String(a.userId || ''),
      token: a.token,
      devices: a.devices,
      skipDevices: Array.isArray(a.skipDevices) ? a.skipDevices : [],
      remark: a.remark || '',
    }));
  if (!accounts.length) return null;
  return {
    accounts,
    open: sec.open !== false,
    pcHoldMinutes: sec.pcHoldMinutes !== undefined ? Number(sec.pcHoldMinutes) || 0 : 5,
    onlyDevices: Array.isArray(sec.onlyDevices) ? sec.onlyDevices.map(Number) : [],
    skipDevices: Array.isArray(sec.skipDevices) ? sec.skipDevices.map(Number) : [],
    interval: Number(sec.interval) || Number(raw.interval) || 1000,
    bootWait: sec.bootWait !== undefined ? Number(sec.bootWait) || DEFAULT_BOOT_WAIT : DEFAULT_BOOT_WAIT,
    forceBoot: sec.forceBoot === true,
    wireLog: sec.wireLog !== false,
  };
}

// ==================== 会话保持（防回收核心：30s 心跳 + 设备上报循环） ====================
async function pcSessionHold(ctx, acc, userServiceId, name, holdMinutes) {
  const deadline = Date.now() + holdMinutes * 60000;
  let round = 0;
  while (Date.now() < deadline) {
    round++;
    const [hb, ir] = await Promise.all([
      api.heartbeat(acc, userServiceId),
      api.infoReport(acc, PC_DEVICE_INFO),
    ]);
    if (!HB_OK.has(hb.code)) {
      // 4043=其他设备登录/已分配/已回收：会话已失效，停止 hold
      ctx.log(`💓 ${name} 心跳异常 code=${hb.code} msg=${hb.msg || ''} → 停止会话保持`);
      return false;
    }
    if (ir.code !== 2000) {
      ctx.log(`📊 ${name} 设备上报 ⚠️ code=${ir.code} msg=${ir.msg || ''}（继续）`, true);
    }
    if (round % 10 === 0) {
      ctx.log(`💓 ${name} 会话保持中 第${round}轮 心跳code=${hb.code} 剩余${Math.ceil((deadline - Date.now()) / 60000)}min`);
    }
    const wait = 30000 - (Date.now() % 30000);
    await ctx.sleep(wait > 0 ? wait : 30000);
  }
  return true;
}

async function processHold(ctx, cfg, job) {
  const { acc, id, name } = job;
  if (cfg.pcHoldMinutes > 0) {
    const ok = await pcSessionHold(ctx, acc, id, name, cfg.pcHoldMinutes);
    ctx.log(`🖥️ ${name} 会话保持 ${ok ? '✅' : '⚠️'} (${cfg.pcHoldMinutes}min)`);
    return ok;
  }
  // pcHoldMinutes=0：只发单次心跳（注意：心跳流停止约 1h 后服务端自动关机）
  const hb = await api.heartbeat(acc, id);
  if (HB_OK.has(hb.code)) {
    ctx.log(`💓 ${name} 心跳 ✅`);
    return true;
  }
  // 4043=其他设备登录等异常会话状态，不算正常
  ctx.log(`💓 ${name} 心跳 code=${hb.code} msg=${hb.msg || ''}`);
  return false;
}

// ==================== 单机开机（按 firmAuth 材料分流） ====================
async function bootMachine(ctx, cfg, job) {
  const { name, firm } = job;
  const spu = String(firm.spuCode || '');

  if (job.vmStatus === 1 && !cfg.forceBoot) {
    ctx.log(`🖥️ ${name} 已处于运行状态，跳过开机（仅保持会话）`, true);
    return 'skipped-running';
  }
  if (String(firm.scAuthCode || '') !== '') {
    ctx.log(`🖥️ ${name} 判定为深信服 SCG 底座（scAuthCode 有值${spu ? ' spu=' + spu : ''}），本模块未实现 SCG 开机，跳过（仅保持会话）`);
    return 'skipped-scg';
  }
  if (!firm.cagIp || !firm.cagPort || !firm.vmId || !firm.vmUserName || !firm.vmPassword) {
    ctx.log(`🖥️ ${name} CAG 开机材料不全（cag=${firm.cagIp || '(空)'}:${firm.cagPort || '(空)'} ` +
      `vmId=${!!firm.vmId} user=${!!firm.vmUserName} pwd=${!!firm.vmPassword}），无法开机，跳过`);
    return 'skipped-material';
  }

  try {
    const r = await cagBootVm(firm, {
      bootWait: cfg.bootWait,
      wireLog: cfg.wireLog,
      log: (msg, verbose) => ctx.log(msg, verbose),
    });
    if (r.success) {
      if (r.connectStr) {
        try {
          const cmd = zteDecodeConnectStr(r.connectStr);
          const h = (cmd.match(/(?:-h|--hv6)\s+(\S+)/) || [])[1] || '';
          const p = (cmd.match(/(?:-p|--pv6|--proxy-sport)\s+(\S+)/) || [])[1] || '';
          ctx.log(`🖥️ ${name} 内层数据面已下发 host=${h || '(未解析)'} port=${p || '(未解析)'}（仅日志，不建连）`, true);
        } catch (e) {
          // connectStr 解密仅用于日志，失败不影响开机判定
        }
      }
      return 'ok';
    }
    ctx.log(`🖥️ ${name} ❌ 开机失败：${r.message}`);
    return 'fail';
  } catch (e) {
    ctx.log(`🖥️ ${name} ❌ 开机异常：${e.message}`);
    return 'fail';
  }
}

// ==================== 单账号：checkToken → 列表 → 过滤 → getFirmAuth ====================
async function runAccount(ctx, cfg, acc, idx, jobs) {
  const tag = acc.remark ? `账号${idx + 1}(${acc.remark})` : `账号${idx + 1}`;
  ctx.log(`${tag} 开始处理`);

  const ck = await api.checkToken(acc);
  if (ck.code !== 2000) {
    ctx.log(`${tag} ❌ token失效: ${ck.code} ${ck.msg || ''}`);
    return;
  }
  ctx.log(`${tag} ✅ token有效`);

  // 拉取云电脑列表（主账号 + 子账号已分配）
  const all = [];
  for (const fetcher of [api.cloudList, api.subCloudList]) {
    let page = 1;
    while (true) {
      const r = await fetcher(acc, page);
      if (r.code !== 2000 || !r.data || !r.data.list || r.data.list.length === 0) break;
      all.push(...r.data.list);
      if (all.length >= (r.data.total || 0) || page >= 10) break;
      page += 1;
      await ctx.sleep(500);
    }
  }
  if (all.length === 0) {
    ctx.log(`${tag} ⚠️ 未发现任何云电脑`);
    return;
  }

  // 设备筛选（skip 名单优先）：devices/onlyDevices 填写时只开机命中的，留空=全部
  const skipIds = new Set([
    ...(Array.isArray(acc.skipDevices) ? acc.skipDevices.map(Number) : []),
    ...cfg.skipDevices,
  ]);
  const filterIds = Array.isArray(acc.devices) && acc.devices.length
    ? acc.devices.map(Number)
    : cfg.onlyDevices;
  const targets = all.filter((it) => {
    if (skipIds.has(it.userServiceId)) return false;
    if (!filterIds.length) return true;
    return filterIds.includes(it.userServiceId);
  });
  if (targets.length === 0) {
    ctx.log(`${tag} ⚠️ 无匹配设备（名下: ${all.map((i) => i.userServiceId).join(', ')}）`);
    return;
  }

  for (const item of targets) {
    await ctx.sleep(cfg.interval);
    const id = item.userServiceId;
    const name = `${item.skuName || '云电脑'}(#${id})`;
    const vmState = item.vmStatus === 1 ? '运行中' : item.vmStatus === 2 ? '已关机' : item.vmStatus === 3 ? '休眠中' : `状态${item.vmStatus}`;

    const fa = await api.firmAuth(acc, id);
    const firm = fa.data && typeof fa.data === 'object' ? fa.data : {};
    if (fa.code === 2000 && firm.vmId) {
      ctx.log(`${tag} 🖥️ ${name} [${vmState}] 开机凭证获取 ✅`);
      jobs.push({ acc, id, name, tag, vmStatus: item.vmStatus, firm });
    } else if (fa.code === 2000) {
      ctx.log(`${tag} 🖥️ ${name} [${vmState}] 凭证响应缺 vmId ⚠️ keys=${Object.keys(firm).join(',')}`, true);
    } else {
      ctx.log(`${tag} 🖥️ ${name} [${vmState}] 凭证请求 ⚠️ code=${fa.code} msg=${fa.msg || ''}`);
    }
  }
}

// ==================== 模块导出 ====================
module.exports = {
  name: '云电脑',
  enabled(ctx) {
    const cfg = parseConfig(ctx);
    if (!cfg) {
      ctx.log('未配置账号（IMMORTAL_CONFIG.accounts / cloudPC.accounts 为空），跳过');
      return false;
    }
    const sec = ctx.raw.cloudPC && typeof ctx.raw.cloudPC === 'object' ? ctx.raw.cloudPC : ctx.raw;
    if (sec.enable === false || sec.enablePC === false) {
      ctx.log('配置中已禁用（enable/enablePC=false），跳过');
      return false;
    }
    return true;
  },
  async run(ctx) {
    const cfg = parseConfig(ctx);
    if (!cfg) {
      ctx.log('未配置账号（IMMORTAL_CONFIG.accounts / cloudPC.accounts 为空），无法运行');
      return false;
    }
    ctx.log(`${cfg.accounts.length} 个账号, CAG开机=${cfg.open}, 心跳保持=${cfg.pcHoldMinutes > 0 ? cfg.pcHoldMinutes + 'min' : '单次'}, 过滤=${cfg.onlyDevices.length ? cfg.onlyDevices.join(',') : '全部'}, CAG等待上限=${cfg.bootWait}s`);

    // 阶段1：全部账号逐台取开机凭证（快速，数秒/台）
    const jobs = [];
    for (let i = 0; i < cfg.accounts.length; i++) {
      try {
        await runAccount(ctx, cfg, cfg.accounts[i], i, jobs);
      } catch (e) {
        ctx.log(`账号${i + 1} 异常: ${e.message}`);
      }
      if (i < cfg.accounts.length - 1) await ctx.sleep(2000);
    }
    if (!jobs.length) {
      ctx.log('无待处理设备，结束');
      return false;
    }

    // 阶段2：CAG 开机串行下发（机器间留 interval），心跳保持与开机并发执行
    // —— 时序对齐旧版：连接动作与心跳循环并行，避免"先 hold 完再开机"把机器晾在一边
    const stats = { ok: 0, fail: 0, skip: 0, holdOk: 0, holdFail: 0 };
    const bootPs = [];
    if (cfg.open) {
      for (const job of jobs) {
        bootPs.push(
          bootMachine(ctx, cfg, job).then((r) => {
            if (r === 'ok') stats.ok++;
            else if (r === 'fail') stats.fail++;
            else stats.skip++;
          })
        );
        await ctx.sleep(cfg.interval);
      }
    } else {
      ctx.log('配置 open=false，跳过开机，仅保持会话');
    }

    // 会话保持：全部机器并发（对齐参考实现 holdPs = jobs.map(holdLoop)），
    // 开机与心跳并发执行 —— 避免"先 hold 完再开机"或"逐台串行 hold"把后面的机器晾在一边
    const holdPs = jobs.map((job) =>
      processHold(ctx, cfg, job)
        .then((ok) => {
          if (ok) stats.holdOk++;
          else stats.holdFail++;
        })
        .catch((e) => {
          stats.holdFail++;
          ctx.log(`${job.tag} ${job.name} 会话保持异常: ${e.message}`);
        })
    );
    await Promise.allSettled([...bootPs, ...holdPs]);

    ctx.log(`✅ 本轮结束：CAG开机 成功=${stats.ok} 失败=${stats.fail} 跳过=${stats.skip}；会话保持 完成=${stats.holdOk} 异常=${stats.holdFail}`);
    if (stats.fail > 0 || stats.holdFail > 0) return false;
  },
};
