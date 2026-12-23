import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import type { PawBayesPayload, TerrainType } from '../src/types/pawBayes';
import {
  CustomPresetValidationError,
  parseCustomPresetText,
  validateCustomPreset,
  type CustomPresetDefaults,
  type ParsedCustomPreset,
} from '../src/core/customPreset';
import { parseTerrain } from '../src/core/terrain';
import {
  buildPotentialFieldForPreset,
  normalizedPotential,
} from '../src/core/potentialField';
import { createPriorFromWeights, updatePosterior } from '../src/core/bayesEngine';
import { buildCandidateSites, selectSites } from '../src/core/siteSelector';
import {
  compileObservationLocally,
  observationsToCounts,
} from '../src/ai/observationCompiler';

const payloadUrl = new URL('../data/paw_bayes_presets_payload.json', import.meta.url);
const payload = JSON.parse(readFileSync(payloadUrl, 'utf8')) as PawBayesPayload;
const sampleUrl = new URL('../docs/sample-custom-terrain.json', import.meta.url);
const sampleText = readFileSync(sampleUrl, 'utf8');
const sampleRaw = JSON.parse(sampleText) as Record<string, unknown>;

const defaults: CustomPresetDefaults = {
  simulationConfig: payload.simulationConfig,
  preset: payload.presets[0],
};

function cloneSample(): Record<string, any> {
  return JSON.parse(sampleText) as Record<string, any>;
}

function captureValidationError(input: unknown): CustomPresetValidationError {
  try {
    validateCustomPreset(input, defaults);
  } catch (error) {
    expect(error).toBeInstanceOf(CustomPresetValidationError);
    return error as CustomPresetValidationError;
  }
  throw new Error('期望校验失败，但实际通过');
}

function captureTextError(text: string): CustomPresetValidationError {
  try {
    parseCustomPresetText(text, defaults);
  } catch (error) {
    expect(error).toBeInstanceOf(CustomPresetValidationError);
    return error as CustomPresetValidationError;
  }
  throw new Error('期望校验失败，但实际通过');
}

function expectIssue(error: CustomPresetValidationError, field: string, keyword?: string): void {
  const issue = error.issues.find((item) => item.field === field);
  expect(issue, `未找到字段 ${field} 的错误，实际: ${error.issues.map((i) => i.field).join(', ')}`).toBeDefined();
  if (keyword) {
    expect(issue!.message).toContain(keyword);
  }
}

function buildPipeline(parsed: ParsedCustomPreset) {
  const terrain = parseTerrain(parsed.preset, parsed.simulationConfig);
  const field = buildPotentialFieldForPreset(terrain, parsed.preset);
  const candidates = buildCandidateSites(terrain, field);
  const prior = createPriorFromWeights(
    candidates.map((candidate) => candidate.id),
    candidates.map((candidate) => candidate.potential),
    20,
  );
  const posterior = updatePosterior(prior, []);
  const decision = selectSites(candidates, posterior, { topN: 10, potentialWeight: 1 });
  return { terrain, field, candidates, prior, posterior, decision };
}

