import { mat4, vec3 } from 'gl-matrix';
import { rayTriangleIntersect, setMatrixTranslation, Vec3Zero } from '../MathHelpers.js';
import type { PathFog } from './Fog.js';
import type { LevelMesh } from './Level.js';
import { LEVEL_SCALE } from './Render.js';

/** Starting slot in native track coordinates. */
export interface GridStart {
    /** Zero-based starting order of the racer. */
    slot: number;
    /** Authored position before suspension settles. */
    position: vec3;
    /** Direction in which the parked bike faces. */
    direction: vec3;
    /** Local road normal used to stand the bike upright. */
    up: vec3;
}

/**
 * Decodes an XG1 racer spawn and samples the road normal.
 * @param view View of the XG1 track entity stream.
 * @param offset Byte offset of the racer spawn record.
 * @param slot Zero-based racer starting position.
 * @param path Racing-line sampler providing placement and orientation.
 * @returns Starting transform components for the indicated grid slot.
 */
export function readGridStart(
    view: DataView,
    offset: number,
    slot: number,
    path: PathFog,
): GridStart {
    const position = vec3.fromValues(
        view.getInt32(offset + 8),
        view.getInt32(offset + 12),
        view.getInt32(offset + 16),
    );
    const direction = vec3.fromValues(
        view.getInt16(offset + 2),
        view.getInt16(offset + 4),
        view.getInt16(offset + 6),
    );
    return { slot, position, direction, up: path.placementUp(position, 0) };
}

/**
 * Settles the tires against the selected route's road surface.
 * @param start Racer spawn record and its local road frame.
 * @param terrain Track geometry or collision surfaces used to settle placements.
 * @param route Route index used for path and surface selection.
 * @param tireBottom Lowest tire coordinate used to settle the bike onto the road.
 * @returns Bike-to-world pose for a stationary racer.
 */
export function parkedBikePose(
    start: GridStart,
    terrain: LevelMesh[],
    route: number,
    tireBottom: number,
): mat4 {
    const down = vec3.normalize(vec3.create(), start.up);
    vec3.negate(down, down);
    const normal = vec3.clone(start.up);
    const origin = vec3.clone(start.position);
    const a = vec3.create();
    const b = vec3.create();
    const c = vec3.create();
    let nearest = Infinity;
    for (const mesh of terrain) {
        if (mesh.routeMask !== undefined && !(mesh.routeMask & (1 << route))) {
            continue;
        }
        for (let i = 0; i < mesh.indices.length; i += 3) {
            const va = mesh.vertices[mesh.indices[i]];
            const vb = mesh.vertices[mesh.indices[i + 1]];
            const vc = mesh.vertices[mesh.indices[i + 2]];
            vec3.set(a, va.x, va.y, va.z);
            vec3.set(b, vb.x, vb.y, vb.z);
            vec3.set(c, vc.x, vc.y, vc.z);
            const t = rayTriangleIntersect(null, start.position, down, a, b, c);
            if (t > 0 && t < nearest) {
                nearest = t;
                vec3.cross(normal, vec3.sub(b, b, a), vec3.sub(c, c, a));
            }
        }
    }
    const forward = vec3.clone(start.direction);
    if (Number.isFinite(nearest)) {
        vec3.normalize(normal, normal);
        vec3.scaleAndAdd(origin, origin, down, nearest);
        vec3.scaleAndAdd(origin, origin, normal, -tireBottom);
        vec3.scaleAndAdd(forward, forward, normal, -vec3.dot(forward, normal));
    }
    const pose = mat4.targetTo(mat4.create(), Vec3Zero, forward, normal);
    setMatrixTranslation(pose, vec3.scale(origin, origin, LEVEL_SCALE));
    return pose;
}
