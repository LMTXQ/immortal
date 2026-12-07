# immortal 开发协议（模块 · 配置卡片 · 配置结构）

> 本文档固化框架的全部隐性契约，用于指导后续编写 `modules/<名>/index.js` 与 `modules/<名>/config-card.js`。
> 权威来源是代码本身：`immortal.js`（运行时）与 `builder/config-builder.html`（卡片校验/渲染）。文档与代码冲突时，以代码为准。
> 仓库现有范例：最小模块 `modules/example/`；复杂卡片 `modules/phone/config-card.js`、`modules/cloudPC/config-card.js`。

---

## 1. 总览

一个模块 = `modules/` 下的一个一级子文件夹，最多包含两个文件：

| 文件 | 必需性 | 运行环境 | 作用 |
|---|---|---|---|
| `index.js` | 必需 | 青龙 Node.js（`immortal.js` `require`） | 模块本体，导出 `{ name, enabled, intervalHours, run }` |
| `config-card.js` | 可选 | 浏览器（生成器以文本读入后 `new Function` 执行，注入全局 `ImmortalCard`） | 配置卡片，渲染成该模块的配置表单 |

三个名字必须一致：**文件夹名 = 配置段字段名 = 状态文件的键**；`name` 导出（日志标签）缺省时也取文件夹名。以 `.` 开头的文件夹不会被加载；`manifest-data.js` 是扫描产物，不要手改。

---

## 2. 模块协议（`modules/<名>/index.js`）

### 2.1 导出契约

```js
'use strict';
module.exports = {
  name: '标签',                          // 可选。日志标签，缺省用文件夹名
  enabled(ctx) { return true; },        // 可选。返回 false = 本轮跳过
  intervalHours(ctx) { return 0; },     // 可选。模块级最小间隔（小时），数字或函数
  async run(ctx) {},                    // 必需。主流程；return false = 本次不算成功
};
```

| 成员 | 必需 | 框架行为 |
|---|---|---|
| `run` | **必需** | 缺失时模块加载直接报错：`❌ 模块 <名> 加载失败: 缺少 run(ctx) 导出`，该模块本轮不参与 |
| `name` | 可选 | 仅作日志标签；`ctx.log` 自动带上 |
| `enabled` | 可选 | 每轮调度前调用；返回假值则跳过。抛异常时框架记 `❌ enabled 判断异常` 并按“未启用”处理——所以 enabled 只做廉价判断，别让它抛错 |
| `intervalHours` | 可选 | 数字或 `(ctx) => 数字`；解析失败/≤0 一律视为“每次都跑”。>0 时按 `.immortal_module_state.json` 里该模块的上次成功时间节流，距上次成功不足间隔则跳过（跳过明细仅 full 模式可见，simple 模式只体现在汇总行的“节流跳过 N”） |

**`intervalHours` 决策原则**：防回收/保活类模块**不要设**（心跳流一断服务端可能关机，宁可贵也要每轮跑）；重查询、低频报表类设为小时数，定时任务频率再高也会被框架拦下，无害。

### 2.2 `ctx` 对象

| 字段 | 说明 |
|---|---|
| `raw` | `IMMORTAL_CONFIG` 解析后的完整对象；**没配置或 JSON 非法时为 `null`，模块必须自行判空兜底** |
| `full` | `logMode === 'full'` 时为 true |
| `sleep(ms)` | 等待 |
| `moduleDir` | 本模块文件夹绝对路径（放临时/状态文件用） |
| `log(msg, verbose)` | 统一格式日志：`[时间] [标签] 正文`，控制台 + 汇总文件双写；`verbose=true` 的行**仅 full 模式输出** |
| `logRaw(line, keep)` | 转发自有格式输出（如子进程日志），自动补时间戳与标签；`keep='verbose'` 仅 full 模式，缺省 `'always'` |

### 2.3 `run` 返回值语义（记账协议）

