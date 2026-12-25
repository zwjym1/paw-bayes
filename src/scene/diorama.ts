import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { campusBuildings, bushClusters } from './campusSliceData';

export function radial(stops: [number, string][]) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  const gradient = ctx.createRadialGradient(128, 128, 0, 128, 128, 128);
  for (const [offset, color] of stops) gradient.addColorStop(offset, color);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 256, 256);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function contains(points: [number, number][], x: number, z: number) {
  let inside = false;
  points.forEach(([a,b], i) => {
    const [c,d] = points[(i+1)%points.length];
    if ((b > z) !== (d > z) && x < a + (z-b)*(c-a)/(d-b)) inside = !inside;
  });
  return inside;
}

export function buildDiorama(scene: THREE.Scene) {
  const details = new THREE.Group();
  const edges = new THREE.Group();
  const walls = new THREE.Group();
  scene.add(details, edges, walls);
  const matte = (color: number) => new THREE.MeshStandardMaterial({color, roughness: 0.88, metalness: 0.04});
  const base = new THREE.Mesh(new RoundedBoxGeometry(10.32, .48, 10.32, 3, .12), matte(0x2c3545));
  base.position.y = -.18;
  scene.add(base);
  const slab = new THREE.Mesh(new RoundedBoxGeometry(10.19, .12, 10.19, 2, .05), matte(0xcfcbc2));
  slab.position.y = .035;
  details.add(slab);
  const ghost = new THREE.MeshBasicMaterial({color: 0x152338, transparent: true, opacity: .2, depthWrite: false});
  const outline = new THREE.LineBasicMaterial({color: 0x38bdf8, transparent: true, opacity: .72, depthWrite: false});
  const panes: THREE.Matrix4[] = [];
  const dummy = new THREE.Object3D();
  const footprints: {points: [number,number][]; top:number}[] = [];
  const topAt = (x:number,z:number) => footprints.find(f => contains(f.points,x,z))?.top ?? .14;
  let seed = 9137;
  const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  for (const {footprint: points, category, heightLevel} of campusBuildings) {
    const shape = new THREE.Shape(points.map(([x,z]) => new THREE.Vector2(x,-z)));
    if (category === 'green' || category === 'path') {
      const path = category === 'path';
      const floor = new THREE.Mesh(new THREE.ShapeGeometry(shape).rotateX(-Math.PI/2), matte(path ? 0xe8ddc8 : 0x719477));
      floor.position.y = path ? .12 : .11;
      floor.receiveShadow = true;
      details.add(floor);
      continue;
    }
    const canteen = category === 'canteen';
    const h = Math.min(.57, heightLevel * .70);
    const shelter = category === 'shelter';
    const geometry = new THREE.ExtrudeGeometry(shape,{depth:h,bevelEnabled:false}).rotateX(-Math.PI/2).translate(0,.1,0);
    const wall = new THREE.Mesh(geometry,matte(canteen ? 0xeae3d7 : 0xddd6c9));
    wall.material.visible = !shelter;
    wall.userData.solid = wall.material;
    if (shelter) {
      for (const [x,z] of points) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(.034,h,.034),matte(0xddd6c9));
        post.position.set(x,.1+h/2,z);
        details.add(post);
      }
    }
    wall.castShadow = wall.receiveShadow = true;
    walls.add(wall);
    edges.add(new THREE.LineSegments(new THREE.EdgesGeometry(geometry,18),outline));
    const roofGeo = new THREE.ExtrudeGeometry(shape,{depth:.052,bevelSize:.028,bevelThickness:.018,bevelSegments:1}).rotateX(-Math.PI/2);
    const roof = new THREE.Mesh(roofGeo,matte(canteen ? 0xc66e5e : shelter ? 0x8fa8ad : 0x5a657a));
    roof.position.y = .1+h;
    details.add(roof);
    footprints.push({points,top:h+.2});
    let entryLength = 0;
    const entrance = new THREE.Group();
    points.forEach(([x,z],i) => {
      const [u,v] = points[(i+1)%points.length];
      const dx=u-x, dz=v-z, length=Math.hypot(dx,dz);
      if (length < .2) return;
      const angle = -Math.atan2(dz,dx);
      if (canteen && length > entryLength) {
        const sign = contains(points,(x+u)/2-.02*dz/length,(z+v)/2+.02*dx/length) ? -1 : 1;
        entrance.position.set((x+u)/2,.1,(z+v)/2);
        entrance.rotation.y = angle + (sign < 0 ? Math.PI : 0);
        entryLength = length;
      }
      if (category !== 'dorm') return;
      const cols = Math.floor(length/.21), rows = Math.max(1,Math.round(h/.18));
      for (let row=0; row<rows; row++) for (let col=0; col<cols; col++) {
        const t = (col+.5)/cols;
        dummy.position.set(x+dx*t,.1+h*(row+.5)/rows,z+dz*t);
        dummy.rotation.y = angle;
        dummy.updateMatrix();
        panes.push(dummy.matrix.clone());
      }
    });
    if (canteen && entryLength) {
      const awning = new THREE.Mesh(new THREE.BoxGeometry(Math.min(.86,entryLength),.05,.32),new THREE.MeshStandardMaterial({color:0xc66e5e,emissive:0xffae52,emissiveIntensity:.65}));
      awning.position.set(0,.24,.15);
      const light = new THREE.PointLight(0xffae52,1.2,1.6);
      light.position.set(0,.23,.38);
      entrance.add(awning,light);
      details.add(entrance);
    }
  }
  // 实例颜色同时控制自发光，避免暗窗也被点亮。
  const glass = new THREE.MeshStandardMaterial({emissive:0xffba49,emissiveIntensity:1.15});
  glass.onBeforeCompile = shader => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <emissivemap_fragment>', 'totalEmissiveRadiance *= step(0.5, vColor.r);');
  };
  const windows = new THREE.InstancedMesh(new THREE.BoxGeometry(.112,.084,.022),glass,panes.length);
  panes.forEach((matrix,i) => {
    windows.setMatrixAt(i,matrix);
    windows.setColorAt(i,new THREE.Color(random()<.6 ? 0xffd580 : 0x2b364b));
  });
  details.add(windows);
  const shrubs = bushClusters.flatMap(cluster => cluster.cells);
  const bushes = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1,0),new THREE.MeshStandardMaterial({roughness:.92,flatShading:true}),shrubs.length*8);
  bushes.count=0;
  for (const [row,col] of shrubs) {
    for (let i=0;i<8;i++) {
      const x=col-4.5+(random()-.5)*.76, z=row-4.5+(random()-.5)*.76;
      if (topAt(x,z)>.14) continue;
      const r=.14+random()*.13;
      dummy.position.set(x,.15+r*.35,z);
      dummy.scale.set(r,r*.9,r*.87);
      dummy.rotation.y=random()*Math.PI;
      dummy.updateMatrix();
      bushes.setMatrixAt(bushes.count,dummy.matrix);
      bushes.setColorAt(bushes.count++,new THREE.Color(i%2 ? 0x2f5249 : 0x3f6d5b));
    }
  }
  bushes.castShadow=true;
  details.add(bushes);
  return {
    topAt,
    tactical(active:boolean) {
      details.visible=!active;
      edges.visible=active;
      walls.children.forEach(wall=>{
        (wall as THREE.Mesh).material=active ? ghost : wall.userData.solid;
        wall.castShadow=!active;
      });
    },
    warmup(renderer: THREE.WebGLRenderer, targetScene: THREE.Scene, camera: THREE.Camera) {
      // 把只在 X-Ray 使用的 ghost 材质挂到临时网格上，随场景一起预编译着色器，
      // 避免首次打开 X-Ray 时才同步编译导致一百多毫秒的卡顿。
      const probe = new THREE.Mesh(new THREE.BoxGeometry(0.01, 0.01, 0.01), ghost);
      targetScene.add(probe);
      try {
        renderer.compile(targetScene, camera);
      } finally {
        targetScene.remove(probe);
        probe.geometry.dispose();
      }
    },
    dispose() {
      ghost.dispose();
      outline.dispose();
      walls.children.forEach(wall=>wall.userData.solid.dispose());
      for (const root of [details,edges,base]) root.traverse(node=>{
        if (node instanceof THREE.InstancedMesh) node.dispose();
        if (node instanceof THREE.Mesh || node instanceof THREE.LineSegments) {
          node.geometry.dispose();
          if (node.material!==outline) node.material.dispose();
        }
      });
      walls.children.forEach(wall=>(wall as THREE.Mesh).geometry.dispose());
    },
  };
}
