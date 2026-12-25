import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import {
  assertIssuesClean,
  assertNormalized,
  closeXray,
  openApp,
  openCustomPanel,
  openXray,
  selectPreset,
  snapshot,
  submitClue,
  topNCore,
  trackPageIssues,
  waitSettled,
} from "./helpers";

const samplePath = fileURLToPath(
  new URL("../../docs/sample-custom-terrain.json", import.meta.url),
);
const sampleText = readFileSync(samplePath, "utf8");

let issues: ReturnType<typeof trackPageIssues>;

test.beforeEach(async ({ page }) => {
  issues = trackPageIssues(page);
});

test.afterEach(() => {
  assertIssuesClean(issues);
});

async function importByPaste(page: Page, text: string): Promise<void> {
  await page.locator("#custom-json").fill(text);
  await page.locator("#custom-import").click();
}

test.describe("PawBayes 自定义地形导入验收", () => {
  test("导入 → 分兵/透视渲染 → 提交观测 → 切回预设", async ({ page }) => {
    await openApp(page);
    await openCustomPanel(page);

    await page.locator("#custom-file").setInputFiles(samplePath);
    await expect(page.locator("#custom-feedback")).toContainText("导入成功");
    await expect(page.locator("#custom-feedback")).toContainText("北湖小学");
    await expect(page.locator("#custom-feedback")).toContainText("8×6");
    await expect(page.locator("#custom-feedback")).toContainText("投喂点 2 个");

    await expect(page.locator("#preset-summary")).toContainText("自定义场景");
    await expect(page.locator("#preset-summary")).toContainText("北湖小学");
    await expect(page.locator("#preset-summary")).toContainText("8×6");
    await expect(page.locator("#map-credits")).toContainText("自定义场景");
    await expect(page.locator("#map-credits")).toContainText("投喂点 2 个");
    await expect(page.locator(".preset-btn-custom")).toHaveClass(/is-active/);
    await expect(page.locator(".preset-btn-custom")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".preset-btn-custom")).toContainText("自定义场景");
    await expect(page.locator(".preset-btn-custom")).toContainText("北湖小学");

    let snap = await snapshot(page);
    expect(snap.presetId).toBe("custom");
    expect(snap.alphaTotal).toBeCloseTo(20, 9);
    expect(snap.totalObservations).toBeCloseTo(0, 9);
    expect(snap.cards).toHaveLength(3);
    expect(snap.topN).toHaveLength(10);
    for (const row of snap.topN) {
      expect(row.x).toBeGreaterThanOrEqual(0);
      expect(row.x).toBeLessThan(8);
      expect(row.y).toBeGreaterThanOrEqual(0);
      expect(row.y).toBeLessThan(6);
    }
    await expect(page.locator("#task-list .task")).toHaveCount(3);

    await openXray(page);
    await expect(page.locator("#xray-top10 .xray-row")).toHaveCount(10);
    await expect(page.locator("#model-status")).toContainText("βfood 1.5 / βhide 2");
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page, snap);
    await closeXray(page);
    await waitSettled(page);

    await submitClue(page, "东侧昨晚来了三只");
    await expect(page.locator("#toast")).toContainText("已收到线索");
    snap = await snapshot(page);
    expect(snap.totalObservations).toBeCloseTo(3, 9);
    expect(snap.alphaTotal).toBeCloseTo(23, 9);
    expect(snap.cards).toHaveLength(3);

    await openXray(page);
    await expect(page.locator("#model-status")).toContainText(
      "Σα 先验 20.00 → 后验 23.00 · 观测 3.00",
    );
    await expect(page.locator("#zero-hint")).toContainText("当前累计 3.00 条计数");
    await expect(page.locator("#model-status .changes")).toContainText("第 1 轮线索");
    await assertNormalized(page, snap);
    await closeXray(page);

    // 切回内置预设：界面与模型都回到该预设自己的先验状态
    await selectPreset(page, "preset_1");
    await expect(page.locator("#preset-summary")).not.toContainText("自定义场景");
    await expect(page.locator("#preset-summary")).toContainText("校园综合");
    await expect(page.locator("#preset-summary")).toContainText("3 人");
    await expect(page.locator("#map-credits")).not.toContainText("自定义场景");
    await expect(page.locator("#map-credits")).toContainText("OpenStreetMap");
    await expect(page.locator(".preset-btn-custom")).toHaveCount(1);
    await expect(page.locator(".preset-btn-custom")).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".preset-btn-custom")).not.toHaveClass(/is-active/);
    snap = await snapshot(page);
    expect(snap.presetId).toBe("preset_1");
    expect(snap.totalObservations).toBeCloseTo(0, 9);
    expect(snap.alphaTotal).toBeCloseTo(20, 9);
    expect(snap.topN[0].siteId).toBe("cell_7_4");
    expect(snap.topN).toHaveLength(10);
    expect(snap.cards).toHaveLength(3);
    await openXray(page);
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page, snap);
    await closeXray(page);

    // 仍可切回自定义场景，且其独立观测状态保留
    await selectPreset(page, "custom");
    await expect(page.locator("#preset-summary")).toContainText("自定义场景");
    await expect(page.locator("#preset-summary")).toContainText("北湖小学");
    await expect(page.locator("#preset-summary")).toContainText("8×6");
    await expect(page.locator(".preset-btn-custom")).toHaveAttribute("aria-pressed", "true");
    snap = await snapshot(page);
    expect(snap.presetId).toBe("custom");
    expect(snap.totalObservations).toBeCloseTo(3, 9);
    expect(snap.alphaTotal).toBeCloseTo(23, 9);
    expect(snap.topN).toHaveLength(10);
    expect(snap.cards).toHaveLength(3);
    await openXray(page);
    await expect(page.locator("#model-status")).toContainText(
      "Σα 先验 20.00 → 后验 23.00 · 观测 3.00",
    );
    await assertNormalized(page, snap);
    await closeXray(page);
  });

  test("空文件/非 JSON/非矩形/字段错误整体拒绝且不改变当前场景", async ({ page }) => {
    await openApp(page);
    const baseline = await snapshot(page);
    await expect(page.locator(".preset-btn-custom")).toHaveCount(0);
    await openCustomPanel(page);

    await importByPaste(page, "   ");
    await expect(page.locator("#custom-feedback")).toContainText("input");
    await expect(page.locator("#custom-feedback")).toContainText("为空");
    await expect(page.locator("#custom-feedback")).toHaveClass(/is-error/);
    await expect(page.locator("#preset-summary")).toContainText("校园综合");
    await expect(page.locator("#preset-summary")).not.toContainText("自定义场景");
    await expect(page.locator("#preset-list .preset-btn")).toHaveCount(3);
    await expect(page.locator("#task-list .task")).toHaveCount(3);
    let snap = await snapshot(page);
    expect(topNCore(snap)).toEqual(topNCore(baseline));
    expect(snap.presetId).toBe("preset_1");

    await importByPaste(page, "{ not json");
    await expect(page.locator("#custom-feedback")).toContainText("不是合法 JSON");
    await expect(page.locator("#custom-feedback")).toHaveClass(/is-error/);
    snap = await snapshot(page);
    expect(topNCore(snap)).toEqual(topNCore(baseline));
    await expect(page.locator("#task-list .task")).toHaveCount(3);

    const nonRect = JSON.parse(sampleText) as Record<string, any>;
    nonRect.terrain[1] = nonRect.terrain[1].slice(0, 5);
    await importByPaste(page, JSON.stringify(nonRect));
    await expect(page.locator("#custom-feedback")).toContainText("terrain[1]");
    await expect(page.locator("#custom-feedback")).toContainText("矩形");
    await expect(page.locator("#custom-feedback")).toHaveClass(/is-error/);
    snap = await snapshot(page);
    expect(topNCore(snap)).toEqual(topNCore(baseline));
    await expect(page.locator("#task-list .task")).toHaveCount(3);

    const missingSpec = JSON.parse(sampleText) as Record<string, any>;
    delete missingSpec.terrainSpecs.shrub;
    await importByPaste(page, JSON.stringify(missingSpec));
    await expect(page.locator("#custom-feedback")).toContainText("terrainSpecs.shrub");
    await expect(page.locator("#custom-feedback")).toHaveClass(/is-error/);
    snap = await snapshot(page);
    expect(topNCore(snap)).toEqual(topNCore(baseline));
    await expect(page.locator("#task-list .task")).toHaveCount(3);

    const foodOut = JSON.parse(sampleText) as Record<string, any>;
    foodOut.foodSources[0].x = 8;
    await importByPaste(page, JSON.stringify(foodOut));
    await expect(page.locator("#custom-feedback")).toContainText("foodSources[0].x");
    await expect(page.locator("#custom-feedback")).toContainText("越界");
    await expect(page.locator("#custom-feedback")).toHaveClass(/is-error/);
    snap = await snapshot(page);
    expect(snap.presetId).toBe("preset_1");
    expect(snap.totalObservations).toBeCloseTo(0, 9);
    expect(snap.alphaTotal).toBeCloseTo(20, 9);
    expect(topNCore(snap)).toEqual(topNCore(baseline));
    await expect(page.locator("#preset-summary")).toContainText("校园综合");
    await expect(page.locator("#preset-list .preset-btn")).toHaveCount(3);
    await expect(page.locator(".preset-btn-custom")).toHaveCount(0);

    await openXray(page);
    await expect(page.locator("#model-status")).toContainText("观测 0.00");
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page, baseline);
    await closeXray(page);
  });

  test("只有地形没有投喂点也能导入并渲染", async ({ page }) => {
    await openApp(page);
    await openCustomPanel(page);

    await importByPaste(
      page,
      JSON.stringify({
        name: "纯地形测试",
        terrain: [
          ["playground", "corridor", "cafeteria", "shrub"],
          ["corridor", "playground", "shrub", "cafeteria"],
          ["shrub", "cafeteria", "corridor", "playground"],
        ],
      }),
    );
    await expect(page.locator("#custom-feedback")).toContainText("导入成功");
    await expect(page.locator("#custom-feedback")).toContainText("4×3");
    await expect(page.locator("#custom-feedback")).toContainText("投喂点 0 个");
    await expect(page.locator("#preset-summary")).toContainText("自定义场景");
    await expect(page.locator("#preset-summary")).toContainText("纯地形测试");
    await expect(page.locator("#preset-summary")).toContainText("4×3");
    await expect(page.locator("#map-credits")).toContainText("自定义场景");
    await expect(page.locator("#map-credits")).toContainText("投喂点 0 个");
    await expect(page.locator(".preset-btn-custom")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#task-list .task")).toHaveCount(3);
    await waitSettled(page);

    const snap = await snapshot(page);
    expect(snap.presetId).toBe("custom");
    expect(snap.alphaTotal).toBeCloseTo(20, 9);
    expect(snap.totalObservations).toBeCloseTo(0, 9);
    expect(snap.topN).toHaveLength(10);
    expect(snap.cards).toHaveLength(3);
    for (const row of snap.topN) {
      expect(row.x).toBeGreaterThanOrEqual(0);
      expect(row.x).toBeLessThan(4);
      expect(row.y).toBeGreaterThanOrEqual(0);
      expect(row.y).toBeLessThan(3);
      expect(Number.isFinite(row.expectedValue)).toBe(true);
      expect(row.expectedValue).toBeCloseTo(row.posteriorMean * row.potentialFactor, 10);
    }

    await openXray(page);
    await expect(page.locator("#xray-top10 .xray-row")).toHaveCount(10);
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page, snap);
    await closeXray(page);
  });

  test("超大矩阵 200×200 给出耗时提示并仍能渲染", async ({ page }) => {
    await openApp(page);
    await openCustomPanel(page);

    const size = 200;
    const row = Array.from({ length: size }, () => "playground");
    const large = JSON.stringify({
      name: "超大矩阵测试",
      terrain: Array.from({ length: size }, () => row),
      foodSources: [{ x: 100, y: 100, strength: 1 }],
    });

    await importByPaste(page, large);
    await expect(page.locator("#custom-feedback")).toContainText("矩阵较大", { timeout: 30000 });
    await expect(page.locator("#custom-feedback")).toContainText("耗时", { timeout: 30000 });
    await expect(page.locator("#custom-feedback")).toContainText("导入成功", { timeout: 30000 });
    await expect(page.locator("#custom-feedback")).toContainText("200×200");
    await expect(page.locator("#custom-feedback")).toContainText("40000 格");
    await expect(page.locator("#custom-feedback")).toContainText("耗时", { timeout: 30000 });

    await expect(page.locator("#preset-summary")).toContainText("自定义场景");
    await expect(page.locator("#preset-summary")).toContainText("超大矩阵测试");
    await expect(page.locator("#preset-summary")).toContainText("200×200");
    await expect(page.locator("#map-credits")).toContainText("投喂点 1 个");
    await expect(page.locator(".preset-btn-custom")).toHaveAttribute("aria-pressed", "true");

    const snap = await snapshot(page);
    expect(snap.presetId).toBe("custom");
    expect(snap.alphaTotal).toBeCloseTo(20, 9);
    expect(snap.totalObservations).toBeCloseTo(0, 9);
    expect(snap.topN).toHaveLength(10);
    expect(snap.cards).toHaveLength(3);
    expect(Math.abs(snap.posteriorMeanSum - 1)).toBeLessThanOrEqual(1e-9);
    for (const rowScore of snap.topN) {
      expect(Number.isFinite(rowScore.expectedValue)).toBe(true);
      expect(rowScore.x).toBeGreaterThanOrEqual(0);
      expect(rowScore.x).toBeLessThan(size);
      expect(rowScore.y).toBeGreaterThanOrEqual(0);
      expect(rowScore.y).toBeLessThan(size);
    }
    await expect(page.locator("#task-list .task")).toHaveCount(3);
    await expect(page.locator("#task-list .task h3").first()).toContainText("自定义网格");
    await expect(page.locator('#scene-canvas')).toBeHidden();
    await expect(page.locator('#map-off')).toBeVisible();
    await expect(page.locator('[data-pin="sight"]')).toBeDisabled();

    await openXray(page);
    await expect(page.locator("#xray-top10 .xray-row")).toHaveCount(10);
    expect((await page.locator("#xray-top10 .xray-row").first().innerText()).length).toBeGreaterThan(0);
    await expect(page.locator("#zero-hint")).toContainText("零观测：后验 = 先验");
    await assertNormalized(page, snap);
    await closeXray(page);
  });
});
