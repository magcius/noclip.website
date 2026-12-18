import { buildOrthonormal, mul43, quatSlerp, quatToRows } from '../Frequency/anim.js';
import * as Rnd from '../Frequency/rnd.js';
import { Matrix43 } from '../Frequency/rnd.js';
import { DrawContext, Geometry, MultiMeshNode, RtMat, TransAnimNode } from '../Frequency/scene.js';
import { DataArray, findArray } from './dta.js';
import { ampTicksPerBar } from './midi.js';

/** Looks a key up in the solo section of the gfx config first, then in the gfx config. */
export class GfxConfig {
    private solo: DataArray;

    constructor(
        /** Whole gfx config. */
        public gfx: DataArray,
    ) {
        this.solo = findArray(gfx, 'solo') ?? [];
    }

    /**
     * Looks up the array of a key.
     *
     * @param key Symbol at the head of the array.
     * @returns Matching array, or null.
     */
    public array(key: string): DataArray | null {
        return findArray(this.solo, key) ?? findArray(this.gfx, key);
    }

    /**
     * Looks up the numbers of a key.
     *
     * @param key Symbol at the head of the array.
     * @returns Numeric values after the key, or an empty list.
     */
    public numbers(key: string): number[] {
        return (this.array(key) ?? []).slice(1).filter((x): x is number => typeof x === 'number');
    }

    /**
     * Looks up the first number of a key.
     *
     * @param key Symbol at the head of the array.
     * @param fallback Value used when the key has no numbers.
     * @returns First numeric value after the key, or `fallback`.
     */
    public number(key: string, fallback: number): number {
        return this.numbers(key)[0] ?? fallback;
    }
}

const vf = Rnd.meshVertexFloats;
const degToRad = Math.PI / 180;

/**
 * Builds an identity transform.
 *
 * @returns New identity matrix.
 */
export function identity(): Matrix43 {
    return Float32Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0);
}

/**
 * Applies `first` and then `second` (row vectors).
 *
 * @param first Transform applied first.
 * @param second Transform applied second.
 * @returns New combined transform.
 */
export function compose(first: Matrix43, second: Matrix43): Matrix43 {
    const out = new Float32Array(12);
    mul43(out, first, second);
    return out;
}

/**
 * Transforms a point by `m` as a row vector, with translation.
 *
 * @param m Transform to apply.
 * @param x X coordinate of the point.
 * @param y Y coordinate of the point.
 * @param z Z coordinate of the point.
 * @returns Transformed point as `[x, y, z]`.
 */
export function xfmPoint(m: Matrix43, x: number, y: number, z: number): number[] {
    return [
        m[0] * x + m[3] * y + m[6] * z + m[9],
        m[1] * x + m[4] * y + m[7] * z + m[10],
        m[2] * x + m[5] * y + m[8] * z + m[11],
    ];
}

/**
 * Transforms a direction by the 3x3 basis of `m` as a row vector, without translation.
 *
 * @param m Transform whose first nine values form the basis.
 * @param x X component of the direction.
 * @param y Y component of the direction.
 * @param z Z component of the direction.
 * @returns Transformed direction as `[x, y, z]`.
 */
export function xfmDir(m: ArrayLike<number>, x: number, y: number, z: number): number[] {
    return [
        m[0] * x + m[3] * y + m[6] * z,
        m[1] * x + m[4] * y + m[7] * z,
        m[2] * x + m[5] * y + m[8] * z,
    ];
}

/**
 * Interpolates linearly, returning `a` or `b` exactly at `t` of 0 or 1.
 *
 * @param a Value at `t` of 0.
 * @param b Value at `t` of 1.
 * @param t Interpolation factor.
 * @returns Interpolated value.
 */
export function lerp(a: number, b: number, t: number): number {
    return t === 0 ? a : t === 1 ? b : a * (1 - t) + b * t;
}

