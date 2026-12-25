import type {
  ParsedTerrain,
  PawBayesPayload,
  PotentialField,
  Preset,
  SimulationConfig,
  TerrainCell,
} from '../types/pawBayes';
import { createSeededRng } from '../core/bayesEngine';
import { getPotentialCell } from '../core/potentialField';
import { manhattanDistance } from '../core/terrain';
import type { PresetState } from '../app/state';
import {
  applyClueInput,
  applyQuickClue,
  createDispatchState,
  markTaskEmpty,
  QUICK_CLUE_CAPSULES,
} from '../domain/dispatchController';

export type RaceTeamId = 'blind' | 'bayes';

export interface CellPoint {
  id: string;
  x: number;
  y: number;
}

export interface RaceSegment {
  agentIndex: number;
  cell: CellPoint;
  from: CellPoint;
  travelStart: number;
  travelEnd: number;
  finishTime: number;
  searchCost: number;
  pod: number;
}

export interface TeamSchedule {
  team: RaceTeamId;
  agents: number;
  segments: RaceSegment[];
  byAgent: RaceSegment[][];
  events: RaceSegment[];
  completionTimes: number[];
  foundTime: number | null;
  foundSegment: RaceSegment | null;
}

export interface RacePlan {
  agents: number;
  stepMinutes: number;
  horizonMin: number;
  walkMinPerCell: number;
  start: CellPoint;
  catPath: CellPoint[];
  bayes: TeamSchedule;
  blind: TeamSchedule;
  winner: RaceTeamId | 'none';
  bayesTime: number;
  blindTime: number;
  ratio: number | null;
  catFoundCell: CellPoint | null;
  foundAtCell: CellPoint | null;
}

const POTENTIAL_EPSILON = 1e-6;
/** 固定演示局使用的预设、种子与演示初始线索：与当前线索、排除集、人数设置解耦。 */
export const DEMO_RACE_PRESET_ID = 'preset_1';
export const DEMO_RACE_SEED_BASE = 20261824;
const RACE_SEED_BASE = DEMO_RACE_SEED_BASE;
export const DEMO_RACE_DEMO_CLUES = [
  'cell_3_4 看到一只',
  'cell_6_4 投喂点来了两只',
  '东侧食堂昨晚来了三只',
  '刚在车棚听到叫声',
] as const;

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

function toCellPoint(cell: TerrainCell): CellPoint {
  return { id: cell.id, x: cell.x, y: cell.y };
}

function catTransition(
  terrain: ParsedTerrain,
  field: PotentialField,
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
  const weights = neighbors.map((entry, index) => {
    const potential = getPotentialCell(field, entry.x, entry.y)?.effectivePotential ?? 0;
    const hiddenAppeal = 0.25 + entry.hiding * entry.hiding * 1.8;
    if (index === 0) {
      return (
        preset.catStayBias * (POTENTIAL_EPSILON + potential * 1.7) * (0.4 + entry.hiding)
      );
    }
    return (POTENTIAL_EPSILON + potential) * hiddenAppeal;
  });
  return neighbors[pickWeightedIndex(weights, rng)];
}

function orderCellsForBayes(state: PresetState): TerrainCell[] {
  const cellById = new Map(state.terrain.flatCells.map((cell) => [cell.id, cell]));
  const ranked = state.decision.all
    .filter((score) => !state.excluded.has(score.siteId))
    .map((score) => {
      const cell = cellById.get(score.siteId);
      if (!cell) return null;
      // 边际发现率 = 后验期望效用 × 单格发现率 / 穿越并搜索代价
      const marginalRate =
        (score.expectedValue * cell.pod) / Math.max(cell.traversalCostMinutes, 1e-6);
      return { cell, marginalRate };
    })
    .filter((entry): entry is { cell: TerrainCell; marginalRate: number } => entry !== null);
  ranked.sort((a, b) => {
    if (b.marginalRate !== a.marginalRate) return b.marginalRate - a.marginalRate;
    return a.cell.id < b.cell.id ? -1 : a.cell.id > b.cell.id ? 1 : 0;
  });
  if (ranked.length === 0) return [...state.terrain.flatCells];
  return ranked.map((entry) => entry.cell);
}

