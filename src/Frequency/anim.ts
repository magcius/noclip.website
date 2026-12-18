import {
    AnimFilter,
    Billboard,
    FilterType,
    Interp,
    Key,
    Matrix43,
    TransAnim,
    Transformable,
    VecKey,
} from './rnd.js';

const slerpLinearEpsilon = 1e-5;

/** A frame filter and the level it retains between updates. */
export class FilterState {
    private level: number;
    private vel = 0;

    constructor(
        /** The filter and its parameters. */
        public filter: AnimFilter,
    ) {
        this.level = filter.params[0];
    }

    /**
     * Filters a frame, updating the stored level.
     *
     * @param x Input frame number.
     * @returns Filtered frame number.
     */
    public apply(x: number): number {
        const p = this.filter.params;
        switch (this.filter.type) {
            case FilterType.ScaleOffset:
                return x * p[0] + p[1];
            case FilterType.MinMaxLoop: {
                const [min, max] = p;
                if (this.filter.loop) {
                    const span = max - min;
                    let w = (x - min) % span;
                    if (w < 0) {
                        w += span;
                    }
                    return min + w;
                }
                return Math.max(Math.min(x, max), min);
            }
            case FilterType.ZeroOrder: {
                const d = x - this.level;
                if (p[1] < d) {
                    this.level += p[1];
                } else if (d < -p[1]) {
                    this.level -= p[1];
                } else {
                    this.level = x;
                }
                return this.level;
            }
            case FilterType.FirstOrder:
                this.level += (x - this.level) * p[1];
                return this.level;
            case FilterType.SecondOrder:
                this.vel += p[1] * (x - this.level) - p[2] * this.vel;
                this.level += this.vel;
                return this.level;
        }
    }
}

interface Bracket<K> {
    prev: K;
    next: K;
    t: number;
}

/**
 * Finds the keys on either side of a frame and the blend between them. Frames outside the keys
 * clamp to the nearest end key.
 *
 * @template K Key type, ordered by ascending frame.
 * @param keys Keys sorted by frame.
 * @param frame Frame to look up.
 * @returns Previous key, next key and a blend from 0 to 1, or null for no keys.
 */
export function bracket<K extends { frame: number }>(keys: K[], frame: number): Bracket<K> | null {
    if (keys.length === 0) {
        return null;
    }
    if (frame <= keys[0].frame) {
        return { prev: keys[0], next: keys[0], t: 0 };
    }
    const last = keys[keys.length - 1];
    if (last.frame <= frame) {
        return { prev: last, next: last, t: 1 };
    }
    for (let i = 1; i < keys.length; i++) {
        if (frame <= keys[i].frame) {
            const prev = keys[i - 1];
            const next = keys[i];
            return { prev, next, t: (frame - prev.frame) / (next.frame - prev.frame) };
        }
    }
    return null;
}

/**
 * Linearly interpolates vector keys at a frame.
 *
 * @param keys Vector keys sorted by frame.
 * @param frame Frame to evaluate.
 * @param out Receives the interpolated vector, one component per element.
 * @returns False for no keys, when `out` does not change.
 */
export function lerpKeys(keys: Key<Float32Array>[], frame: number, out: Float32Array): boolean {
    const b = bracket(keys, frame);
    if (b === null) {
        return false;
    }
    for (let i = 0; i < out.length; i++) {
        out[i] = b.next.value[i] * b.t + b.prev.value[i] * (1 - b.t);
    }
    return true;
}

/**
 * Linearly interpolates scalar keys at a frame.
 *
 * @param keys Scalar keys sorted by frame.
 * @param frame Frame to evaluate.
 * @returns Interpolated value, or null for no keys.
 */
export function lerpFloatKeys(keys: Key<number>[], frame: number): number | null {
    const b = bracket(keys, frame);
    if (b === null) {
        return null;
    }
    return b.next.value * b.t + b.prev.value * (1 - b.t);
}

/**
 * Spherical interpolation between two quaternions along the shorter arc, falling back to a linear
 * blend for nearly equal ones.
 *
 * @param from Start quaternion as X, Y, Z and W.
 * @param to End quaternion as X, Y, Z and W.
 * @param out Receives the blended quaternion.
 * @param t Blend from 0 at `from` to 1 at `to`.
 */
