/**
 * 显式请求的光照预览。主光仍使用原网格的阴影，漫射天空与方块光来自格表。
 * 独立的地面采样纹理让场外空地也能显示门窗泄光。各时段共用网格与光场。
 */
import * as THREE from 'three';

import { BLOCK_CURVE, DARK_FLOOR, SKY_CURVE, SKY_STRENGTH, type LightingMode } from '../exposure.ts';
import { GROUND_PAD, LIGHT_STRIDE, type ParsedScene } from '../mesh.ts';

type Material = THREE.MeshLambertMaterial | THREE.MeshBasicMaterial;

export interface SceneLighting {
  add(material: Material, ground?: boolean): void;
  readonly set: (mode: LightingMode, suppressEmission?: boolean) => void;
}

function groundTexture(samples: Uint8Array, width: number, height: number): THREE.DataTexture {
  if (samples.length !== width * height) throw new Error('地面光场数据长度不符');
  const bytes = new Uint8Array(4 * samples.length);
  for (const [i, sample] of samples.entries()) {
    bytes[4 * i] = (sample >>> 4) * 17;
    bytes[4 * i + 1] = (sample & 15) * 17;
    bytes[4 * i + 3] = 255;
  }
  const texture = new THREE.DataTexture(bytes, width, height, THREE.RGBAFormat);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

export function sceneLighting(
  scene: THREE.Scene,
  sun: THREE.DirectionalLight,
  parsed: ParsedScene,
  lights: Uint8Array,
): SceneLighting {
  const [x, , z] = parsed.origin;
  const width = parsed.size[0] + GROUND_PAD * 2,
    height = parsed.size[2] + GROUND_PAD * 2;
  const ground = groundTexture(lights.subarray(parsed.cellCount * LIGHT_STRIDE), width, height);
  const area = new THREE.Vector4(x - GROUND_PAD, z - GROUND_PAD, width, height);
  const sky = { value: new THREE.Vector3() };
  const lamps = { value: 1 };

  function add(material: Material, isGround = false): void {
    const previous = material.onBeforeCompile.bind(material);
    const key = material.customProgramCacheKey();
    material.customProgramCacheKey = () => key + (isGround ? '|pg-ground' : '|pg-field');
    material.onBeforeCompile = (shader, renderer) => {
      previous(shader, renderer);
      shader.uniforms['pgSky'] = sky;
      shader.uniforms['pgPower'] = lamps;
      if (isGround) {
        shader.uniforms['pgField'] = { value: ground };
        shader.uniforms['pgArea'] = { value: area };
      }
      const varyings = isGround ? 'varying vec2 pgWorld;' : 'varying vec3 pgLevels;';
      shader.vertexShader =
        varyings +
        (isGround ? '' : 'attribute vec3 pgLight;') +
        '\n' +
        shader.vertexShader.replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\n' +
            (isGround ? 'pgWorld=(modelMatrix*vec4(position,1.0)).xz;' : 'pgLevels=pgLight;'),
        );
      shader.fragmentShader =
        varyings +
        '\nuniform vec3 pgSky;\nuniform float pgPower;\n' +
        (isGround ? 'uniform sampler2D pgField; uniform vec4 pgArea;\n' : '') +
        shader.fragmentShader.replace(
          '#include <opaque_fragment>',
          `
          ${
            isGround
              ? `
            vec2 pgUV=(pgWorld-pgArea.xy)/pgArea.zw;
            vec3 pg=texture2D(pgField,pgUV).rgb;
            if(any(lessThan(pgUV,vec2(0.0)))||any(greaterThan(pgUV,vec2(1.0)))) pg=vec3(1.0,0.0,0.0);
            float distanceToCenter=length((pgUV-0.5)*pgArea.zw)/max(pgArea.z,pgArea.w);
            float vignette=0.85-0.45*smoothstep(0.12,1.25,distanceToCenter);
          `
              : `
            vec3 pg=pgLevels;
            float vignette=1.0;
          `
          }
          vec3 ambient=outgoingLight ${material instanceof THREE.MeshLambertMaterial ? '-totalEmissiveRadiance' : ''};
          float sunlight=pow(pg.r,${String(SKY_CURVE)});
          float pgLocal=pgPower*pow(pg.g,${String(BLOCK_CURVE)});
          vec3 warm=vec3(1.31,0.91,0.52);
          vec3 light=ambient*pgSky*sunlight*vignette+diffuseColor.rgb*(vec3(${String(DARK_FLOOR)})+warm*pgLocal);
          // 发光面保持自身纹理。亮区偏冷的材质保留蓝色，关灯时无附加能量。
          float bright=max(max(diffuseColor.r,diffuseColor.g),diffuseColor.b);
          vec3 emitter=mix(warm,vec3(0.38,0.91,1.22),smoothstep(0.02,0.19,diffuseColor.b-diffuseColor.r));
          light+=pgPower*pow(pg.b,1.6)*(diffuseColor.rgb*0.64 + emitter*(0.07+bright*0.78));
          // 同一条固定显示曲线稍抬暗材质，保持零值及昼夜关灯曝光一致，然后压缩灯芯高光。
          light=max(light,vec3(0.0));
          light+=0.24*sqrt(light)*max(vec3(0.44)-light,vec3(0.0));
          vec3 excess=max(light-vec3(0.72),vec3(0.0));
          outgoingLight=min(light,vec3(0.72))+0.28*(1.0-exp(-excess/0.28));
          #include <opaque_fragment>
        `,
        );
    };
  }

  function set(mode: LightingMode, suppressEmission = false): void {
    const day = mode === 'day',
      dusk = mode === 'dusk';
    lamps.value = mode === 'blackout' || suppressEmission ? 0 : 1;
    sky.value
      .fromArray(day ? [0.98, 1, 1.01] : dusk ? [1.04, 0.94, 1.1] : [0.55, 0.79, 1.25])
      .multiplyScalar(SKY_STRENGTH[mode]);
    scene.background = new THREE.Color(day ? 0xafd7f3 : dusk ? 0xd49383 : 0x14213c);
    const radius = 0.56 * Math.hypot(...parsed.size) + 2;
    const direction = day
      ? new THREE.Vector3(-0.55, 1, 0.45)
      : dusk
        ? new THREE.Vector3(-1, 0.35, 0.38)
        : new THREE.Vector3(0.8, 1, -0.5);
    sun.position.copy(sun.target.position).addScaledVector(direction, radius * 2);
    sun.color.setHex(day ? 0xfff3df : dusk ? 0xff9456 : 0xb3dcff);
    sun.intensity = Math.PI * (day ? 0.37 : dusk ? 0.72 : 0.62);
  }
  return { add, set };
}
