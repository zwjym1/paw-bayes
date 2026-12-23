import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import type {
  PawBayesPayload,
  Preset,
  TerrainType,
} from '../src/types/pawBayes';
import { parseTerrain } from '../src/core/terrain';
import { buildPotentialFieldForPreset } from '../src/core/potentialField';
import {
  applyObservation,
  createPriorFromWeights,
  createUniformPrior,
  updatePosterior,
  validatePrior,
} from '../src/core/bayesEngine';
import { buildCandidateSites, selectSites } from '../src/core/siteSelector';
import {
  compileObservationLocally,
  observationsToCounts,
} from '../src/ai/observationCompiler';

const payloadUrl = new URL('../data/paw_bayes_presets_payload.json', import.meta.url);
const payload = JSON.parse(readFileSync(payloadUrl, 'utf8')) as PawBayesPayload;

function getPreset(presetId: string): Preset {
  const preset = payload.presets.find((item) => item.presetId === presetId);
  if (!preset) throw new Error(`测试数据缺少 preset "${presetId}"`);
  return preset;
}

function buildBase(preset: Preset) {
  const terrain = parseTerrain(preset, payload.simulationConfig);
  const field = buildPotentialFieldForPreset(terrain, preset);
  const candidates = buildCandidateSites(terrain, field);
  const prior = createPriorFromWeights(
    candidates.map((candidate) => candidate.id),
    candidates.map((candidate) => candidate.potential),
    20,
  );
  return { terrain, field, candidates, prior };
}

function resolve(texts: readonly string[]) {
  const preset = getPreset('preset_1');
  const base = buildBase(preset);
  const compiled = texts.map((text) => compileObservationLocally(text));
  const resolution = observationsToCounts(compiled, base.candidates, {
    width: base.terrain.width,
    height: base.terrain.height,
    foodSources: preset.foodSources,
  });
  return { ...base, compiled, resolution };
}

function buildLargePreset(size: number): Preset {
  const base = getPreset('preset_1');
  const terrain: TerrainType[][] = Array.from({ length: size }, (_, y) =>
    Array.from({ length: size }, (_, x) => {
      if (y < 2) return 'shrub';
      if (x < 2) return 'corridor';
      if (x >= size - 2) return 'cafeteria';
      return 'playground';
    }),
  );
  const mid = Math.floor(size / 2);
  return {
    ...base,
    presetId: `scale_${size}`,
    name: `规模测试 ${size}×${size}`,
    width: size,
    height: size,
    terrain,
    foodSources: [
      { x: mid, y: mid, strength: 1.5 },
      { x: mid + 1, y: mid, strength: 1.2 },
    ],
    initialSighting: { x: 1, y: 1 },
  };
}