| 返回 | 框架处理 |
|---|---|
| 正常 resolve（含 undefined） | 成功：记耗时日志，成功时间写入状态文件 |
| resolve `false` | **不算成功、不记账**：日志 `⚠️ 返回 false，本次不计成功` |
| 抛异常 | 不记账：日志 `❌ 模块异常: <msg>（耗时 Ns）` |

- `run` 返回 false 时**必须先 `ctx.log` 说明原因**——框架只报“返回 false”，原因全靠模块自己给（这是可排查性的底线）。
- 抛异常 vs return false：预期的业务失败（账号无效、网络拒）用 return false + 日志；真正的意外错误直接抛，让框架统一兜底。
- `--force` 调试运行成功**不记账**（不影响正式节流节奏）。

### 2.4 配置读取协议

约定每个模块读**自己的同名配置段**（文件夹名即字段名），并统一处理三件事：

```js
function parseConfig(ctx) {
  const raw = ctx.raw;
  if (!raw) return null;                       // ① 未配置 IMMORTAL_CONFIG
  const sec = raw.cloudPC && typeof raw.cloudPC === 'object' ? raw.cloudPC : raw;  // ② 同名段优先（老用户顶层写法兼容可选）
  // ...逐字段 Number()||默认值 / Array.isArray 校验
}
```

- **`enable` 启停约定**：模块配置段里的 `enable`（缺省 true）是统一启停开关，必须在 `enabled(ctx)` 里读取：`return sec.enable !== false;`。跳过时 `ctx.log` 说明原因。
- 所有外部值过一遍 `Number(x) || 默认` / `Array.isArray(x)`——用户配置永远是脏的。
- 每个字段在头注写明：类型、默认值、0/缺省的特殊语义。

### 2.5 可靠性要求

- **无游离 Promise**：所有异步分支必须进 `Promise.all / allSettled`，或自带 `.catch`。框架有 `unhandledRejection`/`uncaughtException` 进程级兜底，但兜底日志打在“主脚本”名下，定位要靠模块自己不打游离Promise。
- 模块之间并行、互不依赖：**不要 require 其他模块**，零共享状态；删文件夹 = 删功能。
- 不要在模块里再挂 `process.on` 处理器（框架已统一兜底，重复挂会双重打印）。
- 长循环（心跳、轮询）用 `ctx.sleep`，不要忙等。
- 日志分级：simple 模式只留关键动作/结果/异常；每一步流程明细用 `ctx.log(msg, true)`。

---

## 3. 配置卡片协议（`modules/<名>/config-card.js`）

### 3.1 基本约定

- 文件以文本读入、`new Function` 执行（注入 `ImmortalCard`），**运行在浏览器全局作用域**：只用原生 DOM API，不能 `require` 任何 Node 模块，不依赖生成器内部助手。
- 顶层调用 `ImmortalCard.define({ ... })`，`name` 必须等于模块文件夹名（即配置字段名）。
- `title`、`desc` 可选且必须是字符串；卡片出错（语法错误、定义不合法、name 不一致）时该模块**退回 JSON 编辑框**并显示原因，不影响其他模块。

### 3.2 定义级校验（不合法直接拒收）

- `fields` 与 `custom` **二选一**，两者都没有也拒收。
- `fields` 必须是非空数组；每个字段 `key` 非空字符串、**不得为 `enable`**（保留字，由生成器“模块启停”卡片管理）、不得重复、`type` 必须在 5 种之内。
- `select` 字段必须提供非空 `options`。
- `custom` 必须是对象，且 `render`、`read`、`fill` 三个都是函数。

### 3.3 模式一：声明字段（`fields`）

```js
ImmortalCard.define({
  name: 'example',
  title: '示例模块',
  desc: '……',
  fields: [
    { key: 'urls', label: '要访问的 URL', type: 'lines', help: '每行一个。留空则该模块跳过' },
    { key: 'intervalHours', label: '最小间隔（小时）', type: 'number', placeholder: '0' },
  ],
});
```

5 种字段类型的取值行为：

