/**
 * 模块「miao」的配置卡片
 * ================================================================
 * 生成器扫描到本文件后渲染成喵喵内网穿透的配置表单。
 * 多账号（账号 + 密码 + 备注）用声明字段表达不了，按 README 的「给模块写一张配置卡片」
 * 用 custom 自己渲染：render() 建表单、read() 校验并取值、fill() 导入旧配置。
 *
 * 生成的配置段（写入 IMMORTAL_CONFIG 的 "miao" 字段）：
 *   {
 *     "accounts":    [{ "username": "your_account", "password": "...", "remark": "主号" }, ...], // 必填
 *     "schedule":    "daily", // 可选，执行频率："daily"=每日执行（默认）/ "every"=每次执行
 *     "interval":    1000,    // 可选，多账号之间的间隔毫秒（默认 1000）
 *     "expireRemind": {       // 可选，签到成功后检查到期并汇总发一条 QQ 消息
 *       "enable": true,
 *       "days": 7,
 *       "qqbot": { "appid": "...", "secret": "...", "targets": ["群openid"] }
 *     }
 *   }
 * 注意：enable 由生成器的「模块启停」卡片管理，这里不涉及。
 */
ImmortalCard.define({
  name: 'miao',
  title: '喵喵内网穿透',
  desc: '模拟登录面板并签到，输出签到结果。支持多账号，账号间按间隔串行执行。',

  custom: {
    ...(function () {
      const refs = {
        rowsBox: null,
        selSchedule: null,
        inpInterval: null,
        chkRemind: null,
        inpDays: null,
        inpAppid: null,
        inpSecret: null,
        txtTargets: null,
      };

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

      function makeSelect(options, placeholder) {
        const s = document.createElement('select');
        const def = document.createElement('option');
        def.value = '';
        def.textContent = placeholder;
        s.appendChild(def);
        for (const o of options) {
          const opt = document.createElement('option');
          opt.value = o.value;
          opt.textContent = o.label;
          s.appendChild(opt);
        }
        return s;
      }

      function addRow(usernameVal, passwordVal, remarkVal) {
        const row = document.createElement('div');
        row.style.cssText = 'border:1px solid rgba(127,127,127,.35);border-radius:6px;padding:8px 10px;margin-bottom:8px;';
        const line = document.createElement('div');
        line.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';
        const username = makeText('账号');
        username.style.flex = '1 1 160px';
        username.value = String(usernameVal || '');
        const password = document.createElement('input');
        password.type = 'password';
        password.autocomplete = 'new-password';
        password.placeholder = '密码';
        password.style.cssText = 'flex:1 1 140px;';
        password.value = String(passwordVal || '');
        const remark = makeText('备注（可选，如：主号）');
        remark.style.flex = '1 1 120px';
        remark.value = String(remarkVal || '');
        const del = document.createElement('button');
        del.type = 'button';
        del.textContent = '删除';
        del.addEventListener('click', () => {
          row.remove();
          refs.apiChanged();
        });
        line.appendChild(username);
        line.appendChild(password);
        line.appendChild(remark);
        line.appendChild(del);
        row.appendChild(line);
        refs.rowsBox.appendChild(row);
        username.addEventListener('input', () => refs.apiChanged());
        password.addEventListener('input', () => refs.apiChanged());
        remark.addEventListener('input', () => refs.apiChanged());
        return row;
      }

      return {
        render(body, api) {
          refs.apiChanged = () => api.changed();
          body.innerHTML = '';

          const grid = document.createElement('div');
          grid.className = 'grid';
          refs.selSchedule = makeSelect(
            [
              { value: 'daily', label: '每日执行（默认）' },
              { value: 'every', label: '每次执行' },
            ],
            '默认值：每日执行'
          );
          refs.selSchedule.addEventListener('change', () => api.changed());
          refs.inpInterval = makeText('1000');
          refs.inpInterval.addEventListener('input', () => api.changed());
          grid.appendChild(field('执行频率', refs.selSchedule, '每日执行：每个账号当天成功签到后跳过，失败（含网络波动）下次项目运行继续重试；每次执行：项目每次运行都签到'));
          grid.appendChild(field('多账号间隔（毫秒）', refs.inpInterval, '账号依次执行时的间隔，默认 1000。单账号无需配置'));
          body.appendChild(grid);

          // 到期提醒（可选）
          const remindHead = document.createElement('div');
          remindHead.style.cssText = 'margin:12px 0 6px;font-weight:600;';
          remindHead.textContent = '到期提醒（可选）';
          body.appendChild(remindHead);

          const chkWrap = document.createElement('label');
          chkWrap.className = 'field';
          chkWrap.style.cssText = 'flex-direction:row;align-items:center;gap:8px;';
          refs.chkRemind = document.createElement('input');
          refs.chkRemind.type = 'checkbox';
          refs.chkRemind.addEventListener('change', () => api.changed());
          const chkText = document.createElement('span');
          chkText.textContent = '签到成功后检查隧道与节点到期时间，低于阈值时汇总发一条 QQ 消息';
          chkWrap.appendChild(refs.chkRemind);
          chkWrap.appendChild(chkText);
          body.appendChild(chkWrap);

          const remindGrid = document.createElement('div');
          remindGrid.className = 'grid';
          refs.inpDays = makeText('7');
          refs.inpDays.addEventListener('input', () => api.changed());
          refs.inpAppid = makeText('QQ 机器人 AppID');
          refs.inpAppid.addEventListener('input', () => api.changed());
          refs.inpSecret = makeText('QQ 机器人 Secret');
          refs.inpSecret.addEventListener('input', () => api.changed());
          remindGrid.appendChild(field('提醒阈值（天）', refs.inpDays, '剩余天数小于该值时提醒，默认 7'));
          remindGrid.appendChild(field('AppID', refs.inpAppid, 'QQ 官方机器人 AppID'));
          remindGrid.appendChild(field('Secret', refs.inpSecret, 'QQ 官方机器人 AppSecret'));
          body.appendChild(remindGrid);

          refs.txtTargets = document.createElement('textarea');
          refs.txtTargets.rows = 2;
          refs.txtTargets.placeholder = '群 openid，一行一个';
          refs.txtTargets.style.cssText = 'width:100%;resize:vertical;';
          refs.txtTargets.addEventListener('input', () => api.changed());
          body.appendChild(field('群 openid（targets）', refs.txtTargets, '每行一个群 openid；所有账号的到期项汇总成一条消息发到这些群'));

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
            addRow('', '', '');
            api.changed();
          });
          body.appendChild(add);

          addRow('', '', '');
        },

        read() {
          if (!refs.rowsBox) return { ok: true, value: {} };
          const value = {};
          const accounts = [];
          let n = 0;
          for (const row of Array.from(refs.rowsBox.children)) {
            const inputs = row.querySelectorAll('input');
            const username = String((inputs[0] && inputs[0].value) || '').trim();
            const password = String((inputs[1] && inputs[1].value) || '');
            const memo = String((inputs[2] && inputs[2].value) || '').trim();
            if (!username && !password && !memo) continue;
            n++;
            if (!username) return { ok: false, error: '账号 ' + n + '：没填账号' };
            if (!password) return { ok: false, error: '账号 ' + n + '：没填密码' };
            const acc = { username, password };
            if (memo) acc.remark = memo;
            accounts.push(acc);
          }
          if (accounts.length) value.accounts = accounts;
          if (refs.selSchedule && refs.selSchedule.value) value.schedule = refs.selSchedule.value;
          if (refs.inpInterval && refs.inpInterval.value.trim() !== '') {
            const s = refs.inpInterval.value.trim();
            if (!/^\d+$/.test(s)) return { ok: false, error: '多账号间隔必须是毫秒数（非负整数）' };
            value.interval = Number(s);
          }

          if (refs.chkRemind && refs.chkRemind.checked) {
            const daysStr = refs.inpDays ? refs.inpDays.value.trim() : '';
            if (daysStr !== '' && !/^\d+$/.test(daysStr)) {
              return { ok: false, error: '到期提醒阈值必须是非负整数（天）' };
            }
            const appid = refs.inpAppid ? refs.inpAppid.value.trim() : '';
            const secret = refs.inpSecret ? refs.inpSecret.value.trim() : '';
            const targets = (refs.txtTargets ? refs.txtTargets.value : '')
              .split(/\r?\n/)
              .map((t) => t.trim())
              .filter(Boolean);
            if (!appid) return { ok: false, error: '已开启到期提醒：缺少 QQ 机器人 AppID' };
            if (!secret) return { ok: false, error: '已开启到期提醒：缺少 QQ 机器人 Secret' };
            if (!targets.length) return { ok: false, error: '已开启到期提醒：缺少群 openid（至少一个）' };
            const er = { enable: true, qqbot: { appid, secret, targets } };
            if (daysStr !== '') er.days = Number(daysStr);
            value.expireRemind = er;
          }
          return { ok: true, value };
        },

        fill(section) {
          const sec = section && typeof section === 'object' ? section : {};
          if (!refs.rowsBox) return;
          refs.rowsBox.innerHTML = '';
          const list = Array.isArray(sec.accounts) ? sec.accounts : [];
          for (const a of list) {
            if (a && typeof a === 'object') addRow(a.username, a.password, a.remark);
          }
          if (!list.length) addRow('', '', '');
          if (refs.selSchedule) refs.selSchedule.value = sec.schedule === 'every' ? 'every' : sec.schedule === 'daily' ? 'daily' : '';
          if (refs.inpInterval) refs.inpInterval.value = sec.interval === undefined || sec.interval === null ? '' : String(sec.interval);

          const er = sec.expireRemind && typeof sec.expireRemind === 'object' ? sec.expireRemind : {};
          const q = er.qqbot && typeof er.qqbot === 'object' ? er.qqbot : {};
          const enabled = er.enable === true || (er.enable === undefined && (q.appid || q.secret || (Array.isArray(q.targets) && q.targets.length)));
          if (refs.chkRemind) refs.chkRemind.checked = !!enabled;
          if (refs.inpDays) refs.inpDays.value = er.days === undefined || er.days === null ? '' : String(er.days);
          if (refs.inpAppid) refs.inpAppid.value = q.appid === undefined || q.appid === null ? '' : String(q.appid);
          if (refs.inpSecret) refs.inpSecret.value = q.secret === undefined || q.secret === null ? '' : String(q.secret);
          if (refs.txtTargets) {
            refs.txtTargets.value = (Array.isArray(q.targets) ? q.targets : []).map((t) => String(t || '')).filter(Boolean).join('\n');
          }
        },
      };
    })(),
  },
});
