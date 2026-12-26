#!/usr/bin/env node
// 自定义规则功能测试：
//   A) _worker.js 里的校验 / 渲染函数（vm 抽出）+ MIHOMO_TEMPLATE / renderMihomoConfig 集成；
//   B) admin/rules.js（vm + 迷你假 DOM）的简单模式 ＋/－、自定义添加、专家模式、保存流程。
// 用法：node scripts/test-rules-page.mjs

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, '_worker.js'), 'utf8').replace(/\r\n/g, '\n');

let failed = 0;
function check(cond, label) {
  if (cond) console.log(`[ok] ${label}`);
  else {
    console.error(`[FAIL] ${label}`);
    failed += 1;
  }
}

/* ============================ A) _worker.js 校验与渲染 ============================ */
function grab(startMarker, endMarker, from = 0) {
  const i = src.indexOf(startMarker, from);
  if (i < 0) throw new Error(`_worker.js 缺少锚点: ${startMarker}`);
  const j = src.indexOf(endMarker, i + startMarker.length);
  if (j < 0) throw new Error(`_worker.js 缺少锚点: ${endMarker}`);
  return src.slice(i, j);
}

const helpersBlock = grab('/* ==== CUSTOM_RULES_HELPERS_START ==== */', '/* ==== CUSTOM_RULES_HELPERS_END ==== */') + '/* ==== CUSTOM_RULES_HELPERS_END ==== */';
const landingBlock = grab('const LANDING_AUTO_GROUP_NAME =', '/* ==== CUSTOM_RULES_HELPERS_START ==== */');
const templateStart = src.indexOf('const MIHOMO_TEMPLATE = `');
if (templateStart < 0) throw new Error('_worker.js 缺少 MIHOMO_TEMPLATE');
const templateEnd = src.indexOf('\n`;', templateStart);
if (templateEnd < 0) throw new Error('MIHOMO_TEMPLATE 未闭合');
const templateBlock = src.slice(templateStart, templateEnd + 3);
const renderBlock = grab('function renderNodeNames(', 'const LANDING_AUTO_GROUP_NAME =');
const configBlock = grab('function renderMihomoConfig(', '\n/**\n * 生成最终订阅 YAML');

