# immortal

青龙面板用的模块化定时任务框架。

每个功能是一个独立的模块文件夹，框架只负责基础设施：解析配置、统一日志、发现模块、并行调度、模块级节流。模块之间零依赖、零共享状态，删除某个模块文件夹即删除对应功能，主脚本和定时任务都不用改。只用 Node 内置模块，无需安装依赖。

仓库自带一个示例模块和四个开箱即用的功能模块（移动云电脑 / 移动云手机 / TeleAgent 星辰超级智能体保活 / 喵喵内网穿透签到，详见[内置模块](#内置模块)）。

## 特性

- **模块化**：`modules/` 下每个文件夹即一个模块，契约只有三个钩子，增删模块不改框架；
- **统一日志**：框架、模块、转发输出共用一套落盘通道，格式统一（`[时间] [标签] 正文`），按天自动清理；
- **并行调度**：模块并行执行，单个模块抛错不影响其他模块；模块里「发射后不管」的异步异常也有进程级兜底，不会打崩整个任务；
- **模块级节流**：模块可声明最小间隔（小时），定时任务频率再高，未到间隔的模块也会在运行前被拦下；
- **调试友好**：命令行指定只跑某个模块，`--force` 绕过启停与节流且不记账；
- **配置生成器**：双击启动脚本自动扫描模块，浏览器里拼出配置，不联网、不保存。

## 目录结构

```
immortal/
├── immortal.js               # 框架入口
├── 配置生成器.vbs            # 一键启动：扫描一次并打开页面，全程无窗口
├── builder/                  # 配置生成器
│   ├── config-builder.html   # 生成器页面
│   └── scan.ps1              # 扫描脚本（根目录 VBS 隐藏调用，也可手动运行排查）
└── modules/
    ├── example/              # 示例模块：定时访问一组 URL
    │   ├── index.js          # 模块本体
    │   └── config-card.js    # 配置卡片（可选文件）
    ├── cloudPC/              # 移动云电脑：CAG 真开机 + 会话保持（防回收）
    ├── phone/                # 移动云手机：模拟串流在线保活
    ├── teleai/               # TeleAgent 星辰超级智能体：实例保活 + AI 实操
    └── miao/                 # 喵喵内网穿透：每日签到 + 到期提醒
```

## 快速开始

1. 把整个目录放进青龙（拉库或上传）。
2. 新建定时任务，命令填 `task <目录名>/immortal.js`，频率按需，例如 `20 * * * *`。
3. 添加环境变量 `IMMORTAL_CONFIG`，值为 JSON。跑通示例模块的最小配置：

```json
{
  "randomDelay": 0,
  "example": { "urls": ["https://example.com"] }
}
```

运行后日志同时输出到控制台和汇总日志文件。

## 命令行调试

开发/排查单个模块时，不必等定时触发或临时禁用其他模块：

```
node immortal.js <模块名...> [--force]
```

- 模块名按文件夹名或标签匹配，可一次指定多个；指定的名字不存在时会列出可用模块名并退出；
- 加 `--force` 进入调试模式：忽略启停与节流直接运行，且本次成功**不记账**（不影响正式节流节奏）。

## 框架配置（`IMMORTAL_CONFIG`）

| 字段 | 默认值 | 说明 |
|---|---|---|
| `randomDelay` | `300` | 启动时随机延迟 0~N 秒，避免请求时间过于规律。`0` 关闭 |
| `logFile` | 脚本同目录的 `immortal.log` | 汇总日志路径 |
| `logDays` | `3` | 汇总日志保留天数，超期的行自动删除；`0` 表示不自动清理 |
| `logMode` | `simple` | `simple` 精简日志；`full` 额外输出模块的调试明细 |

其余字段由各模块自行解析。约定每个模块读自己的同名配置段。

## 运行机制

每轮触发时，框架依次做五件事：

1. **解析配置**：`IMMORTAL_CONFIG` 只在启动时解析一次，整份对象经 `ctx.raw` 透传给各模块；
2. **发现模块**：扫描 `modules/` 的一级子文件夹，加载各模块的 `index.js`；
3. **筛选**：依次过「是否启用」（模块的 `enabled(ctx)`）与「是否到间隔」（对照状态文件里的上次成功时间）两道闸，未到间隔的模块在运行前就被跳过；
4. **并行执行**：每个模块拿到自己的 `ctx` 同时开跑，框架统一记录每个模块的结果与耗时；
5. **记账与汇总**：成功的模块写入新的成功时间戳（原子写入），最后输出一行汇总：成功 / 失败 / 节流跳过数量。

日志规则：

- 所有日志（框架、模块、转发输出）统一为 `[时间] [标签] 正文` 格式，同时输出到控制台和汇总文件；
- 汇总文件按 `logDays` 自动清理：一行时间戳日志连同它后面的无时间戳续行算一个块，按块过期删除；
- 每轮结束输出一行汇总（如 `本轮结束：成功 2 · 失败 1 · 节流跳过 1`）；每个模块完成时输出耗时。

## 配置生成器

不想手写 JSON，可以用配置生成器在浏览器里拼出 `IMMORTAL_CONFIG`。它不联网、不保存任何内容，关闭页面即清空。

**推荐方式**：双击根目录的 `配置生成器.vbs`。它会用系统自带的 PowerShell 扫描一次 `modules/`，把结果写进 `builder/manifest-data.js`，然后自动用默认浏览器打开生成器页面——直接进入正式页面，无需手动选文件夹。全程无窗口、不驻留任何进程，也不需要 Node.js。`modules/` 有增删时重新双击一次即可。

**备选方式**：直接用浏览器打开 `builder/config-builder.html`。点「选择 immortal 根目录」，在浏览器弹窗里选中 immortal 根目录（弹窗如显示「上传 N 个文件」是浏览器固定措辞，文件不会被上传），页面会读取它下面的 `modules/`，找出所有模块并加载各自的配置卡片。

正式页面有四张固定卡片：

- **导入旧配置**：粘贴现有的 `IMMORTAL_CONFIG`，按最外层字段名分流——全局字段进全局卡片，名字和模块相同的交给该模块的卡片去填，其余字段进「原样保留区」，生成时原样写回，不丢弃、不改写。勾选「覆盖」才会替换已填过的同名模块卡片。
- **全局配置**：上表的全局字段，留空即使用默认值。
- **模块启停**：每个模块一个开关，写入该模块配置里的 `enable` 字段。
- **生成新配置**：顺序为全局字段 → 原样保留的字段 → 各模块配置。模块卡片全部留空且启用时，该模块的字段不写入。任何一张卡片出错都禁止复制，且只影响它自己。

每张模块卡片由该模块的 `config-card.js` 声明（见下一节）。没有这个文件的模块退回一个 JSON 编辑框，照样能配置、能启停。增删模块不需要改生成器：放好或删掉模块文件夹，重新扫描即可。

## 内置模块

仓库自带四个功能模块，放在 `modules/` 下即随框架一起调度；不需要的删掉对应文件夹即可（框架与定时任务零改动）。所有凭证都写在 `IMMORTAL_CONFIG` 里，不落任何文件。

### cloudPC —— 移动云电脑

CAG 五步 CSAP 真开机（ZTE 底座）+ 会话保持（复刻客户端每 30s 心跳 + 设备上报，防「长时间未活跃自动关机/回收」）。开机与心跳、多账号、多机器全部并发。深信服 SCG 底座的机器只做会话保持，不执行开机。

- **凭证**：抓包请求头 `X-SOHO-SohoToken`（PC 端也可看 `%APPDATA%\CMCC-JTYDN\config.json` 的 `sohoToken`）
- **注意事项**：
  - **定时频率别低于 1 小时**——心跳流停止约 1 小时后服务端自动关机，cron 每小时跑一次可无缝衔接（推荐 `20 * * * *`）
  - `pcHoldMinutes` 是每轮心跳保持分钟数（默认 5），**勿长期设 0**（0=只发单次心跳）
  - token 失效时模块会明确报错，重新抓包更新即可（唯一的日常维护点）
- **配置**（`"cloudPC"` 段，配置生成器里有对应卡片）：

```json
"cloudPC": {
  "accounts": [
    { "token": "抓包到的 sohoToken", "userId": "21080001", "remark": "主号" }
  ],
  "pcHoldMinutes": 5,
  "onlyDevices": [],
  "skipDevices": []
}
```

### phone —— 移动云手机

复刻 H5 网页版完整动作序列：设备列表 → 串流授权 → 开机 → Socket.IO 信令链（发 init、收 offer、回 answer、按 `holdSeconds` 主动挂断），模拟一次真实串流在线。WS 为手工实现的 RFC6455 帧协议，旧版 Node 也能跑。按账号节流：`phoneInterval` 默认 360 分钟（6 小时）保活一次。

- **凭证**：`nToken` 可选。H5 页面登录后 F12 → Application → Local Storage → 复制 `nToken` 的值；也可以只填手机号 `mobile`，token 失效时自动走短信登录换取新 token（见下）
- **token 自动续期**：取用优先级 本地状态 `modules/phone/.phone_token_state.json`（按手机号存）→ 配置 `nToken` → 短信登录。短信登录流程：清空坚果云 WebDAV 短信文件 → `sendCode` → 轮询读取文件里的验证码 → `validateCode` 换取新 token 写回本地状态；发码触发滑块（`00010004`）时自动识别通过后重发。短信登录需要账号填 `mobile` 并配置 `webdav`，`deviceId`（数美指纹）可选
- **配置**（`"phone"` 段）：

```json
"phone": {
  "accounts": [
    { "nToken": "抓包到的 nToken", "mobile": "138xxxxxxxx", "deviceId": "数美指纹（可选）", "remark": "手机主号", "holdSeconds": 120 }
  ],
  "webdav": { "url": "https://dav.jianguoyun.com/dav/", "user": "坚果云邮箱", "pass": "坚果云应用密码", "path": "/短信/sms.txt" },
  "holdSeconds": 120,
  "phoneInterval": 360
}
```

WebDAV 文件用于接收手机短信转发过来的验证码（文件内容只存验证码本身），发码前模块会先清空该文件。

### teleai —— TeleAgent 星辰超级智能体

用账号密码自动登录换取 token，重放网页对实例管理接口的调用：查实例状态，关机则拉起、运行中则心跳 + connect + refresh，再模拟一次「AI 操作云电脑」的文件操作（JWT 全自动签发，默认 `ListFiles` 只读列目录，可配 `CreateDelete` 建删零残留）。

- **凭证**：只需账号 + 密码。token 由模块自动登录获取（滑块验证码自动识别），托管在 `modules/teleai/.token_state.json`，按账号隔离；剩余不足 7 天或接口返回登录失效时自动重新登录续期，无需手工更新 cookie。
- **配置**（`"teleai"` 段，也兼容独立环境变量 `TELEAI_CONFIG`）：

```json
"teleai": {
  "accounts": [
    { "username": "your_account", "password": "***", "remark": "主号" }
  ]
}
```

### miao —— 喵喵内网穿透

模拟登录面板完成每日签到，多账号串行执行，单个账号失败不影响其他账号。签到成功后在 `modules/miao/.miao_state.json` 里按账号记录当天日期，`daily` 模式下当天已成功的账号下次运行直接跳过，失败（含网络波动连不上网站）不记录日期、下次运行继续重试。

签到成功后可选检查隧道与节点到期时间：低于阈值时把所有账号的结果汇总成**一条** QQ 消息发送。节点到期只检查该账号隧道实际使用的节点，并列出受影响隧道；隧道到期单独列出。

- **凭证**：面板账号 + 密码；到期提醒另需 QQ 官方机器人 AppID、Secret 和群 openid（token 缓存在 `modules/miao/.qqbot_token.json`）
- **配置**（`"miao"` 段，配置生成器里有对应卡片）：

```json
"miao": {
  "accounts": [
    { "username": "your_account", "password": "***", "remark": "主号" }
  ],
  "schedule": "daily",
  "interval": 1000,
  "expireRemind": {
    "enable": true,
    "days": 7,
    "qqbot": { "appid": "QQ 机器人 AppID", "secret": "QQ 机器人 Secret", "targets": ["群openid"] }
  }
}
```

- `schedule`：`daily`（默认，每个账号每日成功签到一次）/ `every`（每次项目运行都执行）
- `interval`：多账号之间的间隔毫秒，默认 `1000`，`0` 表示不等待
- `expireRemind`：可选，`days` 默认 `7`，剩余天数小于该值时提醒

> 四者均属第三方服务的非官方客户端，仅供学习交流，请自行了解并遵守相应服务条款（见文末「说明」）。

## 给模块写一张配置卡片

在模块文件夹里放一个 `config-card.js`，生成器扫描到它会把它渲染成该模块的配置表单。最小示例见 [`modules/example/config-card.js`](modules/example/config-card.js)：

```js
ImmortalCard.define({
  name: 'example',   // 必填，必须等于模块文件夹名（也就是配置里的字段名）
  title: '示例模块', // 可选，卡片标题
  desc: '……',       // 可选，卡片说明
  fields: [
    { key: 'urls', label: '要访问的 URL', type: 'lines', help: '每行一个' },
    { key: 'intervalHours', label: '最小间隔（小时）', type: 'number', placeholder: '0' },
  ],
});
```

可用的字段类型：

| type | 控件 | 写入配置的值 | 留空时 |
|---|---|---|---|
| `text` | 单行输入 | 字符串 | 不写入 |
| `number` | 单行输入 | 数字 | 不写入 |
| `select` | 下拉，带一个「默认」项 | 选项的值 | 不写入 |
| `lines` | 多行输入，每行一项 | 字符串数组 | 不写入 |
| `json` | 多行输入 | 解析后的 JSON | 不写入 |

每个字段的 `key` 就是该模块配置段里的顶层字段名。`enable` 是保留字，由「模块启停」卡片管理，不能在 `fields` 里声明。

多账号列表、粘贴 cookie 自动解析这类复杂表单，声明字段不够用，可以由卡片自己渲染：

```js
ImmortalCard.define({
  name: 'demo',
  custom: {
    render(body, api) {}, // 在 body 里建自己的表单；内容变化时调用 api.changed()
    read() {},            // 返回 { ok: true, value: {...} } 或 { ok: false, error: '说明' }
    fill(section) {},     // 导入旧配置时被调用，把配置段（不含 enable）填进表单
  },
});
```

卡片文件出错（语法错误、定义不合法、name 与文件夹不一致等）时，该模块退回 JSON 编辑框并显示原因，其它模块的卡片不受影响。卡片代码由模块作者提供，与模块本体是同一个信任级别，只用你信任的模块。

## 写一个模块

在 `modules/` 下新建文件夹，放入 `index.js`：

```js
'use strict';

// 假设模块文件夹叫 demo，配置里对应 "demo": { ... }
module.exports = {
  name: '我的模块', // 日志标签，缺省用文件夹名
  enabled(ctx) {
    const sec = (ctx.raw && ctx.raw.demo) || {};
    return sec.enable !== false; // 可选。返回 false 则本轮跳过，原因请自己打印
  },
  intervalHours(ctx) {
    return 0; // 可选。模块级最小间隔（小时）；0 = 每次都跑
  },
  async run(ctx) {
    // 必需。return false = 本次不算成功
    ctx.log('hello');
  },
};
```

`ctx` 的字段：

| 字段 | 说明 |
|---|---|
| `raw` | `IMMORTAL_CONFIG` 解析后的完整对象，没配置时为 `null` |
| `full` | `logMode` 是否为 `full` |
| `sleep(ms)` | 等待 |
| `moduleDir` | 本模块文件夹的绝对路径（放临时/状态文件用） |
| `log(msg, verbose)` | 带模块标签的统一格式日志；`verbose=true` 的行只在 `full` 模式输出 |
| `logRaw(line)` | 转发自有格式的输出（如子进程日志），自动补统一时间戳和模块标签 |

规则：

- 模块之间并行执行，互不阻塞；单个模块抛错不影响其他模块，「发射后不管」的异步异常由框架的进程级兜底接住，不会打崩整个任务；
- `intervalHours` 大于 0 时，距上次成功运行不足该间隔就跳过，成功时间记录在脚本同目录的 `.immortal_module_state.json`；`run` 显式 `return false` 表示本次不算成功、不记账；
- 以 `.` 开头的文件夹不会被加载；没有 `run` 导出的模块会报错并跳过。

完整示例见 [`modules/example/index.js`](modules/example/index.js)。

## 说明

本项目仅供学习交流。基于它编写的模块如果涉及第三方服务，请自行了解并遵守相应服务条款，风险自负。

## License

[MIT](LICENSE)
