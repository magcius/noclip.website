import { Matrix43 } from '../Frequency/rnd.js';
import { DrawContext, Node, ParticleSysNode, World } from '../Frequency/scene.js';
import { ampTicksPerBar } from './midi.js';
import { GfxConfig, Section, TnlGeom } from './tunnel.js';

const degToRad = Math.PI / 180;
const cyclesPerBarToRadiansPerTick = (2 * Math.PI) / ampTicksPerBar;
const hertzToRadiansPerMs = (2 * Math.PI) / 1000;
const trackCenter = 0.5;
const msPerFrame = 1000 / 60;
const minJiggle = 1e-5;
const restingJiggleSpeed = 0.001;
const randomCenter = 0.5;
const cripplerDefaults = {
    flyTime: 1000,
    fadeTime: 200,
    waveTime: 1000,
    spatialFreqs: [2, 2],
    timeFreqs: [2, 2],
    waveMagnitudes: [0.25, 0],
    tickVel: 1,
    startHeight: 0,
    startHeightVel: 1e-4,
    heightAccel: -1e-4,
    impactJiggle: 0.1,
    maxTwist: 10,
    twistFreq: 2,
};
const jiggleDefaults = { spring: 0.5, damper: 0.5, scale: 1, variation: [0, 0, 0] };

const enum CripState {
    Idle,
    Fly,
    Wave,
}

const particleBase = new WeakMap<object, Float32Array[]>();

/** The camera shake, a spring kicked along a random axis and stepped once per video frame. */
export class CamJiggle {
    private level = 0;
    private vel = 0;
    private axis = [0, 0, 1];
    private spring: number;
    private damper: number;
    private scale: number;
    private variation: number[];
    private carry = 0;

    constructor(cfg: GfxConfig, scrollScale: number) {
        this.spring = cfg.number('camera_jiggle_spring', jiggleDefaults.spring);
        this.damper = cfg.number('camera_jiggle_damper', jiggleDefaults.damper);
        this.scale = cfg.number('camera_jiggle_scale', jiggleDefaults.scale) * scrollScale;
        const v = cfg.numbers('camera_jiggle_variation');
        this.variation = [0, 1, 2].map((i) => v[i] ?? jiggleDefaults.variation[i]);
    }

    /**
     * Kicks the shake, giving a camera at rest a new direction.
     *
     * @param amount Speed added to the spring.
     */
    public kick(amount: number): void {
        if (Math.abs(this.vel) < restingJiggleSpeed) {
            const a = this.variation.map((v) => v * (Math.random() - randomCenter));
            a[2] += 1;
            const l = Math.hypot(a[0], a[1], a[2]);
            this.axis = a.map((x) => x / l);
        }
        this.vel += amount;
    }

    /** Stops the shake. */
    public reset(): void {
        this.level = 0;
        this.vel = 0;
        this.carry = 0;
    }

    /**
     * Steps the spring once per elapsed video frame.
     *
     * @param dtMs Milliseconds since the last call; negative counts as 0.
     * @returns Camera offset in camera space, as X, Y, and Z.
     */
    public update(dtMs: number): number[] {
        this.carry += Math.max(dtMs, 0);
        while (this.carry >= msPerFrame) {
            this.carry -= msPerFrame;
            this.vel += this.spring * -this.level - this.damper * this.vel;
            this.level += this.vel;
        }
        const j = this.level < minJiggle ? 0 : this.level * this.scale;
        return this.axis.map((x) => x * j);
    }
}

/** The crippler's flight settings from the game configuration. */
export interface CripplerFlight {
    /** Milliseconds from launch to impact. */
    flyTime: number;
    /** Milliseconds the crippler stays drawn after impact. */
    fadeTime: number;
    /** Song ticks the crippler moves ahead of the song per millisecond of flight. */
    tickVel: number;
    /** Height above the track at launch. */
    startHeight: number;
    /** Upward speed at launch, in height per millisecond. */
    startHeightVel: number;
    /** Change of upward speed, in height per millisecond squared. */
    heightAccel: number;
    /** Strength of the camera kick at impact. */
    impactJiggle: number;
}

/**
 * Reads the crippler's flight settings.
 *
 * @param cfg Graphics config to read.
 * @returns Flight settings, with defaults for missing keys.
 */
export function cripplerFlight(cfg: GfxConfig): CripplerFlight {
    const d = cripplerDefaults;
    return {
        flyTime: cfg.number('crippler_fly_time', d.flyTime),
        fadeTime: cfg.number('crippler_fade_time', d.fadeTime),
        tickVel: cfg.number('crippler_tick_vel', d.tickVel),
        startHeight: cfg.number('crippler_start_height', d.startHeight),
        startHeightVel: cfg.number('crippler_start_height_vel', d.startHeightVel),
        heightAccel: cfg.number('crippler_height_accel', d.heightAccel),
        impactJiggle: cfg.number('crippler_impact_cam_jiggle', d.impactJiggle),
    };
}

