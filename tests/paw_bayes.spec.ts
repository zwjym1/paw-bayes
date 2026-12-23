import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import type {
  CompiledObservation,
  PawBayesPayload,
  Preset,
} from '../src/types/pawBayes';
import {
  aggregateRegions,
  euclideanDistance,
  getTerrainCell,
  parseTerrain,
} from '../src/core/terrain';
import {
  buildPotentialFieldForPreset,
  createPotentialFieldConfig,
  getPotentialCell,
  normalizedPotential,
  sourceAttraction,
} from '../src/core/potentialField';
import {
  applyObservation,
  betaQuantile,
  createPriorFromWeights,
  createSeededRng,
  createUniformPrior,
  deriveTrialSeed,
  posteriorToPrior,
  regularizedIncompleteBeta,
  sampleDirichletWithSeed,
  samplePosteriorDraws,
  updatePosterior,
} from '../src/core/bayesEngine';
import {
  buildCandidateSites,
  expectedValueFor,
  selectSites,
} from '../src/core/siteSelector';
import {
  compileObservationLocally,
  compileObservations,
  compileObservationsLocally,
  observationsToCounts,
  parseChineseNumeral,
} from '../src/ai/observationCompiler';

const payloadUrl = new URL('../data/paw_bayes_presets_payload.json', import.meta.url);
const payload = JSON.parse(readFileSync(payloadUrl, 'utf8')) as PawBayesPayload;

function getPreset(presetId: string): Preset {
  const preset = payload.presets.find((item) => item.presetId === presetId);
  if (!preset) throw new Error(`测试数据缺少 preset "${presetId}"`);
  return preset;
}

function buildPipeline(
  presetId: string,
  seed: number,
  observationTexts: readonly string[] = [],
) {
  const preset = getPreset(presetId);
  const terrain = parseTerrain(preset, payload.simulationConfig);
  const field = buildPotentialFieldForPreset(terrain, preset);
  const candidates = buildCandidateSites(terrain, field);
  const prior = createPriorFromWeights(
    candidates.map((candidate) => candidate.id),
    candidates.map((candidate) => candidate.potential),
    20,
  );
  const observations = compileObservationsLocally(observationTexts);
  const resolution = observationsToCounts(observations, candidates, {
    width: terrain.width,
    height: terrain.height,
    foodSources: preset.foodSources,
  });
  const posterior = updatePosterior(prior, resolution.counts);
  const decision = selectSites(candidates, posterior, { topN: 10, potentialWeight: 1 });
  const draws = samplePosteriorDraws(posterior.posteriorAlpha, 5, seed);
  return {
    preset,
    terrain,
    field,
    candidates,
    prior,
    observations,
    resolution,
    posterior,
    decision,
    draws,
  };
}

