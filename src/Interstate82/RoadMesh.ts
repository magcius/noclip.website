import { CELL_SIZE, TERRAIN_DIM } from './Terrain.js';
import { I82Road } from './MSA.js';

/** Indexed road triangles for a single surface texture. */
interface RoadMeshData {
    /** Interleaved world-space XYZ positions and UV coordinates. */
    vertices: Float32Array;
    /** Vertex indices in triangle draw order. */
    indices: Uint32Array;
}

const float = new Float32Array(1);
const bits = new Uint32Array(float.buffer);

function f32(value: number): number {
    float[0] = value;
    if (float[0] > value) {
        bits[0] += value < 0 ? 1 : -1;
    }
    return float[0];
}

function coefficients(a: number, b: number, c: number, d: number): number[] {
    return [f32(-a + 3 * b - 3 * c + d), f32(3 * a - 6 * b + 3 * c), f32(3 * (b - a)), a];
}

function cubic(p: number[], t: number): number {
    return p[0] * f32(t * t * t) + p[1] * f32(t * t) + p[2] * t + p[3];
}

function curveStep(x: number[], z: number[]): number {
    let low = 0,
        high = 1,
        t = 0;
    for (let i = 0; i < 32; i++) {
        t = f32((low + high) / 2);
        const distance = f32(Math.hypot(f32(cubic(x, t) - x[3]), f32(cubic(z, t) - z[3])));
        if (Math.abs(2 - distance) <= 0.0001) {
            break;
        }
        if (distance > 2) {
            high = t;
        } else {
            low = t;
        }
    }
    return f32(t / 20);
}

/**
 * Samples road cross sections along the centerline.
 * @param road Road width and centerline segments.
 * @returns Left X, left Z, right X and right Z for each cross section, in order.
 */
export function buildRoadEdges(road: I82Road): number[] {
    const edges: number[] = [];
    if (!road.segments.length) {
        return edges;
    }
    const halfWidth = road.lanes * 2.5;
    let remainder = 0,
        lastX = 0,
        lastZ = 0;
    function add(x: number, z: number, nextX: number, nextZ: number): void {
        const dx = f32(nextX - x),
            dz = f32(nextZ - z);
        const length = f32(Math.hypot(dx, dz));
        if (length === 0) {
            return;
        }
        const scale = f32(halfWidth / length);
        const nx = f32(dz * scale),
            nz = f32(dx * scale);
        edges.push(f32(x - nx), f32(z + nz), f32(x + nx), f32(z - nz));
    }
    for (let i = 0; i < road.segments.length; i++) {
        const p = road.segments[i];
        let x = p[0],
            z = p[1];
        if (p.length === 4) {
            const dx = f32(p[2] - x),
                dz = f32(p[3] - z),
                length = f32(Math.hypot(dx, dz));
            if (length === 0) {
                continue;
            }
            const dt = f32(2 / length);
            let t = f32((((length - remainder) * dt) / length) % dt);
            x = f32(p[0] + dx * t);
            z = f32(p[1] + dz * t);
            if (i > 0) {
                add(x, z, f32(x + dx * dt), f32(z + dz * dt));
            }
            for (t = f32(t + dt); t <= 1; t = f32(t + dt)) {
                const nextX = f32(p[0] + dx * t),
                    nextZ = f32(p[1] + dz * t);
                add(x, z, nextX, nextZ);
                x = nextX;
                z = nextZ;
            }
            lastX = x;
            lastZ = z;
            remainder = f32(Math.hypot(f32(dx - (x - p[0])), f32(dz - (z - p[1]))));
        } else {
            const cx = coefficients(p[0], p[2], p[4], p[6]),
                cz = coefficients(p[1], p[3], p[5], p[7]);
            const dt = curveStep(cx, cz);
            if (i === 0) {
                add(x, z, f32(cubic(cx, dt)), f32(cubic(cz, dt)));
            }
            remainder = 0;
            for (let t = dt; ; t = f32(t + dt)) {
                const nextX = f32(cubic(cx, Math.min(t, 1))),
                    nextZ = f32(cubic(cz, Math.min(t, 1)));
                remainder = f32(remainder + Math.hypot(f32(nextX - x), f32(nextZ - z)));
                if (remainder >= 2) {
                    add(x, z, nextX, nextZ);
                    remainder = 0;
                }
                if (t > 1) {
                    break;
                }
                x = nextX;
                z = nextZ;
            }
        }
    }
    const first = road.segments[0],
        end = road.segments[road.segments.length - 1];
    const x = end[end.length - 2],
        z = end[end.length - 1];
    if (x === first[0] && z === first[1] && edges.length) {
        edges.push(edges[0], edges[1], edges[2], edges[3]);
    } else {
        if (end.length === 8) {
            lastX = end[4];
            lastZ = end[5];
        }
        add(x, z, f32(2 * x - lastX), f32(2 * z - lastZ));
    }
    return edges;
}