| type | 控件 | 写入配置的值 | 留空时 | 备注 |
|---|---|---|---|---|
| `text` | 单行输入 | 字符串 | 不写入 | |
| `number` | 单行输入 | 数字 | 不写入 | 校验正则 `^-?\d+(\.\d+)?$`，不合法整卡报错 |
| `select` | 下拉（自带“默认值”空选项） | 选项的 value | 不写入 | `options: [{value,label}]` 或字符串数组 |
| `lines` | 多行输入 | 按行拆分的字符串数组 | 不写入 | 自动 trim、滤空行 |
| `json` | 多行输入（默认 6 行） | `JSON.parse` 后的值 | 不写入 | 不合法整卡报错 |

- 每个字段 `key` = 模块配置段的**顶层字段名**；多行输入可用 `rows` 控制行数。
- 值“留空不写入”是全局约定：模块段全部留空且启用时，**该模块的段整个不写入**（模块用默认值运行）。

### 3.4 模式二：自渲染（`custom`）

多账号列表、粘贴 token 自动解析、账号级覆盖全局参数这类表单，声明字段表达不了，用 `custom` 自己渲染：

```js
ImmortalCard.define({
  name: 'demo',
  custom: {
    render(body, api) {}, // body 里建表单；任何输入变化时调用 api.changed()
    read() {},            // 返回 { ok: true, value: {...} } 或 { ok: false, error: '原因' }
    fill(section) {},     // 导入旧配置时被调用，把配置段（不含 enable）填回表单
  },
});
```

三个钩子的职责与陷阱：

| 钩子 | 职责 | 要点 |
|---|---|---|
| `render(body, api)` | 清空 `body` 并建表单 | `api = { name, changed }`；每个输入的 `input/change` 事件都要挂 `api.changed()`，否则输出预览不刷新 |
| `read()` | 校验并取值 | **必须**返回 `{ ok: true, value }` 或 `{ ok: false, error }`；返回其他形状会被拒。校验失败给出带序号的中文原因 |
| `fill(section)` | 旧配置回填 | 先清空动态行再按 `sec.accounts` 等重建；布尔/数字缺省按模块默认值回填（如 `sec.open !== false`）；**不许抛异常** |

成熟的结构范式（见 `phone` / `cloudPC` 卡片）：

- 用闭包对象 `refs` 在三钩子间共享控件引用；render 前被调用时按 null 兜底。
- 表单结构复用生成器样式：`label.field` > `span.k`（标题）+ 控件 + `span.hint`（帮助），网格容器用 `div.grid`。
- 账号行动态增删：每个行容器自带“删除”按钮，删除后 `api.changed()`；末尾留一个空行引导填写，`read()` 过滤全空行。
- 所有样式用 `style.cssText` 内联，不假设生成器内部 class 之外的东西。

### 3.5 与生成器的整合

- 四张固定卡片：导入旧配置 / 全局配置 / 模块启停 / 生成新配置。`enable` 字段由“模块启停”卡片写入（关闭时给该模块段写 `enable:false`），卡片自身不得声明、不得输出。
- 导入分流：旧配置按最外层字段名分流——全局字段进全局卡片，与模块同名的交给该模块卡片 `fill()`，其余进“原样保留区”原样写回。`fill()` 抛错该卡片按“空”处理，导入值走原样保留，不丢失。
- 生成顺序：全局字段 → 原样保留字段 → 各模块配置段；**任何一张卡片出错只禁止整体复制、只影响它自己**。
- 扫描方式：根目录 `启动配置生成器.vbs`（scan.ps1 写 manifest 后开浏览器），或浏览器直接开 `builder/config-builder.html` 手动选目录；`modules/` 有增删后重新扫一次。

---

## 4. `IMMORTAL_CONFIG` 配置协议

JSON 环境变量，只在启动时解析一次并经 `ctx.raw` 透传；非法 JSON 时 `raw = null` 并由框架报告原因。

### 4.1 全局字段（框架保留，模块不得占用）

