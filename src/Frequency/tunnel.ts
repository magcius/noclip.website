import { buildOrthonormal, identity43, mul43, transformPoint43 } from './anim.js';
import { Matrix43 } from './rnd.js';
import * as Rnd from './rnd.js';
import { DrawContext, Geometry, MeshNode, Node, TransAnimNode, World } from './scene.js';

const kPi = 3.1415925;
/** Frames per tube bar. */
export const sliceFrames = 1920;
const noSlice = -1;
const vf = Rnd.meshVertexFloats;

interface Ring {
    X: number[];
    Y: number[];
    Z: number[];
    T: number[];
}

interface Profile {
    p: number[][];
    n: number[][];
}

class Seeker {
    public lane: number;
    public targetRing: number;
    private lastFrame: number | null = null;

    constructor(
        public data: Rnd.TunnelSeeker,
        public trans: Node | null,
        public mesh: MeshNode | null,
    ) {
        this.lane = data.lane;
        this.targetRing = data.targetRing;
    }

    public updateLane(frame: number, ringCount: number, laneChangeFrames: number): number {
        if (this.lastFrame !== null && this.lane !== this.targetRing) {
            const half = ringCount / 2;
            let w = (this.targetRing - this.lane + half) % ringCount;
            if (w < 0) {
                w += ringCount;
            }
            const dist = w - half;
            const step =
                (Math.abs(frame - this.lastFrame) / laneChangeFrames) * Math.max(Math.abs(dist), 1);
            if (Math.abs(dist) < step) {
                this.lane = this.targetRing;
            } else {
                this.lane += Math.sign(dist) * step;
            }
            this.lane = ((this.lane % ringCount) + ringCount) % ringCount;
        }
        this.lastFrame = frame;
        return this.lane;
    }
}

function lerp3(a: number[], b: number[], w: number): number[] {
    return [b[0] * w + a[0] * (1 - w), b[1] * w + a[1] * (1 - w), b[2] * w + a[2] * (1 - w)];
}

function xfmVector(m: Matrix43, v: number[], out: Float32Array, o: number): void {
    out[o] = m[0] * v[0] + m[3] * v[1] + m[6] * v[2];
    out[o + 1] = m[1] * v[0] + m[4] * v[1] + m[7] * v[2];
    out[o + 2] = m[2] * v[0] + m[5] * v[1] + m[8] * v[2];
}

/** FreQuency's track tube, generated bar by bar along its path. */
export class TunnelNode extends Node {
    /** The tunnel parameters. */
    declare public data: Rnd.Tunnel;
    /** The frame of each track around the tube. */
    public rings: Ring[] = [];
    /** The cross-section of each ridge between tracks. */
    public profiles: Profile[] = [];
    /** Ridge geometry per bar slot. */
    public slices: Geometry[] = [];
    /** Track panel geometry per bar slot and track. */
    public cells: Geometry[] = [];
    private placed: number[] = [];
    private slotCount: number;
    private fullTrack = false;
    private sliceFaces: Uint16Array[] = [];
    private cellFaces: Uint16Array[] = [];
    /** Camera slides. */
    public seekers: Seeker[] = [];
    /** Frames to move one track. */
    public laneChangeFrames: number;
    /** Bars at the far end not drawn. */
    public culledFarSlices: number;
    /** Distance thresholds in frames for each detail level. */
    public lodScreenSizes: number[];
    private steps: number;
    private cols: number;
    private panel: number;
    private cap0: number;
    private block: number;
    /** First bar of the visible window. */
    public windowStart = 0;
    /** Whether the ridges draw. */
    public drawLattice = true;
    /** Whether the track panels draw. */
    public drawPanels = true;
    /** Material per track panel. */
    public cellMat: string[] = [];
    /** Visibility per track panel. */
    public cellShowing: boolean[] = [];
    /** Runs when a bar is placed into a slot. */
    public onPlaceSlice: ((slice: number, slot: number) => void) | null = null;

    constructor(world: World, data: Rnd.Tunnel) {
        super(world, data);
        this.laneChangeFrames = data.laneChangeFrames;
        this.culledFarSlices = data.culledFarSlices;
        this.slotCount = data.sliceCount;
        this.lodScreenSizes = [...data.lodScreenSizes];
        this.steps = 1 << (data.lodCount - 1);
        this.cols = this.steps + 1;
        this.panel = 2 * this.cols;
        this.cap0 = 3 * this.panel;
        this.block = this.cap0 + 8;
        this.buildMesh();
    }

    /** The path animation the tube follows. */
    public get path(): TransAnimNode | null {
        return this.world.find<TransAnimNode>(this.data.path);
    }

