/// <reference types="vite/client" />
import payloadJson from '../data/paw_bayes_presets_payload.json';
import type { PawBayesPayload } from './types/pawBayes';
import { top3HitRate, POTENTIAL_WEIGHT } from './app/state';
import {
  applyClueInput, applyQuickClue, buildWeChatDispatchText, createDispatchState,
  markCatFound, markTaskEmpty, setVolunteerCount, setWorkbenchMode,
  QUICK_CLUE_CAPSULES, MAX_VOLUNTEER_COUNT, type WorkbenchMode, type DispatchState,
} from './domain/dispatchController';
import { taskLocation, taskCode, gridLabel, siteTitle, taskRoute } from './domain/dispatchController';
import { Sfx } from './audio/sfx';
const audio = new Sfx();
import {
  CustomPresetValidationError,
  parseCustomPresetText,
  type ParsedCustomPreset,
} from './core/customPreset';
import { OnboardingTour } from './app/tour';
import { CAMPUS_SLICE_META } from './scene/campusSliceData';
import { buildDemoRacePlan, DEMO_RACE_PRESET_ID, countCompletions, type RacePlan } from './race/raceSim';
import './styles.css';

const payload = payloadJson as unknown as PawBayesPayload;
const presetNames = ['校园综合', '雨夜灌木', '食堂周边'];
const CUSTOM_ID = 'custom';
/** 自定义网格超过该格数时不在 3D 视图重建瓦片，只更新模型与分兵/透视面板。 */
const CUSTOM_SCENE_CELL_LIMIT = 400;
let customParsed: ParsedCustomPreset | null = null;
const pinTexts = { sight: '看到一只', feed: '投喂点', meow: '刚听到叫声' };
type PinKind = keyof typeof pinTexts;
const lifecycle = new AbortController();
const { signal } = lifecycle;
const $ = (id: string) => document.getElementById(id)!;
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[ch]!));
/** 补偿求和：大网格（如 200×200）逐项相加的浮点误差会放大，Kahan 求和保持归一化显示稳定。 */
const sumValues = (values: readonly number[]) => {
  let sum = 0;
  let compensation = 0;
  for (const value of values) {
    const adjusted = value - compensation;
    const next = sum + adjusted;
    compensation = next - sum - adjusted;
    sum = next;
  }
  return sum;
};
const canvas = $('scene-canvas') as HTMLCanvasElement;
const input = $('nlp-input') as HTMLInputElement;
const area = $('area');
const { source, sliceMeters, metersPerCell } = CAMPUS_SLICE_META;
function renderSceneMeta(): void {
  const terrain = dispatch.kernel.terrain;
  $('map-credits').textContent = dispatch.presetId === CUSTOM_ID
    ? `自定义场景 · ${dispatch.presetName} · ${terrain.width}×${terrain.height} · 投喂点 ${dispatch.kernel.preset.foodSources.length} 个`
    : `© ${source} · ${sliceMeters} m 切片 · 每格 ${metersPerCell} m`;
}

function newSession(presetId: string, volunteerCount?: number) {
  const next = presetId === CUSTOM_ID && customParsed
    ? createDispatchState({
        preset: customParsed.preset,
        simulationConfig: customParsed.simulationConfig,
        volunteerCount,
      })
    : createDispatchState({ presetId, volunteerCount });
  if (presetId === CUSTOM_ID) next.presetId = CUSTOM_ID;
  return { dispatch: next, changes: [] as string[], sighting: '', hasRealClue: false };
}
let session = newSession(payload.presets[0].presetId);
let dispatch = session.dispatch;
const sessions = new Map([[dispatch.presetId, session]]);
let activePin: PinKind | null = null;
let follow = false;
let lastMode: WorkbenchMode = 'command';
let toastTimer = 0;
function toast(message = ''): void {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = !message;
  if (message) toastTimer = window.setTimeout(() => $('toast').hidden = true, 2800);
}

interface SceneHandle {
  dispose(): void;
  resize(area: DOMRect): void;
  setModes(modes: { radar?: boolean; xray?: boolean; follow?: boolean }): void;
  hover(slot: number): void;
  setState(dispatch: DispatchState, animate?: boolean): void;
  spawnRipple(x: number, y: number, color?: number, growth?: number, duration?: number): void;
  triggerFoundRipple(x: number, y: number): void;
  pickCell(clientX: number, clientY: number): { x: number; y: number } | null;
  projectCell(x: number, y: number): { x: number; y: number };
  resetRace(): void;
  startRace(plan: RacePlan): void;
  setRaceTime(time: number, finished: boolean): void;
  getDebugStats(): { geometries: number; textures: number; calls: number; triangles: number };
}

/** WebGL 不可用时的空场景：保留列表、任务卡、回报与赛跑计时等非 3D 能力。 */
function createFallbackScene(): SceneHandle {
  return {
    dispose() {},
    resize() {},
    setModes() {},
    hover() {},
    setState() {},
    spawnRipple() {},
    triggerFoundRipple() {},
    pickCell: () => null,
    projectCell: () => ({ x: 0, y: 0 }),
    resetRace() {},
    startRace() {},
    setRaceTime() {},
    getDebugStats: () => ({ geometries: 0, textures: 0, calls: 0, triangles: 0 }),
  };
}

