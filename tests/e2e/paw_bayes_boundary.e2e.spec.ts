import { expect, test, type Page } from "@playwright/test";
import {
  assertIssuesClean,
  assertNormalized,
  cardCore,
  closeXray,
  expectToast,
  openApp,
  openXray,
  restartSession,
  selectPreset,
  snapshot,
  submitClue,
  topNCore,
  trackPageIssues,
} from "./helpers";

let issues: ReturnType<typeof trackPageIssues>;

test.beforeEach(async ({ page }) => {
  issues = trackPageIssues(page);
});

test.afterEach(() => {
  assertIssuesClean(issues);
});

async function expectUnchanged(page: Page, baseline: Awaited<ReturnType<typeof snapshot>>) {
  const snap = await snapshot(page);
  expect(snap.totalObservations).toBeCloseTo(baseline.totalObservations, 9);
  expect(snap.alphaTotal).toBeCloseTo(baseline.alphaTotal, 9);
  expect(snap.excludedCount).toBe(0);
  expect(snap.excluded).toEqual([]);
  expect(topNCore(snap)).toEqual(topNCore(baseline));
  expect(cardCore(snap)).toEqual(cardCore(baseline));
  expect(Math.abs(snap.posteriorMeanSum - 1)).toBeLessThanOrEqual(1e-9);
  expect(snap.cards).toHaveLength(3);
  await expect(page.locator("#task-list .task")).toHaveCount(3);
}

