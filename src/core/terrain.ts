import type {
  ParsedTerrain,
  Preset,
  SimulationConfig,
  TerrainCell,
  TerrainRegionAggregate,
  TerrainSpec,
  TerrainType,
} from '../types/pawBayes';

/**
 * 数据中出现的 4 种地形。未知字符串会被严格拒绝，避免静默吞掉数据错误。
 */
export const KNOWN_TERRAIN_TYPES: readonly TerrainType[] = [
  'playground',
  'corridor',
  'cafeteria',
  'shrub',
];

export function cellId(x: number, y: number): string {
  return `cell_${x}_${y}`;
}

function assertNonNegativeFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`terrain: ${name} 必须是非负有限数，收到 ${String(value)}`);
  }
}

/**
 * 解析地形矩阵。
 *
 * 假设:
 * - terrain[y][x]，y 为行（向南递增），x 为列（向东递增）。
 * - terrainSpecs 中定义的地形均可通行；数据里没有墙体/禁行类型。
 * - moveCostMinutes = walkMinPerCell；searchCostMinutes = search_min；
 *   traversalCostMinutes = 两者之和（移动并搜索该格的确定性代价）。
 */
export function parseTerrain(preset: Preset, config: SimulationConfig): ParsedTerrain {
  const { width, height, terrain } = preset;
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`terrain: width/height 必须为正整数，收到 ${width}×${height}`);
  }
  if (!Array.isArray(terrain) || terrain.length !== height) {
    throw new Error(`terrain: 矩阵行数 ${terrain.length} 与 height=${height} 不一致`);
  }
  assertNonNegativeFinite('walkMinPerCell', config.walkMinPerCell);

  const specs = config.terrainSpecs;
  const cells: TerrainCell[][] = [];
  const flatCells: TerrainCell[] = [];

  for (let y = 0; y < height; y += 1) {
    const row = terrain[y];
    if (!Array.isArray(row) || row.length !== width) {
      throw new Error(`terrain: 第 ${y} 行长度 ${row?.length ?? 'undefined'} 与 width=${width} 不一致`);
    }
    const cellRow: TerrainCell[] = [];
    for (let x = 0; x < width; x += 1) {
      const terrainType = row[x];
      if (!KNOWN_TERRAIN_TYPES.includes(terrainType)) {
        throw new Error(`terrain: 未知地形类型 "${String(terrainType)}" at (${x}, ${y})`);
      }
      const spec: TerrainSpec | undefined = specs[terrainType];
      if (!spec) {
        throw new Error(`terrain: terrainSpecs 缺少地形 "${terrainType}"`);
      }
      assertNonNegativeFinite(`${terrainType}.hiding`, spec.hiding);
      assertNonNegativeFinite(`${terrainType}.pod`, spec.pod);
      assertNonNegativeFinite(`${terrainType}.search_min`, spec.search_min);

      const moveCostMinutes = config.walkMinPerCell;
      const searchCostMinutes = spec.search_min;
      const cell: TerrainCell = {
        id: cellId(x, y),
        index: y * width + x,
        x,
        y,
        terrain: terrainType,
        // 数据中没有不可通行地形；只要 spec 完整即视为可通行。
        passable: true,
        hiding: spec.hiding,
        pod: spec.pod,
        moveCostMinutes,
        searchCostMinutes,
        traversalCostMinutes: moveCostMinutes + searchCostMinutes,
      };
      cellRow.push(cell);
      flatCells.push(cell);
    }
    cells.push(cellRow);
  }

  const parsed: ParsedTerrain = {
    width,
    height,
    cells,
    flatCells,
    regions: [],
    passableCount: flatCells.filter((cell) => cell.passable).length,
    specs,
    walkMinPerCell: config.walkMinPerCell,
  };
  parsed.regions = aggregateRegions(parsed);
  return parsed;
}

/**
 * 按地形类型聚合区域统计（面积占比、平均隐蔽度/发现率、搜索代价、包围盒）。
 */
export function aggregateRegions(terrain: ParsedTerrain): TerrainRegionAggregate[] {
  const totalCells = terrain.flatCells.length;
  if (totalCells === 0) return [];

  const buckets = new Map<TerrainType, TerrainCell[]>();
  for (const cell of terrain.flatCells) {
    const bucket = buckets.get(cell.terrain);
    if (bucket) bucket.push(cell);
    else buckets.set(cell.terrain, [cell]);
  }

  const orderedTypes: TerrainType[] = [
    ...KNOWN_TERRAIN_TYPES.filter((type) => buckets.has(type)),
    ...[...buckets.keys()].filter((type) => !KNOWN_TERRAIN_TYPES.includes(type)),
  ];

  return orderedTypes.map((type) => {
    const bucket = buckets.get(type)!;
    const passable = bucket.filter((cell) => cell.passable);
    const count = bucket.length;
    const sum = (fn: (cell: TerrainCell) => number): number =>
      bucket.reduce((acc, cell) => acc + fn(cell), 0);

    return {
      terrain: type,
      cellCount: count,
      passableCellCount: passable.length,
      shareOfMap: count / totalCells,
      meanHiding: sum((cell) => cell.hiding) / count,
      meanPod: sum((cell) => cell.pod) / count,
      totalSearchMinutes: sum((cell) => cell.searchCostMinutes),
      meanTraversalCostMinutes: sum((cell) => cell.traversalCostMinutes) / count,
      minX: Math.min(...bucket.map((cell) => cell.x)),
      maxX: Math.max(...bucket.map((cell) => cell.x)),
      minY: Math.min(...bucket.map((cell) => cell.y)),
      maxY: Math.max(...bucket.map((cell) => cell.y)),
    };
  });
}

export function getTerrainCell(
  terrain: ParsedTerrain,
  x: number,
  y: number,
): TerrainCell | undefined {
  if (!Number.isInteger(x) || !Number.isInteger(y)) return undefined;
  if (x < 0 || y < 0 || x >= terrain.width || y >= terrain.height) return undefined;
  return terrain.cells[y][x];
}

export function listPassableCells(terrain: ParsedTerrain): TerrainCell[] {
  return terrain.flatCells.filter((cell) => cell.passable);
}

export function manhattanDistance(
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  return Math.abs(ax - bx) + Math.abs(ay - by);
}

export function euclideanDistance(
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  return Math.hypot(ax - bx, ay - by);
}
