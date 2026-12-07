/**
 * 模块「cloudPC」的配置卡片
 * ================================================================
 * config-builder.html 扫描到这个文件后，把它渲染成移动云电脑的配置表单。
 * 多账号（token + 用户ID + 备注 + 账号级开关机名单）用声明字段表达不了，按 README 的
 * 「给模块写一张配置卡片」用 custom 自己渲染：render() 建表单、read() 校验并取值、
 * fill() 导入旧配置。写法参照同仓库 phone 卡片。
 *
 * 生成的配置段（写入 IMMORTAL_CONFIG 的 "cloudPC" 字段）：
 *   {
 *     "accounts":    [{ "token": "...", "userId": "21080001", "remark": "主号",
 *                      "devices": [32980001], "skipDevices": [32980002] }, ...], // 必填，token
 *     "open":          true,   // 是否执行 CAG 开机流程（默认 true；关闭=只做会话保持/心跳）
 *     "pcHoldMinutes": 5,      // 开机后心跳保持分钟数（每30s心跳+设备上报；默认 5；0=只发单次心跳）
 *     "bootWait":      180,    // CAG 开机轮询等待上限秒（默认 180）
 *     "interval":      1000,   // 模块内请求间隔毫秒（默认 1000）
 *     "onlyDevices":   [32980001], // 全局开机名单（账号级 devices 优先；留空=全部）
 *     "skipDevices":   [32980002], // 全局跳过名单（与账号级取并集，优先于一切名单）
 *     "forceBoot":     false,  // true=对运行中机器也执行 CAG 开机流程（默认关）
 *     "wireLog":       true    // CAG 报文级明细（仅 logMode=full 时输出；默认开）
 *   }
 * 注意：enable 由生成器的「模块启停」卡片管理，这里不涉及。
 * token 获取：抓包请求头 X-SOHO-SohoToken，或 PC 端 %APPDATA%\CMCC-JTYDN\config.json 的 sohoToken。
 * 卡片代码在生成器的全局作用域里执行（new Function 注入 ImmortalCard），
 * 只用浏览器原生 DOM API，不依赖生成器内部助手。
 */
