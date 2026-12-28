import { mul43, TransNode } from './anim.js';
import { ActivatorDisplay, GemView, PanelView, PlayMap, PlayRules, PointerKind } from './gems.js';
import { Song, ticksPerBar } from './midi.js';
import * as Rnd from './rnd.js';
import {
    DrawContext,
    Geometry,
    LineNode,
    MeshNode,
    Node,
    Particle,
    ParticleSysNode,
    World,
    randomUnit,
} from './scene.js';
import { TunnelNode } from './tunnel.js';
import type { AttractPlayer } from './freestyle.js';

/** The kind of a score track, as the song's MIDI file marks it. */
export type TrackKind = 'catch' | 'axe' | 'scratch' | 'vocal';

/** The rules a song's level script gives its tracks. */
export interface TrackRules {
    /** The kind of each score track. */
    trackKinds?: string[];
    /** The tracks each track needs captured before it opens. */
    enableCriteria?: number[][];
    /** Per track, groups of sections that a capture takes together. */
    linkedSections?: number[][][];
}

/** The game's scoring tables, per gem difficulty where they vary. */
export interface Scoring {
    /**
     * Points a gem adds by its place in the bar, in order: on the bar, the half, the beat, the
     * eighth, the sixteenth, and elsewhere.
     */
    pointsPerPeriod: number[];
    /** The bar point totals at which each bar score starts. */
    scoreBoundaries: number[];
    /** Juice a capture gives. */
    catchPoints: number[];
    /** Juice a game starts with. */
    initialPoints: number[];
    /** The juice ceiling. */
    maxPoints: number[];
}

/** What the player does, for the HUD to show. */
export interface SoloEvents {
    /**
     * The player moved onto a track.
     *
     * @param track Track index.
     */
    trackSelected(track: number): void;
    /**
     * The player caught the first gem of the bars the seeker highlights.
     *
     * @param points Points the phrase is worth, or 0 for none.
     * @param multiplier Current score multiplier.
     */
    beginPhrase(points: number, multiplier: number): void;
    /**
     * The player caught a gem of the phrase.
     *
     * @param caught Gems caught in the phrase before this gem.
     * @param total Gems in the phrase.
     */
    caught(caught: number, total: number): void;
    /**
     * The player captured a phrase.
     *
     * @param score Points the phrase earned.
     */
    captured(score: number): void;
    /**
     * The multiplier fell back.
     *
     * @param multiplier New score multiplier.
     */
    multiplier(multiplier: number): void;
    /**
     * The score changed.
     *
     * @param score New total score.
     */
    score(score: number): void;
    /**
     * The juice changed.
     *
     * @param fraction Juice as a fraction of its ceiling, from 0 to 1.
     */
    juice(fraction: number): void;
    /** The player arrived at the song end and won. */
    won(): void;
    /**
     * The player captured a power bar and took its powerup.
     *
     * @param kind Powerup taken.
     */
    powerupCaught(kind: Powerup): void;
    /**
     * The player used the stored powerup.
     *
     * @param kind Powerup used.
     */
    powerupDeployed(kind: Powerup): void;
}

/** The powerups a solo game deals. */
export const enum Powerup {
    /** No powerup. */
    None = -1,
    /** Catches the next four bars of a track. */
    Autocatcher = 3,
    /** Doubles the score for eight bars. */
    Multiplier = 12,
}

const periodDivisors = [1920, 960, 480, 240, 120, 1];
const multiplierStart = 1;
const multiplierCapExceeded = 4;
const multiplierMaximum = 3;
const multiplierDecayBars = 2;
const barJuiceCost = 1;

const seekerBars = 2;
const scanBars = 32;
const panelLeadFraction = 0.25;
const exportBars = 6;
const nearGemFrames = 100;
const panelAnimFrames = 480;
const panelAlpha = 0.5;
const laneMats = 4;
const freestyleFireLead = 1200;
const freestyleFrames = 11520;
const fireFrameScale = 4;
const flashCount = 30;
const flashShrink = 0.1;
const seekerFadeIn = 0.2;
const neverEnabled = -1;
const gemLaneScale = 0.315;
const gemLaneBase = 0.185;
const sabreFillerSpacing = 60;
const sabreTangentScale = 0.96;
const sabreRevealPerFrame = 0.04;
const sabreAmplitudeDecay = 0.02;
const sabreGlowDecay = 0.02;
const sabreGlowScale = 0.4;
const sabreStrengthPerStep = 0.05;
const sabreAmplitudeOverStrength = 0.33;
const sabreGlowStep = 0.1;
const sabreAmplitudeScale = 0.4;
const sabreFrequencyScale = 0.1;
const sabreFrequencyBase = 0.1;
const sabreWobbleFlip = -0.9;
const snakeCount = 4;
const snakePoints = 16;
const snakeWidth = 0.2;
const snakeHeadSpeed = 4;
const snakePointSpacing = 100;
const snakeGlowDecay = 0.15;
const snakePulseChance = 0.2;
const snakePulseEdge = 0.5;
const snakePulseCentre = 1;
const snakeSwingHalfPeriod = 960;
const snakeTangentSwing = 0.2;
const snakeTangentBase = 0.75;
const snakeShade = 0.3;
const snakeFoldAngle = Math.PI / 2;
const powerbarFirstLow = 0;
const powerbarFirstHigh = 10;
const powerbarGapLow = 8;
const powerbarGapHigh = 16;
const powerbarEvenOdds = 0.5;
const autocatchBars = 4;
const bonusMultiplier = 2;
const bonusBars = 8;
const autocatchColor = [0, 0, 1, 1];

const playerColor = [0, 1, 0, 1];
const freestyleColor = [0, 0, 1, 1];
const whiteColor = [1, 1, 1, 1];
const nullDivider = [0, 0, 0.25, 1];
const playerDivider = [0, 0.5, 0, 1];

const kindPanels: { [k: string]: string } = {
    axe: 'panel axe mat',
    scratch: 'panel scratch mat',
    vocal: 'panel vox mat',
};
const kindPointers: { [k: string]: PointerKind } = {
    axe: PointerKind.Axe,
    scratch: PointerKind.Scratch,
    vocal: PointerKind.Vocal,
};

interface BarGem {
    frame: number;
    gem: number;
}

interface Window {
    track: number;
    first: number;
    end: number;
    lastFrame: number;
}

