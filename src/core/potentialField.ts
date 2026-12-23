import type {
  FeedingPoint,
  FoodSource,
  ParsedTerrain,
  PotentialCell,
  PotentialField,
  PotentialFieldConfig,
  Preset,
} from '../types/pawBayes';
import { cellId, euclideanDistance } from './terrain';

/**
 * 势场衰减尺度默认值（单位: 格）。
 *
 * 假设: 数据里没有 decayLength / 衰减半径字段，10×10 网格取 3.0 格作为指数衰减长度，
 * 约覆盖 3 格内 63% 的强度，且可通过 PotentialFieldConfig.decayLength 覆盖。
 */
export const DEFAULT_POTENTIAL_DECAY_LENGTH = 3.0;

export interface PotentialFieldConfigInput
  extends Partial<Omit<PotentialFieldConfig, 'betaFood' | 'betaHide'>> {
  betaFood?: number;
  betaHide?: number;
}

export function createPotentialFieldConfig(
  preset: Pick<Preset, 'betaFood' | 'betaHide'>,
  overrides: PotentialFieldConfigInput = {},
): PotentialFieldConfig {
  const config: PotentialFieldConfig = {
    decayLength: overrides.decayLength ?? DEFAULT_POTENTIAL_DECAY_LENGTH,
    betaFood: overrides.betaFood ?? preset.betaFood,
    betaHide: overrides.betaHide ?? preset.betaHide,
    // 数据没有显式给出叠加/竞争开关；默认叠加（多点投喂场增强）。
    aggregation: overrides.aggregation ?? 'additive',
    terrainInteraction: overrides.terrainInteraction ?? true,
  };
  validatePotentialFieldConfig(config);
  return config;
}

export function validatePotentialFieldConfig(config: PotentialFieldConfig): void {
  if (!Number.isFinite(config.decayLength) || config.decayLength <= 0) {
    throw new Error(`potentialField: decayLength 必须为正有限数，收到 ${String(config.decayLength)}`);
  }
  if (!Number.isFinite(config.betaFood) || config.betaFood < 0) {
    throw new Error(`potentialField: betaFood 必须为非负有限数，收到 ${String(config.betaFood)}`);
  }
  if (!Number.isFinite(config.betaHide) || config.betaHide < 0) {
    throw new Error(`potentialField: betaHide 必须为非负有限数，收到 ${String(config.betaHide)}`);
  }
  if (config.aggregation !== 'additive' && config.aggregation !== 'competitive') {
    throw new Error(`potentialField: 未知 aggregation "${String(config.aggregation)}"`);
  }
}

/**
 * 单个投喂点在给定距离处的原始吸引势: strength * exp(-distance / decayLength)。
 * 对 distance 严格单调递减（strength > 0, decayLength > 0）。
 */
export function sourceAttraction(
  distance: number,
  strength: number,
  decayLength: number,
): number {
  if (!Number.isFinite(distance) || distance < 0) {
    throw new Error(`potentialField: distance 必须为非负有限数，收到 ${String(distance)}`);
  }
  if (!Number.isFinite(strength) || strength < 0) {
    throw new Error(`potentialField: strength 必须为非负有限数，收到 ${String(strength)}`);
  }
  if (!Number.isFinite(decayLength) || decayLength <= 0) {
    throw new Error(`potentialField: decayLength 必须为正有限数，收到 ${String(decayLength)}`);
  }
  return strength * Math.exp(-distance / decayLength);
}

export function toFeedingPoints(foodSources: readonly FoodSource[]): FeedingPoint[] {
  return foodSources.map((source, index) => ({
    id: `food_${index}`,
    x: source.x,
    y: source.y,
    strength: source.strength,
  }));
}

/**
 * 构建投喂点势场。
 *
 * 公式（每个格点）:
 *   contribution_i = strength_i * exp(-euclideanDistance(cell, source_i) / decayLength)
 *   rawAttraction  = additive ? Σ contribution_i : max_i contribution_i
 *   terrainFactor  = terrainInteraction ? (1 + betaHide * hiding(cell)) : 1
 *   effectivePotential = betaFood * rawAttraction * terrainFactor
 *
 * 多投喂点处理:
 * - additive: 叠加（默认），多点共同增强吸引势。
 * - competitive: 竞争，取最强投喂点贡献（最强场主导）。
 */
