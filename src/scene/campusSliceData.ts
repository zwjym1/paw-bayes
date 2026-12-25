/**
 * PawBayes 校园 150m 局部切片（静态离线数据，禁止运行时加载外部底图）。
 *
 * 数据来源: OpenStreetMap © OpenStreetMap contributors (ODbL 1.0)，
 * 取齐鲁工业大学长清校区第二食堂 / 八号楼 / 九号楼 / 十号楼 / 菜鸟驿站 / 自行车棚周边，
 * 顶点已抽稀并归一化到 Kernel A 10×10 网格世界坐标 [-5, 5] × [-5, 5]（每格 1.0 × 1.0）。
 * 语义对齐: 食堂覆盖 preset_1 的高食物势场格群（含 cafeteria 与食物源投喂点），
 * 三栋宿舍与两处避雨点覆盖 corridor 人流格，绿化带覆盖全部 shrub 高隐蔽格。
 * 坐标约定: footprint 为 [x(东), z(南)]；occupiedCells / 锚点为 [row, col]，
 * 对应 Kernel A cell id = cell_<col>_<row>，中心世界坐标 [col - 4.5, row - 4.5]。
 */

export type CampusCategory = 'canteen' | 'dorm' | 'shelter' | 'green' | 'path';

/** [row, col]，与 Kernel A terrain[row][col] 一致；cell id 为 cell_<col>_<row>。 */
export type CellRC = [row: number, col: number];

export interface CampusSliceFeature {
  id: string;
  name: string;
  category: CampusCategory;
  /** 归一化二维顶点 [x, z]，范围 [-5, 5] */
  footprint: Array<[number, number]>;
  /** 归一化高度层级 0..1 */
  heightLevel: number;
  /** 覆盖的 Kernel A 10×10 网格单元 [row, col] */
  occupiedCells: CellRC[];
}

export interface CampusFeedingAnchor {
  id: string;
  title: string;
  row: number;
  col: number;
  cellId: string;
  /** Kernel A 单元格中心世界坐标 [x, z] */
  world: [number, number];
  /** 与 Kernel A foodSources 逐项对齐的强度（按 preset） */
  strengthByPreset: Partial<Record<string, number>>;
}

export interface BushClusterAnchor {
  id: string;
  title: string;
  anchorCell: CellRC;
  worldCenter: [number, number];
  cells: CellRC[];
}

export const CAMPUS_SLICE_META = {
  source: 'OpenStreetMap (ODbL 1.0) · 齐鲁工业大学长清校区',
  sliceMeters: 150,
  gridSize: 10,
  worldExtent: [-5, 5] as [number, number],
  metersPerCell: 15,
  osmIds: [1038721041, 1038721043, 1038721044, 1038721045, 1038721042, 1125553205],
} as const;

