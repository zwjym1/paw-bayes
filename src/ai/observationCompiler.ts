import type {
  CandidateSite,
  CompiledObservation,
  Direction,
  FoodSource,
  ObservationCompilerOptions,
  ObservationCount,
  ObservationTarget,
  TerrainType,
  TimeWindow,
} from '../types/pawBayes';
import { cellId } from '../core/terrain';

/* -------------------------------------------------------------------------- */
/* 本地确定性正则解析（无 API Key 时的降级路径）                                */
/* -------------------------------------------------------------------------- */

const CHINESE_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

/**
 * 解析中文数字或阿拉伯数字（支持 0..999，如 三、十一、二十三、一百零五、12）。
 */
export function parseChineseNumeral(token: string): number | null {
  const trimmed = token.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  if (trimmed.length === 0) return null;

  let total = 0;
  let current = 0;
  for (const char of trimmed) {
    if (char === '百') {
      total += (current === 0 ? 1 : current) * 100;
      current = 0;
    } else if (char === '十') {
      total += (current === 0 ? 1 : current) * 10;
      current = 0;
    } else if (char in CHINESE_DIGITS) {
      current = CHINESE_DIGITS[char];
    } else {
      return null;
    }
  }
  return total + current;
}

const DIRECTION_PATTERNS: ReadonlyArray<{ direction: Direction; pattern: RegExp }> = [
  { direction: 'northeast', pattern: /东北(?:侧|边|面|角|方向|区|部)?/g },
  { direction: 'northwest', pattern: /西北(?:侧|边|面|角|方向|区|部)?/g },
  { direction: 'southeast', pattern: /东南(?:侧|边|面|角|方向|区|部)?/g },
  { direction: 'southwest', pattern: /西南(?:侧|边|面|角|方向|区|部)?/g },
  { direction: 'east', pattern: /东(?:侧|边|面|门|区|头|角|方|部|片)/g },
  { direction: 'west', pattern: /西(?:侧|边|面|门|区|头|角|方|部|片)/g },
  { direction: 'north', pattern: /北(?:侧|边|面|门|区|头|角|方|部|片)/g },
  { direction: 'south', pattern: /南(?:侧|边|面|门|区|头|角|方|部|片)/g },
  { direction: 'center', pattern: /中间|中心|中央|中部|正中/g },
];

/**
 * 纯校园室外寻猫词典（仅校园室外语境，不收录任何室内居家措辞）。
 * corridor 统一吸收「连廊 / 车棚 / 宿舍楼下 / 架空层」等校园室外过渡空间。
 */
const TERRAIN_PATTERNS: ReadonlyArray<{ terrain: TerrainType; pattern: RegExp }> = [
  { terrain: 'playground', pattern: /操场|运动场|球场|playground/gi },
  {
    terrain: 'corridor',
    pattern: /连廊|走廊|过道|通道|车棚|自行车棚|架空层|宿舍楼下|宿舍楼|corridor/gi,
  },
  { terrain: 'cafeteria', pattern: /食堂|餐厅|饭堂|食堂后门|垃圾站|cafeteria/gi },
  { terrain: 'shrub', pattern: /灌木丛?|灌木带|草丛|树丛|绿化带|shrub/gi },
];

const TIME_PATTERNS: ReadonlyArray<{ timeWindow: TimeWindow; pattern: RegExp }> = [
  { timeWindow: 'last_night', pattern: /昨晚|昨夜|昨天晚上|昨天夜里/ },
  { timeWindow: 'tonight', pattern: /今晚|今夜|今天晚上/ },
  { timeWindow: 'this_morning', pattern: /今早|今天早上|今天早晨|今天清晨|早晨|清晨/ },
  { timeWindow: 'yesterday', pattern: /昨天|昨日/ },
  { timeWindow: 'today', pattern: /今天|今日|当天/ },
  { timeWindow: 'this_week', pattern: /这周|本周|这一周|这个星期|本星期/ },
  { timeWindow: 'last_week', pattern: /上周|上星期|上一周/ },
  { timeWindow: 'recent', pattern: /最近|近期|这几天|近来/ },
];