function lerpRow(
    m: Float32Array,
    o: number,
    a: ArrayLike<number>,
    ao: number,
    b: ArrayLike<number>,
    bo: number,
    t: number,
): void {
    for (let c = 0; c < 3; c++) {
        m[o + c] = lerp(a[ao + c], b[bo + c], t);
    }
}

/**
 * Rebuilds the basis of `m` from a Y direction and a reference direction.
 *
 * @param m Transform whose basis rows are rewritten; the translation is unchanged.
 * @param y Direction for the Y row; need not be unit length.
 * @param ref Reference direction that fixes the X row.
 */
export function orthonormal(m: Matrix43, y: ArrayLike<number>, ref: ArrayLike<number>): void {
    buildOrthonormal(y, ref, m);
}

/**
 * Rotates the basis rows of a transform about its X axis.
 *
 * @param src Transform whose basis rotates.
 * @param angle Rotation in radians.
 * @param dst Transform that receives the rotated basis; may be `src`.
 */
export function rotateBasisAboutX(src: Matrix43, angle: number, dst: Matrix43): void {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const r = Float32Array.of(1, 0, 0, 0, c, s, 0, -s, c);
    const b = new Float32Array(9);
    for (let i = 0; i < 3; i++) {
        for (let k = 0; k < 3; k++) {
            b[i * 3 + k] =
                r[i * 3] * src[k] + r[i * 3 + 1] * src[3 + k] + r[i * 3 + 2] * src[6 + k];
        }
    }
    dst.set(b, 0);
}

function basisToQuat(m: ArrayLike<number>): Float32Array {
    const q = new Float32Array(4);
    const trace = m[0] + m[4] + m[8];
    if (trace > 0) {
        const w = Math.sqrt(1 + trace) * 2;
        q[3] = w / 4;
        q[0] = (m[5] - m[7]) / w;
        q[1] = (m[6] - m[2]) / w;
        q[2] = (m[1] - m[3]) / w;
    } else if (m[0] > m[4] && m[0] > m[8]) {
        const w = Math.sqrt(1 + m[0] - m[4] - m[8]) * 2;
        q[3] = (m[5] - m[7]) / w;
        q[0] = w / 4;
        q[1] = (m[1] + m[3]) / w;
        q[2] = (m[6] + m[2]) / w;
    } else if (m[4] > m[8]) {
        const w = Math.sqrt(1 + m[4] - m[0] - m[8]) * 2;
        q[3] = (m[6] - m[2]) / w;
        q[0] = (m[1] + m[3]) / w;
        q[1] = w / 4;
        q[2] = (m[5] + m[7]) / w;
    } else {
        const w = Math.sqrt(1 + m[8] - m[0] - m[4]) * 2;
        q[3] = (m[1] - m[3]) / w;
        q[0] = (m[6] + m[2]) / w;
        q[1] = (m[5] + m[7]) / w;
        q[2] = w / 4;
    }
    return q;
}

/**
 * Slerps between two rotation bases.
 *
 * @param from Basis at `t` of 0.
 * @param to Basis at `t` of 1.
 * @param out Transform that receives the basis rows; may be `from` or `to`.
 * @param t Interpolation factor from 0 to 1.
 */
export function interpBasis(
    from: ArrayLike<number>,
    to: ArrayLike<number>,
    out: Matrix43,
    t: number,
): void {
    const q = new Float32Array(4);
    quatSlerp(basisToQuat(from), basisToQuat(to), q, t);
    quatToRows(q, out);
}

const endTangentNear = 1.5;
const endTangentFar = 0.25;

/** The arena camera path evaluated by song tick and extrapolated before its first key. */
export class TnlPath {
    constructor(
        /** Camera path animation, or null for an identity path. */
        public anim: TransAnimNode | null,
    ) {}

