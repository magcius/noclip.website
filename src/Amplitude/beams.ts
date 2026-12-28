import { TransNode } from '../Frequency/anim.js';
import * as F from '../Frequency/rnd.js';
import { Matrix43 } from '../Frequency/rnd.js';
import { DrawContext, Geometry, LineNode, Node, RtMat, World } from '../Frequency/scene.js';
import { Autoplay, Run } from './autoplay.js';
import { DataArray, findArray, findNumbers } from './dta.js';
import { slotLateral } from './gems.js';
import { AmpGem, AmpSong, ampTicksPerBar } from './midi.js';
import { GfxConfig, TnlGeom, drawGeometry } from './tunnel.js';

type Vec3 = [number, number, number];

const sectionName = 'connector_beam';
const soloPoints = 146;
const ticksPerSpan = 480;
const phasePerTick = 1 / 3840;
const beatFrequency = 1 / 240;
const beatAmplitude = 0.85;
const minDecayRate = 1e-4;
const glowBoostStart = 0.75;
const glowSizeScale = 1.1;
const fullEnergy = 1;
const archCycle = 0.5;
const pointBias = [0, 0.4999];
const meterFullGems = 20;
const millisecondsPerSecond = 1000;
const twoPi = 2 * Math.PI;

function makeLine(
    world: World,
    base: LineNode,
    name: string,
    points: number,
    mat: RtMat | null,
): LineNode {
    const data: F.Line = {
        ...base.data,
        name,
        points: Array.from({ length: points }, () => ({
            pos: new Float32Array(3),
            color: Float32Array.of(1, 1, 1, 1),
        })),
    };
    const line = new LineNode(world, data);
    line.trans = new TransNode(name, data.trans);
    line.trans.local.set([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
    line.trans.updateWorld(null);
    line.mat = mat;
    return line;
}

function setPoint(line: LineNode, i: number, p: ArrayLike<number>): void {
    line.data.points[i].pos.set([p[0], p[1], p[2]]);
}

function cross(a: ArrayLike<number>, b: ArrayLike<number>): Vec3 {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function normalize(v: Vec3): Vec3 {
    const l = Math.hypot(v[0], v[1], v[2]);
    return l > 0 ? [v[0] / l, v[1] / l, v[2] / l] : v;
}

function randomRange(lo: number, hi: number): number {
    return lo + Math.random() * (hi - lo);
}

class Wave {
    constructor(
        public amplitude: number,
        public frequency: number,
        public phase: number,
    ) {}

    public sync(time: number, phase: number): void {
        this.phase = phase - this.frequency * twoPi * time;
    }

    public sine(time: number): number {
        return Math.sin(this.frequency * twoPi * time + this.phase);
    }
}

interface Span {
    tick: number;
    phase: number;
    gemPhase: number;
    tickLength: number;
    phaseLength: number;
    gemPhaseGap: number;
    start: Vec3;
    direction: Vec3;
    swayAxis: Vec3;
}

interface Window {
    track: number;
    start: number;
    end: number;
}

enum FadeState {
    Idle,
    FadingIn,
    FadingOut,
}

class InvExp {
    constructor(
        private y0: number,
        private y1: number,
        private x0: number,
        private x1: number,
        private exponent: number,
    ) {}

    public get end(): number {
        return this.y1;
    }

    public eval(x: number): number {
        if (x <= this.x0) {
            return this.y0;
        }
        if (x >= this.x1) {
            return this.y1;
        }
        const range = this.x1 - this.x0;
        const inv = Math.abs(range) < 1e-6 ? 1 : 1 / range;
        return (
            (1 - Math.pow(1 - (x - this.x0) * inv, this.exponent)) * (this.y1 - this.y0) + this.y0
        );
    }
}

/**
 * The line that links the gems of the run ahead of the player, swaying across the track and pulsing
 * with each catch, and the glow it gives the linked gems.
 */
export class ConnectorBeam {
    private line: LineNode | null = null;
    private gems: { gem: AmpGem; tick: number; lateral: number }[] = [];
    private spans: Span[] = [];
    private window: Window | null = null;
    private shown = false;
    private pending: Window | null = null;
    private state = FadeState.Idle;
    private fade = 0;
    private fadeSpeed: number;
    private pulseTick = -1e9;
    private energy = 0;
    private energyLevel = 0;
    private decayRate = 1;
    private glowBoost = 0;
    private glowSize = 0;
    private sway = new Wave(1, 1, 0);
    private beat = new Wave(1, 0, 0);
    private energyModel: InvExp;
    private falloff: number[];
    private height: number;
    private particleBaseSize: number;
    private glowDecay: number;
    private amplitude: number;
    private minFrequency: number;
    private maxFrequency: number;
    private currentRun: Run | null = null;
    /** Whether the song runs unplayed, with the line fixed on the first run's first bar. */
    public free = false;
    /** The glow size of each linked gem, drawn by the gem display instead of the usual size. */
    public glowSizes = new Map<AmpGem, number>();
    /** The frame that glides to each window after the first, as the cursor retargets it. */
    public seeker: Seeker | null = null;

    constructor(
        world: World,
        cfg: GfxConfig,
        private song: AmpSong,
        private play: Autoplay,
        private geom: TnlGeom,
        s: number,
    ) {
        const section = cfg.array(sectionName) ?? [];
        const nums = (k: string, fallback: number[]) => {
            const v = findNumbers(section as DataArray, k);
            return v.length > 0 ? v : fallback;
        };
        const model = findArray(section as DataArray, 'gem_energy_model')?.[1];
        const m = Array.isArray(model) ? model.slice(1).map(Number) : [0, 1, 0, 1, 2];
        this.energyModel = new InvExp(m[0], m[1], m[2], m[3], m[4] ?? 2);
        this.falloff = nums('line_energy_falloff', [0]);
        this.particleBaseSize = nums('particle_base_size', [0.4])[0] * s;
        this.height = 1 - s * nums('height', [0.04])[0];
        this.glowDecay = nums('gem_energy_falloff', [0.12])[0] / 100;
        this.minFrequency = nums('min_frequency', [1])[0];
        this.maxFrequency = nums('max_frequency', [1])[0];
        this.amplitude = nums('amplitude', [0.3])[0] * s;
        this.fadeSpeed = cfg.number('seeker_fade_speed', 10) / millisecondsPerSecond;
        const base = world.find<LineNode>('sabre_g.str');
        if (base !== null) {
            this.line = makeLine(world, base, 'sabre_g.str', soloPoints, base.mat);
            this.line.data.width = nums('width', [0.04])[0] * geom.panelWidth;
        }
    }

    /** Clears the run, the pulse and the fade, as at the start of the song. */
    public reset(): void {
        this.window = null;
        this.pending = null;
        this.shown = false;
        this.state = FadeState.Idle;
        this.fade = 0;
        this.pulseTick = -1e9;
        this.energy = 0;
        this.currentRun = null;
        this.glowSizes.clear();
        this.seeker?.reset();
    }

    /**
     * Sets the meter from the gems caught in the run and pulses the line at a caught gem.
     *
     * @param tick Song tick of the caught gem.
     */
    public catchGem(tick: number): void {
        const run = this.currentRun;
        if (run === null) {
            return;
        }
        const start = run.startBar * ampTicksPerBar;
        let caught = 0;
        for (const h of this.play.hits) {
            if (h.track === run.track && h.gem.tick >= start && h.gem.tick <= tick) {
                caught++;
            }
        }
        this.setEnergy(Math.min(caught / meterFullGems, 1));
        this.pulse(tick);
    }

    private setEnergy(meter: number): void {
        const level = this.energyModel.eval(meter);
        this.glowBoost = this.energyLevel < level || level === fullEnergy ? glowBoostStart : 0;
        this.energyLevel = level;
        this.glowSize = level * glowSizeScale;
    }

    private pulse(tick: number): void {
        const w = this.window;
        if (w === null || tick < w.start || tick >= w.end) {
            return;
        }
        if (this.energy === 0) {
            this.sway.frequency = randomRange(this.minFrequency, this.maxFrequency);
            this.beat.sync(tick, Math.PI / 2);
            this.beat.frequency = beatFrequency;
            this.beat.amplitude = beatAmplitude;
        }
        this.pulseTick = tick;
        this.energy = this.energyLevel;
        let rate = 0;
        for (const c of this.falloff) {
            rate = this.energyLevel * rate + c;
        }
        this.decayRate = Math.max(rate, minDecayRate);
    }

    private runAt(tick: number): Run | null {
        if (this.free) {
            const first = this.play.runs[0];
            return first === undefined ? null : { ...first, endBar: first.startBar + 1 };
        }
        let run: Run | null = null;
        for (const r of this.play.runs) {
            if (r.tick > tick) {
                break;
            }
            run = r;
        }
        return run;
    }

    private setTarget(w: Window | null): void {
        if (this.state === FadeState.Idle && this.fade === 0) {
            this.setWindow(w);
            this.state = FadeState.FadingIn;
        } else {
            this.pending = w;
            if (w !== null) {
                this.seeker?.setTarget(w.track, w.start, w.end);
            }
            this.state = FadeState.FadingOut;
        }
    }

    private setWindow(w: Window | null): void {
        this.window = w;
        this.gems = [];
        this.glowSizes.clear();
        if (w === null || w.end <= w.start || w.end < this.pulseTick) {
            this.shown = false;
            return;
        }
        this.shown = true;
        const first = Math.max(this.pulseTick, w.start);
        let last = -1e9;
        for (const g of this.song.tracks[w.track]?.gems ?? []) {
            if (g.tick > w.end) {
                break;
            }
            if (g.tick < first || g.tick === last) {
                continue;
            }
            this.gems.push({ gem: g, tick: g.tick, lateral: slotLateral(g.lane) });
            last = g.tick;
        }
    }

    private rebuildSpans(): void {
        this.spans = [];
        const w = this.window;
        if (w === null || this.gems.length === 0) {
            return;
        }
        const place = (tick: number, lateral: number) =>
            this.geom.placeCell(w.track, tick, lateral, this.height);
        let from = place(this.gems[0].tick, this.gems[0].lateral);
        for (let i = 0; i + 1 < this.gems.length; i++) {
            const a = this.gems[i];
            const b = this.gems[i + 1];
            const steps = Math.trunc((b.tick - a.tick - 1) / ticksPerSpan) + 1;
            let tick = a.tick;
            let phase = (tick - w.start) * phasePerTick;
            let fraction = 0;
            const gemPhase = phase;
            const gemPhaseGap = (b.tick - w.start) * phasePerTick - phase;
            for (let k = 0; k < steps; k++) {
                const next = fraction + 1 / steps;
                const spanTick = (b.tick - a.tick) * next + a.tick;
                const to = place(spanTick, (b.lateral - a.lateral) * next + a.lateral);
                const spanPhase = (spanTick - w.start) * phasePerTick;
                const direction: Vec3 = [to[9] - from[9], to[10] - from[10], to[11] - from[11]];
                this.spans.push({
                    tick,
                    phase,
                    gemPhase,
                    tickLength: spanTick - tick,
                    phaseLength: spanPhase - phase,
                    gemPhaseGap,
                    start: [from[9], from[10], from[11]],
                    direction,
                    swayAxis: normalize(cross(direction, to.subarray(6, 9))),
                });
                from = to;
                fraction = next;
                tick = spanTick;
                phase = spanPhase;
            }
        }
    }

    /**
     * Follows the player's run, fades between runs, sways and decays the line, and sizes the linked
     * gems' glow.
     *
     * @param tick Song tick.
     * @param deltaMs Milliseconds since the last update.
     */
    public update(tick: number, deltaMs: number): void {
        const run = this.runAt(tick);
        const changed = this.free
            ? (run === null) !== (this.currentRun === null)
            : run !== this.currentRun;
        if (changed) {
            this.currentRun = run;
            this.setTarget(
                run === null
                    ? null
                    : {
                          track: run.track,
                          start: run.startBar * ampTicksPerBar,
                          end: run.endBar * ampTicksPerBar - 1,
                      },
            );
            if (this.free && run !== null) {
                this.setEnergy(0);
                this.pulse(run.startBar * ampTicksPerBar);
            }
        }
        const step = Math.abs(deltaMs);
        if (this.state === FadeState.FadingIn) {
            this.fade = Math.min(this.fade + step * this.fadeSpeed, 1);
            if (this.fade === 1) {
                this.state = FadeState.Idle;
            }
        } else if (this.state === FadeState.FadingOut) {
            this.fade = Math.max(this.fade - step * this.fadeSpeed, 0);
            if (this.fade === 0) {
                this.setWindow(this.pending);
                this.pending = null;
                this.state = FadeState.FadingIn;
            }
        }
        if (this.line?.mat) {
            this.line.mat.diffuse[3] = this.fade;
        }
        const size = (this.glowSize + this.glowBoost) * this.particleBaseSize;
        this.glowSizes.clear();
        for (const g of this.gems) {
            this.glowSizes.set(g.gem, size);
        }
        this.glowBoost = Math.max(this.glowBoost - step * this.glowDecay, 0);
        if (!this.free) {
            this.energy = Math.max(this.energy - step * this.decayRate, 0);
        }
        this.rebuildSpans();
        this.placePoints(tick);
    }

    private placePoints(now: number): void {
        const line = this.line;
        const w = this.window;
        if (line === null || w === null || this.spans.length === 0) {
            this.shown = false;
            return;
        }
        const n = line.data.points.length;
        let point = n - 1;
        let remaining = n - 1;
        const first = Math.max(w.start, this.pulseTick);
        const length = w.end - first;
        const invLength = length !== 0 ? 1 / length : 1;
        const swing =
            (this.beat.sine(now) + (1 - this.beat.amplitude)) * this.energy * this.amplitude;
        let bias = 1;
        for (const span of this.spans) {
            if (remaining === 0) {
                break;
            }
            if (span.tick < this.pulseTick) {
                continue;
            }
            let count = Math.trunc(span.tickLength * invLength * n + pointBias[bias]);
            bias ^= 1;
            count = Math.min(Math.max(count, 1), remaining);
            remaining -= count;
            const inv = 1 / count;
            const pos = span.start.slice();
            const stepVec = span.direction.map((x) => x * inv);
            let phase = span.phase;
            const phaseStep = span.phaseLength * inv;
            const arch = new Wave(1, archCycle / span.gemPhaseGap, 0);
            arch.sync(span.gemPhase, 0);
            for (let i = count; i > 0; i--) {
                const offset = arch.sine(phase) * swing * this.sway.sine(phase);
                phase += phaseStep;
                setPoint(line, point--, [
                    pos[0] + span.swayAxis[0] * offset,
                    pos[1] + span.swayAxis[1] * offset,
                    pos[2] + span.swayAxis[2] * offset,
                ]);
                for (let c = 0; c < 3; c++) {
                    pos[c] += stepVec[c];
                }
            }
        }
        const last = this.spans[this.spans.length - 1];
        setPoint(
            line,
            point--,
            [0, 1, 2].map((c) => last.start[c] + last.direction[c]),
        );
        const end = line.data.points[point + 1].pos;
        for (; point >= 0; point--) {
            setPoint(line, point, end);
        }
    }

    /**
     * Draws the line while it shows.
     *
     * @param ctx Draw list for the frame.
     */
    public draw(ctx: DrawContext): void {
        if (this.shown && this.line !== null) {
            this.line.draw(ctx);
        }
    }
}

const seekerSection = 'seeker_frame';
const soloDivisionsIndex = 1;
const glidePower = 3;
const trackRounding = 0.4999;
const minGlideDistance = 0.001;
const maxLeadTicks = 15360;
const maxTrailTicks = 960;
const extraSectionVerts = 12;
const texEdge = 0;
const texRim = 0.1;
const texProng = 0.6;
const texInner = 0.9;
const texFull = 1;
const texFarStart = 0.2;
const texFarEnd = 0.3;
const texNear = 0.8;
const texNearEnd = 0.7;
const white = [1, 1, 1, 1];

/**
 * The frame marking the window of gems ahead of the player's cursor. The frame glides across the
 * tracks, then along them, to each new window.
 */
export class Seeker {
    private geometry: Geometry;
    private mat: RtMat | null;
    private n: number;
    private sectionVerts: number;
    private prongWidth: number;
    private frameWidth: number;
    private frameHeight: number;
    private multiFrameHeight: number;
    private multiMat: RtMat | null;
    private multiplier: { startTick: number; endTick: number } | null = null;
    private innerProngWidth: number;
    private prongThickness: number;
    private timeScale: number;
    private trackCurve = new InvExp(0, 0, 0, 1, glidePower);
    private depthCurve = new InvExp(0, 0, 0, 1, glidePower);
    private fromTrack = -1;
    private track = -1;
    private fromStart = 0;
    private start = 0;
    private targetStart = 0;
    private fromEnd = 0;
    private end = 0;
    private targetEnd = 0;
    private shown = false;
    private now = 0;

    constructor(
        world: World,
        cfg: GfxConfig,
        private geom: TnlGeom,
        s: number,
    ) {
        const section = (cfg.array(seekerSection) ?? []) as DataArray;
        const num = (k: string, fallback: number) => findNumbers(section, k)[0] ?? fallback;
        this.prongWidth = num('prong_width', 0.2);
        this.frameWidth = num('frame_width', 0.1);
        this.frameHeight = num('frame_height', 0.1) * s;
        this.multiFrameHeight = num('multi_frame_height', 0.3) * s;
        this.innerProngWidth = num('inner_prong_width', this.prongWidth - this.frameWidth);
        this.prongThickness = num('prong_thickness', 60);
        this.n = Number(findArray(section, 'divisions')?.[soloDivisionsIndex] ?? 1);
        this.timeScale = 2 / (cfg.number('seeker_fade_speed', 10) / millisecondsPerSecond);
        this.mat = world.mat('seeker_s.mat');
        this.multiMat = world.mat('seeker mult_s.mat');
        const n = this.n;
        const N = n * 2 + extraSectionVerts;
        this.sectionVerts = N;
        const verts = new Float32Array(N * 4 * F.meshVertexFloats);
        for (let i = 0; i < N * 4; i++) {
            verts.set(white, i * F.meshVertexFloats + 6);
        }
        const faces: number[] = [];
        const strip = (
            a: number,
            b: number,
            stepA: number,
            stepB: number,
            count: number,
            flip: boolean,
        ) => {
            if (flip) {
                [a, b, stepA, stepB] = [b, a, stepB, stepA];
            }
            for (let i = 0; i < count; i++) {
                const nextA = a + stepA;
                const nextB = b + stepB;
                faces.push(a, b, nextA, nextA, b, nextB);
                a = nextA;
                b = nextB;
            }
        };
        const farRim = n * 2 + 11;
        const farInner = n * 2 + 9;
        const farProng = n * 2 + 8;
        const railEnd = n + 7;
        const nearRim = n + 3;
        const nearInner = n + 4;
        const nearProng = n + 5;
        const nearTip = n + 6;
        const railStart = n + 2;
        const railSpans = n + 1;
        const side = N * 2;
        const outer = N * 3;
        strip(0, farRim, 1, -1, 1, false);
        strip(farProng, 1, 1, farInner, 1, false);
        strip(N, N + farRim, 1, -1, 1, true);
        strip(N + farProng, N + 1, 1, farInner, 1, true);
        strip(nearInner, nearRim, 1, -1, 1, false);
        strip(nearTip, nearProng, 1, -3, 1, false);
        strip(N + nearInner, N + nearRim, 1, -1, 1, true);
        strip(N + nearTip, N + nearProng, 1, -3, 1, true);
        strip(railEnd, railStart, 1, -1, railSpans, false);
        strip(N + railEnd, N + railStart, 1, -1, railSpans, true);
        strip(N, 0, 1, 1, farRim, false);
        strip(N + farRim, farRim, -farRim, -farRim, 1, false);
        strip(side + farRim, side, -1, 1, 1, false);
        strip(side + 1, side + farProng, farInner, 1, 1, false);
        strip(outer + farRim, outer, -1, 1, 1, true);
        strip(outer + 1, outer + farProng, farInner, 1, 1, true);
        strip(side + nearRim, side + nearInner, -1, 1, 1, false);
        strip(side + nearProng, side + nearTip, -3, 1, 1, false);
        strip(outer + nearRim, outer + nearInner, -1, 1, 1, true);
        strip(outer + nearProng, outer + nearTip, -3, 1, 1, true);
        strip(side + railStart, side + railEnd, -1, 1, railSpans, false);
        strip(outer + railStart, outer + railEnd, -1, 1, railSpans, true);
        strip(side, outer, 1, 1, farRim, false);
        strip(side + farRim, outer + farRim, -farRim, -farRim, 1, false);
        this.geometry = new Geometry(verts, [Uint16Array.from(faces)]);
        const tex = (i: number, iu: number, iv: number, ou: number, ov: number) => {
            for (const [index, u, v] of [
                [i, iu, iv],
                [side + i, iu, iv],
                [N + i, ou, ov],
                [side + N + i, ou, ov],
            ]) {
                verts.set([u, v], index * F.meshVertexFloats + 10);
            }
        };
        tex(0, texInner, texFarStart, texFull, texFarEnd);
        tex(farRim, texInner, texRim, texFull, texEdge);
        tex(n * 2 + 10, texProng, texRim, texProng, texEdge);
        tex(farInner, texRim, texRim, texEdge, texEdge);
        tex(nearRim, texInner, texNear, texFull, texNearEnd);
        tex(nearInner, texInner, texInner, texFull, texFull);
        tex(nearProng, texProng, texInner, texProng, texFull);
        tex(nearTip, texRim, texInner, texEdge, texFull);
        const railStep = -texProng / (n + 1);
        let railV = texNear;
        let inner = railEnd;
        for (let rail = railStart; rail > 0; rail--, inner++, railV += railStep) {
            tex(rail, texProng, railV, texNearEnd, railV);
            tex(inner, texRim, railV, texEdge, railV);
        }
    }

    /** Forgets the window, as at the start of the song. */
    public reset(): void {
        this.trackCurve = new InvExp(0, 0, 0, 1, glidePower);
        this.depthCurve = new InvExp(0, 0, 0, 1, glidePower);
        this.fromTrack = this.track = -1;
        this.fromStart = this.start = this.targetStart = 0;
        this.fromEnd = this.end = this.targetEnd = 0;
        this.shown = false;
        this.multiplier = null;
    }

    /**
     * Raises the frame on the multiplier material. The frame sinks back to its usual height by the
     * multiplier's end.
     *
     * @param tick Song tick at which the multiplier starts.
     * @param endTick Song tick at which the multiplier ends; no later than `tick` is ignored.
     */
    public startMultiplier(tick: number, endTick: number): void {
        if (endTick > tick) {
            this.multiplier = { startTick: tick, endTick };
        }
    }

    /**
     * Glides to a new window, across the tracks first and then along them.
     *
     * @param track Track of the window.
     * @param startTick Song tick at which the window starts.
     * @param endTick Song tick at which the window ends.
     */
    public setTarget(track: number, startTick: number, endTick: number): void {
        if (this.fromTrack === -1) {
            this.fromTrack = track;
            this.fromStart = this.fromEnd = startTick;
        } else {
            this.fromTrack = this.track;
            this.fromStart = this.start;
            this.fromEnd = this.end;
        }
        this.targetStart = startTick;
        this.targetEnd = endTick;
        const endDistance = Math.abs((endTick - this.fromEnd) / ampTicksPerBar);
        const startDistance = Math.abs((startTick - this.fromStart) / ampTicksPerBar);
        let trackDistance = Math.abs(track - this.fromTrack);
        const depthDistance = Math.max(startDistance, endDistance);
        if (Math.trunc(trackDistance + trackRounding) === this.geom.numTracks) {
            trackDistance = 1;
        }
        const total = trackDistance + depthDistance;
        const inv = total < minGlideDistance ? 1 : 1 / total;
        const depthStart = this.now + trackDistance * inv * this.timeScale;
        this.trackCurve = new InvExp(this.fromTrack, track, this.now, depthStart, glidePower);
        this.depthCurve = new InvExp(
            0,
            1,
            depthStart,
            depthStart + depthDistance * inv * this.timeScale,
            glidePower,
        );
    }

    /**
     * Moves the frame along its glide and rebuilds the frame's mesh.
     *
     * @param tick Song tick.
     * @param ms Song time in milliseconds.
     */
    public update(tick: number, ms: number): void {
        this.now = ms;
        this.track = this.trackCurve.eval(ms);
        const depth = this.depthCurve.eval(ms);
        this.end = (this.targetEnd - this.fromEnd) * depth + this.fromEnd;
        this.start = (this.targetStart - this.fromStart) * depth + this.fromStart;
        const limit = tick + maxLeadTicks;
        if (limit <= this.end) {
            this.start = this.end = limit;
        }
        this.shown = this.start < this.end && tick - this.end <= maxTrailTicks;
        if (this.multiplier !== null && this.multiplier.endTick <= tick) {
            this.multiplier = null;
        }
        if (this.shown) {
            this.layout(tick);
        }
    }

    private layout(now: number): void {
        const m = this.multiplier;
        const fade =
            m !== null
                ? Math.min(Math.max((now - m.startTick) / (m.endTick - m.startTick), 0), 1)
                : 1;
        const n = this.n;
        const cutoff = now - maxTrailTicks;
        const h = (this.frameHeight - this.multiFrameHeight) * fade + this.multiFrameHeight;
        const narrow = Math.min(this.frameWidth, this.prongWidth);
        const set = (i: number, lateral: number, tick: number) => {
            if (cutoff < tick) {
                this.setSection(i, lateral, tick, h);
            }
        };
        const farTick = this.end - this.prongThickness;
        const nearTick = this.start + this.prongThickness;
        set(0, this.frameWidth + this.innerProngWidth, farTick);
        set(n * 2 + 11, this.prongWidth, this.end);
        set(n * 2 + 10, narrow, this.end);
        set(n * 2 + 9, 0, this.end);
        set(n + 3, this.frameWidth + this.innerProngWidth, nearTick);
        set(n + 4, this.prongWidth, this.start);
        set(n + 5, narrow, this.start);
        set(n + 6, 0, this.start);
        const railStep = (farTick - nearTick) / (n + 1);
        let railTick = nearTick;
        let inner = n + 7;
        for (let rail = n + 2; rail > 0; rail--, inner++, railTick += railStep) {
            set(rail, this.frameWidth, railTick);
            set(inner, 0, railTick);
        }
        this.geometry.version++;
    }

    private setSection(i: number, lateral: number, tick: number, height: number): void {
        const N = this.sectionVerts;
        const v = this.geometry.verts;
        const vf = F.meshVertexFloats;
        const place = (outer: number, inner: number, l: number) => {
            const m = this.geom.blendCell(false, this.track, tick, l);
            v.set([m[9], m[10], m[11], m[6], m[7], m[8]], outer * vf);
            v.set(
                [
                    m[9] + m[6] * height,
                    m[10] + m[7] * height,
                    m[11] + m[8] * height,
                    m[6],
                    m[7],
                    m[8],
                ],
                inner * vf,
            );
        };
        place(N + i, i, lateral);
        place(N * 3 + i, N * 2 + i, 1 - lateral);
    }

    /**
     * Draws the frame while it shows.
     *
     * @param ctx Draw list for the frame.
     */
    public draw(ctx: DrawContext): void {
        if (this.shown) {
            drawGeometry(
                ctx,
                this.geometry,
                this.multiplier !== null ? this.multiMat : this.mat,
                F.ZMode.ZReadWrite,
            );
        }
    }
}

interface BeamParams {
    points: number;
    width: number;
    foldAngle: number;
    mat: string;
    colors: [number[], number[]];
    amplitudes: [number, number];
    minFrequency: number[];
    maxFrequency: number[];
    minTravelPeriod: number[];
    maxTravelPeriod: number[];
}

interface ShipBeam {
    line: LineNode;
    mat: RtMat;
    params: BeamParams;
    slot: number;
    track: number;
    startMs: number;
    endMs: number;
    frequencies: number[];
    travelPeriods: number[];
}

const beamTimeMs = 250;
const phasePerMillisecond = 6;
const firstWaveScale = 0.2;
const secondWaveScale = 0.1;
const beamSpread = 0.4;
const slotLeft = 0;
const slotRight = 2;
const sparePoolBeams = 2;
const hitFamilies = ['ship_hit', 'ship_hit2'];
const armNames = ['left', 'middle', 'right'];
const degToRad = Math.PI / 180;

/** The beams the ship fires from its arms at each caught gem, lines that two waves ripple along. */
export class ShipBeams {
    private pools: { params: BeamParams; beams: ShipBeam[] }[] = [];
    private active: ShipBeam[] = [];
    private arms: (Node | null)[];

    constructor(
        private world: World,
        gfx: DataArray,
        private geom: TnlGeom,
        s: number,
        private color: Float32Array,
    ) {
        this.arms = armNames.map((a) => world.find(`ship ${a}_s`));
        const base = world.find<LineNode>('sabre_g.str');
        const beams = findArray(gfx, 'beams') ?? [];
        for (const family of hitFamilies) {
            const section = findArray(beams, family);
            if (section === null || base === null) {
                continue;
            }
            const nums = (k: string) => findNumbers(section, k);
            const params: BeamParams = {
                points: nums('points')[0] ?? 2,
                width: (nums('width')[0] ?? 0) * s,
                foldAngle: (nums('fold_angle')[0] ?? 90) * degToRad,
                mat: String(findArray(section, 'mat')?.[1] ?? ''),
                colors: [nums('start_color'), nums('finish_color')],
                amplitudes: [
                    (nums('start_amplitude')[0] ?? 0) * s,
                    (nums('finish_amplitude')[0] ?? 0) * s,
                ],
                minFrequency: nums('min_frequency'),
                maxFrequency: nums('max_frequency'),
                minTravelPeriod: nums('min_travel_period'),
                maxTravelPeriod: nums('max_travel_period'),
            };
            const matData = world.mat(params.mat)?.data;
            const pool: ShipBeam[] = [];
            for (let i = 0; i < 1 + sparePoolBeams && matData !== undefined; i++) {
                const mat = new RtMat(matData);
                const line = makeLine(world, base, `${family} beam ${i}`, params.points, mat);
                line.data.width = params.width;
                line.data.foldAngle = params.foldAngle;
                pool.push({
                    line,
                    mat,
                    params,
                    slot: 0,
                    track: 0,
                    startMs: -1e9,
                    endMs: -1e9,
                    frequencies: [0, 0],
                    travelPeriods: [1, 1],
                });
            }
            this.pools.push({ params, beams: pool });
        }
    }

    /** Ends every beam. */
    public reset(): void {
        this.active = [];
    }

    /**
     * Fires the hit beams from an arm at a caught gem's lane on a track.
     *
     * @param slot Lane of the caught gem and index of the arm.
     * @param track Track of the caught gem.
     * @param ms Song time of the catch in milliseconds.
     */
    public fire(slot: number, track: number, ms: number): void {
        for (const pool of this.pools) {
            let beam = pool.beams.find((b) => !this.active.includes(b));
            if (beam === undefined) {
                beam = pool.beams.reduce((a, b) => (b.startMs < a.startMs ? b : a));
                this.active.splice(this.active.indexOf(beam), 1);
            }
            const p = pool.params;
            beam.slot = slot;
            beam.track = track;
            beam.startMs = ms;
            beam.endMs = ms + beamTimeMs;
            beam.frequencies = [0, 1].map((i) =>
                randomRange(p.minFrequency[i] ?? 0, p.maxFrequency[i] ?? 0),
            );
            beam.travelPeriods = [0, 1].map((i) =>
                randomRange(p.minTravelPeriod[i] ?? 1, p.maxTravelPeriod[i] ?? 1),
            );
            this.active.push(beam);
        }
    }

    /**
     * Moves both ends of each beam with the ship and the song, then ripples and draws each beam.
     *
     * @param ctx Draw list for the frame.
     * @param ship Ship world transform.
     * @param tick Song tick.
     * @param ms Song time in milliseconds; beams outside their lifetime end.
     */
    public draw(ctx: DrawContext, ship: Matrix43, tick: number, ms: number): void {
        this.active = this.active.filter((b) => b.endMs >= ms && b.startMs <= ms);
        for (const b of this.active) {
            const arm = this.arms[b.slot]?.trans?.world;
            if (arm === undefined) {
                continue;
            }
            const start = [arm[9], arm[10], arm[11]];
            const cell = this.geom.cellXfm(b.track, false, tick, slotLateral(b.slot));
            const finish = [cell[9], cell[10], cell[11]];
            const spread =
                b.slot === slotLeft ? -beamSpread : b.slot === slotRight ? beamSpread : 0;
            const direction = normalize(
                [0, 1, 2].map((c) => ship[c] + ship[6 + c] * spread) as Vec3,
            );
            const side = normalize(cross(direction, ship.subarray(3, 6)));
            const p = b.params;
            const t = (ms - b.startMs) / (b.endMs - b.startMs);
            const amplitude = (p.amplitudes[1] - p.amplitudes[0]) * t + p.amplitudes[0];
            const phase = ms * phasePerMillisecond;
            let phaseA = phase / b.travelPeriods[0];
            let phaseB = phase / b.travelPeriods[1];
            const n = p.points;
            const inv = 1 / n;
            const stepA = 2 * b.frequencies[0] * Math.PI * inv;
            const stepB = 2 * b.frequencies[1] * Math.PI * inv;
            const stepPos = [0, 1, 2].map((c) => (finish[c] - start[c]) * inv);
            const pos = [0, 1, 2].map((c) => start[c] + stepPos[c]);
            phaseA += stepA;
            phaseB += stepB;
            for (let i = 1; i < n; i++) {
                const waveA = Math.sin(phaseA) * firstWaveScale;
                const waveB = Math.sin(phaseB) * secondWaveScale;
                phaseA += stepA;
                phaseB += stepB;
                setPoint(
                    b.line,
                    i,
                    [0, 1, 2].map(
                        (c) =>
                            side[c] * amplitude * waveB + direction[c] * amplitude * waveA + pos[c],
                    ),
                );
                for (let c = 0; c < 3; c++) {
                    pos[c] += stepPos[c];
                }
            }
            setPoint(b.line, 0, start);
            const colorAt = (i: number) =>
                (p.colors[i][3] ?? 0) === 0 ? Array.from(this.color) : p.colors[i];
            const from = colorAt(0);
            const to = colorAt(1);
            for (let c = 0; c < 4; c++) {
                b.mat.diffuse[c] = to[c] * t + from[c] * (1 - t);
            }
            b.line.draw(ctx);
        }
    }
}