type CampusSceneModule = typeof import('./scene/CampusScene');
let SceneCtor: CampusSceneModule['CampusScene'] | null = null;
let sceneAvailable = false;
let sceneFallbackReason = '';
let scene: SceneHandle = createFallbackScene();

function describeSceneError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return /webgl/i.test(message) ? '当前环境不支持 WebGL' : `3D 初始化失败：${message}`;
}

try {
  const { CampusScene } = await import('./scene/CampusScene');
  SceneCtor = CampusScene;
  try {
    scene = new CampusScene(canvas, dispatch.kernel.terrain, dispatch.kernel.field, (x, y) => {
      if (dispatch.mode !== 'race') dropPin(activePin ?? 'sight', x, y);
    });
    sceneAvailable = true;
  } catch (error) {
    sceneFallbackReason = describeSceneError(error);
    scene = createFallbackScene();
  }
} catch (error) {
  sceneFallbackReason = describeSceneError(error);
  scene = createFallbackScene();
}
let sceneSignature = sceneAvailable ? 'builtin' : 'unavailable';
let sceneInSync = sceneAvailable;
function currentTerrainSignature(): string {
  if (dispatch.presetId !== CUSTOM_ID) return 'builtin';
  const { width, height, flatCells } = dispatch.kernel.terrain;
  const layout = width * height <= CUSTOM_SCENE_CELL_LIMIT ? flatCells.map(cell => cell.terrain).join(',') : 'large';
  return `custom:${width}x${height}:${layout}`;
}
function ensureSceneForCurrent(): void {
  if (!sceneAvailable || !SceneCtor) {
    sceneInSync = false;
    return;
  }
  const signature = currentTerrainSignature();
  if (signature === sceneSignature) {
    sceneInSync = true;
    return;
  }
  const isCustom = dispatch.presetId === CUSTOM_ID;
  const terrain = dispatch.kernel.terrain;
  if (isCustom && terrain.width * terrain.height > CUSTOM_SCENE_CELL_LIMIT) {
    sceneInSync = false;
    return;
  }
  scene.dispose();
  try {
    scene = new SceneCtor(
      canvas,
      terrain,
      dispatch.kernel.field,
      (x, y) => { if (dispatch.mode !== 'race') dropPin(activePin ?? 'sight', x, y); },
      !isCustom,
    );
  } catch (error) {
    sceneFallbackReason = describeSceneError(error);
    sceneAvailable = false;
    scene = createFallbackScene();
    sceneInSync = false;
    return;
  }
  sceneSignature = signature;
  sceneInSync = true;
  resize();
  scene.setModes({ follow });
}
const resize = () => scene.resize(area.getBoundingClientRect());
let resizeRaf = 0;
const scheduleResize = () => {
  if (resizeRaf) return;
  resizeRaf = requestAnimationFrame(() => {
    resizeRaf = 0;
    resize();
  });
};
const observer = new ResizeObserver(scheduleResize);
observer.observe(area);
window.addEventListener('resize', scheduleResize, { signal });
function collapse(closed: boolean): void {
  const drawer = $('drawer');
  const collapsed = $('app').classList.contains('collapsed');
  if (drawer.hidden === closed && collapsed === closed) return;
  drawer.hidden = closed;
  $('drawer-toggle').textContent = closed ? '展开面板' : '收起面板';
  $('drawer-toggle').setAttribute('aria-expanded', String(!closed));
  $('app').classList.toggle('collapsed', closed);
  resize();
}

function renderFlowState(): void {
  const hint = $('flow-hint');
  const hasRealClue = session.hasRealClue;
  $('task-list').dataset.clueState = hasRealClue ? 'live' : 'example';
  hint.dataset.state = hasRealClue ? 'live' : 'example';
  if (dispatch.found) {
    hint.innerHTML = '<span class="state-badge is-live">实际线索</span> 本次行动已结束，可点「开始新行动」重新开始。';
  } else if (hasRealClue) {
    hint.innerHTML = '<span class="state-badge is-live">实际线索</span> 任务卡已按你提供的线索与空搜记录更新，继续按卡搜寻并回报。';
  } else {
    hint.innerHTML = '<span class="state-badge is-example">预设示例</span> 还没有你提供的线索：请先点地图左上角「先标记最后目击点」，或展开「快速开局」把「最后目击点」图钉拖到地图上，再按卡搜寻与回报；当前任务卡只是示例。';
  }
}

