import { vec3 } from 'gl-matrix';
import type ArrayBufferSlice from '../ArrayBufferSlice.js';

/** Describes a group of packed vertices referenced by collision triangles. */
export interface CollisionBlock {
    /** Byte offset of the group's first vertex in the vertex data view. */
    offset: number;
    /** Number of bytes from one packed vertex to the next. */
    stride: number;
    /** Track-space XYZ origin added to each signed vertex offset. */
    origin: number[];
}

/**
 * Queries the track's collision triangles using its spatial index and reconstructed plane normals.
 */
export class TrackCollision {
    private triangles: number;
    private nodes: number;
    private leaves: number;
    private farNeighbors: number;
    private groups: Uint16Array;
    private triangleStride: number;
    private normals: Float32Array;
    private view: DataView;
    private a = vec3.create();
    private b = vec3.create();
    private c = vec3.create();
    private ab = vec3.create();
    private ac = vec3.create();

    /**
     * Reads collision indices and reconstructs the shared triangle-plane normals.
     * @param region Unpacked track region containing the collision tables.
     * @param root Byte offset of the region structure containing the table pointers.
     * @param vertices Vertex data addressed by the collision groups.
     * @param blocks Vertex group descriptors in the order referenced by the triangle table.
     * @param little Selects the little-endian XG2 layout by default, or the big-endian XG1 grid
     *     when false.
     */
    constructor(
        region: ArrayBufferSlice,
        private root: number,
        private vertices: DataView,
        private blocks: CollisionBlock[],
        private little = true,
    ) {
        const v = (this.view = region.createDataView());
        this.triangleStride = little ? 12 : 8;
        this.triangles = v.getUint32(root + 0x50, little) & 0xffffff;
        this.nodes = little ? v.getUint32(root + 0x160, true) & 0xffffff : 0;
        this.leaves = little ? v.getUint32(root + 0x164, true) & 0xffffff : 0;
        this.farNeighbors = little ? v.getUint32(root + 0x174, true) & 0xffffff : 0;
        const count = v.getUint32(root + 0x58, little);
        this.groups = new Uint16Array(count);
        this.normals = new Float32Array(count * 3);
        const planeNormals = new Map<number, vec3>();
        let group = 0;
        let plane = 0;
        for (let i = 0; i < count; i++) {
            const p = this.triangles + this.triangleStride * i;
            group = (group + v.getInt16(p + 4, little)) & 0xffff;
            plane = (plane + v.getInt16(p + 6, little)) & 0xffff;
            this.groups[i] = group;

            let n = planeNormals.get(plane);
            if (!n) {
                this.corners(i);
                n = vec3.cross(
                    vec3.create(),
                    vec3.sub(this.ab, this.b, this.a),
                    vec3.sub(this.ac, this.c, this.a),
                );
                vec3.normalize(n, n);
                planeNormals.set(plane, n);
            }
            this.normals.set(n, 3 * i);
        }
    }

    private corners(index: number): void {
        const block = this.blocks[this.groups[index]];
        let packed = this.view.getUint16(this.triangles + this.triangleStride * index, this.little);
        for (const dst of [this.a, this.b, this.c]) {
            const p = block.offset + block.stride * (packed & 31);
            for (let k = 0; k < 3; k++) {
                dst[k] = block.origin[k] + this.vertices.getInt16(p + 2 * k, this.little);
            }
            packed >>>= 5;
        }
    }

    private intersectGridTriangle(i: number, start: vec3, end: vec3, point: vec3): boolean {
        this.corners(i);
        const n = this.normals.subarray(i * 3, i * 3 + 3) as vec3;
        const from = vec3.dot(vec3.sub(this.ab, start, this.a), n);
        const to = vec3.dot(vec3.sub(this.ac, end, this.a), n);
        if (to > 0 || from <= 0) {
            return false;
        }
        vec3.lerp(point, end, start, to / (to - from));
        const projection = this.view.getUint8(this.triangles + i * 8 + 3);
        const u = projection & 0x80 ? 1 : 0;
        const w = projection & 0x40 ? 1 : 2;
        const edge = (a: vec3, b: vec3) =>
            (b[u] - a[u]) * (point[w] - a[w]) - (b[w] - a[w]) * (point[u] - a[u]);
        const a = edge(this.a, this.b);
        const b = edge(this.b, this.c);
        const c = edge(this.c, this.a);
        if (Math.min(a, b, c) < 0 && Math.max(a, b, c) > 0) {
            return false;
        }
        vec3.copy(end, point);
        return true;
    }

