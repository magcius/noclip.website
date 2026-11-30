import { vec3 } from 'gl-matrix';
import { getDerivativeHermite, getPointHermite } from '../Spline.js';
import type { MSNObject, RoadCrossSection, RoadSegment } from './MSN.js';

/** Horizontal distance between adjacent terrain samples in world units. */
export const TERRAIN_SPACING = 5;

/** World units per stored terrain height increment. */
export const TERRAIN_HEIGHT_SCALE = 0.1;

/**
 * Interpolates between four adjacent terrain samples.
 * @param sampleHeight Raw height lookup at integer grid coordinates.
 * @param x World X coordinate.
 * @param z World Z coordinate.
 * @returns Bilinear terrain height in world units.
 */
export function terrainHeight(
    sampleHeight: (gx: number, gz: number) => number,
    x: number,
    z: number,
): number {
    const inverseSpacing = Math.fround(1 / TERRAIN_SPACING);
    const gx = x * inverseSpacing,
        gz = z * inverseSpacing;
    const ix = Math.floor(gx),
        iz = Math.floor(gz);
    const fx = gx - ix,
        fz = gz - iz;
    const a = Math.fround((1 - fx) * sampleHeight(ix, iz) + fx * sampleHeight(ix + 1, iz));
    const b = Math.fround((1 - fx) * sampleHeight(ix, iz + 1) + fx * sampleHeight(ix + 1, iz + 1));
    return ((1 - fz) * a + fz * b) * Math.fround(TERRAIN_HEIGHT_SCALE);
}

/**
 * Fits connecting strips at road junctions.
 * @param roads Road segments with endpoint cross sections.
 * @param faces Junction surface triangles in world coordinates.
 * @returns Additional road strips with material and texture offsets.
 */
export function junctionRoadPieces(roads: RoadSegment[], faces: [vec3, vec3, vec3][]) {
    const pieces: {
        material: number;
        points: RoadCrossSection[];
        tileOffset: number;
        replaces?: RoadCrossSection;
    }[] = [];
    const edges = new Map<string, [vec3, vec3, vec3] | null>();
    for (const tri of faces) {
        for (let i = 0; i < 3; i++) {
            const a = tri[i],
                b = tri[(i + 1) % 3];
            const key = [a[0] + ',' + a[2], b[0] + ',' + b[2]].sort().join('/');
            edges.set(key, edges.has(key) ? null : [a, b, tri[(i + 2) % 3]]);
        }
    }
    const boundary = [...edges.values()].filter(
        (edge): edge is [vec3, vec3, vec3] => edge !== null,
    );
    for (const [index, road] of roads.entries()) {
        const last = road.points.length - 1;
        for (const first of [true, false]) {
            if (!(first ? road.startsRoad : road.endsRoad)) {
                continue;
            }
            const end = road.points[first ? 0 : last],
                adj = road.points[first ? 1 : last - 1];
            const dx = (end.lx + end.rx - adj.lx - adj.rx) / 2,
                dz = (end.lz + end.rz - adj.lz - adj.rz) / 2;
            const length = Math.hypot(dx, dz);
            if (length === 0) {
                continue;
            }
            const widthX = end.rx - end.lx,
                widthZ = end.rz - end.lz;
            let nearest = TERRAIN_SPACING + 0.01,
                extend = false;
            let join: RoadCrossSection | undefined;
            for (const [a, b, inside] of boundary) {
                const mx = (a[0] + b[0] - end.rx - end.lx) / 2,
                    mz = (a[2] + b[2] - end.rz - end.lz) / 2;
                const distance = Math.hypot(mx, mz);
                if (distance > nearest) {
                    continue;
                }
                const forward = (mx * dx + mz * dz) / length;
                if (forward < -0.01) {
                    continue;
                }
                const aligned = (b[0] - a[0]) * widthX + (b[2] - a[2]) * widthZ > 0;
                const l = aligned ? a : b,
                    r = aligned ? b : a;
                if (Math.hypot(r[0] - l[0] - widthX, r[2] - l[2] - widthZ) > 1) {
                    continue;
                }
                const side = (x: number, z: number) =>
                    (r[0] - l[0]) * (z - l[2]) - (r[2] - l[2]) * (x - l[0]);
                if (
                    side(inside[0], inside[2]) *
                        side((adj.lx + adj.rx) / 2, (adj.lz + adj.rz) / 2) >=
                    0
                ) {
                    continue;
                }
                nearest = distance;
                join = { lx: l[0], lz: l[2], rx: r[0], rz: r[2] };
                extend = forward > TERRAIN_SPACING / 2;
            }
            const next = roads[index + 1];
            if (!join && !first && next?.startsRoad && next.material === road.material) {
                const start = next.points[0];
                const offset =
                    Math.hypot(
                        start.lx + start.rx - end.lx - end.rx,
                        start.lz + start.rz - end.lz - end.rz,
                    ) / 2;
                const width = Math.hypot(widthX, widthZ);
                if (
                    offset < 0.001 &&
                    Math.abs(Math.hypot(start.rx - start.lx, start.rz - start.lz) - width) < 0.05 &&
                    Math.hypot(start.lx - end.lx, start.lz - end.lz) < width / 2
                ) {
                    join = start;
                }
            }
            if (
                !join ||
                Math.max(
                    Math.hypot(join.lx - end.lx, join.lz - end.lz),
                    Math.hypot(join.rx - end.rx, join.rz - end.rz),
                ) < 0.01
            ) {
                continue;
            }
            const from = extend ? end : adj;
            const endTile = first ? 0 : last - 1;
            const tileOffset = extend ? endTile + (first ? -1 : 1) : endTile;
            pieces.push({
                material: road.material,
                points: first ? [join, from] : [from, join],
                tileOffset: (tileOffset + 10) % 10,
                replaces: extend ? undefined : end,
            });
        }
    }
    return pieces;
}