/** What the crippler reads of the game each frame. */
export interface CripplerVictim {
    /** The victim's position in tracks. */
    position: number;
    /** The track the victim is on. */
    track: number;
    /** Whether the victim's activator is not moving between tracks. */
    idle: boolean;
}

function twistRows(rows: Float32Array, base: ArrayLike<number>, c: number, s: number): void {
    const t = [c, 0, -s, 0, 1, 0, s, 0, c];
    for (let i = 0; i < 3; i++) {
        for (let k = 0; k < 3; k++) {
            rows[i * 3 + k] =
                t[i * 3] * base[k] + t[i * 3 + 1] * base[3 + k] + t[i * 3 + 2] * base[6 + k];
        }
    }
}

/**
 * A crippler flying down the victim's track, then the ripple of its impact along the victim's
 * current track.
 */
export class CripplerFx {
    private state = CripState.Idle;
    private view: Node | null;
    private shadow: Node | null;
    private particles: ParticleSysNode | null;
    private emitRate: Float32Array;
    private flight: CripplerFlight;
    private waveTime: number;
    private spatialFreqs: number[];
    private timeFreqs: number[];
    private magnitudes: number[];
    private maxTwist: number;
    private twistFreq: number;
    private startMs = 0;
    private flyTick = 0;
    private height = 0;
    private heightVel = 0;
    private xfm = new Float32Array(12);
    private shadowXfm = new Float32Array(12);
    private waveTick = 0;
    private waveTrack = -1;

    constructor(
        world: World,
        cfg: GfxConfig,
        private scrollScale: number,
    ) {
        const d = cripplerDefaults;
        this.flight = cripplerFlight(cfg);
        this.waveTime = cfg.number('crippler_wave_time', d.waveTime);
        const pair = (k: string, fallback: number[]) => {
            const v = cfg.numbers(k);
            return [v[0] ?? fallback[0], v[1] ?? fallback[1]];
        };
        this.spatialFreqs = pair('crippler_spatial_freqs', d.spatialFreqs).map(
            (x) => x * cyclesPerBarToRadiansPerTick,
        );
        this.timeFreqs = pair('crippler_time_freqs', d.timeFreqs).map(
            (x) => x * hertzToRadiansPerMs,
        );
        this.magnitudes = pair('crippler_wave_magnitudes', d.waveMagnitudes).map(
            (x) => x * scrollScale,
        );
        this.maxTwist = cfg.number('crippler_max_twist_angle', d.maxTwist) * degToRad;
        this.twistFreq =
            cfg.number('crippler_twist_frequency', d.twistFreq) * cyclesPerBarToRadiansPerTick;
        this.view = world.find('crippler.view');
        this.shadow = world.find('crippler shadow.view');
        this.particles = world.find<ParticleSysNode>('crippler.part');
        this.emitRate = this.particles?.emitRate.slice() ?? new Float32Array(2);
        for (const v of [this.view, this.shadow]) {
            if (v?.trans != null) {
                v.trans.parent = null;
            }
        }
        if (this.view !== null) {
            this.view.anims = this.view.anims.filter((a) => a !== this.particles);
            this.view.draws = this.view.draws.filter((d) => d !== this.particles);
        }
        const p = this.particles?.data;
        if (p !== undefined) {
            const arrays = [p.size, p.speed, p.posLow, p.posHigh, p.bubbleSize];
            let base = particleBase.get(p);
            if (base === undefined) {
                base = arrays.map((a) => a.slice());
                particleBase.set(p, base);
            }
            const unscaled = base;
            arrays.forEach((a, i) => a.set(unscaled[i].map((x) => x * scrollScale)));
        }
        if (this.particles !== null) {
            this.particles.live = [];
        }
    }

    /** Whether no crippler is flying or rippling. */
    public get idle(): boolean {
        return this.state === CripState.Idle;
    }

    /**
     * Launches a crippler at the victim, ending one already under way.
     *
     * @param geom Tunnel geometry.
     * @param ms Song time of the launch in milliseconds.
     * @param tick Song tick of the launch.
     */
    public start(geom: TnlGeom, ms: number, tick: number): void {
        if (this.state !== CripState.Idle) {
            this.stop(geom, true);
        }
        this.state = CripState.Fly;
        this.flyTick = tick;
        this.height = this.flight.startHeight;
        this.heightVel = this.flight.startHeightVel;
        this.startMs = ms;
    }

    /**
     * Ends the crippler.
     *
     * @param geom Tunnel geometry, or null when there is none to restore.
     * @param restore True to restore a rippled track.
     */
    public stop(geom: TnlGeom | null, restore: boolean): void {
        if (this.state === CripState.Wave && restore && geom !== null) {
            for (const bar of geom.ringRange()) {
                geom.restoreSections(this.waveTrack, bar);
            }
        }
        this.state = CripState.Idle;
    }

