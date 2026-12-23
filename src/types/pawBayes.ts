/**
 * PawBayes Session 1 — 纯确定性内核类型定义
 *
 * 数据来源: data/paw_bayes_presets_payload.json（由用户提供，未改动字段名）。
 *
 * 对数据字段的假设（数据本身未附带 schema 文档）:
 * 1. `terrain` 是 `height × width` 的行主序矩阵: terrain[y][x]。
 *    坐标原点在左上角: x 向东（列）递增，y 向南（行）递增；第 0 行为北侧。
 *    依据: 10×10 矩阵与 foodSources(7,4)/(8,5) 落在 cafeteria 区块 (x∈[7,8], y∈[3,5]) 内。
 * 2. `terrainSpecs.<type>.pod` 解释为“单格搜索发现概率”(probability of detection)，取值 0..1；
 *    `hiding` 解释为隐蔽度适宜性 0..1；`search_min` 解释为搜索该地形单格所需分钟数。
 * 3. 数据只给出 4 种地形且没有“不可通行”类型，因此所有在 terrainSpecs 中定义的类型都视为可通行；
 *    通行代价由 `walkMinPerCell + search_min` 推导（见 core/terrain.ts）。
 * 4. `foodSources[].strength` 是投喂点吸引力强度；多个投喂点默认按叠加(additive)处理，
 *    因为数据没有给出竞争/排斥参数，且 preset_3 名称“强势场多点扩散”暗示多点场增强。
 * 5. `betaFood` / `betaHide` 分别作为食物势场强度权重与地形隐蔽度交互权重；
 *    `catStayBias` 在 Session 1 中保留给先验/后续模拟使用，不在势场核心公式里臆造额外作用。
 * 6. `simulationConfig.trialSeedFormula` 是字符串公式 "mcSeed + trialIdx * 17 + 1"，
 *    由 core/bayesEngine.ts 的 deriveTrialSeed 按该公式实现。
 * 7. `verifiedBenchmarks` 只作为数据载荷的一部分解析保存，Session 1 不硬编码、不复现其中的数值结论。
 */

export type TerrainType = 'playground' | 'corridor' | 'cafeteria' | 'shrub';

export interface TerrainSpec {
  /** 单格搜索发现概率 (probability of detection)，0..1 */
  pod: number;
  /** 隐蔽度适宜性，0..1 */
  hiding: number;
  /** 搜索单格所需分钟数 */
  search_min: number;
}

export interface SimulationConfig {
  terrainSpecs: Record<TerrainType, TerrainSpec>;
  /** 步行穿过单格的基础分钟数 */
  walkMinPerCell: number;
  /** 模拟步长（分钟），Session 1 仅解析保存 */
  stepMinutes: number;
  /** 模拟时域（分钟），Session 1 仅解析保存 */
  horizonMin: number;
  /** 搜索开始前的漂移步数，Session 1 仅解析保存 */
  preSearchDriftTicks: number;
  /** 蒙特卡洛试验次数 */
  mcTrials: number;
  /** 蒙特卡洛主种子 */
  mcSeed: number;
  /** 试验种子公式字符串 */
  trialSeedFormula: string;
}

export interface FoodSource {
  x: number;
  y: number;
  strength: number;
}

export interface InitialSighting {
  x: number;
  y: number;
}

export interface Preset {
  presetId: string;
  name: string;
  width: number;
  height: number;
  terrain: TerrainType[][];
  foodSources: FoodSource[];
  initialSighting: InitialSighting;
  numVolunteers: number;
  betaHide: number;
  betaFood: number;
  catStayBias: number;
}

export interface VerifiedBenchmark {
  preset_id: string;
  name: string;
  k_volunteers: number;
  base_mean_min: number;
  ours_mean_min: number;
  time_reduction_pct: number;
  base_3h_rate_pct: number;
  ours_3h_rate_pct: number;
  rate_lift_pp: number;
  step_ms: number;
}