    /** Resolves the camera slides once every object exists. */
    public override postLink(): void {
        this.seekers = this.data.seekers.map(
            (s) => new Seeker(s, this.world.find(s.trans), this.world.find<MeshNode>(s.mesh)),
        );
    }

    private buildMesh(): void {
        const d = this.data;
        const N = d.ringCount;
        const R = d.ringRadius;
        const half = kPi / N;
        let a = 0;
        for (let i = 0; i < N; i++) {
            const X = [Math.cos(a), 0, Math.sin(a)];
            const ring: Ring = { X, Y: [0, 1, 0], Z: [-X[2], 0, X[0]], T: [0, 0, 0] };
            a -= half;
            ring.T = [R * Math.sin(a), 0, -R * Math.cos(a)];
            a += 3 * half;
            this.rings.push(ring);
        }
        const gap = d.laneEdgeGap;
        const pull = d.floorPull;
        const edgeW = d.floorEdgeWeight;
        for (let i = 0; i < N; i++) {
            const p0 = this.lerpT((i - 1 + N) % N, 1 - gap);
            const p3 = this.lerpT(i, gap);
            const center = this.lerpT(i, 0);
            const floorC = center.map((x) => x * (1 - pull));
            const p1 = lerp3(floorC, p0, edgeW);
            const p2 = lerp3(floorC, p3, edgeW);
            const p = [p0, p1, p2, p3];
            const n: number[][] = [];
            for (let s = 0; s < 3; s++) {
                const dx = p[s + 1][0] - p[s][0];
                const dz = p[s + 1][2] - p[s][2];
                const l = Math.hypot(dz, dx);
                n.push([-dz / l, 0, dx / l]);
            }
            this.profiles.push({ p, n });
        }

        const sliceFaces: Uint16Array[] = [];
        for (let L = 0; L < d.lodCount; L++) {
            const f: number[] = [];
            const step = 1 << L;
            for (let i = 0; i < N; i++) {
                const base = i * this.block;
                if (L === d.lodCount - 1) {
                    addQuadStrip(f, base, base + 2 * this.panel + this.cols, this.cols, this.steps);
                } else {
                    for (let k = 0; k < 3; k++) {
                        addQuadStrip(
                            f,
                            base + k * this.panel,
                            base + k * this.panel + this.cols,
                            this.cols,
                            step,
                        );
                    }
                }
                addQuad(
                    f,
                    base + this.cap0,
                    base + this.cap0 + 1,
                    base + this.cap0 + 2,
                    base + this.cap0 + 3,
                );
                addQuad(
                    f,
                    base + this.cap0 + 4,
                    base + this.cap0 + 5,
                    base + this.cap0 + 6,
                    base + this.cap0 + 7,
                );
            }
            sliceFaces.push(Uint16Array.from(f));
        }
        const cellFaces: Uint16Array[] = [];
        for (let L = 0; L < d.lodCount; L++) {
            const f: number[] = [];
            addQuadStrip(f, 0, this.cols, this.cols, 1 << L);
            cellFaces.push(Uint16Array.from(f));
        }

        this.sliceFaces = sliceFaces;
        this.cellFaces = cellFaces;
        for (let s = 0; s < d.sliceCount; s++) {
            this.addSlot(s);
        }
    }

    private addSlot(s: number): void {
        const d = this.data;
        const N = d.ringCount;
        const m = s % d.sliceCount;
        const v = new Float32Array(N * this.block * vf);
        const color = d.sliceMats[m]?.color ?? Float32Array.of(1, 1, 1, 1);
        for (let i = 0; i < N; i++) {
            const base = i * this.block;
            for (let k = 0; k < 3; k++) {
                for (let row = 0; row < 2; row++) {
                    for (let c = 0; c < this.cols; c++) {
                        setUv(v, base + k * this.panel + row * this.cols + c, row, c / this.steps);
                    }
                }
            }
            for (let cap = 0; cap < 2; cap++) {
                for (let row = 0; row < 2; row++) {
                    for (let c = 0; c < 2; c++) {
                        setUv(v, base + this.cap0 + cap * 4 + row * 2 + c, c, row);
                    }
                }
            }
        }
        for (let i = 0; i < N * this.block; i++) {
            v.set(color, i * vf + 6);
        }
        this.slices.push(new Geometry(v, this.sliceFaces));
        this.placed.push(noSlice);
        for (let i = 0; i < N; i++) {
            const c = m * N + i;
            const v = new Float32Array(this.panel * vf);
            const color = d.cellMats[c]?.color ?? Float32Array.of(1, 1, 1, 1);
            for (let row = 0; row < 2; row++) {
                for (let col = 0; col < this.cols; col++) {
                    setUv(v, row * this.cols + col, row, col / this.steps);
                    v.set(color, (row * this.cols + col) * vf + 6);
                }
            }
            this.cells.push(new Geometry(v, this.cellFaces));
            this.cellMat.push(d.cellMats[c]?.mat ?? '');
            this.cellShowing.push(true);
        }
    }