describe('数据载荷与地形解析', () => {
  it('解析 10×10 地形矩阵并保留坐标/地形/代价一致性', () => {
    const preset = getPreset('preset_1');
    const terrain = parseTerrain(preset, payload.simulationConfig);

    expect(terrain.width).toBe(preset.width);
    expect(terrain.height).toBe(preset.height);
    expect(terrain.flatCells).toHaveLength(preset.width * preset.height);
    expect(terrain.passableCount).toBe(terrain.flatCells.length);

    for (let y = 0; y < terrain.height; y += 1) {
      for (let x = 0; x < terrain.width; x += 1) {
        const cell = terrain.cells[y][x];
        const spec = payload.simulationConfig.terrainSpecs[preset.terrain[y][x]];
        expect(cell.x).toBe(x);
        expect(cell.y).toBe(y);
        expect(cell.id).toBe(`cell_${x}_${y}`);
        expect(cell.terrain).toBe(preset.terrain[y][x]);
        expect(cell.passable).toBe(true);
        expect(cell.hiding).toBe(spec.hiding);
        expect(cell.pod).toBe(spec.pod);
        expect(cell.moveCostMinutes).toBe(payload.simulationConfig.walkMinPerCell);
        expect(cell.searchCostMinutes).toBe(spec.search_min);
        expect(cell.traversalCostMinutes).toBe(
          payload.simulationConfig.walkMinPerCell + spec.search_min,
        );
      }
    }

    expect(getTerrainCell(terrain, -1, 0)).toBeUndefined();
    expect(getTerrainCell(terrain, terrain.width, 0)).toBeUndefined();
    expect(getTerrainCell(terrain, 0, terrain.height)).toBeUndefined();
  });

  it('区域聚合覆盖全部单元格、占比和为 1 且统计值与地形规格一致', () => {
    const preset = getPreset('preset_1');
    const terrain = parseTerrain(preset, payload.simulationConfig);
    const regions = aggregateRegions(terrain);

    expect(regions).toEqual(terrain.regions);
    expect(regions.reduce((sum, region) => sum + region.cellCount, 0)).toBe(
      terrain.flatCells.length,
    );
    expect(regions.reduce((sum, region) => sum + region.shareOfMap, 0)).toBeCloseTo(1, 12);

    for (const region of regions) {
      const spec = payload.simulationConfig.terrainSpecs[region.terrain];
      expect(region.meanHiding).toBeCloseTo(spec.hiding, 12);
      expect(region.meanPod).toBeCloseTo(spec.pod, 12);
      expect(region.meanTraversalCostMinutes).toBeCloseTo(
        payload.simulationConfig.walkMinPerCell + spec.search_min,
        12,
      );
      expect(region.passableCellCount).toBe(region.cellCount);
    }

    const playground = regions.find((region) => region.terrain === 'playground');
    const shrub = regions.find((region) => region.terrain === 'shrub');
    expect(playground).toBeDefined();
    expect(shrub).toBeDefined();
    expect(playground!.meanTraversalCostMinutes).toBeLessThan(
      shrub!.meanTraversalCostMinutes,
    );
  });

  it('非法地形矩阵/未知地形类型会被拒绝', () => {
    const preset = getPreset('preset_1');
    const badPreset: Preset = {
      ...preset,
      terrain: preset.terrain.map((row, y) =>
        y === 0 ? row.map((cell, x) => (x === 0 ? ('lava' as never) : cell)) : row,
      ),
    };
    expect(() => parseTerrain(badPreset, payload.simulationConfig)).toThrow();

    const badShape: Preset = {
      ...preset,
      terrain: preset.terrain.slice(0, preset.height - 1),
    };
    expect(() => parseTerrain(badShape, payload.simulationConfig)).toThrow();
  });
});