const NEGATION_PATTERN =
  /没人|没有人|没有猫|没猫|没见到?|没看到?|未见|未发现|未看到|没出现|没有出现|无猫|空无|一只也没有|一只都没有|一只也没|一只都没/;

const POSITIVE_COUNT_PATTERN =
  /(\d+|[零〇一二两三四五六七八九十百]+)\s*(?:只|条|个|位|次|群|匹)/;

/** 负数计数（如 "-3 只"、"负三只"）必须显式拒绝，避免被正向正则误读为 +3。 */
const NEGATIVE_COUNT_PATTERN =
  /(?:^|[^\d])(?:[-－−]|负)\s*(\d+|[零〇一二两三四五六七八九十百]+)\s*(?:只|条|个|位|次|群|匹)/;

const POSITIVE_SIGHTING_PATTERN =
  /来了|出现|看到|看见|发现|见到|有猫|有流浪猫|路过|出没|聚集|蹲着|待在|听到(?:猫叫|叫声|喵叫|喵声|喵)/;

const CELL_ID_PATTERN = /cell_(\d+)_(\d+)/i;
const COORD_PATTERN = /(?:x\s*[=:：]\s*)?(\d+)\s*[,，]\s*(?:y\s*[=:：]\s*)?(\d+)/i;

const FEEDING_POINT_KEYWORD = /投喂点|喂食点|喂猫点|猫粮点|粮点|食盆|喂食处|投喂处/;
const FEEDING_POINT_LABEL_PATTERN =
  /([\u4e00-\u9fff]{0,6}(?:投喂点|喂食点|喂猫点|猫粮点|粮点|食盆))/;