class FireFX {
    private active = false;
    private reference: number | null = null;
    private start = 0;
    private end = 0;
    private emitters: { ps: ParticleSysNode; rate: number[]; force: number[] }[] = [];

    constructor(
        private view: Node,
        systems: ParticleSysNode[],
        /** The kind of fire. */
        public index: number,
        private tunnel: TunnelNode,
    ) {
        for (const ps of systems) {
            ps.showing = true;
            this.emitters.push({
                ps,
                rate: Array.from(ps.emitRate),
                force: Array.from(ps.data.force),
            });
            ps.emitRate.fill(0);
            ps.live = [];
        }
    }

    public get busy(): boolean {
        return this.active;
    }

    public begin(
        pathStart: number,
        track: number,
        colors: ArrayLike<number>[],
        pathEnd: number,
    ): void {
        this.reference = null;
        this.start = pathStart;
        this.end = pathEnd;
        const a = (-track * 2 * Math.PI) / 8;
        const c = Math.cos(a);
        const s = Math.sin(a);
        const basis = [c, 0, -s, 0, 1, 0, s, 0, c];
        const path = this.tunnel.pathXfm(pathStart);
        const rows = [0, 1, 2].map((r) =>
            [0, 1, 2].map(
                (k) =>
                    basis[r * 3] * path[k] +
                    basis[r * 3 + 1] * path[3 + k] +
                    basis[r * 3 + 2] * path[6 + k],
            ),
        );
        this.emitters.forEach((e, i) => {
            const color = colors[Math.min(i, colors.length - 1)];
            e.ps.startColorLow.set(whiteColor);
            e.ps.startColorHigh.set([color[0], color[1], color[2], 1]);
            e.ps.endColorLow.set([color[0], color[1], color[2], 0]);
            e.ps.endColorHigh.set([color[0], color[1], color[2], 0]);
            e.ps.trans?.local.set(basis, 0);
            const f = e.force;
            for (let k = 0; k < 3; k++) {
                e.ps.data.force[k] = f[0] * rows[0][k] + f[1] * rows[1][k] + f[2] * rows[2][k];
            }
            e.ps.live = [];
            e.ps.emitRate.set(e.rate);
        });
        this.active = true;
    }

    public stop(): void {
        for (const e of this.emitters) {
            e.ps.emitRate.fill(0);
            e.ps.live = [];
        }
        this.active = false;
    }

    public setFrame(frame: number, viewFrame: number): void {
        if (this.reference === null) {
            this.reference = frame;
        }
        if (this.active) {
            const pathFrame = this.start + (frame - this.reference) * fireFrameScale;
            this.view.trans?.local.set(this.tunnel.pathXfm(pathFrame));
            if (this.end < pathFrame) {
                for (const e of this.emitters) {
                    e.ps.emitRate.fill(0);
                }
                this.active = false;
            }
        }
        this.view.updateWorld(null);
        this.view.setFrame(viewFrame);
    }
}

/**
 * Finds a point across a track at a tunnel frame.
 *
 * @param tunnel Tunnel that supplies the cross-section and path.
 * @param ring Track index; it wraps around the track count.
 * @param frame Path frame in song ticks.
 * @param blend Position across the track from 0 to 1.
 * @param tangentScale Scale applied to the cross-section point before the path transform.
 * @returns New world position as `[x, y, z]`.
 */
export function projectSection(
    tunnel: TunnelNode,
    ring: number,
    frame: number,
    blend: number,
    tangentScale: number,
): Float32Array {
    const N = tunnel.data.ringCount;
    const r = tunnel.rings;
    const a = r[ring % N];
    const b = r[(ring + 1) % N];
    const local = Float32Array.from([
        ...a.X,
        ...a.Y,
        ...a.Z,
        ...[0, 1, 2].map((c) => (a.T[c] * (1 - blend) + b.T[c] * blend) * tangentScale),
    ]);
    mul43(local, local, tunnel.pathXfm(frame));
    return local.slice(9, 12);
}

class Snake extends Node {
    private start: number | null = null;
    private end = 0;
    private ring = 0;
    private color: ArrayLike<number> = whiteColor;
    private phase = 0;
    private amplitude = 0;
    private lastFrame: number | null = null;
    private glow = new Array<number>(snakePoints).fill(0);
    private pointFrames = new Array<number>(snakePoints).fill(0);
    private line: LineNode | null = null;
    private head: MeshNode | null = null;
    private steps = 0;

    constructor(
        world: World,
        private tunnel: TunnelNode,
        template: Rnd.Line | null,
        index: number,
    ) {
        super(world, {
            className: 'View',
            name: `[snake ${index}]`,
            anim: null,
            trans: null,
            draw: null,
        });
        if (template === null) {
            return;
        }
        const data: Rnd.Line = {
            ...template,
            name: `snake ${index}`,
            mat: 'snake.mat',
            width: snakeWidth,
            hasCaps: true,
            linePairs: false,
            foldAngle: snakeFoldAngle,
            points: Array.from({ length: snakePoints }, () => ({
                pos: new Float32Array(3),
                color: Float32Array.from(whiteColor),
            })),
        };
        this.line = new LineNode(world, data);
        this.line.trans = new TransNode(data.name, data.trans);
        this.line.mat = world.mat(data.mat);
        const head = world.find<MeshNode>('snake head.mesh');
        if (head !== null && head.data.trans !== null) {
            this.head = new MeshNode(world, head.data);
            this.head.geometry = head.geometry;
            this.head.mat = head.mat;
            this.head.trans = new TransNode(`snake head ${index}`, head.data.trans);
        }
    }

    public get idle(): boolean {
        return this.start === null;
    }

    public begin(
        frame: number,
        ring: number,
        color: ArrayLike<number>,
        phase: number,
        amplitude: number,
    ): void {
        this.start = frame;
        this.end = frame + freestyleFrames;
        this.ring = ring;
        this.color = color;
        this.phase = phase;
        this.amplitude = amplitude;
        this.lastFrame = null;
        this.pointFrames.fill(Number.NaN);
        this.glow.fill(0);
    }

    public stop(): void {
        this.start = null;
    }