    /**
     * Builds and retains every bar of the whole track, or recycles the game's window of bars.
     *
     * @param bars Number of bars to retain, or 0 for the game's window.
     */
    public setFullTrack(bars: number): void {
        while (this.slices.length < bars) {
            this.addSlot(this.slices.length);
        }
        const slots = Math.max(this.data.sliceCount, bars);
        if (slots === this.slotCount && bars > 0 === this.fullTrack) {
            return;
        }
        this.slotCount = slots;
        this.fullTrack = bars > 0;
        this.invalidateSlices();
    }

    /**
     * Finds a point on the tube's cross-section between a track's two corners.
     *
     * @param i Track index.
     * @param w Position across the track from 0 to 1.
     * @returns Local point as `[x, y, z]`.
     */
    public lerpT(i: number, w: number): number[] {
        const N = this.data.ringCount;
        return lerp3(this.rings[i].T, this.rings[(i + 1) % N].T, w);
    }

    /**
     * Sets the colour of every ridge floor.
     *
     * @param color RGBA vertex colour.
     */
    public setLaneFloorColor(color: ArrayLike<number>): void {
        for (const g of this.slices) {
            for (let i = 0; i < this.data.ringCount; i++) {
                const base = i * this.block;
                for (let k = 0; k < this.panel; k++) {
                    g.verts.set(color, (base + this.panel + k) * vf + 6);
                }
                for (let k = 4; k < 8; k++) {
                    g.verts.set(color, (base + this.cap0 + k) * vf + 6);
                }
            }
            g.version++;
        }
    }

    /** Forces every bar to rebuild on the next frame. */
    public invalidateSlices(): void {
        this.placed.fill(noSlice);
    }

    /**
     * Sets the colour of the ridge walls beside a track in one bar.
     *
     * @param ring Track index.
     * @param slice Song bar; it wraps onto the built slots.
     * @param color RGBA vertex colour.
     */
    public setLaneDividerColor(ring: number, slice: number, color: ArrayLike<number>): void {
        const N = this.data.ringCount;
        const g = this.slices[slice % this.slotCount];
        const a = ring * this.block;
        const b = ((ring + 1) % N) * this.block;
        for (let k = 0; k < this.panel; k++) {
            g.verts.set(color, (a + 2 * this.panel + k) * vf + 6);
            g.verts.set(color, (b + k) * vf + 6);
        }
        for (let k = 0; k < 4; k++) {
            g.verts.set(color, (a + this.cap0 + k) * vf + 6);
        }
        g.version++;
    }

    /**
     * Sets the vertex colour of one track panel.
     *
     * @param index Panel index, as slot times track count plus track.
     * @param color RGBA vertex colour.
     */
    public setCellColor(index: number, color: ArrayLike<number>): void {
        const g = this.cells[index];
        for (let i = 0; i < this.panel; i++) {
            g.verts.set(color, i * vf + 6);
        }
        g.version++;
    }

    /**
     * Evaluates the tunnel path.
     *
     * @param frame Path frame in song ticks.
     * @returns Path transform, or identity without a path.
     */
    public pathXfm(frame: number): Matrix43 {
        const p = this.path;
        return p !== null ? p.evalFrame(frame) : identity43();
    }

    /**
     * Computes the world frame of a point across a track.
     *
     * @param ring Track index; it wraps around the track count.
     * @param frame Path frame in song ticks.
     * @param blend Position across the track from 0 to 1.
     * @returns New world frame.
     */
    public ringXfm(ring: number, frame: number, blend: number): Matrix43 {
        const r = this.rings[ring % this.data.ringCount];
        const t = this.lerpT(ring % this.data.ringCount, blend);
        const local = Float32Array.from([...r.X, ...r.Y, ...r.Z, ...t]);
        mul43(local, local, this.pathXfm(frame));
        return local;
    }

    private placeSlice(s: number): void {
        const slot = s % this.slotCount;
        for (let c = this.steps; c >= 0; c--) {
            this.placeColumn(s, slot, c);
        }
        this.slices[slot].version++;
        for (let i = 0; i < this.data.ringCount; i++) {
            this.cells[slot * this.data.ringCount + i].version++;
        }
        this.placed[slot] = s;
        this.onPlaceSlice?.(s, slot);
    }

