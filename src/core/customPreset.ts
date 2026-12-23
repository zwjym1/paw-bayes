import type {
  FoodSource,
  InitialSighting,
  Preset,
  SimulationConfig,
  TerrainSpec,
  TerrainType,
} from '../types/pawBayes';
import { KNOWN_TERRAIN_TYPES } from './terrain';

/** 超过该格数即视为大矩阵，导入时给出耗时提示。 */
export const LARGE_TERRAIN_CELL_THRESHOLD = 10_000;

export interface CustomPresetValidationIssue {
  field: string;
  message: string;
}

export class CustomPresetValidationError extends Error {
  readonly issues: CustomPresetValidationIssue[];

  constructor(issues: CustomPresetValidationIssue[]) {
    super(
      `自定义场景校验失败（${issues.length} 项）：\n${issues
        .map((issue) => `- ${issue.field}: ${issue.message}`)
        .join('\n')}`,
    );
    this.name = 'CustomPresetValidationError';
    this.issues = issues;
  }
}

export interface CustomPresetDefaults {
  simulationConfig: SimulationConfig;
  preset: Pick<
    Preset,
    'betaHide' | 'betaFood' | 'catStayBias' | 'numVolunteers' | 'initialSighting'
  >;
}

export interface ParsedCustomPreset {
  preset: Preset;
  simulationConfig: SimulationConfig;
  warnings: string[];
}