    /**
     * Evaluates the path.
     *
     * @param tick Song tick; ticks before the first key are extrapolated.
     * @returns Path frame, or identity without an animation.
     */
    public xfm(tick: number): Matrix43 {
        const node = this.anim;
        if (node === null) {
            return identity();
        }
        let frame = tick;
        for (const f of node.filters) {
            frame = f.apply(frame);
        }
        const keys = node.keys.amp?.transKeys ?? [];
        if (keys.length === 0 || frame >= keys[0].frame) {
            return node.evalFrame(frame);
        }
        const first = keys[0].frame;
        const m = node.evalFrame(first);
        const v = (i: number) => keys[i].value;
        const tangent = [0, 0, 0];
        for (let c = 0; c < 3; c++) {
            if (keys.length === 2) {
                tangent[c] = v(1)[c] - v(0)[c];
            } else if (keys.length > 2) {
                tangent[c] =
                    (v(1)[c] - v(0)[c]) * endTangentNear - (v(2)[c] - v(0)[c]) * endTangentFar;
            }
        }
        const span = keys.length > 1 ? keys[1].frame - first : 1;
        const scale = (frame - first) / span;
        for (let c = 0; c < 3; c++) {
            m[9 + c] += tangent[c] * scale;
        }
        return m;
    }
}

/** One cross-section of a track panel. */
export interface Section {
    /** World frame with the X row scaled to the panel width. */
    xfm: Matrix43;
    /** World 3x3 basis of a cell on the panel. */
    cell: Float32Array;
}

/** Ticks between neighbouring cross-sections of a bar. */
export const sectionTicks = ampTicksPerBar / 8;

interface TrackGeometry {
    left: number[];
    right: number[];
    basis: Float32Array;
    xfm: Matrix43;
}

/** Size of the ring of built bars. */
export const ringBars = 8;
const sectionsPerBar = ampTicksPerBar / sectionTicks;
const rowVerts = 4;
const trackCenter = 0.5;
const trailTicks = -960;
const leadInBar = -4;

/** A panel's draw state for one bar of one track. */
export interface PanelState {
    /** Whether the panel draws transparent. */
    transparent: boolean;
    /** Checkpoint material, or null outside a checkpoint. */
    checkpoint: RtMat | null;
}

function buildTrackArc(
    n: number,
    centerHeight: number,
    width: number,
    startAngle: number,
    angleInc: number,
    angleIncInc: number,
): number[][] {
    const points: number[][] = [];
    for (let i = 0; i < n; i++) {
        points.push([0, 0]);
    }
    const mid = Math.trunc((n - 1) / 2);
    points[mid] = [n % 2 === 0 ? width * -0.5 : 0, centerHeight];
    const rotate = (p: number[], a: number) => {
        const c = Math.cos(a);
        const s = Math.sin(a);
        const x = p[0];
        const y = p[1];
        p[1] = s * x + c * y;
        p[0] = c * x - s * y;
    };
    const step = [-width, 0];
    rotate(step, startAngle);
    let a = angleInc;
    for (let i = mid - 1; i >= 0; i--) {
        points[i] = [points[i + 1][0] + step[0], points[i + 1][1] + step[1]];
        rotate(step, a);
        a += angleIncInc;
    }
    for (let i = mid + 1; i < n; i++) {
        points[i] = [-points[n - 1 - i][0], points[n - 1 - i][1]];
    }
    return points;
}

/** Tunnel tracks placed along the path, with their cross-section, built bars, cells, and panels. */
export class TnlGeom {
    /** Number of tracks. */
    public numTracks: number;
    /** Cross-section of each track before the path transform. */
    public tracks: TrackGeometry[] = [];
    /** Width of one panel in world units. */
    public panelWidth = 0;
    /** First bar of the ring, never below the lead-in bar. */
    public firstBar = 0;
    private ring = new Map<number, Section[][]>();
    private baseRing = new Map<number, Section[][]>();
    private panelGeoms: Map<number, Geometry>[] = [];
    private bentPanels: Set<number>[] = [];
    private panelFaces: Uint16Array;
    private sourceVerts: Float32Array;