    private setPointFrame(frame: number, index: number): void {
        const points = this.line!.data.points;
        if (this.pointFrames[index] === frame) {
            return;
        }
        const same = this.pointFrames.indexOf(frame);
        if (same >= 0) {
            points[index].pos = points[same].pos;
        } else {
            const swing = (frame * Math.PI) / snakeSwingHalfPeriod;
            const blend = Math.sin(this.phase + swing) * 0.5 + 0.5;
            const tangent =
                this.amplitude * snakeTangentSwing * Math.cos(this.phase + swing) +
                snakeTangentBase;
            points[index].pos = projectSection(this.tunnel, this.ring, frame, blend, tangent);
        }
        this.pointFrames[index] = frame;
    }

    public update(frame: number, updates: number): void {
        if (this.start === null || this.line === null || this.lastFrame === frame) {
            return;
        }
        this.lastFrame = frame;
        const headFrame = Math.trunc((frame - this.start) * snakeHeadSpeed + this.start);
        if (this.end < headFrame) {
            this.start = null;
            return;
        }
        this.steps += updates;
        const pulses = Math.floor(this.steps);
        this.steps -= pulses;
        const points = this.line.data.points;
        let f = (Math.trunc(headFrame / snakePointSpacing) - (snakePoints - 1)) * snakePointSpacing;
        for (let i = snakePoints - 1; i >= 0; i--, f += snakePointSpacing) {
            this.setPointFrame(f, i);
            const g = Math.max(this.glow[i], 0);
            points[i].color = Float32Array.of(
                Math.min(g + this.color[0], 1),
                Math.min(g + this.color[1], 1),
                Math.min(g + this.color[2], 1),
                1,
            );
            this.glow[i] = Math.max(g - snakeGlowDecay * pulses, 0);
        }
        if (this.head?.trans) {
            this.head.trans.local.set(points[0].pos, 9);
        }
        for (let k = 0; k < pulses; k++) {
            if (randomUnit() >= snakePulseChance) {
                continue;
            }
            const n = Math.floor(randomUnit() * (snakePoints - 3));
            this.glow[n] += snakePulseEdge;
            this.glow[n + 1] += snakePulseCentre;
            this.glow[n + 2] += snakePulseCentre;
            this.glow[n + 3] += snakePulseEdge;
        }
    }

    public override drawShowing(ctx: DrawContext): boolean {
        if (this.start === null) {
            return true;
        }
        this.line?.draw(ctx);
        this.head?.updateWorld(null);
        this.head?.draw(ctx);
        return true;
    }
}

interface SabrePoint {
    pos: Float32Array;
    frame: number;
    lane: number;
    gem: boolean;
}

class SabreTrail extends Node {
    private template: Rnd.Line | null;
    private glow: ParticleSysNode | null;
    private points: SabrePoint[] = [];
    private line: LineNode | null = null;
    private revealed = 0;
    private key = '';
    private track = 0;
    private firstBar = 0;
    private start: number | null = null;
    private amplitude = 0;
    private strength = 0;
    private pulseFrame = 0;
    private phase = 0;
    private glowFloor = 0;
    private glowSize = 0;
    private steps = 0;

    constructor(
        world: World,
        private tunnel: TunnelNode,
        colorLetter: string,
    ) {
        super(world, {
            className: 'View',
            name: `[sabre ${colorLetter}]`,
            anim: null,
            trans: null,
            draw: null,
        });
        this.template = world.manager.find<Rnd.Line>(`sabre_${colorLetter}.str`, 'Line');
        this.glow = world.find<ParticleSysNode>('gem_glow0.ps');
    }

    private project(frame: number, lane: number): Float32Array {
        return projectSection(this.tunnel, this.track, frame, lane, sabreTangentScale);
    }

    private addPoint(frame: number, lane: number, gem: boolean): void {
        this.points.push({ pos: this.project(frame, lane), frame, lane, gem });
    }

    public clear(): void {
        this.points = [];
        this.line = null;
        this.revealed = 0;
        this.amplitude = 0;
        this.key = '';
        if (this.glow !== null) {
            this.glow.live = [];
        }
    }

    public build(track: number, firstBar: number, gems: { frame: number; gem: number }[]): void {
        const key = `${track}:${firstBar}`;
        if (key === this.key) {
            return;
        }
        this.clear();
        this.key = key;
        this.track = track;
        this.firstBar = firstBar;
        this.strength = this.glowSize = this.glowFloor = 0;
        for (const g of gems) {
            const lane = g.gem * gemLaneScale + gemLaneBase;
            const last = this.points[this.points.length - 1];
            if (last !== undefined) {
                const slope = (lane - last.lane) / (g.frame - last.frame);
                const intercept = last.lane - slope * last.frame;
                for (
                    let f = last.frame + sabreFillerSpacing;
                    f < g.frame;
                    f += sabreFillerSpacing
                ) {
                    this.addPoint(f, slope * f + intercept, false);
                }
            }
            this.addPoint(g.frame, lane, true);
        }
        if (this.glow !== null) {
            this.glow.live = this.points
                .filter((p) => p.gem)
                .map((p) => ({
                    birth: Number.NEGATIVE_INFINITY,
                    death: Infinity,
                    pos: p.pos.slice(),
                    prevPos: p.pos.slice(),
                    vel: new Float32Array(3),
                    col: Float32Array.of(1, 1, 1, 1),
                    colVel: new Float32Array(4),
                    size: 0,
                    bubbleFreq: 0,
                    bubblePhase: 0,
                    bubbleSize: new Float32Array(3),
                }));
        }
        this.start = null;
    }

    public pulse(frame: number, caught: number): void {
        if (this.points.length < 2 || frame < this.firstBar * ticksPerBar) {
            return;
        }
        this.pulseFrame = frame;
        this.strength = Math.min(Math.max(caught * sabreStrengthPerStep, 0), 1);
        this.amplitude = Math.min(this.strength + sabreAmplitudeOverStrength, 1);
        this.glowFloor = this.strength + sabreGlowStep;
        this.glowSize = this.glowFloor + sabreGlowStep;
    }

