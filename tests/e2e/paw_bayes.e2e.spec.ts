import { expect, test, type Page } from "@playwright/test";
import {
  assertIssuesClean,
  assertNormalized,
  cardCore,
  closeXray,
  openApp,
  openXray,
  readXrayRows,
  restartSession,
  selectPreset,
  snapshot,
  submitClue,
  trackPageIssues,
  waitSettled,
} from "./helpers";

const PRESETS = [
  {
    id: "preset_1",
    shortName: "校园综合",
    betaFood: "1.4",
    betaHide: "2.4",
    topSites: [
      "cell_7_4",
      "cell_8_5",
      "cell_7_5",
      "cell_8_4",
      "cell_8_7",
      "cell_7_7",
      "cell_7_3",
      "cell_9_7",
      "cell_8_3",
      "cell_6_7",
    ],
  },
  {
    id: "preset_2",
    shortName: "雨夜灌木",
    betaFood: "0.6",
    betaHide: "3.6",
    topSites: [
      "cell_7_4",
      "cell_7_3",
      "cell_7_5",
      "cell_8_4",
      "cell_8_3",
      "cell_8_5",
      "cell_6_4",
      "cell_7_1",
      "cell_7_7",
      "cell_6_1",
    ],
  },
  {
    id: "preset_3",
    shortName: "食堂周边",
    betaFood: "2.8",
    betaHide: "1.8",
    topSites: [
      "cell_8_4",
      "cell_7_4",
      "cell_8_5",
      "cell_7_5",
      "cell_8_3",
      "cell_7_3",
      "cell_8_7",
      "cell_7_7",
      "cell_9_4",
      "cell_9_5",
    ],
  },
] as const;

let issues: ReturnType<typeof trackPageIssues>;

test.beforeEach(async ({ page }) => {
  issues = trackPageIssues(page);
});

test.afterEach(() => {
  assertIssuesClean(issues);
});

async function assertTopNMonotonic(page: Page) {
  const snap = await snapshot(page);
  expect(snap.topN).toHaveLength(10);
  for (let index = 0; index < snap.topN.length; index += 1) {
    const row = snap.topN[index];
    expect(row.rank).toBe(index + 1);
    expect(Number.isFinite(row.expectedValue)).toBe(true);
    expect(row.expectedValue).toBeCloseTo(row.posteriorMean * row.potentialFactor, 10);
    expect(row.variance).toBeGreaterThanOrEqual(0);
    expect(row.ciLower).toBeLessThanOrEqual(row.posteriorMean);
    expect(row.ciUpper).toBeGreaterThanOrEqual(row.posteriorMean);
    expect(row.ciLower).toBeGreaterThanOrEqual(0);
    expect(row.ciUpper).toBeLessThanOrEqual(1);
    if (index > 0) {
      const previous = snap.topN[index - 1];
      expect(previous.expectedValue).toBeGreaterThanOrEqual(row.expectedValue);
      if (previous.expectedValue === row.expectedValue) {
        expect(previous.siteId < row.siteId).toBe(true);
      }
    }
  }
  return snap;
}

