/** 从实际面板 JSON 生成折叠/展开布局示意，不登录飞书，也不读取机器人凭据。 */
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { chromium } from 'playwright';

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('用法：node scripts/preview-agent-plan.mjs panel.json preview.png');
const elements = JSON.parse(readFileSync(input, 'utf8'));
if (!Array.isArray(elements)) throw new Error('输入必须是面板元素数组');
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1380, height: 1200 }, deviceScaleFactor: 1 });
  await page.setContent(`<!doctype html><html lang="zh"><meta charset="utf-8"><style>
    *{box-sizing:border-box}body{margin:0;padding:24px;background:#f2f4f7;color:#1f2329;font:15px/1.5 sans-serif}
    h1{font-size:22px;margin:0 0 5px}p{margin:0 0 20px;color:#646a73}main{display:flex;gap:20px;align-items:flex-start}
    article{background:white;border:1px solid #dce0e5;border-radius:12px;overflow:hidden;width:656px;padding-bottom:14px}
    h2{font-size:18px;margin:0 0 8px;padding:14px 18px;background:#e9f0fe;color:#245bdb}.row{padding:6px 18px;white-space:pre-wrap;overflow-wrap:anywhere}
    details{margin:10px 14px 0;background:#f7f9fc;border:1px solid #dce0e5;border-radius:8px;padding-bottom:8px}
    summary{cursor:pointer;padding:12px;display:flex;justify-content:space-between;font-weight:600}summary:after{content:'⌄'}details[open] summary:after{content:'⌃'}
    details .row{font-size:14px;padding:6px 12px;border-top:1px solid #edf0f4}select{margin:8px 12px;width:calc(100% - 24px);padding:9px;border:1px solid #c4c9d1;border-radius:6px;background:white;color:#245bdb}
  </style><h1>Agent Plan · 会话卡片布局预览</h1><p>由实际面板 JSON 生成；左侧折叠，右侧展开。非飞书客户端截图。</p><main></main></html>`);
  await page.evaluate(rows => {
    const render = (row, parent, expanded) => {
      if (row.tag === 'div') {
        const div = document.createElement('div'); div.className = 'row'; div.textContent = row.text.content; parent.append(div);
      } else if (row.tag === 'collapsible_panel') {
        const panel = document.createElement('details'); panel.open = expanded;
        const title = document.createElement('summary'); title.textContent = row.header.title.content; panel.append(title);
        row.elements.forEach(child => render(child, panel, expanded)); parent.append(panel);
      } else if (row.tag === 'column_set') {
        row.columns.forEach(column => column.elements.forEach(child => render(child, parent, expanded)));
      } else if (row.tag === 'select_static') {
        const select = document.createElement('select');
        row.options.forEach(choice => { const option = document.createElement('option'); option.textContent = choice.text.content;
          option.value = choice.value; option.selected = choice.value === row.initial_option; select.append(option); });
        parent.append(select);
      }
    };
    for (const expanded of [false, true]) {
      const card = document.createElement('article'), title = document.createElement('h2');
      title.textContent = expanded ? '展开模型与额度 ↑' : '本会话概览'; card.append(title);
      rows.forEach(row => render(row, card, expanded)); document.querySelector('main').append(card);
    }
  }, elements);
  await page.evaluate(() => document.fonts.ready);
  const height = await page.evaluate(() => Math.ceil(document.querySelector('main').getBoundingClientRect().bottom + 24));
  await page.setViewportSize({ width: 1380, height: Math.min(height, 1600) });
  mkdirSync(dirname(resolve(output)), { recursive: true });
  await page.screenshot({ path: output });
  console.log(JSON.stringify({ output: resolve(output), width: 1380, height: Math.min(height, 1600) }));
} finally { await browser.close(); }
