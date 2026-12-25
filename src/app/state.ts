import type {
  CandidateSite,
  CompiledObservation,
  DirichletPriorConfig,
  ObservationCount,
  ParsedTerrain,
  PawBayesPayload,
  PosteriorResult,
  PotentialField,
  Preset,
  SimulationConfig,
  SiteSelectionDecision,
  SiteScore,
} from '../types/pawBayes';
import { parseTerrain } from '../core/terrain';
import { buildPotentialFieldForPreset, normalizedPotential } from '../core/potentialField';
import { createPriorFromWeights, updatePosterior } from '../core/bayesEngine';
import { buildCandidateSites, selectSites } from '../core/siteSelector';
import { isDeadCornerCell } from './campusLayout';

export const TOP_N = 10;
export const TOP_K = 3;
export const POTENTIAL_WEIGHT = 1;
export const PRIOR_TOTAL_CONCENTRATION = 20;

export interface ObservationLogEntry {
  text: string;
  compiled: CompiledObservation;
  assignedCount: number;
  matchedCells: number;
  unresolved: boolean;
  rejectedNegative: boolean;
  zeroObservation: boolean;
}

export interface PresetState {
  preset: Preset;
  terrain: ParsedTerrain;
  field: PotentialField;
  candidates: CandidateSite[];
  basePrior: DirichletPriorConfig;
  prior: DirichletPriorConfig;
  posterior: PosteriorResult;
  decision: SiteSelectionDecision;
  observationCounts: Map<string, number>;
  excluded: Set<string>;
  preferredTerrain: CandidateSite['terrain'] | null;
  totalObservations: number;
  logs: ObservationLogEntry[];
}

function buildObservedCounts(
  candidates: readonly CandidateSite[],
  counts: Map<string, number>,
): ObservationCount[] {
  const list: ObservationCount[] = [];
  for (const candidate of candidates) {
    const value = counts.get(candidate.id);
    if (value !== undefined && value > 0) {
      list.push({ label: candidate.id, count: value });
    }
  }
  return list;
}

/**
 * 按“当前排除集合 + 已累计观测”重建后验。
 *
 * - 排除格（搜过没猫）的势场先验质量与观测计数会被挤向周围：
 *   预算邻近度 exp(-dist/2.2)、地形隐蔽度²、建筑死角加成与势场吸引力；
 *   质量守恒，Σα 始终保持 20 + 累计观测计数。
 * - 先验构造、Dirichlet 共轭更新、Top-N 排序全部调用原内核函数，不修改内核公式。
 */
export function recomputeState(state: PresetState): void {
  const { candidates, terrain, field } = state;
  const weights = candidates.map(c => c.potential * (c.terrain === state.preferredTerrain ? 1.5 : 1));
  const counts = candidates.map((candidate) => state.observationCounts.get(candidate.id) ?? 0);

  if (state.excluded.size > 0 && state.excluded.size < candidates.length) {
    let excludedWeight = 0;
    let excludedCount = 0;
    const excludedPoints: CandidateSite[] = [];
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index];
      if (state.excluded.has(candidate.id)) {
        // 空搜只做启发式降权，保留漏检可能性，不把该格概率置零。
        const discount = 0.75;
        excludedWeight += weights[index] * discount;
        excludedCount += counts[index] * discount;
        excludedPoints.push(candidate);
        weights[index] *= 1 - discount;
        counts[index] *= 1 - discount;
      }
    }

    if (excludedPoints.length > 0) {
      const shares = new Array<number>(candidates.length).fill(0);
      let shareTotal = 0;
      for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index];
        if (state.excluded.has(candidate.id)) continue;
        let nearest = Number.POSITIVE_INFINITY;
        for (const point of excludedPoints) {
          const distance = Math.hypot(candidate.x - point.x, candidate.y - point.y);
          if (distance < nearest) nearest = distance;
        }
        if (!Number.isFinite(nearest)) continue;
        const cell = terrain.cells[candidate.y][candidate.x];
        const proximity = Math.exp(-nearest / 2.2);
        const hideDrive = 0.08 + cell.hiding * cell.hiding * 2.6;
        const deadCornerDrive = isDeadCornerCell(terrain, cell) ? 0.7 : 0;
        const appeal =
          (0.35 + normalizedPotential(field, candidate.potential)) *
          (hideDrive + deadCornerDrive);
        const share = proximity * appeal;
        shares[index] = share;
        shareTotal += share;
      }
      if (shareTotal > 0) {
        for (let index = 0; index < candidates.length; index += 1) {
          if (shares[index] <= 0) continue;
          const share = shares[index] / shareTotal;
          weights[index] += excludedWeight * share;
          counts[index] += excludedCount * share;
        }
      }
    }
  }

  const labels = candidates.map((candidate) => candidate.id);
  const prior = createPriorFromWeights(labels, weights, PRIOR_TOTAL_CONCENTRATION);
  const posterior = updatePosterior(prior, buildObservedCounts(candidates, new Map(
    labels.map((label, index) => [label, counts[index]]),
  )));
  const decision = selectSites(candidates, posterior, {
    topN: TOP_N,
    potentialWeight: POTENTIAL_WEIGHT,
  });

  state.prior = prior;
  state.posterior = posterior;
  state.decision = decision;
}

