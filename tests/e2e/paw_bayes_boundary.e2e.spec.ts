import { expect, test, type Page } from "@playwright/test";

interface TopNRow {
  rank: number;
  siteId: string;
  expected: number;
  posteriorMean: number;
  potentialFactor: number;
}

async function waitSettled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
  await page.waitForTimeout(80);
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
        posteriorMean: Number(meanText.replace(/^后验均值\s*/, "").trim()),
        potentialFactor: Number(factorText.replace(/^势场因子\s*×/, "").trim()),
      };
    }),
  );
}

async function assertMonotonic(page: Page): Promise<TopNRow[]> {
  const rows = await readTopN(page);
  expect(rows).toHaveLength(10);
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    expect(row.rank).toBe(index + 1);
    expect(Number.isFinite(row.expected)).toBe(true);
    expect(row.expected).toBeCloseTo(row.posteriorMean * row.potentialFactor, 3);
    if (index > 0) {
      const previous = rows[index - 1];
      expect(previous.expected).toBeGreaterThanOrEqual(row.expected);
      if (previous.expected === row.expected) {
        expect(previous.siteId < row.siteId).toBe(true);
      }
    }
  }
  return rows;
}

async function assertNormalized(page: Page): Promise<void> {
  await expect(page.locator("#norm-sum")).toHaveText("1.000000000000");
  await expect(page.locator("#norm-status")).toHaveText("= 1 ✓");
  await expect(page.locator("#norm-status")).toHaveClass(/\bok\b/);
}

async function submitObservation(page: Page, text: string): Promise<void> {
  await page.locator("#obs-input").fill(text);
  await page.locator("#obs-submit").click();
}

async function selectPreset(page: Page, presetId: string): Promise<void> {
  await page.locator(`.preset-btn[data-preset-id="${presetId}"]`).click();
  await expect(page.locator(`.preset-btn[data-preset-id="${presetId}"]`)).toHaveClass(
    /is-active/,
  );
  await waitSettled(page);
}