export function quatSlerp(
    from: ArrayLike<number>,
    to: ArrayLike<number>,
    out: Float32Array,
    t: number,
): void {
    if (t === 0) {
        out.set(from as Float32Array);
        return;
    }
    if (t === 1) {
        out.set(to as Float32Array);
        return;
    }
    let dot = from[0] * to[0] + from[1] * to[1] + from[2] * to[2] + from[3] * to[3];
    let sign = 1;
    if (dot < 0) {
        sign = -1;
        dot = -dot;
    }
    let fromScale: number;
    let toScale: number;
    if (1 - dot > slerpLinearEpsilon) {
        const theta = Math.acos(dot);
        const inv = 1 / Math.sin(theta);
        fromScale = Math.sin((1 - t) * theta) * inv;
        toScale = Math.sin(t * theta) * inv;
    } else {
        fromScale = 1 - t;
        toScale = t;
    }
    for (let i = 0; i < 4; i++) {
        out[i] = fromScale * from[i] + toScale * sign * to[i];
    }
}

/**
 * Writes the rotation of a unit quaternion into the basis rows of a transform.
 *
 * @param q Unit quaternion as X, Y, Z and W.
 * @param m Transform whose basis rows change; the translation row does not.
 */
export function quatToRows(q: ArrayLike<number>, m: Matrix43): void {
    const x2 = q[0] + q[0];
    const y2 = q[1] + q[1];
    const z2 = q[2] + q[2];
    const xx = x2 * q[0];
    const yy = y2 * q[1];
    const zz = z2 * q[2];
    const xy = x2 * q[1];
    const xz = x2 * q[2];
    const yz = y2 * q[2];
    const wx = x2 * q[3];
    const wy = y2 * q[3];
    const wz = z2 * q[3];
    m[0] = 1 - yy - zz;
    m[1] = xy + wz;
    m[2] = xz - wy;
    m[3] = xy - wz;
    m[4] = 1 - zz - xx;
    m[5] = yz + wx;
    m[6] = xz + wy;
    m[7] = yz - wx;
    m[8] = 1 - xx - yy;
}

/**
 * Writes the rotation of Euler angles into the basis rows of a transform.
 *
 * @param a X, Y and Z angles in radians.
 * @param m Transform whose first nine elements change.
 */
export function eulerToRows(a: ArrayLike<number>, m: Float32Array): void {
    const sz = Math.sin(a[2]);
    const cz = Math.cos(a[2]);
    const sy = Math.sin(a[1]);
    const cy = Math.cos(a[1]);
    const sx = Math.sin(a[0]);
    const cx = Math.cos(a[0]);
    m[0] = cy * cz - sy * sz * sx;
    m[1] = cy * sz + cz * sy * sx;
    m[2] = -sy * cx;
    m[3] = -cx * sz;
    m[4] = cx * cz;
    m[5] = sx;
    m[6] = cz * sy + cy * sz * sx;
    m[7] = sy * sz - cy * cz * sx;
    m[8] = cy * cx;
}

function normalize3(v: Float32Array, o: number): void {
    const l = Math.hypot(v[o], v[o + 1], v[o + 2]);
    if (l > 0) {
        v[o] /= l;
        v[o + 1] /= l;
        v[o + 2] /= l;
    }
}

/**
 * Writes basis rows with Y along `axisY`, X perpendicular to Y and `ref`, and Z completing a
 * right-handed frame.
 *
 * @param axisY Direction for the Y row; need not be unit length.
 * @param ref Reference direction that fixes the X row.
 * @param m Transform whose basis rows change.
 */
export function buildOrthonormal(
    axisY: ArrayLike<number>,
    ref: ArrayLike<number>,
    m: Matrix43,
): void {
    m[3] = axisY[0];
    m[4] = axisY[1];
    m[5] = axisY[2];
    normalize3(m, 3);
    m[0] = m[4] * ref[2] - m[5] * ref[1];
    m[1] = m[5] * ref[0] - m[3] * ref[2];
    m[2] = m[3] * ref[1] - m[4] * ref[0];
    normalize3(m, 0);
    m[6] = m[1] * m[5] - m[2] * m[4];
    m[7] = m[2] * m[3] - m[0] * m[5];
    m[8] = m[0] * m[4] - m[1] * m[3];
}