/** 建筑/构筑物/绿化/步道统一切片要素（共 14 项：食堂 1 + 宿舍 3 + 避雨点 2 + 绿化带 2 + 步道 6）。 */
export const campusBuildings: CampusSliceFeature[] = [
  {
    id: 'canteen_second', name: '第二食堂', category: 'canteen',
    heightLevel: 0.62,
    footprint: [[3.23, -1.83], [3.23, -1.37], [3.84, -1.37], [3.83, 0.84], [1.16, 0.83], [1.17, -1.84]],
    occupiedCells: [[3, 6], [3, 7], [3, 8], [4, 6], [4, 7], [4, 8], [5, 6], [5, 7], [5, 8]],
  },
  {
    id: 'dorm_9', name: '九号楼', category: 'dorm',
    heightLevel: 0.82,
    footprint: [[-4.83, 1.15], [-1.15, 1.19], [-1.17, 1.85], [-4.85, 1.81]],
    occupiedCells: [[6, 0], [6, 1], [6, 2], [6, 3]],
  },
  {
    id: 'dorm_10', name: '十号楼', category: 'dorm',
    heightLevel: 0.78,
    footprint: [[0.85, -0.17], [0.81, -2.85], [0.15, -2.83], [0.19, -0.15]],
    occupiedCells: [[2, 5], [3, 5], [4, 5]],
  },
  {
    id: 'dorm_8', name: '八号楼', category: 'dorm',
    heightLevel: 0.8,
    footprint: [[0.17, 1.15], [3.85, 1.19], [3.83, 1.85], [0.15, 1.81]],
    occupiedCells: [[6, 5], [6, 6], [6, 7], [6, 8]],
  },
  {
    id: 'shelter_east_bikeshed', name: '东侧车棚与连廊', category: 'shelter',
    heightLevel: 0.24,
    footprint: [[4.52, 0.85], [4.55, -0.8], [4.85, -0.81], [4.78, -2.02], [4.47, -1.99], [4.36, -2.85], [4.15, -2.85], [4.27, -1.46], [4.3, 0.81]],
    occupiedCells: [[2, 9], [3, 9], [4, 9], [5, 9]],
  },
  {
    id: 'shelter_express', name: '菜鸟驿站', category: 'shelter',
    heightLevel: 0.2,
    footprint: [[4.17, 1.16], [4.86, 1.19], [4.85, 1.84], [4.16, 1.81]],
    occupiedCells: [[6, 9]],
  },
  {
    id: 'green_north_woods', name: '北侧小树林灌木带', category: 'green',
    heightLevel: 0.16,
    footprint: [[-4.92, -4.92], [-3.2, -4.86], [-1.4, -4.93], [0.6, -4.85], [2.5, -4.92], [4.92, -4.88], [4.9, -3.75], [4.2, -3.2], [3.1, -3.08], [2, -3.22], [0.8, -3.06], [-0.4, -3.18], [-1.6, -3.06], [-2.8, -3.22], [-3.9, -3.08], [-4.88, -3.4]],
    occupiedCells: [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4], [0, 5], [0, 6], [0, 7], [0, 8], [0, 9], [1, 0], [1, 1], [1, 2], [1, 3], [1, 4], [1, 5], [1, 6], [1, 7], [1, 8], [1, 9]],
  },
  {
    id: 'green_dorm8_south', name: '八号楼南侧灌木带', category: 'green',
    heightLevel: 0.18,
    footprint: [[0.08, 3.1], [0.22, 2.42], [1, 2.12], [2.1, 2.08], [3.2, 2.18], [4.4, 2.08], [4.92, 2.5], [4.9, 3.5], [4.7, 4.2], [4.92, 4.92], [3.6, 4.88], [2.4, 4.94], [1.2, 4.86], [0.2, 4.92], [0.1, 4.1]],
    occupiedCells: [[7, 5], [7, 6], [7, 7], [7, 8], [7, 9], [8, 5], [8, 6], [8, 7], [8, 8], [8, 9], [9, 5], [9, 6], [9, 7], [9, 8], [9, 9]],
  },
  {
    id: 'path_north_lawn', name: '食堂北侧林荫步道', category: 'path',
    heightLevel: 0.06,
    footprint: [[1.12, -2.9], [2.4, -2.94], [3.88, -2.88], [3.86, -2.52], [2.5, -2.48], [1.14, -2.54]],
    occupiedCells: [[2, 6], [2, 7], [2, 8]],
  },
  {
    id: 'path_west_corridor', name: '西侧林荫连廊', category: 'path',
    heightLevel: 0.06,
    footprint: [[-4.9, -2.9], [-4.36, -2.88], [-4.34, 0.6], [-4.9, 0.86]],
    occupiedCells: [[2, 0], [3, 0], [4, 0], [5, 0]],
  },
  {
    id: 'path_canteen_west', name: '食堂西侧连廊口', category: 'path',
    heightLevel: 0.05,
    footprint: [[0.18, 0.16], [0.84, 0.14], [0.86, 0.86], [0.2, 0.88]],
    occupiedCells: [[5, 5]],
  },
  {
    id: 'path_central_link', name: '中央过街连廊', category: 'path',
    heightLevel: 0.05,
    footprint: [[-0.86, 1.1], [-0.34, 1.12], [-0.32, 1.9], [-0.88, 1.88]],
    occupiedCells: [[6, 4]],
  },
  {
    id: 'path_south_horizontal', name: '南侧横向步道', category: 'path',
    heightLevel: 0.06,
    footprint: [[-4.92, 2.2], [-3.4, 2.14], [-2, 2.2], [-1.14, 2.18], [-1.12, 2.7], [-2.2, 2.74], [-3.5, 2.68], [-4.92, 2.74]],
    occupiedCells: [[7, 0], [7, 1], [7, 2], [7, 3]],
  },
  {
    id: 'path_south_vertical', name: '南侧纵向步道', category: 'path',
    heightLevel: 0.06,
    footprint: [[-0.88, 2.1], [-0.32, 2.12], [-0.34, 4.9], [-0.86, 4.88]],
    occupiedCells: [[7, 4], [8, 4], [9, 4]],
  },
];

/** 兼容旧场景导入名（6.3a 重构后可直接改用 campusBuildings）。 */
export const campusSlice = campusBuildings;

/** 与 Kernel A foodSources 一一对应的投喂点锚点（row/col 与 cellId 精确对齐）。 */
export const feedingPoints: CampusFeedingAnchor[] = [
  { id: 'feeding_canteen_backdoor', title: '食堂后门垃圾站投喂点', row: 4, col: 7, cellId: 'cell_7_4', world: [2.5, -0.5], strengthByPreset: {"preset_1": 1, "preset_2": 0.5, "preset_3": 1.6} },
  { id: 'feeding_canteen_east', title: '食堂东侧卸货口投喂点', row: 4, col: 8, cellId: 'cell_8_4', world: [3.5, -0.5], strengthByPreset: {"preset_3": 1.6} },
  { id: 'feeding_canteen_south', title: '食堂后门墙根投喂点', row: 5, col: 8, cellId: 'cell_8_5', world: [3.5, 0.5], strengthByPreset: {"preset_1": 0.9, "preset_3": 1.4} },
];

/** 与 Kernel A shrub 高隐蔽格群一一对应的灌木锚点（覆盖全部 35 个 shrub 格）。 */
export const bushClusters: BushClusterAnchor[] = [
  {
    id: 'bush_north_woods', title: '北侧小树林灌木带', anchorCell: [1, 4],
    worldCenter: [0, -4],
    cells: [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4], [0, 5], [0, 6], [0, 7], [0, 8], [0, 9], [1, 0], [1, 1], [1, 2], [1, 3], [1, 4], [1, 5], [1, 6], [1, 7], [1, 8], [1, 9]],
  },
  {
    id: 'bush_dorm8_south', title: '八号楼南侧灌木带', anchorCell: [8, 7],
    worldCenter: [2.5, 3.5],
    cells: [[7, 5], [7, 6], [7, 7], [7, 8], [7, 9], [8, 5], [8, 6], [8, 7], [8, 8], [8, 9], [9, 5], [9, 6], [9, 7], [9, 8], [9, 9]],
  },
];

export type { CampusSliceFeature as CampusSliceBuilding };
