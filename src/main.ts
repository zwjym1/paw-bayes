import payloadJson from '../data/paw_bayes_presets_payload.json';
import type {
  CandidateSite,
  CompiledObservation,
  DirichletPriorConfig,
  ParsedTerrain,
  PawBayesPayload,
  PosteriorResult,
  PotentialField,
  Preset,
  SimulationConfig,
  SiteSelectionDecision,
  TerrainType,
} from './types/pawBayes';
import { parseTerrain } from './core/terrain';
import {
  CustomPresetValidationError,
  parseCustomPresetText,
  type ParsedCustomPreset,
} from './core/customPreset';
import { buildPotentialFieldForPreset, normalizedPotential } from './core/potentialField';
import { applyObservation, createPriorFromWeights, updatePosterior } from './core/bayesEngine';
import { buildCandidateSites, selectSites } from './core/siteSelector';
import {
  compileObservations,
  observationsToCounts,
  type ObservationCountResolution,
} from './ai/observationCompiler';
import {
  runBenchmarkSuite,
  type BenchmarkItemComparison,
  type PresetBenchmarkComparison,
} from './analysis/benchmarkRunner';
import './styles.css';

const payload = payloadJson as unknown as PawBayesPayload;

const TOP_N = 10;
const POTENTIAL_WEIGHT = 1;
const PRIOR_TOTAL_CONCENTRATION = 20;
const LARGE_COUNT_WARNING_THRESHOLD = 1000;

const TERRAIN_LABELS: Record<TerrainType, string> = {
  playground: '操场',
  corridor: '走廊',
  cafeteria: '食堂',
  shrub: '灌木',
};

const TIME_LABELS: Record<string, string> = {
  last_night: '昨晚',
  yesterday: '昨天',
  today: '今天',
  tonight: '今晚',
  this_morning: '今早',
  this_week: '这周',
  last_week: '上周',
  recent: '最近',
  unknown: '时间未知',
};

const DIRECTION_LABELS: Record<string, string> = {
  north: '北',
  south: '南',
  east: '东',
  west: '西',
  northeast: '东北',
  northwest: '西北',
  southeast: '东南',
  southwest: '西南',
  center: '中心',
  unknown: '方向未知',
};

const EXAMPLE_TEXTS = [
  '东侧昨晚来了三只',
  '北门投喂点这周没人',
  '食堂昨天看到两只',
  'cell_7_4 今晚看到两只',
  '西边草丛最近有猫',
];

interface LogEntry {
  text: string;
  compiled: CompiledObservation;
  resolution: ObservationCountResolution;
}

interface PresetState {
  preset: Preset;
  terrain: ParsedTerrain;
  field: PotentialField;
  candidates: CandidateSite[];
  basePrior: DirichletPriorConfig;
  prior: DirichletPriorConfig;
  posterior: PosteriorResult;
  decision: SiteSelectionDecision;
  totalObservations: number;
  logs: LogEntry[];
}

function createState(preset: Preset, config: SimulationConfig): PresetState {
  const terrain = parseTerrain(preset, config);
  const field = buildPotentialFieldForPreset(terrain, preset);
  const candidates = buildCandidateSites(terrain, field);
  const prior = createPriorFromWeights(
    candidates.map((candidate) => candidate.id),
    candidates.map((candidate) => candidate.potential),
    PRIOR_TOTAL_CONCENTRATION,
  );
  const posterior = updatePosterior(prior, []);
  const decision = selectSites(candidates, posterior, {
    topN: TOP_N,
    potentialWeight: POTENTIAL_WEIGHT,
  });
  return {
    preset,
    terrain,
    field,
    candidates,
    basePrior: prior,
    prior,
    posterior,
    decision,
    totalObservations: 0,
    logs: [],
  };
}

const CUSTOM_STATE_ID = 'custom';

const states = new Map<string, PresetState>();
for (const preset of payload.presets) {
  states.set(preset.presetId, createState(preset, payload.simulationConfig));
}