    constructor(
        /** Path the tracks follow. */
        public path: TnlPath,
        /** Gfx config with the tunnel shape. */
        public cfg: GfxConfig,
        numTracks: number,
        /** Scale applied to the cross-section. */
        public scale: number,
        /** Bar after the last bar ever built. */
        public endBar: number,
    ) {
        this.numTracks = numTracks;
        this.buildSegments();
        this.sourceVerts = this.buildSourceMesh();
        this.panelFaces = this.buildFaces();
        for (let t = 0; t < numTracks; t++) {
            this.panelGeoms.push(new Map());
            this.bentPanels.push(new Set());
        }
    }

    private buildSegments(): void {
        const n = this.numTracks;
        const shape = this.cfg.array('tunnel') ?? [];
        const flags = new Set(shape.filter((x): x is string => typeof x === 'string'));
        let segs: number[][][];
        if (flags.has('angular')) {
            const f = (k: string) => {
                const a = findArray(shape, k);
                return typeof a?.[1] === 'number' ? a[1] : 0;
            };
            const p = buildTrackArc(
                n + 1,
                f('center_height'),
                f('track_width'),
                f('start_angle') * degToRad,
                f('angle_inc') * degToRad,
                f('angle_inc_inc') * degToRad,
            );
            segs = [];
            for (let i = 0; i < n; i++) {
                segs.push([p[i].slice(), p[i + 1].slice()]);
            }
        } else {
            const half = Math.PI / n;
            const r = 1 / Math.tan(half);
            segs = [];
            let a = -half;
            for (let i = 0; i < n; i++) {
                const next = a + 2 * half;
                segs.push([
                    [r * Math.sin(a), -r * Math.cos(a)],
                    [r * Math.sin(next), -r * Math.cos(next)],
                ]);
                a = next;
            }
        }
        if (flags.has('invert')) {
            let j = n - 1;
            for (let i = 0; i < j; i++, j--) {
                const a = segs[i][0];
                const b = segs[i][1];
                segs[i][0] = segs[j][1];
                segs[i][1] = segs[j][0];
                segs[j][1] = a;
                segs[j][0] = b;
            }
        }
        if (flags.has('flip')) {
            for (const s of segs) {
                s[0][1] = -s[0][1];
                s[1][1] = -s[1][1];
            }
        }
        if (flags.has('center')) {
            const left = segs[Math.trunc((n - 1) / 2)];
            const right = segs[Math.trunc(n / 2)];
            const normal = (s: number[][]) => {
                const dx = s[1][0] - s[0][0];
                const dy = s[1][1] - s[0][1];
                const l = Math.hypot(dy, dx) || 1;
                return [-dy / l, dx / l];
            };
            const nl = normal(left);
            const nr = normal(right);
            let nx = nl[0] + nr[0];
            let nz = nl[1] + nr[1];
            const l = Math.hypot(nx, nz) || 1;
            nx /= l;
            nz /= l;
            const cx = (left[1][0] + right[0][0]) * 0.5 + nx;
            const cy = (left[1][1] + right[0][1]) * 0.5 + nz;
            for (const s of segs) {
                for (const p of s) {
                    p[0] -= cx;
                    p[1] -= cy;
                }
            }
        }
        for (const s of segs) {
            for (const p of s) {
                p[0] *= this.scale;
                p[1] *= this.scale;
            }
        }
        this.panelWidth = Math.hypot(segs[0][0][0] - segs[0][1][0], segs[0][0][1] - segs[0][1][1]);
        for (const s of segs) {
            const [L, R] = s;
            const dx = R[0] - L[0];
            const dz = R[1] - L[1];
            const width = Math.hypot(dx, dz);
            const b0 = [dx / width, 0, dz / width];
            const basis = Float32Array.of(b0[0], b0[1], b0[2], 0, 1, 0, -b0[2], 0, b0[0]);
            const xfm = Float32Array.of(
                b0[0] * width,
                0,
                b0[2] * width,
                0,
                1,
                0,
                -b0[2],
                0,
                b0[0],
                (R[0] - L[0]) * trackCenter + L[0],
                0,
                (R[1] - L[1]) * trackCenter + L[1],
            );
            this.tracks.push({ left: L, right: R, basis, xfm });
        }
    }