function orderCellsForBlind(state: PresetState, rng: () => number): TerrainCell[] {
  const { terrain, preset } = state;
  const visited = new Set<string>();
  const order: TerrainCell[] = [];
  let cx = Math.min(terrain.width - 1, Math.max(0, preset.initialSighting.x));
  let cy = Math.min(terrain.height - 1, Math.max(0, preset.initialSighting.y));
  const total = terrain.flatCells.length;

  while (order.length < total) {
    const current = terrain.cells[cy][cx];
    if (!visited.has(current.id)) {
      visited.add(current.id);
      order.push(current);
    }
    const neighbors: Array<[number, number]> = [];
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= terrain.width || ny >= terrain.height) continue;
      if (visited.has(terrain.cells[ny][nx].id)) continue;
      neighbors.push([nx, ny]);
    }
    if (neighbors.length > 0) {
      const pick = neighbors[Math.floor(rng() * neighbors.length)];
      cx = pick[0];
      cy = pick[1];
    } else {
      const remaining = terrain.flatCells.filter((cell) => !visited.has(cell.id));
      if (remaining.length === 0) break;
      const pick = remaining[Math.floor(rng() * remaining.length)];
      cx = pick.x;
      cy = pick.y;
    }
  }
  return order;
}

function buildSegments(
  order: readonly TerrainCell[],
  agents: number,
  preset: Preset,
  config: SimulationConfig,
  startCell: TerrainCell,
): { segments: RaceSegment[]; byAgent: RaceSegment[][] } {
  const segments: RaceSegment[] = [];
  const byAgent: RaceSegment[][] = Array.from({ length: agents }, () => []);
  if (order.length === 0 || agents <= 0) return { segments, byAgent };

  const avail = new Array<number>(agents).fill(0);
  const pos = Array.from({ length: agents }, () => ({
    id: startCell.id,
    x: startCell.x,
    y: startCell.y,
  }));
  let cursor = 0;
  const maxEvents = order.length * 20;
  while (segments.length < maxEvents) {
    let bestV = 0;
    for (let v = 1; v < agents; v += 1) {
      if (avail[v] < avail[bestV]) bestV = v;
    }
    if (avail[bestV] > config.horizonMin) break;
    const cell = order[cursor % order.length];
    cursor += 1;
    const from = { ...pos[bestV] };
    const dist = manhattanDistance(from.x, from.y, cell.x, cell.y);
    const travel = dist * config.walkMinPerCell;
    const travelStart = avail[bestV];
    const travelEnd = travelStart + travel;
    const finishTime = travelEnd + cell.searchCostMinutes;
    const segment: RaceSegment = {
      agentIndex: bestV,
      cell: toCellPoint(cell),
      from,
      travelStart,
      travelEnd,
      finishTime,
      searchCost: cell.searchCostMinutes,
      pod: cell.pod,
    };
    segments.push(segment);
    byAgent[bestV].push(segment);
    avail[bestV] = finishTime;
    pos[bestV] = segment.cell;
  }
  void preset;
  return { segments, byAgent };
}

