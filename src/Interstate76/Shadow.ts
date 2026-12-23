import { vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { xform } from './Geo.js';
import { MSNObject, readChunks } from './MSN.js';
import { terrainHeight } from './RoadSurface.js';

/**
 * Reads the first light definition from a model.
 * @param file Model definition bytes.
 * @returns Model-local light parameters, or `undefined` for a missing or incomplete light record.
 */
export function readModelLight(file: ArrayBufferSlice) {
    const chunk = readChunks(file.createDataView(), 0, file.byteLength).find(
        (c) => c.tag === 'LOBJ',
    );
    if (!chunk || chunk.length < 68) {
        return;
    }
    const view = file.createDataView(chunk.offs, chunk.length);
    const f = (i: number) => view.getFloat32(i, true);
    const angle = Math.max(Math.fround(Math.PI / 18), Math.min(f(60), 1.570796251296997));
    return {
        position: vec3.fromValues(f(40), f(44), f(48)),
        radius: Math.max(20, f(64)),
        axis: view.getInt32(0, true) === 1 ? vec3.fromValues(-f(28), -f(32), -f(36)) : undefined,
        exponent: Math.floor(-0.69315 / Math.log((1 + Math.cos(angle)) / 2)) / 4,
    };
}

/**
 * Transforms a light and adjusts its shadow height near terrain.
 * @param def Model-local light definition.
 * @param owner Mission object with the light's placement transform.
 * @param sample Raw height lookup at integer terrain grid coordinates.
 * @returns World-space light with its shadow height adjustment.
 */
export function placeModelLight(
    def: NonNullable<ReturnType<typeof readModelLight>>,
    owner: MSNObject,
    sample: (gx: number, gz: number) => number,
) {
    const position = xform(owner.rotation, owner.position, def.position);
    const lift = position[1] - terrainHeight(sample, position[0], position[2]) < 25 ? 25 : 0;
    const axis = def.axis && xform(owner.rotation, vec3.create(), def.axis);
    return { position, axis, lift, owner, radius: def.radius, exponent: def.exponent };
}

/**
 * Evaluates a lamp at the center of a shadow caster.
 * @param center Caster center in world coordinates.
 * @param lamp Placed model light.
 * @param threshold Minimum light strength for a shadow.
 * @returns Strength and direction toward the lamp, or `undefined` at or below the threshold.
 */
export function shadowLight(
    center: vec3,
    lamp: ReturnType<typeof placeModelLight>,
    threshold: number,
) {
    const delta = vec3.sub(vec3.create(), lamp.position, center);
    const raisedY = Math.fround(lamp.position[1] + lamp.lift);
    delta[1] = raisedY - center[1];
    const distanceSq = Math.fround(vec3.squaredLength(delta));
    let strength = Math.fround(1 / (1 + distanceSq * Math.fround(1 / (lamp.radius * lamp.radius))));
    let cone = 1;
    if (lamp.axis) {
        const distance = Math.sqrt(distanceSq - lamp.lift * (2 * delta[1] - lamp.lift));
        const cosine =
            (delta[0] * lamp.axis[0] +
                (delta[1] - lamp.lift) * lamp.axis[1] +
                delta[2] * lamp.axis[2]) /
            distance;
        const base = (1 + cosine) / 2;
        cone = base > 0.001 ? Math.pow(base, lamp.exponent) : 0;
        strength = Math.fround(strength * cone);
    }
    if (!(strength > threshold)) {
        return;
    }
    delta[1] = raisedY - Math.fround(cone) * 15 - center[1];
    return { strength, direction: vec3.normalize(delta, delta) };
}

/**
 * Searches for the terrain intersection opposite the light direction.
 * @param center Caster center in world coordinates.
 * @param light Unit direction toward the light.
 * @param sample Raw height lookup at integer terrain grid coordinates.
 * @returns Projection plane and dot product, or `null` without a suitable intersection.
 */
export function shadowPlane(
    center: vec3,
    light: vec3,
    sample: (gx: number, gz: number) => number,
): { point: vec3; normal: vec3; divisor: number } | null {
    const height = (v: vec3) => terrainHeight(sample, v[0], v[2]);
    const start = vec3.clone(center),
        end = vec3.scaleAndAdd(vec3.create(), center, light, -128);
    if (Math.fround(height(start)) >= start[1] || height(end) <= end[1]) {
        return null;
    }
    const mid = vec3.create();
    for (let i = 0; i < 10; i++) {
        vec3.lerp(mid, start, end, 0.5);
        const delta = height(mid) - mid[1];
        if (Math.abs(delta) < 0.2) {
            const x = mid[0],
                z = mid[2];
            const a = Math.fround(terrainHeight(sample, x, z - 2));
            const b = Math.fround(terrainHeight(sample, x - 2, z + 2));
            const c = Math.fround(terrainHeight(sample, x + 2, z + 2));
            const normal = vec3.fromValues((b - c) / 4, 1, (a - (b + c) * 0.5) / 4);
            vec3.normalize(normal, normal);
            const divisor = vec3.dot(normal, light);
            return divisor >= 0.1 ? { point: vec3.fromValues(x, a, z - 2), normal, divisor } : null;
        }
        if (delta < 0) {
            vec3.copy(start, mid);
        } else {
            vec3.copy(end, mid);
        }
    }
    return null;
}