export function createPresetState(preset: Preset, config: SimulationConfig): PresetState {
  const terrain = parseTerrain(preset, config);
  const field = buildPotentialFieldForPreset(terrain, preset);
  const candidates = buildCandidateSites(terrain, field);
  const basePrior = createPriorFromWeights(
    candidates.map((candidate) => candidate.id),
    candidates.map((candidate) => candidate.potential),
    PRIOR_TOTAL_CONCENTRATION,
  );
  const state: PresetState = {
    preset,
    terrain,
    field,
    candidates,
    basePrior,
    prior: basePrior,
    posterior: updatePosterior(basePrior, []),
    decision: selectSites(candidates, updatePosterior(basePrior, []), {
      topN: TOP_N,
      potentialWeight: POTENTIAL_WEIGHT,
    }),
    observationCounts: new Map(),
    excluded: new Set(),
    preferredTerrain: null,
    totalObservations: 0,
    logs: [],
  };
  recomputeState(state);
  return state;
}

export function buildAllStates(payload: PawBayesPayload): Map<string, PresetState> {
  const states = new Map<string, PresetState>();
  for (const preset of payload.presets) {
    states.set(preset.presetId, createPresetState(preset, payload.simulationConfig));
  }
  return states;
}

/** 把 observationsToCounts 的结果并入后验（始终走内核共轭更新）。 */
export function applyObservationCounts(
  state: PresetState,
  counts: readonly ObservationCount[],
  totalAssigned: number,
): void {
  for (const entry of counts) {
    if (entry.count > 0) state.excluded.delete(entry.label);
    state.observationCounts.set(
      entry.label,
      (state.observationCounts.get(entry.label) ?? 0) + entry.count,
    );
  }
  state.totalObservations += totalAssigned;
  recomputeState(state);
}

export function excludeCell(state: PresetState, siteId: string): boolean {
  if (state.excluded.has(siteId)) return false;
  const exists = state.candidates.some((candidate) => candidate.id === siteId);
  if (!exists) return false;
  state.excluded.add(siteId);
  recomputeState(state);
  return true;
}

export function resetState(state: PresetState): void {
  state.observationCounts.clear();
  state.excluded.clear();
  state.preferredTerrain = null;
  state.totalObservations = 0;
  state.logs = [];
  recomputeState(state);
}

export function scoreById(state: PresetState, siteId: string): SiteScore | undefined {
  return state.decision.all.find((score) => score.siteId === siteId);
}

export function top3HitRate(state: PresetState): number {
  const posteriorIndex = new Map<string, number>();
  state.posterior.labels.forEach((label, index) => posteriorIndex.set(label, index));
  let total = 0;
  for (const score of state.decision.topN.slice(0, TOP_K)) {
    const index = posteriorIndex.get(score.siteId);
    if (index !== undefined) total += state.posterior.mean[index];
  }
  return total;
}

export function formatPercent(value: number, digits = 1): string {
  if (!Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(digits)}%`;
}