function simulateTeamDetection(
  team: RaceTeamId,
  segments: readonly RaceSegment[],
  catPath: readonly CellPoint[],
  stepMinutes: number,
  horizonMin: number,
  seed: number,
): { foundTime: number | null; foundSegment: RaceSegment | null; events: RaceSegment[]; completionTimes: number[] } {
  const events = [...segments].sort((a, b) => {
    if (a.finishTime !== b.finishTime) return a.finishTime - b.finishTime;
    return a.agentIndex - b.agentIndex;
  });
  const completionTimes = events
    .filter((event) => event.finishTime <= horizonMin)
    .map((event) => event.finishTime);
  const rng = createSeededRng(seed);
  let foundTime: number | null = null;
  let foundSegment: RaceSegment | null = null;
  for (const event of events) {
    if (event.finishTime > horizonMin) break;
    const tick = Math.min(
      catPath.length - 1,
      Math.max(0, Math.floor(event.finishTime / stepMinutes)),
    );
    const catCell = catPath[tick];
    if (catCell.id === event.cell.id) {
      if (rng() < event.pod) {
        foundTime = event.finishTime;
        foundSegment = event;
        break;
      }
    }
  }
  void team;
  return { foundTime, foundSegment, events, completionTimes };
}

/**
 * 单局固定种子模拟：只展示调度与发现机制，以及两队在同一局里的单次走位/发现过程。
 * 结果是这一局的单个样本，不代表真实找回速度或平均表现，不能当作多局统计使用。
 */
export function buildRacePlan(
  state: PresetState,
  config: SimulationConfig,
  seedBase = RACE_SEED_BASE,
): RacePlan {
  const { preset, terrain, field } = state;
  const agents = Math.max(1, preset.numVolunteers);
  const stepMinutes = config.stepMinutes;
  const horizonMin = config.horizonMin;
  const startCell =
    terrain.cells[preset.initialSighting.y]?.[preset.initialSighting.x] ?? terrain.flatCells[0];
  const start = toCellPoint(startCell);

  const catRng = createSeededRng(seedBase + 17);
  // 猫的初始位置抽样自当前后验均值（与内核同源），再按势场+隐蔽度漂移。
  const catStartIndex = pickWeightedIndex(state.posterior.mean, catRng);
  const catCandidates = state.candidates;
  let catCell =
    terrain.cells[catCandidates[catStartIndex].y]?.[catCandidates[catStartIndex].x] ??
    terrain.flatCells[0];
  for (let drift = 0; drift < config.preSearchDriftTicks; drift += 1) {
    catCell = catTransition(terrain, field, preset, catCell, catRng);
  }
  const catPath: CellPoint[] = [];
  const ticks = Math.ceil(horizonMin / stepMinutes) + 1;
  let cursorCell = catCell;
  for (let tick = 0; tick < ticks; tick += 1) {
    catPath.push(toCellPoint(cursorCell));
    cursorCell = catTransition(terrain, field, preset, cursorCell, catRng);
  }

  const bayesOrder = orderCellsForBayes(state);
  const bayesBuilt = buildSegments(bayesOrder, agents, preset, config, startCell);

  const blindRng = createSeededRng(seedBase + 101);
  const blindOrder = orderCellsForBlind(state, blindRng);
  const blindBuilt = buildSegments(blindOrder, agents, preset, config, startCell);

  const bayesDetect = simulateTeamDetection(
    'bayes',
    bayesBuilt.segments,
    catPath,
    stepMinutes,
    horizonMin,
    seedBase + 53,
  );
  const blindDetect = simulateTeamDetection(
    'blind',
    blindBuilt.segments,
    catPath,
    stepMinutes,
    horizonMin,
    seedBase + 211,
  );

  const bayes: TeamSchedule = {
    team: 'bayes',
    agents,
    segments: bayesBuilt.segments,
    byAgent: bayesBuilt.byAgent,
    events: bayesDetect.events,
    completionTimes: bayesDetect.completionTimes,
    foundTime: bayesDetect.foundTime,
    foundSegment: bayesDetect.foundSegment,
  };
  const blind: TeamSchedule = {
    team: 'blind',
    agents,
    segments: blindBuilt.segments,
    byAgent: blindBuilt.byAgent,
    events: blindDetect.events,
    completionTimes: blindDetect.completionTimes,
    foundTime: blindDetect.foundTime,
    foundSegment: blindDetect.foundSegment,
  };

  const bayesTime = bayes.foundTime ?? horizonMin;
  const blindTime = blind.foundTime ?? horizonMin;
  let winner: RaceTeamId | 'none' = 'none';
  if (bayes.foundTime !== null || blind.foundTime !== null) {
    if (bayes.foundTime !== null && (blind.foundTime === null || bayes.foundTime <= blind.foundTime)) {
      winner = 'bayes';
    } else {
      winner = 'blind';
    }
  }
  const ratio =
    bayes.foundTime !== null && bayes.foundTime > 0 && blind.foundTime !== null
      ? blind.foundTime / bayes.foundTime
      : null;

  const foundTick =
    bayes.foundTime !== null
      ? Math.min(catPath.length - 1, Math.floor(bayes.foundTime / stepMinutes))
      : 0;

  return {
    agents,
    stepMinutes,
    horizonMin,
    walkMinPerCell: config.walkMinPerCell,
    start,
    catPath,
    bayes,
    blind,
    winner,
    bayesTime,
    blindTime,
    ratio,
    catFoundCell: bayes.foundTime !== null ? catPath[foundTick] : null,
    foundAtCell: bayes.foundSegment ? bayes.foundSegment.cell : null,
  };
}

