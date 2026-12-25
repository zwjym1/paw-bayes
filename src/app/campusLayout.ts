import type { ParsedTerrain, TerrainCell } from '../types/pawBayes';

export interface CellRect {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** 食堂占据所有 cafeteria 地形格的包围盒。 */
export function getCafeteriaBounds(terrain: ParsedTerrain): CellRect | null {
  const cells = terrain.flatCells.filter((cell) => cell.terrain === 'cafeteria');
  if (cells.length === 0) return null;
  return {
    minX: Math.min(...cells.map((cell) => cell.x)),
    maxX: Math.max(...cells.map((cell) => cell.x)),
    minY: Math.min(...cells.map((cell) => cell.y)),
    maxY: Math.max(...cells.map((cell) => cell.y)),
  };
}

/**
 * 宿舍占据左下角 2×2 的 corridor 格（10×10 时为 x∈[0,1], y∈[8,9]）。
 * 自定义小地图找不到足够 corridor 格时返回 null。
 */
export function getDormBounds(terrain: ParsedTerrain): CellRect | null {
  if (terrain.width < 6 || terrain.height < 6) return null;
  const rect: CellRect = {
    minX: 0,
    maxX: 1,
    minY: terrain.height - 2,
    maxY: terrain.height - 1,
  };
  for (let y = rect.minY; y <= rect.maxY; y += 1) {
    for (let x = rect.minX; x <= rect.maxX; x += 1) {
      if (terrain.cells[y]?.[x]?.terrain !== 'corridor') return null;
    }
  }
  return rect;
}

export function rectContains(rect: CellRect | null, x: number, y: number): boolean {
  if (!rect) return false;
  return x >= rect.minX && x <= rect.maxX && y >= rect.minY && y <= rect.maxY;
}

/** 建筑死角：紧贴食堂/宿舍的走廊格，是猫喜欢的隐蔽过渡带。 */
export function isDeadCornerCell(terrain: ParsedTerrain, cell: TerrainCell): boolean {
  if (cell.terrain !== 'corridor') return false;
  const cafeteria = getCafeteriaBounds(terrain);
  const dorm = getDormBounds(terrain);
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      if (dx === 0 && dy === 0) continue;
      const nx = cell.x + dx;
      const ny = cell.y + dy;
      if (rectContains(cafeteria, nx, ny) || rectContains(dorm, nx, ny)) return true;
    }
  }
  return false;
}