    public update(frame: number, updates: number): void {
        if (this.points.length < 2) {
            return;
        }
        this.start ??= frame;
        const visible = Math.min(
            this.points.length,
            Math.floor((frame - this.start) * sabreRevealPerFrame),
        );
        const grew = visible > this.revealed;
        this.revealed = Math.max(this.revealed, visible);
        this.steps += updates;
        let wobbled = false;
        for (; this.steps >= 1; this.steps--) {
            if (this.amplitude !== 0) {
                this.amplitude = Math.max(this.amplitude - sabreAmplitudeDecay, 0);
                const frequency =
                    (this.strength * sabreFrequencyScale + sabreFrequencyBase) * 2 * Math.PI;
                let offset =
                    this.amplitude * sabreAmplitudeScale * Math.sin(frequency * this.phase);
                for (let i = 0; i < this.revealed; i++) {
                    const p = this.points[i];
                    if (this.pulseFrame <= p.frame && !p.gem) {
                        offset *= sabreWobbleFlip;
                        p.pos = this.project(p.frame, p.lane + offset);
                    }
                }
                wobbled = true;
            }
            this.phase += 1;
            for (const p of this.glow?.live ?? []) {
                p.size = this.glowSize * sabreGlowScale;
            }
            this.glowSize = Math.max(this.glowSize - sabreGlowDecay, this.glowFloor);
        }
        if (this.template === null || (!grew && !wobbled && this.line !== null)) {
            return;
        }
        const data: Rnd.Line = {
            ...this.template,
            points: this.points
                .slice(0, this.revealed)
                .map((p) => ({ pos: p.pos, color: Float32Array.of(1, 1, 1, 1) })),
        };
        if (grew || this.line === null) {
            this.line = new LineNode(this.world, data);
            this.line.trans = new TransNode(data.name, data.trans);
            this.line.mat = this.world.mat(data.mat);
        } else {
            this.line.data.points = data.points;
        }
    }

    public override drawShowing(ctx: DrawContext): boolean {
        this.line?.draw(ctx);
        return true;
    }
}

class SeekStrip extends Node {
    private sections: Geometry[] = [];
    private range: { first: number; count: number; track: number } | null = null;
    private alpha = 0;

    constructor(
        world: World,
        private tunnel: TunnelNode,
    ) {
        super(world, {
            className: 'View',
            name: '[seek strip]',
            anim: null,
            trans: null,
            draw: null,
        });
    }

    public setRange(track: number, first: number, count: number): void {
        if (this.range?.track !== track || this.range.first !== first) {
            this.alpha = 0;
        }
        this.range = { track, first, count };
    }

    public clear(): void {
        this.range = null;
    }

    public update(): void {
        this.alpha = Math.min(1, this.alpha + seekerFadeIn);
    }

    public override drawShowing(ctx: DrawContext): boolean {
        const r = this.range;
        const t = this.tunnel;
        const N = t.data.ringCount;
        if (r === null) {
            return true;
        }
        const mat = this.world.mat('seeker.mat');
        for (let i = 0; i < r.count; i++) {
            const bar = r.first + i;
            if (bar < t.windowStart || bar >= t.windowStart + t.data.sliceCount) {
                continue;
            }
            const cell = t.cells[(bar % t.data.sliceCount) * N + r.track];
            const g = (this.sections[i] ??= new Geometry(
                cell.verts.slice(),
                cell.faces,
                cell.edges,
            ));
            g.verts.set(cell.verts);
            const vf = Rnd.meshVertexFloats;
            const rows = g.verts.length / vf / 2;
            for (let v = 0; v < rows * 2; v++) {
                g.verts.set(
                    [playerColor[0], playerColor[1], playerColor[2], this.alpha],
                    v * vf + 6,
                );
                g.verts.set([v < rows ? 0 : 1, 0.5], v * vf + 10);
            }
            if (i === 0) {
                for (const v of [rows - 1, 2 * rows - 1]) {
                    g.verts[v * vf + 11] = 0;
                }
            }
            if (i === r.count - 1) {
                for (const v of [0, rows]) {
                    g.verts[v * vf + 11] = 1;
                }
            }
            g.version++;
            ctx.commands.push({
                kind: 'mesh',
                geometry: g,
                lod: 0,
                xfm: Float32Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0),
                mat,
                zMode: Rnd.ZMode.ZRead,
                zFunc: 2,
                sphere: new Float32Array(4),
                multiMesh: false,
                cam: ctx.cam,
                env: ctx.env,
            });
        }
        return true;
    }
}

/**
 * A solo game that plays itself. The player takes the open track whose next free bars come first,
 * catches every gem there, and captures the section, while the tube shows what the game shows.
 */
export class SoloGame implements PlayRules {
    private kinds: TrackKind[];
    private criteria: number[][];
    private linked: number[][][];
    private gems: Map<number, BarGem[]>[] = [];
    private owned = new Map<string, number>();
    private caught = new Set<string>();
    private released: boolean[];
    private freeUntil: number[];
    private freeSince: number[];
    private freeEndBar = 0;
    private window: Window | null = null;
    private plannedBar = Number.NEGATIVE_INFINITY;
    private lastTick: number | null = null;
    private fires: FireFX[] = [];
    private snakes: Snake[] = [];
    private flashSystem: ParticleSysNode | null;
    private flashes: Particle[] = [];
    private strip: SeekStrip;
    private sabre: SabreTrail;
    private windowCaught = 0;
    private eraseAnim: Rnd.MeshAnim | null;
    private showAnim: Rnd.MeshAnim | null;
    /** The track the player is on. */
    public lane: number;
    /** The HUD to tell what the player does. */
    public events: SoloEvents | null = null;
    /** Attract recording freestyle input, replayed while the player is on a freestyle track. */
    public freestyle: AttractPlayer | null = null;
    private scoring: Scoring | null = null;
    private difficulty = 1;
    private score = 0;
    private juice = 0;
    private multiplier = 0;
    private runEndBar = -1;
    private lastCaughtBar = -1;
    private lastBar = Number.NEGATIVE_INFINITY;
    private won = false;
    private powerbars = new Map<string, Powerup>();
    private held = Powerup.None;
    private bonusEndBar = -1;
    private deployBar = Number.NEGATIVE_INFINITY;

