/**
 * 模块「phone」的配置卡片
 * ================================================================
 * config-builder.html 扫描到这个文件后，把它渲染成移动云手机的配置表单。
 * 多账号（nToken + 备注 + 账号级 holdSeconds）用声明字段表达不了，按 README 的
 * 「给模块写一张配置卡片」用 custom 自己渲染：render() 建表单、read() 校验并取值、
 * fill() 导入旧配置。
 *
 * 生成的配置段（写入 IMMORTAL_CONFIG 的 "phone" 字段）：
 *   {
 *     "accounts":      [{ "nToken": "...", "remark": "手机主号", "holdSeconds": 120 }, ...], // 必填，nToken
 *     "holdSeconds":   120,   // 可选，模拟串流在线秒数（0=只开机不挂连接），默认 120，账号级可覆盖
 *     "phoneInterval": 360,   // 可选，保活间隔分钟（默认 360=6小时，按账号节流；0=每次运行都保活）
 *     "interval":      1000   // 可选，模块内请求间隔毫秒（默认 1000）
 *   }
 * 注意：enable 由生成器的「模块启停」卡片管理，这里不涉及。
 * 卡片代码在生成器的全局作用域里执行（new Function 注入 ImmortalCard），
 * 只用浏览器原生 DOM API，不依赖生成器内部助手。
 */
