/**
 * 模块「teleai」的配置卡片
 * ================================================================
 * config-builder.html 扫描到这个文件后，把它渲染成 TeleAgent 星辰云电脑的配置表单。
 * 多账号（账号 + 密码 + 备注）用声明字段表达不了，按 README 的「给模块写一张配置卡片」
 * 用 custom 自己渲染：render() 建表单、read() 校验并取值、fill() 导入旧配置。
 *
 * 生成的配置段（写入 IMMORTAL_CONFIG 的 "teleai" 字段）：
 *   {
 *     "accounts":    [{ "username": "your_account", "password": "...", "remark": "主号" }, ...], // 必填
 *     "aiOperate":   true,         // 可选，false 关闭「AI 实操」，只调实例接口
 *     "aiAction":    "ListFiles",  // 可选，AI 实操动作（默认 ListFiles 只读列目录）
 *     "aiPattern":   "*",          // 可选，aiAction=SearchFiles 时的搜索模式
 *     "aiShowResult": false,       // 可选，true 时日志打印 action 响应片段（排错用）
 *     "interval":    1000          // 可选，多账号之间的间隔毫秒（默认 1000）
 *   }
 * token 由模块用账号密码自动登录获取并托管在 modules/teleai/.token_state.json，无需填 cookie。
 * 注意：enable 由生成器的「模块启停」卡片管理，这里不涉及。
 * 卡片代码在生成器的全局作用域里执行（new Function 注入 ImmortalCard），
 * 只用浏览器原生 DOM API，不依赖生成器内部助手。
 */
ImmortalCard.define({
  name: 'teleai',
  title: 'TeleAgent 星辰云电脑',
  desc: '用账号密码自动登录换取 token，为云电脑保活（start/heartbeat/connect/refresh + AI 实操）。' +
    '只需填账号和密码，token 自动获取、过期自动续期，无需手工复制 cookie。',

  custom: {
    // 与 read/fill 共享的表单引用（render 时创建）
    // 声明在外层保证三个函数看到同一份状态；render 之前被调用时按 null 兜底
    ...(function () {
      const refs = { rowsBox: null, selAiOperate: null, selAiAction: null, inpAiPattern: null, selAiShowResult: null, inpInterval: null };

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

      function makeText(placeholder) {
        const i = document.createElement('input');
        i.type = 'text';
        i.autocomplete = 'off';
        i.placeholder = placeholder || '';
        return i;
      }

      // 添加一个账号行：账号 + 密码 + 备注 + 删除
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
        // 事件统一在这里挂：内容变化 → 通知生成器重新取值/刷新输出
        username.addEventListener('input', () => refs.apiChanged());
        password.addEventListener('input', () => refs.apiChanged());
        remark.addEventListener('input', () => refs.apiChanged());
        return row;
      }

      return {
        render(body, api) {
          refs.apiChanged = () => api.changed();
          body.innerHTML = '';

          // ---- AI 实操参数区 ----
          const grid = document.createElement('div');
          grid.className = 'grid';
          refs.selAiOperate = makeSelect([{ value: 'true', label: '开启' }, { value: 'false', label: '关闭' }], '默认值：开启');
          refs.selAiOperate.addEventListener('change', () => api.changed());
          refs.selAiAction = makeSelect(
            [
              { value: 'ListFiles', label: 'ListFiles（列目录，只读）' },
              { value: 'SearchFiles', label: 'SearchFiles（搜索文件）' },
              { value: 'CreateDirectory', label: 'CreateDirectory（建目录）' },
              { value: 'CreateDelete', label: 'CreateDelete（建随机空文件夹再删，零残留）' },
            ],
            '默认值：ListFiles'
          );
          refs.selAiAction.addEventListener('change', () => api.changed());
          refs.inpAiPattern = makeText('*');
          refs.inpAiPattern.addEventListener('input', () => api.changed());
          refs.selAiShowResult = makeSelect([{ value: 'true', label: '开启' }, { value: 'false', label: '关闭' }], '默认值：关闭');
          refs.selAiShowResult.addEventListener('change', () => api.changed());
          refs.inpInterval = makeText('1000');
          refs.inpInterval.addEventListener('input', () => api.changed());

          grid.appendChild(field('AI 实操', refs.selAiOperate, '关闭后只调实例接口（start/heartbeat/connect/refresh），不执行 AI 文件操作'));
          grid.appendChild(field('AI 操作动作', refs.selAiAction, 'DeleteFile / MoveFile 需要目标路径，单独配置时模块会跳过'));
          grid.appendChild(field('搜索模式（SearchFiles 用）', refs.inpAiPattern, '仅 aiAction=SearchFiles 时生效，默认 *'));
          grid.appendChild(field('打印 AI 响应片段', refs.selAiShowResult, '排错用：开启后日志打印 action 响应片段'));
          grid.appendChild(field('多账号间隔（毫秒）', refs.inpInterval, '账号依次执行时的间隔，默认 1000。单账号无需配置'));
          body.appendChild(grid);

          // ---- 账号区 ----
          const head = document.createElement('div');
          head.style.cssText = 'margin:12px 0 6px;font-weight:600;';
          head.textContent = '账号列表（accounts）';
          body.appendChild(head);

          const note = document.createElement('div');
          note.className = 'hint';
          note.style.cssText = 'margin-bottom:8px;';
          note.textContent = 'token 由模块用账号密码自动登录获取，过期自动续期，无需填写 cookie。';
          body.appendChild(note);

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

          // 留一个空行引导填写；read() 会过滤全空的行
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
            if (!username && !password && !memo) continue; // 全空行忽略
            n++;
            if (!username) return { ok: false, error: '账号 ' + n + '：没填账号' };
            if (!password) return { ok: false, error: '账号 ' + n + '：没填密码' };
            const acc = { username, password };
            if (memo) acc.remark = memo;
            accounts.push(acc);
          }
          if (accounts.length) value.accounts = accounts;
          if (refs.selAiOperate && refs.selAiOperate.value) value.aiOperate = refs.selAiOperate.value === 'true';
          if (refs.selAiAction && refs.selAiAction.value) value.aiAction = refs.selAiAction.value;
          if (refs.inpAiPattern && refs.inpAiPattern.value.trim()) value.aiPattern = refs.inpAiPattern.value.trim();
          if (refs.selAiShowResult && refs.selAiShowResult.value) value.aiShowResult = refs.selAiShowResult.value === 'true';
          if (refs.inpInterval && refs.inpInterval.value.trim() !== '') {
            const s = refs.inpInterval.value.trim();
            if (!/^\d+$/.test(s)) return { ok: false, error: '多账号间隔必须是毫秒数（非负整数）' };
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
            if (a && typeof a === 'object') addRow(a.username, a.password, a.remark);
          }
          if (!list.length) addRow('', '', '');
          if (refs.selAiOperate) refs.selAiOperate.value = sec.aiOperate === true ? 'true' : sec.aiOperate === false ? 'false' : '';
          if (refs.selAiAction) refs.selAiAction.value = typeof sec.aiAction === 'string' ? sec.aiAction : '';
          if (refs.inpAiPattern) refs.inpAiPattern.value = sec.aiPattern === undefined || sec.aiPattern === null ? '' : String(sec.aiPattern);
          if (refs.selAiShowResult) refs.selAiShowResult.value = sec.aiShowResult === true ? 'true' : sec.aiShowResult === false ? 'false' : '';
          if (refs.inpInterval) refs.inpInterval.value = sec.interval === undefined || sec.interval === null ? '' : String(sec.interval);
        },
      };
    })(),
  },
});