function renderFallbackPanel(): void {
  const panel = $('fallback-panel');
  if (sceneAvailable) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  $('compat-notice').textContent =
    `当前设备或浏览器无法创建 3D/WebGL 场景（${sceneFallbackReason || 'WebGL 不可用'}），已自动切换为列表模式。` +
    '区域列表、分兵任务卡与 X-Ray 透视仍可正常使用，可按「看区域 → 分任务 → 回报」完成搜寻。';
  const { kernel, cards, found } = dispatch;
  const taskBySite = new Map(cards.map(card => [card.siteId, card]));
  $('fallback-area-list').innerHTML = kernel.decision.topN.map(score => {
    const { x, y, posteriorMean: mean, rank, siteId } = score;
    const { lower, upper } = score.credibleInterval ?? { lower: mean, upper: mean };
    const card = found ? undefined : taskBySite.get(siteId);
    return `<li class="fallback-area${card ? ' is-task' : ''}${kernel.excluded.has(siteId) ? ' is-cleared' : ''}" data-site="${siteId}">
      <span class="rank">${rank}</span>
      <span class="place">${escapeHtml(siteTitle(kernel, x, y))}<small>${gridLabel(x, y)} · 均值 ${percent(mean)} · 95% 范围 ${percent(lower)} – ${percent(upper)}</small></span>
      ${card ? `<span class="slot-tag">${card.volunteerLabel}</span>` : ''}
    </li>`;
  }).join('');
}

function renderTasks(): void {
  const { cards, found, round, excludedZones, volunteerCount, presetId, kernel } = dispatch;
  const index = payload.presets.findIndex(p => p.presetId === presetId);
  const isCustom = presetId === CUSTOM_ID;
  const label = isCustom
    ? `自定义场景 · ${dispatch.presetName} · ${kernel.terrain.width}×${kernel.terrain.height}`
    : presetNames[index];
  $('preset-summary').textContent = `${label} · ${volunteerCount} 人`;
  const customButton = customParsed
    ? `<button class="preset-btn preset-btn-custom${isCustom ? ' is-active' : ''}" data-preset-id="${CUSTOM_ID}" aria-pressed="${isCustom}">自定义场景 · ${escapeHtml(customParsed.preset.name)}</button>`
    : '';
  $('preset-list').innerHTML = payload.presets.map((preset, i) =>
    `<button class="preset-btn${index === i ? ' is-active' : ''}" data-preset-id="${preset.presetId}" aria-pressed="${index === i}">${presetNames[i]}</button>`).join('') + customButton;
  $('people').innerHTML = '志愿者' + Array.from({length: MAX_VOLUNTEER_COUNT}, (_, i) =>
    `<button data-count="${i+1}" aria-pressed="${volunteerCount === i+1}" ${found ? 'disabled' : ''}>${i+1}</button>`).join('');
  $('status-pill-text').textContent = `v${dispatch.version} · 第 ${round} 轮 · 空搜 ${excludedZones.length} 次`;
  $('copy-dispatch').textContent = found ? '复制群聊收队通知' : '复制群聊分兵指令';
  if (found) {
    $('task-list').innerHTML = `<article class="success"><h2>找到猫了！</h2><p>${found.slotIndex}号位 · ${taskCode(found)} · ${taskLocation(found)}</p>
      <p>第 ${found.rounds} 轮 · 累计任务估时 ${found.elapsedMinutes} 分钟 · 空搜 ${found.excludedCount} 次</p>
      <button id="restart">开始新行动</button></article>`;
    return;
  }
  $('task-list').innerHTML = cards.map(c => `<article class="task" data-slot="${c.slotIndex}" data-site="${c.siteId}">
    <h3><span class="slot">${c.volunteerLabel}</span> 去${c.landmarkTitle} <strong>${gridLabel(c.col,c.row)}</strong></h3>
    <div class="meta"><b>${taskCode(c)}</b><span class="badge" title="95% 估计区间宽度 ${(c.ciWidth * 100).toFixed(2)} 个百分点；仅描述估计不确定性，不表示该点有猫概率高低">${c.confidenceBadge}</span>${isCustom ? '' : `<span>${c.terrainTag}</span>`}<span>${isCustom ? '按格号定位' : `中心步行约 ${c.walkMinutesFromCenter} 分钟`}</span></div>
    ${c.previous ? `<small class="from">上次未见：${c.previous}</small>` : ''}
    <p>${c.searchTip}</p>
    <div class="row"><button data-empty="${c.slotIndex}">已搜过没猫（换下一处）</button><button data-found="${c.slotIndex}">找到猫了</button></div>
  </article>`).join('') || '<p>本轮已全部搜过，仍有漏检可能。可补充新目击，或重新分兵复查。</p><button id="restart">开始新行动</button>';
}