ImmortalCard.define({
  name: 'phone',
  title: '移动云手机',
  desc: '用 nToken 重放云手机 H5 前端接口保活（设备列表 → 串流授权 → 开机 → Socket.IO 会话保持）。' +
    '至少添加一个账号：登录 https://cloudphoneh5.buy.139.com/ → F12 → Application → ' +
    'Local Storage → 复制 nToken 的值。',

  custom: {
    // 与 read/fill 共享的表单引用（render 时创建）
    // 声明在外层保证三个函数看到同一份状态；render 之前被调用时按 null 兜底
    ...(function () {
      const refs = { rowsBox: null, inpHoldSeconds: null, inpPhoneInterval: null, inpInterval: null };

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

      // 添加一个账号行：nToken 多行输入 + 备注 + 账号级串流秒数 + 删除
      function addRow(nTokenVal, remarkVal, holdVal) {
        const row = document.createElement('div');
        row.style.cssText = 'border:1px solid rgba(127,127,127,.35);border-radius:6px;padding:8px 10px;margin-bottom:8px;';
        const ta = document.createElement('textarea');
        ta.rows = 2;
        ta.spellcheck = false;
        ta.placeholder = '粘贴 nToken（登录后从 Local Storage 复制）';
        ta.style.cssText = 'width:100%;box-sizing:border-box;';
        ta.value = String(nTokenVal || '');
        const line = document.createElement('div');
        line.style.cssText = 'display:flex;gap:8px;margin-top:6px;';
        const remark = makeText('备注（可选，如：手机主号）');
        remark.style.flex = '1';
        remark.value = String(remarkVal || '');
        const hold = makeText('串流秒数（可选）');
        hold.style.flex = '0 0 140px';
        hold.value = holdVal === undefined || holdVal === null ? '' : String(holdVal);
        const del = document.createElement('button');
        del.type = 'button';
        del.textContent = '删除';
        del.addEventListener('click', () => {
          row.remove();
          refs.apiChanged();
        });
        line.appendChild(remark);
        line.appendChild(hold);
        line.appendChild(del);
        row.appendChild(ta);
        row.appendChild(line);
        refs.rowsBox.appendChild(row);
        // 事件统一在这里挂：内容变化 → 通知生成器重新取值/刷新输出
        ta.addEventListener('input', () => refs.apiChanged());
        remark.addEventListener('input', () => refs.apiChanged());
        hold.addEventListener('input', () => refs.apiChanged());
        return row;
      }

      return {
        render(body, api) {
          refs.apiChanged = () => api.changed();
          body.innerHTML = '';

          // ---- 全局参数区 ----
          const grid = document.createElement('div');
          grid.className = 'grid';
          refs.inpHoldSeconds = makeText('120');
          refs.inpHoldSeconds.addEventListener('input', () => api.changed());
          refs.inpPhoneInterval = makeText('360');
          refs.inpPhoneInterval.addEventListener('input', () => api.changed());
          refs.inpInterval = makeText('1000');
          refs.inpInterval.addEventListener('input', () => api.changed());

          grid.appendChild(field('默认串流在线秒数', refs.inpHoldSeconds, '模拟真实串流在线的时长，默认 120；0=只开机不挂连接；账号级可覆盖'));
          grid.appendChild(field('保活间隔（分钟）', refs.inpPhoneInterval, '按账号节流：距上次成功不足该间隔则跳过，默认 360（=6小时）；0=每次运行都保活'));
          grid.appendChild(field('请求间隔（毫秒）', refs.inpInterval, '接口调用之间的间隔，默认 1000'));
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
            addRow('', '', undefined);
            api.changed();
          });
          body.appendChild(add);

          // 留一个空行引导填写；read() 会过滤全空的行
          addRow('', '', undefined);
        },

        read() {
          if (!refs.rowsBox) return { ok: true, value: {} };
          const value = {};
          const accounts = [];
          let n = 0;
          for (const row of Array.from(refs.rowsBox.children)) {
            const ta = row.querySelector('textarea');
            const inputs = row.querySelectorAll('input[type=text]');
            const nToken = String((ta && ta.value) || '').trim();
            const memo = String((inputs[0] && inputs[0].value) || '').trim();
            const holdRaw = String((inputs[1] && inputs[1].value) || '').trim();
            if (!nToken && !memo && !holdRaw) continue; // 全空行忽略
            n++;
            if (!nToken) return { ok: false, error: '账号 ' + n + '：没有填 nToken' };
            const acc = { nToken };
            if (memo) acc.remark = memo;
            if (holdRaw !== '') {
              if (!/^\d+$/.test(holdRaw)) {
                return { ok: false, error: '账号 ' + n + '：串流在线秒数必须是非负整数（0=只开机不挂连接）' };
              }
              acc.holdSeconds = Number(holdRaw);
            }
            accounts.push(acc);
          }
          if (accounts.length) value.accounts = accounts;
          if (refs.inpHoldSeconds && refs.inpHoldSeconds.value.trim() !== '') {
            const s = refs.inpHoldSeconds.value.trim();
            if (!/^\d+$/.test(s)) return { ok: false, error: '默认串流在线秒数必须是非负整数' };
            value.holdSeconds = Number(s);
          }
          if (refs.inpPhoneInterval && refs.inpPhoneInterval.value.trim() !== '') {
            const s = refs.inpPhoneInterval.value.trim();
            if (!/^\d+$/.test(s)) return { ok: false, error: '保活间隔必须是分钟数（非负整数，0=每次运行都保活）' };
            value.phoneInterval = Number(s);
          }
          if (refs.inpInterval && refs.inpInterval.value.trim() !== '') {
            const s = refs.inpInterval.value.trim();
            if (!/^\d+$/.test(s)) return { ok: false, error: '请求间隔必须是毫秒数（非负整数）' };
            value.interval = Number(s);
          }
          return { ok: true, value };
        },

        fill(section) {
          const sec = section && typeof section === 'object' ? section : {};
          if (!refs.rowsBox) return;
          refs.rowsBox.innerHTML = '';
          const list = Array.isArray(sec.accounts) ? sec.accounts : [];
          for (const a of list) {
            if (a && typeof a === 'object') addRow(a.nToken, a.remark, a.holdSeconds);
          }
          if (!list.length) addRow('', '', undefined);
          if (refs.inpHoldSeconds) refs.inpHoldSeconds.value = sec.holdSeconds === undefined || sec.holdSeconds === null ? '' : String(sec.holdSeconds);
          if (refs.inpPhoneInterval) refs.inpPhoneInterval.value = sec.phoneInterval === undefined || sec.phoneInterval === null ? '' : String(sec.phoneInterval);
          if (refs.inpInterval) refs.inpInterval.value = sec.interval === undefined || sec.interval === null ? '' : String(sec.interval);
        },
      };
    })(),
  },
});