    private buildSourceMesh(): Float32Array {
        const rows = sectionsPerBar + 1;
        const v = new Float32Array(rows * rowVerts * vf);
        const width = this.tracks[0].right[0] - this.tracks[0].left[0];
        const depth =
            this.cfg.number('use_slab', 0) !== 0
                ? this.cfg.number('slab_depth', 0) * this.scale
                : 0;
        const angle = this.cfg.number('slab_angle', 0) * degToRad;
        const c = Math.cos(angle);
        const s = Math.sin(angle);
        const inset = (s * depth) / width;
        const slabShade = 0.25;
        const corners = [
            { p: [-0.5, 0, 0], n: [0, 0, 1], u: 0, col: 1 },
            { p: [0.5, 0, 0], n: [0, 0, 1], u: 1, col: 1 },
            { p: [-0.5 + inset, 0, -c * depth], n: [-c, 0, -s], u: 0, col: slabShade },
            { p: [0.5 - inset, 0, -c * depth], n: [c, 0, -s], u: 1, col: slabShade },
        ];
        for (let r = 0; r < rows; r++) {
            const vt = 1 - r / (rows - 1);
            corners.forEach((k, i) => {
                const o = (r * rowVerts + i) * vf;
                v.set(k.p, o);
                v.set(k.n, o + 3);
                v.set([k.col, k.col, k.col, 1], o + 6);
                v[o + 10] = k.u;
                v[o + 11] = vt;
                v[o + 12] = r / (rows - 1);
            });
        }
        return v;
    }

    private buildFaces(): Uint16Array {
        const rows = sectionsPerBar + 1;
        const f: number[] = [];
        const quad = (a: number, b: number, c: number, d: number) => f.push(a, b, c, c, b, d);
        const strip = (a: number, b: number) => {
            for (let i = 0; i < rows - 1; i++) {
                quad(a, a + rowVerts, b, b + rowVerts);
                a += rowVerts;
                b += rowVerts;
            }
        };
        const TL = 0;
        const TR = 1;
        const BL = 2;
        const BR = 3;
        strip(TR, TL);
        strip(BL, BR);
        strip(TL, BL);
        strip(BR, TR);
        quad(TL, BL, TR, BR);
        return Uint16Array.from(f);
    }

    /** Bar after the last built bar while the whole track shows, or null for the game's ring. */
    public fullTrackEnd: number | null = null;

    /**
     * Builds every ring bar for a tick, or every bar of the whole track, and drops the rest.
     *
     * @param tick Song tick of the player.
     */
    public poll(tick: number): void {
        this.firstBar = Math.max(Math.floor((tick + trailTicks) / ampTicksPerBar), leadInBar);
        for (const bar of [...this.ring.keys()]) {
            if (!this.inRing(bar)) {
                this.ring.delete(bar);
                this.baseRing.delete(bar);
                for (const g of this.panelGeoms) {
                    g.delete(bar);
                }
            }
        }
        const first = this.fullTrackEnd !== null ? leadInBar : this.firstBar;
        const end = Math.min(this.fullTrackEnd ?? this.firstBar + ringBars, this.endBar);
        for (let bar = first; bar < end; bar++) {
            if (!this.ring.has(bar)) {
                this.buildBar(bar);
            }
        }
    }

    /**
     * Finds where the built track ends.
     *
     * @returns Tick after the last built bar.
     */
    public builtEndTick(): number {
        return (
            Math.min(this.fullTrackEnd ?? this.firstBar + ringBars, this.endBar) * ampTicksPerBar
        );
    }

    /**
     * Tests whether a bar is in the current ring, or in the whole track when it shows.
     *
     * @param bar Zero-based bar index.
     * @returns Whether the bar is built or due to be built.
     */
    public inRing(bar: number): boolean {
        if (this.fullTrackEnd !== null) {
            return bar >= leadInBar && bar < this.fullTrackEnd && bar < this.endBar;
        }
        return bar >= this.firstBar && bar < this.firstBar + ringBars && bar < this.endBar;
    }