const percent = (x: number) => `${(x * 100).toFixed(2)}%`;
interface XrayRenderCache {
  prior: unknown;
  basePrior: unknown;
  posterior: unknown;
  decision: unknown;
  presetId: string;
  changesRef: readonly string[];
  changesLength: number;
}
let xrayCache: XrayRenderCache | null = null;
function renderXray(): void {
  const kernel = dispatch.kernel;
  const { decision, posterior, basePrior, preset, totalObservations, prior } = kernel;
  const cached =
    xrayCache !== null &&
    xrayCache.prior === prior &&
    xrayCache.basePrior === basePrior &&
    xrayCache.posterior === posterior &&
    xrayCache.decision === decision &&
    xrayCache.presetId === preset.presetId &&
    xrayCache.changesRef === session.changes &&
    xrayCache.changesLength === session.changes.length;
  // 排序结果由内核 decision 缓存；后验/排除集/变更记录未变时直接复用已渲染的 DOM，
  // 反复开关 X-Ray 不再重算统计与重写 10 行列表。
  if (cached && $('xray-top10').childElementCount > 0) return;
  const scale = Math.max(...decision.topN.map(s => s.credibleInterval?.upper ?? s.posteriorMean), 1e-9);
  $('xray-top10').innerHTML = decision.topN.map(score => {
    const { x, y, posteriorMean: mean, rank, siteId } = score;
    const { lower, upper } = score.credibleInterval ?? { lower: mean, upper: mean };
    const interval = `${percent(lower)} – ${percent(upper)}`;
    return `<div class="xray-row" data-site="${siteId}"><span>${rank}</span><span title="${escapeHtml(siteTitle(kernel,x,y))}">${escapeHtml(siteTitle(kernel,x,y))}<small>${gridLabel(x,y)} · ${interval}</small></span>
      <b>${percent(mean)}</b><span class="ci" title="${interval}" aria-label="95% CI ${interval}">
      <i style="left:${percent(lower / scale)};width:${percent((upper-lower) / scale)}"></i><em style="left:${percent(mean / scale)}"></em></span></div>`;
  }).join('');
  const priorTotal = basePrior.alpha.reduce((a,b) => a+b, 0);
  const activePrior = kernel.prior.alpha;
  const activePriorTotal = activePrior.reduce((a, b) => a + b, 0);
  const priorMean = activePrior.map(alpha => alpha / activePriorTotal);
  const maxDelta = Math.max(...posterior.mean.map((value, i) => Math.abs(value - (priorMean[i] ?? 0))));
  const meanSum = sumValues(posterior.mean);
  const normalizedOk = Math.abs(meanSum - 1) <= 1e-9;
  const zeroHint = totalObservations === 0
    ? `零观测：后验 = 先验 · max |Δ后验均值| = ${maxDelta < 1e-12 ? '0.00e+0' : maxDelta.toExponential(2)}`
    : `当前累计 ${totalObservations.toFixed(2)} 条计数`;
  $('model-status').innerHTML = `<div>Σα 先验 ${priorTotal.toFixed(2)} → 后验 ${posterior.totalAlpha.toFixed(2)} · 观测 ${totalObservations.toFixed(2)}</div>
    <div class="norm-row"><span>Σ 后验均值</span><strong id="norm-sum">${meanSum.toFixed(12)}</strong><strong id="norm-status" class="${normalizedOk ? 'ok' : 'bad'}">${normalizedOk ? '= 1 ✓' : '≠ 1'}</strong></div>
    <div id="zero-hint">${zeroHint}</div>
    <div>势场权重 ${POTENTIAL_WEIGHT} · βfood ${preset.betaFood} / βhide ${preset.betaHide}</div>
    <div>前三格模型估计概率质量 ${percent(top3HitRate(kernel))}，不是实测找到率。空搜按启发式暂时降权。</div>
    <div class="changes">${session.changes.slice().reverse().join('<br>') || '尚无线索更新'}</div>`;
  xrayCache = {
    prior,
    basePrior,
    posterior,
    decision,
    presetId: preset.presetId,
    changesRef: session.changes,
    changesLength: session.changes.length,
  };
}

function recordChange(before: number[], action: string): void {
  const { posteriorAlpha, labels } = dispatch.kernel.posterior;
  const delta = (i: number) => Math.abs(posteriorAlpha[i] - before[i]);
  const i = posteriorAlpha.reduce((max, _, j) => delta(j) > delta(max) ? j : max, 0);
  session.changes.push(`${action} · ${labels[i]} α ${before[i].toFixed(4)} → ${posteriorAlpha[i].toFixed(4)}`);
}

function refresh(animate = true): void {
  const { mode, found } = dispatch;
  document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.mode === mode));
  });
  $('command').hidden = mode !== 'command';
  $('race-hud').hidden = mode !== 'race';
  $('xray-drawer').hidden = mode !== 'xray';
  $('xray-drawer').classList.toggle('is-open', mode === 'xray');
  document.querySelectorAll<HTMLInputElement>('footer input, footer button, .pin-btn').forEach(btn => btn.disabled = !!found);
  if (mode === 'command') { renderTasks(); renderFlowState(); }
  if (mode === 'xray') renderXray();
  if (mode === 'race') {
    const demoPreset = payload.presets.find(p => p.presetId === DEMO_RACE_PRESET_ID) ?? payload.presets[0];
    $('race-info').textContent = `${demoPreset.name} · 每队 ${demoPreset.numVolunteers} 人。单局固定演示只展示调度与发现机制，不代表真实找回速度或平均表现；固定种子和线索，与实战分兵无关。猫按同一后验采样、沿相近势场移动，两队独立抽样判定发现。超时不换算提速倍数。`;
    $('benchmark-reference').textContent = payloadJson.verifiedBenchmarks.map(b => `${b.name} ${b.base_3h_rate_pct}% / ${b.ours_3h_rate_pct}%`).join('；');
  }
  ensureSceneForCurrent();
  canvas.hidden = !sceneInSync;
  $('map-off').hidden = sceneInSync || !sceneAvailable;
  $('map-note').hidden = !sceneInSync;
  $('flow-hint').hidden = mode !== 'command' || !sceneInSync;
  $('map-title').textContent = mode === 'race' ? '单局固定演示 · 仅展示机制' : found ? '行动结束' : mode === 'xray' ? '模型热区 · 暖色代表较高估计值' :
    session.sighting ? `最后目击点 · ${session.sighting}` :
    session.hasRealClue ? '补充最后目击点（可选）' : '先标记最后目击点 · 当前为预设示例';
  $('map-title').hidden = !!found;
  $('map-title').toggleAttribute('disabled', mode !== 'command');
  for (const btn of document.querySelectorAll<HTMLButtonElement>('.pin-btn, #camera-toggle')) btn.disabled = !sceneInSync || !!found;
  document.querySelector<HTMLButtonElement>('[data-mode="race"]')!.disabled = dispatch.presetId === CUSTOM_ID;
  renderFallbackPanel();
  renderSceneMeta();
  if (sceneInSync) scene.setState(dispatch, animate);
}