    /**
     * Moves the crippler or its ripple on.
     *
     * @param geom Tunnel geometry the ripple bends.
     * @param victim Player state the crippler aims at.
     * @param ms Song time in milliseconds.
     * @param tick Song tick.
     * @param dtMs Milliseconds since the last call.
     * @returns The camera kick of an impact this frame, or 0.
     */
    public update(
        geom: TnlGeom,
        victim: CripplerVictim,
        ms: number,
        tick: number,
        dtMs: number,
    ): number {
        if (this.state === CripState.Fly) {
            return this.fly(geom, victim, ms, tick, dtMs);
        }
        if (this.state === CripState.Wave) {
            this.wave(geom, victim, ms);
        }
        return 0;
    }

    private fly(
        geom: TnlGeom,
        victim: CripplerVictim,
        ms: number,
        tick: number,
        dtMs: number,
    ): number {
        const f = this.flight;
        const rise = f.heightAccel * dtMs;
        const climb = this.heightVel * dtMs;
        this.flyTick = (ms - this.startMs) * f.tickVel + tick;
        this.heightVel += rise;
        this.height += climb;
        const m = geom.blendCell(true, victim.position, this.flyTick, trackCenter);
        for (let i = 0; i < 9; i++) {
            m[i] *= this.scrollScale;
        }
        this.shadowXfm.set(m);
        for (let c = 0; c < 3; c++) {
            m[9 + c] += m[6 + c] * this.height;
        }
        this.xfm.set(m);
        if (ms - this.startMs < f.flyTime) {
            return 0;
        }
        this.state = CripState.Wave;
        this.waveTick = this.flyTick;
        this.startMs += f.flyTime;
        this.waveTrack = victim.track;
        return f.impactJiggle;
    }

    private wave(geom: TnlGeom, victim: CripplerVictim, ms: number): void {
        const elapsed = ms - this.startMs;
        const phaseA = elapsed * this.timeFreqs[0];
        const phaseB = elapsed * this.timeFreqs[1];
        const reach = phaseA / this.spatialFreqs[0];
        const life = 1 - elapsed / this.waveTime;
        if (life <= 0) {
            this.stop(geom, false);
            return;
        }
        const track = victim.track;
        const bend = (s: Section, base: Section, sectionTick: number) => {
            const distance = Math.abs(this.waveTick - sectionTick);
            if (0 < distance - reach) {
                return;
            }
            const waveA = Math.sin(phaseA - this.spatialFreqs[0] * distance);
            const waveB = Math.sin(phaseB - this.spatialFreqs[1] * distance);
            const lift = life * (this.magnitudes[0] * waveA + this.magnitudes[1] * waveB);
            const angle = life * this.maxTwist * Math.sin(sectionTick * this.twistFreq);
            const c = Math.cos(angle);
            const sn = Math.sin(angle);
            for (let k = 0; k < 3; k++) {
                s.xfm[9 + k] = base.xfm[9 + k] + base.xfm[6 + k] * lift;
            }
            twistRows(s.xfm, base.xfm, c, sn);
            twistRows(s.cell, base.cell, c, sn);
        };
        for (const bar of geom.ringRange().reverse()) {
            if (!victim.idle || track !== this.waveTrack) {
                geom.restoreSections(this.waveTrack, bar);
            }
            if (victim.idle) {
                geom.bendSections(track, bar, bend);
            }
        }
        this.waveTrack = track;
    }

    private place(node: Node | null, xfm: Matrix43, frame: number | null, ctx: DrawContext): void {
        if (node?.trans == null) {
            return;
        }
        if (frame !== null) {
            node.setFrame(frame);
        }
        node.trans.local.set(xfm);
        node.updateWorld(null);
        node.draw(ctx);
    }

    /**
     * Draws the crippler, its shadow, the flash of its impact, and its particles.
     *
     * @param ctx Draw list for the frame.
     * @param ms Song time in milliseconds.
     */
    public draw(ctx: DrawContext, ms: number): void {
        const elapsed = ms - this.startMs;
        if (this.state === CripState.Fly) {
            this.place(this.shadow, this.shadowXfm, null, ctx);
            this.place(this.view, this.xfm, elapsed, ctx);
        } else if (this.state === CripState.Wave && elapsed <= this.flight.fadeTime) {
            this.place(this.view, this.xfm, elapsed + this.flight.flyTime, ctx);
        }
        this.particles?.emitRate.set(this.state === CripState.Fly ? this.emitRate : [0, 0]);
        this.particles?.setFrame(ms);
        this.particles?.draw(ctx);
    }
}
