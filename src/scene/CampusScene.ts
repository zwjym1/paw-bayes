import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { buildDiorama, radial } from './diorama';
import type { ParsedTerrain, PotentialField, TerrainCell } from '../types/pawBayes';
import { feedingPoints } from './campusSliceData';
import { MAX_VOLUNTEER_COUNT, type DispatchState } from '../domain/dispatchController';
import type { PresetState } from '../app/state';
import { agentPoseAt, type RacePlan, type RaceTeamId } from '../race/raceSim';

const stone = { playground: 0xc8ad87, corridor: 0xcfcbc2, cafeteria: 0xdac6a8, shrub: 0x597c69 };
const cold = new THREE.Color(0x132b46);
const coral = new THREE.Color(0xff6b4a);
const cleared = new THREE.Color(0x94afb4);
const ROUTE_COLORS = [0xffd27a, 0xff8a5c, 0x67e8c7, 0x8ec5ff, 0xf5f0e1];
const MAX_AGENTS = 5;

export interface SceneModes {
  radar: boolean;
  xray: boolean;
  follow: boolean;
}

interface CellView {
  cell: TerrainCell;
  tile: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  halo: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  mist: THREE.Sprite;
  heat: number;
  target: number;
}

interface RippleEntry {
  mesh: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>;
  life: number;
  active: boolean;
  duration: number;
  growth: number;
}

interface RouteEntry {
  line: THREE.Line<THREE.BufferGeometry, THREE.LineDashedMaterial>;
  pulse: THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>;
  points: THREE.Vector3[];
  active: boolean;
}

interface LabelHandle {
  sprite: THREE.Sprite;
  draws: (text: string, accent?: string) => void;
}

