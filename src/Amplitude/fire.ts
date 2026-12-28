import * as Rnd from '../Frequency/rnd.js';
import { Matrix43 } from '../Frequency/rnd.js';
import {
    DrawContext,
    MeshNode,
    Node,
    ParticleSysNode,
    RtMat,
    TransAnimNode,
    World,
} from '../Frequency/scene.js';
import { ampTicksPerBar } from './midi.js';
import { GfxConfig, TnlGeom, compose, identity } from './tunnel.js';

/** The player of a capture or auto-capture fire, with outer flames and thrown chunks. */
export const chunkFirePlayer = -1;
/** The player of a fire of a freestyle. */
export const freestyleFirePlayer = -2;

const trackFireCount = 2;
const freestyleFireCount = 6;
const neverTick = 1e9;
const middle = 0.5;
const gemWindowTicks = 1919;
const gemTicksReserve = 12;
const chunkWidths = 1.18778443;
const soloChunkMat = 'panelchunk nrg.mat';
const randomMultiplier = 65539;
const randomMask = 0x7fffffff;
const randomRange = 2147483648;

type Vec3 = [number, number, number];

class Random {
    private seed = 1;

    public range(lo: number, hi: number): number {
        this.seed = Math.imul(this.seed, randomMultiplier) & randomMask;
        return lo + ((hi - lo) * this.seed) / randomRange;
    }
}

interface FireTuning {
    captureSpeed: number;
    autoCaptureSpeed: number;
    panelSize: number;
    maxChunks: number;
    chunkYDisplace: number;
    chunkScale: Vec3;
    captureInterval: number[];
    autoCaptureInterval: number[];
    chunkForce: Vec3;
    captureVelocity: Vec3[];
    autoCaptureVelocity: Vec3[];
    chunkLifespan: number[];
}

function vec3(cfg: GfxConfig, key: string, fallback: Vec3, scale: number): Vec3 {
    const v = cfg.numbers(key);
    return [0, 1, 2].map((i) => (v[i] ?? fallback[i]) * scale) as Vec3;
}

function range(cfg: GfxConfig, key: string, fallback: number[]): number[] {
    const v = cfg.numbers(key);
    return [v[0] ?? fallback[0], v[1] ?? fallback[1]];
}

function loadTuning(cfg: GfxConfig, s: number, panelWidth: number): FireTuning {
    const panelSize = panelWidth * chunkWidths;
    const velocity = (k: string) => [
        vec3(cfg, `${k}_min`, [0, 0, 1e-4], s),
        vec3(cfg, `${k}_max`, [0, 0, 1e-4], s),
    ];
    return {
        captureSpeed: cfg.number('track_capture_speed', 4),
        autoCaptureSpeed: cfg.number('track_autocapture_speed', 64),
        panelSize,
        maxChunks: cfg.number('capture_max_chunks', 3),
        chunkYDisplace: cfg.number('capture_chunk_y_displace', 0.5) * s,
        chunkScale: [panelSize, panelSize, s],
        captureInterval: range(cfg, 'capture_chunk_interval', [120, 120]),
        autoCaptureInterval: range(cfg, 'autocapture_chunk_interval', [120, 120]),
        chunkForce: vec3(cfg, 'capture_chunk_world_force', [0, 0, -1e-6], s),
        captureVelocity: velocity('capture_chunk_initial_velocity'),
        autoCaptureVelocity: velocity('autocapture_chunk_initial_velocity'),
        chunkLifespan: range(cfg, 'capture_chunk_lifespan', [480, 960]),
    };
}

interface SysSnapshot {
    emitRate: Float32Array;
    force: Float32Array;
    size: Float32Array;
    speed: Float32Array;
    posLow: Float32Array;
    posHigh: Float32Array;
}

const loaded = new WeakMap<Rnd.ParticleSys, SysSnapshot>();

function snapshot(d: Rnd.ParticleSys): SysSnapshot {
    let snap = loaded.get(d);
    if (snap === undefined) {
        snap = {
            emitRate: d.emitRate.slice(),
            force: d.force.slice(),
            size: d.size.slice(),
            speed: d.speed.slice(),
            posLow: d.posLow.slice(),
            posHigh: d.posHigh.slice(),
        };
        loaded.set(d, snap);
    }
    return snap;
}

class Emitter {
    private emitRate = new Float32Array(2);
    private force = new Float32Array(3);

