import { expect, test, type Page } from "@playwright/test";

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface TopNRow {
  rank: number;
  siteId: string;
  expected: number;
  variance: number;
  posteriorMean: number;
  potentialFactor: number;
}

const PRESETS = [
  {
    id: "preset_1",
    name: "校园综合地形标准走失",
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
    name: "雨夜灌木车库高隐蔽走失",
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
    name: "食堂投喂点强势场多点扩散",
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

async function waitSettled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
  await page.waitForTimeout(120);
}

async function openApp(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator("#topn-list .topn-row")).toHaveCount(10);
  await expect(page.locator("#alpha-total")).toHaveText("20.0000");
  await waitSettled(page);
}

async function readTopN(page: Page): Promise<TopNRow[]> {
  return page.locator("#topn-list .topn-row").evaluateAll((rows) =>
    rows.map((row) => {
      const el = row as HTMLElement;
      const metrics = el.querySelectorAll(".topn-metrics");
      const mainValues = metrics[0]?.querySelectorAll("strong") ?? [];
      const subSpans = metrics[1]?.querySelectorAll("span") ?? [];
      const meanText = subSpans[0]?.textContent ?? "";
      const factorText = subSpans[1]?.textContent ?? "";
      return {
        rank: Number(el.dataset.rank),
        siteId: el.querySelector(".topn-site")?.textContent?.trim() ?? "",
        expected: Number(mainValues[0]?.textContent?.trim()),
        variance: Number(mainValues[1]?.textContent?.trim()),
        posteriorMean: Number(meanText.replace(/^后验均值\s*/, "").trim()),
        potentialFactor: Number(factorText.replace(/^势场因子\s*×/, "").trim()),
      };
    }),
  );
}

async function assertTopNConsistent(page: Page): Promise<void> {
  const rows = await readTopN(page);
  expect(rows).toHaveLength(10);

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    expect(row.rank).toBe(index + 1);
    expect(Number.isFinite(row.expected)).toBe(true);
    expect(Number.isFinite(row.variance)).toBe(true);
    expect(row.variance).toBeGreaterThanOrEqual(0);
    expect(row.expected).toBeGreaterThan(0);
    // 期望值 = 后验均值 × 势场因子（显示精度 5 位 / 3 位，允许舍入误差）
    expect(row.expected).toBeCloseTo(row.posteriorMean * row.potentialFactor, 3);

    if (index > 0) {
      const previous = rows[index - 1];
      expect(previous.expected).toBeGreaterThanOrEqual(row.expected);
      if (previous.expected === row.expected) {
        expect(previous.siteId < row.siteId).toBe(true);
      }
    }
  }

  // 网格 Top-N 徽标与右栏 Top-N 排名一一对应
  await expect(page.locator("#terrain-grid .cell.is-top")).toHaveCount(10);
  await expect(page.locator("#terrain-grid .cell.is-top1")).toHaveCount(1);
  for (const row of rows) {
    const cell = page.locator(`#terrain-grid .cell[data-cell="${row.siteId}"]`);
    await expect(cell).toHaveClass(/is-top/);
    await expect(cell.locator(".cell-rank")).toHaveText(`#${row.rank}`);
  }
  const top1Site = rows[0].siteId;
  await expect(page.locator(`#terrain-grid .cell[data-cell="${top1Site}"]`)).toHaveClass(
    /is-top1/,
  );
}

async function assertNormalized(page: Page): Promise<void> {
  await expect(page.locator("#norm-sum")).toHaveText("1.000000000000");
  await expect(page.locator("#norm-status")).toHaveText("= 1 ✓");
  await expect(page.locator("#norm-status")).toHaveClass(/\bok\b/);
}

async function selectPreset(page: Page, presetId: string): Promise<void> {
  await page.locator(`.preset-btn[data-preset-id="${presetId}"]`).click();
  await expect(page.locator(`.preset-btn[data-preset-id="${presetId}"]`)).toHaveClass(
    /is-active/,
  );
  await waitSettled(page);
}