const sandbox = {
  JSON, String, Array, Error,
  kvJson: async () => null, // 仅被 loadCustomRules 引用，测试里给桩
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(
  [templateBlock, landingBlock, helpersBlock, renderBlock, configBlock,
   'globalThis.__api = { MIHOMO_TEMPLATE, renderMihomoConfig, validateCustomRule, validateCustomRules, normalizeCustomRules, renderCustomRules };'].join('\n'),
  sandbox,
);
const { MIHOMO_TEMPLATE, renderMihomoConfig, validateCustomRule, validateCustomRules, normalizeCustomRules, renderCustomRules } = sandbox.__api;

{
  // 校验函数
  check(validateCustomRule('GEOSITE,openai,🏠 落地家宽').rule === 'GEOSITE,openai,🏠 落地家宽', 'A1 合法 GEOSITE 规则原样通过');
  check(validateCustomRule(' geosite , openai , 🏠 落地家宽 ').rule === 'GEOSITE,openai,🏠 落地家宽', 'A2 类型大写 + 去空格');
  check(validateCustomRule('GEOIP,US,🚀 节点选择,no-resolve').rule === 'GEOIP,US,🚀 节点选择,no-resolve', 'A3 带 no-resolve 合法');
  check(validateCustomRule('IP-CIDR,1.2.3.0/24,DIRECT').rule === 'IP-CIDR,1.2.3.0/24,DIRECT', 'A4 IP-CIDR 合法');
  check(validateCustomRule('MATCH,🚀 节点选择').rule === 'MATCH,🚀 节点选择', 'A5 MATCH 合法且目标可含空格');
  check(validateCustomRule('  # a comment  ').rule === '# a comment', 'A6 注释行原样保留（去首尾空格）');
  check(!!validateCustomRule('BADTYPE,x,DIRECT').error, 'A7 未知类型被拒');
  check(!!validateCustomRule('DOMAIN,example.com').error, 'A8 字段不足被拒');
  check(!!validateCustomRule('DOMAIN,exa mple.com,DIRECT').error, 'A9 值含空格被拒');
  check(!!validateCustomRule('DOMAIN,example.com,DIRECT,foo').error, 'A10 非法附加参数被拒');
  check(!!validateCustomRule('MATCH,🚀 节点选择,extra').error, 'A11 MATCH 多段被拒');
  check(!!validateCustomRule('DOMAIN,example.com,').error, 'A12 缺策略被拒');
  check(!!validateCustomRule('').error && !!validateCustomRule(null).error, 'A13 空/非字符串被拒');

  const r = validateCustomRules(['geosite,openai,🏠 落地家宽', 'GEOSITE,openai,🏠 落地家宽', 'BAD,x,DIRECT', '# c', 'GEOIP,US,DIRECT,no-resolve']);
  check(r.rules.length === 3 && r.invalid.length === 1 && r.invalid[0].index === 3, 'A14 批量校验：去重 + 报出第 3 条非法');
  check(JSON.stringify(normalizeCustomRules(['a,b,c', 'GEOSITE,openai,DIRECT'])) === JSON.stringify(['GEOSITE,openai,DIRECT']), 'A15 normalize 丢弃非法项');
  check(normalizeCustomRules(null).length === 0 && normalizeCustomRules([1, {}, null]).length === 0, 'A16 normalize 容错');

  const many = Array.from({ length: 210 }, (_, i) => `DOMAIN,d${i}.example.com,DIRECT`);
  const capped = validateCustomRules(many);
  check(capped.rules.length === 200 && capped.invalid.some((x) => x.error.includes('超过上限')), 'A17 超过 200 条上限被拒');

  const rendered = renderCustomRules(['GEOSITE,openai,🏠 落地家宽', '# 注释']);
  check(rendered[0].includes('自定义规则') && rendered[1] === '  - GEOSITE,openai,🏠 落地家宽' && rendered[2] === '  # 注释', 'A18 renderCustomRules 输出缩进正确');
  check(renderCustomRules([]).length === 0 && renderCustomRules(null).length === 0, 'A19 空规则 -> 空数组');

  // 渲染集成
  const FAKE_PROXIES = '\n  - name: "AmneziaWG-1"\n    type: socks5\n    server: 127.0.0.1\n    port: 1080';
  const dataLines = (yaml) => yaml.split('\n').filter((l) => !/^\s*#/.test(l));

  const base = renderMihomoConfig(MIHOMO_TEMPLATE, { proxies: FAKE_PROXIES, nodeNames: ['AmneziaWG-1'], vpnGateNames: ['JP住宅-1'] });
  const baseData = dataLines(base);
  check(!base.includes('__CUSTOM_RULES__'), 'A20 无自定义规则：占位行整行删除');
  check(!base.split('\n').some((l) => l.trim() === '' && false), 'A21 noop');
  const iCn0 = baseData.findIndex((l) => l.trim() === '- RULE-SET,cn-ip,DIRECT,no-resolve');
  const iAi0 = baseData.findIndex((l) => l.trim() === '- RULE-SET,landing-ai,🏠 落地家宽');
  // 直连补丁会在 cn-ip 之后插入 GEOIP,CN,DIRECT,no-resolve 兜底行；有则跳过它再比 landing-ai
  const fallback0 = baseData[iCn0 + 1] && baseData[iCn0 + 1].trim() === '- GEOIP,CN,DIRECT,no-resolve' ? 1 : 0;
  check(iCn0 >= 0 && iAi0 === iCn0 + 1 + fallback0, 'A22 无自定义规则：cn-ip 后紧跟 landing-ai（无残留空规则）');

  const rules = [
    'GEOSITE,openai,🏠 落地家宽',
    'GEOIP,US,🚀 节点选择,no-resolve',
    'DOMAIN-SUFFIX,example.com,DIRECT',
    '# 末尾注释',
  ];
  const yaml = renderMihomoConfig(MIHOMO_TEMPLATE, { proxies: FAKE_PROXIES, nodeNames: ['AmneziaWG-1'], vpnGateNames: ['JP住宅-1'], customRules: rules });
  const data = dataLines(yaml);
  const idx = (needle) => data.findIndex((l) => l.trim() === needle);
  const iCn = idx('- RULE-SET,cn-ip,DIRECT,no-resolve');
  const fallback = data[iCn + 1] && data[iCn + 1].trim() === '- GEOIP,CN,DIRECT,no-resolve' ? 1 : 0;
  const iR1 = idx('- GEOSITE,openai,🏠 落地家宽');
  const iR2 = idx('- GEOIP,US,🚀 节点选择,no-resolve');
  const iR3 = idx('- DOMAIN-SUFFIX,example.com,DIRECT');
  const iAi = idx('- RULE-SET,landing-ai,🏠 落地家宽');
  const iProxy = idx('- RULE-SET,proxy-domain,🚀 节点选择');
  check(iCn >= 0 && iR1 === iCn + 1 + fallback && iR2 === iR1 + 1 && iR3 === iR1 + 2, 'A23 自定义规则按顺序紧跟 cn-ip');
  check(iAi > iR3 && iProxy > iAi, 'A24 自定义规则在落地敏感规则与 proxy-domain 之前（优先命中）');
  check(yaml.split('\n').some((l) => l === '  # 末尾注释'), 'A25 注释行以相同缩进原样写入');
  check(!yaml.includes('__CUSTOM_RULES__') && !data.some((l) => /__[A-Z0-9_]+__/.test(l)), 'A26 占位符不残留');
  check(data.filter((l) => l.trim() === '- GEOSITE,openai,🏠 落地家宽').length === 1, 'A27 自定义规则只出现 1 次');
  check(renderMihomoConfig(MIHOMO_TEMPLATE, { proxies: FAKE_PROXIES, nodeNames: ['AmneziaWG-1'], vpnGateNames: ['JP住宅-1'], customRules: ['BADTYPE,x,DIRECT'] }).includes('BADTYPE') === false, 'A28 渲染时非法规则被忽略');
  check(renderMihomoConfig(MIHOMO_TEMPLATE, { proxies: FAKE_PROXIES, nodeNames: ['AmneziaWG-1'], vpnGateNames: [] , customRules: rules }).includes('__CUSTOM_RULES__') === false, 'A29 无落地节点 + 有自定义规则也能正常渲染');
}

/* ============================ B) admin/rules.js（mini DOM） ============================ */
{
  const code = fs.readFileSync(path.join(root, 'admin', 'rules.js'), 'utf8');

  class El {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.listeners = {};
      this._text = '';
      this.className = '';
      this.hidden = false;
      this.style = {};
      this.value = '';
      this.type = '';
      this.title = '';
      this.disabled = false;
      this.checked = false;
    }
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; }
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
    dispatch(ev) {
      const event = { type: ev, target: this };
      for (const fn of this.listeners[ev] || []) fn(event);
    }
    focus() { /* noop */ }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
  }

  const byId = {};
  for (const id of ['rules-body', 'rules-status', 'btn-rules-expert', 'btn-rules-save', 'btn-rules-reload']) {
    byId[id] = new El(id.startsWith('btn') ? 'button' : (id === 'rules-status' ? 'p' : 'div'));
  }
  const document = {
    readyState: 'complete',
    body: new El('body'),
    getElementById: (id) => byId[id] || null,
    createElement: (tag) => new El(tag),
    addEventListener: () => {},
  };

  const calls = [];
  let serverRules = [];
  const fetchMock = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    calls.push({ url, method, body: init.body ? JSON.parse(init.body) : null });
    if (method === 'POST') {
      const body = JSON.parse(init.body);
      serverRules = body.rules.map((r) => (r.startsWith('#') ? r : r.split(',').map((s, i) => (i === 0 ? s.toUpperCase() : s)).join(',')));
    }
    return { status: 200, ok: true, json: async () => ({ ok: true, rules: serverRules.slice() }) };
  };

  const win = { document, location: { replace: () => {} }, fetch: fetchMock, JSON, String, Array, Error, Object, Promise };
  win.window = win;
  win.globalThis = win;
  const ctx = vm.createContext(win);
  vm.runInContext(code, ctx);

  const flush = () => new Promise((r) => setTimeout(r, 0));
  await flush();

  const all = (rootEl, pred, out = []) => {
    if (pred(rootEl)) out.push(rootEl);
    for (const c of rootEl.children) all(c, pred, out);
    return out;
  };
  const body = byId['rules-body'];
  const status = byId['rules-status'];
  const btnExpert = byId['btn-rules-expert'];
  const btnSave = byId['btn-rules-save'];
  const btnReload = byId['btn-rules-reload'];

  check(calls.length === 1 && calls[0].method === 'GET', 'B1 初始化即 GET 读取规则');
  check(body.children.length >= 4, 'B2 骨架已构建（工具栏/快捷区/添加区/当前列表/专家区）');
  check(body.textContent.includes('ChatGPT') && body.textContent.includes('＋'), 'B3 快捷开关渲染（＋ 前缀）');
  check(status.textContent.includes('已载入 0 条'), 'B4 状态栏提示已载入');

  const findChip = (label) => all(body, (e) => /rule-chip/.test(e.className) && e.textContent.includes(label))[0];
  const chatgpt = findChip('ChatGPT');
  check(!!chatgpt, 'B5 找到 ChatGPT 快捷开关');
  chatgpt.dispatch('click');
  check(status.textContent.includes('尚未保存'), 'B6 点 ＋ 后提示尚未保存');
  const chatgptActive = findChip('ChatGPT');
  check(/active/.test(chatgptActive.className) && chatgptActive.textContent.startsWith('－'), 'B7 已添加的开关变为 － 且高亮');
  const curBox = () => all(body, (e) => e.className === 'rules-current')[0];
  check(curBox().textContent.includes('当前自定义规则（1 条') && curBox().textContent.includes('GEOSITE,openai,🏠 落地家宽'), 'B8 当前列表显示新规则');
  chatgptActive.dispatch('click');
  check(!curBox().textContent.includes('GEOSITE,openai,🏠 落地家宽') && curBox().textContent.includes('当前自定义规则（0 条'), 'B9 再点 － 规则被移除');
  check(findChip('ChatGPT').textContent.startsWith('＋'), 'B10 移除后恢复 ＋');

  // 自定义添加：DOMAIN + example.com + 🚀 节点选择
  const form = all(body, (e) => e.className === 'rules-form')[0];
  const [typeSel, valueInput, , addTargetSel] = form.children;
  const addBtn = all(form, (e) => e.tagName === 'BUTTON')[0];
  typeSel.value = 'DOMAIN';
  typeSel.dispatch('change');
  valueInput.value = 'example.com';
  addTargetSel.value = '🚀 节点选择';
  addBtn.dispatch('click');
  check(curBox().textContent.includes('DOMAIN,example.com,🚀 节点选择'), 'B11 自定义添加 DOMAIN 规则成功');
  typeSel.value = 'GEOIP';
  typeSel.dispatch('change');
  const noResolve = all(form, (e) => e.tagName === 'INPUT' && e.type === 'checkbox')[0];
  check(noResolve.checked === true, 'B12 选 GEOIP 时 no-resolve 自动勾选');
  valueInput.value = 'US';
  addBtn.dispatch('click');
  check(curBox().textContent.includes('当前自定义规则（2 条') && curBox().textContent.includes('GEOIP,US,🚀 节点选择,no-resolve'), 'B13 GEOIP 规则带 no-resolve');
  valueInput.value = 'US';
  addBtn.dispatch('click');
  check(status.textContent.includes('已经在列表里'), 'B14 重复添加被拒并提示');
  valueInput.value = 'bad value';
  addBtn.dispatch('click');
  check(status.textContent.includes('不能包含空格'), 'B15 非法值被拒并提示');

  // 保存
  const before = calls.length;
  btnSave.dispatch('click');
  await flush();
  const post = calls.slice(before).find((c) => c.method === 'POST');
  check(!!post && Array.isArray(post.body.rules) && post.body.rules.length === 2, 'B16 保存 POST { rules: [...] }（2 条）');
  check(status.textContent.includes('已保存 2 条'), 'B17 保存成功状态提示');

  // 专家模式
  btnExpert.dispatch('click');
  const textarea = all(body, (e) => e.tagName === 'TEXTAREA')[0];
  const expertBox = all(body, (e) => e.className === 'rules-expert')[0];
  const quickBox = all(body, (e) => e.className === 'rules-quick')[0];
  check(expertBox.hidden === false && quickBox.hidden === true, 'B18 专家模式：显示文本域、隐藏快捷区');
  check(btnExpert.textContent === '简单模式', 'B19 按钮文字切为「简单模式」');
  check(textarea.value === 'DOMAIN,example.com,🚀 节点选择\nGEOIP,US,🚀 节点选择,no-resolve', 'B20 文本域载入当前规则');
  textarea.value += '\n# 专家添加的注释\nGEOSITE,youtube,🏠 落地家宽';
  textarea.dispatch('input');
  const before2 = calls.length;
  btnSave.dispatch('click');
  await flush();
  const post2 = calls.slice(before2).find((c) => c.method === 'POST');
  check(!!post2 && post2.body.rules.length === 4 && post2.body.rules.includes('GEOSITE,youtube,🏠 落地家宽') && post2.body.rules.includes('# 专家添加的注释'), 'B21 专家模式保存：提交文本域解析后的 4 条规则');
  btnExpert.dispatch('click');
  check(findChip('YouTube').textContent.startsWith('－'), 'B22 切回简单模式：新增的 YouTube 显示为已添加 －');

  // 重新载入
  const before3 = calls.length;
  btnReload.dispatch('click');
  await flush();
  check(calls.slice(before3).some((c) => c.method === 'GET'), 'B23 重新载入触发 GET');

  // 401 跳转
  let replaced = '';
  const win2 = { document: { readyState: 'complete', getElementById: () => null, createElement: (t) => new El(t), addEventListener: () => {} }, location: { replace: (u) => { replaced = u; } }, fetch: fetchMock, JSON, String, Array, Error, Object, Promise };
  const ctx2 = vm.createContext(win2);
  vm.runInContext(code, ctx2); // 无 rules-body：init 直接返回，不报错
  check(replaced === '', 'B24 页面无 rules-body 时不初始化也不报错');

  // 保存成功的 toast 浮层
  const region = document.body.children.find((c) => c.className === 'toast-region');
  const lastToast = region && region.children[region.children.length - 1];
  check(!!lastToast && lastToast.className === 'toast is-ok' && lastToast.textContent.includes('已保存'), 'B27 保存成功弹出 toast 提示（toast is-ok）');

  // 快捷开关搜索框 + 扩展预设
  const filterInput = all(body, (e) => /rules-filter/.test(e.className))[0];
  check(!!filterInput, 'B28 工具栏有快捷开关搜索框');
  filterInput.value = 'discord';
  filterInput.dispatch('input');
  check(!!findChip('Discord') && !findChip('YouTube'), 'B29 搜索过滤：只显示匹配的开关');
  filterInput.value = '';
  filterInput.dispatch('input');
  check(!!findChip('YouTube') && !!findChip('Pornhub') && !!findChip('德国 DE') && !!findChip('Claude'), 'B30 清空搜索恢复全部开关（含新增预设）');
  filterInput.value = 'zzzz-nothing';
  filterInput.dispatch('input');
  check(body.textContent.includes('没有匹配'), 'B31 无匹配时给出提示');
  filterInput.value = '';
  filterInput.dispatch('input');
  findChip('Discord').dispatch('click');
  check(body.textContent.includes('GEOSITE,discord,🏠 落地家宽'), 'B32 新预设点击 ＋ 添加规则');
  findChip('Discord').dispatch('click');
  check(!body.textContent.includes('GEOSITE,discord,🏠 落地家宽'), 'B33 新预设再点 － 移除规则');
}

// 401 跳转逻辑（从源码断言替换目标）
{
  const code = fs.readFileSync(path.join(root, 'admin', 'rules.js'), 'utf8');
  check(code.includes('location.replace("/")'), 'B25 401 时跳转登录页（隐藏前缀改写依赖）');
  check(code.includes('var API = "/api/rules";'), 'B26 API 常量可被隐藏前缀改写');
}

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\nAll custom rules checks passed.');

