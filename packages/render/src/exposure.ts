/** 预览采用固定曝光，关灯对照只切断方块光项。相机、材质和天空完全一致。 */
export const LIGHTING_MODES = ['day', 'dusk', 'night', 'blackout'] as const;
export type LightingMode = (typeof LIGHTING_MODES)[number];

export const SKY_STRENGTH = { day: 1, dusk: 0.46, night: 0.24, blackout: 0.24 } as const;
export const SKY_CURVE = 1.6;
export const BLOCK_CURVE = 2.2;
export const DARK_FLOOR = 0.055;

function level(x: number): number {
  return Number.isFinite(x) ? Math.max(0, Math.min(x, 15)) / 15 : 0;
}

/** 无方向中性表面的显示参考值，可超过 1。实际图像另计材质、阴影、AO、发光面及高光压缩。 */
export function lightExposure(mode: LightingMode, sky: number, block: number): number {
  return (
    DARK_FLOOR + SKY_STRENGTH[mode] * level(sky) ** SKY_CURVE + (mode === 'blackout' ? 0 : level(block) ** BLOCK_CURVE)
  );
}
