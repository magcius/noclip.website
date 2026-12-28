import type { Box3, BufferGeometry } from '../gfx/model.js';
import { Matrix4 } from '../gfx/model.js';

const columns = 80,
    rows = 48,
    depthLimit = 128,
    padding = 0.02;

function adjacentFaces(geometry: BufferGeometry) {
    const indices = geometry.index!.array;
    const { position } = geometry.attributes;
    const count = position.count;
    const vertices = new Uint32Array(count);
    const positions = new Map<number, number>();
    for (let i = 0; i < count; i++) {
        const x = position.getX(i),
            y = position.getY(i),
            z = position.getComponent(i, 2);
        const key = x + 31 * y + 961 * z;
        const other = positions.get(key);
        if (
            other !== undefined &&
            position.getX(other) === x &&
            position.getY(other) === y &&
            position.getComponent(other, 2) === z
        )
            vertices[i] = other;
        else {
            vertices[i] = i;
            positions.set(key, i);
        }
    }
    const adjacent = new Int32Array(indices.length).fill(-1);
    const open = new Map<number, number>();
    for (let i = 0; i < indices.length; i++) {
        const a = vertices[indices[i]],
            b = vertices[indices[i % 3 === 2 ? i - 2 : i + 1]];
        const other = open.get(b * count + a);
        if (other !== undefined) {
            adjacent[i] = Math.floor(other / 3);
            adjacent[other] = Math.floor(i / 3);
            open.delete(b * count + a);
        } else open.set(a * count + b, i);
    }
    return adjacent;
}

export class TerrainOcclusion {
    private adjacent = new WeakMap<BufferGeometry, Int32Array>();
    private projected = new Float64Array(0);
    private facing = new Uint8Array(0);
    private winding = new Int32Array(columns * rows);
    private boundary = new Uint8Array(columns * rows);
    private covered = new Uint8Array(columns * rows);
    private local = new Matrix4();
    private view = new Matrix4();
    private triangles = 0;
    private active = false;

    begin(view: Matrix4) {
        this.view.copy(view);
        this.covered.fill(0);
        this.triangles = 0;
        this.active = false;
    }

    private edge(ax: number, ay: number, bx: number, by: number) {
        const direction = by < ay ? 1 : -1;
        if (by < ay) {
            const x = ax,
                y = ay;
            ax = bx;
            ay = by;
            bx = x;
            by = y;
        }
        const slope = by > ay ? (bx - ax) / (by - ay) : 0;
        const end = Math.min(rows - 1, Math.floor(by + padding));
        for (let row = Math.max(0, Math.floor(ay - padding)); row <= end; row++) {
            const off = row * columns;
            if (row + 0.5 >= ay && row + 0.5 < by) {
                const x = Math.max(0, Math.ceil(ax + (row + 0.5 - ay) * slope - 0.5));
                if (x < columns) this.winding[off + x] += direction;
            }
            const x0 = ay >= row - padding ? ax : ax + (row - padding - ay) * slope;
            const x1 = by <= row + 1 + padding ? bx : bx + (row + 1 + padding - by) * slope;
            const lo = Math.max(0, Math.floor(Math.min(x0, x1) - padding));
            const hi = Math.min(columns - 1, Math.floor(Math.max(x0, x1) + padding));
            if (lo <= hi) this.boundary.fill(1, off + lo, off + hi + 1);
        }
    }

    get full() {
        return this.triangles >= 16000;
    }

    add(geometry: BufferGeometry, matrix: Matrix4) {
        const { position } = geometry.attributes,
            index = geometry.index;
        if (
            !index ||
            this.triangles + index.count / 3 > 24000 ||
            geometry.drawRange.start ||
            geometry.drawRange.count < index.count
        )
            return;
        const m = this.local.multiplyMatrices(this.view, matrix).elements;
        const indices = index.array,
            count = indices.length;
        this.triangles += count / 3;
        if (this.projected.length < position.count * 3) this.projected = new Float64Array(position.count * 3);
        if (this.facing.length < count / 3) this.facing = new Uint8Array(count / 3);
        const p = this.projected,
            f = this.facing;
        for (let i = 0, j = 0; i < position.count; i++, j += 3) {
            const x = position.getX(i),
                y = position.getY(i),
                z = position.getComponent(i, 2);
            const w = m[3] * x + m[7] * y + m[11] * z + m[15];
            p[j + 2] = w;
            if (w < 1 || w >= depthLimit) continue;
            p[j] = (1 + (m[0] * x + m[4] * y + m[8] * z + m[12]) / w) * columns * 0.5;
            p[j + 1] = (1 + (m[1] * x + m[5] * y + m[9] * z + m[13]) / w) * rows * 0.5;
        }
        let visible = false;
        for (let i = 0; i < count; i += 3) {
            const a = 3 * indices[i],
                b = 3 * indices[i + 1],
                c = 3 * indices[i + 2];
            f[i / 3] = 0;
            if (Math.min(p[a + 2], p[b + 2], p[c + 2]) < 1 || Math.max(p[a + 2], p[b + 2], p[c + 2]) >= depthLimit)
                continue;
            if ((p[b] - p[a]) * (p[c + 1] - p[a + 1]) <= (p[c] - p[a]) * (p[b + 1] - p[a + 1])) continue;
            f[i / 3] = 1;
            visible = true;
        }
        if (!visible) return;
        let adj = this.adjacent.get(geometry);
        if (!adj) {
            adj = adjacentFaces(geometry);
            this.adjacent.set(geometry, adj);
        }
        this.winding.fill(0);
        this.boundary.fill(0);
        for (let i = 0; i < count; i += 3) {
            if (!f[i / 3]) continue;
            for (let j = i; j < i + 3; j++) {
                if (adj[j] !== -1 && f[adj[j]]) continue;
                const a = 3 * indices[j],
                    b = 3 * indices[j === i + 2 ? i : j + 1];
                this.edge(p[a], p[a + 1], p[b], p[b + 1]);
            }
        }
        for (let y = 0, i = 0; y < rows; y++) {
            let winding = 0;
            for (let x = 0; x < columns; x++, i++) {
                winding += this.winding[i];
                if (winding <= 0 || this.boundary[i]) continue;
                this.covered[i] = 1;
                this.active = true;
            }
        }
    }

    hidden(bounds: Box3) {
        if (!this.active) return false;
        const m = this.view.elements,
            { min, max } = bounds;
        let x0 = columns,
            x1 = -1,
            y0 = rows,
            y1 = -1;
        for (let i = 0; i < 8; i++) {
            const x = i & 1 ? min.x : max.x,
                y = i & 2 ? min.y : max.y,
                z = i & 4 ? min.z : max.z;
            const w = m[3] * x + m[7] * y + m[11] * z + m[15];
            if (w <= depthLimit + 1) return false;
            const u = (1 + (m[0] * x + m[4] * y + m[8] * z + m[12]) / w) * columns * 0.5;
            const v = (1 + (m[1] * x + m[5] * y + m[9] * z + m[13]) / w) * rows * 0.5;
            x0 = Math.min(x0, u);
            x1 = Math.max(x1, u);
            y0 = Math.min(y0, v);
            y1 = Math.max(y1, v);
        }
        const start = Math.max(0, Math.floor(x0 - padding)),
            end = Math.min(columns - 1, Math.floor(x1 + padding));
        for (let y = Math.max(0, Math.floor(y0 - padding)); y < rows && y <= y1 + padding; y++)
            for (let x = start; x <= end; x++) if (!this.covered[y * columns + x]) return false;
        return true;
    }
}