function hermite(k0: VecKey, k1: VecKey, t: number, out: Float32Array): void {
    if (t === 0) {
        out.set(k0.value.subarray(0, 3));
        return;
    }
    if (t === 1) {
        out.set(k1.value.subarray(0, 3));
        return;
    }
    const t2 = t * t;
    const t3 = t2 * t;
    const a = 2 * t3 - 3 * t2 + 1;
    const b = t3 - 2 * t2 + t;
    const c = -2 * t3 + 3 * t2;
    const d = t3 - t2;
    for (let i = 0; i < 3; i++) {
        out[i] = k0.value[i] * a + k0.tangentOut[i] * b + k1.value[i] * c + k1.tangentIn[i] * d;
    }
}

function hermiteDerivative(k0: VecKey, k1: VecKey, t: number, out: Float32Array): void {
    const t2 = t * t;
    const a = 6 * t2 - 6 * t;
    const b = 3 * t2 - 4 * t + 1;
    const c = -6 * t2 + 6 * t;
    const d = 3 * t2 - 2 * t;
    for (let i = 0; i < 3; i++) {
        out[i] = k0.value[i] * a + k0.tangentOut[i] * b + k1.value[i] * c + k1.tangentIn[i] * d;
    }
}

const scratchQ = [
    new Float32Array(4),
    new Float32Array(4),
    new Float32Array(4),
    new Float32Array(4),
    new Float32Array(4),
];

function rotSpline(k0: VecKey, k1: VecKey, t: number, out: Float32Array): void {
    if (t === 0) {
        out.set(k0.value);
        return;
    }
    if (t === 1) {
        out.set(k1.value);
        return;
    }
    const [outgoing, middle, incoming, first, second] = scratchQ;
    quatSlerp(k0.value, k0.tangentOut, outgoing, t);
    quatSlerp(k0.tangentOut, k1.tangentIn, middle, t);
    quatSlerp(k1.tangentIn, k1.value, incoming, t);
    quatSlerp(outgoing, middle, first, t);
    quatSlerp(middle, incoming, second, t);
    quatSlerp(first, second, out, t);
}

const scratchV = new Float32Array(3);
const scratchQuat = new Float32Array(4);
const zReference = Float32Array.of(0, 0, 1);

/**
 * Evaluates a FreQuency transform animation at a frame. Channels with no keys do not change `m`.
 *
 * @param anim Animation with the interpolation, repeat and path-follow settings.
 * @param keys Animation whose key lists supply the values.
 * @param frame Frame to evaluate.
 * @param m Receives the evaluated transform.
 */
export function evalTransAnim(anim: TransAnim, keys: TransAnim, frame: number, m: Matrix43): void {
    const tk = keys.transKeys;
    if (tk.length > 0) {
        let ox = 0;
        let oy = 0;
        let oz = 0;
        if (anim.repeatTrans) {
            if (frame < 0 && anim.transInterp === Interp.TCB) {
                const first = tk[0];
                const second = tk[Math.min(1, tk.length - 1)];
                const s = frame / (second.frame - first.frame);
                frame = 0;
                ox = first.tangentOut[0] * s;
                oy = first.tangentOut[1] * s;
                oz = first.tangentOut[2] * s;
            } else {
                const first = tk[0];
                const last = tk[tk.length - 1];
                frame -= first.frame;
                const span = last.frame - first.frame;
                const wraps = Math.trunc(Math.floor(frame / span));
                frame -= wraps * span;
                ox = (last.value[0] - first.value[0]) * wraps;
                oy = (last.value[1] - first.value[1]) * wraps;
                oz = (last.value[2] - first.value[2]) * wraps;
            }
            if (anim.transInterp === Interp.TCB) {
                tk[tk.length - 1].tangentIn.set(tk[0].tangentOut);
            }
        }
        const b = bracket(tk, frame)!;
        if (anim.transInterp === Interp.TCB) {
            hermite(b.prev, b.next, b.t, scratchV);
        } else {
            for (let i = 0; i < 3; i++) {
                scratchV[i] = b.next.value[i] * b.t + b.prev.value[i] * (1 - b.t);
            }
        }
        m[9] = scratchV[0] + ox;
        m[10] = scratchV[1] + oy;
        m[11] = scratchV[2] + oz;
    }

    if (anim.followPath) {
        let built = false;
        if (tk.length >= 2) {
            const b = bracket(tk, frame)!;
            if (anim.transInterp === Interp.TCB) {
                hermiteDerivative(b.prev, b.next, b.t, scratchV);
                buildOrthonormal(scratchV, zReference, m);
                built = true;
            } else if (b.prev !== b.next) {
                for (let i = 0; i < 3; i++) {
                    scratchV[i] = b.next.value[i] - b.prev.value[i];
                }
                buildOrthonormal(scratchV, zReference, m);
                built = true;
            }
        }
        if (!built) {
            setIdentityBasis(m);
        }
    } else if (keys.rotKeys.length > 0) {
        const b = bracket(keys.rotKeys, frame)!;
        if (anim.rotInterp === Interp.TCB) {
            rotSpline(b.prev, b.next, b.t, scratchQuat);
        } else {
            quatSlerp(b.prev.value, b.next.value, scratchQuat, b.t);
        }
        quatToRows(scratchQuat, m);
    }

    const sk = keys.scaleKeys;
    if (sk.length === 0) {
        return;
    }
    const b = bracket(sk, frame)!;
    if (anim.scaleInterp === Interp.TCB) {
        hermite(b.prev, b.next, b.t, scratchV);
    } else {
        for (let i = 0; i < 3; i++) {
            scratchV[i] = b.next.value[i] * b.t + b.prev.value[i] * (1 - b.t);
        }
    }
    for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) {
            m[r * 3 + c] *= scratchV[r];
        }
    }
}

