/**
 * 浏览器端：紧凑格表 → three 场景（RENDER-SPEC §6–§8）。
 *
 * 负责：解析格表、调 mesh.ts 生成面缓冲、建不透明 / 半透明网格、描边与地面。
 * 不负责：画布与渲染循环（page/main.ts）、DOM。不碰 DOM，所以在 Node 里可测。
 */

import * as THREE from 'three';

import { sceneLighting, type SceneLighting } from './lighting.ts';
import { LIGHT_STRIDE, meshScene, PAINT, parseScene, SURFACE } from '../mesh.ts';
import type { FaceGroup, MeshModelPack } from '../mesh.ts';

const BACKGROUND = 0xeeeae2;
const GROUND_COLOR = 0xcccac2;
const EDGE_COLOR = 0x000000;
const EDGE_OPACITY = 0.18;
const TRANSPARENT_OPACITY = 0.45;
const TEXTURED_TRANSPARENT_OPACITY = 0.92;

export interface BuiltScene {
  readonly scene: THREE.Scene;
  readonly faceCount: number;
  readonly illuminate?: SceneLighting['set'];
}

function byteColor(hex: number): THREE.Color {
  return new THREE.Color(((hex >> 16) & 0xff) / 255, ((hex >> 8) & 0xff) / 255, (hex & 0xff) / 255);
}

function packTexture(pack: MeshModelPack): THREE.DataTexture {
  const texture = new THREE.DataTexture(pack.atlas.rgba, pack.atlas.width, pack.atlas.height, THREE.RGBAFormat);
  texture.colorSpace = THREE.NoColorSpace;
  texture.magFilter = THREE.NearestFilter;
  texture.minFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.flipY = false;
  texture.needsUpdate = true;
  return texture;
}

function geometryOf(group: FaceGroup): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(group.positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(group.colors, 3, true));
  geometry.setAttribute('uv', new THREE.BufferAttribute(group.uvs, 2));
  if (group.light) geometry.setAttribute('pgLight', new THREE.BufferAttribute(group.light, 3, true));
  geometry.setIndex(new THREE.BufferAttribute(group.indices, 1));
  return geometry;
}