export function buildPotentialField(
  terrain: ParsedTerrain,
  foodSources: readonly FoodSource[],
  config: PotentialFieldConfig,
): PotentialField {
  validatePotentialFieldConfig(config);

  for (const [index, source] of foodSources.entries()) {
    if (!Number.isInteger(source.x) || !Number.isInteger(source.y)) {
      throw new Error(`potentialField: foodSources[${index}] 坐标必须为整数`);
    }
    if (source.x < 0 || source.y < 0 || source.x >= terrain.width || source.y >= terrain.height) {
      throw new Error(
        `potentialField: foodSources[${index}] (${source.x}, ${source.y}) 超出地形范围 ${terrain.width}×${terrain.height}`,
      );
    }
    if (!Number.isFinite(source.strength) || source.strength < 0) {
      throw new Error(`potentialField: foodSources[${index}].strength 必须为非负有限数`);
    }
  }

  const sources = toFeedingPoints(foodSources);
  const grid: PotentialCell[][] = [];
  const flat: PotentialCell[] = [];
  let maxRawAttraction = 0;
  let maxEffectivePotential = 0;

  for (let y = 0; y < terrain.height; y += 1) {
    const row: PotentialCell[] = [];
    for (let x = 0; x < terrain.width; x += 1) {
      const cell = terrain.cells[y][x];
      const sourceContributions: Record<string, number> = {};
      let sum = 0;
      let max = 0;
      let dominantSourceId: string | null = null;

      for (const source of sources) {
        const distance = euclideanDistance(x, y, source.x, source.y);
        const contribution = sourceAttraction(distance, source.strength, config.decayLength);
        sourceContributions[source.id] = contribution;
        sum += contribution;
        if (contribution > max) {
          max = contribution;
          dominantSourceId = source.id;
        }
      }

      // 所有贡献都为 0（无投喂点或 strength=0）时不标记主导源。
      if (max === 0) dominantSourceId = null;

      const rawAttraction = config.aggregation === 'additive' ? sum : max;
      const terrainFactor = config.terrainInteraction ? 1 + config.betaHide * cell.hiding : 1;
      const effectivePotential = config.betaFood * rawAttraction * terrainFactor;

      const potentialCell: PotentialCell = {
        id: cellId(x, y),
        x,
        y,
        terrain: cell.terrain,
        rawAttraction,
        terrainFactor,
        effectivePotential,
        dominantSourceId,
        sourceContributions,
      };
      row.push(potentialCell);
      flat.push(potentialCell);
      if (rawAttraction > maxRawAttraction) maxRawAttraction = rawAttraction;
      if (effectivePotential > maxEffectivePotential) maxEffectivePotential = effectivePotential;
    }
    grid.push(row);
  }

  return {
    config,
    grid,
    flat,
    sources,
    maxRawAttraction,
    maxEffectivePotential,
  };
}

/**
 * 便捷入口: 直接用 preset 的 betaFood / betaHide 构建势场。
 */
export function buildPotentialFieldForPreset(
  terrain: ParsedTerrain,
  preset: Pick<Preset, 'foodSources' | 'betaFood' | 'betaHide'>,
  overrides: PotentialFieldConfigInput = {},
): PotentialField {
  const config = createPotentialFieldConfig(preset, overrides);
  return buildPotentialField(terrain, preset.foodSources, config);
}

export function getPotentialCell(
  field: PotentialField,
  x: number,
  y: number,
): PotentialCell | undefined {
  if (!Number.isInteger(x) || !Number.isInteger(y)) return undefined;
  if (x < 0 || y < 0 || x >= (field.grid[0]?.length ?? 0) || y >= field.grid.length) {
    return undefined;
  }
  return field.grid[y][x];
}

/**
 * 归一化势场值到 [0, 1]；maxEffectivePotential 为 0 时统一返回 0。
 */
export function normalizedPotential(
  field: PotentialField,
  potential: number,
): number {
  if (field.maxEffectivePotential <= 0) return 0;
  const value = potential / field.maxEffectivePotential;
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