    constructor(
        private world: World,
        private tunnel: TunnelNode,
        song: Song,
        private playMap: PlayMap,
        rules: TrackRules,
        private activator: ActivatorDisplay | null,
        lane: number,
        private setLane: (lane: number) => void,
    ) {
        const N = tunnel.data.ringCount;
        this.kinds = Array.from(
            { length: N },
            (_, i) => (rules.trackKinds?.[i] ?? 'catch') as TrackKind,
        );
        this.criteria = Array.from({ length: N }, (_, i) =>
            this.kinds[i] === 'catch' ? (rules.enableCriteria?.[i] ?? []) : [neverEnabled],
        );
        this.linked = rules.linkedSections ?? [];
        this.released = new Array(N).fill(false);
        this.freeUntil = new Array(N).fill(Number.NEGATIVE_INFINITY);
        this.freeSince = new Array(N).fill(0);
        this.lane = lane;
        for (let i = 0; i < N; i++) {
            this.gems.push(new Map());
        }
        this.flashSystem = world.find<ParticleSysNode>('gem_flash.ps');
        this.eraseAnim = world.manager.find<Rnd.MeshAnim>('panel erase.msnm', 'MeshAnim');
        this.showAnim = world.manager.find<Rnd.MeshAnim>('panel show.msnm', 'MeshAnim');
        this.strip = new SeekStrip(world, tunnel);
        const transparent = world.find('tnl transparent');
        this.sabre = new SabreTrail(world, tunnel, 'g');
        if (transparent !== null && !transparent.draws.some((d) => d.name === this.strip.name)) {
            transparent.draws.unshift(this.strip);
        }
        if (transparent !== null) {
            transparent.draws = transparent.draws.map((d) =>
                d.name === 'sabre_g.str' ? this.sabre : d,
            );
        }
        const lineTemplate = world.manager.find<Rnd.Line>('sabre_g.str', 'Line');
        for (let i = 0; i < snakeCount; i++) {
            this.snakes.push(new Snake(world, tunnel, lineTemplate, i));
        }
        if (transparent !== null) {
            transparent.draws = transparent.draws
                .filter((d) => !(d instanceof Snake))
                .concat(this.snakes);
        }
        for (const [name, index] of [
            ['fire0', -1],
            ['fire1', -1],
            ['firefs0', -2],
            ['firefs1', -2],
        ] as const) {
            const view = world.find(`${name}.view`);
            const systems = [
                world.find<ParticleSysNode>(`${name}.ps`),
                world.find<ParticleSysNode>(`${name}a.ps`),
            ].filter((p): p is ParticleSysNode => p !== null);
            if (view !== null && systems.length > 0) {
                this.fires.push(new FireFX(view, systems, index, tunnel));
            }
        }
        this.setDifficultyGems(song, 1);
    }

    /**
     * Uses the game's scoring tables.
     *
     * @param scoring Scoring tables, or null for none.
     */
    public setScoring(scoring: Scoring | null): void {
        this.scoring = scoring;
    }

    /**
     * Uses the gems of a difficulty.
     *
     * @param song Song whose gem spans are read.
     * @param difficulty Difficulty index into each track's spans.
     */
    public setDifficultyGems(song: Song, difficulty: number): void {
        this.difficulty = difficulty;
        for (const m of this.gems) {
            m.clear();
        }
        for (const t of song.tracks) {
            const byBar = this.gems[t.scoreTrack];
            if (byBar === undefined) {
                continue;
            }
            for (const g of t.spans[difficulty]) {
                const bar = Math.floor(g.tick / ticksPerBar);
                let list = byBar.get(bar);
                if (list === undefined) {
                    byBar.set(bar, (list = []));
                }
                list.push({ frame: g.tick - bar * ticksPerBar, gem: g.gem });
            }
        }
    }

    /** Starts over with every track free, as a song played again. */
    public reset(): void {
        this.owned.clear();
        this.caught.clear();
        this.released.fill(false);
        this.freeUntil.fill(Number.NEGATIVE_INFINITY);
        this.freeEndBar = 0;
        this.window = null;
        this.plannedBar = Number.NEGATIVE_INFINITY;
        this.lastTick = null;
        this.strip.clear();
        this.sabre.clear();
        for (const f of this.fires) {
            f.stop();
        }
        for (const n of this.snakes) {
            n.stop();
        }
        this.flashes = [];
        if (this.flashSystem !== null) {
            this.flashSystem.live = [];
        }
        this.activator?.setKind(PointerKind.Catch);
        this.score = 0;
        this.multiplier = 0;
        this.runEndBar = this.lastCaughtBar = -1;
        this.lastBar = Number.NEGATIVE_INFINITY;
        this.won = false;
        this.held = Powerup.None;
        this.bonusEndBar = -1;
        this.deployBar = Number.NEGATIVE_INFINITY;
        this.dealPowerbars();
        this.freestyle?.reset();
        this.juice = this.scoring?.initialPoints[this.difficulty] ?? 0;
        this.events?.score(0);
        this.events?.juice(this.juiceFraction());
        this.events?.multiplier(1);
        this.events?.trackSelected(this.lane);
    }

    private dealPowerbars(): void {
        const randomInt = (lo: number, hi: number) => lo + Math.floor(randomUnit() * (hi - lo));
        this.powerbars.clear();
        const bars = this.playMap.midiLength;
        for (let track = 0; track < this.kinds.length; track++) {
            if (this.kinds[track] !== 'catch') {
                continue;
            }
            for (
                let bar = randomInt(powerbarFirstLow, powerbarFirstHigh);
                bar < bars;
                bar += randomInt(powerbarGapLow, powerbarGapHigh)
            ) {
                if (
                    (this.gems[track].get(bar)?.length ?? 0) === 0 ||
                    this.playMap.isSectionStart(bar + 1)
                ) {
                    continue;
                }
                this.powerbars.set(
                    `${track}:${bar}`,
                    randomUnit() < powerbarEvenOdds ? Powerup.Autocatcher : Powerup.Multiplier,
                );
            }
        }
    }

    private powerbarAt(track: number, songBar: number): Powerup {
        return songBar < 0
            ? Powerup.None
            : (this.powerbars.get(`${track}:${this.playMap.mapBar(songBar)}`) ?? Powerup.None);
    }

    private juiceFraction(): number {
        const max = this.scoring?.maxPoints[this.difficulty] ?? 0;
        return max > 0 ? this.juice / max : 0;
    }

    private addJuice(amount: number): void {
        const max = this.scoring?.maxPoints[this.difficulty] ?? 0;
        const juice = Math.max(0, Math.min(this.juice + amount, max));
        if (juice !== this.juice) {
            this.juice = juice;
            this.events?.juice(this.juiceFraction());
        }
    }

