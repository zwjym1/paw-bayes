import { expect, type Page } from "@playwright/test";
import type {} from "../../src/main";

export const SEEN_KEY = "paw-bayes.onboarding-guide.v1";

export interface PageIssues {
  errors: string[];
  external: string[];
}

export function trackPageIssues(page: Page): PageIssues {
  const errors: string[] = [];
  const external: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console.error: ${message.text()}`);
  });
  page.on("request", (request) => {
    const raw = request.url();
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      external.push(raw);
      return;
    }
    if (url.protocol === "data:" || url.protocol === "blob:") return;
    if ((url.protocol === "http:" || url.protocol === "https:") && (url.hostname === "127.0.0.1" || url.hostname === "localhost")) {
      return;
    }
    external.push(raw);
  });
  return { errors, external };
}

export function assertIssuesClean(issues: PageIssues): void {
  expect(issues.errors).toEqual([]);
  expect(issues.external).toEqual([]);
}

export async function waitSettled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
  await page.waitForTimeout(100);
}

/** 常规用例视为回访用户：预置已看过引导，避免遮罩拦截交互。 */
export async function openApp(page: Page): Promise<void> {
  await page.addInitScript((key) => {
    try {
      localStorage.setItem(key, "1");
    } catch {
      // ignore
    }
  }, SEEN_KEY);
  await page.goto("/");
  await expect(page.locator("#task-list .task")).toHaveCount(3);
  await expect(page.locator("#preset-summary")).toContainText("校园综合");
  await waitSettled(page);
}

export async function snapshot(page: Page) {
  return page.evaluate(() => window.__pawBayes!.getSnapshot());
}

export async function ensureCommand(page: Page): Promise<void> {
  if (await page.locator("#xray-drawer").isVisible().catch(() => false)) {
    await page.locator("#xray-close").click();
  } else if (await page.locator("#race-hud").isVisible().catch(() => false)) {
    await page.locator('[data-mode="command"]').click();
  }
  await expect(page.locator("#command")).toBeVisible();
}

export async function openQuickStart(page: Page): Promise<void> {
  const open = await page.locator("#quick-start").evaluate((el) => (el as HTMLDetailsElement).open);
  if (!open) await page.locator("#quick-start summary").click();
  await expect(page.locator("#preset-list .preset-btn").first()).toBeVisible();
}

export async function openCustomPanel(page: Page): Promise<void> {
  const open = await page.locator("#custom-panel").evaluate((el) => (el as HTMLDetailsElement).open);
  if (!open) await page.locator("#custom-panel summary").click();
  await expect(page.locator("#custom-json")).toBeVisible();
}

export async function selectPreset(page: Page, presetId: string): Promise<void> {
  await ensureCommand(page);
  await openQuickStart(page);
  await page.locator(`.preset-btn[data-preset-id="${presetId}"]`).click();
  await expect(page.locator(`.preset-btn[data-preset-id="${presetId}"]`)).toHaveAttribute("aria-pressed", "true");
  await waitSettled(page);
}

export async function submitClue(page: Page, text: string): Promise<void> {
  await page.locator("#nlp-input").fill(text);
  await page.locator("#nlp-submit").click();
}

export async function expectToast(page: Page, text: string | RegExp): Promise<void> {
  await expect(page.locator("#toast")).toBeVisible();
  await expect(page.locator("#toast")).toContainText(text);
}

export async function openXray(page: Page): Promise<void> {
  if (!(await page.locator("#xray-drawer").isVisible().catch(() => false))) {
    await page.locator("#xray-toggle").click();
  }
  await expect(page.locator("#xray-drawer")).toBeVisible();
  await expect(page.locator("#xray-top10 .xray-row")).toHaveCount(10);
}

export async function closeXray(page: Page): Promise<void> {
  await page.locator("#xray-close").click();
  await expect(page.locator("#xray-drawer")).toBeHidden();
}

export async function restartSession(page: Page): Promise<void> {
  await ensureCommand(page);
  await page.locator("#task-list .task [data-found]").first().click();
  await expect(page.locator("#task-list")).toContainText("找到猫了");
  await page.locator("#restart").click();
  await expect(page.locator("#task-list .task")).toHaveCount(3);
  await waitSettled(page);
}

export async function readXrayRows(page: Page) {
  return page.locator("#xray-top10 .xray-row").evaluateAll((rows) =>
    rows.map((row) => {
      const el = row as HTMLElement;
      const spans = el.querySelectorAll(":scope > span");
      return {
        rank: Number(spans[0]?.textContent?.trim()),
        coordText: spans[1]?.textContent?.trim() ?? "",
        title: spans[1]?.getAttribute("title") ?? "",
        meanText: el.querySelector("b")?.textContent?.trim() ?? "",
        ciTitle: el.querySelector(".ci")?.getAttribute("title") ?? "",
        siteId: el.dataset.site ?? "",
        ciSegments: el.querySelectorAll(".ci i").length,
        ciMarkers: el.querySelectorAll(".ci em").length,
      };
    }),
  );
}

export async function assertNormalized(
  page: Page,
  snap?: Awaited<ReturnType<typeof snapshot>>,
): Promise<void> {
  // 大网格（如 200×200）逐项求和的浮点尾差在 1e-12 量级，按内核同样的 1e-9 容差校验归一化。
  const normSum = Number(await page.locator("#norm-sum").innerText());
  expect(Number.isFinite(normSum)).toBe(true);
  expect(Math.abs(normSum - 1)).toBeLessThanOrEqual(1e-9);
  await expect(page.locator("#norm-status")).toHaveText("= 1 ✓");
  await expect(page.locator("#norm-status")).toHaveClass(/\bok\b/);
  const value = snap ?? (await snapshot(page));
  expect(Math.abs(value.posteriorMeanSum - 1)).toBeLessThanOrEqual(1e-9);
}

export function topNCore(s: Awaited<ReturnType<typeof snapshot>>) {
  return s.topN.map((row) => ({
    rank: row.rank,
    siteId: row.siteId,
    posteriorMean: row.posteriorMean,
    potentialFactor: row.potentialFactor,
    expectedValue: row.expectedValue,
    variance: row.variance,
    ciLower: row.ciLower,
    ciUpper: row.ciUpper,
  }));
}

export function cardCore(s: Awaited<ReturnType<typeof snapshot>>) {
  return s.cards.map((card) => ({
    slotIndex: card.slotIndex,
    volunteerLabel: card.volunteerLabel,
    siteId: card.siteId,
    landmarkTitle: card.landmarkTitle,
    searchTip: card.searchTip,
    terrainTag: card.terrainTag,
    confidenceBadge: card.confidenceBadge,
    zoneId: card.zoneId,
  }));
}