    private placeColumn(s: number, slot: number, c: number): void {
        const N = this.data.ringCount;
        const COLS = this.cols;
        const PANEL = this.panel;
        const BLOCK = this.block;
        const F = this.pathXfm(s * sliceFrames + (this.steps - c) * (sliceFrames / this.steps));
        const lat = this.slices[slot].verts;
        const EB = this.data.cellEdgeBlendPerStep * this.steps;
        const pos = (g: Float32Array, i: number) => g.subarray(i * vf, i * vf + 3);
        const setPos = (g: Float32Array, i: number, p: ArrayLike<number>) => g.set(p, i * vf);
        const setNrm = (g: Float32Array, i: number, n: ArrayLike<number>) => g.set(n, i * vf + 3);
        const tmp = new Float32Array(3);
        for (let i = 0; i < N; i++) {
            const P = this.profiles[i];
            const b = i * BLOCK;
            const L = b + c;
            const Fl = b + PANEL + c;
            const Rt = b + 2 * PANEL + c;
            transformPoint43(F, P.p[0][0], P.p[0][1], P.p[0][2], tmp);
            setPos(lat, L, tmp);
            transformPoint43(F, P.p[1][0], P.p[1][1], P.p[1][2], tmp);
            setPos(lat, L + COLS, tmp);
            transformPoint43(F, P.p[2][0], P.p[2][1], P.p[2][2], tmp);
            setPos(lat, Rt, tmp);
            transformPoint43(F, P.p[3][0], P.p[3][1], P.p[3][2], tmp);
            setPos(lat, Rt + COLS, tmp);
            setPos(lat, Fl + COLS, pos(lat, Rt).slice());
            setPos(lat, Fl, pos(lat, L + COLS).slice());
            xfmVector(F, P.n[0], tmp, 0);
            setNrm(lat, L, tmp);
            setNrm(lat, L + COLS, tmp);
            xfmVector(F, P.n[1], tmp, 0);
            setNrm(lat, Fl, tmp);
            setNrm(lat, Fl + COLS, tmp);
            xfmVector(F, P.n[2], tmp, 0);
            setNrm(lat, Rt, tmp);
            setNrm(lat, Rt + COLS, tmp);

            const cell = this.cells[slot * N + i].verts;
            const prev = this.cells[slot * N + ((i + N - 1) % N)].verts;
            setPos(cell, c, pos(lat, Rt + COLS).slice());
            setPos(prev, c + COLS, pos(lat, L).slice());

            const floorN = lat.slice(Fl * vf + 3, Fl * vf + 6);
            const cap = b + this.cap0;
            const pcap = ((b - BLOCK + N * BLOCK) % (N * BLOCK)) + this.cap0;
            const blend = (g: Float32Array, dst: number, src: number) => {
                const a = pos(g, src);
                const d = pos(g, dst);
                setPos(g, dst, [
                    a[0] * EB + d[0] * (1 - EB),
                    a[1] * EB + d[1] * (1 - EB),
                    a[2] * EB + d[2] * (1 - EB),
                ]);
            };
            if (c === 0) {
                setPos(lat, cap, pos(lat, Rt + COLS).slice());
                setPos(lat, pcap + 2, pos(lat, L).slice());
                blend(cell, 0, 1);
                blend(prev, COLS, COLS + 1);
                setPos(lat, cap + 1, pos(cell, 0).slice());
                setPos(lat, pcap + 3, pos(prev, COLS).slice());
                blend(cell, this.steps, this.steps - 1);
                blend(prev, PANEL - 1, PANEL - 2);
                setPos(lat, cap + 4, pos(cell, this.steps).slice());
                setPos(lat, pcap + 6, pos(prev, PANEL - 1).slice());
                for (const k of [cap, cap + 1, pcap + 2, pcap + 3]) {
                    setNrm(lat, k, floorN);
                }
            } else if (c === this.steps) {
                setPos(lat, cap + 5, pos(lat, Rt + COLS).slice());
                setPos(lat, pcap + 7, pos(lat, L).slice());
                for (const k of [cap + 4, cap + 5, pcap + 6, pcap + 7]) {
                    setNrm(lat, k, floorN);
                }
            }
        }
    }

    /**
     * Builds the bars of the visible window and moves the camera slides.
     *
     * @param frame Current frame in song ticks.
     */
    public override setFrameSelf(frame: number): void {
        const earliest = Math.min(0, ...this.data.seekers.map((s) => s.transFrameOffset));
        this.windowStart = this.fullTrack
            ? 0
            : Math.max(0, Math.floor((frame + earliest) / sliceFrames));
        for (let s = this.windowStart; s < this.windowStart + this.slotCount; s++) {
            if (this.placed[s % this.slotCount] !== s) {
                this.placeSlice(s);
            }
        }
        this.updateSeekers(frame);
    }