test.describe("PawBayes 边界与异常验收", () => {
  test("空输入与纯空白给出提示且不污染后验", async ({ page }) => {
    await openApp(page);
    const baseline = await snapshot(page);

    await page.locator("#nlp-submit").click();
    await expectToast(page, "请输入地点和线索");
    await expectUnchanged(page, baseline);

    await page.locator("#nlp-input").fill("   ");
    await page.locator("#nlp-submit").click();
    await expectToast(page, "请输入地点和线索");
    await expectUnchanged(page, baseline);

    await openXray(page);
    await expect(page.locator("#model-status")).toContainText(
      "Σα 先验 20.00 → 后验 20.00 · 观测 0.00",
    );
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page, baseline);
    await closeXray(page);
  });

  test("无法解析句子与负数计数进入 unresolved 且不更新后验", async ({ page }) => {
    await openApp(page);
    const baseline = await snapshot(page);

    await submitClue(page, "今天天气不错");
    await expectToast(page, "未解析");
    await expectUnchanged(page, baseline);

    await submitClue(page, "东侧来了 -3 只");
    await expectToast(page, "负数");
    await expect(page.locator("#toast")).toContainText("负数计数已拒绝");
    await expectUnchanged(page, baseline);

    await openXray(page);
    await expect(page.locator("#model-status")).toContainText(
      "Σα 先验 20.00 → 后验 20.00 · 观测 0.00",
    );
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await expect(page.locator("#model-status .changes")).toContainText("尚无线索更新");
    await assertNormalized(page, baseline);
    await closeXray(page);
  });

  test("与预设不匹配的区域名/越界格点不更新后验", async ({ page }) => {
    await openApp(page);
    const baseline = await snapshot(page);

    await submitClue(page, "cell_99_99 来了两只");
    await expectToast(page, "未解析");
    await expectUnchanged(page, baseline);

    await submitClue(page, "地下车库看到两只");
    await expectToast(page, "未解析");
    await expectUnchanged(page, baseline);

    await openXray(page);
    await expect(page.locator("#model-status")).toContainText("观测 0.00");
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page, baseline);
    await closeXray(page);
  });

  test("超大计数 1000 只显式受理并给出提示，归一化保持 1", async ({ page }) => {
    await openApp(page);

    await submitClue(page, "东侧来了 1000 只");
    await expectToast(page, "较大");
    await expect(page.locator("#toast")).toContainText("1000");

    let snap = await snapshot(page);
    expect(snap.totalObservations).toBeCloseTo(1000, 9);
    expect(snap.alphaTotal).toBeCloseTo(1020, 6);
    expect(Math.abs(snap.posteriorMeanSum - 1)).toBeLessThanOrEqual(1e-9);
    expect(snap.cards).toHaveLength(3);
    expect(snap.excludedCount).toBe(0);
    expect(snap.topN).toHaveLength(10);
    for (const row of snap.topN) {
      expect(row.x).toBeGreaterThanOrEqual(7);
    }
    expect(snap.cards.every((card) => card.confidenceBadge === "估计范围较窄")).toBe(true);

    await openXray(page);
    await expect(page.locator("#xray-top10 .xray-row")).toHaveCount(10);
    await expect(page.locator("#model-status")).toContainText(
      "Σα 先验 20.00 → 后验 1020.00 · 观测 1000.00",
    );
    await expect(page.locator("#zero-hint")).toContainText("当前累计 1000.00 条计数");
    await assertNormalized(page, snap);
    await closeXray(page);

    // 开始新行动：清空观测并恢复先验
    await restartSession(page);
    snap = await snapshot(page);
    expect(snap.totalObservations).toBeCloseTo(0, 9);
    expect(snap.alphaTotal).toBeCloseTo(20, 9);
    expect(snap.topN[0].siteId).toBe("cell_7_4");
    expect(snap.topN[9].siteId).toBe("cell_6_7");
    expect(snap.cards).toHaveLength(3);

    await openXray(page);
    await expect(page.locator("#model-status")).toContainText(
      "Σα 先验 20.00 → 后验 20.00 · 观测 0.00",
    );
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page, snap);
    await closeXray(page);
  });

  test("连续提交多条观测后数值不漂移，清空后恢复先验", async ({ page }) => {
    await openApp(page);
    const baseline = await snapshot(page);

    for (let round = 1; round <= 10; round += 1) {
      await submitClue(page, "东侧昨晚来了三只");
      const snap = await snapshot(page);
      expect(snap.totalObservations).toBeCloseTo(round * 3, 9);
      expect(snap.alphaTotal).toBeCloseTo(20 + round * 3, 9);
    }
    let snap = await snapshot(page);
    expect(snap.totalObservations).toBeCloseTo(30, 9);
    expect(snap.alphaTotal).toBeCloseTo(50, 9);
    expect(Math.abs(snap.posteriorMeanSum - 1)).toBeLessThanOrEqual(1e-9);

    for (let round = 1; round <= 5; round += 1) {
      await submitClue(page, "食堂昨天看到两只");
      const current = await snapshot(page);
      expect(current.totalObservations).toBeCloseTo(30 + round * 2, 9);
      expect(current.alphaTotal).toBeCloseTo(50 + round * 2, 9);
    }
    snap = await snapshot(page);
    expect(snap.totalObservations).toBeCloseTo(40, 9);
    expect(snap.alphaTotal).toBeCloseTo(60, 9);
    expect(Math.abs(snap.posteriorMeanSum - 1)).toBeLessThanOrEqual(1e-9);

    await openXray(page);
    await expect(page.locator("#model-status")).toContainText(
      "Σα 先验 20.00 → 后验 60.00 · 观测 40.00",
    );
    await expect(page.locator("#zero-hint")).toContainText("当前累计 40.00 条计数");
    const changesHtml = await page.locator("#model-status .changes").evaluate((el) => el.innerHTML);
    expect(changesHtml.split("<br>")).toHaveLength(15);
    await assertNormalized(page, snap);
    await closeXray(page);

    // 清空后恢复先验与初始 Top-N
    await restartSession(page);
    snap = await snapshot(page);
    expect(snap.totalObservations).toBeCloseTo(0, 9);
    expect(snap.alphaTotal).toBeCloseTo(20, 9);
    expect(snap.topN[0].siteId).toBe("cell_7_4");
    expect(snap.topN[9].siteId).toBe("cell_6_7");
    expect(cardCore(snap)).toEqual(cardCore(baseline));

    await openXray(page);
    await expect(page.locator("#model-status")).toContainText(
      "Σα 先验 20.00 → 后验 20.00 · 观测 0.00",
    );
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await expect(page.locator("#model-status .changes")).toContainText("尚无线索更新");
    await assertNormalized(page, snap);
    await closeXray(page);
  });

  test("切换预设后目标预设观测与后验重置（按预设隔离）", async ({ page }) => {
    await openApp(page);

    await submitClue(page, "东侧昨晚来了三只");
    let snap = await snapshot(page);
    expect(snap.totalObservations).toBeCloseTo(3, 9);
    expect(snap.alphaTotal).toBeCloseTo(23, 9);

    await selectPreset(page, "preset_2");
    await expect(page.locator("#preset-summary")).toContainText("雨夜灌木");
    snap = await snapshot(page);
    expect(snap.presetId).toBe("preset_2");
    expect(snap.totalObservations).toBeCloseTo(0, 9);
    expect(snap.alphaTotal).toBeCloseTo(20, 9);
    expect(snap.topN[0].siteId).toBe("cell_7_4");
    expect(snap.topN[1].siteId).toBe("cell_7_3");
    expect(snap.cards).toHaveLength(3);
    await openXray(page);
    await expect(page.locator("#model-status")).toContainText(
      "Σα 先验 20.00 → 后验 20.00 · 观测 0.00",
    );
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page, snap);
    await closeXray(page);

    await selectPreset(page, "preset_3");
    await expect(page.locator("#preset-summary")).toContainText("食堂周边");
    snap = await snapshot(page);
    expect(snap.presetId).toBe("preset_3");
    expect(snap.totalObservations).toBeCloseTo(0, 9);
    expect(snap.alphaTotal).toBeCloseTo(20, 9);
    expect(snap.topN[0].siteId).toBe("cell_8_4");
    await openXray(page);
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page, snap);
    await closeXray(page);

    // 按预设隔离：切回 preset_1 恢复其自身观测状态
    await selectPreset(page, "preset_1");
    await expect(page.locator("#preset-summary")).toContainText("校园综合");
    snap = await snapshot(page);
    expect(snap.presetId).toBe("preset_1");
    expect(snap.totalObservations).toBeCloseTo(3, 9);
    expect(snap.alphaTotal).toBeCloseTo(23, 9);
    await openXray(page);
    await expect(page.locator("#model-status")).toContainText(
      "Σα 先验 20.00 → 后验 23.00 · 观测 3.00",
    );
    await expect(page.locator("#zero-hint")).toContainText("当前累计 3.00 条计数");
    await assertNormalized(page, snap);
    await closeXray(page);
  });
});