| 字段 | 默认值 | 说明 |
|---|---|---|
| `randomDelay` | `300` | 启动随机延迟 0~N 秒；显式 `0` 关闭；非法值按 0 |
| `logFile` | 脚本同目录 `immortal.log` | 汇总日志路径 |
| `logDays` | `3` | 汇总日志保留天数；`0` 不清理；非法值回退 3 |
| `logMode` | `simple` | `simple` 精简 / `full` 完整调试（大小写不敏感） |

### 4.2 模块段约定

- 每个模块只读 `raw.<文件夹名>` 段；老模块可自行兼容顶层旧写法，但**新模块一律只实现同名段**。
- 模块段内 `enable` 是启停保留字段；其余字段名、类型、默认值以模块头注与卡片帮助文字为准。
- 段缺省 ≠ 禁用：未写入段时模块用默认值运行（`enabled` 里 `sec.enable !== false` 照样通过）。

---

## 5. 调度时序（框架每轮固定流程）

```
1. 清理汇总日志（pruneLog，按 logDays 分块删除过期块）
2. 解析 IMMORTAL_CONFIG（一次，raw 透传全程）
3. 随机延迟 0~randomDelay 秒
4. 发现模块：modules/ 一级子文件夹排序加载 index.js，缺 run 即报错剔除
5. [命令行] 只保留指定模块；--force 标记调试
6. 逐模块过两道闸：enabled(ctx) → intervalHours 节流（对照状态文件）
7. 并行执行所有任务（Promise.all 包裹、单模块异常隔离）
8. 记账：成功且非 --force → 状态文件写入新时间戳（临时文件 + rename 原子替换）
9. 汇总一行：成功 N · 失败 M · 节流跳过 K[· 调试模式（不记账）]
```

- 状态文件：脚本同目录 `.immortal_module_state.json`，键 = 文件夹名，值 = 上次成功毫秒时间戳；文件损坏按空处理（所有节流一次性失效，不致命）。
- 命令行调试：`node immortal.js <模块名...> [--force]`，模块名按文件夹名或标签匹配，可多个；`--force` = 忽略启停与节流直接跑、成功不记账。

---

## 6. 日志协议

- 统一格式 `[yyyy/MM/dd HH:mm:ss] [标签] 正文`，标签缺省为 `主脚本`（框架自身日志）。
- 双写：控制台（青龙自动落盘）+ `logFile` 汇总文件；`verbose=true` 的行仅 full 模式。
- **pruneLog 依赖时间戳格式**：清理正则匹配 `^[\d{4}/\d{1,2}/\d{1,2}`。一行带时间戳的日志 + 其后无时间戳的续行 = 一个块，按块头过期整块删除——多行输出请保持“首行带时间戳、续行裸内容”的结构，不要让续行伪装成时间戳行。

---

## 7. 新模块交付清单

**index.js**
- [ ] 导出 `run`（必需），`enabled` 里读 `enable` 且判空兜底 `ctx.raw`
- [ ] 配置只读同名段，逐字段做类型/默认值清洗，头注写明每个字段
- [ ] 失败路径 return false 前必有 `ctx.log` 原因；无游离 Promise
- [ ] `intervalHours` 按“保活类不设、重查询设小时数”决策
- [ ] `node --check` 通过；`node immortal.js <名> --force` 单模块可跑通

**config-card.js**（可选）
- [ ] `ImmortalCard.define({ name: '<文件夹名>', ... })`；不声明 `enable`
- [ ] 简单结构用 `fields`（5 种类型内），复杂表单用 `custom` 三钩子齐全
- [ ] `read()` 校验失败给带序号的中文原因；`fill()` 按缺省语义回填且不抛错
- [ ] 只用原生 DOM；每个输入挂 `api.changed()`

**反模式（禁止）**
- 在 `enabled` 里跑业务请求；静默 return false；部分失败却返回成功
- require 其他模块 / 重复挂 `process.on` / 忙等不 sleep
- 保活类模块设 `intervalHours`；日志明文输出 token/密码
- 卡片里 `require` Node 模块、依赖生成器内部变量、`fields` 与 `custom` 混用、声明 `enable`
