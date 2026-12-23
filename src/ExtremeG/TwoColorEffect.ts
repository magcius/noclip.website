import { mat4, vec3, vec4 } from 'gl-matrix';
import type { AnimationSlot } from './Animation.js';
import { LEVEL_SCALE } from './Render.js';

const direction = vec3.create();
const up = vec3.create();
const right = vec3.create();
const offset = vec3.create();

const cinematicBasis = mat4.fromValues(1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1);

/**
 * Writes the model orientation from forward and up components.
 * @param model Destination orientation matrix.
 * @param dx X component of the forward direction.
 * @param dy Y component of the forward direction.
 * @param dz Z component of the forward direction.
 * @param ux X component of local up.
 * @param uy Y component of local up.
 * @param uz Z component of local up.
 */
export function setDirectionUpBasis(
    model: mat4,
    dx: number,
    dy: number,
    dz: number,
    ux: number,
    uy: number,
    uz: number,
): void {
    vec3.set(direction, dx, dy, dz);
    vec3.normalize(direction, direction);
    vec3.set(up, ux, uy, uz);
    if (!vec3.squaredLength(direction)) {
        vec3.set(direction, 0, 0, 1);
    }
    if (!vec3.squaredLength(up)) {
        vec3.set(up, 0, 1, 0);
    }
    vec3.cross(right, direction, up);
    if (!vec3.squaredLength(right)) {
        vec3.set(right, 1, 0, 0);
    }
    vec3.normalize(right, right);
    vec3.cross(up, direction, right);
    if (!vec3.squaredLength(up)) {
        vec3.set(up, 1, 0, 0);
    }
    vec3.normalize(up, up);
    mat4.set(
        model,
        right[0],
        right[1],
        right[2],
        0,
        up[0],
        up[1],
        up[2],
        0,
        direction[0],
        direction[1],
        direction[2],
        0,
        0,
        0,
        0,
        1,
    );
}

/**
 * Builds the projected plane's geometry, texture offsets and color uniforms.
 * @param model Destination model orientation matrix.
 * @param data Destination shader uniform array.
 * @param dx X component of the forward direction.
 * @param dy Y component of the forward direction.
 * @param dz Z component of the forward direction.
 * @param eyeOffset Camera position relative to the effect plane.
 * @param scale Size multiplier applied to the geometry.
 * @param roll Rotation of the plane about its forward axis.
 * @param scroll Texture scroll offset for the two-color effect.
 * @param primitive Primitive color components for the plane.
 * @param environment Environment color components for the plane.
 */
export function preparePlane(
    model: mat4,
    data: Float32Array,
    dx: number,
    dy: number,
    dz: number,
    eyeOffset: vec3,
    scale: number,
    roll: number,
    scroll: number,
    primitive: ArrayLike<number>,
    environment?: ArrayLike<number>,
): void {
    vec3.set(direction, -dx, -dy, -dz);
    vec3.normalize(direction, direction);
    const facing = (Math.abs(vec3.dot(direction, eyeOffset)) - 512) * 0.5;
    const distance = environment ? (vec3.length(eyeOffset) - scale * 50) * 0.5 : 0;
    data[67] = Math.trunc(Math.min(255, Math.max(0, facing, distance))) / 255;
    data[97] = (scroll & 0xfff) / 256;
    for (let i = 0; i < 3; i++) {
        data[64 + i] = primitive[i] / 255;
        if (environment) {
            data[68 + i] = environment[i] / 255;
        }
    }

    if (environment) {
        setDirectionUpBasis(model, -dx, -dy, -dz, -dx, -dz, dy);
    } else {
        setDirectionUpBasis(model, -dx, -dy, -dz, dx, -dz, -dy);
    }
    mat4.rotateZ(model, model, (roll * Math.PI) / 180);
    const size = scale * LEVEL_SCALE;
    mat4.scale(model, model, [size, size, size]);
}

/** A clipped vertex carrying homogeneous position and interpolated effect attributes. */
interface PlaneVertex {
    /** Position in homogeneous clip coordinates. */
    clip: vec4;
    /** Corner attributes interpolated across the plane. */
    corner: vec4;
    /** Fog factor at this vertex. */
    fog: number;
    /** Depth attribute used by the plane shader. */
    z: number;
}

const guardPlanes: ((p: vec4, nearZ: number, ratio: number) => number)[] = [
    (p) => p[3],
    (p, nearZ) => p[2] - nearZ * p[3],
    (p, nearZ, ratio) => ratio * p[3] - p[1],
    (p, nearZ, ratio) => ratio * p[3] - p[0],
    (p, nearZ, ratio) => ratio * p[3] + p[1],
    (p, nearZ, ratio) => ratio * p[3] + p[0],
];

