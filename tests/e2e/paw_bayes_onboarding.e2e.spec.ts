import { expect, test, type Page } from "@playwright/test";
import { SEEN_KEY, assertIssuesClean, trackPageIssues } from "./helpers";

const STEP1 = "先看 3D 手办校园与概率热区：光雾越高的格子，猫越可能藏在那里，可拖动旋转、滚轮缩放。";
const STEP2 = "拿一张分兵任务卡：号位、地标与排查要点都写好了，照着去搜就行。";
const STEP3 = "搜完点「已搜过没猫」，该格暂时降权，只给你换新任务。其他人在途任务不变。";

let issues: ReturnType<typeof trackPageIssues>;

test.beforeEach(async ({ page }) => {
  issues = trackPageIssues(page);
});

test.afterEach(() => {
  assertIssuesClean(issues);
});

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

async function rectOf(page: Page, selector: string): Promise<Rect | null> {
  return page.evaluate((target) => {
    const el = document.querySelector(target);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
  }, selector);
}

async function holeCovers(page: Page, targetSelector: string): Promise<boolean> {
  const hole = await rectOf(page, ".tour-hole");
  const target = await rectOf(page, targetSelector);
  if (!hole || !target) return false;
  return (
    hole.width > 0 &&
    hole.height > 0 &&
    hole.left <= target.left + 1 &&
    hole.top <= target.top + 1 &&
    hole.right >= target.right - 1 &&
    hole.bottom >= target.bottom - 1
  );
}

async function assertCardFits(page: Page): Promise<void> {
  const viewport = page.viewportSize();
  expect(viewport).not.toBeNull();
  if (!viewport) return;
  const card = await rectOf(page, ".tour-card");
  expect(card).not.toBeNull();
  if (!card) return;
  expect(card.width).toBeGreaterThan(240);
  expect(card.height).toBeGreaterThan(70);
  expect(card.left).toBeGreaterThanOrEqual(0);
  expect(card.top).toBeGreaterThanOrEqual(0);
  expect(card.right).toBeLessThanOrEqual(viewport.width + 1);
  expect(card.bottom).toBeLessThanOrEqual(viewport.height + 1);
}

async function assertNoScroll(page: Page): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    scrollHeight: document.documentElement.scrollHeight,
    clientHeight: document.documentElement.clientHeight,
  }));
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
  expect(metrics.scrollHeight).toBeLessThanOrEqual(metrics.clientHeight + 1);
}