describe('投喂点势场', () => {
  it('单源吸引势随距离严格单调衰减', () => {
    const distances = [0, 0.25, 0.5, 1, 2, 3, 4, 6, 9];
    const values = distances.map((distance) => sourceAttraction(distance, 1.5, 3));
    for (let i = 1; i < values.length; i += 1) {
      expect(values[i]).toBeLessThan(values[i - 1]);
    }
    expect(values[0]).toBeCloseTo(1.5, 12);
    expect(sourceAttraction(0, 2, 3)).toBeCloseTo(2 * sourceAttraction(0, 1, 3), 12);
  });

  it('预设地形上沿同一地形带远离投喂点时势场严格衰减', () => {
    const preset = getPreset('preset_1');
    const terrain = parseTerrain(preset, payload.simulationConfig);
    const field = buildPotentialFieldForPreset(terrain, preset);
    const source = preset.foodSources[0];

    // preset_1 第 6 行全部是 corridor，地形因子相同，排除地形差异干扰。
    const xs = [7, 6, 5, 4, 3, 2, 1, 0];
    const cells = xs.map((x) => getPotentialCell(field, x, 6)!);
    for (const cell of cells) {
      expect(cell.terrain).toBe('corridor');
    }
    for (let i = 1; i < cells.length; i += 1) {
      const previous = cells[i - 1];
      const current = cells[i];
      expect(euclideanDistance(current.x, current.y, source.x, source.y)).toBeGreaterThan(
        euclideanDistance(previous.x, previous.y, source.x, source.y),
      );
      expect(current.rawAttraction).toBeLessThan(previous.rawAttraction);
      expect(current.effectivePotential).toBeLessThan(previous.effectivePotential);
    }
  });

  it('势场与地形交互公式一致，关闭交互时地形因子为 1', () => {
    const preset = getPreset('preset_1');
    const terrain = parseTerrain(preset, payload.simulationConfig);
    const field = buildPotentialFieldForPreset(terrain, preset);
    const config = createPotentialFieldConfig(preset);

    for (const cell of field.flat) {
      const terrainCell = getTerrainCell(terrain, cell.x, cell.y)!;
      expect(cell.terrainFactor).toBeCloseTo(1 + config.betaHide * terrainCell.hiding, 12);
      expect(cell.effectivePotential).toBeCloseTo(
        config.betaFood * cell.rawAttraction * cell.terrainFactor,
        12,
      );
    }

    const noTerrain = buildPotentialFieldForPreset(terrain, preset, {
      terrainInteraction: false,
    });
    expect(noTerrain.flat.every((cell) => cell.terrainFactor === 1)).toBe(true);

    const maxCell = field.flat.reduce((best, cell) =>
      cell.effectivePotential > best.effectivePotential ? cell : best,
    );
    expect(normalizedPotential(field, maxCell.effectivePotential)).toBe(1);
    expect(normalizedPotential(field, 0)).toBe(0);
    for (const cell of field.flat) {
      const value = normalizedPotential(field, cell.effectivePotential);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });

  it('多投喂点 additive 为叠加、competitive 为最强源主导', () => {
    const preset = getPreset('preset_1');
    expect(preset.foodSources.length).toBeGreaterThanOrEqual(2);
    const terrain = parseTerrain(preset, payload.simulationConfig);
    const fieldAll = buildPotentialFieldForPreset(terrain, preset);
    const fieldSingleA = buildPotentialFieldForPreset(terrain, {
      ...preset,
      foodSources: [preset.foodSources[0]],
    });
    const fieldSingleB = buildPotentialFieldForPreset(terrain, {
      ...preset,
      foodSources: [preset.foodSources[1]],
    });
    const fieldCompetitive = buildPotentialFieldForPreset(terrain, preset, {
      aggregation: 'competitive',
    });

    expect(fieldAll.config.aggregation).toBe('additive');
    expect(fieldCompetitive.config.aggregation).toBe('competitive');

    for (let i = 0; i < fieldAll.flat.length; i += 1) {
      const a = fieldSingleA.flat[i].rawAttraction;
      const b = fieldSingleB.flat[i].rawAttraction;
      expect(fieldAll.flat[i].rawAttraction).toBeCloseTo(a + b, 12);
      expect(fieldCompetitive.flat[i].rawAttraction).toBeCloseTo(Math.max(a, b), 12);
    }

    const sourceCell = getPotentialCell(fieldAll, preset.foodSources[0].x, preset.foodSources[0].y)!;
    expect(sourceCell.dominantSourceId).toBe('food_0');
    expect(sourceCell.sourceContributions.food_0).toBeCloseTo(
      preset.foodSources[0].strength,
      12,
    );
  });
});

describe('贝叶斯共轭更新', () => {
  it('小规模手算样例与 Dirichlet-多项共轭结果一致', () => {
    const prior = { labels: ['A', 'B', 'C'], alpha: [1, 2, 3] };
    const posterior = updatePosterior(prior, [
      { label: 'A', count: 2 },
      { label: 'B', count: 1 },
      { label: 'C', count: 0 },
    ]);

    // 手算: alpha' = [1+2, 2+1, 3+0] = [3,3,3], totalAlpha = 9, mean = [1/3,1/3,1/3]
    expect(posterior.posteriorAlpha).toEqual([3, 3, 3]);
    expect(posterior.totalAlpha).toBe(9);
    expect(posterior.totalObservations).toBe(3);
    expect(posterior.observationCounts).toEqual([2, 1, 0]);
    for (const value of posterior.mean) {
      expect(value).toBeCloseTo(1 / 3, 12);
    }
    // 手算边际 Beta(3,6) 方差: 3*6 / (9^2 * 10) = 18/810 = 1/45
    for (const value of posterior.variance) {
      expect(value).toBeCloseTo(1 / 45, 12);
    }
    for (const [index, interval] of posterior.credibleIntervals.entries()) {
      expect(interval.level).toBe(0.95);
      expect(interval.lower).toBeGreaterThanOrEqual(0);
      expect(interval.upper).toBeLessThanOrEqual(1);
      expect(interval.lower).toBeLessThanOrEqual(posterior.mean[index]);
      expect(posterior.mean[index]).toBeLessThanOrEqual(interval.upper);
    }
  });

  it('两类别手算样例与增量/批量一致性', () => {
    const prior = { labels: ['hit', 'miss'], alpha: [1, 1] };
    const observations = [
      { label: 'hit', count: 2 },
      { label: 'miss', count: 1 },
      { label: 'hit', count: 1 },
    ];
    const batch = updatePosterior(prior, observations);

    // 手算: alpha' = [1+3, 1+1] = [4,2], total=6, mean=[2/3,1/3]
    expect(batch.posteriorAlpha).toEqual([4, 2]);
    expect(batch.mean[0]).toBeCloseTo(2 / 3, 12);
    expect(batch.mean[1]).toBeCloseTo(1 / 3, 12);
    // 方差: 4*2 / (6^2 * 7) = 8/252 = 2/63
    expect(batch.variance[0]).toBeCloseTo(2 / 63, 12);
    expect(batch.variance[1]).toBeCloseTo(2 / 63, 12);

    let incremental = prior;
    for (const observation of observations) {
      incremental = applyObservation(incremental, observation);
    }
    expect(incremental.alpha).toEqual(batch.posteriorAlpha);

    const step1 = updatePosterior(prior, [observations[0], observations[1]]);
    const step2 = updatePosterior(posteriorToPrior(step1), [observations[2]]);
    expect(step2.posteriorAlpha).toEqual(batch.posteriorAlpha);
    expect(step2.mean[0]).toBeCloseTo(batch.mean[0], 12);
    expect(step2.mean[1]).toBeCloseTo(batch.mean[1], 12);
    expect(step2.variance[0]).toBeCloseTo(batch.variance[0], 12);
  });

  it('后验均值归一化为 1，方差/置信区间满足基本约束', () => {
    for (const preset of payload.presets) {
      const result = buildPipeline(preset.presetId, payload.simulationConfig.mcSeed, [
        '东侧昨晚来了三只',
        '食堂昨天看到两只',
      ]);
      const posterior = result.posterior;
      expect(posterior.mean).toHaveLength(posterior.labels.length);
      expect(posterior.mean.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 12);
      expect(posterior.totalAlpha).toBeCloseTo(
        result.prior.alpha.reduce((sum, value) => sum + value, 0) +
          posterior.totalObservations,
        12,
      );

      for (let i = 0; i < posterior.labels.length; i += 1) {
        expect(posterior.mean[i]).toBeGreaterThan(0);
        expect(posterior.mean[i]).toBeLessThan(1);
        expect(posterior.variance[i]).toBeGreaterThanOrEqual(0);
        expect(posterior.stdDev[i]).toBeCloseTo(Math.sqrt(posterior.variance[i]), 12);
        const interval = posterior.credibleIntervals[i];
        expect(interval.lower).toBeGreaterThanOrEqual(0);
        expect(interval.upper).toBeLessThanOrEqual(1);
        expect(interval.lower).toBeLessThanOrEqual(interval.upper);
      }

      const narrower = updatePosterior(result.prior, result.resolution.counts, {
        credibleLevel: 0.9,
      }).credibleIntervals;
      const wider = updatePosterior(result.prior, result.resolution.counts, {
        credibleLevel: 0.99,
      }).credibleIntervals;
      for (let i = 0; i < posterior.labels.length; i += 1) {
        expect(narrower[i].lower).toBeGreaterThanOrEqual(wider[i].lower - 1e-9);
        expect(narrower[i].upper).toBeLessThanOrEqual(wider[i].upper + 1e-9);
      }
    }
  });

  it('零观测时后验等于先验（无观测、空数组、全零计数一致）', () => {
    const prior = { labels: ['A', 'B', 'C'], alpha: [2, 3, 5] };
    const total = 10;
    const noArg = updatePosterior(prior);
    const empty = updatePosterior(prior, []);
    const zeroCounts = updatePosterior(prior, [
      { label: 'A', count: 0 },
      { label: 'B', count: 0 },
      { label: 'C', count: 0 },
    ]);

    for (const posterior of [noArg, empty, zeroCounts]) {
      expect(posterior.posteriorAlpha).toEqual(prior.alpha);
      expect(posterior.totalObservations).toBe(0);
      expect(posterior.observationCounts).toEqual([0, 0, 0]);
      posterior.mean.forEach((value, index) => {
        expect(value).toBeCloseTo(prior.alpha[index] / total, 12);
      });
    }
    expect(noArg.mean).toEqual(empty.mean);
    expect(empty.mean).toEqual(zeroCounts.mean);
    expect(empty.credibleIntervals).toEqual(zeroCounts.credibleIntervals);
  });

  it('观测标签未知/计数为负会抛错，ignoreUnknownLabels 可显式忽略', () => {
    const prior = { labels: ['A', 'B'], alpha: [1, 1] };
    expect(() => updatePosterior(prior, [{ label: 'Z', count: 1 }])).toThrow();
    expect(() =>
      updatePosterior(prior, [{ label: 'Z', count: 1 }], { ignoreUnknownLabels: true }),
    ).not.toThrow();
    expect(() => updatePosterior(prior, [{ label: 'A', count: -1 }])).toThrow();
  });

  it('先验构造满足归一化与权重比例', () => {
    const uniform = createUniformPrior(['a', 'b'], 4);
    expect(uniform.alpha).toEqual([2, 2]);

    const weighted = createPriorFromWeights(['a', 'b', 'c'], [1, 2, 5], 8);
    expect(weighted.alpha).toEqual([1, 2, 5]);

    const fallback = createPriorFromWeights(['a', 'b', 'c'], [0, 0, 0], 6);
    for (const alpha of fallback.alpha) {
      expect(alpha).toBeCloseTo(2, 6);
    }

    expect(() => createUniformPrior([], 1)).toThrow();
    expect(() => updatePosterior({ labels: ['a', 'a'], alpha: [1, 1] })).toThrow();
    expect(() => updatePosterior({ labels: ['a'], alpha: [0] })).toThrow();
  });

  it('正则化不完全 Beta 与分位数满足对称恒等式', () => {
    expect(regularizedIncompleteBeta(0.5, 2, 2)).toBeCloseTo(0.5, 10);
    expect(betaQuantile(0.5, 2, 2)).toBeCloseTo(0.5, 8);
    expect(regularizedIncompleteBeta(0.3, 2, 5)).toBeGreaterThan(0);
    expect(regularizedIncompleteBeta(0.3, 2, 5)).toBeLessThan(1);
    expect(betaQuantile(0.25, 3, 6)).toBeLessThan(betaQuantile(0.75, 3, 6));
  });
});

describe('确定性随机数与固定 seed 可复现', () => {
  it('trialSeed 公式与数据中的 trialSeedFormula 一致', () => {
    const { mcSeed } = payload.simulationConfig;
    for (const trialIdx of [0, 1, 2, 17]) {
      expect(deriveTrialSeed(mcSeed, trialIdx)).toBe(mcSeed + trialIdx * 17 + 1);
    }
    expect(() => deriveTrialSeed(mcSeed, -1)).toThrow();
  });

  it('固定 seed 下重复采样逐位一致且每次采样归一化', () => {
    const alpha = [2, 3, 5, 1];
    const seed = payload.simulationConfig.mcSeed;

    const rngA = createSeededRng(seed);
    const rngB = createSeededRng(seed);
    for (let i = 0; i < 8; i += 1) {
      expect(rngA()).toBe(rngB());
    }

    const drawA = sampleDirichletWithSeed(alpha, seed);
    const drawB = sampleDirichletWithSeed(alpha, seed);
    expect(drawA).toEqual(drawB);
    expect(drawA.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 12);
    for (const value of drawA) {
      expect(value).toBeGreaterThan(0);
    }

    const batchA = samplePosteriorDraws(alpha, 4, seed);
    const batchB = samplePosteriorDraws(alpha, 4, seed);
    expect(JSON.stringify(batchA)).toBe(JSON.stringify(batchB));
    for (const draw of batchA) {
      expect(draw.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 12);
    }
  });

  it('固定 seed 下完整流水线重复运行逐位一致', () => {
    const texts = ['东侧昨晚来了三只', '北门投喂点这周没人', '食堂昨天看到两只'];
    const runA = buildPipeline('preset_1', payload.simulationConfig.mcSeed, texts);
    const runB = buildPipeline('preset_1', payload.simulationConfig.mcSeed, texts);
    expect(JSON.stringify(runA)).toBe(JSON.stringify(runB));
  });
});

describe('选址排序与 Top-N', () => {
  it('Top-N 与期望值单调一致、排名连续且方差公式正确', () => {
    const texts = ['东侧昨晚来了三只', '食堂昨天看到两只'];
    const result = buildPipeline('preset_1', payload.simulationConfig.mcSeed, texts);
    const { decision, candidates, posterior } = result;

    expect(decision.all).toHaveLength(candidates.length);
    expect(decision.topN).toHaveLength(10);
    expect(decision.topN).toEqual(decision.all.slice(0, 10));

    for (let i = 0; i < decision.all.length; i += 1) {
      const score = decision.all[i];
      expect(score.rank).toBe(i + 1);
      if (i > 0) {
        const previous = decision.all[i - 1];
        expect(previous.expectedValue).toBeGreaterThanOrEqual(score.expectedValue);
        if (previous.expectedValue === score.expectedValue) {
          expect(previous.siteId < score.siteId).toBe(true);
        }
      }
      const formula = expectedValueFor(
        score.posteriorMean,
        score.normalizedPotential,
        decision.config.potentialWeight,
      );
      expect(score.potentialFactor).toBeCloseTo(formula.potentialFactor, 12);
      expect(score.expectedValue).toBeCloseTo(formula.expectedValue, 12);
      expect(score.variance).toBeCloseTo(
        score.posteriorVariance * formula.potentialFactor * formula.potentialFactor,
        12,
      );
      expect(score.credibleInterval).toBeDefined();
      expect(score.credibleInterval!.lower).toBeLessThanOrEqual(
        score.credibleInterval!.upper,
      );
    }

    const topMin = decision.topN[decision.topN.length - 1].expectedValue;
    const rest = decision.all.slice(decision.topN.length);
    if (rest.length > 0) {
      expect(topMin).toBeGreaterThanOrEqual(rest[0].expectedValue);
    }

    // 势场权重为 0 时退化为纯后验均值排序。
    const pure = selectSites(candidates, posterior, { topN: 5, potentialWeight: 0 });
    for (let i = 1; i < pure.all.length; i += 1) {
      expect(pure.all[i - 1].posteriorMean).toBeGreaterThanOrEqual(
        pure.all[i].posteriorMean,
      );
    }
    expect(pure.topN[0].expectedValue).toBeCloseTo(pure.topN[0].posteriorMean, 12);
    expect(pure.topN[0].variance).toBeCloseTo(pure.topN[0].posteriorVariance, 12);
  });

  it('选址结果对同一输入完全确定，且缺少后验标签会抛错', () => {
    const result = buildPipeline('preset_2', payload.simulationConfig.mcSeed, [
      '北侧昨晚看到两只',
    ]);
    const first = selectSites(result.candidates, result.posterior, {
      topN: 7,
      potentialWeight: 0.5,
    });
    const second = selectSites(result.candidates, result.posterior, {
      topN: 7,
      potentialWeight: 0.5,
    });
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.topN).toHaveLength(7);

    const partialPosterior = {
      ...result.posterior,
      labels: result.posterior.labels.slice(1),
      mean: result.posterior.mean.slice(1),
      variance: result.posterior.variance.slice(1),
      credibleIntervals: result.posterior.credibleIntervals.slice(1),
    };
    expect(() =>
      selectSites(result.candidates, partialPosterior, { topN: 3, potentialWeight: 1 }),
    ).toThrow();
  });
});

