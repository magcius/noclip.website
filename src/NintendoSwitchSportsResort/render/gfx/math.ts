import type { BufferAttribute } from './geometry.js';
import type { InstancedMesh, Mesh, Object3D } from './model.js';

import * as gl from 'gl-matrix';

type Components = { [index: number]: number };
type NumericArgs<A> = { [I in keyof A]: A[I] extends ArrayLike<number> ? Components : A[I] };

function numericOps<T>(ops: T) {
    return ops as {
        [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: NumericArgs<A>) => R : T[K];
    };
}

const vec2 = numericOps(gl.vec2);
const vec3 = numericOps(gl.vec3);
const vec4 = numericOps(gl.vec4);
const quat = numericOps(gl.quat);
const mat3 = numericOps(gl.mat3);
export const mat4 = numericOps(gl.mat4);

export const MathUtils = {
    degToRad: (n: number) => n * (Math.PI / 180),
    radToDeg: (n: number) => n * (180 / Math.PI),
    clamp: (n: number, a: number, b: number) => Math.max(a, Math.min(b, n)),
    lerp: (a: number, b: number, t: number) => a + (b - a) * t,
    euclideanModulo: (v: number, n: number) => ((v % n) + n) % n,
    ceilPowerOfTwo: (n: number) => 2 ** Math.ceil(Math.log2(n)),
    smoothstep(x: number, a: number, b: number) {
        if (x <= a) return 0;
        if (x >= b) return 1;
        const t = (x - a) / (b - a);
        return t * t * (3 - 2 * t);
    },
};

abstract class Vector {
    [index: number]: number;
    abstract get size(): number;
    abstract get ops(): typeof vec2 | typeof vec3 | typeof vec4;

    get x() {
        return this[0];
    }
    set x(n: number) {
        this[0] = n;
    }
    get y() {
        return this[1];
    }
    set y(n: number) {
        this[1] = n;
    }
    get z() {
        return this[2];
    }
    set z(n: number) {
        this[2] = n;
    }
    get w() {
        return this[3];
    }
    set w(n: number) {
        this[3] = n;
    }
    *[Symbol.iterator]() {
        for (let i = 0; i < this.size; i++) yield this[i];
    }
    toArray(out: Components = [], i = 0) {
        for (let j = 0; j < this.size; j++) out[i + j] = this[j];
        return out;
    }
    fromArray(a: ArrayLike<number>, i = 0) {
        for (let j = 0; j < this.size; j++) this[j] = a[i + j];
        return this;
    }
    copy(a: Components) {
        this.ops.copy(this, a);
        return this;
    }
    clone() {
        return new (this.constructor as new () => this)().copy(this);
    }
    setComponent(i: number, n: number) {
        this[i] = n;
        return this;
    }
    getComponent(i: number) {
        return this[i];
    }
    setScalar(n: number) {
        for (let i = 0; i < this.size; i++) this[i] = n;
        return this;
    }
    floor() {
        this.ops.floor(this, this);
        return this;
    }
    ceil() {
        this.ops.ceil(this, this);
        return this;
    }
    equals(v: Components) {
        return this.ops.exactEquals(this, v);
    }
    length() {
        return this.ops.length(this);
    }
    normalize() {
        this.ops.normalize(this, this);
        return this;
    }
    distanceTo(v: Components) {
        return this.ops.distance(this, v);
    }
    distanceToSquared(v: Components) {
        return this.ops.squaredDistance(this, v);
    }
    lerp(v: Components, t: number) {
        this.ops.lerp(this, this, v, t);
        return this;
    }
    lerpVectors(a: Components, b: Components, t: number) {
        this.ops.lerp(this, a, b, t);
        return this;
    }
    add(v: Components) {
        this.ops.add(this, this, v);
        return this;
    }
    addScalar(n: number) {
        for (let i = 0; i < this.size; i++) this[i] += n;
        return this;
    }
    subScalar(n: number) {
        return this.addScalar(-n);
    }
    addScaledVector(v: Components, n: number) {
        this.ops.scaleAndAdd(this, this, v, n);
        return this;
    }
    sub(v: Components) {
        this.ops.subtract(this, this, v);
        return this;
    }
    subVectors(a: Components, b: Components) {
        this.ops.subtract(this, a, b);
        return this;
    }
    multiply(v: Components) {
        this.ops.multiply(this, this, v);
        return this;
    }
    multiplyScalar(n: number) {
        this.ops.scale(this, this, n);
        return this;
    }
    divideScalar(n: number) {
        return this.multiplyScalar(1 / n);
    }
    dot(v: Components) {
        return this.ops.dot(this, v);
    }
    clampLength(lo: number, hi: number) {
        const n = this.length();
        return this.multiplyScalar(MathUtils.clamp(n, lo, hi) / (n || 1));
    }
    fromBufferAttribute(a: BufferAttribute, i: number) {
        for (let j = 0; j < this.size; j++) this[j] = a.getComponent(i, j);
        return this;
    }
}

