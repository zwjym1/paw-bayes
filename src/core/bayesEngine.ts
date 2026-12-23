import type {
  BayesUpdateOptions,
  CredibleInterval,
  DirichletPriorConfig,
  ObservationCount,
  PosteriorResult,
} from '../types/pawBayes';

/* -------------------------------------------------------------------------- */
/* 确定性随机数 / 种子                                                         */
/* -------------------------------------------------------------------------- */

/**
 * 数据中 simulationConfig.trialSeedFormula = "mcSeed + trialIdx * 17 + 1"。
 * 这里把常量显式固化，deriveTrialSeed 严格按该公式计算。
 */
export const TRIAL_SEED_STRIDE = 17;
export const TRIAL_SEED_OFFSET = 1;

/**
 * 确定性 PRNG: mulberry32。相同 seed 产生逐位一致的序列。
 */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function deriveTrialSeed(mcSeed: number, trialIdx: number): number {
  if (!Number.isInteger(trialIdx) || trialIdx < 0) {
    throw new Error(`bayesEngine: trialIdx 必须为非负整数，收到 ${String(trialIdx)}`);
  }
  return mcSeed + trialIdx * TRIAL_SEED_STRIDE + TRIAL_SEED_OFFSET;
}

/* -------------------------------------------------------------------------- */
/* 先验构造与校验                                                              */
/* -------------------------------------------------------------------------- */

export function validatePrior(prior: DirichletPriorConfig): void {
  if (!Array.isArray(prior.labels) || prior.labels.length === 0) {
    throw new Error('bayesEngine: prior.labels 不能为空');
  }
  if (!Array.isArray(prior.alpha) || prior.alpha.length !== prior.labels.length) {
    throw new Error('bayesEngine: prior.alpha 长度必须与 prior.labels 一致');
  }
  const seen = new Set<string>();
  for (const [index, label] of prior.labels.entries()) {
    if (typeof label !== 'string' || label.length === 0) {
      throw new Error(`bayesEngine: prior.labels[${index}] 必须为非空字符串`);
    }
    if (seen.has(label)) {
      throw new Error(`bayesEngine: prior.labels 存在重复标签 "${label}"`);
    }
    seen.add(label);
  }
  for (const [index, value] of prior.alpha.entries()) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`bayesEngine: prior.alpha[${index}] 必须为正有限数，收到 ${String(value)}`);
    }
  }
}

/**
 * 对称 Dirichlet 先验: alpha_i = totalConcentration / n。
 */
export function createUniformPrior(
  labels: readonly string[],
  totalConcentration = 1,
): DirichletPriorConfig {
  if (!Number.isFinite(totalConcentration) || totalConcentration <= 0) {
    throw new Error(
      `bayesEngine: totalConcentration 必须为正有限数，收到 ${String(totalConcentration)}`,
    );
  }
  const prior: DirichletPriorConfig = {
    labels: [...labels],
    alpha: labels.map(() => totalConcentration / labels.length),
    description: `uniform(total=${totalConcentration})`,
  };
  validatePrior(prior);
  return prior;
}

/**
 * 按权重构造 Dirichlet 先验: alpha_i = totalConcentration * weight_i / Σ weight。
 * 权重为 0 时用 floor 截断以保证 alpha > 0；全 0 权重回退为均匀先验。
 */
export function createPriorFromWeights(
  labels: readonly string[],
  weights: readonly number[],
  totalConcentration = 1,
  floor = 1e-6,
): DirichletPriorConfig {
  if (!Number.isFinite(totalConcentration) || totalConcentration <= 0) {
    throw new Error(
      `bayesEngine: totalConcentration 必须为正有限数，收到 ${String(totalConcentration)}`,
    );
  }
  if (!Number.isFinite(floor) || floor <= 0) {
    throw new Error(`bayesEngine: floor 必须为正有限数，收到 ${String(floor)}`);
  }
  if (weights.length !== labels.length) {
    throw new Error('bayesEngine: weights 长度必须与 labels 一致');
  }
  for (const [index, weight] of weights.entries()) {
    if (!Number.isFinite(weight) || weight < 0) {
      throw new Error(`bayesEngine: weights[${index}] 必须为非负有限数`);
    }
  }
  const adjusted = weights.map((weight) => Math.max(weight, floor));
  const total = adjusted.reduce((acc, value) => acc + value, 0);
  const prior: DirichletPriorConfig = {
    labels: [...labels],
    alpha: adjusted.map((weight) => (totalConcentration * weight) / total),
    description: `weighted(total=${totalConcentration})`,
  };
  validatePrior(prior);
  return prior;
}

/* -------------------------------------------------------------------------- */
/* 共轭更新                                                                    */
/* -------------------------------------------------------------------------- */

export type ObservationInput = ObservationCount | readonly ObservationCount[];

function normalizeObservationList(observations: ObservationInput): ObservationCount[] {
  return Array.isArray(observations)
    ? [...(observations as readonly ObservationCount[])]
    : [observations as ObservationCount];
}