describe('自然语言观测编译', () => {
  it('中文数字解析覆盖常见写法', () => {
    expect(parseChineseNumeral('三')).toBe(3);
    expect(parseChineseNumeral('两')).toBe(2);
    expect(parseChineseNumeral('十')).toBe(10);
    expect(parseChineseNumeral('十一')).toBe(11);
    expect(parseChineseNumeral('二十三')).toBe(23);
    expect(parseChineseNumeral('一百零五')).toBe(105);
    expect(parseChineseNumeral('12')).toBe(12);
    expect(parseChineseNumeral('很多')).toBeNull();
  });

  it('“东侧昨晚来了三只”编译为方向东/昨晚/3 只', () => {
    const compiled = compileObservationLocally('东侧昨晚来了三只');
    expect(compiled.count).toBe(3);
    expect(compiled.negated).toBe(false);
    expect(compiled.target.kind).toBe('region');
    expect(compiled.target.direction).toBe('east');
    expect(compiled.timeWindow).toBe('last_night');
    expect(compiled.source).toBe('regex');
    expect(compiled.confidence).toBeGreaterThan(0.5);
    expect(compiled.notes).toContain('local_regex');
  });

  it('“北门投喂点这周没人”编译为北门/本周/零观测', () => {
    const compiled = compileObservationLocally('北门投喂点这周没人');
    expect(compiled.count).toBe(0);
    expect(compiled.negated).toBe(true);
    expect(compiled.target.kind).toBe('feeding_point');
    expect(compiled.target.direction).toBe('north');
    expect(compiled.target.label).toContain('北门投喂点');
    expect(compiled.timeWindow).toBe('this_week');
    expect(compiled.source).toBe('regex');
  });

  it('地形、显式坐标与默认数量解析', () => {
    const cafeteria = compileObservationLocally('食堂昨天看到五只');
    expect(cafeteria.count).toBe(5);
    expect(cafeteria.target.terrain).toBe('cafeteria');
    expect(cafeteria.target.direction).toBeUndefined();
    expect(cafeteria.timeWindow).toBe('yesterday');

    const explicit = compileObservationLocally('cell_7_4 今晚看到两只');
    expect(explicit.target.kind).toBe('site');
    expect(explicit.target.siteId).toBe('cell_7_4');
    expect(explicit.count).toBe(2);
    expect(explicit.timeWindow).toBe('tonight');

    const coord = compileObservationLocally('x=3,y=4 今天有猫');
    expect(coord.target.siteId).toBe('cell_3_4');
    expect(coord.timeWindow).toBe('today');

    const defaulted = compileObservationLocally('西边草丛最近有猫');
    expect(defaulted.count).toBe(1);
    expect(defaulted.negated).toBe(false);
    expect(defaulted.target.direction).toBe('west');
    expect(defaulted.target.terrain).toBe('shrub');
    expect(defaulted.timeWindow).toBe('recent');
    expect(defaulted.notes).toContain('count_defaulted_to_1');

    const zero = compileObservationLocally('操场今天没有猫');
    expect(zero.count).toBe(0);
    expect(zero.negated).toBe(true);
    expect(zero.target.terrain).toBe('playground');

    const combo = compileObservationLocally('西北角 3 只');
    expect(combo.count).toBe(3);
    expect(combo.target.direction).toBe('northwest');
  });

  it('无 API Key 时走本地正则降级；注入 LLM 失败时单条降级', async () => {
    const texts = ['东侧昨晚来了三只', '北门投喂点这周没人'];
    const noKey = await compileObservations(texts, { apiKey: '' });
    expect(noKey).toEqual(compileObservationsLocally(texts));
    expect(noKey.every((observation) => observation.source === 'regex')).toBe(true);

    const failed: CompiledObservation[] = await compileObservations(
      ['东侧昨晚来了三只'],
      {
        apiKey: '',
        llmClient: async () => {
          throw new Error('simulated failure');
        },
      },
    );
    expect(failed[0].source).toBe('regex');
    expect(failed[0].count).toBe(3);
    expect(failed[0].notes).toContain('llm_fallback');
  });

  it('注入 LLM 客户端成功时采用结构化结果', async () => {
    const compiled = await compileObservations(['东侧昨晚来了三只'], {
      llmClient: async () =>
        JSON.stringify({
          target: { kind: 'region', direction: 'east' },
          count: 3,
          timeWindow: 'last_night',
          negated: false,
          confidence: 0.9,
        }),
    });
    expect(compiled[0].source).toBe('llm');
    expect(compiled[0].count).toBe(3);
    expect(compiled[0].target.kind).toBe('region');
    expect(compiled[0].target.direction).toBe('east');
    expect(compiled[0].timeWindow).toBe('last_night');
  });

  it('区域观测计数分摊总和守恒，零观测不产生计数，未解析进入 unresolved', () => {
    const preset = getPreset('preset_1');
    const terrain = parseTerrain(preset, payload.simulationConfig);
    const field = buildPotentialFieldForPreset(terrain, preset);
    const candidates = buildCandidateSites(terrain, field);

    const east = compileObservationLocally('东侧昨晚来了三只');
    const eastResult = observationsToCounts([east], candidates, {
      width: terrain.width,
      height: terrain.height,
    });
    expect(eastResult.unresolved).toHaveLength(0);
    expect(eastResult.totalAssigned).toBe(3);
    expect(
      eastResult.counts.reduce((sum, item) => sum + item.count, 0),
    ).toBeCloseTo(3, 12);
    const eastStart = Math.ceil((2 * terrain.width) / 3);
    for (const item of eastResult.counts) {
      const candidate = candidates.find((entry) => entry.id === item.label)!;
      expect(candidate.x).toBeGreaterThanOrEqual(eastStart);
    }

    const explicit = compileObservationLocally('cell_7_4 今晚看到两只');
    const explicitResult = observationsToCounts([explicit], candidates, {
      width: terrain.width,
      height: terrain.height,
    });
    expect(explicitResult.counts).toEqual([{ label: 'cell_7_4', count: 2 }]);

    const zero = compileObservationLocally('北门投喂点这周没人');
    const zeroResult = observationsToCounts([zero], candidates, {
      width: terrain.width,
      height: terrain.height,
    });
    expect(zeroResult.counts).toEqual([]);
    expect(zeroResult.totalAssigned).toBe(0);
    expect(zeroResult.unresolved).toHaveLength(0);

    const prior = createPriorFromWeights(
      candidates.map((candidate) => candidate.id),
      candidates.map((candidate) => candidate.potential),
      20,
    );
    const zeroPosterior = updatePosterior(prior, zeroResult.counts);
    const priorOnly = updatePosterior(prior, []);
    expect(zeroPosterior.posteriorAlpha).toEqual(priorOnly.posteriorAlpha);
    expect(zeroPosterior.mean).toEqual(priorOnly.mean);

    const ambiguous = compileObservationLocally('附近好像有动静');
    expect(ambiguous.count).toBeNull();
    const ambiguousResult = observationsToCounts([ambiguous], candidates, {
      width: terrain.width,
      height: terrain.height,
    });
    expect(ambiguousResult.unresolved).toHaveLength(1);
    expect(ambiguousResult.totalAssigned).toBe(0);
  });
});