export class Vector2 extends Vector {
    constructor(x = 0, y = 0) {
        super();
        this.set(x, y);
    }
    get size() {
        return 2;
    }
    get ops() {
        return vec2;
    }
    set(x: number, y: number) {
        vec2.set(this, x, y);
        return this;
    }
}

export class Vector3 extends Vector {
    constructor(x = 0, y = 0, z = 0) {
        super();
        this.set(x, y, z);
    }
    get size() {
        return 3;
    }
    get ops() {
        return vec3;
    }
    set(x: number, y: number, z: number) {
        vec3.set(this, x, y, z);
        return this;
    }
    lengthSq() {
        return vec3.squaredLength(this);
    }
    cross(v: Vector3) {
        vec3.cross(this, this, v);
        return this;
    }
    crossVectors(a: Vector3, b: Vector3) {
        vec3.cross(this, a, b);
        return this;
    }
    applyMatrix4(m: Matrix4) {
        vec3.transformMat4(this, this, m.elements);
        return this;
    }
    applyQuaternion(q: Quaternion) {
        vec3.transformQuat(this, this, q);
        return this;
    }
    applyEuler(e: Euler) {
        return this.applyQuaternion(tempQuat.setFromEuler(e));
    }
    applyAxisAngle(a: Vector3, theta: number) {
        quat.setAxisAngle(tempQuat, a, theta);
        return this.applyQuaternion(tempQuat);
    }
    applyNormalMatrix(m: Matrix3) {
        vec3.transformMat3(this, this, m.elements);
        return this.normalize();
    }
    transformDirection(m: Matrix4) {
        vec3.transformMat3(this, this, mat3.fromMat4(temp3, m.elements));
        return this.normalize();
    }
    setFromMatrixPosition(m: Matrix4) {
        return this.fromArray(m.elements, 12);
    }
    setFromMatrixColumn(m: Matrix4, i: number) {
        return this.fromArray(m.elements, 4 * i);
    }
    setFromSphericalCoords(r: number, p: number, t: number) {
        return this.set(r * Math.sin(p) * Math.sin(t), r * Math.cos(p), r * Math.sin(p) * Math.cos(t));
    }
    random() {
        return this.set(Math.random(), Math.random(), Math.random());
    }
    randomDirection() {
        vec3.random(this);
        return this;
    }
    min(v: Vector3) {
        vec3.min(this, this, v);
        return this;
    }
    max(v: Vector3) {
        vec3.max(this, this, v);
        return this;
    }
}

export class Vector4 extends Vector {
    constructor(x = 0, y = 0, z = 0, w = 1) {
        super();
        this.set(x, y, z, w);
    }
    get size() {
        return 4;
    }
    get ops() {
        return vec4;
    }
    set(x: number, y: number, z: number, w: number) {
        vec4.set(this, x, y, z, w);
        return this;
    }
    applyMatrix4(m: Matrix4) {
        vec4.transformMat4(this, this, m.elements);
        return this;
    }
}

export class Color extends Vector3 {
    get r() {
        return this[0];
    }
    set r(n: number) {
        this[0] = n;
    }
    get g() {
        return this[1];
    }
    set g(n: number) {
        this[1] = n;
    }
    get b() {
        return this[2];
    }
    set b(n: number) {
        this[2] = n;
    }
    get isColor() {
        return true;
    }
    constructor(r: Color | number | string = 1, g?: number, b?: number) {
        super();
        if (arguments.length === 1) this.set(r);
        else this.setRGB(Number(r), g ?? 1, b ?? 1);
    }
    override set(r: Color | number | string, g?: number, b?: number) {
        if (typeof r === 'number' && g !== undefined && b !== undefined) return this.setRGB(r, g, b);
        if (r instanceof Color) return this.copy(r);
        if (typeof r === 'string') r = parseInt(r.slice(1), 16);
        for (let i = 0; i < 3; i++) {
            const t = ((r >> ((2 - i) * 8)) & 255) / 255;
            this[i] = t <= 0.04045 ? t / 12.92 : ((t + 0.055) / 1.055) ** 2.4;
        }
        return this;
    }
    setRGB(r: number, g: number, b: number) {
        vec3.set(this, r, g, b);
        return this;
    }
}