describe('观测输入异常边界', () => {
  it('空输入与纯空白不产生计数，后验保持先验', () => {
    for (const text of ['', '   ', '\t\n']) {
      const { prior, resolution, compiled } = resolve([text]);
      expect(compiled[0].count).toBeNull();
      expect(resolution.counts).toEqual([]);
      expect(resolution.totalAssigned).toBe(0);
      expect(resolution.unresolved).toHaveLength(1);
      const posterior = updatePosterior(prior, resolution.counts);
      expect(posterior.posteriorAlpha).toEqual(prior.alpha);
      expect(posterior.mean.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 9);
    }
  });

  it('无法解析的句子进入 unresolved，不污染后验', () => {
    const { prior, resolution, compiled } = resolve(['今天天气不错']);
    expect(compiled[0].count).toBeNull();
    expect(compiled[0].target.kind).toBe('unknown');
    expect(resolution.counts).toEqual([]);
    expect(resolution.unresolved).toHaveLength(1);
    const posterior = updatePosterior(prior, resolution.counts);
    expect(posterior.posteriorAlpha).toEqual(prior.alpha);
    expect(posterior.totalAlpha).toBeCloseTo(20, 9);
  });

  it('负数计数（-3 只 / 负三只）被显式拒绝，不会误读为 +3', () => {
    for (const text of ['东侧来了 -3 只', '东侧来了负三只', '东侧－3只']) {
      const { prior, resolution, compiled } = resolve([text]);
      expect(compiled[0].count).toBeNull();
      expect(compiled[0].negated).toBe(false);
      expect(compiled[0].notes).toContain('negative_count_rejected');
      expect(compiled[0].target.direction).toBe('east');
      expect(resolution.counts).toEqual([]);
      expect(resolution.totalAssigned).toBe(0);
      expect(resolution.unresolved).toHaveLength(1);
      const posterior = updatePosterior(prior, resolution.counts);
      expect(posterior.posteriorAlpha).toEqual(prior.alpha);
      expect(posterior.totalAlpha).toBeCloseTo(20, 9);
    }
  });

  it('超大计数 1000 只按 1000 分摊并保持归一化与有限值', () => {
    const { prior, resolution, compiled, candidates } = resolve(['东侧来了 1000 只']);
    expect(compiled[0].count).toBe(1000);
    expect(resolution.unresolved).toHaveLength(0);
    expect(resolution.totalAssigned).toBe(1000);
    expect(resolution.counts).toHaveLength(30);
    const countSum = resolution.counts.reduce((sum, item) => sum + item.count, 0);
    expect(countSum).toBeCloseTo(1000, 9);
    for (const item of resolution.counts) {
      const candidate = candidates.find((entry) => entry.id === item.label)!;
      expect(candidate.x).toBeGreaterThanOrEqual(7);
      expect(item.count).toBeCloseTo(1000 / 30, 9);
    }
    const posterior = updatePosterior(prior, resolution.counts);
    expect(posterior.totalObservations).toBe(1000);
    expect(posterior.totalAlpha).toBeCloseTo(1020, 9);
    expect(Number.isFinite(posterior.totalAlpha)).toBe(true);
    expect(posterior.mean.every((value) => Number.isFinite(value))).toBe(true);
    const sum = posterior.mean.reduce((acc, value) => acc + value, 0);
    expect(Math.abs(sum - 1)).toBeLessThanOrEqual(1e-9);
    const decision = selectSites(candidates, posterior, { topN: 10, potentialWeight: 1 });
    expect(decision.topN).toHaveLength(10);
    expect(decision.topN[0].x).toBeGreaterThanOrEqual(7);
    for (let i = 1; i < decision.all.length; i += 1) {
      expect(decision.all[i - 1].expectedValue).toBeGreaterThanOrEqual(
        decision.all[i].expectedValue,
      );
    }
  });

  it('与预设不匹配的区域名/越界格点进入 unresolved，不改变后验', () => {
    const texts = ['cell_99_99 来了两只', '地下车库看到两只', 'x=12,y=8 今晚看到两只'];
    const { prior, resolution, compiled } = resolve(texts);
    expect(compiled[0].target.kind).toBe('site');
    expect(compiled[0].target.siteId).toBe('cell_99_99');
    expect(compiled[1].target.kind).toBe('unknown');
    expect(compiled[1].count).toBe(2);
    expect(compiled[2].target.siteId).toBe('cell_12_8');
    expect(resolution.counts).toEqual([]);
    expect(resolution.totalAssigned).toBe(0);
    expect(resolution.unresolved).toHaveLength(texts.length);
    const posterior = updatePosterior(prior, resolution.counts);
    expect(posterior.posteriorAlpha).toEqual(prior.alpha);
    expect(posterior.totalAlpha).toBeCloseTo(20, 9);
  });

  it('正常观测仍按原口径分摊（回归保护）', () => {
    const { prior, resolution, compiled } = resolve(['东侧昨晚来了三只']);
    expect(compiled[0].count).toBe(3);
    expect(resolution.counts).toHaveLength(30);
    expect(resolution.totalAssigned).toBe(3);
    const posterior = updatePosterior(prior, resolution.counts);
    expect(posterior.totalAlpha).toBeCloseTo(23, 9);
    const sum = posterior.mean.reduce((acc, value) => acc + value, 0);
    expect(Math.abs(sum - 1)).toBeLessThanOrEqual(1e-9);
  });
});