export interface PawBayesPayload {
  project: string;
  kernel: string;
  simulationConfig: SimulationConfig;
  presets: Preset[];
  verifiedBenchmarks: VerifiedBenchmark[];
}

/* -------------------------------------------------------------------------- */
/* 地形                                                                        */
/* -------------------------------------------------------------------------- */

export interface TerrainCell {
  /** 稳定 id，格式 `cell_<x>_<y>`，同时用作贝叶斯类别标签 */
  id: string;
  /** 行主序扁平索引: y * width + x */
  index: number;
  x: number;
  y: number;
  terrain: TerrainType;
  passable: boolean;
  hiding: number;
  pod: number;
  /** 步行进入该格的分钟数（= walkMinPerCell） */
  moveCostMinutes: number;
  /** 搜索该格的分钟数（= search_min） */
  searchCostMinutes: number;
  /** 穿越并搜索该格的总代价（= moveCostMinutes + searchCostMinutes） */
  traversalCostMinutes: number;
}

export interface TerrainRegionAggregate {
  terrain: TerrainType;
  cellCount: number;
  passableCellCount: number;
  /** 该地形占全图单元格的比例 */
  shareOfMap: number;
  meanHiding: number;
  meanPod: number;
  totalSearchMinutes: number;
  meanTraversalCostMinutes: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface ParsedTerrain {
  width: number;
  height: number;
  /** [y][x] */
  cells: TerrainCell[][];
  flatCells: TerrainCell[];
  regions: TerrainRegionAggregate[];
  passableCount: number;
  specs: Record<TerrainType, TerrainSpec>;
  walkMinPerCell: number;
}

/* -------------------------------------------------------------------------- */
/* 投喂点势场                                                                  */
/* -------------------------------------------------------------------------- */

export type PotentialAggregation = 'additive' | 'competitive';

export interface PotentialFieldConfig {
  /** 势场衰减尺度（格），默认 3.0；数据未提供该字段，作为可覆盖的内核默认假设 */
  decayLength: number;
  /** 来自 preset.betaFood */
  betaFood: number;
  /** 来自 preset.betaHide */
  betaHide: number;
  /** 多投喂点聚合方式；默认 additive（叠加），competitive 表示取最强源（竞争） */
  aggregation: PotentialAggregation;
  /** 是否乘以地形隐蔽度因子 (1 + betaHide * hiding) */
  terrainInteraction: boolean;
}

export interface FeedingPoint {
  id: string;
  x: number;
  y: number;
  strength: number;
}

export interface PotentialCell {
  id: string;
  x: number;
  y: number;
  terrain: TerrainType;
  /** 与地形无关的投喂点吸引势（距离衰减后按 aggregation 聚合） */
  rawAttraction: number;
  /** 地形交互因子: 1 + betaHide * hiding（关闭交互时为 1） */
  terrainFactor: number;
  /** betaFood * rawAttraction * terrainFactor */
  effectivePotential: number;
  /** 对该格贡献最大的投喂点 id（无贡献时为 null） */
  dominantSourceId: string | null;
  /** 每个投喂点对该格的原始贡献（已含 strength 与距离衰减） */
  sourceContributions: Record<string, number>;
}

export interface PotentialField {
  config: PotentialFieldConfig;
  /** [y][x] */
  grid: PotentialCell[][];
  flat: PotentialCell[];
  sources: FeedingPoint[];
  maxRawAttraction: number;
  maxEffectivePotential: number;
}

/* -------------------------------------------------------------------------- */
/* 贝叶斯更新                                                                  */
/* -------------------------------------------------------------------------- */

export interface DirichletPriorConfig {
  labels: string[];
  /** Dirichlet 浓度参数，必须全为正数 */
  alpha: number[];
  description?: string;
}

export interface ObservationCount {
  label: string;
  count: number;
}

export interface CredibleInterval {
  level: number;
  lower: number;
  upper: number;
}

export interface PosteriorResult {
  labels: string[];
  priorAlpha: number[];
  posteriorAlpha: number[];
  /** 归一化后验均值，Σ mean = 1 */
  mean: number[];
  /** 每个类别的边际方差 */
  variance: number[];
  stdDev: number[];
  /** 每个类别边际 Beta 后验的等尾置信区间 */
  credibleIntervals: CredibleInterval[];
  /** 已累计的观测计数（与 labels 对齐） */
  observationCounts: number[];
  totalObservations: number;
  /** Σ posteriorAlpha */
  totalAlpha: number;
}

export interface BayesUpdateOptions {
  /** 置信水平，默认 0.95 */
  credibleLevel?: number;
  /** 遇到不在 prior.labels 中的观测标签时是否忽略；默认 false（抛错） */
  ignoreUnknownLabels?: boolean;
}

/* -------------------------------------------------------------------------- */
/* 选址决策                                                                    */
/* -------------------------------------------------------------------------- */

export interface CandidateSite {
  id: string;
  x: number;
  y: number;
  terrain: TerrainType;
  hiding: number;
  pod: number;
  potential: number;
  normalizedPotential: number;
}

export interface SiteSelectionConfig {
  topN: number;
  /**
   * 势场权重 w >= 0:
   * potentialFactor = 1 + w * normalizedPotential
   * expectedValue = posteriorMean * potentialFactor
   * variance = posteriorVariance * potentialFactor^2
   * w = 0 时退化为纯后验期望排序。
   */
  potentialWeight: number;
}

export interface SiteScore {
  siteId: string;
  x: number;
  y: number;
  terrain: TerrainType;
  posteriorMean: number;
  posteriorVariance: number;
  potential: number;
  normalizedPotential: number;
  potentialFactor: number;
  /** 排序用期望值: posteriorMean * potentialFactor */
  expectedValue: number;
  /** expectedValue 的后验方差: posteriorVariance * potentialFactor^2 */
  variance: number;
  /** 1-based 排名 */
  rank: number;
  credibleInterval?: CredibleInterval;
}

export interface SiteSelectionDecision {
  topN: SiteScore[];
  all: SiteScore[];
  config: SiteSelectionConfig;
}

/* -------------------------------------------------------------------------- */
/* 自然语言观测编译                                                            */
/* -------------------------------------------------------------------------- */

export type Direction =
  | 'north'
  | 'south'
  | 'east'
  | 'west'
  | 'northeast'
  | 'northwest'
  | 'southeast'
  | 'southwest'
  | 'center'
  | 'unknown';

export type TimeWindow =
  | 'last_night'
  | 'yesterday'
  | 'today'
  | 'tonight'
  | 'this_morning'
  | 'this_week'
  | 'last_week'
  | 'recent'
  | 'unknown';

export type ObservationSource = 'regex' | 'llm';

export interface ObservationTarget {
  kind: 'site' | 'region' | 'feeding_point' | 'unknown';
  /** 显式坐标/单元格 id，如 cell_7_4 */
  siteId?: string;
  direction?: Direction;
  terrain?: TerrainType;
  /** 自然语言中的地点短语，如“北门投喂点” */
  label?: string;
}

export interface CompiledObservation {
  rawText: string;
  target: ObservationTarget;
  /** 解析出的猫数量；无法确定时为 null */
  count: number | null;
  timeWindow: TimeWindow;
  /** 是否出现“没人/没有/未见”等否定/零观测表述 */
  negated: boolean;
  confidence: number;
  source: ObservationSource;
  notes: string[];
}

export interface ObservationCompilerOptions {
  /** 显式传入 API Key；传空字符串可强制走本地正则降级 */
  apiKey?: string;
  /** 可注入的 LLM 客户端，返回 JSON 字符串或 JSON 数组文本；便于测试/替换供应商 */
  llmClient?: (prompt: string, text: string) => Promise<string>;
  endpoint?: string;
  model?: string;
  timeoutMs?: number;
}