function setPin(kind: PinKind | null): void {
  activePin = kind;
  document.querySelectorAll<HTMLButtonElement>('[data-pin]').forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.pin === kind)));
  toast(kind ? '请点击校园地图落点，按 Esc 取消' : '');
}

function changeMode(mode: WorkbenchMode): void {
  if (mode !== dispatch.mode) {
    if (dispatch.mode === 'race') resetRace();
    if (mode === 'xray') lastMode = dispatch.mode;
    setPin(null);
    setWorkbenchMode(dispatch, mode);
    refresh(false);
  }
  collapse(false);
}
function setXray(open: boolean): void {
  if (open !== (dispatch.mode === 'xray')) changeMode(open ? 'xray' : lastMode);
}
function setFollow(value: boolean): void {
  follow = value;
  scene.setModes({ follow });
  $('camera-toggle').textContent = follow ? '俯瞰' : '跟拍';
  $('camera-toggle').setAttribute('aria-pressed', String(follow));
}
function selectPreset(id: string, restart = false): void {
  if (id === CUSTOM_ID && !customParsed) return;
  if (id !== CUSTOM_ID && !payload.presets.some(p => p.presetId === id)) return;
  resetRace();
  setPin(null);
  session = (!restart && sessions.get(id)) || newSession(id, dispatch.volunteerCount);
  sessions.set(id, session);
  dispatch = setWorkbenchMode(session.dispatch, dispatch.mode);
  refresh();
}

function ingest(text: string, quick = false, pin?: PinKind): void {
  if (dispatch.found) return toast('本次行动已结束');
  if (pin === 'feed') {
    input.value = text.split(' ')[0] + ' 投喂点';
    input.focus();
    return toast('已填入投喂点，请补充实际观察再发送，不会自动增加目击。');
  }
  if (!text.trim()) return toast('请输入地点和线索');
  const before = dispatch.kernel.posterior.posteriorAlpha;
  const feedback = quick ? applyQuickClue(dispatch, text) : applyClueInput(dispatch, text.trim().replaceAll('听见叫声', '听到叫声'));
  if (!feedback.accepted) {
    if (feedback.compiled.notes.includes('negative_count_rejected')) return toast('负数计数已拒绝，请填写非负的猫数量');
    if (feedback.compiled.negated) return toast('零观测：后验保持不变，没有产生计数');
    return toast('未解析：请补充地点和看到的数量或听到的声音');
  }
  if (raceState !== 'idle') resetRace();
  session.hasRealClue = true;
  const matched = new Set(feedback.counts.map(c => c.label));
  const target = dispatch.kernel.decision.all.find(score => matched.has(score.siteId));
  if (target) {
    const { x, y } = target;
    if (pin === 'sight') session.sighting = `${siteTitle(dispatch.kernel,x,y)} · ${gridLabel(x,y)}`;
    if (sceneInSync) scene.spawnRipple(x, y, pin === 'meow' ? 0x7ff0e2 : 0xffb07a, 5.2, 1.1);
  }
  recordChange(before, feedback.environment ? '环境偏好（非目击）' : `第 ${dispatch.round} 轮线索`);
  audio.pinDrop();
  refresh();
  if (feedback.environment) return toast(`${feedback.text} · 未新增目击${dispatch.locked ? '，在途不变' : ''}`);
  if (dispatch.locked) return toast('已收到线索，在途任务不变，下一次分配时生效');
  toast(pin === 'sight' ? `已标记最后目击点 · ${session.sighting}`
    : feedback.totalAssigned >= 1000 ? `观测数量较大（${feedback.totalAssigned} 只），已按输入受理并更新分兵`
    : '已收到线索，分兵任务已更新');
}
function dropPin(kind: PinKind, x: number, y: number): void {
  if (!sceneInSync || dispatch.mode === 'race') return;
  setPin(null);
  ingest(`cell_${x}_${y} ${pinTexts[kind]}`, false, kind);
}
function clearTask(slot: number): void {
  const card = dispatch.cards.find(c => c.slotIndex === slot);
  if (!card || dispatch.found) return;
  if (raceState !== 'idle') resetRace();
  const before = dispatch.kernel.posterior.posteriorAlpha;
  markTaskEmpty(dispatch, slot);
  recordChange(before, `${slot}号位空搜`);
  if (sceneInSync) scene.spawnRipple(card.col, card.row, 0x9ee7ea, 4);
  audio.flip();
  refresh();
  const next = dispatch.cards.find(c => c.slotIndex === slot);
  const element = $('task-list').querySelector<HTMLElement>(`[data-slot="${slot}"]`);
  element?.classList.add('changed');
  element?.scrollIntoView({ block: 'nearest' });
  toast(`${slot}号位 · ${next ? `${taskRoute(next)}（${taskCode(next)}）` : `${taskLocation(card)} 未见，暂无新任务`}。空搜暂降优先级，可复查。`);
}
function foundTask(slot: number): void {
  markCatFound(dispatch, slot);
  const { col, row } = dispatch.found!;
  audio.found();
  if (sceneInSync) scene.triggerFoundRipple(col, row);
  refresh();
}
async function copyDispatch(): Promise<void> {
  const current = dispatch;
  const { version, found } = current;
  try {
    await navigator.clipboard.writeText(buildWeChatDispatchText(current));
    if (signal.aborted) return;
    if (current !== dispatch || version !== current.version) return toast('分兵已变化，请重新复制最新指令');
    current.locked = true;
    audio.confirm();
    toast(`已复制 v${version} ${found ? '收队通知' : '分兵指令，未反馈号位保持原任务'}`);
  } catch {
    if (!signal.aborted) toast('复制失败，请允许浏览器访问剪贴板后重试');
  }
}