    constructor(
        private sys: ParticleSysNode | null,
        scale: number,
    ) {
        if (sys === null) {
            return;
        }
        const d = sys.data;
        const snap = snapshot(d);
        this.emitRate.set(snap.emitRate);
        for (let c = 0; c < 3; c++) {
            this.force[c] = snap.force[c] * scale;
            d.posLow[c] = snap.posLow[c] * scale;
            d.posHigh[c] = snap.posHigh[c] * scale;
        }
        d.force.set(snap.force);
        for (let i = 0; i < 2; i++) {
            d.size[i] = snap.size[i] * scale;
            d.speed[i] = snap.speed[i] * scale;
        }
        sys.showing = true;
        this.stop();
        sys.live = [];
    }

    public setColor(color: ArrayLike<number>): void {
        const sys = this.sys;
        if (sys === null) {
            return;
        }
        sys.startColorLow.set([1, 1, 1, 1]);
        sys.startColorHigh.set([color[0], color[1], color[2], 1]);
        sys.endColorLow.set([color[0], color[1], color[2], 0]);
        sys.endColorHigh.set([color[0], color[1], color[2], 0]);
    }

    public rotateUpright(): void {
        this.sys?.data.force.set(this.force);
    }

    public start(): void {
        if (this.sys === null) {
            return;
        }
        this.sys.live = [];
        this.sys.emitRate.set(this.emitRate);
    }

    public stop(): void {
        this.sys?.emitRate.fill(0);
    }
}

interface ChunkModel {
    weight: number;
    mesh: MeshNode;
    anim: TransAnimNode;
}

interface Chunk {
    model: ChunkModel;
    xfm: Matrix43;
    velocity: Vec3;
    startTick: number;
    endTick: number;
    instance: Matrix43;
}

class TnlFire {
    public active = false;
    public chunks: Chunk[] = [];
    private freeChunks: number;
    private inner: Emitter;
    private outer: Emitter;
    private auto = false;
    private speed = 0;
    private interval: number[] = [0, 0];
    private tick = -neverTick;
    private nextChunkTick = neverTick;
    private startTick = 0;
    private endTick = -neverTick;
    private track = -1;
    private trackColor = new Float32Array(4);
    private gemTicks: number[] = [];

    constructor(
        public view: Node | null,
        world: World,
        name: string,
        public player: number,
        private tuning: FireTuning,
        private models: ChunkModel[],
        private totalWeight: number,
        private random: Random,
    ) {
        this.freeChunks = tuning.maxChunks;
        this.inner = new Emitter(world.find<ParticleSysNode>(`${name}.ps`), tuning.panelSize);
        this.outer = new Emitter(
            player === chunkFirePlayer ? world.find<ParticleSysNode>(`${name}a.ps`) : null,
            tuning.panelSize,
        );
    }

    public start(
        player: number,
        track: number,
        auto: boolean,
        inner: ArrayLike<number>,
        outer: ArrayLike<number>,
        trackColor: ArrayLike<number>,
        gemTicks: number[],
        tick: number,
        startTick: number,
        endTick: number,
    ): boolean {
        if (this.active || player !== this.player || this.chunks.length > 0) {
            return false;
        }
        const t = this.tuning;
        this.auto = auto;
        this.speed = auto ? t.autoCaptureSpeed : t.captureSpeed;
        this.interval = auto ? t.autoCaptureInterval : t.captureInterval;
        this.tick = tick;
        this.nextChunkTick = this.player === chunkFirePlayer ? startTick : neverTick;
        this.startTick = startTick;
        this.endTick = endTick;
        this.track = track;
        this.trackColor.set(trackColor);
        if (!auto) {
            this.inner.setColor(inner);
            this.outer.setColor(outer);
            this.inner.rotateUpright();
            this.outer.rotateUpright();
            this.inner.start();
            this.outer.start();
        }
        this.active = true;
        this.gemTicks = gemTicks.slice();
        return true;
    }

    public reset(clearChunks: boolean): void {
        this.inner.stop();
        this.outer.stop();
        if (clearChunks) {
            this.freeChunks += this.chunks.length;
            this.chunks = [];
        }
        this.active = false;
    }

    public startTickOf(player: number): number {
        return player === this.player ? this.startTick : neverTick;
    }

