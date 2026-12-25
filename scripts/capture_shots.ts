import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from '@playwright/test';
import { createServer } from 'vite';
import type {} from '../src/main';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'verify_shots');
const PORT = 4184;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const VIEWPORTS = [
  { width: 1280, height: 720 },
  { width: 1440, height: 900 },
];

async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
}
const snapshot = (page: Page) => page.evaluate(() => window.__pawBayes!.getSnapshot());
const projectCell = (page: Page, x: number, y: number) =>
  page.evaluate(([gx, gy]) => window.__pawBayes!.projectCell(gx, gy), [x, y]);

async function captureViewport(browser: Awaited<ReturnType<typeof chromium.launch>>, viewport: typeof VIEWPORTS[number]) {
  const name = `${viewport.width}x${viewport.height}`;
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1, permissions: ['clipboard-read','clipboard-write'] });
  const page = await context.newPage();
  await page.addInitScript(() => {
    try { localStorage.setItem('paw-bayes.onboarding-guide.v1', '1'); } catch { /* ignore */ }
  });
  const errors: string[] = [];
  const check = (ok: boolean, message: string) => { if (!ok) errors.push(`${name}: ${message}`); };
  page.on('console', msg => { if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`); });
  page.on('pageerror', error => errors.push(`pageerror: ${error.message}`));
  const click = (selector: string) => page.locator(selector).click();
  const shot = async (stage: string) => {
    await settle(page);
    const file = `${stage}-${name}.png`;
    await page.screenshot({path: path.join(outDir, file)});
    console.log(`  ${file}`);
  };
  await page.goto(BASE_URL);
  await page.waitForFunction(() => Boolean(window.__pawBayes));
  await settle(page);
  const layout = await page.evaluate(() => {
    const rect = document.querySelector('#scene-canvas')!.getBoundingClientRect();
    const list = document.querySelector('#task-list')!;
    return {
      scroll: document.documentElement.scrollWidth > innerWidth + 1 || document.documentElement.scrollHeight > innerHeight + 1,
      ratio: rect.width * rect.height / (innerWidth * innerHeight),
      clipped: list.scrollHeight > list.clientHeight + 1,
      math: /后验|先验|概率|置信|势场|Dirichlet|命中率/.test(document.body.innerText),
    };
  });
  check(!layout.scroll && layout.ratio >= .85 && !layout.clipped && !layout.math, `初始布局异常：${JSON.stringify(layout)}`);
  const before = await snapshot(page);
  check(before.mode === 'command' && before.cards.length === 3 && before.volunteerCount === 3, '默认模式与人数');
  await shot('01_diorama-initial');
  await click('#drawer-toggle');
  check(!await page.locator('#drawer').isVisible(), '收起抽屉');
  await click('#drawer-toggle');
  await click('summary');
  await click('[data-count="5"]');
  check((await page.locator('.task').count()) === 5, '人数调至 5 人');
  await page.locator('[data-slot="5"]').hover();
  await click('[data-count="3"]');
  await click('[data-pin="sight"]');
  const point = await projectCell(page, 3, 4);
  await page.mouse.click(point.x, point.y);
  const afterPin = await snapshot(page);
  check(afterPin.totalObservations === before.totalObservations + 1, '目击落点未被接收');
  const feed = await page.locator('[data-pin="feed"]').boundingBox();
  if (!feed) throw new Error('缺少投喂点图钉');
  const drag = await projectCell(page, 6, 4);
  await page.mouse.move(feed.x + feed.width/2, feed.y + feed.height/2);
  await page.mouse.down();
  await page.mouse.move(drag.x, drag.y, { steps: 8 });
  await page.mouse.up();
  const afterDrag = await snapshot(page);
  check(afterDrag.totalObservations === afterPin.totalObservations + 2, '拖放投喂点未生效');
  await shot('02_pin-drop');
  await click('summary');
  for (const text of ['东侧食堂昨晚来了三只','刚在车棚听见叫声']) {
    await page.locator('#nlp-input').fill(text);
    await click('#nlp-submit');
  }
  const afterNlp = await snapshot(page);
  check(Math.abs(afterNlp.totalObservations - afterDrag.totalObservations - 4) < 1e-8, '自然语言线索未更新');
  for (const chip of await page.locator('.nlp-chip').all()) await chip.click();
  const beforeExclude = await snapshot(page);
  check(Math.abs(beforeExclude.totalObservations - afterNlp.totalObservations - 4) < 1e-8, '快捷线索有遗漏');
  await shot('03_nlp-update');
  await click('[data-empty="1"]');
  const afterExclude = await snapshot(page);
  const cleared = beforeExclude.cards[0];
  check(afterExclude.excluded.includes(cleared.siteId) && afterExclude.cards.every(c => c.siteId !== cleared.siteId), '销项未重排');
  check(afterExclude.topN[0].siteId !== beforeExclude.topN[0].siteId, '原首选格未重排');
  await click('#copy-dispatch');
  await page.getByText('已复制第 1 轮分兵指令，可直接粘贴到微信群。').waitFor();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  check(copied.includes('寻猫第 1 轮分兵') && copied.includes(`已排除：${cleared.landmarkTitle}`) &&
    afterExclude.cards.every(card => copied.includes(`${card.volunteerLabel}：去【${card.landmarkTitle}】`) && copied.includes(card.searchTip)), '剪贴板与分兵卡不一致');
  await shot('04_mine-exclude');
  await click('#xray-toggle');
  const drawerText = await page.locator('#xray-drawer').innerText();
  for (const needle of ['Top-10','后验均值','95% CI','Dirichlet','势场权重','校园漏水排查','户外应急搜救','园区设备巡检','verifiedBenchmarks','挂起','容差','3/21','180 分钟','空搜','→']) {
    check(drawerText.includes(needle), `透视抽屉缺少 ${needle}`);
  }
  check(await page.locator('#xray-top10 .ci i').count() === 10, '误差条数量不足');
  await shot('05_xray-drawer');
  await click('#xray-close');
  await page.keyboard.press('t');
  check((await snapshot(page)).modes.radar, '快捷键未切换雷达');
  await click('#drawer-toggle');
  await shot('06_thermal-radar');
  await page.keyboard.press('t');
  check(!(await snapshot(page)).modes.radar, '快捷键未关闭雷达');
  await click('[data-mode="race"]');
  await click('#speed-btn');
  check((await snapshot(page)).raceSpeed === 1, '未切换到 1 倍速');
  await click('#speed-btn');
  check((await snapshot(page)).raceSpeed === 2, '未切换到 2 倍速');
  const timer = page.evaluate(() => new Promise<number>(resolve => {
    document.querySelector('#race-main-btn')!.addEventListener('click', () => {
      const start = performance.now();
      const observer = new MutationObserver(() => {
        if (!document.querySelector<HTMLElement>('#scorecard')!.hidden) {
          observer.disconnect();
          resolve(performance.now() - start);
        }
      });
      observer.observe(document.querySelector('#scorecard')!, { attributes:true });
    }, {once:true});
  }));
  await click('#race-main-btn');
  await page.waitForFunction(() => window.__pawBayes!.getSnapshot().raceElapsed > 3);
  await shot('07_race-running');
  await page.locator('#scorecard').waitFor({state:'visible',timeout:15000});
  const wall = await timer;
  check(wall >= 9900 && wall <= 11500, `2 倍速实测 ${wall} ms`);
  const result = (await snapshot(page)).race;
  const score = await page.locator('#scorecard').innerText();
  check(result?.winner === 'bayes' && score.includes(`PawBayes ${result.bayesTime.toFixed(1)} 分钟找到`) &&
    score.includes('盲搜队 180 分钟超时未找到') && !score.includes('倍') && result.ratio === null, `赛果异常：${score}`);
  console.log(`  ${name}: race ${(wall/1000).toFixed(3)}s, ${score.split('\n').slice(0,3).join(' / ')}`);
  await shot('08_race-scorecard');
  await click('#score-close');
  await click('#race-reset-btn');
  await click('[data-mode="command"]');
  await click('summary');
  const cycle = async () => {
    for (const id of [2,3,1]) {
      await click(`[data-preset-id="preset_${id}"]`);
      await settle(page);
    }
    await page.keyboard.press('t');
    await settle(page);
    await page.keyboard.press('t');
    await click('#xray-toggle');
    await click('#xray-close');
    await click('[data-mode="race"]');
    await click('#race-main-btn');
    await settle(page);
    await click('#race-main-btn');
    check((await snapshot(page)).raceState === 'paused', '暂停未生效');
    await click('#race-main-btn');
    await click('#race-reset-btn');
    await click('[data-mode="command"]');
    await settle(page);
    return (await snapshot(page)).sceneStats;
  };
  const baseline = await cycle();
  for (let i = 0; i < 5; i++) {
    const stats = await cycle();
    check(baseline.geometries === stats.geometries && baseline.textures === stats.textures,
      `第 ${i+1} 轮 GPU 资源变化 ${JSON.stringify(baseline)} → ${JSON.stringify(stats)}`);
  }
  console.log(`  ${name}: canvas ${layout.ratio}, GPU ×5: ${baseline.geometries} geometries, ${baseline.textures} textures`);
  await click('summary');
  await click('[data-found="2"]');
  const found = (await snapshot(page)).found;
  check(found?.slotIndex === 2 && found.excludedCount === 1, '寻猫完结汇总不符');
  await shot('09_found');
  await click('#restart');
  const restarted = await snapshot(page);
  check(!restarted.found && !restarted.excludedCount && !restarted.totalObservations, '新行动没有重置');
  await context.close();
  return errors;
}

async function main() {
  mkdirSync(outDir, {recursive:true});
  const server = await createServer({root, server: {host:'127.0.0.1', port:PORT, strictPort:true}});
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await server.listen();
    browser = await chromium.launch({ headless:true });
    const errors: string[] = [];
    for (const viewport of VIEWPORTS) errors.push(...await captureViewport(browser, viewport));
    if (errors.length) throw new Error(errors.join('\n'));
    console.log('ALL CHECKS PASSED (zero console/page errors, zero scroll, WebGL memory stable)');
  } finally {
    await browser?.close();
    await server.close();
  }
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