export class Euler {
    private _x: number;
    private _y: number;
    private _z: number;
    order: string;
    change?: () => void;

    constructor(x = 0, y = 0, z = 0, order = 'XYZ') {
        this.set(x, y, z, order);
    }
    set(x: number, y: number, z: number, order: string = this.order) {
        this._x = x;
        this._y = y;
        this._z = z;
        this.order = order;
        this.change?.();
        return this;
    }
    get x() {
        return this._x;
    }
    set x(x: number) {
        this._x = x;
        this.change?.();
    }
    get y() {
        return this._y;
    }
    set y(y: number) {
        this._y = y;
        this.change?.();
    }
    get z() {
        return this._z;
    }
    set z(z: number) {
        this._z = z;
        this.change?.();
    }
    fromArray(a: [number, number, number, string?] | number[]) {
        return this.set(a[0], a[1], a[2], typeof a[3] === 'string' ? a[3] : this.order);
    }
}

export class Quaternion extends Vector4 {
    setFromEuler(e: Euler) {
        quat.identity(this);
        for (const axis of e.order) {
            if (axis === 'X') quat.rotateX(this, this, e.x);
            else if (axis === 'Y') quat.rotateY(this, this, e.y);
            else if (axis === 'Z') quat.rotateZ(this, this, e.z);
        }
        return this;
    }
    setFromUnitVectors(a: Vector3, b: Vector3) {
        quat.rotationTo(this, a, b);
        return this;
    }
    override multiply(q: Vector) {
        quat.multiply(this, this, q);
        return this;
    }
    invert() {
        quat.invert(this, this);
        return this;
    }
}

const tempQuat = new Quaternion(),
    temp3 = new Float64Array(9);

export class Matrix3 {
    elements = new Float64Array(9);
    constructor() {
        mat3.identity(this.elements);
    }
    setFromMatrix4(m: Matrix4) {
        mat3.fromMat4(this.elements, m.elements);
        return this;
    }
    getNormalMatrix(m: Matrix4) {
        mat3.normalFromMat4(this.elements, m.elements);
        return this;
    }
    set(...v: number[]) {
        mat3.transpose(this.elements, v);
        return this;
    }
    fromArray(a: ArrayLike<number>, i = 0) {
        for (let j = 0; j < 9; j++) this.elements[j] = a[i + j];
        return this;
    }
    clone() {
        return new Matrix3().fromArray(this.elements);
    }
    copy(m: Matrix3) {
        return this.fromArray(m.elements);
    }
    toArray(out: Components = [], i = 0) {
        for (let j = 0; j < 9; j++) out[i + j] = this.elements[j];
        return out;
    }
}

const zero = [0, 0, 0],
    one = [1, 1, 1],
    temp4 = new Float64Array(16);