export function isLargeTerrain(width: number, height: number): boolean {
  return width * height >= LARGE_TERRAIN_CELL_THRESHOLD;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 解析并严格校验自定义场景 JSON。
 * 任何一条校验不通过都会抛出 CustomPresetValidationError，不会返回部分结果。
 */
export function parseCustomPresetText(
  text: string,
  defaults: CustomPresetDefaults,
): ParsedCustomPreset {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (trimmed.length === 0) {
    throw new CustomPresetValidationError([
      { field: 'input', message: '内容为空，请选择本地 JSON 文件或粘贴预设 JSON' },
    ]);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new CustomPresetValidationError([
      { field: 'input', message: `不是合法 JSON：${reason}` },
    ]);
  }
  return validateCustomPreset(raw, defaults);
}

export function validateCustomPreset(
  input: unknown,
  defaults: CustomPresetDefaults,
): ParsedCustomPreset {
  if (!isPlainObject(input)) {
    throw new CustomPresetValidationError([
      { field: 'input', message: '根节点必须为 JSON 对象（单个预设结构）' },
    ]);
  }
  const root = input;
  const issues: CustomPresetValidationIssue[] = [];
  const addIssue = (field: string, message: string): void => {
    issues.push({ field, message });
  };

  /* ------------------------------ 地形矩阵 ------------------------------ */
  const terrainRaw = root.terrain;
  const parsedTerrain: TerrainType[][] = [];
  const usedTypes = new Set<TerrainType>();
  let derivedHeight: number | null = null;
  let derivedWidth: number | null = null;
  let matrixShapeValid = false;

  if (!Array.isArray(terrainRaw) || terrainRaw.length === 0) {
    addIssue('terrain', '必须为非空二维数组（terrain[y][x]）');
  } else {
    derivedHeight = terrainRaw.length;
    let expectedWidth: number | null = null;
    let rowsValid = true;

    for (let y = 0; y < terrainRaw.length; y += 1) {
      const rowRaw = terrainRaw[y];
      if (!Array.isArray(rowRaw) || rowRaw.length === 0) {
        addIssue(`terrain[${y}]`, '必须为非空数组');
        rowsValid = false;
        parsedTerrain.push([]);
        continue;
      }
      if (expectedWidth === null) {
        expectedWidth = rowRaw.length;
      } else if (rowRaw.length !== expectedWidth) {
        addIssue(
          `terrain[${y}]`,
          `行长度 ${rowRaw.length} 与第 0 行长度 ${expectedWidth} 不一致（矩阵必须为矩形）`,
        );
        rowsValid = false;
      }

      const parsedRow: TerrainType[] = [];
      for (let x = 0; x < rowRaw.length; x += 1) {
        const cell = rowRaw[x];
        if (
          typeof cell !== 'string' ||
          !(KNOWN_TERRAIN_TYPES as readonly string[]).includes(cell)
        ) {
          addIssue(
            `terrain[${y}][${x}]`,
            `未知地形类型 ${JSON.stringify(cell)}，仅支持 ${KNOWN_TERRAIN_TYPES.join(' / ')}`,
          );
          parsedRow.push('corridor');
        } else {
          const type = cell as TerrainType;
          parsedRow.push(type);
          usedTypes.add(type);
        }
      }
      parsedTerrain.push(parsedRow);
    }

    derivedWidth = expectedWidth;
    matrixShapeValid = rowsValid && derivedWidth !== null && derivedWidth > 0;
  }

  const resolveDimension = (
    field: 'width' | 'height',
    raw: unknown,
    derived: number | null,
    label: string,
  ): number | null => {
    if (raw === undefined) return derived;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
      addIssue(field, `必须为正整数，收到 ${JSON.stringify(raw)}`);
      return derived;
    }
    if (derived !== null && raw !== derived) {
      addIssue(field, `与地形矩阵${label} ${derived} 不一致`);
    }
    return raw;
  };

  const width = resolveDimension('width', root.width, derivedWidth, '宽度');
  const height = resolveDimension('height', root.height, derivedHeight, '高度');

  const validateIntegerInRange = (
    field: string,
    raw: unknown,
    limit: number | null,
  ): number | null => {
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
      addIssue(field, `必须为整数，收到 ${JSON.stringify(raw)}`);
      return null;
    }
    if (raw < 0) {
      addIssue(field, `必须为非负整数，收到 ${raw}`);
      return null;
    }
    if (limit !== null && raw >= limit) {
      addIssue(field, `坐标 ${raw} 越界，应在 [0, ${limit - 1}] 内`);
      return null;
    }
    return raw;
  };

  const checkNonNegativeNumber = (field: string, raw: unknown): number | null => {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      addIssue(field, `必须为非负有限数，收到 ${JSON.stringify(raw)}`);
      return null;
    }
    return raw;
  };

  const resolveOptionalNumber = (field: string, raw: unknown, fallback: number): number => {
    if (raw === undefined) return fallback;
    const checked = checkNonNegativeNumber(field, raw);
    return checked ?? fallback;
  };

  /* ------------------------------ terrainSpecs ------------------------------ */
  if (root.simulationConfig !== undefined && !isPlainObject(root.simulationConfig)) {
    addIssue('simulationConfig', '必须为对象');
  }
  let specsRaw: unknown = root.terrainSpecs;
  let specsField = 'terrainSpecs';
  if (specsRaw === undefined && isPlainObject(root.simulationConfig)) {
    specsRaw = root.simulationConfig.terrainSpecs;
  }

  let terrainSpecs: Record<TerrainType, TerrainSpec> = {
    ...defaults.simulationConfig.terrainSpecs,
  };

  if (specsRaw !== undefined) {
    if (!isPlainObject(specsRaw)) {
      addIssue(specsField, '必须为对象（terrainSpecs.<type>）');
    } else {
      const provided: Partial<Record<TerrainType, TerrainSpec>> = {};
      for (const key of Object.keys(specsRaw)) {
        if (!(KNOWN_TERRAIN_TYPES as readonly string[]).includes(key)) {
          addIssue(`${specsField}.${key}`, `未知地形类型 "${key}"`);
          continue;
        }
        const specRaw = specsRaw[key];
        if (!isPlainObject(specRaw)) {
          addIssue(`${specsField}.${key}`, '必须为对象（含 pod / hiding / search_min）');
          continue;
        }
        const pod = checkNonNegativeNumber(`${specsField}.${key}.pod`, specRaw.pod);
        const hiding = checkNonNegativeNumber(`${specsField}.${key}.hiding`, specRaw.hiding);
        const searchMin = checkNonNegativeNumber(
          `${specsField}.${key}.search_min`,
          specRaw.search_min,
        );
        if (pod !== null && hiding !== null && searchMin !== null) {
          provided[key as TerrainType] = { pod, hiding, search_min: searchMin };
        }
      }
      for (const type of usedTypes) {
        if (!(type in specsRaw)) {
          addIssue(
            `${specsField}.${type}`,
            `terrainSpecs 未覆盖矩阵中出现的类型 "${type}"`,
          );
        }
      }
      terrainSpecs = {
        ...defaults.simulationConfig.terrainSpecs,
        ...provided,
      } as Record<TerrainType, TerrainSpec>;
    }
  }

  /* ------------------------------ 投喂点 ------------------------------ */
  const foodSources: FoodSource[] = [];
  if (root.foodSources !== undefined) {
    if (!Array.isArray(root.foodSources)) {
      addIssue('foodSources', '必须为数组');
    } else {
      root.foodSources.forEach((item, index) => {
        const field = `foodSources[${index}]`;
        if (!isPlainObject(item)) {
          addIssue(field, '必须为对象（含 x / y / strength）');
          return;
        }
        const x = validateIntegerInRange(`${field}.x`, item.x, width);
        const y = validateIntegerInRange(`${field}.y`, item.y, height);
        const strength = checkNonNegativeNumber(`${field}.strength`, item.strength);
        if (x !== null && y !== null && strength !== null) {
          foodSources.push({ x, y, strength });
        }
      });
    }
  }

  /* ------------------------------ 观测候选点 / 初始目击点 ------------------------------ */
  let initialSighting: InitialSighting = { x: 0, y: 0 };
  if (root.initialSighting !== undefined) {
    if (!isPlainObject(root.initialSighting)) {
      addIssue('initialSighting', '必须为对象（含 x / y）');
    } else {
      const x = validateIntegerInRange('initialSighting.x', root.initialSighting.x, width);
      const y = validateIntegerInRange('initialSighting.y', root.initialSighting.y, height);
      if (x !== null && y !== null) {
        initialSighting = { x, y };
      }
    }
  }

  for (const key of ['observationCandidates', 'candidates'] as const) {
    const listRaw = root[key];
    if (listRaw === undefined) continue;
    if (!Array.isArray(listRaw)) {
      addIssue(key, '必须为数组（每项含 x / y）');
      continue;
    }
    listRaw.forEach((item, index) => {
      const field = `${key}[${index}]`;
      if (!isPlainObject(item)) {
        addIssue(field, '必须为对象（含 x / y）');
        return;
      }
      validateIntegerInRange(`${field}.x`, item.x, width);
      validateIntegerInRange(`${field}.y`, item.y, height);
    });
  }

  /* ------------------------------ 标量字段 ------------------------------ */
  const resolveOptionalString = (field: string, raw: unknown, fallback: string): string => {
    if (raw === undefined) return fallback;
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      addIssue(field, '必须为非空字符串');
      return fallback;
    }
    return raw.trim();
  };

  const presetId = resolveOptionalString('presetId', root.presetId, 'custom');
  const name = resolveOptionalString('name', root.name, '自定义场景');

  let numVolunteers = defaults.preset.numVolunteers;
  if (root.numVolunteers !== undefined) {
    if (
      typeof root.numVolunteers !== 'number' ||
      !Number.isInteger(root.numVolunteers) ||
      root.numVolunteers < 0
    ) {
      addIssue(
        'numVolunteers',
        `必须为非负整数，收到 ${JSON.stringify(root.numVolunteers)}`,
      );
    } else {
      numVolunteers = root.numVolunteers;
    }
  }

  const betaHide = resolveOptionalNumber('betaHide', root.betaHide, defaults.preset.betaHide);
  const betaFood = resolveOptionalNumber('betaFood', root.betaFood, defaults.preset.betaFood);
  const catStayBias = resolveOptionalNumber(
    'catStayBias',
    root.catStayBias,
    defaults.preset.catStayBias,
  );

  if (issues.length > 0) {
    throw new CustomPresetValidationError(issues);
  }
  if (!matrixShapeValid || width === null || height === null) {
    throw new CustomPresetValidationError([
      { field: 'terrain', message: '地形矩阵不合法' },
    ]);
  }

  const preset: Preset = {
    presetId,
    name,
    width,
    height,
    terrain: parsedTerrain,
    foodSources,
    initialSighting,
    numVolunteers,
    betaHide,
    betaFood,
    catStayBias,
  };

  const simulationConfig: SimulationConfig = {
    ...defaults.simulationConfig,
    terrainSpecs,
  };

  const warnings: string[] = [];
  if (isLargeTerrain(width, height)) {
    warnings.push(
      `矩阵较大（${width}×${height}，共 ${width * height} 格），重建势场、后验与渲染可能耗时数秒。`,
    );
  }

  return { preset, simulationConfig, warnings };
}