/**
 * Aligns a four-way junction or turnaround with nearby roads.
 * @param obj Original junction placement.
 * @param type Junction model identifier.
 * @param ends Road end cross sections paired with their adjacent sections.
 * @returns Corrected placement, or `undefined` without a matching arrangement.
 */
export function fitJunctionPlacement(
    obj: MSNObject,
    type: string,
    ends: { end: RoadCrossSection; adj: RoadCrossSection }[],
): MSNObject | undefined {
    const [x, y, z] = obj.position;
    const rotation = (sin: number, cos: number) => [cos, 0, -sin, 0, 1, 0, sin, 0, cos];
    if (type === 'Intersection - 4P') {
        const quarter = Math.round(Math.atan2(obj.rotation[6], obj.rotation[0]) / (Math.PI / 2));
        const sin = Math.round(Math.sin((quarter * Math.PI) / 2)),
            cos = Math.round(Math.cos((quarter * Math.PI) / 2));
        if (Math.abs(sin - obj.rotation[6]) + Math.abs(cos - obj.rotation[0]) < 0.0001) {
            return;
        }
        const corners = [
            [0, 0],
            [10, 0],
            [10, 10],
            [0, 10],
        ].map(([u, v]) => [x + cos * u + sin * v, z - sin * u + cos * v]);
        const same = (a: number[], px: number, pz: number) =>
            Math.hypot(a[0] - px, a[1] - pz) < 0.01;
        const matches = corners.filter((a, i) => {
            const b = corners[(i + 1) % 4];
            return ends.some(
                ({ end: e }) =>
                    (same(a, e.lx, e.lz) && same(b, e.rx, e.rz)) ||
                    (same(b, e.lx, e.lz) && same(a, e.rx, e.rz)),
            );
        });
        if (matches.length >= 3) {
            return { ...obj, rotation: rotation(sin, cos) };
        }
    } else if (type === 'Intersection - cP') {
        const cx = x + 10 * (obj.rotation[0] + obj.rotation[6]),
            cz = z + 10 * (obj.rotation[2] + obj.rotation[8]);
        const backX = cx + 10 * obj.rotation[6],
            backZ = cz + 10 * obj.rotation[8];
        const candidates = ends.filter(({ end: e }) => {
            const mx = (e.lx + e.rx) / 2,
                mz = (e.lz + e.rz) / 2;
            return (
                Math.hypot(mx - cx, mz - cz) <= TERRAIN_SPACING ||
                Math.hypot(mx - backX, mz - backZ) < 0.5
            );
        });
        if (candidates.length !== 1) {
            return;
        }
        const { end, adj } = candidates[0];
        const wx = end.rx - end.lx,
            wz = end.rz - end.lz,
            width = Math.hypot(wx, wz);
        if (Math.abs(width - 10) > 0.1) {
            return;
        }
        const dx = end.rx + end.lx - adj.rx - adj.lx,
            dz = end.rz + end.lz - adj.rz - adj.lz;
        const sign = Math.sign(wx * dz - wz * dx);
        if (!sign) {
            return;
        }
        const cos = (sign * wx) / width,
            sin = (-sign * wz) / width;
        return {
            ...obj,
            rotation: rotation(sin, cos),
            position: vec3.fromValues(
                (end.rx + end.lx) / 2 - 10 * cos,
                y,
                (end.rz + end.lz) / 2 + 10 * sin,
            ),
        };
    }
    return;
}