const benchmarkReport = runBenchmarkSuite(payload);
const benchmarkByPreset = new Map<string, PresetBenchmarkComparison>(
  benchmarkReport.comparisons.map((comparison) => [comparison.presetId, comparison]),
);

let activePresetId = payload.presets[0].presetId;

const presetListEl = document.getElementById('preset-list')!;
const gridEl = document.getElementById('terrain-grid')!;
const gridTitleEl = document.getElementById('grid-title')!;
const legendEl = document.getElementById('grid-legend')!;
const gridFootEl = document.getElementById('grid-foot')!;
const headerMetaEl = document.getElementById('header-meta')!;
const customFileEl = document.getElementById('custom-file') as HTMLInputElement;
const customJsonEl = document.getElementById('custom-json') as HTMLTextAreaElement;
const customImportBtn = document.getElementById('custom-import') as HTMLButtonElement;
const customFeedbackEl = document.getElementById('custom-feedback')!;
const topnListEl = document.getElementById('topn-list')!;
const normSumEl = document.getElementById('norm-sum')!;
const normStatusEl = document.getElementById('norm-status')!;
const obsTotalEl = document.getElementById('obs-total')!;
const alphaTotalEl = document.getElementById('alpha-total')!;
const zeroHintEl = document.getElementById('zero-hint')!;
const obsForm = document.getElementById('obs-form') as HTMLFormElement;
const obsInput = document.getElementById('obs-input') as HTMLTextAreaElement;
const obsReset = document.getElementById('obs-reset') as HTMLButtonElement;
const obsLogEl = document.getElementById('obs-log')!;
const obsExamplesEl = document.getElementById('obs-examples')!;
const obsFeedbackEl = document.getElementById('obs-feedback')!;
const benchmarkCompareEl = document.getElementById('benchmark-compare')!;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmt(value: number, digits = 4): string {
  if (!Number.isFinite(value)) return '—';
  return value.toFixed(digits);
}

function fmtScientific(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return value.toExponential(2);
}

function recompute(state: PresetState): void {
  state.posterior = updatePosterior(state.prior, []);
  state.decision = selectSites(state.candidates, state.posterior, {
    topN: TOP_N,
    potentialWeight: POTENTIAL_WEIGHT,
  });
}

function renderPresets(): void {
  const buttons = payload.presets.map((preset) => {
    const active = preset.presetId === activePresetId ? ' is-active' : '';
    return `<button type="button" class="preset-btn${active}" data-preset-id="${escapeHtml(preset.presetId)}">
      <span class="preset-name">${escapeHtml(preset.name)}</span>
      <span class="preset-meta">${escapeHtml(preset.presetId)} · ${preset.width}×${preset.height} · βfood=${preset.betaFood} · βhide=${preset.betaHide}</span>
    </button>`;
  });
  const customState = states.get(CUSTOM_STATE_ID);
  if (customState) {
    const { preset } = customState;
    const active = activePresetId === CUSTOM_STATE_ID ? ' is-active' : '';
    buttons.push(`<button type="button" class="preset-btn preset-btn-custom${active}" data-preset-id="${CUSTOM_STATE_ID}">
      <span class="preset-name">${escapeHtml(preset.name)} <span class="custom-badge">自定义场景</span></span>
      <span class="preset-meta">自定义场景 · ${preset.width}×${preset.height} · 投喂点 ${preset.foodSources.length} · βfood=${preset.betaFood} · βhide=${preset.betaHide}</span>
    </button>`);
  }
  presetListEl.innerHTML = buttons.join('');
}

