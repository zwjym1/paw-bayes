/**
 * 实战指挥台调度适配层（外挂包装 Kernel A，不修改任何内核公式）。
 *
 * 职责:
 * 1. 三模式工作台状态隔离: 'command' | 'race' | 'xray'（默认 'command'）
 * 2. 志愿者分兵任务卡: 调用 Kernel A 后验/势场/代价输出，
 *    按「边际发现率 = 后验期望效用 × 单格发现率 / 穿越并搜索代价」排序取 N 个不重叠目标格
 * 3. 任务卡一键销项: excludeCell() 走内核负向空搜更新并自动重排下一最优目标
 * 4. 流式情报与校园快捷线索胶囊: 本地正则编译 → observationsToCounts → 严格校验后喂给 Kernel A
 * 5. 微信群分兵指令纯文本生成
 */

import payloadJson from '../../data/paw_bayes_presets_payload.json';
import type {
  CompiledObservation,
  ObservationCount,
  PawBayesPayload,
  Preset,
  SiteScore,
  SimulationConfig,
  TerrainCell,
  TerrainType,
} from '../types/pawBayes';
import {
  applyObservationCounts,
  createPresetState,
  excludeCell,
  type PresetState,
} from '../app/state';
import { compileObservationLocally, observationsToCounts } from '../ai/observationCompiler';
import { cellId } from '../core/terrain';
import {
  formatConfidenceBadge,
  getLandmarkOrFallback,
  type ConfidenceBadge,
  type TerrainTag,
} from './campusLandmarks';

const payload = payloadJson as unknown as PawBayesPayload;

/* -------------------------------------------------------------------------- */
/* 工作台模式与常量                                                            */
/* -------------------------------------------------------------------------- */

export type WorkbenchMode = 'command' | 'race' | 'xray';

export const DEFAULT_WORKBENCH_MODE: WorkbenchMode = 'command';
export const DEFAULT_VOLUNTEER_COUNT = 3;
export const MIN_VOLUNTEER_COUNT = 1;
export const MAX_VOLUNTEER_COUNT = 5;

const WORKBENCH_MODES: readonly WorkbenchMode[] = ['command', 'race', 'xray'];

export interface WorkbenchViewFlags {
  showDispatchCards: boolean;
  showRawCredibleInterval: boolean;
  showRaceHud: boolean;
}

/** 三模式视图隔离标记，供 UI/3D 层直接消费。 */
export function getWorkbenchView(mode: WorkbenchMode): WorkbenchViewFlags {
  return {
    showDispatchCards: mode === 'command',
    showRawCredibleInterval: mode === 'xray',
    showRaceHud: mode === 'race',
  };
}

/* -------------------------------------------------------------------------- */
/* 类型定义                                                                    */
/* -------------------------------------------------------------------------- */

export interface CredibleRange {
  level: number;
  lower: number;
  upper: number;
}

export interface DispatchTaskCard {
  /** 1 号位 ~ N 号位 */
  slotIndex: number;
  volunteerLabel: string;
  siteId: string;
  row: number;
  col: number;
  zoneId: string;
  /** 人话地标名 */
  landmarkTitle: string;
  /** 一句话排查要点 */
  searchTip: string;
  terrainTag: TerrainTag;
  walkMinutesFromCenter: number;
  terrain: TerrainType;
  /** 后验均值 */
  posteriorMean: number;
  /** 后验期望（含势场加权，Kernel A expectedValue） */
  expectedPosterior: number;
  credibleInterval95: CredibleRange;
  /** 95% 置信区间宽度 upper - lower */
  ciWidth: number;
  confidenceBadge: ConfidenceBadge;
  /** 边际发现率（排序依据，纯函数由 Kernel A 输出计算） */
  marginalDiscoveryRate: number;
  pod: number;
  searchCostMinutes: number;
  traversalCostMinutes: number;
  /** 该目标格是否已标记排除/已清查 */
  excluded: boolean;
}