    private barPoints(track: number, songBar: number): number {
        const s = this.scoring;
        if (s === null) {
            return 0;
        }
        let total = 0;
        for (const g of this.barGems(track, songBar)) {
            const k = periodDivisors.findIndex((d) => g.frame % d === 0);
            total += s.pointsPerPeriod[k] ?? 0;
        }
        return s.scoreBoundaries.filter((b) => b <= total).length;
    }

    private multiplierAt(songBar: number): number {
        return (
            (this.runEndBar < songBar ? 1 : this.multiplier + 1) *
            (songBar < this.bonusEndBar ? bonusMultiplier : 1)
        );
    }

    private onBar(bar: number): void {
        if (this.won) {
            return;
        }
        if (this.held === Powerup.Multiplier && bar >= this.deployBar) {
            this.deploy(bar);
        }
        if (bar >= this.playMap.lengthBars) {
            this.won = true;
            for (let i = 0; i < this.kinds.length; i++) {
                if (this.kinds[i] === 'catch') {
                    continue;
                }
                this.freeUntil[i] = Infinity;
                this.freeSince[i] = bar * ticksPerBar;
            }
            this.plannedBar = Number.NEGATIVE_INFINITY;
            this.events?.multiplier(1);
            this.events?.won();
            return;
        }
        if (this.lastCaughtBar + multiplierDecayBars === bar) {
            this.multiplier = 0;
            this.events?.multiplier(1);
        }
        if (bar >= 0 && !this.freeTracksAfterCapture(bar, bar * ticksPerBar)) {
            this.addJuice(-barJuiceCost);
        }
    }

    /** Stops drawing the game's effects. */
    public hide(): void {
        this.reset();
        const transparent = this.world.find('tnl transparent');
        if (transparent !== null) {
            transparent.draws = transparent.draws
                .filter((d) => d !== this.strip && !(d instanceof Snake))
                .map((d) => (d === this.sabre ? (this.world.find('sabre_g.str') ?? d) : d));
        }
    }

    private ownedAt(track: number, songBar: number): number | undefined {
        return this.owned.get(`${track}:${this.playMap.mapBar(songBar)}`);
    }

    private enabled(track: number, songBar: number): boolean {
        if (this.kinds[track] !== 'catch') {
            return songBar < this.freeUntil[track];
        }
        if (this.released[track]) {
            return true;
        }
        return this.criteria[track].every(
            (r) => r !== neverEnabled && this.ownedAt(r, songBar) !== undefined,
        );
    }

    private isFree(track: number, songBar: number): boolean {
        return (
            songBar >= 0 &&
            this.kinds[track] === 'catch' &&
            this.enabled(track, songBar) &&
            this.ownedAt(track, songBar) === undefined
        );
    }

    private barGems(track: number, songBar: number): BarGem[] {
        return songBar < 0 ? [] : (this.gems[track].get(this.playMap.mapBar(songBar)) ?? []);
    }

    /**
     * Tests whether a track's bar is locked to the player.
     *
     * @param track Track index.
     * @param songBar Zero-based bar of the song as played.
     * @returns Whether the bar is locked.
     */
    public isLocked(track: number, songBar: number): boolean {
        return !this.isFree(track, songBar);
    }

    /**
     * Decides how a gem draws. Caught gems and gems in captured bars take the player's colour.
     *
     * @param track Track index.
     * @param songBar Zero-based bar of the song as played.
     * @param frame Song tick of the gem.
     * @param tick Current song tick.
     * @returns Gem appearance.
     */
    public gemView(track: number, songBar: number, frame: number, tick: number): GemView {
        if (this.kinds[track] !== 'catch' || !this.enabled(track, songBar)) {
            return GemView.Hidden;
        }
        if (this.caught.has(`${track}:${frame}`)) {
            return GemView.Player;
        }
        const at = this.ownedAt(track, songBar);
        if (at === undefined) {
            return GemView.Free;
        }
        if (frame >= at + exportBars * ticksPerBar) {
            return GemView.Effect;
        }
        if (tick < at + (frame - at) * panelLeadFraction) {
            return GemView.Free;
        }
        return frame - at > nearGemFrames ? GemView.Effect : GemView.Player;
    }

    /**
     * Decides how a panel draws. Open catch bars show lanes, captured bars are erased, and open
     * freestyle bars show their kind.
     *
     * @param track Track index.
     * @param songBar Zero-based bar of the song as played.
     * @param section MIDI section index the bar plays.
     * @param tick Current song tick.
     * @returns Panel appearance, or null while the panel is hidden or erased.
     */
    public panelView(
        track: number,
        songBar: number,
        section: number,
        tick: number,
    ): PanelView | null {
        if (!this.enabled(track, songBar)) {
            return null;
        }
        const kind = this.kinds[track];
        const start = (since: number) =>
            since + Math.max(0, songBar * ticksPerBar - since) * panelLeadFraction;
        if (kind !== 'catch') {
            const since = this.freeSince[track];
            const shown =
                songBar * ticksPerBar >= since + exportBars * ticksPerBar
                    ? Number.NEGATIVE_INFINITY
                    : start(since);
            if (tick < shown) {
                return null;
            }
            const animFrame = tick - shown;
            return {
                mat: kindPanels[kind],
                color: [1, 1, 1, panelAlpha],
                anim: animFrame < panelAnimFrames ? this.showAnim : null,
                animFrame,
                divider: nullDivider,
            };
        }
        const laneMatKind =
            this.powerbarAt(track, songBar) !== Powerup.None ? 'powerbar' : 'tunnel';
        const lane: PanelView = {
            mat: `${laneMatKind} mat${section % laneMats}`,
            color: whiteColor,
            anim: null,
            animFrame: 0,
            divider: nullDivider,
        };
        const at = this.ownedAt(track, songBar);
        if (at === undefined) {
            return lane;
        }
        const erase =
            songBar * ticksPerBar >= at + exportBars * ticksPerBar
                ? Number.NEGATIVE_INFINITY
                : start(at);
        if (tick < erase) {
            return lane;
        }
        if (tick < erase + panelAnimFrames) {
            return {
                ...lane,
                anim: this.eraseAnim,
                animFrame: tick - erase,
                divider: playerDivider,
            };
        }
        return null;
    }