ImmortalCard.define({
  name: 'cloudPC',
  title: '移动云电脑',
  desc: '开机（CAG 五步 CSAP 真开机）+ 会话保持（30s 心跳 + 设备上报，防回收核心）双功能。' +
    '至少添加一个账号：抓包请求头 X-SOHO-SohoToken，或 PC 端 %APPDATA%\\CMCC-JTYDN\\config.json 的 sohoToken。' +
    '深信服 SCG 底座机器只做会话保持，不开机。',

  custom: {
    // 与 read/fill 共享的表单引用（render 时创建）
    // 声明在外层保证三个函数看到同一份状态；render 之前被调用时按 null 兜底
    ...(function () {
      const refs = {
        rowsBox: null, apiChanged: null,
        chkOpen: null, inpHoldMinutes: null, inpBootWait: null, inpInterval: null,
        chkForce: null, chkWire: null, inpOnly: null, inpSkip: null,
      };

      // 建一个 label.field 结构（复用生成器样式）：标题 + 控件 + 帮助文字
      function field(labelText, control, helpText) {
        const label = document.createElement('label');
        label.className = 'field';
        const k = document.createElement('span');
        k.className = 'k';
        k.textContent = labelText;
        label.appendChild(k);
        label.appendChild(control);
        if (helpText) {
          const hint = document.createElement('span');
          hint.className = 'hint';
          hint.textContent = helpText;
          label.appendChild(hint);
        }
        return label;
      }

      function makeText(placeholder) {
        const i = document.createElement('input');
        i.type = 'text';
        i.autocomplete = 'off';
        i.placeholder = placeholder || '';
        return i;
      }

      function makeCheck(checked) {
        const c = document.createElement('input');
        c.type = 'checkbox';
        c.checked = !!checked;
        c.addEventListener('change', () => refs.apiChanged && refs.apiChanged());
        return c;
      }

      // 解析逗号/空格分隔的数字 ID 列表（userServiceId）；空串 = 不写入
      function parseNumList(text) {
        const s = String(text || '').trim();
        if (!s) return { list: null };
        if (!/^[\d\s,，、]+$/.test(s)) return { error: s };
        const list = s.split(/[\s,，、]+/).filter(Boolean).map(Number);
        for (const n of list) {
          if (!Number.isInteger(n) || n < 0) return { error: s };
        }
        return { list };
      }

      // 添加一个账号行：token 多行输入 + 用户ID/备注 + 开机名单/跳过名单 + 删除
      function addRow(tokenVal, userIdVal, remarkVal, devicesVal, skipVal) {
        const row = document.createElement('div');
        row.style.cssText = 'border:1px solid rgba(127,127,127,.35);border-radius:6px;padding:8px 10px;margin-bottom:8px;';
        const ta = document.createElement('textarea');
        ta.rows = 2;
        ta.spellcheck = false;
        ta.placeholder = '粘贴 sohoToken（抓包请求头 X-SOHO-SohoToken，或 PC 端 config.json 的 sohoToken）';
        ta.style.cssText = 'width:100%;box-sizing:border-box;';
        ta.value = String(tokenVal || '');
        const line1 = document.createElement('div');
        line1.style.cssText = 'display:flex;gap:8px;margin-top:6px;';
        const uid = makeText('用户ID userId（可选，如 21080001）');
        uid.style.flex = '1';
        uid.value = String(userIdVal || '');
        const remark = makeText('备注（可选，如：主号）');
        remark.style.flex = '1';
        remark.value = String(remarkVal || '');
        line1.appendChild(uid);
        line1.appendChild(remark);
        const line2 = document.createElement('div');
        line2.style.cssText = 'display:flex;gap:8px;margin-top:6px;';
        const devices = makeText('开机名单 userServiceId，逗号分隔（可选，留空=全部）');
        devices.style.flex = '1';
        devices.value = Array.isArray(devicesVal) ? devicesVal.join(', ') : String(devicesVal || '');
        const skip = makeText('跳过名单（可选，优先于一切名单）');
        skip.style.flex = '1';
        skip.value = Array.isArray(skipVal) ? skipVal.join(', ') : String(skipVal || '');
        const del = document.createElement('button');
        del.type = 'button';
        del.textContent = '删除';
        del.addEventListener('click', () => {
          row.remove();
          refs.apiChanged();
        });
        line2.appendChild(devices);
        line2.appendChild(skip);
        line2.appendChild(del);
        row.appendChild(ta);
        row.appendChild(line1);
        row.appendChild(line2);
        refs.rowsBox.appendChild(row);
        // 事件统一在这里挂：内容变化 → 通知生成器重新取值/刷新输出
        ta.addEventListener('input', () => refs.apiChanged());
        uid.addEventListener('input', () => refs.apiChanged());
        remark.addEventListener('input', () => refs.apiChanged());
        devices.addEventListener('input', () => refs.apiChanged());
        skip.addEventListener('input', () => refs.apiChanged());
        return row;
      }

      return {
        render(body, api) {
          refs.apiChanged = () => api.changed();
          body.innerHTML = '';

          // ---- 全局参数区 ----
          const grid = document.createElement('div');
          grid.className = 'grid';
          refs.chkOpen = makeCheck(true);
          refs.inpHoldMinutes = makeText('5');
          refs.inpHoldMinutes.addEventListener('input', () => api.changed());
          refs.inpBootWait = makeText('180');
          refs.inpBootWait.addEventListener('input', () => api.changed());
          refs.inpInterval = makeText('1000');
          refs.inpInterval.addEventListener('input', () => api.changed());
          refs.chkForce = makeCheck(false);
          refs.chkWire = makeCheck(true);
          refs.inpOnly = makeText('userServiceId，逗号分隔（可选）');
          refs.inpOnly.addEventListener('input', () => api.changed());
          refs.inpSkip = makeText('userServiceId，逗号分隔（可选）');
          refs.inpSkip.addEventListener('input', () => api.changed());

          grid.appendChild(field('执行 CAG 开机', refs.chkOpen, '关闭则只做会话保持/心跳，不发开机请求（open）'));
          grid.appendChild(field('心跳保持（分钟）', refs.inpHoldMinutes, '开机后每30秒心跳+设备上报持续该时长，默认 5；0=只发单次心跳（心跳流停止约1小时后服务端会自动关机，防回收勿长期为0）'));
          grid.appendChild(field('开机轮询上限（秒）', refs.inpBootWait, 'CAG 开机等待桌面就绪的上限，默认 180'));
          grid.appendChild(field('请求间隔（毫秒）', refs.inpInterval, '接口调用之间的间隔，默认 1000'));
          grid.appendChild(field('对运行中的机器也开机', refs.chkForce, '默认只对非运行状态的机器执行开机流程（forceBoot）'));
          grid.appendChild(field('CAG 报文级明细', refs.chkWire, '开机五步链的报文日志，仅 logMode=full 时输出（wireLog）'));
          grid.appendChild(field('全局开机名单', refs.inpOnly, '留空=全部机器；账号级 devices 优先于这里（onlyDevices）'));
          grid.appendChild(field('全局跳过名单', refs.inpSkip, '与账号级 skipDevices 取并集，优先于一切名单（skipDevices）'));
          body.appendChild(grid);

          // ---- 账号区 ----
          const head = document.createElement('div');
          head.style.cssText = 'margin:12px 0 6px;font-weight:600;';
          head.textContent = '账号列表（accounts）';
          body.appendChild(head);

          refs.rowsBox = document.createElement('div');
          body.appendChild(refs.rowsBox);

          const add = document.createElement('button');
          add.type = 'button';
          add.textContent = '＋ 添加账号';
          add.addEventListener('click', () => {
            addRow('', '', undefined, undefined, undefined);
            api.changed();
          });
          body.appendChild(add);

          // 留一个空行引导填写；read() 会过滤全空的行
          addRow('', '', undefined, undefined, undefined);
        },

        read() {
          if (!refs.rowsBox) return { ok: true, value: {} };
          const value = {};
          const accounts = [];
          let n = 0;
          for (const row of Array.from(refs.rowsBox.children)) {
            const ta = row.querySelector('textarea');
            const inputs = row.querySelectorAll('input[type=text]');
            const token = String((ta && ta.value) || '').trim();
            const uid = String((inputs[0] && inputs[0].value) || '').trim();
            const memo = String((inputs[1] && inputs[1].value) || '').trim();
            const devRaw = String((inputs[2] && inputs[2].value) || '').trim();
            const skipRaw = String((inputs[3] && inputs[3].value) || '').trim();
            if (!token && !uid && !memo && !devRaw && !skipRaw) continue; // 全空行忽略
            n++;
            if (!token) return { ok: false, error: '账号 ' + n + '：没有填 sohoToken' };
            const acc = { token };
            if (uid) acc.userId = uid;
            if (memo) acc.remark = memo;
            if (devRaw) {
              const p = parseNumList(devRaw);
              if (p.error) return { ok: false, error: '账号 ' + n + '：开机名单只能是数字 userServiceId，用逗号或空格分隔（收到：' + p.error + '）' };
              acc.devices = p.list;
            }
            if (skipRaw) {
              const p = parseNumList(skipRaw);
              if (p.error) return { ok: false, error: '账号 ' + n + '：跳过名单只能是数字 userServiceId，用逗号或空格分隔（收到：' + p.error + '）' };
              acc.skipDevices = p.list;
            }
            accounts.push(acc);
          }
          if (accounts.length) value.accounts = accounts;
          value.open = !!(refs.chkOpen && refs.chkOpen.checked);
          if (refs.inpHoldMinutes && refs.inpHoldMinutes.value.trim() !== '') {
            const s = refs.inpHoldMinutes.value.trim();
            if (!/^\d+$/.test(s)) return { ok: false, error: '心跳保持分钟必须是非负整数（0=只发单次心跳）' };
            value.pcHoldMinutes = Number(s);
          }
          if (refs.inpBootWait && refs.inpBootWait.value.trim() !== '') {
            const s = refs.inpBootWait.value.trim();
            if (!/^\d+$/.test(s) || Number(s) < 1) return { ok: false, error: '开机轮询上限必须是正整数秒' };
            value.bootWait = Number(s);
          }
          if (refs.inpInterval && refs.inpInterval.value.trim() !== '') {
            const s = refs.inpInterval.value.trim();
            if (!/^\d+$/.test(s)) return { ok: false, error: '请求间隔必须是毫秒数（非负整数）' };
            value.interval = Number(s);
          }
          value.forceBoot = !!(refs.chkForce && refs.chkForce.checked);
          value.wireLog = !!(refs.chkWire && refs.chkWire.checked);
          if (refs.inpOnly && refs.inpOnly.value.trim() !== '') {
            const p = parseNumList(refs.inpOnly.value);
            if (p.error) return { ok: false, error: '全局开机名单只能是数字 userServiceId，用逗号或空格分隔（收到：' + p.error + '）' };
            value.onlyDevices = p.list;
          }
          if (refs.inpSkip && refs.inpSkip.value.trim() !== '') {
            const p = parseNumList(refs.inpSkip.value);
            if (p.error) return { ok: false, error: '全局跳过名单只能是数字 userServiceId，用逗号或空格分隔（收到：' + p.error + '）' };
            value.skipDevices = p.list;
          }
          return { ok: true, value };
        },

        fill(section) {
          const sec = section && typeof section === 'object' ? section : {};
          if (!refs.rowsBox) return;
          refs.rowsBox.innerHTML = '';
          const list = Array.isArray(sec.accounts) ? sec.accounts : [];
          for (const a of list) {
            if (a && typeof a === 'object') addRow(a.token, a.userId, a.remark, a.devices, a.skipDevices);
          }
          if (!list.length) addRow('', '', undefined, undefined, undefined);
          if (refs.chkOpen) refs.chkOpen.checked = sec.open !== false;
          if (refs.inpHoldMinutes) refs.inpHoldMinutes.value = sec.pcHoldMinutes === undefined || sec.pcHoldMinutes === null ? '' : String(sec.pcHoldMinutes);
          if (refs.inpBootWait) refs.inpBootWait.value = sec.bootWait === undefined || sec.bootWait === null ? '' : String(sec.bootWait);
          if (refs.inpInterval) refs.inpInterval.value = sec.interval === undefined || sec.interval === null ? '' : String(sec.interval);
          if (refs.chkForce) refs.chkForce.checked = sec.forceBoot === true;
          if (refs.chkWire) refs.chkWire.checked = sec.wireLog !== false;
          if (refs.inpOnly) refs.inpOnly.value = Array.isArray(sec.onlyDevices) ? sec.onlyDevices.join(', ') : '';
          if (refs.inpSkip) refs.inpSkip.value = Array.isArray(sec.skipDevices) ? sec.skipDevices.join(', ') : '';
        },
      };
    })(),
  },
});