    public update(geom: TnlGeom, tick: number, ms: number, ticks: number): void {
        this.view?.setFrame(ms);
        const t = this.tuning;
        this.chunks = this.chunks.filter((c) => {
            if (c.endTick <= tick) {
                this.freeChunks++;
                return false;
            }
            for (let i = 0; i < 3; i++) {
                c.velocity[i] += t.chunkForce[i] * ticks;
                c.xfm[9 + i] += c.velocity[i] * ticks;
            }
            let f = tick - c.startTick;
            for (const flt of c.model.anim.filters) {
                f = flt.apply(f);
            }
            c.instance = compose(c.model.anim.evalFrame(f), c.xfm);
            return true;
        });
        if (!this.active) {
            return;
        }

        let head = this.startTick + (tick - this.tick) * this.speed;
        let done = false;
        if (this.endTick <= head) {
            head = this.endTick;
            done = true;
        }
        const builtEnd = geom.builtEndTick();
        if (builtEnd <= head) {
            head = builtEnd;
            done = true;
        }
        if (this.view?.trans) {
            this.view.trans.local.set(geom.cellXfm(this.track, true, head, middle));
            this.view.updateWorld(null);
        }
        while (this.nextChunkTick <= head) {
            const from = this.nextChunkTick - gemWindowTicks;
            const gem = this.gemTicks.find((g) => g >= from);
            if (
                gem !== undefined &&
                gem <= this.nextChunkTick &&
                this.freeChunks > 0 &&
                this.models.length > 0
            ) {
                this.spawn(geom, tick);
            }
            this.nextChunkTick += this.random.range(this.interval[0], this.interval[1]);
        }
        if (done) {
            this.reset(false);
        }
    }

    private spawn(geom: TnlGeom, tick: number): void {
        const t = this.tuning;
        const cell = geom.cellXfm(this.track, true, this.nextChunkTick, middle);
        let roll = this.random.range(0, this.totalWeight);
        let model = this.models[this.models.length - 1];
        for (const m of this.models) {
            roll -= m.weight;
            if (roll <= 0) {
                model = m;
                break;
            }
        }
        const xfm = identity();
        for (let r = 0; r < 3; r++) {
            for (let c = 0; c < 3; c++) {
                xfm[r * 3 + c] = cell[r * 3 + c] * t.chunkScale[r];
            }
        }
        for (let c = 0; c < 3; c++) {
            xfm[9 + c] = cell[9 + c] + cell[3 + c] * t.chunkYDisplace;
        }
        const [lo, hi] = this.auto ? t.autoCaptureVelocity : t.captureVelocity;
        const v = [0, 1, 2].map((i) => this.random.range(lo[i], hi[i]));
        const velocity = [0, 1, 2].map(
            (c) => v[0] * cell[c] + v[1] * cell[3 + c] + v[2] * cell[6 + c],
        ) as Vec3;
        this.freeChunks--;
        this.chunks.unshift({
            model,
            xfm,
            velocity,
            startTick: tick,
            endTick: tick + this.random.range(t.chunkLifespan[0], t.chunkLifespan[1]),
            instance: xfm,
        });
    }

    public drawChunks(ctx: DrawContext, mat: RtMat | null): void {
        if (this.chunks.length === 0) {
            return;
        }
        let drawMat = mat;
        if (mat !== null) {
            mat.diffuse.set(this.trackColor);
            drawMat = mat.snapshot();
        }
        for (const m of this.models) {
            for (const c of this.chunks) {
                if (c.model === m) {
                    m.mesh.mat = drawMat;
                    m.mesh.pushDraw(ctx, c.instance, true);
                }
            }
        }
    }
}

/**
 * Fires of captured tracks. Flames run along each captured track, and chunks of its panels fly off
 * at its bars.
 */
export class TnlFires {
    private fires: TnlFire[] = [];
    private mat: RtMat | null;
    private tuning: FireTuning;

    constructor(
        world: World,
        cfg: GfxConfig,
        private geom: TnlGeom,
        s: number,
    ) {
        this.tuning = loadTuning(cfg, s, geom.panelWidth);
        this.mat = world.mat(soloChunkMat);
        const models: ChunkModel[] = [];
        let totalWeight = 0;
        for (const e of (cfg.array('capture_chunks') ?? []).slice(1)) {
            if (!Array.isArray(e)) {
                continue;
            }
            const mesh = world.find<MeshNode>(String(e[1]));
            const anim = world.find<TransAnimNode>(String(e[2]));
            const weight = Number(e[0]);
            totalWeight += weight;
            if (mesh !== null && anim !== null) {
                anim.target = null;
                models.push({ weight, mesh, anim });
            }
        }
        const random = new Random();
        const add = (name: string, player: number) =>
            this.fires.push(
                new TnlFire(
                    world.find(`${name}.view`),
                    world,
                    name,
                    player,
                    this.tuning,
                    models,
                    totalWeight,
                    random,
                ),
            );
        for (let i = 0; i < trackFireCount; i++) {
            add(`fire${i}`, chunkFirePlayer);
        }
        for (let i = 0; i < freestyleFireCount; i++) {
            add(`fire fs${i}`, freestyleFirePlayer);
        }
    }

