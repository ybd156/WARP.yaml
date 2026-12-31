#!/usr/bin/env node
// 管理面板品牌补丁测试（不联网）：
//   - 源码链接指向本 fork（index.html 顶栏 1 处；login.html 顶栏 + 页脚 2 处）
//   - v2rayNG 支持已整体移除：index.html / app.js 不再出现 v2ray 入口
//   - 原有 Clash / 小火箭导入逻辑保留

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexFile = path.join(root, 'admin', 'index.html');
const loginFile = path.join(root, 'admin', 'login.html');
const appFile = path.join(root, 'admin', 'app.js');

const UPSTREAM_REPO = 'https://github.com/CMToolbox/Warp.yaml';
const FORK_REPO = 'https://github.com/ybd156/WARP.yaml';

let failed = 0;
function check(id, cond, detail) {
  if (cond) {
    console.log(`  ok ${id}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${id}${detail ? ' — ' + detail : ''}`);
  }
}

function readLf(p) {
  return fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
}

const indexHtml = readLf(indexFile);
check('S1 index.html 无上游源码链接', !indexHtml.includes(UPSTREAM_REPO));
check('S2 index.html 顶栏源码链接指向本 fork（上游新版页脚已无源码链接）', indexHtml.split(`href="${FORK_REPO}"`).length - 1 === 1 && indexHtml.includes('class="topbar-link" href="' + FORK_REPO + '"'));
const iClash = indexHtml.indexOf('id="btn-import-clash"');
const iSr = indexHtml.indexOf('id="btn-import-shadowrocket"');
check('S3 按钮 Clash → 小火箭', iClash >= 0 && iSr > iClash);
check('S4 index.html 不再有 v2ray 按钮', !/2ray/i.test(indexHtml));

const srStart = indexHtml.indexOf('<button class="btn" id="btn-import-shadowrocket"');
const srBlock = indexHtml.slice(srStart, indexHtml.indexOf('</button>', srStart) + 9);
check('S5 小火箭按钮块未被破坏', srBlock.includes('导入小火箭') && srBlock.includes('disabled'));

const loginHtml = readLf(loginFile);
check('S6 login.html 无上游源码链接', !loginHtml.includes(UPSTREAM_REPO));
check('S7 login.html 顶栏+页脚均指向本 fork', loginHtml.split(`href="${FORK_REPO}"`).length - 1 === 2);

const appJs = readLf(appFile);
check('S8 app.js 无 v2ray 残留', !/2ray/i.test(appJs));
check('S9 原有 Clash/小火箭导入逻辑保留', appJs.includes('clash://install-config?url=') && appJs.includes('shadowrocket://add/sub://'));
check('S10 导入按钮绑定保留', appJs.includes('runSafely(importClash)') && appJs.includes('runSafely(importShadowrocket)'));

if (failed > 0) {
  console.error(`\n${failed} panel brand check(s) FAILED.`);
  process.exit(1);
}
console.log('\nAll panel brand checks passed.');
