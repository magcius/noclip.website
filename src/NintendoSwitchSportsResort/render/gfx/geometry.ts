import { Box3, Matrix4, Quaternion, Sphere, Vector3 } from './math.js';
import type { Params } from '../types.js';

export type VertexData = Float32Array | Uint32Array | Uint16Array | Uint8Array | Int16Array | Int8Array;
export const DynamicDrawUsage = 'dynamic';

export class BufferAttribute {
    array: VertexData;
    itemSize: number;
    normalized: boolean;
    count: number;
    stride: number;
    offset: number;
    readonly divisor: number;
    usage?: string;
    data?: InterleavedBuffer;
    isInstancedBufferAttribute?: boolean;

    version = 0;
    updateRanges: { start: number; count: number }[] = [];
    constructor(array: VertexData, itemSize: number, normalized = false) {
        Object.assign(this, {
            array,
            itemSize,
            normalized,
            count: array.length / itemSize,
            stride: itemSize,
            offset: 0,
        });
        this.divisor = 1;
        if (normalized) {
            if (array instanceof Uint8Array) this.divisor = 255;
            else if (array instanceof Int8Array) this.divisor = 127;
            else if (array instanceof Uint16Array) this.divisor = 65535;
            else this.divisor = 32767;
        }
    }
    getComponent(i: number, j: number) {
        return this.array[this.offset + i * this.stride + j] / this.divisor;
    }
    getX(i: number) {
        return this.getComponent(i, 0);
    }
    getY(i: number) {
        return this.getComponent(i, 1);
    }
    getW(i: number) {
        return this.getComponent(i, 3);
    }
    setComponent(i: number, j: number, n: number) {
        this.array[this.offset + i * this.stride + j] = this.normalized ? Math.round(n * this.divisor) : n;
        return this;
    }
    setX(i: number, n: number) {
        return this.setComponent(i, 0, n);
    }
    setXY(i: number, x: number, y: number) {
        return this.setX(i, x).setComponent(i, 1, y);
    }
    setXYZ(i: number, x: number, y: number, z: number) {
        return this.setXY(i, x, y).setComponent(i, 2, z);
    }
    setXYZW(i: number, x: number, y: number, z: number, w: number) {
        return this.setXYZ(i, x, y, z).setComponent(i, 3, w);
    }
    set needsUpdate(value: boolean) {
        if (value) this.version++;
    }
    setUsage(usage: string) {
        this.usage = usage;
        return this;
    }
    addUpdateRange(start: number, count: number) {
        this.updateRanges.push({ start, count });
    }
    clearUpdateRanges() {
        this.updateRanges.length = 0;
    }
    clone() {
        return new BufferAttribute(this.array.slice(), this.itemSize, this.normalized);
    }
}

export class InstancedBufferAttribute extends BufferAttribute {
    override isInstancedBufferAttribute = true;
}

export class Float32BufferAttribute extends BufferAttribute {
    constructor(a: ArrayLike<number>, n: number) {
        super(new Float32Array(a), n);
    }
}

export class Uint16BufferAttribute extends BufferAttribute {
    constructor(a: ArrayLike<number>, n: number) {
        super(new Uint16Array(a), n);
    }
}

export class InterleavedBuffer extends BufferAttribute {}

export class InterleavedBufferAttribute extends BufferAttribute {
    constructor(data: InterleavedBuffer, size: number, offset: number) {
        super(data.array, size);
        this.data = data;
        this.count = data.count;
        this.offset = offset;
        this.stride = data.stride;
    }
}

const a = new Vector3(),
    b = new Vector3(),
    c = new Vector3();
let serial = 0;

export class BufferGeometry {
    release?: () => void;