function accumulateCounts(
  prior: DirichletPriorConfig,
  observations: ObservationInput,
  options: BayesUpdateOptions,
): { counts: number[]; totalObservations: number } {
  const indexByLabel = new Map<string, number>();
  prior.labels.forEach((label, index) => indexByLabel.set(label, index));

  const counts = prior.labels.map(() => 0);
  let totalObservations = 0;

  for (const observation of normalizeObservationList(observations)) {
    if (!observation || typeof observation.label !== 'string') {
      throw new Error('bayesEngine: 观测记录缺少 label');
    }
    const { count } = observation;
    if (!Number.isFinite(count) || count < 0) {
      throw new Error(
        `bayesEngine: 观测 "${observation.label}" 的 count 必须为非负有限数，收到 ${String(count)}`,
      );
    }
    const index = indexByLabel.get(observation.label);
    if (index === undefined) {
      if (options.ignoreUnknownLabels) continue;
      throw new Error(`bayesEngine: 未知观测标签 "${observation.label}"`);
    }
    counts[index] += count;
    totalObservations += count;
  }

  return { counts, totalObservations };
}

/**
 * 增量更新先验（Dirichlet 共轭）: alpha'_i = alpha_i + count_i。
 * 返回新的先验配置，不修改入参。
 */
export function applyObservation(
  prior: DirichletPriorConfig,
  observations: ObservationInput,
  options: BayesUpdateOptions = {},
): DirichletPriorConfig {
  validatePrior(prior);
  const { counts } = accumulateCounts(prior, observations, options);
  return {
    labels: [...prior.labels],
    alpha: prior.alpha.map((alpha, index) => alpha + counts[index]),
    description: prior.description,
  };
}

export function posteriorToPrior(posterior: PosteriorResult): DirichletPriorConfig {
  return {
    labels: [...posterior.labels],
    alpha: [...posterior.posteriorAlpha],
    description: 'posterior-as-prior',
  };
}

/**
 * 贝叶斯共轭更新（Dirichlet-多项）:
 * - 观测计数以增量方式累加到 prior.alpha；
 * - 支持批量观测（数组）与单条观测；
 * - 零观测时后验参数等于先验参数，均值等于归一化先验；
 * - 输出归一化后验均值、边际方差与每个类别的 Beta 等尾置信区间。
 */
export function updatePosterior(
  prior: DirichletPriorConfig,
  observations: ObservationInput = [],
  options: BayesUpdateOptions = {},
): PosteriorResult {
  validatePrior(prior);
  const credibleLevel = options.credibleLevel ?? 0.95;
  if (!Number.isFinite(credibleLevel) || credibleLevel <= 0 || credibleLevel >= 1) {
    throw new Error(`bayesEngine: credibleLevel 必须在 (0, 1) 内，收到 ${String(credibleLevel)}`);
  }

  const { counts, totalObservations } = accumulateCounts(prior, observations, options);
  const posteriorAlpha = prior.alpha.map((alpha, index) => alpha + counts[index]);
  const totalAlpha = posteriorAlpha.reduce((acc, value) => acc + value, 0);
  const n = posteriorAlpha.length;

  const mean = posteriorAlpha.map((alpha) => alpha / totalAlpha);
  const variance = posteriorAlpha.map((alpha) => {
    if (n === 1) return 0;
    const beta = totalAlpha - alpha;
    return (alpha * beta) / (totalAlpha * totalAlpha * (totalAlpha + 1));
  });
  const stdDev = variance.map((value) => Math.sqrt(value));

  const credibleIntervals: CredibleInterval[] = posteriorAlpha.map((alpha) => {
    const beta = totalAlpha - alpha;
    if (beta <= 0) {
      return { level: credibleLevel, lower: 1, upper: 1 };
    }
    const tail = (1 - credibleLevel) / 2;
    const lower = betaQuantile(tail, alpha, beta);
    const upper = betaQuantile(1 - tail, alpha, beta);
    return {
      level: credibleLevel,
      lower: Math.min(lower, upper),
      upper: Math.max(lower, upper),
    };
  });

  return {
    labels: [...prior.labels],
    priorAlpha: [...prior.alpha],
    posteriorAlpha,
    mean,
    variance,
    stdDev,
    credibleIntervals,
    observationCounts: counts,
    totalObservations,
    totalAlpha,
  };
}

/* -------------------------------------------------------------------------- */
/* Beta 分布 / 正则化不完全 Beta 函数（用于边际置信区间）                       */
/* -------------------------------------------------------------------------- */

const LANCZOS_COEFFICIENTS = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
];

function logGamma(z: number): number {
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const shifted = z - 1;
  let x = LANCZOS_COEFFICIENTS[0];
  for (let i = 1; i < LANCZOS_COEFFICIENTS.length; i += 1) {
    x += LANCZOS_COEFFICIENTS[i] / (shifted + i);
  }
  const g = LANCZOS_COEFFICIENTS.length - 2;
  const t = shifted + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (shifted + 0.5) * Math.log(t) - t + Math.log(x);
}

