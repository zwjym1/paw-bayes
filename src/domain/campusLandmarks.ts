/**
 * 校园地标翻译层（纯函数，无副作用）。
 *
 * 将 Kernel A 的 10×10 网格 (row, col) 翻译为校园室外微生境人话地标，
 * 彻底隔离室内居家措辞；并提供 95% CI 宽窄 → 不确定性描述标签。
 *
 * 坐标约定: row = y (北→南 0..9), col = x (西→东 0..9)，cell id = cell_<col>_<row>。
 */

import type { TerrainType } from '../types/pawBayes';

export type TerrainTag = '食物热区' | '高隐蔽灌木' | '避雨车棚' | '人流通道';

/** 描述 95% 估计区间宽窄（估计不确定性），不表示该点有猫概率的高低。 */
export type ConfidenceBadge = '估计范围较窄' | '估计范围适中' | '估计范围较宽';

export const TERRAIN_TAGS: readonly TerrainTag[] = [
  '食物热区',
  '高隐蔽灌木',
  '避雨车棚',
  '人流通道',
];

export interface LandmarkInfo {
  zoneId: string;
  /** 人话地标名 */
  title: string;
  /** 一句话现场排查要点 */
  searchTip: string;
  /** 预估步行到达分钟数，1–4 */
  walkMinutesFromCenter: number;
  terrainTag: TerrainTag;
  row: number;
  col: number;
  cellId: string;
}

export interface LandmarkZone {
  zoneId: string;
  title: string;
  searchTip: string;
  terrainTag: TerrainTag;
  /** 闭区间网格范围 */
  rowMin: number;
  rowMax: number;
  colMin: number;
  colMax: number;
}

/**
 * 10×10 校园微生境分区（顺序即匹配优先级）。
 * 分区与 preset 地形语义对齐:
 * - 食堂区块 → 食物热区（cafeteria + 食物源）
 * - 北侧 / 东南绿化带 → 高隐蔽灌木（全部 shrub 格）
 * - 东侧车棚连廊 / 食堂西侧连廊 → 避雨车棚（corridor）
 * - 宿舍墙根、操场、步道、广场 → 人流通道（corridor / playground）
 */
export const LANDMARK_ZONES: readonly LandmarkZone[] = [
  {
    zoneId: 'canteen_backdoor',
    title: '食堂后门与垃圾站',
    searchTip: '优先翻纸箱缝、空调外机底与排水沟，垃圾站周边别漏',
    terrainTag: '食物热区',
    rowMin: 3,
    rowMax: 5,
    colMin: 6,
    colMax: 8,
  },
  {
    zoneId: 'canteen_north_dock',
    title: '食堂北侧卸货区',
    searchTip: '查卸货坡道两侧、垃圾桶底座与墙根缝，留意食物残渣',
    terrainTag: '食物热区',
    rowMin: 2,
    rowMax: 2,
    colMin: 6,
    colMax: 8,
  },
  {
    zoneId: 'north_woods_west',
    title: '北侧小树林西段灌木带',
    searchTip: '沿灌木边缘拨开落叶，重点看树根、围栏底和排水沟缝',
    terrainTag: '高隐蔽灌木',
    rowMin: 0,
    rowMax: 1,
    colMin: 0,
    colMax: 4,
  },
  {
    zoneId: 'north_woods_east',
    title: '北侧小树林东段灌木带',
    searchTip: '轻拨枝叶听动静，留意灌木深处、石缝与废弃纸箱',
    terrainTag: '高隐蔽灌木',
    rowMin: 0,
    rowMax: 1,
    colMin: 5,
    colMax: 9,
  },
  {
    zoneId: 'dorm8_south_bush',
    title: '八号楼南侧灌木带',
    searchTip: '带猫条压低声音轻唤，重点拨开灌木根部和落叶堆',
    terrainTag: '高隐蔽灌木',
    rowMin: 7,
    rowMax: 9,
    colMin: 5,
    colMax: 9,
  },
  {
    zoneId: 'east_bikeshed',
    title: '东侧车棚与连廊',
    searchTip: '先查车底、柱后与雨布堆，再翻充电桩旁的纸箱',
    terrainTag: '避雨车棚',
    rowMin: 2,
    rowMax: 5,
    colMin: 9,
    colMax: 9,
  },
  {
    zoneId: 'canteen_west_corridor',
    title: '食堂西侧连廊口',
    searchTip: '查连廊柱后、水沟盖板与墙角纸箱，留意避雨脚印',
    terrainTag: '避雨车棚',
    rowMin: 5,
    rowMax: 5,
    colMin: 5,
    colMax: 5,
  },
  {
    zoneId: 'dorm10_wall',
    title: '十号楼墙根与连廊',
    searchTip: '沿宿舍墙根花坛、单元门台阶与空调外机底找',
    terrainTag: '人流通道',
    rowMin: 2,
    rowMax: 4,
    colMin: 5,
    colMax: 5,
  },
  {
    zoneId: 'dorm9_corridor',
    title: '九号楼墙根与南侧通道',
    searchTip: '问宿管与路过同学，查单元门口鞋柜边、墙根花坛',
    terrainTag: '人流通道',
    rowMin: 6,
    rowMax: 6,
    colMin: 0,
    colMax: 3,
  },
  {
    zoneId: 'dorm8_corridor',
    title: '八号楼墙根与南侧通道',
    searchTip: '沿宿舍围墙根和灌木交界处轻唤，注意空调外机下',
    terrainTag: '人流通道',
    rowMin: 6,
    rowMax: 6,
    colMin: 5,
    colMax: 8,
  },
  {
    zoneId: 'central_passage',
    title: '中央过街连廊',
    searchTip: '查连廊柱后、垃圾桶侧与地砖缝，留意学生投喂痕迹',
    terrainTag: '人流通道',
    rowMin: 6,
    rowMax: 6,
    colMin: 4,
    colMax: 4,
  },
  {
    zoneId: 'express_corner',
    title: '南门快递点墙角',
    searchTip: '翻快递纸箱堆、货架底与门口雨棚下的缝隙',
    terrainTag: '人流通道',
    rowMin: 6,
    rowMax: 6,
    colMin: 9,
    colMax: 9,
  },
  {
    zoneId: 'south_plaza',
    title: '南侧步行广场与连廊',
    searchTip: '查长椅底、宣传栏后与路灯杆基座，留意投喂碗和水碗',
    terrainTag: '人流通道',
    rowMin: 7,
    rowMax: 9,
    colMin: 0,
    colMax: 4,
  },
  {
    zoneId: 'west_walk',
    title: '西侧林荫步道',
    searchTip: '沿步道两侧草丛边、水沟盖板与座椅底查看',
    terrainTag: '人流通道',
    rowMin: 2,
    rowMax: 5,
    colMin: 0,
    colMax: 0,
  },
  {
    zoneId: 'central_field',
    title: '中心操场草坪',
    searchTip: '沿看台缝隙、器材室墙角与球场围网底查看',
    terrainTag: '人流通道',
    rowMin: 2,
    rowMax: 5,
    colMin: 1,
    colMax: 4,
  },
];