/**
 * Sets the basis rows of a transform to the identity.
 *
 * @param m Transform to change; the translation row does not change.
 */
export function setIdentityBasis(m: Matrix43): void {
    m[0] = 1;
    m[1] = 0;
    m[2] = 0;
    m[3] = 0;
    m[4] = 1;
    m[5] = 0;
    m[6] = 0;
    m[7] = 0;
    m[8] = 1;
}

/**
 * Creates an identity transform.
 *
 * @returns New identity transform.
 */
export function identity43(): Matrix43 {
    return Float32Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0);
}

/**
 * Composes two transforms. Points go through `a`, then `b`.
 *
 * @param out Receives the composed transform; may alias `a` or `b`.
 * @param a First transform.
 * @param b Second transform.
 */
export function mul43(out: Matrix43, a: Matrix43, b: Matrix43): void {
    const r = new Float32Array(12);
    for (let row = 0; row < 4; row++) {
        for (let c = 0; c < 3; c++) {
            let v = a[row * 3] * b[c] + a[row * 3 + 1] * b[3 + c] + a[row * 3 + 2] * b[6 + c];
            if (row === 3) {
                v += b[9 + c];
            }
            r[row * 3 + c] = v;
        }
    }
    out.set(r);
}

/**
 * Inverts a transform whose basis rows are orthonormal, by transposing the basis.
 *
 * @param out Receives the inverse; may alias `m`.
 * @param m Rigid transform to invert.
 */
export function invertRigid43(out: Matrix43, m: Matrix43): void {
    const r = new Float32Array(12);
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
            r[i * 3 + j] = m[j * 3 + i];
        }
    }
    for (let c = 0; c < 3; c++) {
        r[9 + c] = -(m[9] * r[c] + m[10] * r[3 + c] + m[11] * r[6 + c]);
    }
    out.set(r);
}

/**
 * Transforms a point.
 *
 * @param m Transform to apply.
 * @param x Point X.
 * @param y Point Y.
 * @param z Point Z.
 * @param out Receives the transformed X, Y and Z.
 */
export function transformPoint43(
    m: Matrix43,
    x: number,
    y: number,
    z: number,
    out: Float32Array,
): void {
    out[0] = m[0] * x + m[3] * y + m[6] * z + m[9];
    out[1] = m[1] * x + m[4] * y + m[7] * z + m[10];
    out[2] = m[2] * x + m[5] * y + m[8] * z + m[11];
}