function makeTextLabel(
  width: number,
  height: number,
  worldWidth: number,
  worldHeight: number,
): LabelHandle {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  const material = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const sprite = new THREE.Sprite(material);
  sprite.scale.set(worldWidth, worldHeight, 1);
  sprite.renderOrder = 20;
  const draws = (text: string, accent = '#ffd27a'): void => {
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = 'rgba(8, 17, 22, 0.78)';
    const radius = height * 0.32;
    ctx.beginPath();
    ctx.moveTo(radius, 2);
    ctx.lineTo(width - radius, 2);
    ctx.quadraticCurveTo(width - 2, 2, width - 2, radius);
    ctx.lineTo(width - 2, height - radius);
    ctx.quadraticCurveTo(width - 2, height - 2, width - radius, height - 2);
    ctx.lineTo(radius, height - 2);
    ctx.quadraticCurveTo(2, height - 2, 2, height - radius);
    ctx.lineTo(2, radius);
    ctx.quadraticCurveTo(2, 2, radius, 2);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(2, height * 0.055);
    ctx.stroke();
    ctx.fillStyle = '#f6f1e4';
    ctx.font = `700 ${Math.round(height * 0.5)}px "Cascadia Mono", "Segoe UI", "Microsoft YaHei", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, width / 2, height / 2 + 1, width - 28);
    texture.needsUpdate = true;
  };
  return { sprite, draws };
}

/**
 * 3D 微缩手办校园 + 无人机热感概率雷达场景。
 * 动态路径与势场替换时释放旧几何，其余资源随场景复用。
 */
export class CampusScene {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: THREE.WebGLRenderer;

  private readonly terrain: ParsedTerrain;
  private field: PotentialField;
  private readonly campus: ReturnType<typeof buildDiorama>;
  private readonly controls: OrbitControls;
  private readonly sky = radial([[0,'#1C2844'],[1,'#0E1525']]);
  private readonly glow = radial([[0,'white'],[.3,'rgba(255,255,255,.75)'],[1,'rgba(255,255,255,0)']]);
  private readonly arrows = new THREE.Group();
  private readonly stamps = new THREE.Group();
  private readonly trails = new Map<THREE.Group,THREE.Line>();
  private readonly pointerStart = new THREE.Vector2();
  private readonly pointerDown = (e: PointerEvent) => this.pointerStart.set(e.clientX,e.clientY);
  private readonly pointerUp = (e: PointerEvent) => {
    if (e.button !== 0 || Math.hypot(e.clientX-this.pointerStart.x,e.clientY-this.pointerStart.y)>5) return;
    const cell = this.pickCell(e.clientX,e.clientY);
    if (cell) this.onCellClick(cell.x,cell.y,e.clientX,e.clientY);
  };
  private readonly width: number;
  private readonly height: number;

  private readonly tracked: Array<{ dispose(): void }> = [];
  private readonly cellViews = new Map<string, CellView>();

  private readonly ripples: RippleEntry[] = [];
  private readonly routeEntries: RouteEntry[] = [];
  private readonly topBeacons: Array<{
    group: THREE.Group;
    ring: THREE.Mesh;
    beam: THREE.Mesh;
    outer: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
    label: THREE.Sprite;
    draws: LabelHandle['draws'];
    targetCell: THREE.Vector3;
    baseY: number;
    phase: number;
  }> = [];
  private readonly foodMarkers: Array<{ group: THREE.Group; ring: THREE.Mesh }> = [];
  private readonly raceAgents: Record<RaceTeamId, Array<{ group: THREE.Group; ring: THREE.Mesh }>> = {
    bayes: [],
    blind: [],
  };
  private readonly cat: THREE.Group;
  private readonly catGlowRing: THREE.Mesh<THREE.TorusGeometry, THREE.MeshBasicMaterial>;
  private readonly catBody: THREE.Group;
  private gridOverlay!: THREE.Group;
  private ambientPoints!: THREE.Points;

  private readonly stateRef: { current: PresetState | null } = { current: null };
  private readonly modes: SceneModes = { radar: false, xray: false, follow: false };
  private readonly raycaster = new THREE.Raycaster();
  private readonly pickPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -0.1);
  private readonly ndc = new THREE.Vector2();
  private readonly pointerWorld = new THREE.Vector3();

  private rafId = 0;
  private lastFrameMs = 0;
  private realTime = 0;
  private disposed = false;
  private lastViewportW = 0;
  private lastViewportH = 0;
  private lastView = { virtualH: -1, h: -1, offX: Number.NaN, offY: Number.NaN };
  private readonly tacticalBackground = new THREE.Color(0x0b1320);

  private racePlan: RacePlan | null = null;
  private raceTime = 0;
  private raceFound = false;
  private raceFoundRealTime = -1;
  private readonly overview = new THREE.Vector3(7.5, 12.6, 13.2);
  private readonly center = new THREE.Vector3(0, .15, .65);

  constructor(
    private readonly canvas: HTMLCanvasElement,
    terrain: ParsedTerrain,
    field: PotentialField,
    private readonly onCellClick: (x: number, y: number, clientX: number, clientY: number) => void,
    showCampus = true,
  ) {
    this.terrain = terrain;
    this.field = field;

    this.width = terrain.width;
    this.height = terrain.height;
    // 先用离屏 canvas 探测 WebGL：失败时直接抛出，避免 WebGLRenderer 内部 console.error 与半初始化。
    const probe = document.createElement('canvas');
    const probeGl = probe.getContext('webgl2') ?? probe.getContext('webgl');
    if (!probeGl || probeGl.isContextLost()) {
      throw new Error('campus-scene: WebGL 不可用（浏览器或设备无法创建 WebGL 上下文）');
    }
    probeGl.getExtension('WEBGL_lose_context')?.loseContext();
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
      });
    } catch (error) {
      // 交由上层切换列表模式；场景内不继续初始化半成品资源。
      throw new Error(`campus-scene: WebGL 不可用（${error instanceof Error ? error.message : String(error)}）`);
    }
    this.renderer = renderer;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight, false);
    this.lastViewportW = window.innerWidth;
    this.lastViewportH = Math.max(1, window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.track(this.sky);
    this.track(this.glow);
    this.scene.fog = new THREE.Fog(0x1c2844, 21, 48);
    this.camera = new THREE.PerspectiveCamera(34, window.innerWidth / window.innerHeight, .1, 100);
    this.camera.position.copy(this.overview);
    this.controls = this.track(new OrbitControls(this.camera,canvas));
    this.controls.target.copy(this.center);
    this.controls.enableDamping = true;
    this.controls.enablePan = false;
    this.controls.minDistance = 9;
    this.controls.maxDistance = 26;
    this.controls.minPolarAngle = .24;
    this.controls.maxPolarAngle = 1.16;
    this.controls.update();
    this.setupLights();
    // 自定义小网格只渲染地形格与概率叠层，不套用固定 10×10 的校园切片建筑。
    this.campus = showCampus
      ? this.track(buildDiorama(this.scene))
      : { topAt: () => 0, tactical: () => undefined, warmup: () => undefined, dispose: () => undefined };
    this.scene.add(this.arrows,this.stamps);
    this.buildTiles();
    this.buildTopBeacons();
    this.buildOverlays();
    this.buildRoutes();
    this.buildRipples();
    this.buildRaceActors();
    this.buildFeedingMarkers();
    this.buildAmbientMotes();
    this.cat = this.buildCat();
    this.catBody = this.cat.userData.body as THREE.Group;
    this.catGlowRing = this.cat.userData.ring as THREE.Mesh<
      THREE.TorusGeometry,
      THREE.MeshBasicMaterial
    >;
    this.scene.add(this.cat);
    this.cat.visible = false;
    this.canvas.addEventListener('pointerdown', this.pointerDown);
    this.canvas.addEventListener('pointerup', this.pointerUp);

    this.prewarmModes();
    this.lastFrameMs = performance.now();
    const loop = (now: number): void => {
      if (this.disposed) return;
      if (this.canvas.hidden) {
        this.rafId = requestAnimationFrame(loop);
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastFrameMs) / 1000));
      this.lastFrameMs = now;
      this.realTime += dt;
      this.update(dt);
      this.renderer.render(this.scene, this.camera);
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  private track<T extends { dispose(): void }>(item: T): T {
    this.tracked.push(item);
    return item;
  }

  /** 预编译并在离屏目标预热战术态几何/材质，避免首次切进 X-Ray 时首帧同步卡顿。 */
  private prewarmModes(): void {
    const tactical = this.modes.xray || this.modes.radar;
    this.campus.warmup(this.renderer, this.scene, this.camera);
    this.campus.tactical(true);
    this.campus.warmup(this.renderer, this.scene, this.camera);
    this.gridOverlay.visible = true;
    this.arrows.visible = true;
    this.ambientPoints.visible = false;
    const rippleVisibility = this.ripples.map((ripple) => ripple.mesh.visible);
    for (const ripple of this.ripples) ripple.mesh.visible = true;
    this.scene.background = this.tacticalBackground;
    const previousTarget = this.renderer.getRenderTarget();
    const warmTarget = new THREE.WebGLRenderTarget(16, 16, { samples: 4 });
    this.renderer.setRenderTarget(warmTarget);
    this.renderer.render(this.scene, this.camera);
    this.renderer.setRenderTarget(previousTarget);
    warmTarget.dispose();
    this.ripples.forEach((ripple, index) => {
      ripple.mesh.visible = rippleVisibility[index];
    });
    this.gridOverlay.visible = false;
    this.arrows.visible = false;
    this.ambientPoints.visible = true;
    this.scene.background = this.sky;
    this.campus.tactical(tactical);
  }

  private worldX(x: number): number {
    return x - (this.width - 1) / 2;
  }

  private worldZ(y: number): number {
    return y - (this.height - 1) / 2;
  }

  private cellWorld(x: number, y: number, target = new THREE.Vector3()): THREE.Vector3 {
    return target.set(this.worldX(x), 0.1, this.worldZ(y));
  }

  private buildingBaseAt(x: number, y: number): number {
    return this.campus.topAt(this.worldX(x),this.worldZ(y));
  }

  private setupLights(): void {
    const sun = new THREE.DirectionalLight(0xffe0b2,1.15);
    sun.position.set(7,10,5);
    sun.castShadow = true;
    this.track(sun.shadow);
    sun.shadow.mapSize.set(1024,1024);
    Object.assign(sun.shadow.camera,{left:-8,right:8,top:8,bottom:-8,near:1,far:40});
    sun.shadow.bias = -.0008;
    const rim = new THREE.DirectionalLight(0xa0beff,.75);
    rim.position.set(-6,7,-5);
    this.scene.add(new THREE.HemisphereLight(0x6482d6,0x3d2e32,.85),sun,rim);
  }

  private buildTiles(): void {
    const tileGeo = this.track(new THREE.BoxGeometry(.995,.1,.995));
    const plane = this.track(new THREE.PlaneGeometry(1.55,1.55).rotateX(-Math.PI/2));
    const stamp = new THREE.BufferGeometry();
    const lines = [-.44,0,-.44,.44,0,-.44, .44,0,-.44,.44,0,.44, .44,0,.44,-.44,0,.44, -.44,0,.44,-.44,0,-.44];
    const stampCanvas = document.createElement('canvas');
    stampCanvas.width = 256;
    stampCanvas.height = 100;
    const ctx = stampCanvas.getContext('2d')!;
    ctx.fillStyle = '#254555dd';
    ctx.fillRect(0,0,256,100);
    ctx.fillStyle = '#b9edea';
    ctx.font = 'bold 71px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('已清查',128,77);
    const stampMap = this.track(new THREE.CanvasTexture(stampCanvas));
    stampMap.colorSpace = THREE.SRGBColorSpace;
    const titleGeo = this.track(new THREE.PlaneGeometry(.8,.36).rotateX(-Math.PI/2));
    const titleInk = this.track(new THREE.MeshBasicMaterial({map:stampMap,transparent:true,depthWrite:false,depthTest:false}));
    this.track(stamp.setAttribute('position',new THREE.Float32BufferAttribute(lines,3)));
    const ink = this.track(new THREE.LineBasicMaterial({color:0x9ee7ea,transparent:true,opacity:.74,depthTest:false,depthWrite:false}));
    for (const cell of this.terrain.flatCells) {
      const x=this.worldX(cell.x), z=this.worldZ(cell.y);
      const tile = new THREE.Mesh(tileGeo,this.track(new THREE.MeshStandardMaterial({color:stone[cell.terrain],roughness:.92})));
      tile.position.set(x,.05,z);
      tile.receiveShadow=true;
      const halo = new THREE.Mesh(plane,this.track(new THREE.MeshBasicMaterial({map:this.glow,color:coral,transparent:true,depthWrite:false,toneMapped:false})));
      halo.position.set(x,.132,z);
      const mist = new THREE.Sprite(this.track(new THREE.SpriteMaterial({map:this.glow,color:coral,transparent:true,depthWrite:false,toneMapped:false})));
      mist.position.set(x,Math.max(this.buildingBaseAt(cell.x,cell.y),cell.terrain==='shrub'?.5:.19)+.16,z);
      mist.scale.set(1.48,.78,1);
      this.scene.add(tile,halo,mist);
      const mark = new THREE.Group();
      const frame = new THREE.LineSegments(stamp,ink);
      const title = new THREE.Mesh(titleGeo,titleInk);
      frame.renderOrder=10;
      title.renderOrder=11;
      mark.add(frame,title);
      mark.position.set(x,.14,z);
      mark.visible=false;
      this.stamps.add(mark);
      this.cellViews.set(cell.id,{cell,tile,halo,mist,target:0,heat:0});
    }
  }

  private buildTopBeacons(): void {
    for (let rank = 0; rank < MAX_VOLUNTEER_COUNT; rank += 1) {
      const group = new THREE.Group();
      const color = ROUTE_COLORS[rank];
      const ring = new THREE.Mesh(this.track(new THREE.TorusGeometry(.285,.014,6,48)),
        this.track(new THREE.MeshBasicMaterial({color,transparent:true,depthWrite:false,depthTest:false})));
      ring.rotation.x = Math.PI/2;
      const outer = new THREE.Mesh(this.track(new THREE.PlaneGeometry(1.3,1.3).rotateX(-Math.PI/2)),
        this.track(new THREE.ShaderMaterial({
          transparent:true,depthTest:false,depthWrite:false,
          uniforms:{tint:{value:new THREE.Color(color)},spread:{value:0}},
          vertexShader:`varying vec2 p; void main(){p=uv-.5;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
          fragmentShader:`varying vec2 p; uniform vec3 tint; uniform float spread;
            void main(){float d=abs(length(p)-(.26+.15*spread));
              gl_FragColor=vec4(tint, (1.-smoothstep(.004,.017+.045*spread,d))*(.95-.4*spread));
              #include <colorspace_fragment>
            }`,
        })));
      const beam = new THREE.Mesh(this.track(new THREE.CylinderGeometry(.009,.014,1,6)),
        this.track(new THREE.MeshBasicMaterial({color,transparent:true,depthTest:false,depthWrite:false,opacity:.9})));
      const label = makeTextLabel(320,96,1.7,.51);
      this.track(label.sprite.material.map!);
      this.track(label.sprite.material);
      label.sprite.center.y = 0;
      group.add(ring,outer,beam,label.sprite);
      ring.renderOrder=outer.renderOrder=beam.renderOrder=11;
      group.visible = false;
      this.scene.add(group);
      this.topBeacons.push({
        group,
        ring,
        beam,
        outer,
        label: label.sprite,
        draws: label.draws,
        targetCell: new THREE.Vector3(),
        baseY: 0.1,
        phase: rank * 1.4,
      });
    }
  }

  private buildOverlays(): void {
    this.gridOverlay = new THREE.Group();
    this.gridOverlay.visible = false;
    const y = 0.135;
    const halfW = this.width / 2;
    const halfH = this.height / 2;
    const points: number[] = [];
    for (let x = 0; x <= this.width; x += 1) {
      const wx = x - halfW;
      points.push(wx, y, -halfH, wx, y, halfH);
    }
    for (let yIndex = 0; yIndex <= this.height; yIndex += 1) {
      const wz = yIndex - halfH;
      points.push(-halfW, y, wz, halfW, y, wz);
    }
    const gridGeo = this.track(new THREE.BufferGeometry());
    gridGeo.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
    const gridMat = this.track(
      new THREE.LineBasicMaterial({ color: 0x6fe6d6, transparent: true, opacity: 0.4 }),
    );
    this.gridOverlay.add(new THREE.LineSegments(gridGeo, gridMat));
    this.scene.add(this.gridOverlay);

    this.updateArrows();
  }

  private updateArrows(): void {
    const grid = this.field.grid;
    const sample = (x:number,y:number) => grid[THREE.MathUtils.clamp(y,0,this.height-1)][THREE.MathUtils.clamp(x,0,this.width-1)].effectivePotential;
    const lines:number[]=[];
    for (const {x,y} of this.terrain.flatCells) {
      if (x % 2 || y % 2) continue;
      const a=sample(x+1,y)-sample(x-1,y), b=sample(x,y+1)-sample(x,y-1);
      const length=Math.hypot(a,b);
      if (!length) continue;
      const dx=a/length, dz=b/length, u=this.worldX(x), v=this.worldZ(y);
      const end=[u+.21*dx,.16,v+.21*dz];
      lines.push(u-.21*dx,.16,v-.21*dz,...end);
      for (const sign of [-1,1]) lines.push(...end,u+.09*dx+sign*.065*dz,.16,v+.09*dz-sign*.065*dx);
    }
    const previous=this.arrows.children[0] as THREE.LineSegments | undefined;
    const geometry=new THREE.BufferGeometry().setAttribute('position',new THREE.Float32BufferAttribute(lines,3));
    if (previous) {
      previous.geometry.dispose();
      previous.geometry=geometry;
    } else {
      this.arrows.add(new THREE.LineSegments(geometry,this.track(new THREE.LineBasicMaterial({color:0x94fff3,transparent:true,opacity:.48}))));
    }
  }

  private buildRoutes(): void {
    const sphereGeo = this.track(new THREE.SphereGeometry(0.065, 8, 6));
    for (let index = 0; index < MAX_AGENTS; index += 1) {
      const geometry = new THREE.BufferGeometry();
      const material = this.track(
        new THREE.LineDashedMaterial({
          color: ROUTE_COLORS[index % ROUTE_COLORS.length],
          dashSize: 0.16,
          gapSize: 0.1,
          transparent: true,
          opacity: 0.75,
          depthWrite: false,
        }),
      );
      const line = new THREE.Line(geometry, material);
      line.visible = false;
      line.renderOrder = 8;
      this.scene.add(line);
      const pulseMat = this.track(
        new THREE.MeshBasicMaterial({
          color: ROUTE_COLORS[index % ROUTE_COLORS.length],
          transparent: true,
          opacity: 0.95,
          depthWrite: false,
        }),
      );
      const pulse = new THREE.Mesh(sphereGeo, pulseMat);
      pulse.visible = false;
      pulse.renderOrder = 9;
      this.scene.add(pulse);
      this.routeEntries.push({ line, pulse, points: [], active: false });
    }
  }

  private pathPoints(fromX: number, fromY: number, toX: number, toY: number, y: number): THREE.Vector3[] {
    const points: THREE.Vector3[] = [];
    const push = (x: number, z: number): void => {
      points.push(new THREE.Vector3(x, y, z));
    };
    let cx = fromX;
    let cy = fromY;
    push(this.worldX(cx), this.worldZ(cy));
    while (cx !== toX) {
      cx += Math.sign(toX - cx);
      push(this.worldX(cx), this.worldZ(cy));
    }
    while (cy !== toY) {
      cy += Math.sign(toY - cy);
      push(this.worldX(cx), this.worldZ(cy));
    }
    return points;
  }

  private rebuildRoutes(state: DispatchState): void {
    const targets = state.cards;
    const start = state.kernel.preset.initialSighting;
    for (let index = 0; index < this.routeEntries.length; index += 1) {
      const entry = this.routeEntries[index];
      const target = targets.find(c => c.slotIndex === index + 1 && this.slots.has(c.slotIndex));
      if (!target || (start.x === target.col && start.y === target.row)) {
        if (entry.active) {
          entry.line.geometry.dispose();
          entry.line.geometry = new THREE.BufferGeometry();
        }
        entry.line.visible = false;
        entry.pulse.visible = false;
        entry.active = false;
        entry.points = [];
        continue;
      }
      const points = this.pathPoints(start.x, start.y, target.col, target.row, 0.19 + index * 0.012);
      const old = entry.line.geometry;
      const geometry = new THREE.BufferGeometry().setFromPoints(points);
      entry.line.geometry = geometry;
      old.dispose();
      entry.line.computeLineDistances();
      entry.line.visible = true;
      entry.line.material.opacity = 0.42;
      entry.pulse.visible = true;
      entry.active = true;
      entry.points = points;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 水波纹 / 投喂点                                                  */
  /* ---------------------------------------------------------------------- */

  private buildRipples(): void {
    const geo = this.track(new THREE.RingGeometry(0.16, 0.21, 36));
    for (let index = 0; index < 12; index += 1) {
      const mat = this.track(
        new THREE.MeshBasicMaterial({
          color: 0xffb07a,
          transparent: true,
          opacity: 0,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      const mesh = new THREE.Mesh(geo, mat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.visible = false;
      mesh.renderOrder = 7;
      this.scene.add(mesh);
      this.ripples.push({ mesh, life: 0, active: false, duration: 0.75, growth: 3.1 });
    }
  }

  private buildFeedingMarkers(): void {
    const bowlGeo = this.track(new THREE.CylinderGeometry(0.13, 0.1, 0.06, 10));
    const bowlMat = this.track(
      new THREE.MeshStandardMaterial({ color: 0xffd166, roughness: 0.45, metalness: 0.35, emissive: 0x6b4a10, emissiveIntensity: 0.3 }),
    );
    const ringGeo = this.track(new THREE.TorusGeometry(0.19, 0.016, 6, 22));
    for (let index = 0; index < feedingPoints.length; index += 1) {
      const group = new THREE.Group();
      const [x,z] = feedingPoints[index].world;
      group.position.set(x, this.campus.topAt(x,z), z);
      const bowl = new THREE.Mesh(bowlGeo, bowlMat);
      bowl.position.y = 0.04;
      bowl.castShadow = true;
      group.add(bowl);
      const ringMat = this.track(
        new THREE.MeshBasicMaterial({ color: 0xffd166, transparent: true, opacity: 0.85, depthWrite: false }),
      );
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.rotation.x = Math.PI / 2;
      ring.position.y = 0.08;
      group.add(ring);
      const fish = new THREE.Shape();
      fish.moveTo(-.17,.07);
      fish.lineTo(-.17,-.07);
      fish.lineTo(-.09,-.012);
      fish.quadraticCurveTo(.06,-.14,.17,0);
      fish.quadraticCurveTo(.06,.14,-.09,.012);
      const sign = new THREE.Mesh(this.track(new THREE.ShapeGeometry(fish)),this.track(new THREE.MeshBasicMaterial({color:0xffae52,side:THREE.DoubleSide,toneMapped:false})));
      sign.position.y=.31;
      group.add(sign);
      if (index===0) {
        const light=new THREE.PointLight(0xffae52,.65,1.35);
        light.position.y=.28;
        group.add(light);
      }
      group.visible = false;
      this.scene.add(group);
      this.foodMarkers.push({ group, ring });
    }
  }

  private buildPawn(team: RaceTeamId): { group: THREE.Group; ring: THREE.Mesh } {
    const color = team === 'bayes' ? 0xffc854 : 0xe2f5ff;
    const group = new THREE.Group();
    const dot = new THREE.Mesh(this.track(new THREE.SphereGeometry(.105,12,8)),
      this.track(new THREE.MeshBasicMaterial({color,toneMapped:false,transparent:true,depthTest:false,depthWrite:false})));
    const glow = new THREE.Sprite(this.track(new THREE.SpriteMaterial({map:this.glow,color,opacity:.68,depthTest:false,depthWrite:false})));
    glow.scale.setScalar(.68);
    dot.renderOrder=14;
    glow.renderOrder=13;
    group.add(dot,glow);
    const ringMat = this.track(
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, depthWrite: false }),
    );
    const ring = new THREE.Mesh(
      this.track(new THREE.TorusGeometry(0.16, 0.02, 5, 20)),
      ringMat,
    );
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.02;
    group.add(ring);
    group.visible = false;
    this.scene.add(group);
    const geometry=this.track(new THREE.BufferGeometry());
    geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array(3*24),3));
    geometry.setAttribute('lineDistance',new THREE.BufferAttribute(new Float32Array(24),1));
    const trail=new THREE.Line(geometry,this.track(new THREE.LineDashedMaterial({color,dashSize:.16,gapSize:team==='blind'?.1:0,transparent:true,depthTest:false,depthWrite:false})));
    trail.visible=false;
    trail.frustumCulled=false;
    trail.renderOrder=12;
    this.scene.add(trail);
    this.trails.set(group,trail);
    return { group, ring };
  }

  private buildRaceActors(): void {
    for (let index = 0; index < MAX_AGENTS; index += 1) {
      this.raceAgents.bayes.push(this.buildPawn('bayes'));
      this.raceAgents.blind.push(this.buildPawn('blind'));
    }
  }

  private buildCat(): THREE.Group {
    const group = new THREE.Group();
    const body = new THREE.Group();
    const orange = this.track(
      new THREE.MeshStandardMaterial({
        color: 0xff9a3c,
        emissive: 0xff7a1a,
        emissiveIntensity: 0.45,
        roughness: 0.55,
        flatShading: true,
      }),
    );
    const orangeDark = this.track(
      new THREE.MeshStandardMaterial({ color: 0xe27a24, roughness: 0.6, flatShading: true }),
    );
    const cream = this.track(
      new THREE.MeshStandardMaterial({ color: 0xfff0d8, roughness: 0.65, flatShading: true }),
    );
    const dark = this.track(new THREE.MeshStandardMaterial({ color: 0x2a1a12, roughness: 0.4 }));

    const torso = new THREE.Mesh(this.track(new THREE.SphereGeometry(0.2, 10, 8)), orange);
    torso.scale.set(1.05, 0.92, 1.25);
    torso.position.y = 0.22;
    torso.castShadow = true;
    body.add(torso);
    const belly = new THREE.Mesh(this.track(new THREE.SphereGeometry(0.13, 8, 6)), cream);
    belly.scale.set(0.9, 0.85, 0.8);
    belly.position.set(0, 0.18, 0.12);
    body.add(belly);

    const head = new THREE.Mesh(this.track(new THREE.SphereGeometry(0.17, 10, 8)), orange);
    head.position.set(0, 0.4, 0.15);
    head.castShadow = true;
    body.add(head);
    const muzzle = new THREE.Mesh(this.track(new THREE.SphereGeometry(0.085, 8, 6)), cream);
    muzzle.scale.set(1.15, 0.8, 0.8);
    muzzle.position.set(0, 0.35, 0.28);
    body.add(muzzle);
    const nose = new THREE.Mesh(this.track(new THREE.SphereGeometry(0.022, 6, 4)), this.track(new THREE.MeshStandardMaterial({ color: 0xff7b8a, roughness: 0.5 })));
    nose.position.set(0, 0.39, 0.345);
    body.add(nose);

    for (const side of [-1, 1]) {
      const ear = new THREE.Mesh(this.track(new THREE.ConeGeometry(0.065, 0.12, 4)), orangeDark);
      ear.position.set(side * 0.1, 0.56, 0.13);
      ear.rotation.z = side * -0.18;
      body.add(ear);
      const eye = new THREE.Mesh(this.track(new THREE.SphereGeometry(0.022, 6, 5)), dark);
      eye.position.set(side * 0.062, 0.43, 0.305);
      body.add(eye);
      const paw = new THREE.Mesh(this.track(new THREE.SphereGeometry(0.05, 6, 5)), cream);
      paw.scale.set(0.8, 0.55, 1.1);
      paw.position.set(side * 0.11, 0.04, 0.17);
      body.add(paw);
      const backPaw = new THREE.Mesh(this.track(new THREE.SphereGeometry(0.05, 6, 5)), cream);
      backPaw.scale.set(0.8, 0.55, 1.1);
      backPaw.position.set(side * 0.12, 0.04, -0.14);
      body.add(backPaw);
      const stripe = new THREE.Mesh(this.track(new THREE.BoxGeometry(0.1, 0.035, 0.06)), orangeDark);
      stripe.position.set(side * 0.08, 0.52, 0.03);
      stripe.rotation.y = side * 0.3;
      body.add(stripe);
    }
    // 尾巴
    const tailCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0, 0.25, -0.2),
      new THREE.Vector3(0.06, 0.36, -0.34),
      new THREE.Vector3(0.16, 0.52, -0.32),
      new THREE.Vector3(0.2, 0.6, -0.2),
    ]);
    const tail = new THREE.Mesh(
      this.track(new THREE.TubeGeometry(tailCurve, 10, 0.045, 6, false)),
      orange,
    );
    tail.castShadow = true;
    body.add(tail);
    // 背部虎斑
    for (let index = 0; index < 3; index += 1) {
      const mark = new THREE.Mesh(this.track(new THREE.BoxGeometry(0.18, 0.03, 0.05)), orangeDark);
      mark.position.set(0, 0.4 - index * 0.005, -0.08 - index * 0.09);
      body.add(mark);
    }

    body.scale.setScalar(0.92);
    group.add(body);

    const glowMat = this.track(
      new THREE.MeshBasicMaterial({
        color: 0xffd166,
        transparent: true,
        opacity: 0.85,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    const glowRing = new THREE.Mesh(
      this.track(new THREE.TorusGeometry(0.32, 0.028, 6, 28)),
      glowMat,
    );
    glowRing.rotation.x = Math.PI / 2;
    glowRing.position.y = 0.03;
    group.add(glowRing);

    group.userData.body = body;
    group.userData.ring = glowRing;
    group.scale.setScalar(1.04);
    group.visible = false;
    return group;
  }

  private buildAmbientMotes(): void {
    const count = 140;
    const positions = new Float32Array(count * 3);
    let seed = 4242;
    const rng = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let index = 0; index < count; index += 1) {
      positions[index * 3] = (rng() - 0.5) * 15;
      positions[index * 3 + 1] = 0.4 + rng() * 4.2;
      positions[index * 3 + 2] = (rng() - 0.5) * 15;
    }
    const geo = this.track(new THREE.BufferGeometry());
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    const mat = this.track(
      new THREE.PointsMaterial({
        color: 0xffd9a0,
        size: 0.045,
        transparent: true,
        opacity: 0.5,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    this.ambientPoints = new THREE.Points(geo, mat);
    this.scene.add(this.ambientPoints);
  }

  /* ---------------------------------------------------------------------- */
  /* 对外状态同步                                                            */
  /* ---------------------------------------------------------------------- */

  private slots = new Set<number>();

  hover(slot: number): void {
    this.topBeacons.forEach((beacon,i) => {
      const focused = slot === i+1;
      beacon.group.visible = this.slots.has(i + 1);
      beacon.group.scale.setScalar(focused ? 1.28 : 1);
      beacon.label.renderOrder = focused ? 25 : 20;
    });
  }

  setState(dispatch: DispatchState, animate = true): void {
    const { kernel: state, cards, mode } = dispatch;
    this.slots = new Set(mode === 'command' && !dispatch.found ? cards.map(c => c.slotIndex) : []);
    this.hover(0);
    this.stateRef.current = state;
    if (state.field!==this.field) {
      this.field=state.field;
      this.updateArrows();
    }
    const {labels,mean}=state.posterior;
    const max=Math.max(...mean,1e-12);
    labels.forEach((id,i)=>{
      const view=this.cellViews.get(id)!;
      view.target=mean[i]/max;
      if (!animate) view.heat=view.target;
    });
    this.terrain.flatCells.forEach((cell,i)=>this.stamps.children[i].visible=state.excluded.has(cell.id));
    this.topBeacons.forEach((beacon,rank)=>{
      const item=cards.find(c => c.slotIndex === rank + 1);
      if (!item) return;
      const {col:x,row:y,ciWidth}=item;
      beacon.draws(`${item.slotIndex} · 格(${x}, ${y})`, '#' + ROUTE_COLORS[rank].toString(16));
      beacon.outer.material.uniforms.spread.value=Math.min(1,ciWidth/.22);
      beacon.targetCell.set(this.worldX(x),.16,this.worldZ(y));
      beacon.baseY=this.buildingBaseAt(x,y);
      if (!animate) beacon.group.position.copy(beacon.targetCell);
    });
    this.rebuildRoutes(dispatch);
    this.setModes({xray: mode==='xray'});
  }

  setModes(modes: Partial<SceneModes>): void {
    const before=this.modes.xray || this.modes.radar;
    if (modes.follow===false && this.modes.follow) {
      this.camera.position.copy(this.overview);
      this.controls.target.copy(this.center);
    }
    Object.assign(this.modes,modes);
    this.controls.enabled=!this.modes.follow;
    if (before!==(this.modes.xray || this.modes.radar)) this.spawnRipple(4.5,4.5,0x38bdf8,35,.72);
    this.applyModes();
  }

  private applyModes(): void {
    const active=this.modes.radar || this.modes.xray;
    this.gridOverlay.visible=this.arrows.visible=active;
    this.ambientPoints.visible=!active;
    this.campus.tactical(active);
    this.scene.background=active ? this.tacticalBackground : this.sky;
    this.scene.fog!.color.setHex(active ? 0x0b1320 : 0x1c2844);
    this.foodMarkers.forEach(({group},i) => {
      group.visible = !active && !!feedingPoints[i].strengthByPreset[this.stateRef.current?.preset.presetId ?? ''];
    });
  }

  pickCell(clientX: number, clientY: number): { x: number; y: number } | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    this.ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.ndc, this.camera);
    const hit = this.raycaster.ray.intersectPlane(this.pickPlane, this.pointerWorld);
    if (!hit) return null;
    const gx = Math.round(hit.x + (this.width - 1) / 2);
    const gy = Math.round(hit.z + (this.height - 1) / 2);
    if (gx < 0 || gy < 0 || gx >= this.width || gy >= this.height) return null;
    return { x: gx, y: gy };
  }

  /** 把格子中心投影到浏览器客户端坐标（用于自动验收点击 3D 落点）。 */
  projectCell(x: number, y: number): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    const vector = this.cellWorld(x, y).project(this.camera);
    return {
      x: rect.left + (vector.x * 0.5 + 0.5) * rect.width,
      y: rect.top + (-vector.y * 0.5 + 0.5) * rect.height,
    };
  }

  spawnRipple(x: number, y: number, color = 0xffb07a, growth = 3.1, duration = 0.75): void {
    const entry = this.ripples.find((item) => !item.active) ?? this.ripples[0];
    entry.mesh.position.set(this.worldX(x), this.buildingBaseAt(x,y), this.worldZ(y));
    entry.mesh.scale.setScalar(0.7);
    entry.mesh.material.color.setHex(color);
    entry.mesh.material.opacity = 0.85;
    entry.mesh.visible = true;
    entry.life = 0;
    entry.active = true;
    entry.duration = duration;
    entry.growth = growth;
  }

  triggerFoundRipple(x: number, y: number): void {
    this.spawnRipple(x, y, 0xffd166, 4.2, 0.95);
    window.setTimeout(() => {
      if (!this.disposed) this.spawnRipple(x, y, 0x2ee6a6, 3.2, 0.85);
    }, 140);
  }

  /* ---------------------------------------------------------------------- */
  /* 赛跑同步                                                                */
  /* ---------------------------------------------------------------------- */

  resetRace(): void {
    for (const trail of this.trails.values()) trail.visible=false;
    this.racePlan = null;
    this.raceFound = false;
    this.raceTime = 0;
    this.raceFoundRealTime = -1;
    for (const team of ['bayes', 'blind'] as const) {
      for (const agent of this.raceAgents[team]) agent.group.visible = false;
    }
    this.cat.visible = false;
  }

  startRace(plan: RacePlan): void {
    this.racePlan = plan.winner === 'blind' ? {...plan, foundAtCell: plan.blind.foundSegment?.cell ?? null} : plan;
    this.raceFound = false;
    this.raceTime = 0;
    this.raceFoundRealTime = -1;
    this.cat.visible = false;
    for (const team of ['bayes', 'blind'] as const) {
      for (let index = 0; index < MAX_AGENTS; index += 1) {
        const agent = this.raceAgents[team][index];
        agent.group.visible = index < plan.agents;
        const pos = this.cellWorld(plan.start.x, plan.start.y);
        agent.group.position.set(pos.x, 0.1, pos.z);
        agent.ring.visible = true;
      }
    }
  }

  setRaceTime(time: number, finished: boolean): void {
    this.raceTime = time;
    if (finished && !this.raceFound) {
      this.raceFound = true;
      this.raceFoundRealTime = this.realTime;
      const plan = this.racePlan;
      if (plan?.foundAtCell) {
        this.cat.visible = true;
        const pos = this.cellWorld(plan.foundAtCell.x, plan.foundAtCell.y);
        this.cat.position.set(pos.x, 0.1, pos.z);
        this.triggerFoundRipple(plan.foundAtCell.x, plan.foundAtCell.y);
      }
    }
  }

  private updateRaceActors(dt: number): void {
    const plan = this.racePlan;
    if (!plan) return;
    for (const team of ['bayes', 'blind'] as const) {
      const agents = this.raceAgents[team];
      for (let index = 0; index < MAX_AGENTS; index += 1) {
        const agent = agents[index];
        if (!agent.group.visible) continue;
        const pose = agentPoseAt(plan[team], index, this.raceTime);
        const wx = this.worldX(pose.x);
        const wz = this.worldZ(pose.y);
        const bounce = pose.searching ? Math.sin(this.realTime * 9 + index) * 0.02 : Math.sin(this.realTime * 14 + index) * 0.03;
        agent.group.position.set(wx, .2 + Math.max(0,bounce), wz);
        const trail=this.trails.get(agent.group)!;
        trail.visible=true;
        const {position,lineDistance}=trail.geometry.attributes;
        let distance=0;
        for (let i=0;i<position.count;i++) {
          const point=agentPoseAt(plan[team],index,Math.max(0,this.raceTime-i*plan.walkMinPerCell*.4));
          const x=this.worldX(point.x), z=this.worldZ(point.y);
          if (i) distance+=Math.hypot(x-position.getX(i-1),z-position.getZ(i-1));
          position.setXYZ(i,x,.2,z);
          lineDistance.setX(i,distance);
        }
        position.needsUpdate=lineDistance.needsUpdate=true;
        agent.group.rotation.y = this.realTime * (pose.searching ? 2.4 : 7) + index;
        agent.ring.scale.setScalar(pose.searching ? 1 + Math.sin(this.realTime * 8) * 0.15 : 0.8);
        agent.ring.visible = true;
      }
    }
    if (this.raceFound && plan.foundAtCell) {
      const t = this.realTime - this.raceFoundRealTime;
      const pos = this.cellWorld(plan.foundAtCell.x, plan.foundAtCell.y);
      const jump = Math.abs(Math.sin(t * 6.4)) * 0.34;
      this.cat.position.set(pos.x, this.campus.topAt(pos.x,pos.z) + jump, pos.z);
      this.cat.rotation.y = Math.sin(t * 2.2) * 0.35;
      this.catBody.rotation.z = Math.sin(t * 6.4) * 0.06;
      const pulse = 1 + Math.sin(t * 8) * 0.12;
      this.catGlowRing.scale.setScalar(pulse);
      this.catGlowRing.material.opacity = 0.6 + Math.sin(t * 8) * 0.25;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 每帧更新                                                                */
  /* ---------------------------------------------------------------------- */

  private update(dt: number): void {
    const state = this.stateRef.current;
    const tactical=this.modes.radar || this.modes.xray;
    for (const view of this.cellViews.values()) {
      view.heat+=(view.target-view.heat)*(1-Math.exp(-dt*7));
      const {cell,heat,tile,halo,mist}=view;
      const excluded=state?.excluded.has(cell.id);
      const intensity=tactical ? heat * heat : Math.sqrt(heat);
      halo.visible=!tactical && heat>.001;
      halo.material.opacity=.52*intensity;
      mist.visible=!tactical && heat>.13;
      mist.material.opacity=.38*Math.max(0,(heat-.13)/.87)*(.84+.16*Math.sin(this.realTime*2.8+cell.x));
      if (tactical) {
        tile.material.color.copy(cold);
        tile.material.emissive.copy(cold).lerp(coral,intensity);
        if (excluded) tile.material.emissive.setHex(0x28414c);
      } else {
        tile.material.emissive.setHex(0);
        if (excluded) tile.material.color.copy(cleared);
        else tile.material.color.setHex(stone[cell.terrain]);
      }
    }

    // Top-3 标靶浮动
    for (const beacon of this.topBeacons) {
      if (!beacon.group.visible) continue;
      const target = beacon.targetCell;
      const bx = beacon.group.position.x;
      const bz = beacon.group.position.z;
      const k = 1 - Math.exp(-dt * 8);
      beacon.group.position.x = bx + (target.x - bx) * k;
      beacon.group.position.z = bz + (target.z - bz) * k;
      beacon.group.position.y = .16;
      const h=(tactical ? .55 : beacon.baseY+.62)+Math.sin(this.realTime*2.4+beacon.phase)*.045;
      beacon.label.position.y=h;
      beacon.beam.scale.y=h;
      beacon.beam.position.y=h/2;
    }

    // 分兵路径脉冲点
    for (const entry of this.routeEntries) {
      if (!entry.active || entry.points.length < 2) {
        entry.pulse.visible = false;
        continue;
      }
      const total = entry.points.length - 1;
      const progress = (this.realTime * 0.42 + this.routeEntries.indexOf(entry) * 0.17) % 1;
      const scaled = progress * total;
      const idx = Math.min(total - 1, Math.floor(scaled));
      const frac = scaled - idx;
      entry.pulse.position.lerpVectors(entry.points[idx], entry.points[idx + 1], frac);
      entry.pulse.position.y += 0.04;
      entry.pulse.visible = entry.line.visible = !this.racePlan && !tactical;
      entry.pulse.material.opacity = 0.75 + Math.sin(this.realTime * 6) * 0.2;
    }

    // 水波纹
    for (const ripple of this.ripples) {
      if (!ripple.active) continue;
      ripple.life += dt;
      const frac = ripple.life / ripple.duration;
      if (frac >= 1) {
        ripple.active = false;
        ripple.mesh.visible = false;
        continue;
      }
      const scale = 0.7 + frac * ripple.growth;
      ripple.mesh.scale.setScalar(scale);
      ripple.mesh.material.opacity = (1 - frac) * 0.8;
    }

    // 投喂点光环
    for (const marker of this.foodMarkers) {
      if (!marker.group.visible) continue;
      const pulse = 1 + Math.sin(this.realTime * 3.4) * 0.12;
      marker.ring.scale.setScalar(pulse);
      marker.group.children[2].quaternion.copy(this.camera.quaternion);
      marker.group.children.forEach((child) => {
        if (child instanceof THREE.Mesh && child.geometry instanceof THREE.TorusGeometry) {
          child.rotation.z += dt * 0.7;
        }
      });
    }

    // 环境尘埃
    this.ambientPoints.rotation.y += dt * 0.018;

    this.updateRaceActors(dt);
    this.updateCamera(dt);
  }

  private updateCamera(dt: number): void {
    if (this.modes.follow) {
      const plan=this.racePlan;
      const point=plan ? (this.raceFound && plan.foundAtCell ? plan.foundAtCell : agentPoseAt(plan.bayes,0,this.raceTime)) : this.stateRef.current?.decision.topN[0];
      if (point) {
        const focus=this.cellWorld(point.x,point.y);
        const k=1-Math.exp(-dt*3.2);
        this.controls.target.lerp(focus,k);
        this.camera.position.lerp(focus.add(new THREE.Vector3(4.4,5.8,6.6)),k);
      }
    }
    this.controls.update();
  }

  resize(area: DOMRect): void {
    const w = window.innerWidth;
    const h = Math.max(1, window.innerHeight);
    const scale = Math.min(area.width / 14.6, area.height / 10.3);
    const virtualH = Math.max(1, scale * 2 * this.overview.distanceTo(this.center) * Math.tan(17 * Math.PI / 180));
    const offX = (w - area.width) / 2 - area.left;
    const offY = (virtualH - area.height) / 2 - area.top;
    const viewTolerance = 0.01;
    if (
      Math.abs(this.lastView.virtualH - virtualH) > viewTolerance ||
      Math.abs(this.lastView.offX - offX) > viewTolerance ||
      Math.abs(this.lastView.offY - offY) > viewTolerance ||
      this.lastView.h !== h
    ) {
      this.camera.setViewOffset(w, virtualH, offX, offY, w, h);
      this.lastView = { virtualH, h, offX, offY };
    }
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    const ratioChanged = this.renderer.getPixelRatio() !== pixelRatio;
    const sizeChanged = this.lastViewportW !== w || this.lastViewportH !== h;
    if (ratioChanged) this.renderer.setPixelRatio(pixelRatio);
    if (sizeChanged) {
      this.renderer.setSize(w, h, false);
      this.lastViewportW = w;
      this.lastViewportH = h;
    }
  }

  getDebugStats(): { geometries: number; textures: number; calls: number; triangles: number } {
    return {
      geometries: this.renderer.info.memory.geometries,
      textures: this.renderer.info.memory.textures,
      calls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
    };
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    this.canvas.removeEventListener('pointerdown', this.pointerDown);
    this.canvas.removeEventListener('pointerup', this.pointerUp);
    (this.arrows.children[0] as THREE.LineSegments).geometry.dispose();
    for (const entry of this.routeEntries) entry.line.geometry.dispose();
    for (const item of this.tracked) item.dispose();
    this.tracked.length = 0;
    this.renderer.dispose();
  }
}
