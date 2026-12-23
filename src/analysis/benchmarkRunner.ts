import type {
  CandidateSite,
  PawBayesPayload,
  PosteriorResult,
  Preset,
  SimulationConfig,
  TerrainCell,
  VerifiedBenchmark,
} from '../types/pawBayes';
import { manhattanDistance, parseTerrain } from '../core/terrain';
import {
  buildPotentialFieldForPreset,
  getPotentialCell,
} from '../core/potentialField';
import {
  createPriorFromWeights,
  createSeededRng,
  createUniformPrior,
  deriveTrialSeed,
  updatePosterior,
} from '../core/bayesEngine';
import { buildCandidateSites, selectSites } from '../core/siteSelector';

/**
 * 基准模拟口径（数据未附带模拟器说明，以下为与现有内核一致的最小假设）:
 * - 猫的真实位置分布 = 势场先验后验均值（与界面先验同源: 势场权重 + 总浓度 20）。
 * - 每个 trial 的随机数种子严格按 trialSeedFormula: mcSeed + trialIdx * 17 + 1。
 * - 搜索开始前猫按 preSearchDriftTicks 个 tick 漂移；搜索期间每 stepMinutes 分钟漂移一次。
 * - 猫移动: 停留权重 catStayBias * (eps + 当前格有效势场)，向四邻移动权重 (eps + 邻格有效势场)。
 * - 志愿者从 initialSighting 出发，按候选顺序循环搜索；每格耗时
 *   manhattanDistance * walkMinPerCell + search_min，单格搜索发现概率为 pod。
 * - base 策略: 无势场先验（均匀先验 + potentialWeight=0，siteId 字典序）。
 * - ours 策略: 势场后验 + selectSites(potentialWeight=1) 的期望值排序。
 * - mean_min 为成功在 horizonMin 内找到的 trial 的平均耗时；3h_rate_pct 为 500 次中
 *   在 horizonMin 内找到的比例。
 */
export const PRIOR_TOTAL_CONCENTRATION = 20;
export const SITE_POTENTIAL_WEIGHT = 1;
const POTENTIAL_EPSILON = 1e-6;

export interface StrategySimulationResult {
  foundCount: number;
  trials: number;
  /** 仅在成功找到的 trial 上求平均；无成功 trial 时为 NaN */
  meanMin: number;
  ratePct: number;
  simulatedTicks: number;
}

export interface PresetBenchmarkRun {
  presetId: string;
  name: string;
  kVolunteers: number;
  base: StrategySimulationResult;
  ours: StrategySimulationResult;
  baseMeanMin: number;
  oursMeanMin: number;
  timeReductionPct: number;
  base3hRatePct: number;
  ours3hRatePct: number;
  rateLiftPp: number;
  stepMs: number;
}

export interface BenchmarkItemComparison {
  key: string;
  label: string;
  algorithmValue: number;
  benchmarkValue: number;
  absError: number;
  tolerance: number;
  withinTolerance: boolean;
  /** step_ms 属于运行时性能指标，不具跨机器确定性 */
  deterministic: boolean;
}

export interface PresetBenchmarkComparison {
  presetId: string;
  name: string;
  items: BenchmarkItemComparison[];
  allWithinTolerance: boolean;
}