test.describe("PawBayes 首次打开引导教程", () => {
  test("首次自动出现三步聚光灯引导，可上一步/下一步/开始并清理遮罩", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator(".tour-layer")).toBeVisible();
    await expect(page.locator(".tour-card")).toBeVisible();
    await expect(page.locator(".tour-hole")).toHaveCount(1);
    await expect(page.locator(".tour-text")).toHaveText(STEP1);
    await expect(page.locator(".tour-skip")).toHaveText("跳过");
    await expect(page.locator(".tour-prev")).toHaveText("上一步");
    await expect(page.locator(".tour-next")).toHaveText("下一步");
    await expect(page.locator(".tour-step")).toHaveText("1 / 3");
    await expect(page.locator(".tour-prev")).toBeDisabled();
    expect(await holeCovers(page, "#area")).toBe(true);
    await assertCardFits(page);
    await assertNoScroll(page);

    // 第二步：高亮第一张分兵任务卡
    await page.locator(".tour-next").click();
    await expect(page.locator(".tour-text")).toHaveText(STEP2);
    await expect(page.locator(".tour-step")).toHaveText("2 / 3");
    await expect(page.locator(".tour-prev")).toBeEnabled();
    expect(await holeCovers(page, "#task-list .task")).toBe(true);
    await assertCardFits(page);
    await assertNoScroll(page);

    // 上一步回到第一步，再前进到第三步
    await page.locator(".tour-prev").click();
    await expect(page.locator(".tour-text")).toHaveText(STEP1);
    await expect(page.locator(".tour-prev")).toBeDisabled();
    await page.locator(".tour-next").click();
    await expect(page.locator(".tour-text")).toHaveText(STEP2);
    await page.locator(".tour-next").click();
    await expect(page.locator(".tour-text")).toHaveText(STEP3);
    await expect(page.locator(".tour-step")).toHaveText("3 / 3");
    await expect(page.locator(".tour-next")).toHaveText("开始");
    expect(await holeCovers(page, "#task-list .task [data-empty]")).toBe(true);
    await assertCardFits(page);
    await assertNoScroll(page);

    // 窗口 resize 后按真实 DOM 重新计算高亮锚点
    const viewport = page.viewportSize();
    expect(viewport).not.toBeNull();
    if (viewport) {
      await page.setViewportSize({ width: viewport.width - 120, height: viewport.height - 80 });
      await expect.poll(() => holeCovers(page, "#task-list .task [data-empty]"), { timeout: 3000 }).toBe(true);
      await assertCardFits(page);
      await assertNoScroll(page);

      await page.setViewportSize(viewport);
      await expect.poll(() => holeCovers(page, "#task-list .task [data-empty]"), { timeout: 3000 }).toBe(true);
      await assertCardFits(page);
    }

    // 最后一步「开始」关闭并记住已看过
    await page.locator(".tour-next").click();
    await expect(page.locator(".tour-layer")).toHaveCount(0);
    await expect(page.locator(".tour-hole")).toHaveCount(0);
    await expect(page.locator(".tour-card")).toHaveCount(0);
    expect(await page.evaluate((key) => localStorage.getItem(key), SEEN_KEY)).toBe("1");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("scene-canvas");
    await assertNoScroll(page);
  });

  test("跳过立即关闭，刷新后不再自动出现，? 可重开且 Esc 关闭", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator(".tour-layer")).toBeVisible();
    await expect(page.locator(".tour-text")).toHaveText(STEP1);

    await page.locator(".tour-skip").click();
    await expect(page.locator(".tour-layer")).toHaveCount(0);
    await expect(page.locator(".tour-hole")).toHaveCount(0);
    await expect(page.locator(".tour-card")).toHaveCount(0);
    await expect(page.locator(".tour-text")).toHaveCount(0);
    expect(await page.evaluate((key) => localStorage.getItem(key), SEEN_KEY)).toBe("1");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("scene-canvas");
    await assertNoScroll(page);

    // 刷新：已看过标记生效，不再自动弹出
    await page.reload();
    await expect(page.locator("#task-list .task")).toHaveCount(3);
    await page.waitForTimeout(350);
    await expect(page.locator(".tour-layer")).toHaveCount(0);
    await expect(page.locator(".tour-hole")).toHaveCount(0);

    // 右上角常驻入口可随时重看
    const help = page.locator("#tour-help");
    await expect(help).toBeVisible();
    await expect(help).toHaveText("? 教程");
    await expect(page.locator("#tour-demo")).toBeVisible();
    await help.click();
    await expect(page.locator(".tour-layer")).toBeVisible();
    await expect(page.locator(".tour-text")).toHaveText(STEP1);
    expect(await holeCovers(page, "#area")).toBe(true);
    await assertCardFits(page);

    // Esc 立即关闭且不残留遮罩节点
    await page.keyboard.press("Escape");
    await expect(page.locator(".tour-layer")).toHaveCount(0);
    await expect(page.locator(".tour-hole")).toHaveCount(0);
    await expect(page.locator(".tour-card")).toHaveCount(0);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("scene-canvas");
    await assertNoScroll(page);

    // 再次重开并跳过
    await help.click();
    await expect(page.locator(".tour-layer")).toBeVisible();
    await expect(page.locator(".tour-text")).toHaveText(STEP1);
    await page.locator(".tour-skip").click();
    await expect(page.locator(".tour-layer")).toHaveCount(0);
    await expect(page.locator(".tour-hole")).toHaveCount(0);
    await assertNoScroll(page);
  });

  test("自动演示自动走完三步并退出", async ({ page }) => {
    await page.addInitScript((key) => {
      try {
        localStorage.setItem(key, "1");
      } catch {
        // ignore
      }
    }, SEEN_KEY);
    await page.goto("/");
    await expect(page.locator("#task-list .task")).toHaveCount(3);
    await expect(page.locator(".tour-layer")).toHaveCount(0);

    await page.locator("#tour-demo").click();
    await expect(page.locator(".tour-layer")).toBeVisible();
    await expect(page.locator(".tour-text")).toHaveText(STEP1);
    await expect(page.locator(".tour-step")).toHaveText("1 / 3");
    await assertCardFits(page);

    await expect(page.locator(".tour-text")).toHaveText(STEP2, { timeout: 5000 });
    await expect(page.locator(".tour-step")).toHaveText("2 / 3");
    await assertCardFits(page);

    await expect(page.locator(".tour-text")).toHaveText(STEP3, { timeout: 5000 });
    await expect(page.locator(".tour-step")).toHaveText("3 / 3");
    await assertCardFits(page);

    await expect(page.locator(".tour-layer")).toHaveCount(0, { timeout: 5000 });
    await expect(page.locator(".tour-hole")).toHaveCount(0);
    expect(await page.evaluate((key) => localStorage.getItem(key), SEEN_KEY)).toBe("1");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("scene-canvas");
    await assertNoScroll(page);
  });
});
