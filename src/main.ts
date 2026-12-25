/// <reference types="vite/client" />
import payloadJson from '../data/paw_bayes_presets_payload.json';
import type { PawBayesPayload } from './types/pawBayes';
import { top3HitRate, POTENTIAL_WEIGHT } from './app/state';
import {
  applyClueInput, applyQuickClue, buildWeChatDispatchText, createDispatchState,
  markCatFound, markTaskEmpty, setVolunteerCount, setWorkbenchMode,
  QUICK_CLUE_CAPSULES, MAX_VOLUNTEER_COUNT, type WorkbenchMode,
} from './domain/dispatchController';
import { getLandmarkOrFallback } from './domain/campusLandmarks';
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
const pinTexts = { sight: '看到一只', feed: '投喂点来了两只', meow: '刚听到叫声' };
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
  return { dispatch: next, changes: [] as string[], sighting: '' };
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

const { CampusScene } = await import('./scene/CampusScene');
let scene = new CampusScene(canvas, dispatch.kernel.terrain, dispatch.kernel.field, (x, y) => {
  if (dispatch.mode !== 'race') dropPin(activePin ?? 'sight', x, y);
});
let sceneSignature = 'builtin';
let sceneInSync = true;
function currentTerrainSignature(): string {
  if (dispatch.presetId !== CUSTOM_ID) return 'builtin';
  const { width, height, flatCells } = dispatch.kernel.terrain;
  const layout = width * height <= CUSTOM_SCENE_CELL_LIMIT ? flatCells.map(cell => cell.terrain).join(',') : 'large';
  return `custom:${width}x${height}:${layout}`;
}
function ensureSceneForCurrent(): void {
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
  scene = new CampusScene(
    canvas,
    terrain,
    dispatch.kernel.field,
    (x, y) => { if (dispatch.mode !== 'race') dropPin(activePin ?? 'sight', x, y); },
    !isCustom,
  );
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
  $('status-pill-text').textContent = `第 ${round} 轮 · 已排查 ${excludedZones.length} 处`;
  $('copy-dispatch').textContent = found ? '复制群聊收队通知' : '复制群聊分兵指令';
  if (found) {
    $('task-list').innerHTML = `<article><h2>找到猫了！</h2><p>${found.slotIndex}号位 · ${found.landmarkTitle}</p>
      <p>第 ${found.rounds} 轮 · 用时 ${found.elapsedMinutes} 分钟 · 排查 ${found.excludedCount} 处</p>
      <button id="restart">开始新行动</button></article>`;
    return;
  }
  $('task-list').innerHTML = cards.map(c => `<article class="task" data-slot="${c.slotIndex}" data-site="${c.siteId}">
    <h3><span class="slot">${c.volunteerLabel}</span> · ${c.landmarkTitle}</h3>
    <div class="meta"><span class="badge">${c.confidenceBadge}</span> ${c.terrainTag} <span>步行 ${c.walkMinutesFromCenter} 分钟</span></div>
    <p>${c.searchTip}</p>
    <div class="row"><button data-empty="${c.slotIndex}">已搜过没猫（换下一处）</button><button data-found="${c.slotIndex}">找到猫了</button></div>
  </article>`).join('') || '<p>已排查所有地点</p><button id="restart">开始新行动</button>';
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
    return `<div class="xray-row" data-site="${siteId}"><span>${rank}</span><span title="${escapeHtml(getLandmarkOrFallback(y, x, score.terrain).title)}">(${x}, ${y})</span>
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
    <div>Top-3 命中率 ${percent(top3HitRate(kernel))}</div>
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
  if (mode === 'command') renderTasks();
  if (mode === 'xray') renderXray();
  if (mode === 'race') {
    const demoPreset = payload.presets.find(p => p.presetId === DEMO_RACE_PRESET_ID) ?? payload.presets[0];
    $('race-info').textContent = `固定演示局（${demoPreset.name}）· 每队 ${demoPreset.numVolunteers} 人 · 同一只虚拟橘猫 · 限时 ${payload.simulationConfig.horizonMin} 分钟。赛跑演示基于固定初始局，不受当前线索与排除状态影响。`;
  }
  $('map-title').textContent = mode === 'race' ? '策略对比 · 拖动旋转，滚轮缩放' : found ? '行动结束' :
    session.sighting ? `最后目击点 · ${session.sighting}` : '点击地图标记最后目击点';
  renderSceneMeta();
  ensureSceneForCurrent();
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
  if (!text.trim()) return toast('请输入地点和线索');
  const before = dispatch.kernel.posterior.posteriorAlpha;
  const feedback = quick ? applyQuickClue(dispatch, text) : applyClueInput(dispatch, text.trim().replaceAll('听见叫声', '听到叫声'));
  if (!feedback.accepted) {
    if (feedback.compiled.notes.includes('negative_count_rejected')) return toast('负数计数已拒绝，请填写非负的猫数量');
    if (feedback.compiled.negated) return toast('零观测：后验保持不变，没有产生计数');
    return toast('未解析：请补充地点和看到的数量或听到的声音');
  }
  if (raceState !== 'idle') resetRace();
  const matched = new Set(feedback.counts.map(c => c.label));
  const target = dispatch.kernel.decision.all.find(score => matched.has(score.siteId));
  if (target) {
    const { x, y } = target;
    if (pin === 'sight') session.sighting = getLandmarkOrFallback(y, x, target.terrain).title;
    scene.spawnRipple(x, y, pin === 'meow' ? 0x7ff0e2 : 0xffb07a, 5.2, 1.1);
  }
  recordChange(before, `第 ${dispatch.round} 轮线索`);
  refresh();
  toast(pin === 'sight' ? `已标记最后目击点 · ${session.sighting}`
    : feedback.totalAssigned >= 1000 ? `观测数量较大（${feedback.totalAssigned} 只），已按输入受理并更新分兵`
    : '已收到线索，分兵任务已更新');
}
function dropPin(kind: PinKind, x: number, y: number): void {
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
  scene.spawnRipple(card.col, card.row, 0x9ee7ea, 4);
  refresh();
  toast(`${card.landmarkTitle} 已清查，任务已更新`);
}
function foundTask(slot: number): void {
  markCatFound(dispatch, slot);
  const { col, row } = dispatch.found!;
  scene.triggerFoundRipple(col, row);
  refresh();
}
async function copyDispatch(): Promise<void> {
  const { round, found } = dispatch;
  try {
    await navigator.clipboard.writeText(buildWeChatDispatchText(dispatch));
    if (!signal.aborted) toast(`已复制${found ? '收队通知' : `第 ${round} 轮分兵指令`}，可直接粘贴到微信群。`);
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
    $('score-sub').textContent = `${result('bayes')}\n${result('blind')}`;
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
    session = { dispatch: nextDispatch, changes: [], sighting: '' };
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
  if (mode) changeMode(mode as WorkbenchMode);
  else if (presetId) selectPreset(presetId);
  else if (count) {
    setVolunteerCount(dispatch, Number(count));
    refresh();
  } else if (clue) ingest(clue, true);
  else if (empty) clearTask(Number(empty));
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
  tour.destroy();
  delete window.__pawBayes;
  scene.dispose();
}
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