/** 无外部资源时用世界坐标绘制接缝、木纹与书脊。按像素足迹淡出细纹，避免远景闪烁。 */
function addSurfaceDetail(material: THREE.MeshLambertMaterial, field: boolean): void {
  material.onBeforeCompile = (shader) => {
    const varyings = 'varying vec3 pgPoint;\nvarying vec3 pgNormal;\nvarying vec2 pgSurface;\n';
    shader.vertexShader =
      varyings +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        `
      #include <begin_vertex>
      pgPoint=position;
      pgNormal=abs(normal);
      pgSurface=uv;
    `,
      );
    shader.fragmentShader =
      varyings +
      `
      float pgNoise(vec2 cell) {
        vec3 p=fract(vec3(cell.xyx)*vec3(0.1031,0.1030,0.0973));
        p+=dot(p,p.yzx+33.33);
        return fract((p.x+p.y)*p.z)-0.5;
      }
      float pgSeam(vec2 p, vec2 aa) {
        vec2 edge=abs(fract(p+0.5)-0.5);
        vec2 s=1.0-smoothstep(vec2(0.002),max(aa,vec2(0.022)),edge);
        return max(s.x,s.y);
      }
    ` +
      shader.fragmentShader.replace(
        '#include <color_fragment>',
        `
      #include <color_fragment>
      vec2 p = pgNormal.y>0.5 ? pgPoint.xz : vec2(pgNormal.x>0.5?pgPoint.z:pgPoint.x,pgPoint.y);
      vec2 aa = fwidth(p);
      float scale = max(aa.x,aa.y);
      float fine = 1.0-smoothstep(0.025,0.13,scale);
      float mid = 1.0-smoothstep(0.08,0.35,scale);
      float grain = pgNoise(floor(p*14.0));
      vec2 local = fract(p);
      float factor = 1.0+mid*(0.055*pgNoise(floor(p))-0.046*pgSeam(p,aa))+fine*0.038*grain;
      int kind = int(pgSurface.x+0.5);
      if (kind==${String(SURFACE.plank)} || kind==${String(SURFACE.beam)} || kind==${String(SURFACE.door)}) {
        bool vertical = kind==${String(SURFACE.door)} || (kind==${String(SURFACE.beam)} && pgSurface.y<0.5 && pgNormal.y<0.5);
        vec2 board = vertical ? p.yx : p;
        vec2 gap = vertical ? aa.yx : aa;
        float n = kind==${String(SURFACE.beam)}?1.0:4.0;
        vec2 piece = board*vec2(0.5,n);
        piece.x+=0.5*mod(floor(piece.y),2.0);
        factor += fine*(0.11*pgNoise(floor(piece))-0.14*pgSeam(piece,gap*vec2(0.5,n))
          +0.09*pgNoise(floor(board*vec2(3.0,22.0))));
        if(kind==${String(SURFACE.door)} && pgNormal.y<0.5 && min(local.x,1.0-local.x)<0.09) factor*=0.7;
      } else if (kind==${String(SURFACE.masonry)} || kind==${String(SURFACE.tile)}) {
        vec2 count = kind==${String(SURFACE.tile)}?vec2(2.0,3.0):vec2(1.0,2.0);
        vec2 brick = p*count;
        brick.x+=0.5*mod(floor(brick.y),2.0);
        factor+=fine*(0.15*pgNoise(floor(brick))-0.2*pgSeam(brick,aa*count));
      } else if (kind==${String(SURFACE.books)} && pgNormal.y<0.5) {
        vec2 book=p*vec2(8.0,2.0);
        float pick=pgNoise(floor(book));
        if (fract(book.y)>0.14 && fract(book.y)<0.91+0.16*pick) {
          diffuseColor.rgb = pick<0.0 ? vec3(0.22,0.35,0.35) : vec3(0.64,0.32,0.19);
          factor+=pick*0.47-0.25*pgSeam(book,aa*vec2(8.0,2.0));
          if (abs(fract(book.y)-0.33)<0.055) diffuseColor.rgb=vec3(0.82,0.66,0.35);
        }
      } else if (${field ? 'false' : 'true'} && kind==${String(SURFACE.light)}) {
        diffuseColor.rgb *= 0.46;
        totalEmissiveRadiance += vec3(0.85,0.60,0.24);
      } else if (kind==${String(SURFACE.foliage)}) {
        diffuseColor.rgb*=vec3(0.72,0.76,0.92);
        factor+=fine*0.17*pgNoise(floor(p*6.0));
      }
      diffuseColor.rgb*=factor;
    `,
      );
  };
}

function addGround(
  scene: THREE.Scene,
  minX: number,
  minY: number,
  minZ: number,
  sx: number,
  sz: number,
  lighting?: SceneLighting,
): void {
  const width = 6 * Math.max(sx, sz) + 24;
  const depth = width;
  const geometry = new THREE.PlaneGeometry(width, depth);
  const material = new THREE.MeshLambertMaterial({ color: byteColor(GROUND_COLOR) });
  lighting?.add(material, true);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.receiveShadow = true;
  mesh.rotation.x = -Math.PI / 2;
  // 负坐标来自显式地下剖面。投影面必须降到最低格以下，否则会遮住坑内实物。
  mesh.position.set(minX + sx / 2, minY < 0 ? minY - 0.01 : 0.99, minZ + sz / 2);
  scene.add(mesh);
}