function betaContinuedFraction(a: number, b: number, x: number): number {
  const MAX_ITER = 300;
  const EPS = 3e-14;
  const FPMIN = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;

  for (let m = 1; m <= MAX_ITER; m += 1) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;

    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const delta = d * c;
    h *= delta;
    if (Math.abs(delta - 1) < EPS) break;
  }
  return h;
}

/**
 * 正则化不完全 Beta 函数 I_x(a, b)。
 */
export function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (!(a > 0) || !(b > 0)) {
    throw new Error(`bayesEngine: Beta 参数必须为正，收到 a=${a}, b=${b}`);
  }
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const logTerm =
    logGamma(a + b) -
    logGamma(a) -
    logGamma(b) +
    a * Math.log(x) +
    b * Math.log(1 - x);
  const term = Math.exp(logTerm);
  if (x < (a + 1) / (a + b + 2)) {
    return (term * betaContinuedFraction(a, b, x)) / a;
  }
  return 1 - (term * betaContinuedFraction(b, a, 1 - x)) / b;
}

/**
 * Beta 分布分位数: 通过二分法反解 I_x(a, b) = p。确定性、无随机数。
 */
export function betaQuantile(p: number, a: number, b: number): number {
  if (!(a > 0) || !(b > 0)) {
    throw new Error(`bayesEngine: Beta 参数必须为正，收到 a=${a}, b=${b}`);
  }
  if (!Number.isFinite(p) || p < 0 || p > 1) {
    throw new Error(`bayesEngine: 分位数 p 必须在 [0, 1] 内，收到 ${String(p)}`);
  }
  if (p === 0) return 0;
  if (p === 1) return 1;

  let lo = 0;
  let hi = 1;
  for (let iteration = 0; iteration < 100; iteration += 1) {
    const mid = (lo + hi) / 2;
    const cdf = regularizedIncompleteBeta(mid, a, b);
    if (cdf < p) lo = mid;
    else hi = mid;
    if (hi - lo < 1e-12) break;
  }
  return (lo + hi) / 2;
}

/* -------------------------------------------------------------------------- */
/* Dirichlet 采样（固定 seed 可复现）                                           */
/* -------------------------------------------------------------------------- */

function sampleStandardNormal(rng: () => number): number {
  const u1 = Math.max(rng(), Number.EPSILON);
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Marsaglia-Tsang Gamma 采样；shape < 1 时使用 boost 变换。
 */
export function sampleGamma(shape: number, rng: () => number): number {
  if (!Number.isFinite(shape) || shape <= 0) {
    throw new Error(`bayesEngine: sampleGamma 的 shape 必须为正有限数，收到 ${String(shape)}`);
  }
  if (shape < 1) {
    const u = Math.max(rng(), Number.EPSILON);
    return sampleGamma(shape + 1, rng) * Math.pow(u, 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    const x = sampleStandardNormal(rng);
    const v = 1 + c * x;
    if (v <= 0) continue;
    const v3 = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v3;
    if (Math.log(Math.max(u, Number.EPSILON)) < 0.5 * x * x + d * (1 - v3 + Math.log(v3))) {
      return d * v3;
    }
  }
}

/**
 * 从 Dirichlet(alpha) 采样一次，返回归一化向量（和为 1）。
 */
export function sampleDirichlet(alpha: readonly number[], rng: () => number): number[] {
  if (alpha.length === 0) {
    throw new Error('bayesEngine: sampleDirichlet 需要非空 alpha');
  }
  const draws = alpha.map((value) => {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`bayesEngine: alpha 必须全为正有限数，收到 ${String(value)}`);
    }
    return sampleGamma(value, rng);
  });
  const total = draws.reduce((acc, value) => acc + value, 0);
  if (!(total > 0) || !Number.isFinite(total)) {
    throw new Error('bayesEngine: Dirichlet 采样总和无效');
  }
  return draws.map((value) => value / total);
}

export function sampleDirichletWithSeed(alpha: readonly number[], seed: number): number[] {
  return sampleDirichlet(alpha, createSeededRng(seed));
}

/**
 * 按 simulationConfig 的 trialSeedFormula 生成每次试验的种子并采样。
 * 相同 (alpha, trials, mcSeed) 必然得到逐位一致的结果。
 */
export function samplePosteriorDraws(
  alpha: readonly number[],
  trials: number,
  mcSeed: number,
): number[][] {
  if (!Number.isInteger(trials) || trials < 0) {
    throw new Error(`bayesEngine: trials 必须为非负整数，收到 ${String(trials)}`);
  }
  const draws: number[][] = [];
  for (let trialIdx = 0; trialIdx < trials; trialIdx += 1) {
    const seed = deriveTrialSeed(mcSeed, trialIdx);
    draws.push(sampleDirichlet(alpha, createSeededRng(seed)));
  }
  return draws;
}