export interface BenchmarkReport {
  results: PresetBenchmarkRun[];
  comparisons: PresetBenchmarkComparison[];
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function pickWeightedIndex(weights: readonly number[], rng: () => number): number {
  let total = 0;
  for (const weight of weights) total += weight;
  if (!(total > 0)) return 0;
  let cursor = rng() * total;
  for (let index = 0; index < weights.length; index += 1) {
    cursor -= weights[index];
    if (cursor <= 0) return index;
  }
  return weights.length - 1;
}

function buildCatTransition(
  terrain: ReturnType<typeof parseTerrain>,
  field: ReturnType<typeof buildPotentialFieldForPreset>,
  preset: Preset,
  cell: TerrainCell,
  rng: () => number,
): TerrainCell {
  const neighbors: TerrainCell[] = [cell];
  for (const [dx, dy] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    const nx = cell.x + dx;
    const ny = cell.y + dy;
    if (nx < 0 || ny < 0 || nx >= terrain.width || ny >= terrain.height) continue;
    neighbors.push(terrain.cells[ny][nx]);
  }
  // 用势场有效值作为移动权重。
  const weights = neighbors.map((entry, index) => {
    const potential =
      getPotentialCell(field, entry.x, entry.y)?.effectivePotential ?? 0;
    const baseWeight = POTENTIAL_EPSILON + potential;
    return index === 0 ? preset.catStayBias * baseWeight : baseWeight;
  });
  return neighbors[pickWeightedIndex(weights, rng)];
}

interface SearchEvent {
  finish: number;
  cell: TerrainCell;
}

function buildSearchEvents(
  order: readonly TerrainCell[],
  k: number,
  preset: Preset,
  config: SimulationConfig,
): SearchEvent[] {
  if (order.length === 0) return [];
  const avail = new Array<number>(k).fill(0);
  const pos = Array.from({ length: k }, () => ({
    x: preset.initialSighting.x,
    y: preset.initialSighting.y,
  }));
  const events: SearchEvent[] = [];
  let cursor = 0;
  const maxEvents = order.length * 20;
  while (events.length < maxEvents) {
    let bestV = 0;
    for (let v = 1; v < k; v += 1) {
      if (avail[v] < avail[bestV]) bestV = v;
    }
    if (avail[bestV] > config.horizonMin) break;
    const cell = order[cursor % order.length];
    cursor += 1;
    const dist = manhattanDistance(pos[bestV].x, pos[bestV].y, cell.x, cell.y);
    const finish = avail[bestV] + dist * config.walkMinPerCell + cell.searchCostMinutes;
    avail[bestV] = finish;
    pos[bestV] = { x: cell.x, y: cell.y };
    if (finish <= config.horizonMin) {
      events.push({ finish, cell });
    }
  }
  events.sort((a, b) => a.finish - b.finish);
  return events;
}

function buildOrder(
  terrain: ReturnType<typeof parseTerrain>,
  field: ReturnType<typeof buildPotentialFieldForPreset>,
  preset: Preset,
  strategy: 'base' | 'ours',
): { candidates: CandidateSite[]; posterior: PosteriorResult; order: TerrainCell[] } {
  const candidates = buildCandidateSites(terrain, field);
  const ids = candidates.map((candidate) => candidate.id);
  const prior =
    strategy === 'base'
      ? createUniformPrior(ids, PRIOR_TOTAL_CONCENTRATION)
      : createPriorFromWeights(
          ids,
          candidates.map((candidate) => candidate.potential),
          PRIOR_TOTAL_CONCENTRATION,
        );
  const posterior = updatePosterior(prior, []);
  const decision = selectSites(candidates, posterior, {
    topN: candidates.length,
    potentialWeight: strategy === 'base' ? 0 : SITE_POTENTIAL_WEIGHT,
  });
  const cellById = new Map(terrain.flatCells.map((cell) => [cell.id, cell]));
  const order = decision.all.map((score) => cellById.get(score.siteId)!);
  return { candidates, posterior, order };
}

function simulateStrategy(
  terrain: ReturnType<typeof parseTerrain>,
  field: ReturnType<typeof buildPotentialFieldForPreset>,
  preset: Preset,
  config: SimulationConfig,
  strategy: 'base' | 'ours',
): StrategySimulationResult {
  const { candidates, posterior, order } = buildOrder(terrain, field, preset, strategy);
  const events = buildSearchEvents(order, preset.numVolunteers, preset, config);
  const trials = config.mcTrials;
  const rngSeeds = Array.from({ length: trials }, (_, trialIdx) =>
    deriveTrialSeed(config.mcSeed, trialIdx),
  );
  const cellById = new Map(terrain.flatCells.map((cell) => [cell.id, cell]));
  const candidateCells = candidates.map((candidate) => cellById.get(candidate.id)!);
  let foundCount = 0;
  let foundTimeSum = 0;
  const ticksPerTrial = Math.max(1, Math.ceil(config.horizonMin / config.stepMinutes));

  for (let trialIdx = 0; trialIdx < trials; trialIdx += 1) {
    const rng = createSeededRng(rngSeeds[trialIdx]);
    let cat = candidateCells[pickWeightedIndex(posterior.mean, rng)];
    for (let drift = 0; drift < config.preSearchDriftTicks; drift += 1) {
      cat = buildCatTransition(terrain, field, preset, cat, rng);
    }
    let catTick = 0;
    let foundTime: number | null = null;
    for (const event of events) {
      const targetTick = Math.floor(event.finish / config.stepMinutes);
      while (catTick < targetTick) {
        cat = buildCatTransition(terrain, field, preset, cat, rng);
        catTick += 1;
      }
      if (cat.id === event.cell.id) {
        if (rng() < event.cell.pod) {
          foundTime = event.finish;
          break;
        }
      }
    }
    if (foundTime !== null) {
      foundCount += 1;
      foundTimeSum += foundTime;
    }
  }

  return {
    foundCount,
    trials,
    meanMin: foundCount > 0 ? foundTimeSum / foundCount : Number.NaN,
    ratePct: (foundCount / trials) * 100,
    simulatedTicks: trials * ticksPerTrial,
  };
}

export function runPresetBenchmark(
  preset: Preset,
  config: SimulationConfig,
): PresetBenchmarkRun {
  const terrain = parseTerrain(preset, config);
  const field = buildPotentialFieldForPreset(terrain, preset);

  const start = nowMs();
  const base = simulateStrategy(terrain, field, preset, config, 'base');
  const ours = simulateStrategy(terrain, field, preset, config, 'ours');
  const elapsedMs = nowMs() - start;
  const totalTicks = base.simulatedTicks + ours.simulatedTicks;

  const timeReductionPct =
    base.meanMin > 0 && Number.isFinite(ours.meanMin)
      ? ((base.meanMin - ours.meanMin) / base.meanMin) * 100
      : Number.NaN;
  const rateLiftPp = ours.ratePct - base.ratePct;

  return {
    presetId: preset.presetId,
    name: preset.name,
    kVolunteers: preset.numVolunteers,
    base,
    ours,
    baseMeanMin: base.meanMin,
    oursMeanMin: ours.meanMin,
    timeReductionPct,
    base3hRatePct: base.ratePct,
    ours3hRatePct: ours.ratePct,
    rateLiftPp,
    stepMs: totalTicks > 0 ? elapsedMs / totalTicks : 0,
  };
}

/**
 * 容差按数据中数值的小数位数取半个末位单位（四舍五入误差上界）。
 */
export function toleranceForBenchmarkField(
  field: keyof VerifiedBenchmark,
): number {
  switch (field) {
    case 'base_mean_min':
    case 'ours_mean_min':
    case 'time_reduction_pct':
      return 0.005;
    case 'base_3h_rate_pct':
    case 'ours_3h_rate_pct':
    case 'rate_lift_pp':
      return 0.05;
    case 'step_ms':
      return 0.0005;
    case 'k_volunteers':
      return 0;
    default:
      return 0;
  }
}

function makeItem(
  key: keyof VerifiedBenchmark,
  label: string,
  algorithmValue: number,
  benchmarkValue: number,
  deterministic = true,
): BenchmarkItemComparison {
  const tolerance = toleranceForBenchmarkField(key);
  const absError = Math.abs(algorithmValue - benchmarkValue);
  return {
    key,
    label,
    algorithmValue,
    benchmarkValue,
    absError,
    tolerance,
    withinTolerance: absError <= tolerance + 1e-12,
    deterministic,
  };
}

export function comparePresetBenchmark(
  run: PresetBenchmarkRun,
  benchmark: VerifiedBenchmark,
): PresetBenchmarkComparison {
  const items: BenchmarkItemComparison[] = [
    makeItem('k_volunteers', '志愿者数 k', run.kVolunteers, benchmark.k_volunteers),
    makeItem('base_mean_min', '基线平均耗时 (min)', run.baseMeanMin, benchmark.base_mean_min),
    makeItem('ours_mean_min', '算法平均耗时 (min)', run.oursMeanMin, benchmark.ours_mean_min),
    makeItem(
      'time_reduction_pct',
      '耗时降低 (%)',
      run.timeReductionPct,
      benchmark.time_reduction_pct,
    ),
    makeItem(
      'base_3h_rate_pct',
      '基线 3h 成功率 (%)',
      run.base3hRatePct,
      benchmark.base_3h_rate_pct,
    ),
    makeItem(
      'ours_3h_rate_pct',
      '算法 3h 成功率 (%)',
      run.ours3hRatePct,
      benchmark.ours_3h_rate_pct,
    ),
    makeItem('rate_lift_pp', '成功率提升 (pp)', run.rateLiftPp, benchmark.rate_lift_pp),
    makeItem('step_ms', '单步耗时 (ms，运行时)', run.stepMs, benchmark.step_ms, false),
  ];
  return {
    presetId: run.presetId,
    name: run.name,
    items,
    allWithinTolerance: items
      .filter((item) => item.deterministic)
      .every((item) => item.withinTolerance),
  };
}

export function runBenchmarkSuite(payload: PawBayesPayload): BenchmarkReport {
  const results: PresetBenchmarkRun[] = [];
  const comparisons: PresetBenchmarkComparison[] = [];
  for (const preset of payload.presets) {
    const run = runPresetBenchmark(preset, payload.simulationConfig);
    results.push(run);
    const benchmark = payload.verifiedBenchmarks.find(
      (entry) => entry.preset_id === preset.presetId,
    );
    if (benchmark) {
      comparisons.push(comparePresetBenchmark(run, benchmark));
    }
  }
  return { results, comparisons };
}