function normalizeText(text: string): string {
  return text
    .replace(/[０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .trim();
}

function extractDirection(text: string): Direction {
  const matches: Array<{ direction: Direction; index: number; length: number }> = [];
  for (const { direction, pattern } of DIRECTION_PATTERNS) {
    pattern.lastIndex = 0;
    let match = pattern.exec(text);
    while (match !== null) {
      matches.push({ direction, index: match.index, length: match[0].length });
      match = pattern.exec(text);
    }
    pattern.lastIndex = 0;
  }
  if (matches.length === 0) return 'unknown';
  matches.sort((a, b) => {
    if (a.index !== b.index) return a.index - b.index;
    return b.length - a.length;
  });
  return matches[0].direction;
}

const DORM_CORRIDOR_FALLBACK = /宿舍|八号楼|九号楼|十号楼/;

function extractTerrain(text: string): TerrainType | undefined {
  const matches: Array<{ terrain: TerrainType; index: number }> = [];
  for (const { terrain, pattern } of TERRAIN_PATTERNS) {
    pattern.lastIndex = 0;
    const match = pattern.exec(text);
    if (match) matches.push({ terrain, index: match.index });
    pattern.lastIndex = 0;
  }
  if (matches.length === 0) {
    return DORM_CORRIDOR_FALLBACK.test(text) ? 'corridor' : undefined;
  }
  matches.sort((a, b) => a.index - b.index);
  return matches[0].terrain;
}

function extractTimeWindow(text: string): TimeWindow {
  for (const { timeWindow, pattern } of TIME_PATTERNS) {
    if (pattern.test(text)) return timeWindow;
  }
  return 'unknown';
}

function extractExplicitSiteId(text: string): string | undefined {
  const cellMatch = CELL_ID_PATTERN.exec(text);
  if (cellMatch) {
    return cellId(Number(cellMatch[1]), Number(cellMatch[2]));
  }
  const coordMatch = COORD_PATTERN.exec(text);
  if (coordMatch) {
    const x = Number(coordMatch[1]);
    const y = Number(coordMatch[2]);
    if (Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0) {
      return cellId(x, y);
    }
  }
  return undefined;
}

function extractCount(text: string): { count: number | null; negated: boolean; notes: string[] } {
  const notes: string[] = [];
  if (NEGATIVE_COUNT_PATTERN.test(text)) {
    notes.push('negative_count_rejected');
    return { count: null, negated: false, notes };
  }
  const negationMatch = NEGATION_PATTERN.exec(text);
  const countMatch = POSITIVE_COUNT_PATTERN.exec(text);

  if (countMatch) {
    const parsed = parseChineseNumeral(countMatch[1]);
    if (parsed !== null) {
      if (negationMatch) notes.push('negation_phrase_present');
      return { count: parsed, negated: parsed === 0, notes };
    }
  }

  if (negationMatch) {
    return { count: 0, negated: true, notes };
  }

  if (POSITIVE_SIGHTING_PATTERN.test(text)) {
    notes.push('count_defaulted_to_1');
    return { count: 1, negated: false, notes };
  }

  return { count: null, negated: false, notes };
}

/**
 * 本地确定性正则编译单条自然语言观测。
 *
 * 假设:
 * - 方向词按“东/西/南/北 + 侧/边/面/门/区/头/角/方/部/片”识别，避免把“东西”误判为东侧；
 * - “没人/没有/未见/没看到”等否定表述编译为 count=0 的零观测；
 * - 只有“来了/出现/看到”等正向表述但没写数量时，按 1 只记录并标注 count_defaulted_to_1；
 * - 无法确定数量时 count=null。
 */
export function compileObservationLocally(text: string): CompiledObservation {
  const normalized = normalizeText(text);
  const direction = extractDirection(normalized);
  const terrain = extractTerrain(normalized);
  const timeWindow = extractTimeWindow(normalized);
  const siteId = extractExplicitSiteId(normalized);
  const hasFeedingPoint = FEEDING_POINT_KEYWORD.test(normalized);
  const { count, negated, notes } = extractCount(normalized);

  const target: ObservationTarget = { kind: 'unknown' };
  if (siteId) {
    target.kind = 'site';
    target.siteId = siteId;
  } else if (hasFeedingPoint) {
    target.kind = 'feeding_point';
  } else if (direction !== 'unknown' || terrain) {
    target.kind = 'region';
  }
  if (direction !== 'unknown') target.direction = direction;
  if (terrain) target.terrain = terrain;
  if (hasFeedingPoint) {
    const labelMatch = FEEDING_POINT_LABEL_PATTERN.exec(normalized);
    if (labelMatch) {
      const cleaned = labelMatch[1].replace(
        /^(?:昨晚|昨夜|昨天|今晚|今夜|今天|今早|这周|本周|上周|最近|近期|在|的)+/,
        '',
      );
      target.label = cleaned.length > 0 ? cleaned : labelMatch[1];
    }
  }

  let confidence = 0.4;
  if (target.kind !== 'unknown') confidence += 0.25;
  if (count !== null) confidence += 0.2;
  if (timeWindow !== 'unknown') confidence += 0.1;
  if (direction !== 'unknown') confidence += 0.05;
  confidence = Math.min(0.95, Number(confidence.toFixed(2)));

  notes.push('local_regex');

  return {
    rawText: text,
    target,
    count,
    timeWindow,
    negated,
    confidence,
    source: 'regex',
    notes,
  };
}

export function compileObservationsLocally(texts: readonly string[]): CompiledObservation[] {
  return texts.map((text) => compileObservationLocally(text));
}

/* -------------------------------------------------------------------------- */
/* LLM 路径（有 API Key / 注入客户端时）与自动降级                              */
/* -------------------------------------------------------------------------- */

const OBSERVATION_SYSTEM_PROMPT = [
  '你是 PawBayes 的观测编译助手，场景限定为校园室外寻猫（食堂后门、宿舍楼下、灌木带、车棚连廊、操场、投喂点）。',
  '把一条关于流浪猫的中文或英文观测描述转换为严格 JSON 对象，不要输出 markdown 代码块或解释。',
  'JSON 结构: {"target":{"kind":"site|region|feeding_point|unknown","siteId":"cell_x_y 或 null","direction":"north|south|east|west|northeast|northwest|southeast|southwest|center|unknown","terrain":"playground|corridor|cafeteria|shrub 或 null","label":"地点短语或 null"},"count":数字或null,"timeWindow":"last_night|yesterday|today|tonight|this_morning|this_week|last_week|recent|unknown","negated":布尔,"confidence":0到1的数字}',
  '规则: 没出现/没人/未见 => count=0 且 negated=true；只写地点与时间时 count=null；',
  '地点只按校园室外语境理解，禁止输出任何室内居家措辞。',
].join('\n');

export function buildObservationPrompt(text: string): string {
  return `观测描述: ${text}`;
}

function parseJsonLoose(content: string): unknown {
  const trimmed = content.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  return JSON.parse(candidate);
}

const VALID_DIRECTIONS: readonly Direction[] = [
  'north',
  'south',
  'east',
  'west',
  'northeast',
  'northwest',
  'southeast',
  'southwest',
  'center',
  'unknown',
];

const VALID_TIME_WINDOWS: readonly TimeWindow[] = [
  'last_night',
  'yesterday',
  'today',
  'tonight',
  'this_morning',
  'this_week',
  'last_week',
  'recent',
  'unknown',
];

const VALID_TERRAINS: readonly TerrainType[] = ['playground', 'corridor', 'cafeteria', 'shrub'];

function normalizeLlmObservation(payload: unknown, rawText: string): CompiledObservation {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('observationCompiler: LLM 返回不是 JSON 对象');
  }
  const record = payload as Record<string, unknown>;
  const fallback = compileObservationLocally(rawText);

  const rawTarget =
    record.target && typeof record.target === 'object'
      ? (record.target as Record<string, unknown>)
      : {};
  const target: ObservationTarget = { kind: fallback.target.kind };

  const kind = rawTarget.kind;
  if (
    kind === 'site' ||
    kind === 'region' ||
    kind === 'feeding_point' ||
    kind === 'unknown'
  ) {
    target.kind = kind;
  }
  if (typeof rawTarget.siteId === 'string' && rawTarget.siteId.length > 0) {
    target.siteId = rawTarget.siteId;
  } else if (fallback.target.siteId) {
    target.siteId = fallback.target.siteId;
  }
  if (
    typeof rawTarget.direction === 'string' &&
    (VALID_DIRECTIONS as readonly string[]).includes(rawTarget.direction)
  ) {
    target.direction = rawTarget.direction as Direction;
  } else if (fallback.target.direction) {
    target.direction = fallback.target.direction;
  }
  if (
    typeof rawTarget.terrain === 'string' &&
    (VALID_TERRAINS as readonly string[]).includes(rawTarget.terrain)
  ) {
    target.terrain = rawTarget.terrain as TerrainType;
  } else if (fallback.target.terrain) {
    target.terrain = fallback.target.terrain;
  }
  if (typeof rawTarget.label === 'string' && rawTarget.label.length > 0) {
    target.label = rawTarget.label;
  } else if (fallback.target.label) {
    target.label = fallback.target.label;
  }

  let count: number | null = fallback.count;
  if (record.count === null) {
    count = null;
  } else if (
    typeof record.count === 'number' &&
    Number.isFinite(record.count) &&
    record.count >= 0
  ) {
    count = record.count;
  }

  let timeWindow: TimeWindow = fallback.timeWindow;
  if (
    typeof record.timeWindow === 'string' &&
    (VALID_TIME_WINDOWS as readonly string[]).includes(record.timeWindow)
  ) {
    timeWindow = record.timeWindow as TimeWindow;
  }

  const negated = typeof record.negated === 'boolean' ? record.negated : count === 0;
  let confidence = fallback.confidence;
  if (
    typeof record.confidence === 'number' &&
    Number.isFinite(record.confidence) &&
    record.confidence >= 0 &&
    record.confidence <= 1
  ) {
    confidence = record.confidence;
  }

  return {
    rawText,
    target,
    count,
    timeWindow,
    negated,
    confidence,
    source: 'llm',
    notes: ['llm'],
  };
}

async function callOpenAiCompatible(
  prompt: string,
  options: ObservationCompilerOptions,
  apiKey: string,
): Promise<string> {
  const endpoint =
    options.endpoint ??
    process.env.PAW_BAYES_LLM_ENDPOINT ??
    'https://api.openai.com/v1/chat/completions';
  const model = options.model ?? process.env.PAW_BAYES_LLM_MODEL ?? 'gpt-4o-mini';
  const timeoutMs = options.timeoutMs ?? 8000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [
          { role: 'system', content: OBSERVATION_SYSTEM_PROMPT },
          { role: 'user', content: prompt },
        ],
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`observationCompiler: LLM HTTP ${response.status}`);
    }
    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new Error('observationCompiler: LLM 响应为空');
    }
    return content;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 编译一批自然语言观测。
 *
 * - 未提供 API Key（options.apiKey 显式空串，或环境变量 PAW_BAYES_LLM_API_KEY / OPENAI_API_KEY 均未设置）
 *   且未注入 llmClient 时，完全走本地确定性正则降级；
 * - 提供 API Key 或 llmClient 时优先走 LLM，任何单条失败都自动降级为该条的本地正则结果，
 *   并在 notes 中记录 "llm_fallback"。
 */