export class Matrix4 {
    elements = new Float64Array(16);
    constructor() {
        mat4.identity(this.elements);
    }
    set(...v: number[]) {
        mat4.transpose(this.elements, v);
        return this;
    }
    fromArray(a: ArrayLike<number>, i = 0) {
        for (let j = 0; j < 16; j++) this.elements[j] = a[i + j];
        return this;
    }
    toArray(out: Components = [], i = 0) {
        for (let j = 0; j < 16; j++) out[i + j] = this.elements[j];
        return out;
    }
    copy(m: Matrix4) {
        this.elements.set(m.elements);
        return this;
    }
    clone() {
        return new Matrix4().copy(this);
    }
    equals(m: Matrix4) {
        return mat4.exactEquals(this.elements, m.elements);
    }
    determinant() {
        return mat4.determinant(this.elements);
    }
    multiply(m: Matrix4) {
        return this.multiplyMatrices(this, m);
    }
    premultiply(m: Matrix4) {
        return this.multiplyMatrices(m, this);
    }
    multiplyMatrices(a: Matrix4, b: Matrix4) {
        mat4.multiply(this.elements, a.elements, b.elements);
        return this;
    }
    invert() {
        if (!mat4.invert(this.elements, this.elements)) this.elements.fill(0);
        return this;
    }
    compose(p: Components, q: Components, s: Components) {
        mat4.fromRotationTranslationScale(this.elements, q, p, s);
        return this;
    }
    decompose(p: Vector3, q: Quaternion, s: Vector3) {
        const m = this.elements;
        mat4.getTranslation(p, m);
        mat4.getScaling(s, m);
        if (this.determinant() < 0) s.x = -s.x;
        mat3.fromMat4(temp3, m);
        for (let i = 0; i < 9; i++) temp3[i] /= s[Math.floor(i / 3)] || 1;
        quat.fromMat3(q, temp3);
        return this;
    }
    getMaxScaleOnAxis() {
        const e = this.elements;
        return Math.sqrt(
            Math.max(
                e[0] ** 2 + e[1] ** 2 + e[2] ** 2,
                e[4] ** 2 + e[5] ** 2 + e[6] ** 2,
                e[8] ** 2 + e[9] ** 2 + e[10] ** 2
            )
        );
    }
    makeTranslation(x: number | Vector3, y = 0, z = 0): this {
        mat4.fromTranslation(this.elements, typeof x === 'number' ? [x, y, z] : x);
        return this;
    }
    makeScale(x: number, y: number, z: number) {
        mat4.fromScaling(this.elements, [x, y, z]);
        return this;
    }
    scale(v: Vector3) {
        mat4.scale(this.elements, this.elements, v);
        return this;
    }
    makeRotationFromEuler(e: Euler) {
        return this.compose(zero, tempQuat.setFromEuler(e), one);
    }
    makeRotationZ(v: number) {
        mat4.fromZRotation(this.elements, v);
        return this;
    }
    makeOrthographic(l: number, r: number, t: number, b: number, n: number, f: number) {
        mat4.ortho(this.elements, l, r, b, t, n, f);
        return this;
    }
    setPosition(x: number | Vector3, y = 0, z = 0): this {
        if (typeof x !== 'number') return this.setPosition(x.x, x.y, x.z);
        this.elements[12] = x;
        this.elements[13] = y;
        this.elements[14] = z;
        return this;
    }
    lookAt(eye: Components, target: Components, up: Components) {
        mat4.targetTo(temp4, eye, target, up);
        temp4[12] = temp4[13] = temp4[14] = 0;
        this.elements.set(temp4);
        return this;
    }
}

const v0 = new Vector3(),
    v1 = new Vector3(),
    v2 = new Vector3(),
    edge = new Vector3();

export class Sphere {
    center: Vector3;
    radius: number;

    constructor(center = new Vector3(), radius = -1) {
        this.center = center;
        this.radius = radius;
    }
    makeEmpty() {
        this.radius = -1;
        this.center.setScalar(0);
        return this;
    }
    copy(s: Sphere) {
        this.center.copy(s.center);
        this.radius = s.radius;
        return this;
    }
    clone() {
        return new Sphere().copy(this);
    }
    applyMatrix4(m: Matrix4) {
        this.center.applyMatrix4(m);
        this.radius *= m.getMaxScaleOnAxis();
        return this;
    }
    intersectsSphere(s: Sphere) {
        return s.center.distanceToSquared(this.center) <= (this.radius + s.radius) ** 2;
    }
    containsPoint(p: Vector3) {
        return this.center.distanceToSquared(p) <= this.radius * this.radius;
    }
    distanceToPoint(p: Vector3) {
        return this.center.distanceTo(p) - this.radius;
    }
    union(other: Sphere) {
        if (other.radius < 0) return this;
        if (this.radius < 0) return this.copy(other);
        const d = this.center.distanceTo(other.center);
        if (d + other.radius <= this.radius) return this;
        if (d + this.radius <= other.radius) return this.copy(other);
        const r = (this.radius + other.radius + d) * 0.5;
        this.center.lerp(other.center, (r - this.radius) / d);
        this.radius = r;
        return this;
    }
}

export class Box3 {
    min: Vector3;
    max: Vector3;