    private sweepGrid(start: vec3, end: vec3): boolean {
        const v = this.view;
        const root = this.root;
        const size = v.getInt32(root + 4);
        const nx = v.getInt32(root + 8);
        const nz = v.getInt32(root + 12);
        const grid = v.getUint32(root + 28) & 0xffffff;
        const cell = (p: vec3, axis: number) =>
            Math.trunc((Math.trunc(p[axis]) - v.getInt32(root + 16 + 4 * axis)) / size);
        const lo = [0, 1, 2].map((k) => Math.min(cell(start, k), cell(end, k)));
        const hi = [0, 1, 2].map((k) => Math.max(cell(start, k), cell(end, k)));
        const point = vec3.create();
        let hit = false;
        for (let x = Math.max(0, lo[0]); x <= Math.min(nx - 1, hi[0]); x++) {
            for (let z = Math.max(0, lo[2]); z <= Math.min(nz - 1, hi[2]); z++) {
                for (
                    let p = v.getUint32(grid + 4 * (z * nx + x)) & 0xffffff;
                    p && v.getUint32(p);
                    p += 8
                ) {
                    const y = v.getUint8(p + 7);
                    const count = v.getInt16(p + 4);
                    if (y + 1 < lo[1] || y > hi[1] || count <= 0) {
                        continue;
                    }
                    const list = v.getUint32(p) & 0xffffff;
                    for (let j = 0; j < count; j++) {
                        const i = v.getUint16(list + 2 * j);
                        if (i & 0x8000) {
                            continue;
                        }
                        if (this.intersectGridTriangle(i, start, end, point)) {
                            hit = true;
                        }
                    }
                }
            }
        }
        return hit;
    }

    /**
     * Sweeps a segment against the active course surfaces and updates its endpoint on contact.
     * @param start Start of the segment in track coordinates.
     * @param end Requested endpoint, modified in place when the sweep encounters a surface.
     * @param route Zero-based layout index for route-specific collision triangles.
     * @returns True if the segment contacted the course.
     */
    public sweep(start: vec3, end: vec3, route: number): boolean {
        if (!this.little) {
            return this.sweepGrid(start, end);
        }
        const v = this.view;
        let contact = false;
        const visited = new Set<number>();
        const correction = vec3.create();
        const point = vec3.create();
        const push = vec3.create();
        const distance = (pos: vec3, n: vec3) =>
            (pos[0] - this.a[0]) * n[0] + (pos[1] - this.a[1]) * n[1] + (pos[2] - this.a[2]) * n[2];
        const outsideEdge = (position: vec3, n: vec3) => {
            const corners = [this.a, this.b, this.c];
            for (let j = 0; j < 3; j++) {
                vec3.sub(this.ab, corners[(j + 1) % 3], corners[j]);
                vec3.sub(this.ac, position, corners[j]);
                if (vec3.dot(vec3.cross(this.ab, this.ab, this.ac), n) < 0) {
                    return j;
                }
            }
            return -1;
        };
        const check = (i: number, depth: number, adjacent: boolean): void => {
            const p = this.triangles + i * 12;
            const kind = v.getUint8(p + 3) & 31;
            if (!adjacent) {
                if (visited.has(i) || !(v.getUint8(p + 2) & (1 << route))) {
                    return;
                }
                visited.add(i);
            }
            this.corners(i);
            const n = this.normals.subarray(i * 3, i * 3 + 3) as vec3;
            const from = distance(start, n);
            const to = distance(end, n);
            let inside = false;
            if (from > 0 && to < 1 && kind !== 2 && kind !== 3 && kind !== 13 && kind !== 15) {
                if (to < 0) {
                    vec3.lerp(point, start, end, from / (from - to));
                } else {
                    vec3.scaleAndAdd(point, end, n, -to);
                }
                inside = outsideEdge(point, n) < 0;
                if (inside) {
                    vec3.copy(push, n);
                    if (vec3.dot(correction, n) < 0) {
                        vec3.normalize(this.ab, correction);
                        vec3.scaleAndAdd(push, n, this.ab, -vec3.dot(this.ab, n));
                    }
                    vec3.scaleAndAdd(end, end, push, (1 - to) / vec3.dot(push, n));
                    vec3.scaleAndAdd(correction, correction, n, 1 - to);
                    contact = true;
                }
            }
            if (depth === 0 || (!inside && !adjacent)) {
                return;
            }
            vec3.scaleAndAdd(point, end, n, -distance(end, n));
            const edge = adjacent ? outsideEdge(point, n) : -1;
            const page = v.getUint8(p + 11);
            for (let j = 0; j < 3; j++) {
                if (edge >= 0 && j !== edge) {
                    continue;
                }
                const entry = ((page - 1) << 8) + v.getUint8(p + 10);
                const delta = !page
                    ? v.getInt8(p + 8 + j)
                    : j === 0
                      ? v.getInt16(p + 8, true)
                      : v.getInt16(this.farNeighbors + 4 * entry + 2 * (j - 1), true);
                if (delta) {
                    check(i + delta, depth - 1, true);
                }
            }
        };
        const walk = (code: number, leafOffset: number): void => {
            if (code >= 0xfe00) {
                for (let j = 0; j < code - 0xfe00; j++) {
                    check(v.getUint16(this.leaves + 2 * (leafOffset + j), true), 4, false);
                }
            } else {
                const p = this.nodes + 2 * code;
                const i = v.getUint16(p, true);
                const n = this.normals.subarray(i * 3, i * 3 + 3) as vec3;
                this.corners(i);
                const front = distance(start, n) >= 1;
                const origin = vec3.dot(this.a, n);
                check(i, 4, false);
                const child = (offset: number) => {
                    const next = v.getUint16(p + offset, true);
                    walk(next, next >= 0xfe00 ? v.getUint16(p + offset + 4, true) : 0);
                };
                child(front ? 2 : 4);
                const to = vec3.dot(end, n) - origin;
                if (front ? to < 1 : to > -1) {
                    child(front ? 4 : 2);
                }
            }
        };
        if (this.nodes) {
            walk(0, 0);
        }
        return contact;
    }
}