export async function compileObservations(
  texts: readonly string[],
  options: ObservationCompilerOptions = {},
): Promise<CompiledObservation[]> {
  const llmClient = options.llmClient;
  const apiKey =
    options.apiKey !== undefined
      ? options.apiKey
      : (process.env.PAW_BAYES_LLM_API_KEY ?? process.env.OPENAI_API_KEY ?? '');

  if (!llmClient && apiKey.trim().length === 0) {
    return compileObservationsLocally(texts);
  }

  const results: CompiledObservation[] = [];
  for (const text of texts) {
    try {
      const prompt = buildObservationPrompt(text);
      const content = llmClient
        ? await llmClient(prompt, text)
        : await callOpenAiCompatible(prompt, options, apiKey);
      results.push(normalizeLlmObservation(parseJsonLoose(content), text));
    } catch {
      const fallback = compileObservationLocally(text);
      fallback.notes.push('llm_fallback');
      results.push(fallback);
    }
  }
  return results;
}

/* -------------------------------------------------------------------------- */
/* 将编译后的观测解析为候选点计数                                              */
/* -------------------------------------------------------------------------- */

export interface ObservationResolutionOptions {
  width?: number;
  height?: number;
  /** 当观测只说“投喂点”而没有方向/地形时，可用数据中的 foodSources 定位 */
  foodSources?: readonly FoodSource[];
}

