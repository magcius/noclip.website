import type { Vector3 } from '../gfx/model.js';

export const greenWorldRepeat = 4;

export function greenAxes(origin: Vector3, cup: Vector3): [number, number] {
    const x = cup.x - origin.x,
        z = cup.z - origin.z,
        d = Math.hypot(x, z);
    return d > 1e-6 ? [-z / d, x / d] : [1, 0];
}