    /** Speed of a captured track's fire along the track, as a multiple of the scroll speed. */
    public get captureSpeed(): number {
        return this.tuning.captureSpeed;
    }

    /**
     * Starts a fire on a track, taking over the fire of the player that started first when every
     * fire of the player burns.
     *
     * @param player Fire pool to use, for track captures or for freestyles.
     * @param track Track to burn.
     * @param auto True for an autocatcher capture, which burns faster and shows no flames.
     * @param tick Current song tick.
     * @param startTick Song tick at which the fire's head starts.
     * @param endTick Song tick at which the fire ends.
     * @param inner Inner flame colour as RGBA.
     * @param outer Outer flame colour as RGBA.
     * @param trackColor Chunk colour as RGBA.
     * @param gemTicks Bar ticks to throw chunks at; the fire copies the array.
     */
    public start(
        player: number,
        track: number,
        auto: boolean,
        tick: number,
        startTick: number,
        endTick: number,
        inner: ArrayLike<number>,
        outer: ArrayLike<number>,
        trackColor: ArrayLike<number>,
        gemTicks: number[],
    ): void {
        let oldest: TnlFire | null = null;
        let oldestTick = neverTick;
        for (const f of this.fires) {
            if (
                f.start(
                    player,
                    track,
                    auto,
                    inner,
                    outer,
                    trackColor,
                    gemTicks,
                    tick,
                    startTick,
                    endTick,
                )
            ) {
                return;
            }
            const t = f.startTickOf(player);
            if (t < oldestTick) {
                oldest = f;
                oldestTick = t;
            }
        }
        if (oldest !== null) {
            oldest.reset(true);
            oldest.start(
                player,
                track,
                auto,
                inner,
                outer,
                trackColor,
                gemTicks,
                tick,
                startTick,
                endTick,
            );
        }
    }

    /**
     * Lists the bar ticks a fire throws chunks at. The ticks cover each built bar in the song and
     * not yet captured, then every bar past the built ones.
     *
     * @param from Song tick at which the capture starts.
     * @param to Song tick at which the capture ends, exclusive.
     * @param playable Whether a built bar is in the song and not yet captured.
     * @returns Bar ticks in order, at most a dozen.
     */
    public gemTicks(from: number, to: number, playable: (bar: number) => boolean): number[] {
        const out: number[] = [];
        const first = Math.floor(from / ampTicksPerBar) * ampTicksPerBar;
        let next = first;
        const end = this.geom.builtEndTick() / ampTicksPerBar;
        for (let bar = this.geom.firstBar; bar < end; bar++) {
            const tick = bar * ampTicksPerBar;
            if (tick + ampTicksPerBar <= first) {
                continue;
            }
            if (to <= tick) {
                return out;
            }
            next = tick + ampTicksPerBar;
            if (playable(bar)) {
                out.push(tick);
                if (out.length === gemTicksReserve) {
                    return out;
                }
            }
        }
        while (next < to && out.length < gemTicksReserve) {
            out.push(next);
            next += ampTicksPerBar;
        }
        return out;
    }

    /** Puts out every fire and drops its chunks. */
    public reset(): void {
        for (const f of this.fires) {
            f.reset(true);
        }
    }

    /**
     * Moves each fire's head and chunks on.
     *
     * @param tick Song tick.
     * @param ms Song time in milliseconds, for the flame animation.
     * @param ticks Ticks since the last update.
     */
    public update(tick: number, ms: number, ticks: number): void {
        for (const f of this.fires) {
            f.update(this.geom, tick, ms, ticks);
        }
    }

    /**
     * Draws the flying chunks, in their track's colour, behind the panels.
     *
     * @param ctx Draw list for the frame.
     */
    public drawChunks(ctx: DrawContext): void {
        for (const f of this.fires) {
            f.drawChunks(ctx, this.mat);
        }
    }

    /**
     * Draws the flames with the tunnel's transparent things.
     *
     * @param ctx Draw list for the frame.
     */
    public drawFlames(ctx: DrawContext): void {
        for (const f of this.fires) {
            f.view?.draw(ctx);
        }
    }
}