export interface ObservationCountResolution {
  counts: ObservationCount[];
  unresolved: CompiledObservation[];
  totalAssigned: number;
}

type AxisBand = 'low' | 'center' | 'high';

function axisBand(value: number, size: number): AxisBand {
  const lowLimit = Math.floor(size / 3);
  const highStart = Math.ceil((2 * size) / 3);
  if (value < lowLimit) return 'low';
  if (value >= highStart) return 'high';
  return 'center';
}

/**
 * 方向分区假设（与数据坐标一致: x 向东递增, y 向南递增, 第 0 行为北）:
 * - 西/北: 坐标落在前 1/3；东/南: 坐标落在后 1/3；中心: 两轴都在中间 1/3。
 * - 对 10×10: 西 x∈[0,2], 东 x∈[7,9], 北 y∈[0,2], 南 y∈[7,9]。
 */
export function matchesObservationTarget(
  candidate: CandidateSite,
  target: ObservationTarget,
  width: number,
  height: number,
  foodSources: readonly FoodSource[] = [],
): boolean {
  if (target.kind === 'unknown') return false;
  if (target.kind === 'site') {
    return target.siteId !== undefined && candidate.id === target.siteId;
  }
  if (target.terrain && candidate.terrain !== target.terrain) return false;

  const direction = target.direction ?? 'unknown';
  if (direction !== 'unknown') {
    if (width <= 0 || height <= 0) return false;
    const xBand = axisBand(candidate.x, width);
    const yBand = axisBand(candidate.y, height);
    switch (direction) {
      case 'east':
        if (xBand !== 'high') return false;
        break;
      case 'west':
        if (xBand !== 'low') return false;
        break;
      case 'north':
        if (yBand !== 'low') return false;
        break;
      case 'south':
        if (yBand !== 'high') return false;
        break;
      case 'center':
        if (xBand !== 'center' || yBand !== 'center') return false;
        break;
      case 'northeast':
        if (xBand !== 'high' || yBand !== 'low') return false;
        break;
      case 'northwest':
        if (xBand !== 'low' || yBand !== 'low') return false;
        break;
      case 'southeast':
        if (xBand !== 'high' || yBand !== 'high') return false;
        break;
      case 'southwest':
        if (xBand !== 'low' || yBand !== 'high') return false;
        break;
      default:
        break;
    }
    return true;
  }

  if (target.kind === 'feeding_point' && foodSources.length > 0) {
    const sourceIds = new Set(foodSources.map((source) => cellId(source.x, source.y)));
    return sourceIds.has(candidate.id);
  }

  return true;
}