test.describe("PawBayes 3D 指挥台核心验收", () => {
  test("三套预设切换后 3D 分兵卡与 Top-N 重算", async ({ page }) => {
    await openApp(page);

    for (const preset of PRESETS) {
      await selectPreset(page, preset.id);
      await expect(page.locator("#preset-summary")).toContainText(preset.shortName);
      await expect(page.locator("#preset-summary")).toContainText("3 人");

      const snap = await snapshot(page);
      expect(snap.presetId).toBe(preset.id);
      expect(snap.round).toBe(1);
      expect(snap.excludedCount).toBe(0);
      expect(snap.topN.map((row) => row.siteId)).toEqual([...preset.topSites]);
      expect(snap.cards).toHaveLength(3);
      expect(new Set(snap.cards.map((card) => card.siteId)).size).toBe(3);
      expect(new Set(snap.cards.map((card) => card.zoneId)).size).toBe(3);

      // 分兵任务卡：号位、地标、排查要点与置信徽标都来自当前预设
      const cards = page.locator("#task-list .task");
      await expect(cards).toHaveCount(3);
      const firstCard = cards.first();
      await expect(firstCard.locator(".slot")).toHaveText("1号位");
      await expect(firstCard).toHaveAttribute("data-site", snap.cards[0].siteId);
      await expect(firstCard.locator("h3")).toContainText(snap.cards[0].landmarkTitle);
      await expect(firstCard.locator("p")).toHaveText(snap.cards[0].searchTip);
      await expect(firstCard.locator(".badge")).toHaveText(snap.cards[0].confidenceBadge);
      await expect(firstCard.locator(".meta")).toContainText(snap.cards[0].terrainTag);
      await expect(firstCard.locator("[data-empty]")).toBeVisible();
      await expect(firstCard.locator("[data-found]")).toBeVisible();

      // 透视抽屉：Top-10 与模型状态随预设重算
      await openXray(page);
      const rows = await readXrayRows(page);
      expect(rows.map((row) => row.siteId)).toEqual([...preset.topSites]);
      expect(rows[0].rank).toBe(1);
      expect(rows[9].rank).toBe(10);
      await assertNormalized(page, snap);
      await expect(page.locator("#model-status")).toContainText(
        `βfood ${preset.betaFood} / βhide ${preset.betaHide}`,
      );
      await expect(page.locator("#model-status")).toContainText(
        "Σα 先验 20.00 → 后验 20.00 · 观测 0.00",
      );
      await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
      await closeXray(page);
    }

    // 预设切换确实改变排名：同一格在不同预设里的名次变化
    const rankOf = async (siteId: string) => {
      const rows = await readXrayRows(page);
      return rows.find((row) => row.siteId === siteId)?.rank;
    };

    await selectPreset(page, "preset_1");
    await openXray(page);
    expect(await rankOf("cell_7_4")).toBe(1);
    expect(await rankOf("cell_8_5")).toBe(2);
    expect(await rankOf("cell_7_3")).toBe(7);
    await closeXray(page);

    await selectPreset(page, "preset_2");
    await openXray(page);
    expect(await rankOf("cell_7_4")).toBe(1);
    expect(await rankOf("cell_7_3")).toBe(2);
    expect(await rankOf("cell_8_5")).toBe(6);
    await closeXray(page);

    await selectPreset(page, "preset_3");
    await openXray(page);
    expect(await rankOf("cell_8_4")).toBe(1);
    expect(await rankOf("cell_7_4")).toBe(2);
    await closeXray(page);

    await selectPreset(page, "preset_1");
    await openXray(page);
    expect(await rankOf("cell_7_4")).toBe(1);
    expect(await rankOf("cell_8_5")).toBe(2);
    await closeXray(page);
  });

  test("提交线索后累计观测与 Σα 变化且归一化校验恒为 1", async ({ page }) => {
    await openApp(page);

    await openXray(page);
    await expect(page.locator("#model-status")).toContainText(
      "Σα 先验 20.00 → 后验 20.00 · 观测 0.00",
    );
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page);
    await closeXray(page);

    let snap = await snapshot(page);
    expect(snap.totalObservations).toBeCloseTo(0, 9);
    expect(snap.alphaTotal).toBeCloseTo(20, 9);
    expect(snap.topN[0].siteId).toBe("cell_7_4");
    expect(snap.topN[9].siteId).toBe("cell_6_7");

    // 第一条：三只东侧线索
    await submitClue(page, "东侧昨晚来了三只");
    await expect(page.locator("#toast")).toContainText("已收到线索，分兵任务已更新");
    snap = await snapshot(page);
    expect(snap.totalObservations).toBeCloseTo(3, 9);
    expect(snap.alphaTotal).toBeCloseTo(23, 9);
    expect(snap.topN[0].siteId).toBe("cell_7_4");
    expect(snap.topN[0].expectedValue).toBeCloseTo(0.0588, 5);
    expect(snap.topN[9].siteId).toBe("cell_8_6");
    expect(snap.cards).toHaveLength(3);

    await openXray(page);
    const xrayRows = page.locator("#xray-top10 .xray-row");
    await expect(xrayRows).toHaveCount(10);
    await expect(xrayRows.last()).toHaveAttribute("data-site", "cell_8_6");
    await expect(xrayRows.last().locator(":scope > span").first()).toHaveText("10");
    await expect(page.locator("#norm-sum")).toHaveText("1.000000000000");
    await expect(page.locator("#model-status")).toContainText(
      "Σα 先验 20.00 → 后验 23.00 · 观测 3.00",
    );
    await expect(page.locator("#zero-hint")).toContainText("当前累计 3.00 条计数");
    await expect(page.locator("#model-status .changes")).toContainText("第 1 轮线索");
    await expect(page.locator("#model-status .changes")).toContainText("α");
    await assertNormalized(page, snap);
    await closeXray(page);

    // 第二条：再次提交，观测与 Σα 继续累计
    await submitClue(page, "东侧昨晚来了三只");
    await expect(page.locator("#toast")).toContainText("已收到线索，分兵任务已更新");
    snap = await snapshot(page);
    expect(snap.totalObservations).toBeCloseTo(6, 9);
    expect(snap.alphaTotal).toBeCloseTo(26, 9);
    expect(snap.cards).toHaveLength(3);

    await openXray(page);
    await expect(page.locator("#model-status")).toContainText(
      "Σα 先验 20.00 → 后验 26.00 · 观测 6.00",
    );
    const changesHtml = await page.locator("#model-status .changes").evaluate((el) => el.innerHTML);
    expect(changesHtml.split("<br>")).toHaveLength(2);
    await assertNormalized(page, snap);
    await closeXray(page);
    await assertTopNMonotonic(page);

    // 开始新行动清空观测：恢复先验与初始 Top-N
    await restartSession(page);
    snap = await snapshot(page);
    expect(snap.totalObservations).toBeCloseTo(0, 9);
    expect(snap.alphaTotal).toBeCloseTo(20, 9);
    expect(snap.topN[0].siteId).toBe("cell_7_4");
    expect(snap.topN[9].siteId).toBe("cell_6_7");
    expect(snap.cards).toHaveLength(3);
    await expect(page.locator("#task-list .task")).toHaveCount(3);

    await openXray(page);
    await expect(page.locator("#model-status")).toContainText(
      "Σα 先验 20.00 → 后验 20.00 · 观测 0.00",
    );
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await expect(page.locator("#model-status .changes")).toContainText("尚无线索更新");
    await assertNormalized(page, snap);
    await closeXray(page);
  });

  test("零观测时后验等于先验的提示正确", async ({ page }) => {
    await openApp(page);
    const baseline = await snapshot(page);

    await openXray(page);
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await expect(page.locator("#zero-hint")).toContainText("max |Δ后验均值| = 0.00e+0");
    await expect(page.locator("#model-status")).toContainText(
      "Σα 先验 20.00 → 后验 20.00 · 观测 0.00",
    );
    await assertNormalized(page, baseline);
    await closeXray(page);

    // 否定线索 = 零观测：不产生计数
    await submitClue(page, "北门投喂点这周没人");
    await expect(page.locator("#toast")).toContainText("零观测：后验保持不变");
    let snap = await snapshot(page);
    expect(snap.totalObservations).toBeCloseTo(0, 9);
    expect(snap.alphaTotal).toBeCloseTo(20, 9);
    expect(snap.excludedCount).toBe(0);
    expect(snap.topN.map((row) => row.siteId)).toEqual(baseline.topN.map((row) => row.siteId));
    expect(cardCore(snap)).toEqual(cardCore(baseline));

    await openXray(page);
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await expect(page.locator("#zero-hint")).toContainText("max |Δ后验均值| = 0.00e+0");
    await expect(page.locator("#model-status")).toContainText("观测 0.00");
    await expect(page.locator("#norm-sum")).toHaveText("1.000000000000");
    await expect(page.locator("#norm-status")).toHaveText("= 1 ✓");
    await closeXray(page);

    // 无地点无线索的噪声句：同样不更新后验
    await submitClue(page, "附近好像有动静");
    await expect(page.locator("#toast")).toContainText("未解析");
    snap = await snapshot(page);
    expect(snap.totalObservations).toBeCloseTo(0, 9);
    expect(snap.alphaTotal).toBeCloseTo(20, 9);
    expect(snap.excludedCount).toBe(0);
    expect(snap.topN.map((row) => row.siteId)).toEqual(baseline.topN.map((row) => row.siteId));
    expect(cardCore(snap)).toEqual(cardCore(baseline));

    await openXray(page);
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page, snap);
    await closeXray(page);
  });

  test("Top-N 排名与期望值单调一致，且与透视列表逐行对齐", async ({ page }) => {
    await openApp(page);

    const assertDomAligned = async () => {
      const snap = await assertTopNMonotonic(page);
      await openXray(page);
      const rows = await readXrayRows(page);
      expect(rows).toHaveLength(10);
      rows.forEach((row, index) => {
        const score = snap.topN[index];
        expect(row.rank).toBe(score.rank);
        expect(row.siteId).toBe(score.siteId);
        expect(row.coordText).toContain(`格(${score.x}, ${score.y}) · `);
        expect(row.coordText).toContain(`${(score.ciLower! * 100).toFixed(2)}% – ${(score.ciUpper! * 100).toFixed(2)}%`);
        expect(row.meanText).toBe(`${(score.posteriorMean * 100).toFixed(2)}%`);
        expect(score.ciLower).toBeDefined();
        expect(score.ciUpper).toBeDefined();
        expect(row.ciTitle).toBe(
          `${((score.ciLower ?? 0) * 100).toFixed(2)}% – ${((score.ciUpper ?? 0) * 100).toFixed(2)}%`,
        );
        expect(row.ciSegments).toBe(1);
        expect(row.ciMarkers).toBe(1);
        expect(row.title.length).toBeGreaterThan(0);
        expect(row.ciTitle.length).toBeGreaterThan(0);
      });
      await assertNormalized(page, snap);
      await closeXray(page);
    };

    for (const preset of PRESETS) {
      await selectPreset(page, preset.id);
      await expect(page.locator("#preset-summary")).toContainText(preset.shortName);
      await assertDomAligned();
    }

    await selectPreset(page, "preset_1");
    await submitClue(page, "东侧昨晚来了三只");
    await expect(page.locator("#toast")).toContainText("已收到线索");
    expect((await snapshot(page)).totalObservations).toBeCloseTo(3, 9);
    await waitSettled(page);
    await assertDomAligned();
  });

  test("双视口布局无横向溢出且核心区域可见", async ({ page }) => {
    await openApp(page);
    const viewport = page.viewportSize();
    expect(viewport).not.toBeNull();
    if (!viewport) return;

    const readOverflow = () =>
      page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        scrollHeight: document.documentElement.scrollHeight,
        clientHeight: document.documentElement.clientHeight,
      }));

    let overflow = await readOverflow();
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
    expect(overflow.scrollHeight).toBeLessThanOrEqual(overflow.clientHeight + 1);

    const canvasBox = await page.locator("#scene-canvas").boundingBox();
    const headerBox = await page.locator("header").boundingBox();
    const drawerBox = await page.locator("#drawer").boundingBox();
    const footerBox = await page.locator("#app > footer").boundingBox();
    expect(canvasBox).not.toBeNull();
    expect(headerBox).not.toBeNull();
    expect(drawerBox).not.toBeNull();
    expect(footerBox).not.toBeNull();
    if (!canvasBox || !headerBox || !drawerBox || !footerBox) return;

    // 3D 舞台占满主区域
    expect(canvasBox.width).toBeGreaterThanOrEqual(viewport.width * 0.95);
    expect(canvasBox.height).toBeGreaterThanOrEqual(viewport.height * 0.9);
    expect(canvasBox.x).toBeLessThanOrEqual(1);
    expect(canvasBox.y).toBeLessThanOrEqual(1);

    // 头部、右侧抽屉、底部线索栏都在视口内且不越界
    expect(headerBox.x).toBeGreaterThanOrEqual(0);
    expect(headerBox.y).toBeGreaterThanOrEqual(0);
    expect(headerBox.x + headerBox.width).toBeLessThanOrEqual(viewport.width + 1);
    expect(drawerBox.x).toBeGreaterThanOrEqual(0);
    expect(drawerBox.y).toBeGreaterThanOrEqual(0);
    expect(drawerBox.x + drawerBox.width).toBeLessThanOrEqual(viewport.width + 1);
    expect(drawerBox.y + drawerBox.height).toBeLessThanOrEqual(viewport.height + 1);
    expect(footerBox.x).toBeGreaterThanOrEqual(0);
    expect(footerBox.y + footerBox.height).toBeLessThanOrEqual(viewport.height + 1);
    expect(footerBox.x + footerBox.width).toBeLessThanOrEqual(viewport.width + 1);

    // 三张分兵卡完整落在抽屉内，任务列表不被裁切
    const taskBoxes = await page.locator("#task-list .task").evaluateAll((nodes) =>
      nodes.map((node) => {
        const rect = node.getBoundingClientRect();
        return {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        };
      }),
    );
    expect(taskBoxes).toHaveLength(3);
    for (const box of taskBoxes) {
      expect(box.width).toBeGreaterThan(120);
      expect(box.height).toBeGreaterThan(80);
      expect(box.left).toBeGreaterThanOrEqual(drawerBox.x - 1);
      expect(box.right).toBeLessThanOrEqual(drawerBox.x + drawerBox.width + 1);
      expect(box.top).toBeGreaterThanOrEqual(drawerBox.y - 1);
      expect(box.bottom).toBeLessThanOrEqual(drawerBox.y + drawerBox.height + 1);
    }
    const listClipped = await page.locator("#task-list").evaluate((el) => el.scrollHeight > el.clientHeight + 1);
    expect(listClipped).toBe(false);

    // 透视抽屉打开后同样不溢出，Top-10 全部可见
    await openXray(page);
    const xrayBox = await page.locator("#xray-drawer").boundingBox();
    expect(xrayBox).not.toBeNull();
    if (xrayBox) {
      expect(xrayBox.x).toBeGreaterThanOrEqual(0);
      expect(xrayBox.x + xrayBox.width).toBeLessThanOrEqual(viewport.width + 1);
      expect(xrayBox.y + xrayBox.height).toBeLessThanOrEqual(viewport.height + 1);
    }
    await expect(page.locator("#xray-top10 .xray-row")).toHaveCount(10);
    overflow = await readOverflow();
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
    expect(overflow.scrollHeight).toBeLessThanOrEqual(overflow.clientHeight + 1);
    await closeXray(page);
  });
});
