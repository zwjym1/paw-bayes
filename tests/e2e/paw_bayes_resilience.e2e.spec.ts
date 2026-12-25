import { expect, test } from "@playwright/test";
import {
  assertIssuesClean,
  closeXray,
  openApp,
  openXray,
  snapshot,
  submitClue,
  trackPageIssues,
} from "./helpers";

test.describe("弱设备降级与首屏动线", () => {
  test("WebGL 不可用时切换列表模式，保留看区域—分任务—回报流程", async ({ page }) => {
    const issues = trackPageIssues(page);
    await page.addInitScript(() => {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
        if (/webgl/i.test(type)) return null;
        return (original as (this: HTMLCanvasElement, ...rest: unknown[]) => RenderingContext | null).call(this, type, ...args);
      } as typeof HTMLCanvasElement.prototype.getContext;
    });
    await openApp(page);

    await expect(page.locator("#fallback-panel")).toBeVisible();
    await expect(page.locator("#compat-notice")).toContainText("WebGL");
    await expect(page.locator("#compat-notice")).toContainText("列表模式");
    await expect(page.locator("#fallback-area-list .fallback-area")).toHaveCount(10);
    await expect(page.locator("#task-list .task")).toHaveCount(3);

    let snap = await snapshot(page);
    expect(snap.sceneAvailable).toBe(false);
    expect(snap.sceneStats.calls).toBe(0);

    // 看区域 → 分任务 → 回报
    await page.locator("#task-list .task [data-empty]").first().click();
    snap = await snapshot(page);
    expect(snap.excludedCount).toBe(1);

    await openXray(page);
    await expect(page.locator("#xray-top10 .xray-row")).toHaveCount(10);
    await closeXray(page);

    await page.locator("#task-list .task [data-found]").first().click();
    await expect(page.locator("#task-list")).toContainText("找到猫了");

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
    );
    expect(overflow).toBe(true);
    assertIssuesClean(issues);
  });

  test("无真实线索时提示先标记最后目击点，示例/实际状态可辨", async ({ page }) => {
    const issues = trackPageIssues(page);
    await openApp(page);

    await expect(page.locator("#flow-hint")).toContainText("预设示例");
    await expect(page.locator("#flow-hint")).toContainText("先标记最后目击点");
    await expect(page.locator("#map-title")).toContainText("先标记最后目击点");
    await expect(page.locator("#task-list")).toHaveAttribute("data-clue-state", "example");
    expect(
      await page.locator("#task-list .task").first().evaluate((el) => getComputedStyle(el).borderTopStyle),
    ).toBe("dashed");

    await submitClue(page, "东侧昨晚来了三只");
    await expect(page.locator("#task-list")).toHaveAttribute("data-clue-state", "live");
    await expect(page.locator("#flow-hint")).toContainText("实际线索");
    await expect(page.locator("#flow-hint .state-badge")).toHaveText("实际线索");
    expect(
      await page.locator("#task-list .task").first().evaluate((el) => getComputedStyle(el).borderTopStyle),
    ).toBe("solid");
    assertIssuesClean(issues);
  });

  test("赛跑面板紧邻展示多局模拟数据与负例，边界表述明确", async ({ page }) => {
    const issues = trackPageIssues(page);
    await openApp(page);
    await page.locator('[data-mode="race"]').click();
    await expect(page.locator("#race-hud")).toBeVisible();
    await expect(page.locator("#race-info")).toContainText("只展示调度与发现机制");
    await expect(page.locator("#race-info")).toContainText("不代表真实找回速度或平均表现");
    await expect(page.locator("#race-evidence")).toContainText("食堂扩散");
    await expect(page.locator("#race-evidence")).toContainText("41.8%");
    await expect(page.locator("#race-evidence")).toContainText("42.8%");
    await expect(page.locator("#race-evidence")).toContainText("负例");
    await expect(page.locator("#race-evidence")).toContainText("21 项外部指标仅 3 项一致");

    const evidenceFollowsHud = await page.evaluate(() => {
      const hud = document.querySelector("#blind")!;
      const evidence = document.querySelector("#race-evidence")!;
      return Boolean(hud.compareDocumentPosition(evidence) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    expect(evidenceFollowsHud).toBe(true);

    await page.locator('[data-mode="xray"]').click();
    await expect(page.locator("#xray-drawer")).toContainText("21 项外部指标仅 3 项一致，其余未复现");
    await expect(page.locator("#xray-drawer")).not.toContainText("挂起");
    assertIssuesClean(issues);
  });
});
