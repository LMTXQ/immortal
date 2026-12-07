'use strict';
/**
 * 示例模块：定时访问一组 URL（HTTP 保活 / 探活）
 * ================================================================
 * 这是写模块的最小完整示例，照着改即可：
 *   1. 配置从 ctx.raw.<文件夹名> 里读（这里的文件夹名是 example）
 *   2. enabled(ctx) 返回 false 时本轮跳过，原因自己打印
 *   3. intervalHours（数字或函数）声明模块级最小间隔，>0 时由框架按间隔节流
 *   4. run(ctx) 是主流程；return false 表示本次不算成功（不记录成功时间）
 *
 * 配置示例（放进 IMMORTAL_CONFIG）：
 *   "example": {
 *     "enable": true,
 *     "urls": ["https://example.com", "https://example.org"],
 *     "intervalHours": 0,          // 0 = 每次运行都跑
 *     "timeoutMs": 10000           // 单个请求超时毫秒（默认 10000）
 *   }
 */
const http = require('http');
const https = require('https');

// 只取状态码，不读响应体
function fetchStatus(url, timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(url);
    } catch (_) {
      return resolve({ err: 'URL 无效' });
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return resolve({ err: '仅支持 http / https' });
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.get(u, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve({ status: res.statusCode });
    });
    req.on('timeout', () => req.destroy(new Error('超时')));
    req.on('error', (e) => resolve({ err: e.message }));
  });
}

module.exports = {
  name: '示例',
  enabled(ctx) {
    const sec = (ctx.raw && ctx.raw.example) || {};
    if (sec.enable === false) {
      ctx.log('配置中已禁用（example.enable=false），跳过');
      return false;
    }
    if (!Array.isArray(sec.urls) || !sec.urls.length) {
      ctx.log('未配置 example.urls，跳过');
      return false;
    }
    return true;
  },
  intervalHours(ctx) {
    const sec = (ctx.raw && ctx.raw.example) || {};
    return Number(sec.intervalHours) || 0;
  },
  async run(ctx) {
    const sec = (ctx.raw && ctx.raw.example) || {};
    const timeoutMs = Number(sec.timeoutMs) || 10000;
    let okCount = 0;
    for (const url of sec.urls) {
      const r = await fetchStatus(String(url), timeoutMs);
      const good = r.status >= 200 && r.status < 400;
      if (good) okCount++;
      ctx.log(`${url} ${good ? '✅' : '❌'} ${r.status ? `HTTP ${r.status}` : r.err}`);
      await ctx.sleep(500);
    }
    if (okCount === 0) return false; // 全部失败：本次不算成功
  },
};