    id = ++serial;
    type?: string;
    layoutVersion = 0;
    attributes: Record<string, BufferAttribute> = {};
    index: BufferAttribute | null = null;
    boundingBox: Box3 | null = null;
    boundingSphere: Sphere | null = null;
    drawRange = { start: 0, count: Infinity };
    userData: Params = {};
    clone() {
        const g = new BufferGeometry();
        for (const [name, attr] of Object.entries(this.attributes)) g.setAttribute(name, attr.clone());
        if (this.index) g.index = this.index.clone();
        return g;
    }
    setIndex(v: number[] | VertexData | BufferAttribute | null) {
        this.layoutVersion++;
        if (Array.isArray(v)) v = v.some((i: number) => i > 65535) ? new Uint32Array(v) : new Uint16Array(v);
        this.index = ArrayBuffer.isView(v) ? new BufferAttribute(v, 1) : v;
        return this;
    }
    setDrawRange(start: number, count: number) {
        this.drawRange = { start, count };
    }
    setAttribute(k: string, v: BufferAttribute) {
        this.layoutVersion++;
        this.attributes[k] = v;
        return this;
    }
    hasAttribute(k: string) {
        return this.attributes[k] !== undefined;
    }
    getAttribute(k: string) {
        return this.attributes[k];
    }
    deleteAttribute(k: string) {
        this.layoutVersion++;
        delete this.attributes[k];
    }
    computeBoundingBox() {
        const p = this.attributes.position;
        this.boundingBox ??= new Box3();
        this.boundingBox.makeEmpty();
        for (let i = 0; i < p.count; i++) this.boundingBox.expandByPoint(a.fromBufferAttribute(p, i));
    }
    computeBoundingSphere() {
        const p = this.attributes.position;
        if (!this.boundingBox) this.computeBoundingBox();
        this.boundingSphere ??= new Sphere();
        const center = this.boundingBox!.getCenter(this.boundingSphere.center);
        let max = 0;
        for (let i = 0; i < p.count; i++) max = Math.max(max, a.fromBufferAttribute(p, i).distanceToSquared(center));
        this.boundingSphere.radius = Math.sqrt(max);
    }
    computeVertexNormals() {
        const p = this.attributes.position,
            indices = this.index?.array;
        const n = new BufferAttribute(new Float32Array(3 * p.count), 3);
        for (let i = 0; i < (indices?.length ?? p.count); i += 3) {
            a.fromBufferAttribute(p, indices?.[i] ?? i);
            b.fromBufferAttribute(p, indices?.[i + 1] ?? i + 1).sub(a);
            c.fromBufferAttribute(p, indices?.[i + 2] ?? i + 2).sub(a);
            a.crossVectors(b, c);
            for (let k = i; k < i + 3; k++) {
                const v = 3 * (indices?.[k] ?? k);
                n.array[v] += a.x;
                n.array[v + 1] += a.y;
                n.array[v + 2] += a.z;
            }
        }
        for (let i = 0; i < p.count; i++)
            a.fromBufferAttribute(n, i)
                .normalize()
                .toArray(n.array, 3 * i);
        this.setAttribute('normal', n);
    }
    applyMatrix4(m: Matrix4) {
        const p = this.attributes.position,
            n = this.attributes.normal;
        for (let i = 0; i < p.count; i++) {
            a.fromBufferAttribute(p, i)
                .applyMatrix4(m)
                .toArray(p.array, i * 3);
            if (n)
                a.fromBufferAttribute(n, i)
                    .transformDirection(m)
                    .toArray(n.array, i * 3);
        }
        if (this.boundingBox) this.computeBoundingBox();
        if (this.boundingSphere) this.computeBoundingSphere();
        return this;
    }
    applyQuaternion(q: Quaternion) {
        return this.applyMatrix4(new Matrix4().compose([0, 0, 0], q, [1, 1, 1]));
    }
    translate(x: number, y: number, z: number) {
        return this.applyMatrix4(new Matrix4().makeTranslation(x, y, z));
    }
    dispose() {
        this.release?.();
    }
}

export class InstancedBufferGeometry extends BufferGeometry {
    instanceCount = Infinity;
}

export class PlaneGeometry extends BufferGeometry {
    constructor(w = 1, h = 1) {
        super();
        const x = w / 2,
            y = h / 2;
        this.setAttribute('position', new Float32BufferAttribute([-x, y, 0, x, y, 0, -x, -y, 0, x, -y, 0], 3));
        this.setAttribute('normal', new Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
        this.setAttribute('uv', new Float32BufferAttribute([0, 1, 1, 1, 0, 0, 1, 0], 2));
        this.setIndex([0, 2, 1, 2, 3, 1]);
    }
}

export function mergeGeometries(parts: BufferGeometry[]) {
    const g = new BufferGeometry(),
        count = parts.reduce((s, p) => s + p.attributes.position.count, 0);
    for (const [name, attr] of Object.entries(parts[0].attributes)) {
        const array = new (attr.array.constructor as new (length: number) => VertexData)(count * attr.itemSize);
        let offset = 0;
        for (const p of parts) {
            const data = p.attributes[name].array;
            array.set(data, offset);
            offset += data.length;
        }
        g.setAttribute(name, new BufferAttribute(array, attr.itemSize, attr.normalized));
    }
    if (!parts[0].index) return g;
    const index = new Uint32Array(parts.reduce((s, p) => s + p.index!.count, 0));
    let offset = 0,
        k = 0;
    for (const p of parts) {
        for (const i of p.index!.array) index[k++] = i + offset;
        offset += p.attributes.position.count;
    }
    return g.setIndex(index);
}
