import { ReadonlyMat4, ReadonlyVec3, vec3, vec4 } from 'gl-matrix';
import { clamp } from '../MathHelpers.js';

function lightIntensity(depth: number, sun: number): number {
    return Math.fround(sun * clamp(0.7495826482772827 + depth * 0.0004173622583039105, 0.75, 1));
}

function lightIndex(intensity: number): number {
    const value = intensity * 31,
        rounded = Math.round(value);
    return rounded - (rounded % 2 === 1 && rounded - value === 0.5 ? 1 : 0);
}

function clip(poly: vec4[], axis: number, limit: number, sign: number): vec4[] {
    if (poly.every((v) => sign * (v[axis] - limit) >= 0)) {
        return poly;
    }
    const out: vec4[] = [];
    let prev = poly[poly.length - 1];
    for (const curr of poly) {
        const a = sign * (prev[axis] - limit),
            b = sign * (curr[axis] - limit);
        if (a * b < 0) {
            out.push(vec4.lerp(vec4.create(), prev, curr, a / (a - b)));
        }
        if (b >= 0) {
            out.push(curr);
        }
        prev = curr;
    }
    return out;
}

/** Camera and palette inputs for clipping and shading road polygons. */
interface RoadLightContext {
    /** Brightness factors indexed by light level. */
    levels: Float32Array;
    /** Directional light strength for the mission hour. */
    sun: number;
    /** Matrix from road coordinates to clip coordinates. */
    clipFromRoad: ReadonlyMat4;
    /** Coefficients of the position-dependent term in view depth. */
    depthDirection: ReadonlyVec3;
    /** Constant term in view depth. */
    depthOffset: number;
    /** Minimum view depth for clipping. */
    near: number;
    /** Viewport width in pixels. */
    width: number;
    /** Viewport height in pixels. */
    height: number;
    /** Multiplier for the perspective divisor, or zero for an orthographic projection. */
    perspectiveScale: number;
}

/**
 * Clips a road polygon when its vertices span multiple light levels.
 * @param corners Road polygon vertices in draw order.
 * @param centerDepth View depth at the polygon center.
 * @param radius Bounding radius in the same units as depth.
 * @param ctx Camera projection, viewport and lighting values.
 * @returns Uniform brightness or clipped screen-space corners with per-corner brightness.
 */
export function roadLighting(
    corners: ReadonlyVec3[],
    centerDepth: number,
    radius: number,
    ctx: RoadLightContext,
): number | vec4[] {
    const { levels, sun } = ctx;
    const low = lightIndex(lightIntensity(centerDepth - radius, sun));
    const high = lightIndex(lightIntensity(centerDepth + radius, sun));
    let i = low;
    while (i < high && levels[i + 1] === levels[low]) {
        i++;
    }
    if (i === high) {
        return levels[low];
    }

    let poly = corners.map((p) => {
        const v = vec4.fromValues(p[0], p[1], p[2], 1);
        vec4.transformMat4(v, v, ctx.clipFromRoad);
        v[2] = vec3.dot(p, ctx.depthDirection) + ctx.depthOffset;
        v[3] = lightIntensity(v[2], sun);
        return v;
    });
    poly = clip(poly, 2, ctx.near, 1);
    for (const v of poly) {
        const w = ctx.perspectiveScale ? v[2] * ctx.perspectiveScale : 1;
        v[0] = (ctx.width / 2) * (1 + v[0] / w);
        v[1] = (ctx.height / 2) * (1 - v[1] / w);
    }
    poly = clip(clip(poly, 0, 0, 1), 1, 0, 1);
    poly = clip(clip(poly, 0, ctx.width - 1, -1), 1, ctx.height - 1, -1);
    for (const v of poly) {
        v[3] = levels[lightIndex(v[3])];
    }
    if (poly.length && poly.every((v) => v[3] === poly[0][3])) {
        return poly[0][3];
    }
    return poly;
}