export interface ExcludedZone {
  slotIndex: number;
  siteId: string;
  row: number;
  col: number;
  zoneId: string;
  landmarkTitle: string;
  /** 排除发生的轮次 */
  round: number;
  elapsedMinutesAtClear: number;
}

export interface CatFoundSummary {
  slotIndex: number;
  siteId: string;
  row: number;
  col: number;
  zoneId: string;
  landmarkTitle: string;
  /** 完结时轮次 */
  rounds: number;
  /** 累计耗时（分钟，按 Kernel A 单格穿越+搜索代价累计） */
  elapsedMinutes: number;
  /** 已排除区域数 */
  excludedCount: number;
}

export interface DispatchSummary {
  found: boolean;
  rounds: number;
  elapsedMinutes: number;
  excludedCount: number;
  foundSlotIndex: number | null;
  foundLandmarkTitle: string | null;
  foundCell: [row: number, col: number] | null;
  cardCount: number;
}

export interface QuickClueCapsule {
  id: string;
  /** 胶囊按钮文案 */
  label: string;
  /** 实际喂给自然语言解析器的校园室外线索文本 */
  text: string;
  /** 该线索主要指向的地形语义（仅提示 UI） */
  terrainHint?: TerrainType;
}

export interface ClueFeedback {
  text: string;
  compiled: CompiledObservation;
  /** 严格校验后喂给 Kernel A 的观测计数 */
  counts: ObservationCount[];
  totalAssigned: number;
  unresolvedCount: number;
  accepted: boolean;
  atRound: number;
}

export interface DispatchState {
  mode: WorkbenchMode;
  presetId: string;
  presetName: string;
  volunteerCount: number;
  /** 当前分兵轮次，从 1 开始；一整轮所有卡位都销项后推进 */
  round: number;
  elapsedMinutes: number;
  /** 供微信群标题使用的时钟标签，如 '21:15' */
  clockLabel: string;
  cards: DispatchTaskCard[];
  excludedZones: ExcludedZone[];
  /** 已清查格子 id 列表（供 3D/UI 清晰标记） */
  clearedCellIds: string[];
  found: CatFoundSummary | null;
  /** Kernel A 状态包装（消费者只读；变更请调用本模块函数） */
  kernel: PresetState;
  lastClue: ClueFeedback | null;
  /** 本轮已销项的卡位（内部用于轮次推进） */
  clearedSlotsThisRound: number[];
}

export interface CreateDispatchOptions {
  presetId?: string;
  preset?: Preset;
  simulationConfig?: SimulationConfig;
  volunteerCount?: number;
  mode?: WorkbenchMode;
  clockLabel?: string;
}

/* -------------------------------------------------------------------------- */
/* 校园快捷线索胶囊                                                            */
/* -------------------------------------------------------------------------- */

/**
 * 4 个一键快捷线索胶囊（纯校园室外语境，零室内居家措辞）。
 * 每条 text 都能被 compileObservationLocally 解析出合法 count/terrain，
 * 经 observationsToCounts 后只产生 Kernel A 候选格标签，可安全喂给共轭更新。
 */
export const QUICK_CLUE_CAPSULES: readonly QuickClueCapsule[] = [
  {
    id: 'rain_corridor',
    label: '刚下雨（偏车棚/连廊）',
    text: '东侧车棚与连廊刚下雨看到一只躲雨的猫',
    terrainHint: 'corridor',
  },
  {
    id: 'canteen_closed',
    label: '食堂刚关门',
    text: '食堂刚关门，后门垃圾站看到一只',
    terrainHint: 'cafeteria',
  },
  {
    id: 'shrub_meow',
    label: '灌木丛听见叫声',
    text: '灌木丛刚听到猫叫',
    terrainHint: 'shrub',
  },
  {
    id: 'dorm_shadow',
    label: '宿舍楼下目击影子',
    text: '西侧宿舍楼下看到一只猫影',
    terrainHint: 'corridor',
  },
];

/* -------------------------------------------------------------------------- */
/* 状态创建与模式/人数控制                                                     */
/* -------------------------------------------------------------------------- */