type RaceState = 'idle' | 'running' | 'paused' | 'finished';
let raceState: RaceState = 'idle';
let racePlan: RacePlan | null = null;
let raceElapsed = 0;
let raceSpeed: 1 | 2 = 2;
let raceLastTs = 0;
let raceRaf = 0;
const RACE_PLAYBACK_SECONDS = 20;
function updateHud(): void {
  for (const team of ['blind', 'bayes'] as const) {
    const schedule = racePlan?.[team];
    const time = racePlan && raceState === 'finished' ? racePlan[`${team}Time`] : raceElapsed;
    $(`hud-${team}-time`).textContent = time.toFixed(1);
    $(`hud-${team}-cells`).textContent = String(schedule ? countCompletions(schedule.completionTimes, time) : 0);
  }
}
function resetRace(): void {
  cancelAnimationFrame(raceRaf);
  raceState = 'idle';
  racePlan = null;
  raceElapsed = 0;
  scene.resetRace();
  $('scorecard').hidden = true;
  $('race-main-btn').textContent = '启动双队赛跑';
  updateHud();
}
function tick(now: number): void {
  if (raceState !== 'running' || !racePlan) return;
  const plan = racePlan;
  const end = Math.min(plan.bayesTime, plan.blindTime);
  const dt = Math.max(0, now - raceLastTs) / 1000;
  raceLastTs = Math.max(now, raceLastTs);
  raceElapsed = Math.min(end, raceElapsed + dt * raceSpeed * end / RACE_PLAYBACK_SECONDS);
  const done = raceElapsed >= end;
  scene.setRaceTime(raceElapsed, done);
  if (done) {
    raceState = 'finished';
    const result = (team: 'bayes' | 'blind') => {
      const time = plan[team].foundTime;
      return `${team === 'bayes' ? 'PawBayes' : '盲搜队'} ${time === null ? `${plan.horizonMin} 分钟超时未找到` : `${time.toFixed(1)} 分钟找到`}`;
    };
    $('score-title').textContent = plan.winner === 'none' ? '双方均超时未找到' : `${plan.winner === 'bayes' ? 'PawBayes' : '盲搜队'} 先找到橘猫`;
    $('score-sub').textContent = `单局固定演示 · 仅展示机制，不是平均耗时，不代表真实找回速度或平均表现\n${result('bayes')}\n${result('blind')}`;
    $('scorecard').hidden = false;
    $('race-main-btn').textContent = '再来一局';
  }
  updateHud();
}
function raceLoop(now: number): void {
  tick(now);
  if (raceState === 'running') raceRaf = requestAnimationFrame(raceLoop);
}
function resumeRace(): void {
  if (raceState !== 'paused') return;
  raceState = 'running';
  raceLastTs = performance.now();
  $('race-main-btn').textContent = '暂停赛跑';
  raceRaf = requestAnimationFrame(raceLoop);
}
function pauseRace(): void {
  if (raceState !== 'running') return;
  cancelAnimationFrame(raceRaf);
  tick(performance.now());
  if (raceState !== 'running') return;
  raceState = 'paused';
  $('race-main-btn').textContent = '继续赛跑';
}
function startRace(): void {
  changeMode('race');
  resetRace();
  racePlan = buildDemoRacePlan(payload);
  scene.startRace(racePlan);
  raceState = 'paused';
  resumeRace();
}
function setSpeed(speed: 1 | 2): void {
  tick(performance.now());
  raceSpeed = speed;
  $('speed-btn').textContent = `${speed}× 速度`;
}