    constructor(min = new Vector3(Infinity, Infinity, Infinity), max = new Vector3(-Infinity, -Infinity, -Infinity)) {
        this.min = min;
        this.max = max;
    }
    copy(b: Box3) {
        this.min.copy(b.min);
        this.max.copy(b.max);
        return this;
    }
    clone() {
        return new Box3().copy(this);
    }
    set(a: Vector3, b: Vector3) {
        this.min.copy(a);
        this.max.copy(b);
        return this;
    }
    isEmpty() {
        return this.min.x > this.max.x || this.min.y > this.max.y || this.min.z > this.max.z;
    }
    makeEmpty() {
        this.min.setScalar(Infinity);
        this.max.setScalar(-Infinity);
        return this;
    }
    expandByPoint(p: Vector3) {
        this.min.min(p);
        this.max.max(p);
        return this;
    }
    intersectsSphere(s: Sphere) {
        return v0.copy(s.center).max(this.min).min(this.max).distanceToSquared(s.center) <= s.radius * s.radius;
    }
    intersectsBox(b: Box3) {
        for (let i = 0; i < 3; i++) if (this.max[i] < b.min[i] || this.min[i] > b.max[i]) return false;
        return true;
    }
    union(b: Box3) {
        this.min.min(b.min);
        this.max.max(b.max);
        return this;
    }
    containsPoint(p: Vector3) {
        for (let i = 0; i < 3; i++) if (p[i] < this.min[i] || p[i] > this.max[i]) return false;
        return true;
    }
    getCenter(out: Vector3) {
        return this.isEmpty() ? out.setScalar(0) : out.copy(this.min).lerp(this.max, 0.5);
    }
    getSize(out: Vector3) {
        return this.isEmpty() ? out.setScalar(0) : out.subVectors(this.max, this.min);
    }
    setFromCenterAndSize(center: Vector3, size: Vector3) {
        this.min.copy(center).addScaledVector(size, -0.5);
        this.max.copy(center).addScaledVector(size, 0.5);
        return this;
    }
    getBoundingSphere(s: Sphere) {
        if (this.isEmpty()) return s.makeEmpty();
        this.getCenter(s.center);
        s.radius = this.min.distanceTo(s.center);
        return s;
    }
    distanceToPoint(v: Vector3) {
        return v0.copy(v).max(this.min).min(this.max).distanceTo(v);
    }
    applyMatrix4(m: Matrix4) {
        if (this.isEmpty()) return this;
        const a = v0.copy(this.min),
            b = v1.copy(this.max),
            e = m.elements;
        for (let i = 0; i < 3; i++) {
            let lo = e[12 + i],
                hi = lo;
            for (let j = 0; j < 3; j++) {
                const k = e[4 * j + i],
                    x = k * a[j],
                    y = k * b[j];
                lo += Math.min(x, y);
                hi += Math.max(x, y);
            }
            this.min[i] = lo;
            this.max[i] = hi;
        }
        return this;
    }
    setFromObject(obj: Object3D) {
        this.makeEmpty();
        return this.expandByObject(obj);
    }
    expandByObject(obj: Object3D) {
        obj.updateWorldMatrix(true, true);
        const temp = new Box3(),
            m = new Matrix4();
        obj.traverse(o => {
            if (!('geometry' in o) || !o.geometry) return;
            const mesh = o as Mesh;
            const g = mesh.geometry;
            if (!g.boundingBox) g.computeBoundingBox();
            if ('instanceMatrix' in mesh) {
                for (let i = 0; i < (mesh as InstancedMesh).count; i++) {
                    (mesh as InstancedMesh).getMatrixAt(i, m);
                    this.union(temp.copy(g.boundingBox!).applyMatrix4(m.premultiply(o.matrixWorld)));
                }
            } else this.union(temp.copy(g.boundingBox!).applyMatrix4(o.matrixWorld));
        });
        return this;
    }
}

