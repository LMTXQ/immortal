/**
 * QQ 官方机器人发送
 * ================================================================
 * 职责：把一段文本发到 QQ 群（AppID+Secret 换 token → /v2/groups/{openid}/messages）。
 * 仅用 Node 标准库；token 缓存写到同目录 .qqbot_token.json，按 appid 分组，
 * 过期前 5 分钟自动刷新。
 *
 * 对外：
 *   getToken(appid, secret) -> Promise<string>
 *   sendGroup(groupOpenid, text, appid, secret) -> Promise<{ ok, msg }>
 */

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { URL } = require('url');

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const API_BASE = 'https://api.bot.qq.com';
const MSG_LIMIT = 1400; // 单条消息 UTF-8 字节上限（超出截断，不拆条）
const TOKEN_AHEAD = 5 * 60; // token 提前刷新余量（秒）
const TOKEN_TIMEOUT = 15000;
const SEND_TIMEOUT = 10000;
const TOKEN_FILE = path.join(__dirname, '.qqbot_token.json');

function postJson(url, payload, headers = {}, timeout = SEND_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const reqHeaders = {
      'Content-Type': 'application/json;charset=utf-8',
      'Content-Length': body.length,
      ...headers,
    };
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: 'POST',
        headers: reqHeaders,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let data = null;
          try {
            data = JSON.parse(text);
          } catch (_) {}
          resolve({ status: res.statusCode, data, text });
        });
      }
    );
    req.setTimeout(timeout, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    req.end(body);
  });
}

function truncateUtf8(text, limit) {
  const s = String(text);
  const raw = Buffer.from(s, 'utf8');
  if (raw.length <= limit) return s;
  let end = limit;
  while (end > 0 && (raw[end] & 0xc0) === 0x80) end--;
  return raw.subarray(0, end).toString('utf8') + '\n\n…（内容过长已截断）';
}

function plainify(text) {
  return String(text).replace(/\*\*([^*]+)\*\*/g, '$1');
}

function readTokenCache() {
  try {
    const j = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch (_) {
    return {};
  }
}

function writeTokenCache(cache) {
  try {
    const tmp = TOKEN_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cache));
    fs.renameSync(tmp, TOKEN_FILE);
  } catch (_) {}
}

async function getToken(appid, secret) {
  appid = String(appid || '').trim();
  secret = String(secret || '').trim();
  if (!appid || !secret) throw new Error('缺少 appid/secret');

  const cache = readTokenCache();
  const rec = cache[appid] && typeof cache[appid] === 'object' ? cache[appid] : {};
  if (rec.token && Number(rec.expires_at || 0) > Date.now() / 1000 + TOKEN_AHEAD) {
    return rec.token;
  }

  const { status, data, text } = await postJson(
    TOKEN_URL,
    { appId: appid, clientSecret: secret },
    {},
    TOKEN_TIMEOUT
  );
  const d = data || {};
  const token = String(d.access_token || '');
  if (!token) {
    throw new Error(`token 响应缺少 access_token（HTTP ${status}: ${String(text).slice(0, 120)}）`);
  }
  let ttl = parseInt(d.expires_in, 10);
  if (!Number.isFinite(ttl) || ttl <= 0) ttl = 7200;
  cache[appid] = { token, expires_at: Date.now() / 1000 + Math.min(ttl, 2 * 3600) };
  writeTokenCache(cache);
  return token;
}

async function postGroup(token, groupOpenid, payload) {
  const url = API_BASE + '/v2/groups/' + encodeURIComponent(groupOpenid) + '/messages';
  const { status, data } = await postJson(url, payload, { Authorization: 'QQBot ' + token });
  if (!data || typeof data !== 'object') return { ec: -1, msg: `HTTP ${status} 响应非JSON` };
  const ec = Number(data.err_code) || 0;
  return { ec, msg: String(data.message || '') };
}

async function sendGroup(groupOpenid, text, appid, secret) {
  groupOpenid = String(groupOpenid || '').trim();
  if (!groupOpenid) return { ok: false, msg: '缺少群 openid' };
  if (!String(appid || '').trim() || !String(secret || '').trim()) {
    return { ok: false, msg: '缺少 appid/secret' };
  }
  let token;
  try {
    token = await getToken(appid, secret);
  } catch (e) {
    return { ok: false, msg: 'token 获取失败: ' + e.message };
  }

  const md = truncateUtf8(text, MSG_LIMIT);
  const plain = truncateUtf8(plainify(text), MSG_LIMIT);
  const errs = [];

  try {
    const { ec, msg } = await postGroup(token, groupOpenid, { msg_type: 2, markdown: { content: md } });
    if (ec === 0) return { ok: true, msg: 'sent' };
    errs.push(`md: err_code=${ec} ${msg}`.trim());
  } catch (e) {
    errs.push('md: ' + String(e.message).slice(0, 60));
  }

  try {
    const { ec, msg } = await postGroup(token, groupOpenid, { msg_type: 0, content: plain });
    if (ec === 0) return { ok: true, msg: 'sent' };
    errs.push(`plain: err_code=${ec} ${msg}`.trim());
  } catch (e) {
    errs.push('plain: ' + String(e.message).slice(0, 60));
  }

  return { ok: false, msg: '发送失败：' + errs.join('; ').slice(0, 180) };
}

module.exports = { getToken, sendGroup };