function setCustomFeedback(message: string, tone: 'ok' | 'warn' | 'error' | 'info' = 'info'): void {
  const feedbackEl = $('custom-feedback');
  feedbackEl.textContent = message;
  feedbackEl.className = `obs-feedback custom-feedback${tone === 'info' ? '' : ` is-${tone}`}`;
}

async function importCustomText(text: string): Promise<void> {
  let parsed: ParsedCustomPreset;
  try {
    parsed = parseCustomPresetText(text, {
      simulationConfig: payload.simulationConfig,
      preset: payload.presets[0],
    });
  } catch (error) {
    setCustomFeedback(
      error instanceof CustomPresetValidationError
        ? error.message
        : `导入失败：${error instanceof Error ? error.message : String(error)}`,
      'error',
    );
    return;
  }

  const isLarge = parsed.warnings.length > 0;
  if (isLarge) {
    setCustomFeedback(`${parsed.warnings.join(' ')} 正在重建场景，请稍候…`, 'warn');
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  }

  const start = performance.now();
  let nextDispatch: ReturnType<typeof createDispatchState>;
  try {
    nextDispatch = createDispatchState({
      preset: parsed.preset,
      simulationConfig: parsed.simulationConfig,
      volunteerCount: dispatch.volunteerCount,
    });
    nextDispatch.presetId = CUSTOM_ID;
  } catch (error) {
    setCustomFeedback(`导入失败：${error instanceof Error ? error.message : String(error)}`, 'error');
    return;
  }

  const previousCustom = customParsed;
  const previousSession = sessions.get(CUSTOM_ID);
  const previousDispatch = dispatch;
  const previousActiveSession = session;
  const previousMode = dispatch.mode;
  try {
    customParsed = parsed;
    resetRace();
    setPin(null);
    session = { dispatch: nextDispatch, changes: [], sighting: '', hasRealClue: false };
    sessions.set(CUSTOM_ID, session);
    dispatch = setWorkbenchMode(session.dispatch, previousMode);
    refresh();
  } catch (error) {
    customParsed = previousCustom;
    if (previousSession) sessions.set(CUSTOM_ID, previousSession);
    else sessions.delete(CUSTOM_ID);
    dispatch = previousDispatch;
    session = previousActiveSession;
    refresh();
    setCustomFeedback(`导入失败：${error instanceof Error ? error.message : String(error)}`, 'error');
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

const customFileEl = $('custom-file') as HTMLInputElement;
const customJsonEl = $('custom-json') as HTMLTextAreaElement;
$('custom-import').addEventListener('click', () => {
  void importCustomText(customJsonEl.value);
}, { signal });
customFileEl.addEventListener('change', () => {
  const file = customFileEl.files?.[0];
  if (!file) return;
  void file
    .text()
    .then(async text => {
      customJsonEl.value = text;
      await importCustomText(text);
    })
    .catch(error => {
      setCustomFeedback(
        `读取文件失败：${error instanceof Error ? error.message : String(error)}`,
        'error',
      );
    })
    .finally(() => {
      customFileEl.value = '';
    });
}, { signal });

const tour = new OnboardingTour({
  getTarget: step => {
    if (step === 1) return $('area');
    if (step === 2) return document.querySelector<HTMLElement>('#task-list .task');
    return document.querySelector<HTMLElement>('#task-list .task [data-empty]');
  },
  onOpen: () => {
    if (dispatch.mode !== 'command') changeMode('command');
    collapse(false);
  },
  onClose: () => {
    canvas.focus({ preventScroll: true });
  },
});

const chipLabels = ['刚下雨', '食堂刚关门', '听见叫声', '目击影子'];
$('nlp-chips').innerHTML = QUICK_CLUE_CAPSULES.map((c, i) => `<button class="nlp-chip" data-clue="${c.id}" title="${c.text}">${chipLabels[i]}</button>`).join('');
$('nlp-form').addEventListener('submit', event => {
  event.preventDefault();
  ingest(input.value);
  input.value = '';
}, { signal });

const actions: Record<string, () => void> = {
  'map-title': () => setPin('sight'),
  'sound-toggle': () => {
    audio.setEnabled(!audio.enabled);
    $('sound-toggle').setAttribute('aria-pressed', String(audio.enabled));
    audio.confirm();
  },
  'music-toggle': () => {
    const on = $('music-toggle').getAttribute('aria-pressed') !== 'true';
    audio.music(on);
    $('music-toggle').setAttribute('aria-pressed', String(on));
  },
  'drawer-toggle': () => collapse(!$('drawer').hidden),
  'xray-close': () => setXray(false),
  'camera-toggle': () => setFollow(!follow),
  'copy-dispatch': copyDispatch,
  restart: () => selectPreset(dispatch.presetId, true),
  'race-main-btn': () => raceState === 'running' ? pauseRace() : raceState === 'paused' ? resumeRace() : startRace(),
  'race-reset-btn': resetRace,
  'speed-btn': () => setSpeed(raceSpeed === 2 ? 1 : 2),
  'score-again': startRace,
  'score-close': () => $('scorecard').hidden = true,
  'tour-help': () => tour.open(),
  'tour-demo': () => tour.open({ demo: true }),
};
$('app').addEventListener('click', event => {
  const button = (event.target as HTMLElement).closest('button');
  if (!button) return;
  const { mode, presetId, count, clue, empty, found } = button.dataset;
  if (mode) { audio.confirm(); changeMode(mode as WorkbenchMode); }
  else if (presetId) selectPreset(presetId);
  else if (count) {
    setVolunteerCount(dispatch, Number(count));
    refresh();
  } else if (clue === 'dorm_shadow' || clue === 'shrub_meow') {
    input.value = QUICK_CLUE_CAPSULES.find(c => c.id === clue)!.text;
    input.focus();
    toast('请核对实际地点和线索，确认后再发送');
  } else if (clue) ingest(clue, true);
  else if (empty && event.detail < 2) clearTask(Number(empty));
  else if (found) foundTask(Number(found));
  else actions[button.id]?.();
}, { signal });
for (const eventName of ['pointerover', 'focusin']) {
  $('task-list').addEventListener(eventName, event => {
    const card = (event.target as HTMLElement).closest<HTMLElement>('[data-slot]');
    scene.hover(Number(card?.dataset.slot ?? 0));
  }, { signal });
}
for (const eventName of ['pointerleave', 'focusout']) {
  $('task-list').addEventListener(eventName, () => scene.hover(0), { signal });
}
for (const btn of document.querySelectorAll<HTMLButtonElement>('.pin-btn')) {
  const kind = btn.dataset.pin as PinKind;
  let dragged = false;
  btn.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    dragged = false;
    btn.setPointerCapture(event.pointerId);
  }, { signal });
  btn.addEventListener('pointerup', event => {
    if (!btn.hasPointerCapture(event.pointerId) || document.elementFromPoint(event.clientX, event.clientY) === btn) return;
    dragged = true;
    const cell = scene.pickCell(event.clientX, event.clientY);
    if (cell) dropPin(kind, cell.x, cell.y);
    else toast('请将图钉拖到校园地图上');
  }, { signal });
  btn.addEventListener('click', event => {
    if (!dragged || !event.detail) setPin(activePin === kind ? null : kind);
  }, { signal });
}
window.addEventListener('keydown', e => {
  if (e.target === input || e.repeat || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
  if (e.key.toLowerCase() === 't') setXray(dispatch.mode !== 'xray');
  if (e.key === 'Escape') setPin(null);
}, { signal });

function disposeApp(): void {
  if (signal.aborted) return;
  lifecycle.abort();
  observer.disconnect();
  cancelAnimationFrame(resizeRaf);
  resizeRaf = 0;
  cancelAnimationFrame(raceRaf);
  clearTimeout(toastTimer);
  audio.dispose();
  tour.destroy();
  delete window.__pawBayes;
  scene.dispose();
}
document.addEventListener('visibilitychange', () => audio.visibility(), { signal });
window.addEventListener('pagehide', event => { if (!event.persisted) disposeApp(); }, { signal });
import.meta.hot?.dispose(disposeApp);
refresh(false);
resize();
requestAnimationFrame(() => {
  if (!OnboardingTour.hasSeen() && !tour.isOpen) tour.open();
});

function getSnapshot() {
  const { kernel: state, mode, round, cards, volunteerCount, found } = dispatch;
  return {
    mode, round, volunteerCount, found: found && { ...found }, cards: cards.map(c => ({ ...c })),
    presetId: dispatch.presetId,
    topN: state.decision.topN.map(score => ({ ...score, ciLower: score.credibleInterval?.lower, ciUpper: score.credibleInterval?.upper })),
    top3HitRate: top3HitRate(state), excluded: [...state.excluded], excludedCount: state.excluded.size,
    totalObservations: state.totalObservations, alphaTotal: state.posterior.totalAlpha,
    posteriorMeanSum: sumValues(state.posterior.mean),
    raceState, raceElapsed, raceSpeed,
    race: racePlan && {
      winner: racePlan.winner, bayesTime: racePlan.bayesTime, blindTime: racePlan.blindTime,
      ratio: racePlan.blind.foundTime !== null && racePlan.bayes.foundTime !== null ? racePlan.ratio : null,
    },
    modes: { radar: mode === 'xray', xray: mode === 'xray', follow }, sceneStats: scene.getDebugStats(),
    sceneAvailable, sceneFallbackReason, hasRealClue: session.hasRealClue,
    clueState: session.hasRealClue ? 'live' : 'example',
    compatNotice: $('compat-notice').textContent ?? '',
  };
}
const debug = {
  getSnapshot, selectPreset, ingestText: async (text: string) => ingest(text), dropPin,
  excludeSite: (id: string) => clearTask(dispatch.cards.find(c => c.siteId === id)?.slotIndex ?? 0),
  excludeTop: () => clearTask(1), selectCell: (x: number, y: number) => dropPin(activePin ?? 'sight', x, y),
  projectCell: (x: number, y: number) => scene.projectCell(x, y), selectPin: setPin,
  startRace, pauseRace, resumeRace, resetRace, setSpeed, setRadar: setXray, setXray, setFollow,
};
declare global { interface Window { __pawBayes?: typeof debug } }
window.__pawBayes = debug;