/**
 * Builds the curved connector at the dirt-road break in Scene 14.
 * @param roads Mission road segments.
 * @returns Connecting strip, or `undefined` if the road ends do not match.
 */
export function t14DirtRoadJoin(roads: RoadSegment[]) {
    const i = roads.findIndex((road) => {
        const p = road.points[road.points.length - 1];
        return (
            road.endsRoad &&
            road.material === 1 &&
            (p.lx + p.rx) / 2 === 6210 &&
            (p.lz + p.rz) / 2 === 40755
        );
    });
    const next = roads[i + 1];
    if (i < 0 || !next?.startsRoad || next.material !== 1) {
        return;
    }
    const p = roads[i].points,
        a = p[p.length - 1],
        b = next.points[0];
    if ((b.lx + b.rx) / 2 !== 6185 || (b.lz + b.rz) / 2 !== 40775) {
        return;
    }
    const ax = (a.lx + a.rx) / 2,
        az = (a.lz + a.rz) / 2;
    const bx = (b.lx + b.rx) / 2,
        bz = (b.lz + b.rz) / 2;
    const length = Math.hypot(bx - ax, bz - az);
    const widthA = Math.hypot(a.rx - a.lx, a.rz - a.lz),
        widthB = Math.hypot(b.rx - b.lx, b.rz - b.lz);
    const tx0 = ((a.lz - a.rz) * length) / widthA,
        tz0 = ((a.rx - a.lx) * length) / widthA;
    const tx1 = ((b.lz - b.rz) * length) / widthB,
        tz1 = ((b.rx - b.lx) * length) / widthB;
    const steps = Math.ceil(length / TERRAIN_SPACING),
        points = [a];
    for (let k = 1; k < steps; k++) {
        const t = k / steps;
        const x = getPointHermite(ax, bx, tx0, tx1, t),
            z = getPointHermite(az, bz, tz0, tz1, t);
        const dx = getDerivativeHermite(ax, bx, tx0, tx1, t),
            dz = getDerivativeHermite(az, bz, tz0, tz1, t);
        const half = ((1 - t) * widthA + t * widthB) / (2 * Math.hypot(dx, dz));
        points.push({ lx: x - dz * half, lz: z + dx * half, rx: x + dz * half, rz: z - dx * half });
    }
    points.push(b);
    return { material: next.material, points, tileOffset: (p.length - 1) % 10 };
}