function clampVolunteerCount(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_VOLUNTEER_COUNT;
  return Math.max(
    MIN_VOLUNTEER_COUNT,
    Math.min(MAX_VOLUNTEER_COUNT, Math.round(value)),
  );
}

function formatClock(date: Date): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function roundMinutes(value: number): number {
  return Math.round(value * 10) / 10;
}

export function createDispatchState(options: CreateDispatchOptions = {}): DispatchState {
  const config = options.simulationConfig ?? payload.simulationConfig;
  let preset = options.preset;
  if (!preset) {
    const presetId = options.presetId ?? payload.presets[0]?.presetId;
    preset = payload.presets.find((item) => item.presetId === presetId);
    if (!preset) {
      throw new Error(`dispatchController: 未找到预设 "${String(presetId)}"`);
    }
  }
  const kernel = createPresetState(preset, config);
  const mode = options.mode ?? DEFAULT_WORKBENCH_MODE;
  if (!WORKBENCH_MODES.includes(mode)) {
    throw new Error(`dispatchController: 未知工作台模式 "${String(mode)}"`);
  }
  const state: DispatchState = {
    mode,
    presetId: preset.presetId,
    presetName: preset.name,
    volunteerCount: clampVolunteerCount(options.volunteerCount ?? DEFAULT_VOLUNTEER_COUNT),
    round: 1,
    elapsedMinutes: 0,
    clockLabel: options.clockLabel ?? formatClock(new Date()),
    cards: [],
    excludedZones: [],
    clearedCellIds: [],
    found: null,
    kernel,
    lastClue: null,
    clearedSlotsThisRound: [],
  };
  refreshDispatchCards(state);
  return state;
}

export function setWorkbenchMode(state: DispatchState, mode: WorkbenchMode): DispatchState {
  if (!WORKBENCH_MODES.includes(mode)) {
    throw new Error(`dispatchController: 未知工作台模式 "${String(mode)}"`);
  }
  state.mode = mode;
  return state;
}

export function setVolunteerCount(state: DispatchState, count: number): DispatchState {
  state.volunteerCount = clampVolunteerCount(count);
  state.clearedSlotsThisRound = state.clearedSlotsThisRound.filter(
    (slot) => slot <= state.volunteerCount,
  );
  if (!state.found) refreshDispatchCards(state);
  return state;
}

export function setClockLabel(state: DispatchState, clockLabel: string): DispatchState {
  state.clockLabel = clockLabel;
  return state;
}

/* -------------------------------------------------------------------------- */
/* 分兵最大边际发现率调度                                                      */
/* -------------------------------------------------------------------------- */

export interface RankedCell {
  score: SiteScore;
  cell: TerrainCell;
  marginalDiscoveryRate: number;
}

/**
 * 从 Kernel A 后验/势场选址输出计算边际发现率排序：
 *   marginalDiscoveryRate = expectedValue × pod / traversalCostMinutes
 * 与 raceSim 中 Bayes 队排序口径一致，但只读消费 Kernel A 输出，不改内核。
 */
export function rankCellsByMarginalDiscovery(
  kernel: PresetState,
  blockedCellIds: ReadonlySet<string> = new Set(),
): RankedCell[] {
  const cellById = new Map(kernel.terrain.flatCells.map((cell) => [cell.id, cell]));
  const ranked: RankedCell[] = [];
  for (const score of kernel.decision.all) {
    if (kernel.excluded.has(score.siteId) || blockedCellIds.has(score.siteId)) continue;
    const cell = cellById.get(score.siteId);
    if (!cell) continue;
    const marginalDiscoveryRate =
      (score.expectedValue * cell.pod) / Math.max(cell.traversalCostMinutes, 1e-6);
    ranked.push({ score, cell, marginalDiscoveryRate });
  }
  ranked.sort((a, b) => {
    if (b.marginalDiscoveryRate !== a.marginalDiscoveryRate) {
      return b.marginalDiscoveryRate - a.marginalDiscoveryRate;
    }
    return a.cell.id < b.cell.id ? -1 : a.cell.id > b.cell.id ? 1 : 0;
  });
  return ranked;
}