    private updateSeekers(frame: number): void {
        const N = this.data.ringCount;
        const R = this.data.ringRadius;
        for (const sk of this.seekers) {
            const trans = this.pathXfm(frame + sk.data.transFrameOffset);
            const look = this.pathXfm(frame + sk.data.lookFrameOffset);
            const ang = (-sk.updateLane(frame, N, this.laneChangeFrames) * 2 * kPi) / N;
            const rot = Float32Array.of(
                Math.cos(ang),
                0,
                -Math.sin(ang),
                0,
                1,
                0,
                Math.sin(ang),
                0,
                Math.cos(ang),
                0,
                0,
                0,
            );
            const aim = identity43();
            mul43(aim, rot, look);
            const target = new Float32Array(3);
            transformPoint43(aim, 0, 0, -R, target);
            const dir = [target[0] - trans[9], target[1] - trans[10], target[2] - trans[11]];
            if (sk.trans?.trans) {
                const m = sk.trans.trans.local;
                buildOrthonormal(dir, aim.subarray(6, 9), m);
                m[9] = trans[9];
                m[10] = trans[10];
                m[11] = trans[11];
            }
            if (sk.mesh?.trans) {
                sk.mesh.trans.local.set(this.pathXfm(frame + sk.data.meshFrameOffset));
                sk.mesh.updateWorld(null);
            }
        }
    }

    private lodFor(distance: number): number {
        let lod = 0;
        while (
            lod < this.lodScreenSizes.length - 1 &&
            this.lodScreenSizes[lod] !== 0 &&
            this.lodScreenSizes[lod] < distance
        ) {
            lod++;
        }
        return lod;
    }

    /**
     * Draws the ridges and panels far to near, then the slide meshes.
     *
     * @param ctx Draw context that receives the commands.
     * @returns Always true.
     */
    public override drawShowing(ctx: DrawContext): boolean {
        const d = this.data;
        const N = d.ringCount;
        const end = this.fullTrack
            ? this.slotCount
            : this.windowStart + d.sliceCount - this.culledFarSlices;
        const lodAt = (s: number) => (this.fullTrack ? 0 : this.lodFor(s * sliceFrames - frame));
        const frame = this.filteredFrame;
        const latMat = this.world.mat(d.sliceMats[0]?.mat ?? '');
        const ident = identity43();
        const push = (g: Geometry, lod: number, mat: ReturnType<World['mat']>) =>
            ctx.commands.push({
                kind: 'mesh',
                geometry: g,
                lod,
                xfm: ident,
                mat,
                zMode: Rnd.ZMode.ZReadWrite,
                zFunc: 1,
                sphere: new Float32Array(4),
                multiMesh: false,
                cam: ctx.cam,
                env: ctx.env,
            });
        if (this.drawLattice) {
            for (let s = end - 1; s >= this.windowStart; s--) {
                if (this.placed[s % this.slotCount] !== noSlice) {
                    push(
                        this.slices[s % this.slotCount],
                        lodAt(s),
                        this.world.mat(d.sliceMats[s % d.sliceCount]?.mat ?? '') ?? latMat,
                    );
                }
            }
        }
        if (this.drawPanels) {
            for (let s = end - 1; s >= this.windowStart; s--) {
                if (this.placed[s % this.slotCount] !== s) {
                    continue;
                }
                const lod = lodAt(s);
                for (let r = 0; r < N; r++) {
                    const idx = (s % this.slotCount) * N + r;
                    if (this.cellShowing[idx]) {
                        push(this.cells[idx], lod, this.world.mat(this.cellMat[idx]));
                    }
                }
            }
        }
        for (const sk of this.seekers) {
            sk.mesh?.draw(ctx);
        }
        return true;
    }
}

function addQuad(f: number[], v0: number, v1: number, v2: number, v3: number): void {
    f.push(v0, v1, v2, v2, v1, v3);
}

function addQuadStrip(f: number[], a: number, b: number, count: number, step: number): void {
    for (let i = 0; i < count - 1; i += step) {
        addQuad(f, a, a + step, b, b + step);
        a += step;
        b += step;
    }
}

function setUv(v: Float32Array, i: number, u: number, vv: number): void {
    v[i * vf + 10] = u;
    v[i * vf + 11] = vv;
}

World.factories.set('Tunnel', (world, data) => new TunnelNode(world, data as Rnd.Tunnel));