describe('数值边界', () => {
  it('全部候选观测为 0 时后验严格退化回先验', () => {
    const preset = getPreset('preset_1');
    const { candidates, prior } = buildBase(preset);
    const zeroObservations = candidates.map((candidate) => ({
      label: candidate.id,
      count: 0,
    }));
    const zeroPosterior = updatePosterior(prior, zeroObservations);
    const priorOnly = updatePosterior(prior, []);

    expect(zeroPosterior.posteriorAlpha).toEqual(prior.alpha);
    expect(zeroPosterior.totalObservations).toBe(0);
    expect(zeroPosterior.observationCounts.every((value) => value === 0)).toBe(true);
    expect(zeroPosterior.mean).toEqual(priorOnly.mean);
    expect(zeroPosterior.variance).toEqual(priorOnly.variance);
    expect(zeroPosterior.credibleIntervals).toEqual(priorOnly.credibleIntervals);
    expect(applyObservation(prior, zeroObservations).alpha).toEqual(prior.alpha);

    const zeroResolution = observationsToCounts(
      [compileObservationLocally('北门投喂点这周没人')],
      candidates,
      { width: 10, height: 10, foodSources: preset.foodSources },
    );
    expect(zeroResolution.counts).toEqual([]);
    expect(updatePosterior(prior, zeroResolution.counts).posteriorAlpha).toEqual(prior.alpha);
  });

  it('Σα 极大时归一化偏离不超过 1e-9，方差与置信区间保持有限', () => {
    const preset = getPreset('preset_1');
    const { candidates } = buildBase(preset);
    const labels = candidates.map((candidate) => candidate.id);
    const scales = [1e6, 1e9, 1e12, 1e15];
    const deviations: string[] = [];

    for (const scale of scales) {
      const alpha = candidates.map((_, index) => scale * (1 + (index % 5) * 0.1));
      const posterior = updatePosterior({ labels, alpha }, []);
      const sum = posterior.mean.reduce((acc, value) => acc + value, 0);
      const deviation = Math.abs(sum - 1);
      deviations.push(`${scale.toExponential(0)}:${deviation.toExponential(2)}`);

      expect(Number.isFinite(posterior.totalAlpha)).toBe(true);
      expect(deviation).toBeLessThanOrEqual(1e-9);
      expect(posterior.mean.every((value) => Number.isFinite(value) && value >= 0)).toBe(
        true,
      );
      expect(
        posterior.variance.every((value) => Number.isFinite(value) && value >= 0),
      ).toBe(true);
      for (const interval of posterior.credibleIntervals) {
        expect(Number.isFinite(interval.lower)).toBe(true);
        expect(Number.isFinite(interval.upper)).toBe(true);
        expect(interval.lower).toBeGreaterThanOrEqual(0);
        expect(interval.upper).toBeLessThanOrEqual(1);
        expect(interval.lower).toBeLessThanOrEqual(interval.upper);
      }
    }
    console.log(`[numeric] max |Σmean-1| by scale -> ${deviations.join(', ')}`);
  });

  it('先验全零/非法先验被显式拒绝；权重全零时回退为均匀先验', () => {
    expect(() => validatePrior({ labels: ['a', 'b'], alpha: [0, 0] })).toThrow(
      /必须为正有限数/,
    );
    expect(() => updatePosterior({ labels: ['a', 'b'], alpha: [0, 0] })).toThrow(
      /必须为正有限数/,
    );
    expect(() => updatePosterior({ labels: ['a', 'b'], alpha: [-1, 1] })).toThrow(
      /必须为正有限数/,
    );
    expect(() => updatePosterior({ labels: ['a', 'b'], alpha: [Infinity, 1] })).toThrow(
      /必须为正有限数/,
    );
    expect(() => createUniformPrior(['a', 'b'], 0)).toThrow(/totalConcentration/);
    expect(() => createPriorFromWeights(['a', 'b'], [0, 0], 0)).toThrow(
      /totalConcentration/,
    );
    expect(() => createPriorFromWeights([], [], 20)).toThrow(/labels/);

    const fallback = createPriorFromWeights(['a', 'b'], [0, 0], 20);
    expect(fallback.alpha).toEqual([10, 10]);
    expect(fallback.alpha.every((value) => Number.isFinite(value) && value > 0)).toBe(true);
    const posterior = updatePosterior(fallback, []);
    expect(posterior.totalAlpha).toBeCloseTo(20, 9);
    expect(posterior.mean.reduce((acc, value) => acc + value, 0)).toBeCloseTo(1, 9);
  });

  it('连续多轮观测累计后无可见漂移（引擎层 20 轮）', () => {
    const preset = getPreset('preset_1');
    const { candidates, prior } = buildBase(preset);
    const compiled = compileObservationLocally('东侧昨晚来了三只');
    const resolution = observationsToCounts([compiled], candidates, {
      width: 10,
      height: 10,
      foodSources: preset.foodSources,
    });

    let current = prior;
    for (let round = 0; round < 20; round += 1) {
      current = applyObservation(current, resolution.counts);
    }
    const posterior = updatePosterior(current, []);
    const totalAlpha = current.alpha.reduce((sum, value) => sum + value, 0);
    const sumMean = posterior.mean.reduce((sum, value) => sum + value, 0);

    expect(totalAlpha).toBeCloseTo(20 + 20 * 3, 9);
    expect(Math.abs(sumMean - 1)).toBeLessThanOrEqual(1e-9);
    expect(posterior.mean.every((value) => Number.isFinite(value))).toBe(true);
    const decision = selectSites(candidates, posterior, { topN: 10, potentialWeight: 1 });
    expect(decision.topN).toHaveLength(10);
    for (let i = 1; i < decision.all.length; i += 1) {
      expect(decision.all[i - 1].expectedValue).toBeGreaterThanOrEqual(
        decision.all[i].expectedValue,
      );
    }
  });
});