/** 从紧凑格表建立完整场景：背景、地面、不透明网格（含描边）、半透明网格。 */
export function buildSceneFromBuffer(buffer: Uint8Array, pack?: MeshModelPack, lights?: Uint8Array): BuiltScene {
  const parsed = parseScene(buffer);
  const mesh = meshScene(parsed, pack, lights?.subarray(0, parsed.cellCount * LIGHT_STRIDE));
  const scene = new THREE.Scene();
  scene.background = byteColor(BACKGROUND);
  const sun = new THREE.DirectionalLight(0xfff3df, Math.PI * 0.36);
  const lighting = lights ? sceneLighting(scene, sun, parsed, lights) : undefined;
  addGround(scene, parsed.origin[0], parsed.origin[1], parsed.origin[2], parsed.size[0], parsed.size[2], lighting);
  const [w, h, d] = parsed.size;
  const [x, y, z] = parsed.origin;
  const radius = 0.56 * Math.hypot(w, h, d) + 2;
  sun.target.position.set(x + w / 2, y + h / 2, z + d / 2);
  sun.position.copy(sun.target.position).addScaledVector(new THREE.Vector3(-0.55, 1, 0.45), radius * 2);
  Object.assign(sun.shadow.camera, {
    left: -radius,
    right: radius,
    top: radius,
    bottom: -radius,
    near: 0.1,
    far: radius * 5,
  });
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.normalBias = 0.025;
  sun.shadow.bias = -0.0003;
  sun.castShadow = true;
  scene.add(sun, sun.target, new THREE.AmbientLight(0xf6f8ff, Math.PI * 0.93));
  // 只给存档中真正存在的灯加暖光，限制光源数以控制软件渲染成本。
  let count = 0;
  if (!lighting)
    for (const cell of parsed.cells) {
      const entry = parsed.palette[cell.palette];
      if (entry?.surface !== SURFACE.light) continue;
      // 近处木梁距离灯芯仅约半格，控制高光，同时保留桌面暖色渐变。
      const lamp = new THREE.PointLight(0xffc27a, 7, 6, 1.5);
      const center = entry.paint === PAINT.lantern ? (entry.params[0] === 1 ? 7.5 : 4.5) / 16 : 0.4;
      lamp.position.set(x + cell.dx + 0.5, y + cell.dy + center, z + cell.dz + 0.5);
      scene.add(lamp);
      if (++count >= 6) break;
    }
  const texture = pack === undefined ? undefined : packTexture(pack);

  if (mesh.opaque.indices.length > 0) {
    const geometry = geometryOf(mesh.opaque);
    geometry.computeVertexNormals();
    const material = new THREE.MeshLambertMaterial({
      vertexColors: true,
      side: THREE.DoubleSide,
      ...(texture === undefined ? {} : { map: texture, alphaTest: 0.01 }),
    });
    if (texture === undefined) addSurfaceDetail(material, !!lighting);
    lighting?.add(material);
    const solid = new THREE.Mesh(geometry, material);
    solid.castShadow = true;
    solid.receiveShadow = true;
    scene.add(solid);
    const edges = new THREE.EdgesGeometry(geometry, 1);
    scene.add(
      new THREE.LineSegments(
        edges,
        new THREE.LineBasicMaterial({ color: byteColor(EDGE_COLOR), transparent: true, opacity: EDGE_OPACITY }),
      ),
    );
  }
  if (mesh.transparent.indices.length > 0) {
    const geometry = geometryOf(mesh.transparent);
    const material = new THREE.MeshBasicMaterial({
      vertexColors: true,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: texture === undefined ? TRANSPARENT_OPACITY : TEXTURED_TRANSPARENT_OPACITY,
      depthWrite: false,
      ...(texture === undefined ? {} : { map: texture, alphaTest: 0.01 }),
    });
    lighting?.add(material);
    const translucent = new THREE.Mesh(geometry, material);
    translucent.renderOrder = 1;
    scene.add(translucent);
  }
  return { scene, faceCount: mesh.faces, ...(lighting ? { illuminate: lighting.set } : {}) };
}