function credibleRangeFor(kernel: PresetState, score: SiteScore): CredibleRange {
  if (score.credibleInterval) return { ...score.credibleInterval };
  const index = kernel.posterior.labels.indexOf(score.siteId);
  const fallback = index >= 0 ? kernel.posterior.credibleIntervals[index] : undefined;
  if (fallback) return { ...fallback };
  return { level: 0.95, lower: score.posteriorMean, upper: score.posteriorMean };
}

function buildCard(
  kernel: PresetState,
  ranked: RankedCell,
  slotIndex: number,
): DispatchTaskCard {
  const { score, cell, marginalDiscoveryRate } = ranked;
  const landmark = getLandmarkOrFallback(score.y, score.x, score.terrain);
  const interval = credibleRangeFor(kernel, score);
  const ciWidth = Math.max(0, interval.upper - interval.lower);
  return {
    slotIndex,
    volunteerLabel: `${slotIndex}号位`,
    siteId: score.siteId,
    row: score.y,
    col: score.x,
    zoneId: landmark.zoneId,
    landmarkTitle: landmark.title,
    searchTip: landmark.searchTip,
    terrainTag: landmark.terrainTag,
    walkMinutesFromCenter: landmark.walkMinutesFromCenter,
    terrain: score.terrain,
    posteriorMean: score.posteriorMean,
    expectedPosterior: score.expectedValue,
    credibleInterval95: interval,
    ciWidth,
    confidenceBadge: formatConfidenceBadge(ciWidth),
    marginalDiscoveryRate,
    pod: cell.pod,
    searchCostMinutes: cell.searchCostMinutes,
    traversalCostMinutes: cell.traversalCostMinutes,
    excluded: kernel.excluded.has(score.siteId),
  };
}

/**
 * 按当前后验与排除集重建 N 张互不重叠（目标格互异）的任务卡。
 * 若剩余候选不足 N 个，返回剩余全部。
 */
export function refreshDispatchCards(state: DispatchState): DispatchTaskCard[] {
  const ranked = rankCellsByMarginalDiscovery(state.kernel);
  const target = Math.min(state.volunteerCount, ranked.length);
  const chosen: RankedCell[] = [];
  const usedCells = new Set<string>();
  const usedZones = new Set<string>();

  // 第一遍：按边际发现率优先，尽量让每位志愿者落在地标不重叠的不同微生境。
  for (const entry of ranked) {
    if (chosen.length >= target) break;
    const landmark = getLandmarkOrFallback(entry.score.y, entry.score.x, entry.score.terrain);
    if (usedZones.has(landmark.zoneId)) continue;
    chosen.push(entry);
    usedCells.add(entry.cell.id);
    usedZones.add(landmark.zoneId);
  }
  // 第二遍：微生境数量不足以填满卡位时，再按边际发现率补齐剩余互不重叠格子。
  if (chosen.length < target) {
    for (const entry of ranked) {
      if (chosen.length >= target) break;
      if (usedCells.has(entry.cell.id)) continue;
      chosen.push(entry);
      usedCells.add(entry.cell.id);
    }
  }

  state.cards = chosen.map((entry, index) => buildCard(state.kernel, entry, index + 1));
  return state.cards;
}

/* -------------------------------------------------------------------------- */
/* 任务卡销项与找到猫                                                          */
/* -------------------------------------------------------------------------- */

function requireCard(state: DispatchState, slotIndex: number): DispatchTaskCard {
  const card = state.cards.find((entry) => entry.slotIndex === slotIndex);
  if (!card) {
    throw new RangeError(
      `dispatchController: 未找到 ${slotIndex}号位任务卡（当前共 ${state.cards.length} 张）`,
    );
  }
  return card;
}

/**
 * 一键销项「搜过了，没猫」：
 * 1. 把目标格交给 Kernel A excludeCell() 执行负向空搜贝叶斯更新；
 * 2. 记入 excludedZones 与 clearedCellIds（UI 清晰标记已清查）；
 * 3. 自动按新后验刷新该志愿者下一个最优目标（所有卡位保持互不重叠）。
 */