    private buildBar(bar: number): void {
        const out: Section[][] = this.tracks.map(() => []);
        for (let s = 0; s <= sectionsPerBar; s++) {
            const tick =
                s === sectionsPerBar
                    ? (bar + 1) * ampTicksPerBar
                    : bar * ampTicksPerBar + (s * ampTicksPerBar) / sectionsPerBar;
            const path = this.path.xfm(tick);
            this.tracks.forEach((g, t) => {
                const cell = new Float32Array(9);
                for (let i = 0; i < 3; i++) {
                    cell.set(
                        xfmDir(path, g.basis[i * 3], g.basis[i * 3 + 1], g.basis[i * 3 + 2]),
                        i * 3,
                    );
                }
                out[t].push({ xfm: compose(g.xfm, path), cell });
            });
        }
        this.ring.set(bar, out);
        this.baseRing.set(
            bar,
            out.map((secs) => secs.map((s) => ({ xfm: s.xfm.slice(), cell: s.cell.slice() }))),
        );
    }

    /**
     * Lists the ring bars.
     *
     * @returns Bar indices in ascending order.
     */
    public ringRange(): number[] {
        const first = this.fullTrackEnd !== null ? leadInBar : this.firstBar;
        const end = Math.min(this.fullTrackEnd ?? this.firstBar + ringBars, this.endBar);
        const out: number[] = [];
        for (let bar = first; bar < end; bar++) {
            out.push(bar);
        }
        return out;
    }

    /**
     * Bends the cross-sections of a built bar of a track from their built state. A bar outside
     * the ring is skipped.
     *
     * @param track Track index.
     * @param bar Zero-based bar index.
     * @param bend Callback that rewrites a live section from its built copy and its song tick.
     */
    public bendSections(
        track: number,
        bar: number,
        bend: (section: Section, base: Section, tick: number) => void,
    ): void {
        const live = this.ring.get(bar)?.[track];
        const base = this.baseRing.get(bar)?.[track];
        if (live === undefined || base === undefined) {
            return;
        }
        live.forEach((s, i) => bend(s, base[i], bar * ampTicksPerBar + i * sectionTicks));
        this.bentPanels[track].add(bar);
    }

    /**
     * Puts the cross-sections of a built bar of a track back as they were built.
     *
     * @param track Track index.
     * @param bar Zero-based bar index.
     */
    public restoreSections(track: number, bar: number): void {
        this.bendSections(track, bar, (s, base) => {
            s.xfm.set(base.xfm);
            s.cell.set(base.cell);
        });
    }

    /**
     * Computes the world frame of a point across a track.
     *
     * @param track Track index.
     * @param smooth Whether to interpolate the basis between sections instead of using the earlier
     * section's basis.
     * @param tick Song tick along the track.
     * @param lateral Position across the track from 0 to 1.
     * @returns New world frame; bars outside the ring use the unbent track path.
     */
    public cellXfm(track: number, smooth: boolean, tick: number, lateral: number): Matrix43 {
        const m = identity();
        const bars = tick / ampTicksPerBar;
        const bar = Math.floor(bars);
        const built = this.inRing(bar) ? this.ring.get(bar) : undefined;
        if (built !== undefined) {
            const f = (bars - bar) * sectionsPerBar;
            let s = Math.trunc(f);
            let blend: number;
            if (sectionsPerBar < s + 1) {
                blend = 1;
                s--;
            } else {
                blend = f - s;
            }
            const a = built[track][s];
            const b = built[track][s + 1];
            if (smooth) {
                const y = new Float32Array(3);
                const z = new Float32Array(3);
                lerpRow(y, 0, a.cell, 3, b.cell, 3, blend);
                lerpRow(z, 0, a.cell, 6, b.cell, 6, blend);
                orthonormal(m, y, z);
            } else {
                m.set(a.cell, 0);
            }
            const pa = xfmPoint(a.xfm, lateral - trackCenter, 0, 0);
            const pb = xfmPoint(b.xfm, lateral - trackCenter, 0, 0);
            lerpRow(m, 9, pa, 0, pb, 0, blend);
            return m;
        }
        const g = this.tracks[track];
        m.set(g.basis, 0);
        m[9] = (g.right[0] - g.left[0]) * lateral + g.left[0];
        m[10] = 0;
        m[11] = (g.right[1] - g.left[1]) * lateral + g.left[1];
        return compose(m, this.path.xfm(tick));
    }