describe('规模实测', () => {
  it('50×50 候选点（2500 个）Top-N 排序与后验更新耗时实测', () => {
    const preset = buildLargePreset(50);
    const terrain = parseTerrain(preset, payload.simulationConfig);
    const field = buildPotentialFieldForPreset(terrain, preset);
    const candidates = buildCandidateSites(terrain, field);
    expect(candidates).toHaveLength(2500);
    const prior = createPriorFromWeights(
      candidates.map((candidate) => candidate.id),
      candidates.map((candidate) => candidate.potential),
      20,
    );

    const updateStart = performance.now();
    const posterior = updatePosterior(prior, []);
    const updateMs = performance.now() - updateStart;

    const selectStart = performance.now();
    const decision = selectSites(candidates, posterior, { topN: 10, potentialWeight: 1 });
    const selectMs = performance.now() - selectStart;

    const compiled = compileObservationLocally('东侧昨晚来了三只');
    const resolution = observationsToCounts([compiled], candidates, {
      width: preset.width,
      height: preset.height,
      foodSources: preset.foodSources,
    });
    const updateAfterObsStart = performance.now();
    const updatedPosterior = updatePosterior(
      applyObservation(prior, resolution.counts),
      [],
    );
    const updateAfterObsMs = performance.now() - updateAfterObsStart;

    console.log(
      `[scale] n=${candidates.length} updatePosterior=${updateMs.toFixed(2)}ms ` +
        `selectSites=${selectMs.toFixed(2)}ms updateAfterObs=${updateAfterObsMs.toFixed(2)}ms`,
    );

    expect(decision.topN).toHaveLength(10);
    expect(decision.all).toHaveLength(2500);
    expect(updatedPosterior.totalAlpha).toBeCloseTo(23, 9);
    const updatedSum = updatedPosterior.mean.reduce((sum, value) => sum + value, 0);
    expect(Math.abs(updatedSum - 1)).toBeLessThanOrEqual(1e-9);
    for (let i = 1; i < decision.all.length; i += 1) {
      expect(decision.all[i - 1].expectedValue).toBeGreaterThanOrEqual(
        decision.all[i].expectedValue,
      );
    }
    // 宽松上限仅防性能退化，不作为硬性能契约；实测值见日志与 docs/e2e-findings.md
    expect(updateMs).toBeLessThan(5000);
    expect(selectMs).toBeLessThan(1000);
    expect(updateAfterObsMs).toBeLessThan(5000);
  });
});