/**
 * Clips a two-color plane against the native viewport and projection.
 * @param m Transform from effect coordinates into clip space.
 * @param corners Four packed corner records in winding order.
 * @param fogScale Multiplier used to compute the fog factor.
 * @param fogOffset Additive bias used to compute the fog factor.
 * @param clipSpaceNearZ Near clipping boundary of the graphics backend.
 * @param textureWidth Width of the source texture in texels.
 * @param textureHeight Height of the source texture in texels.
 * @param cullOffscreen Rejects geometry outside the viewport when enabled.
 * @param depths Per-corner depth values in the same order as the corners.
 * @param standaloneMenu Selects the original menu clipping ratio.
 * @returns Clipped triangles, an empty array for a rejected plane, or null if no clipping is
 *     needed.
 */
export function clipTrackPlane(
    m: mat4,
    corners: Float32Array,
    fogScale: number,
    fogOffset: number,
    clipSpaceNearZ: number,
    textureWidth: number,
    textureHeight: number,
    cullOffscreen = false,
    depths?: Float32Array,
    standaloneMenu = false,
): PlaneVertex[][] | null {
    const clipRatio = standaloneMenu ? 1 : 6;
    const fogAt = (w: number) =>
        w <= 0 ? 0 : Math.max(0, Math.min(255, Math.trunc(255 * (fogOffset + fogScale / w))));
    const vertices: PlaneVertex[] = [];
    for (let i = 0; i < 4; i++) {
        const corner = corners.subarray(4 * i, 4 * i + 4) as vec4;
        const z = depths?.[i] ?? 0;
        const clip = vec4.fromValues(corner[0], corner[1], z, 1);
        vec4.transformMat4(clip, clip, m);
        const fog = fogAt(clip[3]);
        vertices.push({ corner, clip, fog, z });
    }
    if (
        cullOffscreen &&
        [0, 1].some(
            (axis) =>
                vertices.every((v) => v.clip[axis] < -v.clip[3]) ||
                vertices.every((v) => v.clip[axis] > v.clip[3]),
        )
    ) {
        return [];
    }
    if (
        !guardPlanes.some((distance) =>
            vertices.some((v) => distance(v.clip, clipSpaceNearZ, clipRatio) < 0),
        )
    ) {
        return null;
    }

    const triangles: PlaneVertex[][] = [];
    for (let poly of [
        [vertices[0], vertices[1], vertices[2]],
        [vertices[0], vertices[2], vertices[3]],
    ]) {
        for (const distance of guardPlanes) {
            if (poly.length === 0) {
                break;
            }
            const next: PlaneVertex[] = [];
            let a = poly[poly.length - 1];
            let da = distance(a.clip, clipSpaceNearZ, clipRatio);
            for (const b of poly) {
                const db = distance(b.clip, clipSpaceNearZ, clipRatio);
                if (da < 0 !== db < 0) {
                    const t = da / (da - db);
                    const corner = vec4.lerp(vec4.create(), a.corner, b.corner, t);
                    corner[2] = Math.trunc(corner[2] * textureWidth * 32) / (textureWidth * 32);
                    corner[3] = Math.trunc(corner[3] * textureHeight * 32) / (textureHeight * 32);
                    const clip = vec4.lerp(vec4.create(), a.clip, b.clip, t);
                    const fog = standaloneMenu
                        ? fogAt(clip[3])
                        : Math.trunc(a.fog + (b.fog - a.fog) * t);
                    next.push({ corner, clip, fog, z: a.z + (b.z - a.z) * t });
                }
                if (db >= 0) {
                    next.push(b);
                }
                a = b;
                da = db;
            }
            poly = next;
        }
        for (let i = 0; i + 2 < poly.length; i++) {
            triangles.push([poly[i], poly[i + 1], poly[poly.length - 1]]);
        }
    }
    return triangles;
}

/**
 * Builds the billboard transform and colors for a sampled cinematic plane.
 * @param model Destination cinematic plane transform.
 * @param data Destination plane shader uniforms.
 * @param slot Sampled animation slot driving the effect.
 * @param camera Camera used to project the scene.
 * @param updates Number of native animation updates to apply.
 */
export function prepareCinematicPlane(
    model: mat4,
    data: Float32Array,
    slot: AnimationSlot,
    camera: mat4,
    updates: number,
): void {
    const rate = ((slot.parameter << 24) >> 24) / 64;
    const [x, y, z] = slot.position;
    vec3.set(
        offset,
        -x - camera[12] / LEVEL_SCALE,
        -z - camera[14] / LEVEL_SCALE,
        -y + camera[13] / LEVEL_SCALE,
    );
    const dx = Math.trunc(slot.forward[0] * 2000);
    const dy = Math.trunc(slot.forward[2] * 2000);
    const dz = Math.trunc(slot.forward[1] * 2000);
    preparePlane(
        model,
        data,
        dx,
        dy,
        dz,
        offset,
        8 * slot.scale,
        rate * updates,
        512 + updates,
        slot.color,
        slot.color,
    );
    mat4.mul(model, cinematicBasis, model);
    model[12] = -x * LEVEL_SCALE;
    model[13] = y * LEVEL_SCALE;
    model[14] = -z * LEVEL_SCALE;
}