describe('自定义地形导入：校验分支', () => {
  it('空内容、非 JSON、根节点非对象均报 input 字段错误', () => {
    for (const text of ['', '   ', '\n\t']) {
      const error = captureTextError(text);
      expectIssue(error, 'input', '为空');
    }
    const badJson = captureTextError('{ not json');
    expectIssue(badJson, 'input', '不是合法 JSON');

    const arrayRoot = captureValidationError([]);
    expectIssue(arrayRoot, 'input');
    const stringRoot = captureValidationError('hello');
    expectIssue(stringRoot, 'input');
  });

  it('地形矩阵必须为矩形、每格为已知类型、宽高与矩阵一致', () => {
    const nonRect = cloneSample();
    nonRect.terrain[1] = nonRect.terrain[1].slice(0, 5);
    const nonRectError = captureValidationError(nonRect);
    expectIssue(nonRectError, 'terrain[1]', '矩形');

    const unknownType = cloneSample();
    unknownType.terrain[0][1] = 'lava';
    const unknownError = captureValidationError(unknownType);
    expectIssue(unknownError, 'terrain[0][1]', '未知地形类型');

    const wrongWidth = cloneSample();
    wrongWidth.width = 9;
    const widthError = captureValidationError(wrongWidth);
    expectIssue(widthError, 'width', '不一致');

    const emptyTerrain = cloneSample();
    emptyTerrain.terrain = [];
    const emptyError = captureValidationError(emptyTerrain);
    expectIssue(emptyError, 'terrain', '非空');
  });

  it('terrainSpecs 必须覆盖矩阵中出现的所有类型且数值非负', () => {
    const missing = cloneSample();
    delete missing.terrainSpecs.shrub;
    const missingError = captureValidationError(missing);
    expectIssue(missingError, 'terrainSpecs.shrub', '未覆盖');

    const negative = cloneSample();
    negative.terrainSpecs.playground.search_min = -1;
    const negativeError = captureValidationError(negative);
    expectIssue(negativeError, 'terrainSpecs.playground.search_min', '非负');

    const notObject = cloneSample();
    notObject.terrainSpecs = 'bad';
    const notObjectError = captureValidationError(notObject);
    expectIssue(notObjectError, 'terrainSpecs', '对象');
  });

  it('投喂点与候选点坐标不得越界，数值字段不得为负', () => {
    const foodOut = cloneSample();
    foodOut.foodSources[0].x = 8;
    const foodOutError = captureValidationError(foodOut);
    expectIssue(foodOutError, 'foodSources[0].x', '越界');

    const foodNegative = cloneSample();
    foodNegative.foodSources[0].strength = -0.5;
    const foodNegativeError = captureValidationError(foodNegative);
    expectIssue(foodNegativeError, 'foodSources[0].strength', '非负');

    const sightingOut = cloneSample();
    sightingOut.initialSighting.y = 6;
    const sightingError = captureValidationError(sightingOut);
    expectIssue(sightingError, 'initialSighting.y', '越界');

    const candidateOut = cloneSample();
    candidateOut.observationCandidates[0].x = 99;
    const candidateError = captureValidationError(candidateOut);
    expectIssue(candidateError, 'observationCandidates[0].x', '越界');

    const negativeScalars = cloneSample();
    negativeScalars.betaHide = -1;
    negativeScalars.betaFood = -2;
    negativeScalars.catStayBias = -3;
    negativeScalars.numVolunteers = -4;
    const scalarError = captureValidationError(negativeScalars);
    expectIssue(scalarError, 'betaHide', '非负');
    expectIssue(scalarError, 'betaFood', '非负');
    expectIssue(scalarError, 'catStayBias', '非负');
    expectIssue(scalarError, 'numVolunteers', '非负');
  });

  it('多处错误一次性汇总报告，整体拒绝不返回部分结果', () => {
    const broken = cloneSample();
    broken.terrain[0][0] = 'lava';
    broken.foodSources[0].y = 99;
    broken.betaFood = -1;
    const error = captureValidationError(broken);
    expect(error.issues.length).toBeGreaterThanOrEqual(3);
    expect(error.message).toContain('terrain[0][0]');
    expect(error.message).toContain('foodSources[0].y');
    expect(error.message).toContain('betaFood');
  });
});