/** A live transform: an animated local transform, a derived world transform, and the hierarchy. */
export class TransNode {
    /** The transform relative to the parent. */
    public local: Matrix43;
    /** The world transform, derived by `updateWorld`. */
    public world: Matrix43;
    /** Child transforms. */
    public children: TransNode[] = [];
    /** The parent transform, or null for a root. */
    public parent: TransNode | null = null;
    /** The billboard mode, a `Billboard` value. */
    public billboard: number;
    /** The pivot subtracted in local space. */
    public origin: Float32Array;
    /** Runs after this subtree's world transforms are recomposed. */
    public afterUpdate: (() => void) | null = null;
    /** While set, `updateWorld` does not change the world transforms of this subtree. */
    public frozen = false;

    constructor(
        /** The name of the object the transform belongs to. */
        public name: string,
        t: Transformable,
    ) {
        this.local = t.local.slice();
        this.world = t.world.slice();
        this.billboard = t.billboard;
        this.origin = t.origin;
    }

    /**
     * Recomposes the world transforms of this node and its descendants.
     *
     * @param parent Parent node, or null to use the local transform as the world transform.
     */
    public updateWorld(parent: TransNode | null): void {
        if (this.frozen) {
            return;
        }
        if (parent === null) {
            this.world.set(this.local);
        } else if (this.billboard === Billboard.LocalRotate) {
            const p = new Float32Array(3);
            transformPoint43(parent.world, this.local[9], this.local[10], this.local[11], p);
            this.world.set(this.local.subarray(0, 9));
            this.world.set(p, 9);
        } else {
            mul43(this.world, this.local, parent.world);
        }
        if (this.billboard === Billboard.None) {
            const p = new Float32Array(3);
            transformPoint43(this.world, -this.origin[0], -this.origin[1], -this.origin[2], p);
            this.world.set(p, 9);
        }
        for (const c of this.children) {
            c.updateWorld(this);
        }
        this.afterUpdate?.();
    }
}

const endTangentNear = 1.5;
const endTangentFar = 0.25;
const pathUp = Float32Array.of(0, 0, 1);