/**
 * 将编译后的观测解析为候选点观测计数:
 * - count=0 的零观测不产生计数（等价于无新增观测，后验回退先验）；
 * - 显式 siteId 的全量计入该候选点；
 * - 区域/方向/地形观测把 count 均匀分摊到匹配候选点（伪计数，总和守恒）；
 * - count=null 或无匹配候选点的观测进入 unresolved。
 */
export function observationsToCounts(
  observations: readonly CompiledObservation[],
  candidates: readonly CandidateSite[],
  options: ObservationResolutionOptions = {},
): ObservationCountResolution {
  const maxX = candidates.reduce((acc, candidate) => Math.max(acc, candidate.x), -1);
  const maxY = candidates.reduce((acc, candidate) => Math.max(acc, candidate.y), -1);
  const width = options.width ?? maxX + 1;
  const height = options.height ?? maxY + 1;
  const foodSources = options.foodSources ?? [];

  const totals = new Map<string, number>();
  const unresolved: CompiledObservation[] = [];
  let totalAssigned = 0;

  for (const observation of observations) {
    if (observation.count === null) {
      unresolved.push(observation);
      continue;
    }
    if (!Number.isFinite(observation.count) || observation.count < 0) {
      unresolved.push(observation);
      continue;
    }
    if (observation.count === 0) continue;

    const matched = candidates.filter((candidate) =>
      matchesObservationTarget(candidate, observation.target, width, height, foodSources),
    );
    if (matched.length === 0) {
      unresolved.push(observation);
      continue;
    }

    if (observation.target.kind === 'site') {
      const targetCandidate = matched[0];
      totals.set(targetCandidate.id, (totals.get(targetCandidate.id) ?? 0) + observation.count);
    } else {
      const share = observation.count / matched.length;
      // 余数补偿到最后一个匹配格点，避免大计数分摊时出现 1000.0000000000005 之类漂移。
      let allocated = 0;
      for (let index = 0; index < matched.length; index += 1) {
        const candidate = matched[index];
        const value =
          index === matched.length - 1 ? observation.count - allocated : share;
        allocated += value;
        totals.set(candidate.id, (totals.get(candidate.id) ?? 0) + value);
      }
    }
    totalAssigned += observation.count;
  }

  const counts: ObservationCount[] = [];
  for (const candidate of candidates) {
    const value = totals.get(candidate.id);
    if (value !== undefined && value > 0) {
      counts.push({ label: candidate.id, count: value });
    }
  }

  return { counts, unresolved, totalAssigned };
}