/** 95% 置信区间宽度阈值（宽度越窄，估计不确定性越低；与均值高低无关）。 */
export const CONFIDENCE_CI_THRESHOLDS = {
  high: 0.08,
  medium: 0.12,
} as const;

function assertGridCell(row: number, col: number): void {
  if (!Number.isInteger(row) || !Number.isInteger(col)) {
    throw new RangeError(`campusLandmarks: row/col 必须为整数，收到 (${row}, ${col})`);
  }
  if (row < 0 || row > 9 || col < 0 || col > 9) {
    throw new RangeError(`campusLandmarks: (${row}, ${col}) 超出 10×10 网格范围 0..9`);
  }
}

function estimateWalkMinutes(row: number, col: number): number {
  // 网格中心位于 (4.5, 4.5)，最远处约 6.4 格；映射为 1–4 分钟。
  const distance = Math.hypot(row - 4.5, col - 4.5);
  return Math.min(4, Math.max(1, Math.round(1 + distance * 0.55)));
}

/**
 * 返回指定网格单元的校园微生境地标。
 * 所有 0..9 的 (row, col) 均被 LANDMARK_ZONES 完整覆盖。
 */
export function getLandmarkForCell(row: number, col: number): LandmarkInfo {
  assertGridCell(row, col);
  const zone = LANDMARK_ZONES.find(
    (entry) =>
      row >= entry.rowMin &&
      row <= entry.rowMax &&
      col >= entry.colMin &&
      col <= entry.colMax,
  );
  if (!zone) {
    throw new Error(`campusLandmarks: 未为 (${row}, ${col}) 配置地标分区`);
  }
  return {
    zoneId: zone.zoneId,
    title: zone.title,
    searchTip: zone.searchTip,
    walkMinutesFromCenter: estimateWalkMinutes(row, col),
    terrainTag: zone.terrainTag,
    row,
    col,
    cellId: `cell_${col}_${row}`,
  };
}

/**
 * 自定义场景兜底：内置 10×10 校园地标层只覆盖 0..9；
 * 超出范围的自定义大网格返回坐标化通用地标，避免分兵/透视渲染中断。
 */
export function getLandmarkOrFallback(
  row: number,
  col: number,
  terrain: TerrainType,
): LandmarkInfo {
  if (
    Number.isInteger(row) &&
    Number.isInteger(col) &&
    row >= 0 &&
    row <= 9 &&
    col >= 0 &&
    col <= 9
  ) {
    return getLandmarkForCell(row, col);
  }
  const terrainTag: TerrainTag =
    terrain === 'shrub'
      ? '高隐蔽灌木'
      : terrain === 'cafeteria'
        ? '食物热区'
        : terrain === 'corridor'
          ? '避雨车棚'
          : '人流通道';
  return {
    zoneId: `custom_${row}_${col}`,
    title: `自定义网格 (${col}, ${row})`,
    searchTip: '按自定义地形逐格排查，留意墙根、灌木底与食物残渣',
    walkMinutesFromCenter: 2,
    terrainTag,
    row,
    col,
    cellId: `cell_${col}_${row}`,
  };
}

/**
 * 将 95% 估计区间宽度翻译为不确定性描述（不评价该点有猫概率高低）：
 * - ≤ 0.08 → 估计范围较窄
 * - ≤ 0.12 → 估计范围适中
 * - > 0.12 → 估计范围较宽
 * 非法/非有限宽度按“估计范围较宽”处理，避免 UI 崩溃。
 */
export function formatConfidenceBadge(ciWidth: number): ConfidenceBadge {
  if (!Number.isFinite(ciWidth) || ciWidth < 0) return '估计范围较宽';
  if (ciWidth <= CONFIDENCE_CI_THRESHOLDS.high) return '估计范围较窄';
  if (ciWidth <= CONFIDENCE_CI_THRESHOLDS.medium) return '估计范围适中';
  return '估计范围较宽';
}

/** 列出全部地标分区（UI 图例/配色使用）。 */
export function listLandmarkZones(): readonly LandmarkZone[] {
  return LANDMARK_ZONES;
}