    /**
     * Computes an unsmoothed `cellXfm` moved along its normal.
     *
     * @param track Track index.
     * @param tick Song tick along the track.
     * @param lateral Position across the track from 0 to 1.
     * @param raise Height along the normal, where 1 sits on the surface.
     * @returns New world frame.
     */
    public placeCell(track: number, tick: number, lateral: number, raise: number): Matrix43 {
        const m = this.cellXfm(track, false, tick, lateral);
        const sink = 1 - raise;
        for (let c = 0; c < 3; c++) {
            m[9 + c] += m[6 + c] * sink;
        }
        return m;
    }

    /**
     * Computes a cell frame between two neighbouring tracks.
     *
     * @param smooth Whether each track frame interpolates its basis between sections.
     * @param track Fractional track position; it wraps around the track count.
     * @param tick Song tick along the track.
     * @param lateral Position across the track from 0 to 1.
     * @returns New world frame.
     */
    public blendCell(smooth: boolean, track: number, tick: number, lateral: number): Matrix43 {
        const floor = Math.floor(track);
        const blend = track - floor;
        const n = this.numTracks;
        const wrap = (i: number) => ((i % n) + n) % n;
        const a = this.cellXfm(wrap(floor), smooth, tick, lateral);
        const b = this.cellXfm(wrap(floor + 1), smooth, tick, lateral);
        const m = identity();
        lerpRow(m, 9, a, 9, b, 9, blend);
        const z = new Float32Array(3);
        lerpRow(z, 0, a, 6, b, 6, blend);
        orthonormal(m, a.subarray(3, 6), z);
        return m;
    }

    /**
     * Fetches the panel mesh of a built bar, built from the bar's sections on first use and
     * rebuilt after a bend.
     *
     * @param track Track index.
     * @param bar Zero-based bar index.
     * @returns Cached panel mesh, or null for a bar outside the ring.
     */
    public panelGeometry(track: number, bar: number): Geometry | null {
        const built = this.inRing(bar) ? this.ring.get(bar) : undefined;
        if (built === undefined) {
            return null;
        }
        let geom = this.panelGeoms[track].get(bar);
        const bent = this.bentPanels[track].delete(bar);
        if (geom === undefined || bent) {
            if (geom === undefined) {
                geom = new Geometry(new Float32Array((sectionsPerBar + 1) * rowVerts * vf), [
                    this.panelFaces,
                ]);
                this.panelGeoms[track].set(bar, geom);
            }
            const src = this.sourceVerts;
            const dst = geom.verts;
            dst.set(src);
            for (let r = 0; r <= sectionsPerBar; r++) {
                const sec = built[track][r];
                for (let i = 0; i < rowVerts; i++) {
                    const o = (r * rowVerts + i) * vf;
                    dst.set(xfmPoint(sec.xfm, src[o], src[o + 1], src[o + 2]), o);
                    dst.set(xfmDir(sec.cell, src[o + 3], src[o + 4], src[o + 5]), o + 3);
                }
            }
            geom.version++;
        }
        return geom;
    }
}

/**
 * Builds a one-stage material that draws one stage of another material as a separate pass.
 *
 * @param name Title of the new material.
 * @param src Material to copy the stage and settings from.
 * @param stageIndex Index of the stage in `src`.
 * @param blend Blend mode of the new material.
 * @param stageBlend Blend mode of the copied stage.
 * @param lit Whether lighting is enabled.
 * @param base RGBA base and diffuse colour.
 * @returns New runtime material.
 */
