import type {
  CandidateSite,
  ParsedTerrain,
  PosteriorResult,
  PotentialField,
  SiteScore,
  SiteSelectionConfig,
  SiteSelectionDecision,
} from '../types/pawBayes';
import { getPotentialCell, normalizedPotential } from './potentialField';

/**
 * 从地形与势场构建候选点（默认全部可通行格点）。
 * 候选点 id 与贝叶斯类别标签一致，均为 `cell_<x>_<y>`。
 */
export function buildCandidateSites(
  terrain: ParsedTerrain,
  field?: PotentialField,
): CandidateSite[] {
  const candidates: CandidateSite[] = [];
  for (const cell of terrain.flatCells) {
    if (!cell.passable) continue;
    const potentialCell = field ? getPotentialCell(field, cell.x, cell.y) : undefined;
    const potential = potentialCell?.effectivePotential ?? 0;
    candidates.push({
      id: cell.id,
      x: cell.x,
      y: cell.y,
      terrain: cell.terrain,
      hiding: cell.hiding,
      pod: cell.pod,
      potential,
      normalizedPotential: field ? normalizedPotential(field, potential) : 0,
    });
  }
  return candidates;
}

export function validateSiteSelectionConfig(config: SiteSelectionConfig): void {
  if (!Number.isInteger(config.topN) || config.topN < 0) {
    throw new Error(`siteSelector: topN 必须为非负整数，收到 ${String(config.topN)}`);
  }
  if (!Number.isFinite(config.potentialWeight) || config.potentialWeight < 0) {
    throw new Error(
      `siteSelector: potentialWeight 必须为非负有限数，收到 ${String(config.potentialWeight)}`,
    );
  }
}

export function potentialFactorFor(
  normalizedPotentialValue: number,
  potentialWeight: number,
): number {
  return 1 + potentialWeight * normalizedPotentialValue;
}

/**
 * 期望效用:
 *   potentialFactor = 1 + w * normalizedPotential
 *   expectedValue   = posteriorMean * potentialFactor
 *   variance        = posteriorVariance * potentialFactor^2
 *
 * w = 0 时 expectedValue = posteriorMean，variance = posteriorVariance。
 */
export function expectedValueFor(
  posteriorMean: number,
  normalizedPotentialValue: number,
  potentialWeight: number,
): { potentialFactor: number; expectedValue: number } {
  const potentialFactor = potentialFactorFor(normalizedPotentialValue, potentialWeight);
  return {
    potentialFactor,
    expectedValue: posteriorMean * potentialFactor,
  };
}

function compareSiteScores(a: SiteScore, b: SiteScore): number {
  if (b.expectedValue !== a.expectedValue) {
    return b.expectedValue - a.expectedValue;
  }
  // 确定性 tie-break: 按 siteId 字典序（不受 locale 影响）。
  if (a.siteId < b.siteId) return -1;
  if (a.siteId > b.siteId) return 1;
  return 0;
}

/**
 * 按后验期望（可结合势场）对候选点排序，输出 Top-N 与每个候选的期望值、方差。
 * 排序规则: expectedValue 降序；相同期望值按 siteId 升序，保证确定性。
 */
export function selectSites(
  candidates: readonly CandidateSite[],
  posterior: PosteriorResult,
  config: SiteSelectionConfig,
): SiteSelectionDecision {
  validateSiteSelectionConfig(config);

  const indexByLabel = new Map<string, number>();
  posterior.labels.forEach((label, index) => indexByLabel.set(label, index));

  const seenCandidateIds = new Set<string>();
  const scored: SiteScore[] = [];

  for (const candidate of candidates) {
    if (seenCandidateIds.has(candidate.id)) {
      throw new Error(`siteSelector: 候选点 id 重复 "${candidate.id}"`);
    }
    seenCandidateIds.add(candidate.id);

    const posteriorIndex = indexByLabel.get(candidate.id);
    if (posteriorIndex === undefined) {
      throw new Error(`siteSelector: 后验结果缺少候选点标签 "${candidate.id}"`);
    }

    const posteriorMean = posterior.mean[posteriorIndex];
    const posteriorVariance = posterior.variance[posteriorIndex];
    if (!Number.isFinite(posteriorMean) || !Number.isFinite(posteriorVariance)) {
      throw new Error(`siteSelector: 候选点 "${candidate.id}" 的后验均值/方差不合法`);
    }
    if (!Number.isFinite(candidate.normalizedPotential)) {
      throw new Error(`siteSelector: 候选点 "${candidate.id}" 的归一化势场不合法`);
    }

    const { potentialFactor, expectedValue } = expectedValueFor(
      posteriorMean,
      candidate.normalizedPotential,
      config.potentialWeight,
    );
    const variance = posteriorVariance * potentialFactor * potentialFactor;

    const score: SiteScore = {
      siteId: candidate.id,
      x: candidate.x,
      y: candidate.y,
      terrain: candidate.terrain,
      posteriorMean,
      posteriorVariance,
      potential: candidate.potential,
      normalizedPotential: candidate.normalizedPotential,
      potentialFactor,
      expectedValue,
      variance,
      rank: 0,
    };
    const interval = posterior.credibleIntervals[posteriorIndex];
    if (interval) {
      score.credibleInterval = { ...interval };
    }
    scored.push(score);
  }

  scored.sort(compareSiteScores);
  scored.forEach((score, index) => {
    score.rank = index + 1;
  });

  const topN = scored.slice(0, Math.min(config.topN, scored.length));
  return {
    topN,
    all: scored,
    config: { topN: config.topN, potentialWeight: config.potentialWeight },
  };
}