function ampAtFrame(
    keys: Key<Float32Array>[],
    f: number,
): { prev: Key<Float32Array>; next: Key<Float32Array>; t: number; index: number } | null {
    if (keys.length === 0) {
        return null;
    }
    if (f <= keys[0].frame) {
        return { prev: keys[0], next: keys[0], t: 0, index: 0 };
    }
    const last = keys[keys.length - 1];
    if (last.frame <= f) {
        return {
            prev: last,
            next: last,
            t: 0,
            index: f === last.frame ? keys.length - 1 : keys.length,
        };
    }
    let lo = 0;
    let hi = keys.length - 1;
    while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (f === keys[mid].frame) {
            return { prev: keys[mid], next: keys[mid], t: 0, index: mid };
        }
        if (keys[mid].frame < f) {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    return {
        prev: keys[lo],
        next: keys[hi],
        t: (f - keys[lo].frame) / (keys[hi].frame - keys[lo].frame),
        index: hi,
    };
}

function ampTangent(keys: Key<Float32Array>[], i: number, out: Float32Array): void {
    const n = keys.length;
    const v = (k: number) => keys[k].value;
    if (n === 2) {
        for (let c = 0; c < 3; c++) {
            out[c] = v(1)[c] - v(0)[c];
        }
        return;
    }
    if (i === 0) {
        for (let c = 0; c < 3; c++) {
            out[c] = (v(1)[c] - v(0)[c]) * endTangentNear - (v(2)[c] - v(0)[c]) * endTangentFar;
        }
    } else if (i === n - 1) {
        for (let c = 0; c < 3; c++) {
            out[c] =
                (v(i)[c] - v(n - 2)[c]) * endTangentNear - (v(i)[c] - v(n - 3)[c]) * endTangentFar;
        }
    } else {
        for (let c = 0; c < 3; c++) {
            out[c] = (v(i + 1)[c] - v(i - 1)[c]) * 0.5;
        }
    }
}

const ampTanPrev = new Float32Array(3);
const ampTanNext = new Float32Array(3);

function ampInterpVector(
    keys: Key<Float32Array>[],
    spline: boolean,
    f: number,
    out: Float32Array,
    tangent: Float32Array | null,
): boolean {
    const b = ampAtFrame(keys, f);
    if (b === null) {
        return false;
    }
    const { prev, next, t } = b;
    if (prev === next) {
        out.set(prev.value.subarray(0, 3));
    } else if (spline) {
        const t2 = t * t;
        const t3 = t2 * t;
        ampTangent(keys, b.index - 1, ampTanPrev);
        ampTangent(keys, b.index, ampTanNext);
        const h00 = 2 * t3 - 3 * t2 + 1;
        const h10 = t3 - 2 * t2 + t;
        const h01 = -2 * t3 + 3 * t2;
        const h11 = t3 - t2;
        for (let c = 0; c < 3; c++) {
            out[c] =
                prev.value[c] * h00 +
                ampTanPrev[c] * h10 +
                next.value[c] * h01 +
                ampTanNext[c] * h11;
        }
    } else {
        for (let c = 0; c < 3; c++) {
            out[c] = next.value[c] * t + prev.value[c] * (1 - t);
        }
    }
    if (tangent === null) {
        return true;
    }
    const n = keys.length;
    if (n < 2) {
        tangent.set([0, 1, 0]);
    } else if (spline) {
        if (prev === next) {
            ampTangent(keys, b.index !== n ? b.index : b.index - 1, tangent);
        } else {
            const t2 = t * t;
            const h00 = 6 * t2 - 6 * t;
            const h10 = 3 * t2 - 4 * t + 1;
            const h01 = -6 * t2 + 6 * t;
            const h11 = 3 * t2 - 2 * t;
            for (let c = 0; c < 3; c++) {
                tangent[c] =
                    prev.value[c] * h00 +
                    ampTanPrev[c] * h10 +
                    next.value[c] * h01 +
                    ampTanNext[c] * h11;
            }
        }
    } else if (prev === next) {
        let i = b.index;
        if (i === 0) {
            i = 1;
        } else if (i === n) {
            i = n - 1;
        }
        for (let c = 0; c < 3; c++) {
            tangent[c] = keys[i].value[c] - keys[i - 1].value[c];
        }
    } else {
        for (let c = 0; c < 3; c++) {
            tangent[c] = next.value[c] - prev.value[c];
        }
    }
    return true;
}

const ampTangent3 = new Float32Array(3);
const ampScale = new Float32Array(3);
const ampPos = new Float32Array(3);

/**
 * Evaluates an Amplitude transform animation at a frame. Tangents come from the neighbouring keys.
 *
 * @param anim Animation with the interpolation and repeat settings.
 * @param keys Animation whose Amplitude key lists supply the values.
 * @param frame Frame to evaluate.
 * @param m Receives the evaluated transform.
 */
export function evalAmpTransAnim(
    anim: TransAnim,
    keys: TransAnim,
    frame: number,
    m: Matrix43,
): void {
    const a = keys.amp!;
    const spline = anim.transInterp === Interp.TCB;
    let f = frame;
    if (a.transKeys.length > 0) {
        let ox = 0;
        let oy = 0;
        let oz = 0;
        if (anim.repeatTrans) {
            const first = a.transKeys[0];
            const last = a.transKeys[a.transKeys.length - 1];
            const span = last.frame - first.frame;
            const loops = Math.trunc(Math.floor((f - first.frame) / span));
            f -= loops * span;
            ox = (last.value[0] - first.value[0]) * loops;
            oy = (last.value[1] - first.value[1]) * loops;
            oz = (last.value[2] - first.value[2]) * loops;
        }
        ampInterpVector(a.transKeys, spline, f, ampPos, anim.followPath ? ampTangent3 : null);
        m[9] = ampPos[0] + ox;
        m[10] = ampPos[1] + oy;
        m[11] = ampPos[2] + oz;
    }
    if (a.rotKeys.length > 0) {
        const b = ampAtFrame(a.rotKeys, f)!;
        quatSlerp(b.prev.value, b.next.value, scratchQuat, b.t);
        quatToRows(scratchQuat, m);
    }
    if (anim.followPath && a.transKeys.length > 0) {
        buildOrthonormal(ampTangent3, a.rotKeys.length > 0 ? m.slice(6, 9) : pathUp, m);
    }
    if (a.scaleKeys.length > 0) {
        ampInterpVector(a.scaleKeys, anim.scaleInterp === Interp.TCB, f, ampScale, null);
        for (let r = 0; r < 3; r++) {
            for (let c = 0; c < 3; c++) {
                m[r * 3 + c] *= ampScale[r];
            }
        }
    }
}
