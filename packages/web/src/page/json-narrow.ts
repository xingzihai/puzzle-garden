/**
 * 浏览器端：响应 JSON 的通用窄化助手（函数草模渲染页读取 `/api/model` 时复用）。
 *
 * 负责：把未知值收窄成对象 / 非空字符串 / 数组 / 枚举成员，失败时报可读路径。
 * 不负责：ModelDocument 的完整结构校验与几何（page/mesh-scene.ts）。
 *
 * 数据边界：服务端已用 `@pg/modeling` schema 校验；这里只做页面需要的结构窄化。
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${path} 必须是对象`);
  return value;
}

export function requireString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${path} 必须是非空字符串`);
  return value;
}

export function requireArray(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error(`${path} 必须是数组`);
  const items: readonly unknown[] = value;
  return items;
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
  for (const item of allowed) {
    if (value === item) return item;
  }
  throw new Error(`${path} 取值非法：${String(value)}；允许 ${allowed.join('、')}`);
}