export function markTaskEmpty(state: DispatchState, slotIndex: number): DispatchState {
  if (state.found) {
    throw new Error('dispatchController: 已找到猫，行动已结束');
  }
  const card = requireCard(state, slotIndex);
  if (state.kernel.excluded.has(card.siteId)) {
    return state;
  }
  const changed = excludeCell(state.kernel, card.siteId);
  if (!changed) {
    return state;
  }
  state.elapsedMinutes = roundMinutes(state.elapsedMinutes + card.traversalCostMinutes);
  if (!state.clearedCellIds.includes(card.siteId)) {
    state.clearedCellIds.push(card.siteId);
  }
  state.excludedZones.push({
    slotIndex,
    siteId: card.siteId,
    row: card.row,
    col: card.col,
    zoneId: card.zoneId,
    landmarkTitle: card.landmarkTitle,
    round: state.round,
    elapsedMinutesAtClear: state.elapsedMinutes,
  });
  if (!state.clearedSlotsThisRound.includes(slotIndex)) {
    state.clearedSlotsThisRound.push(slotIndex);
  }
  // 一整轮所有卡位都销项后，进入下一轮。
  const allCleared =
    state.cards.length > 0 &&
    state.cards.every((entry) => state.clearedSlotsThisRound.includes(entry.slotIndex));
  if (allCleared) {
    state.round += 1;
    state.clearedSlotsThisRound = [];
  }
  refreshDispatchCards(state);
  return state;
}

/** 一键销项「找到猫」：完结状态 + 汇总统计。 */
export function markCatFound(state: DispatchState, slotIndex: number): DispatchState {
  if (state.found) return state;
  const card = requireCard(state, slotIndex);
  state.elapsedMinutes = roundMinutes(state.elapsedMinutes + card.traversalCostMinutes);
  state.found = {
    slotIndex,
    siteId: card.siteId,
    row: card.row,
    col: card.col,
    zoneId: card.zoneId,
    landmarkTitle: card.landmarkTitle,
    rounds: state.round,
    elapsedMinutes: state.elapsedMinutes,
    excludedCount: state.excludedZones.length,
  };
  return state;
}

export function getDispatchSummary(state: DispatchState): DispatchSummary {
  return {
    found: state.found !== null,
    rounds: state.found ? state.found.rounds : state.round,
    elapsedMinutes: state.elapsedMinutes,
    excludedCount: state.excludedZones.length,
    foundSlotIndex: state.found ? state.found.slotIndex : null,
    foundLandmarkTitle: state.found ? state.found.landmarkTitle : null,
    foundCell: state.found ? [state.found.row, state.found.col] : null,
    cardCount: state.cards.length,
  };
}

/** 指定格子是否已被标记为已清查（供 UI/3D 层高亮）。 */
export function isCellCleared(state: DispatchState, row: number, col: number): boolean {
  return state.kernel.excluded.has(cellId(col, row));
}

/* -------------------------------------------------------------------------- */
/* 流式情报输入与快捷胶囊编译                                                  */
/* -------------------------------------------------------------------------- */

function validateCounts(kernel: PresetState, counts: readonly ObservationCount[]): void {
  const validLabels = new Set(kernel.candidates.map((candidate) => candidate.id));
  for (const entry of counts) {
    if (!validLabels.has(entry.label)) {
      throw new Error(`dispatchController: 观测标签 "${entry.label}" 不是 Kernel A 候选格`);
    }
    if (!Number.isFinite(entry.count) || entry.count < 0) {
      throw new Error(
        `dispatchController: 观测计数不合法 (${entry.label}: ${String(entry.count)})`,
      );
    }
  }
}

/**
 * 解析一条校园室外自然语言情报并严格合法地喂给 Kernel A 做共轭更新。
 * - 只接受候选格标签与非负有限计数；非法即抛错，不污染后验；
 * - count=0 / 否定观测不产生计数（与 observationsToCounts 口径一致）；
 * - 更新后自动刷新分兵任务卡。
 */
