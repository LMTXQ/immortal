/**
 * 示例模块「example」的配置卡片
 * ================================================================
 * config-builder.html 扫描到这个文件后，会把它渲染成「示例模块」的配置表单。
 * 这是写卡片的最小示例：声明字段即可，写法说明见仓库 README 的「给模块写一张配置卡片」。
 *
 *   name    必填，必须等于本模块的文件夹名（也就是配置里的字段名）
 *   fields  字段列表。key 是模块配置段里的顶层字段名；留空的字段不会写入配置
 *           enable 是保留字段，由生成器的「模块启停」卡片管理，不能在这里声明
 */
ImmortalCard.define({
  name: 'example',
  title: '示例模块',
  desc: '定时访问一组 URL。模块本体见同目录的 index.js。',
  fields: [
    { key: 'urls', label: '要访问的 URL', type: 'lines', help: '每行一个。留空则该模块跳过' },
    { key: 'intervalHours', label: '最小间隔（小时）', type: 'number', placeholder: '0', help: '0 = 每次运行都跑' },
    { key: 'timeoutMs', label: '单个请求超时（毫秒）', type: 'number', placeholder: '10000' },
  ],
});