/**
 * 固定演示赛跑：每次都用默认演示预设（校园综合）的固定演示初始局 + 固定种子重新生成。
 * 固定输入和种子，赛果由本次模型计算产生，不读取实战任务。
 * 单局固定演示仅用于展示机制，不能当作真实找回速度、平均表现或多局统计；
 * 多局对照数据（含食堂扩散负例）见赛跑面板中的既有多局记录。
 */
export function buildDemoRacePlan(
  payload: Pick<PawBayesPayload, 'presets' | 'simulationConfig'>,
): RacePlan {
  const preset =
    payload.presets.find((item) => item.presetId === DEMO_RACE_PRESET_ID) ?? payload.presets[0];
  if (!preset) throw new Error('raceSim: 缺少演示预设');
  const demo = createDispatchState({ preset, simulationConfig: payload.simulationConfig });
  for (const text of DEMO_RACE_DEMO_CLUES) applyClueInput(demo, text);
  for (const capsule of QUICK_CLUE_CAPSULES) applyQuickClue(demo, capsule.id);
  markTaskEmpty(demo, 1);
  return buildRacePlan(demo.kernel, payload.simulationConfig, DEMO_RACE_SEED_BASE);
}

export function catCellAt(plan: RacePlan, time: number): CellPoint {
  const tick = Math.min(
    plan.catPath.length - 1,
    Math.max(0, Math.floor(time / plan.stepMinutes)),
  );
  return plan.catPath[tick];
}

export function countCompletions(times: readonly number[], time: number): number {
  if (time <= 0) return 0;
  let low = 0;
  let high = times.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (times[mid] <= time) low = mid + 1;
    else high = mid;
  }
  return low;
}

export interface AgentPose {
  x: number;
  y: number;
  searching: boolean;
  cellId: string;
}

export function agentPoseAt(schedule: TeamSchedule, agentIndex: number, time: number): AgentPose {
  const list = schedule.byAgent[agentIndex] ?? [];
  if (list.length === 0) {
    return { x: 0, y: 0, searching: false, cellId: '' };
  }
  let current = list[0];
  for (const segment of list) {
    if (segment.travelStart <= time) current = segment;
    else break;
  }
  if (time <= current.travelStart) {
    return { x: current.from.x, y: current.from.y, searching: false, cellId: current.from.id };
  }
  if (time < current.travelEnd) {
    const span = Math.max(current.travelEnd - current.travelStart, 1e-6);
    const t = (time - current.travelStart) / span;
    return {
      x: current.from.x + (current.cell.x - current.from.x) * t,
      y: current.from.y + (current.cell.y - current.from.y) * t,
      searching: false,
      cellId: current.cell.id,
    };
  }
  return {
    x: current.cell.x,
    y: current.cell.y,
    searching: time <= current.finishTime,
    cellId: current.cell.id,
  };
}