export function applyClueInput(state: DispatchState, text: string): ClueFeedback {
  const compiled = compileObservationLocally(text);
  const resolution = observationsToCounts([compiled], state.kernel.candidates, {
    width: state.kernel.terrain.width,
    height: state.kernel.terrain.height,
    foodSources: state.kernel.preset.foodSources,
  });
  validateCounts(state.kernel, resolution.counts);

  const accepted = resolution.totalAssigned > 0 && resolution.counts.length > 0;
  if (!state.found && accepted) {
    applyObservationCounts(state.kernel, resolution.counts, resolution.totalAssigned);
    refreshDispatchCards(state);
  }
  const feedback: ClueFeedback = {
    text,
    compiled,
    counts: resolution.counts,
    totalAssigned: resolution.totalAssigned,
    unresolvedCount: resolution.unresolved.length,
    accepted,
    atRound: state.round,
  };
  state.lastClue = feedback;
  return feedback;
}

/** 按 id 或文案触发快捷线索胶囊。 */
export function applyQuickClue(state: DispatchState, idOrLabel: string): ClueFeedback {
  const capsule = QUICK_CLUE_CAPSULES.find(
    (entry) => entry.id === idOrLabel || entry.label === idOrLabel,
  );
  if (!capsule) {
    throw new Error(`dispatchController: 未知快捷胶囊 "${idOrLabel}"`);
  }
  return applyClueInput(state, capsule.text);
}

/* -------------------------------------------------------------------------- */
/* 微信群分兵指令文本                                                          */
/* -------------------------------------------------------------------------- */

function dispatchTagText(card: DispatchTaskCard): string {
  switch (card.terrainTag) {
    case '高隐蔽灌木':
      return `${card.confidenceBadge}·高隐蔽`;
    case '避雨车棚':
      return `${card.confidenceBadge}·防雨躲藏点`;
    case '食物热区':
      return `${card.confidenceBadge}·食物热区`;
    default:
      return `${card.confidenceBadge}·人流通道`;
  }
}

/**
 * 纯函数：按当前调度状态生成可直接粘贴进微信群的纯文本分兵指令。
 */
export function buildWeChatDispatchText(state: DispatchState): string {
  const lines: string[] = [];
  if (state.found) {
    lines.push(
      `【PawBayes 寻猫成功｜${state.clockLabel}】已在【${state.found.landmarkTitle}】找到猫`,
    );
    lines.push(
      `用时 ${state.found.elapsedMinutes} 分钟 · 第 ${state.found.rounds} 轮 · 已排除 ${state.found.excludedCount} 处`,
    );
    lines.push('收队！感谢各位志愿者，留意猫咪是否再次受惊跑开。');
    return lines.join('\n');
  }

  lines.push(`【PawBayes 寻猫第 ${state.round} 轮分兵｜${state.clockLabel}】`);
  if (state.cards.length === 0) {
    lines.push('· 当前没有待分配卡位（候选区域已全部排查）');
  } else {
    for (const card of state.cards) {
      lines.push(
        `· ${card.slotIndex}号位：去【${card.landmarkTitle}】（${dispatchTagText(card)}｜${card.searchTip}）`,
      );
    }
  }
  const excludedCounts = new Map<string, number>();
  for (const zone of state.excludedZones) {
    excludedCounts.set(zone.landmarkTitle, (excludedCounts.get(zone.landmarkTitle) ?? 0) + 1);
  }
  const activeTitles = new Set(state.cards.map((card) => card.landmarkTitle));
  const excludedTitles = [...excludedCounts.keys()].map((title) =>
    activeTitles.has(title) ? `${title}（已清查 ${excludedCounts.get(title)} 格，同地标仍有待查格）` : title,
  );
  lines.push(`已排除：${excludedTitles.length > 0 ? excludedTitles.join('、') : '暂无'}`);
  lines.push('搜完没看到直接在群里报“无”，我这边点排除立刻发下一轮！');
  return lines.join('\n');
}