test.describe("PawBayes 边界与异常验收", () => {
  test("空输入与纯空白给出提示且不污染后验", async ({ page }) => {
    await openApp(page);

    await page.locator("#obs-submit").click();
    await expect(page.locator("#obs-feedback")).toBeVisible();
    await expect(page.locator("#obs-feedback")).toContainText("请输入观测内容");
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await expect(page.locator("#obs-log .log-item")).toHaveCount(0);
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page);

    await page.locator("#obs-input").fill("   ");
    await page.locator("#obs-submit").click();
    await expect(page.locator("#obs-feedback")).toContainText("请输入观测内容");
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await expect(page.locator("#obs-log .log-item")).toHaveCount(0);
    await assertNormalized(page);
  });

  test("无法解析句子与负数计数进入 unresolved 且不更新后验", async ({ page }) => {
    await openApp(page);
    const baseline = await readTopN(page);

    await submitObservation(page, "今天天气不错");
    await expect(page.locator("#obs-log .log-item")).toHaveCount(1);
    await expect(page.locator("#obs-log .log-item").first().locator(".log-status")).toContainText(
      "未解析",
    );
    await expect(page.locator("#obs-feedback")).toContainText("未解析");
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await assertNormalized(page);
    expect(await readTopN(page)).toEqual(baseline);

    await submitObservation(page, "东侧来了 -3 只");
    await expect(page.locator("#obs-log .log-item")).toHaveCount(2);
    const latest = page.locator("#obs-log .log-item").first();
    await expect(latest.locator(".log-meta")).toContainText("数量=未确定");
    await expect(latest.locator(".log-meta")).toContainText("negative_count_rejected");
    await expect(latest.locator(".log-status")).toContainText("未解析");
    await expect(page.locator("#obs-feedback")).toContainText("负数");
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page);
    expect(await readTopN(page)).toEqual(baseline);
  });

  test("与预设不匹配的区域名/越界格点不更新后验", async ({ page }) => {
    await openApp(page);
    const baseline = await readTopN(page);

    await submitObservation(page, "cell_99_99 来了两只");
    await expect(page.locator("#obs-log .log-item").first().locator(".log-status")).toContainText(
      "未解析",
    );
    await expect(page.locator("#obs-feedback")).toContainText("未解析");
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    expect(await readTopN(page)).toEqual(baseline);

    await submitObservation(page, "地下车库看到两只");
    await expect(page.locator("#obs-log .log-item")).toHaveCount(2);
    await expect(page.locator("#obs-log .log-item").first().locator(".log-status")).toContainText(
      "未解析",
    );
    await expect(page.locator("#obs-feedback")).toContainText("未解析");
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await assertNormalized(page);
    expect(await readTopN(page)).toEqual(baseline);
  });

  test("超大计数 1000 只显式受理并给出提示，归一化保持 1", async ({ page }) => {
    await openApp(page);

    await submitObservation(page, "东侧来了 1000 只");
    await expect(page.locator("#obs-total")).toHaveText("1000.00");
    await expect(page.locator("#alpha-total")).toHaveText("1020.0000");
    await assertNormalized(page);
    await expect(page.locator("#obs-log .log-item").first().locator(".log-status")).toContainText(
      "已更新：30 个格点计数，总分配 1000.00",
    );
    await expect(page.locator("#obs-feedback")).toContainText("较大");
    await expect(page.locator("#obs-feedback")).toContainText("1000");
    await expect(page.locator("#zero-hint")).toContainText("当前累计 1000.00 条计数");

    const rows = await assertMonotonic(page);
    for (const row of rows) {
      const x = Number(row.siteId.split("_")[1]);
      expect(x).toBeGreaterThanOrEqual(7);
    }
    await expect(page.locator("#terrain-grid .cell.is-top")).toHaveCount(10);

    await page.locator("#obs-reset").click();
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await expect(page.locator("#obs-log .log-item")).toHaveCount(0);
    await expect(page.locator("#obs-feedback")).toHaveText("");
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page);
  });

  test("连续提交多条观测后数值不漂移，清空后恢复先验", async ({ page }) => {
    await openApp(page);

    for (let round = 1; round <= 10; round += 1) {
      await submitObservation(page, "东侧昨晚来了三只");
      await expect(page.locator("#obs-total")).toHaveText(`${(round * 3).toFixed(2)}`);
      await expect(page.locator("#alpha-total")).toHaveText(
        `${(20 + round * 3).toFixed(4)}`,
      );
    }
    await expect(page.locator("#alpha-total")).toHaveText("50.0000");
    await assertNormalized(page);
    await expect(page.locator("#obs-log .log-item")).toHaveCount(10);
    await assertMonotonic(page);

    for (let round = 1; round <= 5; round += 1) {
      await submitObservation(page, "食堂昨天看到两只");
      await expect(page.locator("#obs-total")).toHaveText(`${(30 + round * 2).toFixed(2)}`);
      await expect(page.locator("#alpha-total")).toHaveText(
        `${(50 + round * 2).toFixed(4)}`,
      );
    }
    await expect(page.locator("#obs-total")).toHaveText("40.00");
    await expect(page.locator("#alpha-total")).toHaveText("60.0000");
    await assertNormalized(page);
    await expect(page.locator("#obs-log .log-item")).toHaveCount(15);
    await assertMonotonic(page);

    await page.locator("#obs-reset").click();
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await expect(page.locator("#obs-log .log-item")).toHaveCount(0);
    await expect(page.locator("#obs-feedback")).toHaveText("");
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page);
    const rows = await assertMonotonic(page);
    expect(rows[0].siteId).toBe("cell_7_4");
    expect(rows[9].siteId).toBe("cell_6_7");
  });

  test("切换预设后目标预设观测与后验重置（按预设隔离）", async ({ page }) => {
    await openApp(page);
    await submitObservation(page, "东侧昨晚来了三只");
    await expect(page.locator("#obs-total")).toHaveText("3.00");
    await expect(page.locator("#alpha-total")).toHaveText("23.0000");
    await expect(page.locator("#obs-log .log-item")).toHaveCount(1);

    await selectPreset(page, "preset_2");
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await expect(page.locator("#obs-log .log-item")).toHaveCount(0);
    await expect(page.locator("#obs-feedback")).toHaveText("");
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page);
    const preset2Rows = await assertMonotonic(page);
    expect(preset2Rows[0].siteId).toBe("cell_7_4");
    expect(preset2Rows[1].siteId).toBe("cell_7_3");

    await selectPreset(page, "preset_3");
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await expect(page.locator("#obs-log .log-item")).toHaveCount(0);
    await assertNormalized(page);
    const preset3Rows = await assertMonotonic(page);
    expect(preset3Rows[0].siteId).toBe("cell_8_4");

    // 按预设隔离：切回 preset_1 恢复其自身已提交的观测状态，而非串入其他预设
    await selectPreset(page, "preset_1");
    await expect(page.locator("#obs-total")).toHaveText("3.00");
    await expect(page.locator("#alpha-total")).toHaveText("23.0000");
    await expect(page.locator("#obs-log .log-item")).toHaveCount(1);
    await assertNormalized(page);
  });
});