export function passMaterial(
    name: string,
    src: Rnd.Mat,
    stageIndex: number,
    blend: Rnd.Blend,
    stageBlend: Rnd.Blend,
    lit: boolean,
    base: ArrayLike<number>,
): RtMat {
    const st = src.stages[stageIndex];
    const zero = () => new Float32Array(4);
    const mat: Rnd.Mat = {
        ...src,
        name,
        stages: [{ ...st, blend: stageBlend, xfm: st.xfm.slice() }],
        blend,
        ambient: zero(),
        diffuse: Float32Array.from(base),
        specular: zero(),
        emissive: zero(),
        enable: lit,
        vertAmbient: false,
        vertDiffuse: false,
        vertSpecular: false,
        vertEmissive: false,
        vertAlpha: false,
        multiPass: 0,
        amp: {
            base: Float32Array.from(base),
            light: zero(),
            edge: zero(),
            vertBase: false,
            vertLight: false,
            baseAmbient: false,
        },
    };
    return new RtMat(mat);
}

const zFuncLessEqual = 3;
const noSphere = new Float32Array(4);

/**
 * Queues one mesh draw of world-space vertices.
 *
 * @param ctx Draw context that receives the command and supplies the camera.
 * @param geometry Mesh to draw.
 * @param mat Material, or null for none.
 * @param zMode Depth test and write mode.
 * @param xfm Model transform; identity by default.
 * @param zFunc Depth comparison function; less-or-equal by default.
 */
export function drawGeometry(
    ctx: DrawContext,
    geometry: Geometry,
    mat: RtMat | null,
    zMode: Rnd.ZMode,
    xfm: Matrix43 = identity(),
    zFunc = zFuncLessEqual,
): void {
    ctx.commands.push({
        kind: 'mesh',
        geometry,
        lod: 0,
        xfm,
        mat,
        zMode,
        zFunc,
        sphere: noSphere,
        multiMesh: false,
        cam: ctx.cam,
        env: ctx.env,
    });
}

const gridLines = 32;
const gridLineTicks = 240;
const gridRecycleTicks = 960;
const gridRaise = 0.97;
const chunkWidths = 1.18778443;

/** The quarter and eighth beat lines on the player's track. */
export class TnlGrid {
    private quarter: number[];
    private eighth: number[];

    constructor(
        private geom: TnlGeom,
        private mm: MultiMeshNode | null,
    ) {
        const size = geom.panelWidth * chunkWidths;
        const q = geom.cfg.numbers('grid_quarter_scale');
        const e = geom.cfg.numbers('grid_eighth_scale');
        this.quarter = [0, 1, 2].map((i) => (q[i] ?? 1) * size);
        this.eighth = [0, 1, 2].map((i) => (e[i] ?? 1) * size);
        if (mm !== null) {
            mm.xfms = [];
        }
    }

    /**
     * Places grid lines on a track from shortly behind a tick.
     *
     * @param tick Song tick of the player.
     * @param track Track index the lines go on.
     * @param active Predicate that accepts the bars allowed to show lines.
     */
    public update(
        tick: number,
        track: number,
        active: (track: number, bar: number) => boolean,
    ): void {
        if (this.mm === null) {
            return;
        }
        const start =
            Math.max(0, Math.ceil((tick - gridRecycleTicks) / gridLineTicks)) * gridLineTicks;
        const xfms: Matrix43[] = [];
        for (let i = 0; i < gridLines; i++) {
            const t = start + i * gridLineTicks;
            if (!active(track, Math.floor(t / ampTicksPerBar))) {
                continue;
            }
            const m = this.geom.placeCell(track, t, trackCenter, gridRaise);
            const sc = (t / gridLineTicks) % 2 === 0 ? this.quarter : this.eighth;
            for (let r = 0; r < 3; r++) {
                for (let c = 0; c < 3; c++) {
                    m[r * 3 + c] *= sc[r];
                }
            }
            xfms.push(m);
        }
        this.mm.xfms = xfms;
    }
}
