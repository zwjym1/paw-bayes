import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

interface TopNRow {
  rank: number;
  siteId: string;
  expected: number;
  posteriorMean: number;
  potentialFactor: number;
}

const samplePath = fileURLToPath(
  new URL("../../docs/sample-custom-terrain.json", import.meta.url),
);
const sampleText = readFileSync(samplePath, "utf8");

async function waitSettled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
  await page.waitForTimeout(100);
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

async function importByPaste(page: Page, text: string): Promise<void> {
  await page.locator("#custom-json").fill(text);
  await page.locator("#custom-import").click();
}

test.describe("PawBayes 自定义地形导入验收", () => {
  test("导入 → 网格渲染 → 提交观测 → 切回预设", async ({ page }) => {
    await openApp(page);

    await page.locator("#custom-file").setInputFiles(samplePath);
    await expect(page.locator("#custom-feedback")).toContainText("导入成功");
    await expect(page.locator("#custom-feedback")).toContainText("北湖小学");
    await expect(page.locator("#header-meta")).toContainText("自定义场景");
    await expect(page.locator("#header-meta")).toContainText("北湖小学");
    await expect(page.locator("#grid-title")).toContainText("8×6");
    await expect(page.locator("#terrain-grid .cell")).toHaveCount(48);
    await expect(page.locator("#terrain-grid .cell.has-food")).toHaveCount(2);
    await expect(page.locator("#terrain-grid")).toHaveAttribute(
      "aria-label",
      "8×6 地形网格",
    );
    await expect(page.locator(".preset-btn-custom")).toHaveClass(/is-active/);
    await expect(page.locator(".preset-btn-custom")).toContainText("自定义场景");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#benchmark-compare")).toContainText(
      "该预设没有对应的基准数据",
    );
    await assertNormalized(page);
    await assertMonotonic(page);
    await waitSettled(page);

    await page.locator("#obs-input").fill("东侧昨晚来了三只");
    await page.locator("#obs-submit").click();
    await expect(page.locator("#obs-total")).toHaveText("3.00");
    await expect(page.locator("#alpha-total")).toHaveText("23.0000");
    await expect(page.locator("#obs-log .log-item")).toHaveCount(1);
    await expect(page.locator("#obs-log .log-item").first().locator(".log-status")).toContainText(
      "已更新",
    );
    await assertNormalized(page);
    await assertMonotonic(page);

    await page.locator('.preset-btn[data-preset-id="preset_1"]').click();
    await expect(page.locator('.preset-btn[data-preset-id="preset_1"]')).toHaveClass(
      /is-active/,
    );
    await expect(page.locator("#header-meta")).not.toContainText("自定义场景");
    await expect(page.locator("#header-meta")).toContainText("校园综合地形标准走失");
    await expect(page.locator("#grid-title")).toContainText("10×10");
    await expect(page.locator("#terrain-grid .cell")).toHaveCount(100);
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await expect(page.locator(".preset-btn-custom")).toHaveCount(1);
    await expect(page.locator(".preset-btn-custom")).not.toHaveClass(/is-active/);
    await assertNormalized(page);
    await assertMonotonic(page);

    // 仍可切回自定义场景，且其独立观测状态保留
    await page.locator(".preset-btn-custom").click();
    await expect(page.locator("#header-meta")).toContainText("自定义场景");
    await expect(page.locator("#terrain-grid .cell")).toHaveCount(48);
    await expect(page.locator("#obs-total")).toHaveText("3.00");
    await expect(page.locator("#alpha-total")).toHaveText("23.0000");
    await assertNormalized(page);
  });

  test("空文件/非 JSON/非矩形/字段错误整体拒绝且不改变当前场景", async ({ page }) => {
    await openApp(page);
    const baselineRows = await readTopN(page);

    await expect(page.locator(".preset-btn-custom")).toHaveCount(0);

    await importByPaste(page, "   ");
    await expect(page.locator("#custom-feedback")).toContainText("input");
    await expect(page.locator("#custom-feedback")).toContainText("为空");
    await expect(page.locator("#custom-feedback")).toHaveClass(/is-error/);
    await expect(page.locator("#header-meta")).toContainText("校园综合地形标准走失");
    await expect(page.locator("#terrain-grid .cell")).toHaveCount(100);
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    expect(await readTopN(page)).toEqual(baselineRows);
    await expect(page.locator(".preset-btn-custom")).toHaveCount(0);

    await importByPaste(page, "{ not json");
    await expect(page.locator("#custom-feedback")).toContainText("不是合法 JSON");
    await expect(page.locator("#terrain-grid .cell")).toHaveCount(100);
    expect(await readTopN(page)).toEqual(baselineRows);

    const nonRect = JSON.parse(sampleText) as Record<string, any>;
    nonRect.terrain[1] = nonRect.terrain[1].slice(0, 5);
    await importByPaste(page, JSON.stringify(nonRect));
    await expect(page.locator("#custom-feedback")).toContainText("terrain[1]");
    await expect(page.locator("#custom-feedback")).toContainText("矩形");
    await expect(page.locator("#terrain-grid .cell")).toHaveCount(100);
    expect(await readTopN(page)).toEqual(baselineRows);

    const missingSpec = JSON.parse(sampleText) as Record<string, any>;
    delete missingSpec.terrainSpecs.shrub;
    await importByPaste(page, JSON.stringify(missingSpec));
    await expect(page.locator("#custom-feedback")).toContainText("terrainSpecs.shrub");
    await expect(page.locator("#terrain-grid .cell")).toHaveCount(100);

    const foodOut = JSON.parse(sampleText) as Record<string, any>;
    foodOut.foodSources[0].x = 8;
    await importByPaste(page, JSON.stringify(foodOut));
    await expect(page.locator("#custom-feedback")).toContainText("foodSources[0].x");
    await expect(page.locator("#custom-feedback")).toContainText("越界");

    await expect(page.locator("#header-meta")).toContainText("校园综合地形标准走失");
    await expect(page.locator("#header-meta")).not.toContainText("自定义场景");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await expect(page.locator("#obs-total")).toHaveText("0.00");
    expect(await readTopN(page)).toEqual(baselineRows);
    await expect(page.locator(".preset-btn-custom")).toHaveCount(0);
    await assertNormalized(page);
  });

  test("只有地形没有投喂点也能导入并渲染", async ({ page }) => {
    await openApp(page);
    const terrainOnly = {
      name: "纯地形测试",
      terrain: [
        ["playground", "corridor", "cafeteria", "shrub"],
        ["corridor", "playground", "shrub", "cafeteria"],
        ["shrub", "cafeteria", "corridor", "playground"],
      ],
    };
    await importByPaste(page, JSON.stringify(terrainOnly));
    await expect(page.locator("#custom-feedback")).toContainText("导入成功");
    await expect(page.locator("#custom-feedback")).toContainText("投喂点 0 个");
    await expect(page.locator("#header-meta")).toContainText("自定义场景");
    await expect(page.locator("#header-meta")).toContainText("纯地形测试");
    await expect(page.locator("#grid-title")).toContainText("4×3");
    await expect(page.locator("#terrain-grid .cell")).toHaveCount(12);
    await expect(page.locator("#terrain-grid .cell.has-food")).toHaveCount(0);
    await expect(page.locator("#grid-foot")).toContainText("投喂点：无");
    await expect(page.locator("#alpha-total")).toHaveText("20.0000");
    await assertNormalized(page);
    await assertMonotonic(page);
  });

  test("超大矩阵 200×200 给出耗时提示并仍能渲染", async ({ page }) => {
    await openApp(page);
    const size = 200;
    const row = Array.from({ length: size }, () => "playground");
    const terrain = Array.from({ length: size }, () => row);
    const largeJson = JSON.stringify({
      name: "超大矩阵测试",
      terrain,
      foodSources: [{ x: 100, y: 100, strength: 1 }],
    });
    await page.locator("#custom-file").setInputFiles({
      name: "large-custom-terrain.json",
      mimeType: "application/json",
      buffer: Buffer.from(largeJson, "utf8"),
    });
    await expect(page.locator("#custom-feedback")).toContainText("矩阵较大", {
      timeout: 30_000,
    });
    await expect(page.locator("#custom-feedback")).toContainText("耗时", {
      timeout: 30_000,
    });
    await expect(page.locator("#custom-feedback")).toContainText("导入成功", {
      timeout: 30_000,
    });
    await expect(page.locator("#header-meta")).toContainText("自定义场景");
    await expect(page.locator("#grid-title")).toContainText("200×200");
    await expect(page.locator("#terrain-grid .cell")).toHaveCount(40_000, {
      timeout: 30_000,
    });
    await expect(page.locator("#terrain-grid")).toHaveClass(/is-dense/);
    await expect(page.locator("#terrain-grid .cell.has-food")).toHaveCount(1);
    await expect(page.locator("#topn-list .topn-row")).toHaveCount(10);
    await expect(page.locator("#norm-status")).toHaveText("= 1 ✓");
    await expect(page.locator("#norm-status")).toHaveClass(/\bok\b/);
    const sumMean = Number(await page.locator("#norm-sum").textContent());
    expect(Math.abs(sumMean - 1)).toBeLessThanOrEqual(1e-9);
    await assertMonotonic(page);
  });
});