    /**
     * Starts a white flash at a gem. Nothing starts while every flash is in use.
     *
     * @param pos World position of the gem.
     */
    public flash(pos: ArrayLike<number>): void {
        const ps = this.flashSystem;
        if (ps === null || this.flashes.length >= flashCount) {
            return;
        }
        const p: Particle = {
            birth: Number.NEGATIVE_INFINITY,
            death: Infinity,
            pos: Float32Array.from(pos),
            prevPos: Float32Array.from(pos),
            vel: new Float32Array(3),
            col: Float32Array.from(whiteColor),
            colVel: new Float32Array(4),
            size: 1,
            bubbleFreq: 0,
            bubblePhase: 0,
            bubbleSize: new Float32Array(3),
        };
        this.flashes.push(p);
    }

    private own(track: number, songBar: number, tick: number): void {
        const midi = this.playMap.mapBar(songBar);
        this.owned.set(`${track}:${midi}`, tick);
        const section = this.playMap.stepIndex(songBar);
        const offset = midi - this.playMap.sectionStart(section);
        for (const group of this.linked[track] ?? []) {
            if (!group.includes(section)) {
                continue;
            }
            for (const other of group) {
                if (other !== section && offset < this.playMap.sectionLength(other)) {
                    this.owned.set(`${track}:${this.playMap.sectionStart(other) + offset}`, tick);
                }
            }
        }
    }

    private capture(
        track: number,
        songBar: number,
        tick: number,
        colors: ArrayLike<number>[] = [playerColor, playerColor],
    ): void {
        const N = this.kinds.length;
        const first = this.playMap.stepStartBar(songBar);
        const end = this.playMap.followingStepBar(songBar);
        const before = Array.from({ length: N }, (_, i) => this.enabled(i, songBar));
        for (let b = first; b < end; b++) {
            this.own(track, b, tick);
        }
        for (let i = 0; i < N; i++) {
            if (this.kinds[i] === 'catch' && before[i] !== this.enabled(i, songBar)) {
                this.released[i] = true;
            }
        }
        this.startFire(-1, tick, track, colors, end * ticksPerBar);
        const w = this.window;
        if (w !== null) {
            let points = 0;
            for (let b = w.first; b < w.end; b++) {
                points += this.barPoints(track, b);
            }
            const score = points * this.multiplierAt(w.first);
            if (this.runEndBar < w.first) {
                this.multiplier = multiplierStart;
            } else {
                this.multiplier++;
            }
            if (this.multiplier === multiplierCapExceeded) {
                this.multiplier = multiplierMaximum;
            }
            this.runEndBar = w.end;
            this.lastCaughtBar = w.end - 1;
            this.events?.captured(score);
            if (score !== 0) {
                this.score += score;
                this.events?.score(this.score);
            }
            this.addJuice(this.scoring?.catchPoints[this.difficulty] ?? 0);
        }
        this.freeTracksAfterCapture(first, tick);
    }

    private freeTracksAfterCapture(bar: number, tick: number): boolean {
        const N = this.kinds.length;
        for (let i = 0; i < N; i++) {
            if (
                this.kinds[i] === 'catch' &&
                this.ownedAt(i, bar) === undefined &&
                this.barGems(i, bar).length > 0 &&
                this.enabled(i, bar)
            ) {
                return false;
            }
        }
        const next = this.playMap.followingStepBar(bar);
        if (this.freeEndBar >= next) {
            return true;
        }
        for (let i = 0; i < N; i++) {
            if (this.kinds[i] === 'catch') {
                continue;
            }
            this.freeUntil[i] = next;
            this.freeSince[i] = tick;
            this.startFire(
                -2,
                tick - freestyleFireLead,
                i,
                [freestyleColor],
                tick + freestyleFrames - freestyleFireLead,
            );
            this.startSnake(tick, i, [snakeShade, snakeShade, 1, 1], 0, 1);
            this.startSnake(tick, i, [snakeShade, 1, snakeShade, 1], Math.PI, -1);
        }
        this.freeEndBar = next;
        return true;
    }

    private startSnake(
        frame: number,
        track: number,
        color: ArrayLike<number>,
        phase: number,
        amplitude: number,
    ): void {
        this.snakes.find((n) => n.idle)?.begin(frame, track, color, phase, amplitude);
    }

    private startFire(
        index: number,
        pathStart: number,
        track: number,
        colors: ArrayLike<number>[],
        pathEnd: number,
    ): void {
        this.fires
            .find((f) => f.index === index && !f.busy)
            ?.begin(pathStart, track, colors, pathEnd);
    }

    private firstGemBar(track: number, songBar: number): number {
        for (let b = songBar; b < songBar + scanBars; b++) {
            if (this.barGems(track, b).length > 0) {
                return b;
            }
        }
        return Infinity;
    }

    private fits(track: number, first: number): boolean {
        const end = first + seekerBars;
        const stepEnd = this.playMap.followingStepBar(first);
        const gemBar = this.firstGemBar(track, first);
        return first < gemBar ? end === stepEnd && gemBar === end - 1 : end <= stepEnd;
    }

    private plan(tick: number): void {
        const N = this.kinds.length;
        const earliest = Math.ceil((tick + this.tunnel.laneChangeFrames) / ticksPerBar);
        let best: Window | null = null;
        let bestDistance = Infinity;
        for (let track = 0; track < N; track++) {
            if (this.kinds[track] !== 'catch') {
                continue;
            }
            for (let b = earliest; b < earliest + scanBars; b++) {
                if (best !== null && b > best.first) {
                    break;
                }
                if (!this.isFree(track, b) || !this.fits(track, b)) {
                    continue;
                }
                let lastFrame = Number.NEGATIVE_INFINITY;
                for (let k = b; k < b + seekerBars; k++) {
                    for (const g of this.barGems(track, k)) {
                        lastFrame = Math.max(lastFrame, k * ticksPerBar + g.frame);
                    }
                }
                const distance = Math.min((track - this.lane + N) % N, (this.lane - track + N) % N);
                if (best === null || b < best.first || distance < bestDistance) {
                    best = { track, first: b, end: b + seekerBars, lastFrame };
                    bestDistance = distance;
                }
                break;
            }
        }
        const bar = Math.floor(tick / ticksPerBar);
        for (let track = 0; track < N; track++) {
            if (
                this.kinds[track] !== 'catch' &&
                this.enabled(track, bar) &&
                (this.won || best === null || best.first >= this.freeUntil[track])
            ) {
                this.window = null;
                this.strip.clear();
                this.sabre.clear();
                this.moveTo(track, kindPointers[this.kinds[track]]);
                return;
            }
        }
        this.window = best;
        this.windowCaught = 0;
        if (best === null) {
            this.strip.clear();
            this.sabre.clear();
            return;
        }
        this.moveTo(best.track, PointerKind.Catch);
        if (this.held === Powerup.Autocatcher) {
            this.deploy(best.first);
            this.strip.clear();
            this.sabre.clear();
            this.autocatch(best, tick);
            return;
        }
        this.strip.setRange(best.track, best.first, seekerBars);
        const gems: BarGem[] = [];
        for (let b = best.first; b < best.end; b++) {
            for (const g of this.barGems(best.track, b)) {
                gems.push({ frame: b * ticksPerBar + g.frame, gem: g.gem });
            }
        }
        this.sabre.build(
            best.track,
            best.first,
            gems.sort((x, y) => x.frame - y.frame),
        );
    }