/** Terrain-fitted roads and the cells they cross. */
export interface RoadGeometry {
    /** Road geometry indexed by surface texture filename. */
    meshes: Map<string, RoadMeshData>;
    /** Coarse terrain cell indices for road coverage, encoded as X times the grid width plus Z. */
    cells: Set<number>;
}

/**
 * Fits textured road strips to the terrain.
 * @param roads Mission roads.
 * @param heightAt Terrain height at world X and Z coordinates.
 * @returns Meshes grouped by texture and terrain cells crossed by roads.
 */
export function buildRoadMeshes(
    roads: I82Road[],
    heightAt: (x: number, z: number) => number,
): RoadGeometry {
    const cells = new Set<number>();
    const acc = new Map<string, { verts: number[]; idx: number[] }>();
    for (const road of roads) {
        const edges = buildRoadEdges(road);
        let bucket = acc.get(road.filename);
        if (!bucket) {
            bucket = { verts: [], idx: [] };
            acc.set(road.filename, bucket);
        }
        const halfWidth = road.lanes * 2.5;
        const repeat = Math.max(
            1,
            Number.isInteger(halfWidth) ? halfWidth : 2 * Math.round(halfWidth / 2),
        );
        const vStep = Math.fround(1 / repeat);
        for (let i = 4; i < edges.length; i += 4) {
            const minX = Math.floor(
                Math.min(edges[i - 4], edges[i - 2], edges[i], edges[i + 2]) / CELL_SIZE,
            );
            const maxX = Math.floor(
                Math.max(edges[i - 4], edges[i - 2], edges[i], edges[i + 2]) / CELL_SIZE,
            );
            const minZ = Math.floor(
                Math.min(edges[i - 3], edges[i - 1], edges[i + 1], edges[i + 3]) / CELL_SIZE,
            );
            const maxZ = Math.floor(
                Math.max(edges[i - 3], edges[i - 1], edges[i + 1], edges[i + 3]) / CELL_SIZE,
            );
            for (const x of [minX, maxX]) {
                for (const z of [minZ, maxZ]) {
                    cells.add(x * TERRAIN_DIM + z);
                }
            }
            const phase = (i / 4 - 1) % repeat;
            const prev = Math.fround(phase * vStep),
                v = Math.fround((phase + 1) * vStep);
            const base = bucket.verts.length / 5;
            for (const [j, texV] of [
                [i - 4, prev],
                [i, v],
            ]) {
                const lx = edges[j],
                    lz = edges[j + 1],
                    rx = edges[j + 2],
                    rz = edges[j + 3];
                bucket.verts.push(
                    lx,
                    heightAt(lx, lz),
                    lz,
                    0,
                    texV,
                    rx,
                    heightAt(rx, rz),
                    rz,
                    1,
                    texV,
                );
            }
            bucket.idx.push(base, base + 3, base + 1, base, base + 2, base + 3);
        }
    }
    const out = new Map<string, RoadMeshData>();
    for (const [tex, b] of acc) {
        if (b.idx.length === 0) {
            continue;
        }
        out.set(tex, { vertices: new Float32Array(b.verts), indices: new Uint32Array(b.idx) });
    }
    return { meshes: out, cells };
}