function renderLegend(): void {
  const terrainItems = (Object.keys(TERRAIN_LABELS) as TerrainType[])
    .map(
      (terrain) =>
        `<span class="legend-item"><span class="legend-swatch terrain-${terrain}"></span>${TERRAIN_LABELS[terrain]}</span>`,
    )
    .join('');
  legendEl.innerHTML = `${terrainItems}
    <span class="legend-item"><span class="legend-swatch legend-potential"></span>势场强度（越亮越强）</span>
    <span class="legend-item"><span class="legend-food">食</span>投喂点</span>
    <span class="legend-item"><span class="legend-rank">#1</span>Top-N 排名</span>`;
}

function renderGrid(state: PresetState): void {
  const rankById = new Map<string, number>();
  for (const score of state.decision.all) {
    rankById.set(score.siteId, score.rank);
  }
  const foodCount = new Map<string, { count: number; strength: number }>();
  for (const source of state.preset.foodSources) {
    const key = `${source.x},${source.y}`;
    const existing = foodCount.get(key);
    if (existing) {
      existing.count += 1;
      existing.strength += source.strength;
    } else {
      foodCount.set(key, { count: 1, strength: source.strength });
    }
  }

  const dense = state.terrain.width > 40 || state.terrain.height > 40;
  const cellsHtml: string[] = [];
  for (let y = 0; y < state.terrain.height; y += 1) {
    for (let x = 0; x < state.terrain.width; x += 1) {
      const cell = state.terrain.cells[y][x];
      const potentialCell = state.field.grid[y][x];
      const norm = normalizedPotential(state.field, potentialCell.effectivePotential);
      const rank = rankById.get(cell.id) ?? 0;
      const isTop = rank > 0 && rank <= TOP_N;
      const food = foodCount.get(`${x},${y}`);
      const overlayOpacity = Math.min(0.85, 0.04 + 0.72 * norm);
      const classes = [
        'cell',
        `terrain-${cell.terrain}`,
        isTop ? 'is-top' : '',
        rank === 1 ? 'is-top1' : '',
        food ? 'has-food' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const title = `(${x}, ${y}) ${cell.id} · ${TERRAIN_LABELS[cell.terrain]} · 势场=${fmt(potentialCell.effectivePotential)} (归一化 ${fmt(norm)})${isTop ? ` · 排名 #${rank}` : ''}${food ? ` · 投喂点 ×${food.count} 强度=${fmt(food.strength, 2)}` : ''}`;
      if (dense) {
        cellsHtml.push(`<div class="${classes}" data-cell="${cell.id}" title="${escapeHtml(title)}">
          <span class="cell-pot" style="opacity:${overlayOpacity.toFixed(3)}"></span>
          ${food ? `<span class="cell-food" title="投喂点">食</span>` : ''}
          ${isTop ? `<span class="cell-rank">#${rank}</span>` : ''}
        </div>`);
      } else {
        cellsHtml.push(`<div class="${classes}" data-cell="${cell.id}" title="${escapeHtml(title)}">
          <span class="cell-pot" style="opacity:${overlayOpacity.toFixed(3)}"></span>
          <span class="cell-coord">${x},${y}</span>
          ${food ? `<span class="cell-food" title="投喂点">食</span>` : ''}
          ${isTop ? `<span class="cell-rank">#${rank}</span>` : ''}
        </div>`);
      }
    }
  }
  gridEl.classList.toggle('is-dense', dense);
  gridEl.style.gridTemplateColumns = `repeat(${state.terrain.width}, minmax(0, 1fr))`;
  gridEl.style.gridTemplateRows = `repeat(${state.terrain.height}, minmax(0, 1fr))`;
  gridEl.style.aspectRatio = `${state.terrain.width} / ${state.terrain.height}`;
  gridEl.innerHTML = cellsHtml.join('');

  const sourceText =
    state.preset.foodSources.length === 0
      ? '无'
      : state.preset.foodSources
          .map(
            (source, index) =>
              `food_${index} (${source.x},${source.y}) 强度 ${fmt(source.strength, 2)}`,
          )
          .join('；');
  gridFootEl.innerHTML = `<div>投喂点：${escapeHtml(sourceText)}</div>
    <div>最大有效势场：${fmt(state.field.maxEffectivePotential)} · 初始目击点：(${state.preset.initialSighting.x},${state.preset.initialSighting.y}) · 志愿者 ${state.preset.numVolunteers} 人</div>`;
}

function renderTopN(state: PresetState): void {
  const rows = state.decision.topN
    .map((score) => {
      const ci = score.credibleInterval;
      const ciText = ci
        ? `${fmt(ci.lower, 4)} ~ ${fmt(ci.upper, 4)}（${Math.round(ci.level * 100)}%）`
        : '—';
      const topClass = score.rank === 1 ? ' is-top1' : '';
      return `<div class="topn-row${topClass}" data-site="${score.siteId}" data-rank="${score.rank}">
        <div class="topn-rank">#${score.rank}</div>
        <div class="topn-main">
          <div class="topn-title">
            <span class="topn-site">${score.siteId}</span>
            <span class="topn-coords">(${score.x}, ${score.y}) · ${TERRAIN_LABELS[score.terrain]}</span>
          </div>
          <div class="topn-metrics">
            <span>期望 <strong>${fmt(score.expectedValue, 5)}</strong></span>
            <span>方差 <strong>${fmtScientific(score.variance)}</strong></span>
          </div>
          <div class="topn-metrics topn-sub">
            <span>后验均值 ${fmt(score.posteriorMean, 5)}</span>
            <span>势场因子 ×${fmt(score.potentialFactor, 3)}</span>
          </div>
          <div class="topn-metrics topn-sub">
            <span>后验 95% CI ${ciText}</span>
          </div>
        </div>
      </div>`;
    })
    .join('');
  topnListEl.innerHTML = rows;
}

function renderChecks(state: PresetState): void {
  const { posterior } = state;
  const sumMean = posterior.mean.reduce((acc, value) => acc + value, 0);
  const normalizedOk = Math.abs(sumMean - 1) <= 1e-9;
  normSumEl.textContent = sumMean.toFixed(12);
  normStatusEl.textContent = normalizedOk ? '= 1 ✓' : `异常 (${sumMean})`;
  normStatusEl.className = normalizedOk ? 'ok' : 'bad';
  obsTotalEl.textContent = `${state.totalObservations.toFixed(2)}`;
  alphaTotalEl.textContent = posterior.totalAlpha.toFixed(4);

  const priorTotal = state.prior.alpha.reduce((acc, value) => acc + value, 0);
  const priorMean = state.prior.alpha.map((value) => value / priorTotal);
  const maxDiffPrior = posterior.mean.reduce(
    (acc, value, index) => Math.max(acc, Math.abs(value - priorMean[index])),
    0,
  );
  const baseTotal = state.basePrior.alpha.reduce((acc, value) => acc + value, 0);
  const baseMean = state.basePrior.alpha.map((value) => value / baseTotal);
  const maxDiffBase = posterior.mean.reduce(
    (acc, value, index) => Math.max(acc, Math.abs(value - baseMean[index])),
    0,
  );

  if (state.totalObservations === 0) {
    zeroHintEl.innerHTML = `<strong>零观测：后验 = 先验</strong><br />Σα 与先验一致，max |Δ后验均值| = ${fmtScientific(maxDiffPrior)}。当前没有有效观测计数，展示的就是先验期望排序。`;
  } else {
    zeroHintEl.innerHTML = `<strong>提示：零观测时后验恒等于先验</strong>（Dirichlet 共轭 α' = α）。当前累计 ${fmt(state.totalObservations, 2)} 条计数，较初始先验 max |Δ均值| = ${fmtScientific(maxDiffBase)}；较当前先验 max |Δ均值| = ${fmtScientific(maxDiffPrior)}。`;
  }
}

function describeCompiled(compiled: CompiledObservation): string {
  const parts: string[] = [];
  parts.push(`目标=${compiled.target.kind}`);
  if (compiled.target.siteId) parts.push(`site=${compiled.target.siteId}`);
  if (compiled.target.direction) parts.push(`方向=${DIRECTION_LABELS[compiled.target.direction] ?? compiled.target.direction}`);
  if (compiled.target.terrain) parts.push(`地形=${TERRAIN_LABELS[compiled.target.terrain]}`);
  if (compiled.target.label) parts.push(`地点=${compiled.target.label}`);
  parts.push(`数量=${compiled.count === null ? '未确定' : compiled.count}`);
  parts.push(`时间=${TIME_LABELS[compiled.timeWindow] ?? compiled.timeWindow}`);
  if (compiled.negated) parts.push('否定/零观测');
  parts.push(`置信=${fmt(compiled.confidence, 2)}`);
  parts.push(`来源=${compiled.source}`);
  if (compiled.notes.length > 0) parts.push(`notes=${compiled.notes.join(',')}`);
  return parts.join(' · ');
}

function renderLog(state: PresetState): void {
  if (state.logs.length === 0) {
    obsLogEl.innerHTML = '<div class="log-empty">暂无观测。提交后会走 observationCompiler 零 Key 正则降级并做增量后验更新。</div>';
    return;
  }
  obsLogEl.innerHTML = [...state.logs]
    .reverse()
    .map((entry) => {
      const { resolution } = entry;
      let status = '';
      if (resolution.counts.length > 0) {
        status = `已更新：${resolution.counts.length} 个格点计数，总分配 ${fmt(resolution.totalAssigned, 2)}`;
      } else if (resolution.unresolved.length > 0) {
        status = '未解析：数量未确定或无匹配格点，未更新后验';
      } else {
        status = '零观测：不产生计数，后验保持不变';
      }
      return `<div class="log-item">
        <div class="log-text">${escapeHtml(entry.text)}</div>
        <div class="log-meta">${escapeHtml(describeCompiled(entry.compiled))}</div>
        <div class="log-status">${escapeHtml(status)}</div>
      </div>`;
    })
    .join('');
}

function decimalsForTolerance(tolerance: number): number {
  if (tolerance <= 0) return 0;
  return Math.max(0, Math.round(-Math.log10(tolerance * 2)));
}

function formatBenchmarkValue(item: BenchmarkItemComparison, value: number): string {
  if (!Number.isFinite(value)) return '—';
  const digits = decimalsForTolerance(item.tolerance);
  return value.toFixed(digits);
}

function renderBenchmarkComparison(): void {
  const comparison = benchmarkByPreset.get(activePresetId);
  if (!comparison) {
    benchmarkCompareEl.innerHTML = '<div class="benchmark-empty">该预设没有对应的基准数据。</div>';
    return;
  }
  const deterministicItems = comparison.items.filter((item) => item.deterministic);
  const matched = deterministicItems.filter((item) => item.withinTolerance).length;
  const rows = comparison.items
    .map((item) => {
      const statusText = item.deterministic
        ? item.withinTolerance
          ? '一致'
          : '不一致'
        : '运行时参考';
      const statusClass = item.deterministic
        ? item.withinTolerance
          ? 'ok'
          : 'bad'
        : 'ref';
      const errorDigits = Math.max(decimalsForTolerance(item.tolerance) + 1, 2);
      const errorText = Number.isFinite(item.absError)
        ? item.absError.toFixed(errorDigits)
        : '—';
      return `<div class="bench-row">
        <div class="bench-label">${escapeHtml(item.label)}</div>
        <div class="bench-values">
          <span class="bench-alg">算法 ${formatBenchmarkValue(item, item.algorithmValue)}</span>
          <span class="bench-ref">基准 ${formatBenchmarkValue(item, item.benchmarkValue)}</span>
        </div>
        <div class="bench-status ${statusClass}">
          <span>${statusText}</span>
          <span class="bench-error">|Δ|=${errorText}</span>
        </div>
      </div>`;
    })
    .join('');
  benchmarkCompareEl.innerHTML = `<div class="bench-summary">
      确定性指标一致 <strong>${matched}/${deterministicItems.length}</strong>
      ${comparison.allWithinTolerance ? '<span class="ok">全部一致 ✓</span>' : '<span class="bad">存在不一致</span>'}
    </div>${rows}`;
}

function render(): void {
  const state = states.get(activePresetId)!;
  const isCustom = activePresetId === CUSTOM_STATE_ID;
  renderPresets();
  renderLegend();
  const customPrefix = isCustom ? '<span class="custom-badge">自定义场景</span> · ' : '';
  headerMetaEl.innerHTML = `${customPrefix}${escapeHtml(state.preset.name)} · Top-${TOP_N} · 势场权重 w=${POTENTIAL_WEIGHT} · 先验总浓度=${PRIOR_TOTAL_CONCENTRATION}`;
  gridTitleEl.textContent = `${state.terrain.width}×${state.terrain.height} 地形 × 势场 × Top-N 排名`;
  gridEl.setAttribute('aria-label', `${state.terrain.width}×${state.terrain.height} 地形网格`);
  renderGrid(state);
  renderTopN(state);
  renderChecks(state);
  renderBenchmarkComparison();
  renderLog(state);
}

function setObsFeedback(message: string, tone: 'ok' | 'warn' | 'error' | 'info' = 'info'): void {
  obsFeedbackEl.textContent = message;
  obsFeedbackEl.className = `obs-feedback${tone === 'info' ? '' : ` is-${tone}`}`;
}

function setCustomFeedback(message: string, tone: 'ok' | 'warn' | 'error' | 'info' = 'info'): void {
  customFeedbackEl.textContent = message;
  customFeedbackEl.className = `obs-feedback custom-feedback${tone === 'info' ? '' : ` is-${tone}`}`;
}

function resetGridView(): void {
  gridEl.innerHTML = '';
  gridEl.scrollTop = 0;
  gridEl.scrollLeft = 0;
  gridEl.classList.remove('is-dense');
  obsInput.value = '';
  setObsFeedback('');
}

async function importCustomText(text: string): Promise<void> {
  let parsed: ParsedCustomPreset;
  try {
    parsed = parseCustomPresetText(text, {
      simulationConfig: payload.simulationConfig,
      preset: payload.presets[0],
    });
  } catch (error) {
    const message =
      error instanceof CustomPresetValidationError
        ? error.message
        : `导入失败：${error instanceof Error ? error.message : String(error)}`;
    setCustomFeedback(message, 'error');
    return;
  }

  const isLarge = parsed.warnings.length > 0;
  if (isLarge) {
    setCustomFeedback(`${parsed.warnings.join(' ')} 正在重建场景，请稍候…`, 'warn');
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  }

  const start = performance.now();
  let nextState: PresetState;
  try {
    nextState = createState(parsed.preset, parsed.simulationConfig);
  } catch (error) {
    setCustomFeedback(
      `导入失败：${error instanceof Error ? error.message : String(error)}`,
      'error',
    );
    return;
  }

  const previousCustom = states.get(CUSTOM_STATE_ID);
  const previousActive = activePresetId;
  states.set(CUSTOM_STATE_ID, nextState);
  activePresetId = CUSTOM_STATE_ID;
  resetGridView();
  try {
    render();
  } catch (error) {
    if (previousCustom) states.set(CUSTOM_STATE_ID, previousCustom);
    else states.delete(CUSTOM_STATE_ID);
    activePresetId = previousActive;
    render();
    setCustomFeedback(
      `导入失败：${error instanceof Error ? error.message : String(error)}`,
      'error',
    );
    return;
  }

  const elapsedMs = performance.now() - start;
  const cellCount = parsed.preset.width * parsed.preset.height;
  const warningText = isLarge ? ` ${parsed.warnings.join(' ')}` : '';
  setCustomFeedback(
    `导入成功：${parsed.preset.name}（${parsed.preset.width}×${parsed.preset.height}，${cellCount} 格，投喂点 ${parsed.preset.foodSources.length} 个，重建与渲染耗时 ${elapsedMs.toFixed(0)} ms）。${warningText}`,
    isLarge ? 'warn' : 'ok',
  );
}

function selectPreset(presetId: string): void {
  if (!states.has(presetId)) return;
  activePresetId = presetId;
  render();
  setObsFeedback('');
}

async function submitObservation(text: string): Promise<void> {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    setObsFeedback('请输入观测内容后再提交；空输入不会改变后验。', 'warn');
    return;
  }
  const state = states.get(activePresetId)!;
  const compiledList = await compileObservations([trimmed], { apiKey: '' });
  const compiled = compiledList[0];
  const resolution = observationsToCounts(compiledList, state.candidates, {
    width: state.terrain.width,
    height: state.terrain.height,
    foodSources: state.preset.foodSources,
  });
  if (resolution.counts.length > 0) {
    state.prior = applyObservation(state.prior, resolution.counts);
  }
  state.totalObservations += resolution.totalAssigned;
  state.logs.push({ text: trimmed, compiled, resolution });
  recompute(state);
  render();
  if (compiled.notes.includes('negative_count_rejected')) {
    setObsFeedback('检测到负数计数，已拒绝该观测；后验未变化。', 'error');
  } else if (resolution.unresolved.length > 0) {
    setObsFeedback('未解析：数量未确定或无匹配格点，未更新后验。', 'warn');
  } else if (resolution.counts.length > 0) {
    const largeCount =
      compiled.count !== null && compiled.count >= LARGE_COUNT_WARNING_THRESHOLD;
    const summary = `已更新后验：${resolution.counts.length} 个格点计数，总分配 ${fmt(resolution.totalAssigned, 2)}。`;
    setObsFeedback(
      largeCount
        ? `${summary} 注意：观测数量较大（${compiled.count} 只），请确认输入无误。`
        : summary,
      largeCount ? 'warn' : 'ok',
    );
  } else {
    setObsFeedback('零观测：不产生计数，后验保持不变。', 'info');
  }
}

function renderExamples(): void {
  obsExamplesEl.innerHTML =
    '<span class="examples-label">示例：</span>' +
    EXAMPLE_TEXTS.map(
      (text) => `<button type="button" class="example-chip" data-example="${escapeHtml(text)}">${escapeHtml(text)}</button>`,
    ).join('');
}

presetListEl.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement).closest<HTMLElement>('[data-preset-id]');
  if (target?.dataset.presetId) selectPreset(target.dataset.presetId);
});

obsExamplesEl.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement).closest<HTMLElement>('[data-example]');
  if (target?.dataset.example) {
    obsInput.value = target.dataset.example;
    obsInput.focus();
  }
});

obsForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = obsInput.value;
  void submitObservation(text).then(() => {
    obsInput.value = '';
  });
});

obsReset.addEventListener('click', () => {
  const state = states.get(activePresetId)!;
  state.prior = state.basePrior;
  state.totalObservations = 0;
  state.logs = [];
  recompute(state);
  render();
  setObsFeedback('');
});

obsInput.addEventListener('input', () => {
  if (obsFeedbackEl.textContent) setObsFeedback('');
});

customImportBtn.addEventListener('click', () => {
  void importCustomText(customJsonEl.value);
});

customFileEl.addEventListener('change', () => {
  const file = customFileEl.files?.[0];
  if (!file) return;
  void file
    .text()
    .then(async (text) => {
      customJsonEl.value = text;
      await importCustomText(text);
    })
    .catch((error) => {
      setCustomFeedback(
        `读取文件失败：${error instanceof Error ? error.message : String(error)}`,
        'error',
      );
    })
    .finally(() => {
      customFileEl.value = '';
    });
});

renderExamples();
render();