describe('自定义地形导入：导入后计算', () => {
  it('示例 JSON 校验通过并重建地形、势场、先验、Top-N 与后验', () => {
    const parsed = parseCustomPresetText(sampleText, defaults);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.preset.width).toBe(8);
    expect(parsed.preset.height).toBe(6);
    expect(parsed.preset.terrain).toHaveLength(6);
    expect(parsed.preset.terrain.every((row) => row.length === 8)).toBe(true);
    expect(parsed.preset.foodSources).toHaveLength(2);
    expect(parsed.simulationConfig.terrainSpecs.shrub.hiding).toBe(0.85);

    const { terrain, field, candidates, prior, posterior, decision } =
      buildPipeline(parsed);
    expect(terrain.flatCells).toHaveLength(48);
    expect(terrain.cells[0][0].hiding).toBe(0.85);
    expect(terrain.cells[0][0].terrain).toBe('shrub');

    expect(field.maxEffectivePotential).toBeGreaterThan(0);
    const foodCell = field.grid[2][6];
    expect(foodCell.effectivePotential).toBeGreaterThan(0);
    expect(foodCell.dominantSourceId).toBe('food_0');
    expect(normalizedPotential(field, field.maxEffectivePotential)).toBe(1);
    expect(normalizedPotential(field, 0)).toBe(0);

    expect(candidates).toHaveLength(48);
    expect(prior.alpha.reduce((sum, value) => sum + value, 0)).toBeCloseTo(20, 9);
    expect(posterior.mean.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 12);
    expect(decision.topN).toHaveLength(10);
    expect(decision.all).toHaveLength(48);
    for (let index = 0; index < decision.all.length; index += 1) {
      expect(decision.all[index].rank).toBe(index + 1);
      if (index > 0) {
        expect(decision.all[index - 1].expectedValue).toBeGreaterThanOrEqual(
          decision.all[index].expectedValue,
        );
      }
    }

    const compiled = compileObservationLocally('东侧昨晚来了三只');
    const resolution = observationsToCounts([compiled], candidates, {
      width: terrain.width,
      height: terrain.height,
      foodSources: parsed.preset.foodSources,
    });
    expect(resolution.unresolved).toHaveLength(0);
    expect(resolution.totalAssigned).toBe(3);
    expect(resolution.counts.reduce((sum, item) => sum + item.count, 0)).toBeCloseTo(3, 12);
    for (const item of resolution.counts) {
      const candidate = candidates.find((entry) => entry.id === item.label)!;
      expect(candidate.x).toBeGreaterThanOrEqual(6);
    }
    const updatedPosterior = updatePosterior(prior, resolution.counts);
    expect(updatedPosterior.totalAlpha).toBeCloseTo(23, 9);
    expect(updatedPosterior.mean.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 12);
    const updatedDecision = selectSites(candidates, updatedPosterior, {
      topN: 10,
      potentialWeight: 1,
    });
    expect(updatedDecision.topN).toHaveLength(10);
    for (let index = 1; index < updatedDecision.all.length; index += 1) {
      expect(updatedDecision.all[index - 1].expectedValue).toBeGreaterThanOrEqual(
        updatedDecision.all[index].expectedValue,
      );
    }
  });

  it('只有地形没有投喂点也能导入：势场为 0、先验均匀、Top-N 仍可计算', () => {
    const terrainOnly: Record<string, unknown> = {
      terrain: [
        ['playground', 'corridor', 'cafeteria', 'shrub'],
        ['corridor', 'playground', 'shrub', 'cafeteria'],
        ['shrub', 'cafeteria', 'corridor', 'playground'],
      ],
    };
    const parsed = validateCustomPreset(terrainOnly, defaults);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.preset.width).toBe(4);
    expect(parsed.preset.height).toBe(3);
    expect(parsed.preset.foodSources).toEqual([]);
    expect(parsed.preset.initialSighting).toEqual({ x: 0, y: 0 });

    const { terrain, field, candidates, prior, posterior, decision } =
      buildPipeline(parsed);
    expect(terrain.flatCells).toHaveLength(12);
    expect(field.maxEffectivePotential).toBe(0);
    expect(field.flat.every((cell) => cell.effectivePotential === 0)).toBe(true);
    expect(field.sources).toEqual([]);
    expect(candidates).toHaveLength(12);
    for (const alpha of prior.alpha) {
      expect(alpha).toBeCloseTo(20 / 12, 9);
    }
    for (const mean of posterior.mean) {
      expect(mean).toBeCloseTo(1 / 12, 12);
    }
    expect(decision.topN).toHaveLength(10);
    expect(decision.all).toHaveLength(12);
    expect(decision.all[0].siteId).toBe('cell_0_0');
  });

  it('超大矩阵（200×200）通过校验并给出耗时提示', () => {
    const size = 200;
    const terrain: TerrainType[][] = Array.from({ length: size }, () =>
      Array.from({ length: size }, () => 'playground' as TerrainType),
    );
    const parsed = validateCustomPreset(
      { name: '超大矩阵', terrain, foodSources: [{ x: 100, y: 100, strength: 1 }] },
      defaults,
    );
    expect(parsed.preset.width).toBe(200);
    expect(parsed.preset.height).toBe(200);
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toContain('矩阵较大');
    expect(parsed.warnings[0]).toContain('200×200');
    expect(parsed.warnings[0]).toContain('耗时');
    expect(sampleRaw.terrain).toBeDefined();
  });
});