    private deploy(bar: number): void {
        const kind = this.held;
        this.held = Powerup.None;
        if (kind === Powerup.Multiplier) {
            this.bonusEndBar = bar + bonusBars;
        }
        this.events?.powerupDeployed(kind);
    }

    private autocatch(w: Window, tick: number): void {
        const end = Math.min(w.first + autocatchBars, this.playMap.followingStepBar(w.first));
        for (let b = w.first; b < end; b++) {
            for (const g of this.barGems(w.track, b)) {
                this.caught.add(`${w.track}:${b * ticksPerBar + g.frame}`);
            }
        }
        this.capture(w.track, w.first, tick, [autocatchColor, playerColor]);
        this.window = null;
        this.plannedBar = Number.NEGATIVE_INFINITY;
    }

    private moveTo(track: number, kind: PointerKind): void {
        this.activator?.setKind(kind);
        if (track !== this.lane) {
            this.lane = track;
            this.setLane(track);
            this.events?.trackSelected(track);
        }
    }

    private catchGems(from: number, to: number): void {
        const track = this.lane;
        if (this.kinds[track] !== 'catch') {
            return;
        }
        for (let bar = Math.floor(from / ticksPerBar); bar * ticksPerBar <= to; bar++) {
            if (!this.isFree(track, bar)) {
                continue;
            }
            for (const g of this.barGems(track, bar)) {
                const frame = bar * ticksPerBar + g.frame;
                if (frame <= from || frame > to) {
                    continue;
                }
                this.caught.add(`${track}:${frame}`);
                this.activator?.hit(g.gem);
                const w = this.window;
                if (w !== null && w.track === track && bar >= w.first && bar < w.end) {
                    this.sabre.pulse(frame, this.windowCaught++);
                    let total = 0;
                    let points = 0;
                    for (let b = w.first; b < w.end; b++) {
                        total += this.barGems(track, b).length;
                        points += this.barPoints(track, b);
                    }
                    if (this.windowCaught === 1) {
                        this.events?.beginPhrase(points, this.multiplierAt(bar));
                    }
                    this.events?.caught(this.windowCaught - 1, total);
                    const gems = this.barGems(track, bar);
                    const powerbar = this.powerbarAt(track, bar);
                    if (powerbar !== Powerup.None && g === gems[gems.length - 1]) {
                        this.held = powerbar;
                        this.deployBar = bar + 1;
                        this.events?.powerupCaught(powerbar);
                    }
                }
                if (w !== null && w.track === track && frame === w.lastFrame) {
                    this.capture(track, bar, frame);
                    this.sabre.clear();
                    this.window = null;
                    this.plannedBar = Number.NEGATIVE_INFINITY;
                }
            }
        }
    }

    /**
     * Shows the sabre line over the first bars the seeker would highlight on a track for a song
     * without a player, revealed from the song start as the game reveals it.
     *
     * @param track Track index; tracks other than catch tracks are skipped.
     * @param tick Current song tick.
     * @param updates Game updates elapsed since the previous call.
     */
    public updateFree(track: number, tick: number, updates: number): void {
        if (this.kinds[track] !== 'catch') {
            return;
        }
        for (let b = 0; b < scanBars; b++) {
            if (!this.fits(track, b)) {
                continue;
            }
            const gems: BarGem[] = [];
            for (let k = b; k < b + seekerBars; k++) {
                for (const g of this.barGems(track, k)) {
                    gems.push({ frame: k * ticksPerBar + g.frame, gem: g.gem });
                }
            }
            this.sabre.build(
                track,
                b,
                gems.sort((x, y) => x.frame - y.frame),
            );
            break;
        }
        this.sabre.update(tick, updates);
    }

    /**
     * Plays from the last tick up to a tick and steps the effects.
     *
     * @param tick Current song tick.
     * @param updates Game updates elapsed since the previous call.
     * @param tempoRate Milliseconds per tick.
     */
    public update(tick: number, updates: number, tempoRate: number): void {
        const last = this.lastTick;
        this.lastTick = tick;
        if (last !== null && tick > last) {
            this.catchGems(last, tick);
        }
        this.freestyle?.update(
            tick,
            this.lane,
            this.kinds[this.lane],
            (t, b) => this.kinds[t] !== 'catch' && this.enabled(t, b),
        );
        this.freestyle?.trails.update(tick, updates);
        const w = this.window;
        if (w !== null && tick >= w.end * ticksPerBar) {
            this.window = null;
        }
        const bar = Math.floor(tick / ticksPerBar);
        if (bar !== this.lastBar) {
            if (this.lastBar !== Number.NEGATIVE_INFINITY) {
                this.onBar(bar);
            }
            this.lastBar = bar;
        }
        if (this.window === null && bar !== this.plannedBar) {
            this.plannedBar = bar;
            this.plan(tick);
        }
        this.strip.update();
        this.sabre.update(tick, updates);
        for (const f of this.fires) {
            f.setFrame(tick, tick * tempoRate);
        }
        for (const n of this.snakes) {
            n.update(tick, updates);
        }
        for (const p of this.flashes) {
            p.size -= flashShrink * updates;
        }
        this.flashes = this.flashes.filter((p) => p.size > 0);
        if (this.flashSystem !== null) {
            this.flashSystem.live = this.flashes;
        }
    }
}