async function submitObservation(page: Page, text: string): Promise<void> {
  await page.locator("#obs-input").fill(text);
  await page.locator("#obs-submit").click();
}

test.describe("PawBayes 端到端验收", () => {
  test("三套预设切换后网格与 Top-N 重算", async ({ page }) => {
    await openApp(page);

    for (const preset of PRESETS) {
      await selectPreset(page, preset.id);
      await expect(page.locator("#header-meta")).toContainText(preset.name);
      await expect(page.locator("#terrain-grid .cell")).toHaveCount(100);
      await expect(page.locator("#terrain-grid .cell.has-food")).toHaveCount(
        preset.id === "preset_3" ? 3 : preset.id === "preset_2" ? 1 : 2,
      );

      const rows = await readTopN(page);
      expect(rows.map((row) => row.siteId)).toEqual([...preset.topSites]);
      await assertTopNConsistent(page);
      await assertNormalized(page);
      await expect(page.locator("#obs-total")).toHaveText("0.00");
      await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    }

    // 预设 1 -> 2 -> 3 的关键排名变化体现在网格徽标上
    await selectPreset(page, "preset_1");
    await expect(
      page.locator('#terrain-grid .cell[data-cell="cell_7_3"] .cell-rank'),
    ).toHaveText("#7");
    await expect(
      page.locator('#terrain-grid .cell[data-cell="cell_8_5"] .cell-rank'),
    ).toHaveText("#2");

    await selectPreset(page, "preset_2");
    await expect(
      page.locator('#terrain-grid .cell[data-cell="cell_7_3"] .cell-rank'),
    ).toHaveText("#2");
    await expect(
      page.locator('#terrain-grid .cell[data-cell="cell_8_5"] .cell-rank'),
    ).toHaveText("#6");

    await selectPreset(page, "preset_3");
    await expect(
      page.locator('#terrain-grid .cell[data-cell="cell_8_4"]'),
    ).toHaveClass(/is-top1/);
    await expect(
      page.locator('#terrain-grid .cell[data-cell="cell_7_4"] .cell-rank'),
    ).toHaveText("#2");

    // 切回预设 1 恢复原排名
    await selectPreset(page, "preset_1");
    await expect(
      page.locator('#terrain-grid .cell[data-cell="cell_7_4"]'),
    ).toHaveClass(/is-top1/);
    await expect(
      page.locator('#terrain-grid .cell[data-cell="cell_8_5"] .cell-rank'),
    ).toHaveText("#2");
  });

  test("提交观测后累计观测与 Σα 变化且归一化校验恒为 1", async ({ page }) => {
    await openApp(page);

    await assertNormalized(page);
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");

    await submitObservation(page, "东侧昨晚来了三只");
    await expect(page.locator("#obs-total")).toHaveText("3.00");
    await expect(page.locator("#alpha-total")).toHaveText("23.0000");
    await assertNormalized(page);
    await expect(page.locator("#zero-hint")).toContainText("当前累计 3.00 条计数");

    const logItems = page.locator("#obs-log .log-item");
    await expect(logItems).toHaveCount(1);
    await expect(logItems.first().locator(".log-text")).toHaveText("东侧昨晚来了三只");
    await expect(logItems.first().locator(".log-meta")).toContainText("方向=东");
    await expect(logItems.first().locator(".log-meta")).toContainText("数量=3");
    await expect(logItems.first().locator(".log-meta")).toContainText("时间=昨晚");
    await expect(logItems.first().locator(".log-status")).toContainText(
      "已更新：30 个格点计数，总分配 3.00",
    );

    // 后验更新后 Top-N 重算：第 10 名由 cell_6_7 变为 cell_8_6
    const updatedRows = await readTopN(page);
    expect(updatedRows[0].siteId).toBe("cell_7_4");
    expect(updatedRows[0].expected).toBeCloseTo(0.0588, 5);
    expect(updatedRows[9].siteId).toBe("cell_8_6");
    await expect(
      page.locator('#terrain-grid .cell[data-cell="cell_8_6"] .cell-rank'),
    ).toHaveText("#10");
    await assertTopNConsistent(page);

    // 再次提交同一观测：累计与 Σα 继续增长，归一化仍为 1
    await submitObservation(page, "东侧昨晚来了三只");
    await expect(page.locator("#obs-total")).toHaveText("6.00");
    await expect(page.locator("#alpha-total")).toHaveText("26.0000");
    await assertNormalized(page);
    await expect(logItems).toHaveCount(2);
    await assertTopNConsistent(page);

    // 清空观测恢复先验与初始 Top-N
    await page.locator("#obs-reset").click();
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await assertNormalized(page);
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    const resetRows = await readTopN(page);
    expect(resetRows[9].siteId).toBe("cell_6_7");
    await assertTopNConsistent(page);
  });

  test("零观测时后验等于先验的提示正确", async ({ page }) => {
    await openApp(page);

    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await expect(page.locator("#zero-hint")).toContainText(
      "max |Δ后验均值| = 0.00e+0",
    );
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");

    const beforeRows = await readTopN(page);

    // 否定表述 -> 零观测：不产生计数，后验与先验一致
    await submitObservation(page, "北门投喂点这周没人");
    const logItems = page.locator("#obs-log .log-item");
    await expect(logItems).toHaveCount(1);
    await expect(logItems.first().locator(".log-meta")).toContainText("否定/零观测");
    await expect(logItems.first().locator(".log-status")).toContainText(
      "零观测：不产生计数，后验保持不变",
    );
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await assertNormalized(page);
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await expect(page.locator("#zero-hint")).toContainText(
      "max |Δ后验均值| = 0.00e+0",
    );
    expect(await readTopN(page)).toEqual(beforeRows);

    // 无法解析数量的观测进入 unresolved，同样不改变后验
    await submitObservation(page, "附近好像有动静");
    await expect(logItems).toHaveCount(2);
    await expect(logItems.first().locator(".log-status")).toContainText("未解析");
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    expect(await readTopN(page)).toEqual(beforeRows);
  });

  test("Top-N 排名与期望值单调一致", async ({ page }) => {
    await openApp(page);

    for (const preset of PRESETS) {
      await selectPreset(page, preset.id);
      await assertTopNConsistent(page);
    }

    // 观测更新后仍保持单调与网格徽标一致
    await selectPreset(page, "preset_1");
    await submitObservation(page, "东侧昨晚来了三只");
    await expect(page.locator("#alpha-total")).toHaveText("23.0000");
    await assertTopNConsistent(page);
  });

  test("双视口布局无横向溢出且核心区域可见", async ({ page }) => {
    await openApp(page);

    const viewport = page.viewportSize();
    expect(viewport).toBeTruthy();
    const size = viewport as { width: number; height: number };
    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);

    const gridBox: Box | null = await page.locator("#terrain-grid").boundingBox();
    const topnBox: Box | null = await page.locator("#topn-list").boundingBox();
    const checksBox: Box | null = await page.locator(".checks").boundingBox();
    expect(gridBox).toBeTruthy();
    expect(topnBox).toBeTruthy();
    expect(checksBox).toBeTruthy();
    expect((gridBox as Box).width).toBeLessThanOrEqual(size.width);
    expect((topnBox as Box).x + (topnBox as Box).width).toBeLessThanOrEqual(
      size.width + 1,
    );
    expect((checksBox as Box).x + (checksBox as Box).width).toBeLessThanOrEqual(
      size.width + 1,
    );
    // 网格为正方形 10×10
    expect(Math.abs((gridBox as Box).width - (gridBox as Box).height)).toBeLessThan(2);
  });
});
