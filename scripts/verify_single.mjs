// 用 Chromium 以 file:// 直接打开 dist-single/index.html 实测首屏、3D 校园与分兵卡交互，并检查控制台零 error。
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const htmlPath = path.join(root, 'dist-single', 'index.html');
if (!existsSync(htmlPath)) {
  console.error(`未找到单文件产物: ${htmlPath}，请先执行 npm run build:single`);
  process.exit(1);
}
const url = pathToFileURL(htmlPath).href;

const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  ✓ ${name}`);
  else {
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
    failures.push(name);
  }
};

const errors = [];
const browser = await chromium.launch({
  headless: true,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
  });
  page.on('requestfailed', (r) =>
    errors.push(`requestfailed: ${r.url()} (${r.failure()?.errorText ?? 'unknown'})`),
  );

  console.log(`[verify:single] 打开 ${url}`);
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(
    () => window.__pawBayes?.getSnapshot().topN.length === 10,
    undefined,
    { timeout: 15_000 },
  );

  // 首次打开自动出现引导教程，可跳过且不残留遮罩节点
  let tourSeen = false;
  try {
    await page.locator('.tour-layer').waitFor({ state: 'visible', timeout: 3000 });
    tourSeen = true;
  } catch {
    tourSeen = false;
  }
  check('首次打开自动出现引导教程', tourSeen);
  if (tourSeen) {
    await page.locator('.tour-skip').click();
    await page.waitForFunction(
      () => !document.querySelector('.tour-layer') && !document.querySelector('.tour-hole'),
      undefined,
      { timeout: 3000 },
    );
    check('点击跳过立即关闭且无残留遮罩', true);
  }

  // 首屏与先验数据
  const snapshot = await page.evaluate(() => window.__pawBayes.getSnapshot());
  check('默认模式为实战指挥', snapshot.mode === 'command', snapshot.mode);
  check('默认预设 preset_1', snapshot.presetId === 'preset_1', snapshot.presetId);
  check('Top-N 10 个候选点', snapshot.topN.length === 10);
  check('Σα 先验 20', Math.abs(snapshot.alphaTotal - 20) < 1e-9, String(snapshot.alphaTotal));
  check('初始零观测', snapshot.totalObservations === 0, String(snapshot.totalObservations));
  check('三套预设按钮', (await page.locator('#preset-list .preset-btn').count()) === 3);

  // 3D 校园
  const canvasBox = await page.locator('#scene-canvas').boundingBox();
  check(
    '3D 画布铺满主区域',
    !!canvasBox && canvasBox.width > 400 && canvasBox.height > 300,
    JSON.stringify(canvasBox),
  );
  const glInfo = await page.evaluate(() => {
    const canvas = document.querySelector('#scene-canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    return {
      hasGl: !!gl,
      lost: gl ? gl.isContextLost() : null,
      width: gl?.drawingBufferWidth ?? 0,
      height: gl?.drawingBufferHeight ?? 0,
    };
  });
  check(
    'WebGL 上下文可用且未丢失',
    glInfo.hasGl && glInfo.lost === false && glInfo.width > 0 && glInfo.height > 0,
    JSON.stringify(glInfo),
  );
  await page.waitForTimeout(400);
  const sceneStats = await page.evaluate(() => window.__pawBayes.getSnapshot().sceneStats);
  check(
    '3D 场景已实际绘制（calls/triangles/geometries > 0）',
    sceneStats.calls > 0 && sceneStats.triangles > 0 && sceneStats.geometries > 0,
    JSON.stringify(sceneStats),
  );

  // 3D 拖动旋转（OrbitControls）
  const cx = canvasBox.x + canvasBox.width / 2;
  const cy = canvasBox.y + canvasBox.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 120, cy + 30, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  const afterDrag = await page.evaluate(() => window.__pawBayes.getSnapshot().sceneStats);
  check('拖动旋转后 3D 场景仍在绘制', afterDrag.calls > 0 && afterDrag.triangles > 0, JSON.stringify(afterDrag));

  // 分兵卡
  const cardCount = await page.locator('#task-list .task').count();
  check('分兵卡 ≥ 1 张', cardCount > 0, `count=${cardCount}`);
  const firstCard = page.locator('#task-list .task').first();
  const firstCardText = (await firstCard.innerText()).trim();
  check('分兵卡含号位与任务说明', firstCardText.includes('号位'), firstCardText.split('\n')[0]);
  const statusBefore = (await page.locator('#status-pill-text').innerText()).trim();
  await firstCard.locator('[data-empty]').click();
  await page.waitForFunction(() => !document.querySelector('#toast')?.hidden, undefined, {
    timeout: 5000,
  });
  const toastText = (await page.locator('#toast').innerText()).trim();
  check('点「已搜过没猫」出现 toast 反馈', toastText.length > 0, toastText);
  const statusAfter = (await page.locator('#status-pill-text').innerText()).trim();
  check('分兵轮次推进', statusBefore !== statusAfter, `${statusBefore} -> ${statusAfter}`);
  const afterEmpty = await page.evaluate(() => window.__pawBayes.getSnapshot());
  check('空搜记入已排查 1 处', afterEmpty.excludedCount === 1, String(afterEmpty.excludedCount));

  // 快速开局：展开后切换预设（3D 地形与分兵卡同步重算）
  await page.locator('#quick-start summary').click();
  await page.locator('.preset-btn[data-preset-id="preset_2"]').click();
  await page.waitForFunction(
    () => document.querySelector('#preset-summary')?.textContent?.includes('雨夜灌木'),
    undefined,
    { timeout: 10_000 },
  );
  check('切换预设到雨夜灌木', true);
  await page.waitForFunction(
    () => window.__pawBayes.getSnapshot().presetId === 'preset_2',
    undefined,
    { timeout: 10_000 },
  );
  const preset2 = await page.evaluate(() => window.__pawBayes.getSnapshot());
  check('预设 2 Top-N 第 2 名为 cell_7_3', preset2.topN[1]?.siteId === 'cell_7_3', JSON.stringify(preset2.topN.map((s) => s.siteId)));
  check('切预设后分兵卡重新生成', preset2.cards.length > 0, `count=${preset2.cards.length}`);

  // X-Ray 透视抽屉（Top-10 列表）
  await page.locator('#xray-toggle').click();
  await page.waitForFunction(
    () => document.querySelectorAll('#xray-top10 .xray-row').length === 10,
    undefined,
    { timeout: 10_000 },
  );
  check('X-Ray 透视 Top-10 渲染 10 行', await page.locator('#xray-drawer').isVisible());
  await page.locator('#xray-close').click();
  await page.waitForFunction(() => document.querySelector('#xray-drawer')?.hidden === true, undefined, {
    timeout: 10_000,
  });
  check('X-Ray 关闭回到实战指挥', await page.locator('#task-list').isVisible());

  // 线索输入（自然语言）→ 后验与分兵卡刷新
  await page.locator('#nlp-input').fill('东侧昨晚来了三只');
  await page.locator('#nlp-submit').click();
  await page.waitForFunction(
    () => Math.abs(window.__pawBayes.getSnapshot().alphaTotal - 23) < 1e-9,
    undefined,
    { timeout: 10_000 },
  );
  const afterClue = await page.evaluate(() => window.__pawBayes.getSnapshot());
  check('提交线索后 Σα 更新为 23', true);
  check('累计观测 3.00', Math.abs(afterClue.totalObservations - 3) < 1e-9, String(afterClue.totalObservations));

  await page.waitForTimeout(300);
} finally {
  await browser.close();
}

console.log(`[verify:single] 控制台 error 数: ${errors.length}`);
for (const item of errors) console.log(`  ! ${item}`);
if (errors.length) failures.push('控制台零 error');

if (failures.length) {
  console.error(`[verify:single] FAIL: ${failures.join('；')}`);
  process.exit(1);
}
console.log('[verify:single] PASS: file:// 首屏、3D 校园与分兵卡交互正常，控制台零 error');