export class Frustum {
    planes = Array.from({ length: 6 }, () => new Float64Array(4));
    setFromProjectionMatrix(m: Matrix4) {
        const e = m.elements;
        for (let i = 0; i < 6; i++) {
            const p = this.planes[i];
            for (let c = 0; c < 16; c += 4) p[c / 4] = e[c + 3] + (i % 2 ? 1 : -1) * e[c + (i >> 1)];
            vec4.scale(p, p, 1 / (vec3.length(p) || 1));
        }
        return this;
    }
    intersectsSphere(s: Sphere) {
        return this.intersectsBall(s.center, s.radius);
    }
    intersectsBall(center: Vector3, radius: number) {
        for (const p of this.planes) if (vec3.dot(center, p) + p[3] < -radius) return false;
        return true;
    }
    intersectsBox(b: Box3) {
        for (const p of this.planes) {
            let t = p[3];
            for (let i = 0; i < 3; i++) t += p[i] * (p[i] < 0 ? b.min : b.max)[i];
            if (t < 0) return false;
        }
        return true;
    }
}

export class Ray {
    origin = new Vector3();
    direction = new Vector3(0, 0, -1);
    intersectsBox(b: Box3) {
        let near = 0,
            far = Infinity;
        for (let i = 0; i < 3; i++) {
            const o = this.origin[i],
                d = this.direction[i];
            if (!d) {
                if (o < b.min[i] || o > b.max[i]) return false;
                continue;
            }
            const a = (b.min[i] - o) / d,
                z = (b.max[i] - o) / d;
            near = Math.max(near, Math.min(a, z));
            far = Math.min(far, Math.max(a, z));
            if (far < near) return false;
        }
        return true;
    }
}

export class Line3 {
    start: Vector3;
    end: Vector3;

    constructor(start = new Vector3(), end = new Vector3()) {
        this.start = start;
        this.end = end;
    }
    closestPointToPoint(p: Vector3, clamp: boolean, out: Vector3) {
        edge.subVectors(this.end, this.start);
        const t = v0.subVectors(p, this.start).dot(edge) / (edge.dot(edge) || 1);
        return out.copy(this.start).addScaledVector(edge, clamp ? MathUtils.clamp(t, 0, 1) : t);
    }
}

export class Triangle {
    a: Vector3;
    b: Vector3;
    c: Vector3;

    constructor(a: Vector3, b: Vector3, c: Vector3) {
        Object.assign(this, { a, b, c });
    }
    getArea() {
        return v2.crossVectors(v0.subVectors(this.a, this.b), v1.subVectors(this.a, this.c)).length() * 0.5;
    }
}

export class LineCurve3 {
    a: Vector3;
    b: Vector3;

    constructor(a: Vector3, b: Vector3) {
        this.a = a;
        this.b = b;
    }
    getPointAt(u: number, out = new Vector3()) {
        return out.lerpVectors(this.a, this.b, u);
    }
    getTangentAt(_u: number, out = new Vector3()) {
        return out.subVectors(this.b, this.a).normalize();
    }
    getLength() {
        return this.a.distanceTo(this.b);
    }
}

export class CubicBezierCurve3 {
    a: Vector3;
    b: Vector3;
    c: Vector3;
    d: Vector3;
    private arc: number[];

    constructor(a: Vector3, b: Vector3, c: Vector3, d: Vector3) {
        Object.assign(this, { a, b, c, d });
        this.arc = [0];
        let prev = a.clone(),
            p = new Vector3();
        for (let i = 1; i <= 200; i++) {
            this.point(i / 200, p);
            this.arc.push(this.arc[i - 1] + p.distanceTo(prev));
            prev.copy(p);
        }
    }
    point(t: number, out: Vector3) {
        const u = 1 - t;
        return out
            .copy(this.a)
            .multiplyScalar(u ** 3)
            .addScaledVector(this.b, 3 * t * u * u)
            .addScaledVector(this.c, 3 * t * t * u)
            .addScaledVector(this.d, t ** 3);
    }
    getLength() {
        return this.arc[200];
    }
    parameter(u: number) {
        const length = u * this.getLength();
        let l = 0,
            r = 200;
        while (r - l > 1) {
            const j = (l + r) >> 1;
            if (this.arc[j] < length) l = j;
            else r = j;
        }
        return (l + (length - this.arc[l]) / (this.arc[r] - this.arc[l] || 1)) / 200;
    }
    getPointAt(u: number, out = new Vector3()) {
        return this.point(this.parameter(u), out);
    }
    getTangentAt(u: number, out = new Vector3()) {
        const t = this.parameter(u);
        return out
            .subVectors(this.point(Math.min(1, t + 0.0001), v0), this.point(Math.max(0, t - 0.0001), v1))
            .normalize();
    }
}
