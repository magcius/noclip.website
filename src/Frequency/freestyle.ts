import { TransNode } from './anim.js';
import { PlayMap } from './gems.js';
import { ticksPerBar } from './midi.js';
import * as Rnd from './rnd.js';
import { DrawContext, LineNode, Node, Particle, ParticleSysNode, World } from './scene.js';
import { projectSection, TrackKind } from './solo.js';
import { TunnelNode } from './tunnel.js';

/** A riff a freestyle button plays, as note-on offsets that loop every `length` ticks. */
export interface RiffData {
    /** Ticks between loops. */
    length: number;
    /** The note-on offsets. */
    notes: number[];
}

/** The riffs of one riff set, by button level, from a MIDI tick on. */
export interface RiffSetData {
    /** The MIDI tick the set starts at. */
    start: number;
    /** The riff of each level, or null. */
    riffs: (RiffData | null)[];
}

/** One attract mode recording and the riffs its song's freestyle tracks play. */
export interface AttractFile {
    /** Controller readings: microseconds after play starts, the button, and the value. */
    events: number[][];
    /** The riff sets of each axe track, by track index. */
    riffs: {
        /** Riff sets of one axe track, in MIDI tick order. */
        [track: string]: RiffSetData[];
    };
}

const riffLevels = new Map([
    [7, 0],
    [4, 0],
    [8, 1],
    [1, 1],
    [6, 2],
    [2, 2],
]);
const axisButton = 100;
const levelCount = 4;
const defaultQuant = 120;
const roundingBias = 8;
const noteGemTicks = 80;
const axisCenter = 0.5;
const axisBlendScale = 0.6;
const axisBlendBase = 0.2;
const sustainBlend = 0.5;

const laneCount = 8;
const rowCount = 8;
const stripCount = 6;
const maxPoints = 500;
const sliceFrames = 1920;
const lookBehindFrames = 480;
const tangentScale = 0.96;
const segmentPoints = 9;
const minOffsetSquared = 0.0001;
const stringTrailWidth = 0.08;
const voxTrailWidth = 0.1;
const stripMaxFrames = 720;
const stripLingerFrames = 480;
const flareSize = 0.5;
const flareFade = 0.15;
const playerColor = Float32Array.of(0, 1, 0, 1);

function round(tick: number, quantum: number): number {
    return Math.floor((tick - roundingBias + Math.floor(quantum / 2)) / quantum) * quantum;
}

function crossing(a: Float32Array, b: Float32Array, plane: number[]): number {
    const da = plane[0] * a[0] + plane[1] * a[1] + plane[2] * a[2] + plane[3];
    const db = plane[0] * b[0] + plane[1] * b[1] + plane[2] * b[2] + plane[3];
    return da === db ? -1 : da / (da - db);
}

function lerp3(a: Float32Array, b: Float32Array, t: number): Float32Array {
    return Float32Array.of(
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
    );
}

class TrailString {
    public pos: Float32Array[] = [];
    public showing = false;
    private line: LineNode | null = null;
    private builtCount = -1;

    constructor(
        private world: World,
        private template: Rnd.Line,
        public readonly mat: string,
        public readonly width: number,
        private linePairs: boolean,
    ) {}

    public draw(ctx: DrawContext): number {
        if (!this.showing || this.pos.length < 2) {
            return 0;
        }
        if (this.line === null || this.builtCount !== this.pos.length) {
            const data: Rnd.Line = {
                ...this.template,
                mat: this.mat,
                width: this.width,
                hasCaps: true,
                linePairs: this.linePairs,
                foldAngle: Math.PI / 2,
                points: this.pos.map((p) => ({ pos: p, color: playerColor })),
            };
            this.line = new LineNode(this.world, data);
            this.line.trans = new TransNode(data.name, data.trans);
            this.line.mat = this.world.mat(data.mat);
            this.builtCount = this.pos.length;
        } else {
            this.pos.forEach((p, i) => (this.line!.data.points[i].pos = p));
        }
        this.line.draw(ctx);
        return this.pos.length;
    }
}

interface RowString {
    str: TrailString;
    row: number;
}

interface Curve {
    str: TrailString;
    lane: number;
    row: number;
}

interface Strip {
    str: TrailString;
    id: number;
    stopped: boolean;
    lane: number;
    blend: number;
    start: number;
    end: number;
}

/**
 * Ribbons that trace the notes a player plays on freestyle tracks, with flares where the ribbons
 * cross the playhead.
 */
export class GemTrails extends Node {
    private rows: (RowString | null)[] = new Array(laneCount * rowCount).fill(null);
    private curves: Curve[] = [];
    private strips: Strip[] = [];
    private flareSystem: ParticleSysNode | null;
    private flares: Particle[] = [];

    constructor(
        world: World,
        private tunnel: TunnelNode,
        kinds: TrackKind[],
        private template: Rnd.Line,
    ) {
        super(world, {
            className: 'View',
            name: '[gem trails]',
            anim: null,
            trans: null,
            draw: null,
        });
        kinds.forEach((kind, lane) => {
            if (kind === 'catch') {
                return;
            }
            const [mat, width] =
                kind === 'vocal'
                    ? ['voxstring.mat', voxTrailWidth]
                    : ['string gem mat', stringTrailWidth];
            for (let row = 0; row < rowCount; row++) {
                this.rows[row * laneCount + lane] = {
                    str: new TrailString(world, template, mat, width, true),
                    row: -100,
                };
            }
        });
        for (let i = 0; i < stripCount; i++) {
            this.strips.push({
                str: new TrailString(world, template, 'string gem mat', stringTrailWidth, false),
                id: -1,
                stopped: false,
                lane: 0,
                blend: 0,
                start: 0,
                end: 0,
            });
        }
        this.flareSystem = world.find<ParticleSysNode>('string flare.ps');
        const count = this.flareSystem?.data.maxParticles ?? 0;
        for (let i = 0; i < count; i++) {
            this.flares.push({
                birth: Number.NEGATIVE_INFINITY,
                death: Infinity,
                pos: new Float32Array(3),
                prevPos: new Float32Array(3),
                vel: new Float32Array(3),
                col: Float32Array.of(1, 1, 1, 0),
                colVel: new Float32Array(4),
                size: flareSize,
                bubbleFreq: 0,
                bubblePhase: 0,
                bubbleSize: new Float32Array(3),
            });
        }
    }

    private project(lane: number, frame: number, blend: number): Float32Array {
        return projectSection(this.tunnel, lane, frame, blend, tangentScale);
    }

    private row(lane: number, row: number): RowString | null {
        return this.rows[(((row % rowCount) + rowCount) % rowCount) * laneCount + lane];
    }

    /** Clears every trail. */
    public clear(): void {
        for (const r of this.rows) {
            if (r !== null) {
                r.row = -1000;
                r.str.pos = [];
            }
        }
        this.curves = [];
        for (const s of this.strips) {
            s.id = -1;
        }
        for (const f of this.flares) {
            f.col[3] = 0;
        }
    }

    private subdivide(
        lane: number,
        points: (Float32Array | null)[],
        first: number,
        last: number,
        f0: number,
        b0: number,
        f1: number,
        b1: number,
    ): void {
        const mid = Math.trunc((first + last) * 0.5);
        if (mid === first || mid === last) {
            return;
        }
        const fm = (f0 + f1) * 0.5;
        const bm = (b0 + b1) * 0.5;
        const p = this.project(lane, fm, bm);
        const a = points[first]!;
        const b = points[last]!;
        const dx = (a[0] + b[0]) * 0.5 - p[0];
        const dy = (a[1] + b[1]) * 0.5 - p[1];
        const dz = (a[2] + b[2]) * 0.5 - p[2];
        if (dx * dx + dy * dy + dz * dz <= minOffsetSquared) {
            return;
        }
        points[mid] = p;
        this.subdivide(lane, points, first, mid, f0, b0, fm, bm);
        this.subdivide(lane, points, mid, last, fm, bm, f1, b1);
    }

    /**
     * Adds a segment of a played note, straight or curved as the tunnel bends under it.
     *
     * @param lane Track index.
     * @param startFrame Song tick where the segment starts.
     * @param startBlend Position across the track at the start, from 0 to 1.
     * @param endFrame Song tick where the segment ends.
     * @param endBlend Position across the track at the end, from 0 to 1.
     */
    public addSegment(
        lane: number,
        startFrame: number,
        startBlend: number,
        endFrame: number,
        endBlend: number,
    ): void {
        const row = Math.trunc(startFrame / sliceFrames);
        const rs = this.row(lane, row);
        if (rs === null) {
            return;
        }
        const points: (Float32Array | null)[] = new Array(segmentPoints).fill(null);
        points[0] = this.project(lane, startFrame, startBlend);
        points[segmentPoints - 1] = this.project(lane, endFrame, endBlend);
        this.subdivide(
            lane,
            points,
            0,
            segmentPoints - 1,
            startFrame,
            startBlend,
            endFrame,
            endBlend,
        );
        if (points[segmentPoints >> 1] === null) {
            if (rs.row !== row) {
                rs.row = row;
                rs.str.pos = [];
            }
            rs.str.pos.push(points[0], points[segmentPoints - 1]!);
            return;
        }
        const str = new TrailString(this.world, this.template, rs.str.mat, rs.str.width, false);
        str.pos = points.filter((p): p is Float32Array => p !== null);
        const at = this.curves.findIndex((c) => c.row >= row);
        this.curves.splice(at < 0 ? this.curves.length : at, 0, { str, lane, row });
    }

    /**
     * Starts the growing trail of a sustained note. Nothing starts when every strip is in use.
     *
     * @param lane Track index.
     * @param id Caller-chosen identifier that `stopStrip` later passes.
     * @param frame Song tick where the trail starts.
     * @param blend Position across the track from 0 to 1.
     */
    public startStrip(lane: number, id: number, frame: number, blend: number): void {
        const s = this.strips.find((x) => x.id === -1);
        if (s === undefined || this.row(lane, 0) === null) {
            return;
        }
        const p = this.project(lane, frame, blend);
        Object.assign(s, { id, stopped: false, lane, blend, start: frame, end: frame });
        s.str.pos = [p, p.slice()];
        s.str.showing = true;
    }

    /**
     * Stops the trail of a sustained note from growing.
     *
     * @param id Identifier passed to `startStrip`; an unknown identifier is ignored.
     * @param frame Song tick where the trail stops.
     */
    public stopStrip(id: number, frame: number): void {
        const s = this.strips.find((x) => x.id === id);
        if (s === undefined) {
            return;
        }
        this.updateStrip(s, frame);
        s.stopped = true;
    }

    private updateStrip(s: Strip, frame: number): void {
        if (s.id === -1) {
            return;
        }
        if (s.end < frame && !s.stopped) {
            s.end = frame;
            s.str.pos[1] = this.project(s.lane, s.end, s.blend);
            if (s.end - s.start > stripMaxFrames) {
                s.start = s.end - stripMaxFrames;
                s.str.pos[0] = this.project(s.lane, s.start, s.blend);
            }
        }
        if (frame - s.end > stripLingerFrames) {
            s.str.showing = false;
            s.id = -1;
        }
    }

    private placeFlare(pos: Float32Array): void {
        const f = this.flares.find((x) => x.col[3] !== 1);
        if (f === undefined) {
            return;
        }
        f.pos.set(pos);
        f.prevPos.set(pos);
        f.col[3] = 1;
    }

    /**
     * Fades the flares, shows the rows near the playhead, and flares where trails cross it.
     *
     * @param frame Current song tick.
     * @param updates Game updates elapsed since the previous call.
     */
    public update(frame: number, updates: number): void {
        for (const f of this.flares) {
            f.col[3] = Math.max(f.col[3] - flareFade * updates, 0);
        }
        const firstRow = Math.trunc((frame - lookBehindFrames) / sliceFrames);
        this.curves = this.curves.filter((c) => c.row >= firstRow);
        const path = this.tunnel.pathXfm(frame);
        const normal = [path[3], path[4], path[5]];
        const plane = [
            ...normal,
            -(normal[0] * path[9] + normal[1] * path[10] + normal[2] * path[11]),
        ];
        let points = 0;
        let ci = 0;
        for (let row = firstRow; row < firstRow + rowCount; row++) {
            const near = row === firstRow || row === firstRow + 1;
            for (let lane = 0; lane < laneCount; lane++) {
                const rs = this.row(lane, row);
                if (rs === null) {
                    continue;
                }
                if (points < maxPoints) {
                    rs.str.showing = rs.row === row;
                    points += rs.str.showing ? rs.str.pos.length : 0;
                    if (near && rs.str.showing) {
                        for (let i = 0; i + 1 < rs.str.pos.length; i += 2) {
                            const t = crossing(rs.str.pos[i], rs.str.pos[i + 1], plane);
                            if (t >= 0 && t <= 1) {
                                this.placeFlare(lerp3(rs.str.pos[i], rs.str.pos[i + 1], t));
                                break;
                            }
                        }
                    }
                } else {
                    rs.str.showing = false;
                }
            }
            for (; ci < this.curves.length && this.curves[ci].row <= row; ci++) {
                const c = this.curves[ci];
                c.str.showing = points < maxPoints;
                if (!c.str.showing) {
                    continue;
                }
                points += c.str.pos.length;
                if (!near) {
                    continue;
                }
                for (let i = 0; i + 1 < c.str.pos.length; i++) {
                    const t = crossing(c.str.pos[i], c.str.pos[i + 1], plane);
                    if (t >= 0 && t <= 1) {
                        this.placeFlare(lerp3(c.str.pos[i], c.str.pos[i + 1], t));
                        break;
                    }
                }
            }
        }
        for (const s of this.strips) {
            this.updateStrip(s, frame);
            if (s.id !== -1 && s.start <= frame && frame <= s.end) {
                this.placeFlare(this.project(s.lane, frame, s.blend));
            }
        }
        if (this.flareSystem !== null) {
            this.flareSystem.live = this.flares.filter((f) => f.col[3] > 0);
        }
    }

    /**
     * Draws the visible rows, curved segments, and growing strips.
     *
     * @param ctx Draw context that receives the commands.
     * @returns Always true.
     */
    public override drawShowing(ctx: DrawContext): boolean {
        for (const r of this.rows) {
            r?.str.draw(ctx);
        }
        for (const c of this.curves) {
            c.str.draw(ctx);
        }
        for (const s of this.strips) {
            s.str.draw(ctx);
        }
        return true;
    }
}

/**
 * Replays the freestyle input of an attract mode recording. On an axe track, pressed buttons loop
 * riffs whose notes drop gems placed across the track by the stick. On a scratch track, pressed
 * buttons draw a sustain strip. Input affects a freestyle track only while the player is on it.
 */
export class AttractPlayer {
    private ticks: number[];
    private cursor = 0;
    private axis = axisCenter;
    private lane = -1;
    private last: number | null = null;
    private held = new Array<boolean>(levelCount).fill(false);
    private riff: RiffData | null = null;
    private notes: number[] = [];
    private command: number | null = null;
    private voxHeld = new Set<number>();
    private sustaining = false;
    private stripId = 0;
    private nextStripId = 1;

    constructor(
        private file: AttractFile,
        private playMap: PlayMap,
        nsPerTick: number,
        startTick: number,
        /** Trails of the played notes. */
        public trails: GemTrails,
    ) {
        this.ticks = file.events.map((e) => startTick + (e[0] * 1000) / nsPerTick);
    }

    /** Starts the recording over. */
    public reset(): void {
        this.cursor = 0;
        this.axis = axisCenter;
        this.lane = -1;
        this.last = null;
        this.stopRiff();
        this.voxHeld.clear();
        this.sustaining = false;
        this.stripId = 0;
        this.trails.clear();
    }

    private getRiff(tick: number, level: number, track: number): RiffData | null {
        const sets = this.file.riffs[track];
        if (sets === undefined) {
            return null;
        }
        const bar = Math.floor(tick / ticksPerBar);
        const mapped = this.playMap.mapBar(bar) * ticksPerBar + (tick - bar * ticksPerBar);
        let found: RiffSetData | null = null;
        for (const s of sets) {
            if (s.start <= mapped) {
                found = s;
            }
        }
        return found?.riffs[level] ?? null;
    }

    private stopRiff(): void {
        this.held.fill(false);
        this.notes = [];
        this.command = null;
        this.riff = null;
    }

    private playRiff(tick: number): void {
        const riff = this.riff!;
        const fresh = riff.notes.map((o) => tick + o).sort((a, b) => a - b);
        const displaced = fresh.length > 0 ? fresh[0] : Infinity;
        this.notes = this.notes
            .filter((n) => n < displaced)
            .concat(fresh)
            .sort((a, b) => a - b);
        let end = round(tick, riff.length);
        if (!(tick < end)) {
            end += riff.length;
        }
        this.command = end;
    }

    private pitchRiff(
        level: number,
        tick: number,
        kind: TrackKind,
        playable: (track: number, bar: number) => boolean,
    ): void {
        if (kind === 'scratch') {
            this.voxHeld.add(level);
            this.updateSustain(tick, playable);
            return;
        }
        if (!playable(this.lane, Math.floor(round(tick, defaultQuant) / ticksPerBar))) {
            return;
        }
        const riff = this.getRiff(round(tick, defaultQuant), level, this.lane);
        if (riff === null) {
            return;
        }
        this.riff = riff;
        this.held[level] = true;
        this.playRiff(tick);
    }

    private releaseRiff(
        level: number,
        tick: number,
        kind: TrackKind,
        playable: (track: number, bar: number) => boolean,
    ): void {
        if (kind === 'scratch') {
            this.voxHeld.delete(level);
            this.updateSustain(tick, playable);
            return;
        }
        if (this.riff === null) {
            return;
        }
        this.held[level] = false;
        for (let l = 0; l < levelCount; l++) {
            if (!this.held[l]) {
                continue;
            }
            const riff = this.getRiff(round(tick, defaultQuant), l, this.lane);
            if (riff === null) {
                break;
            }
            this.riff = riff;
            this.playRiff(tick);
            return;
        }
        this.stopRiff();
    }

    private updateSustain(tick: number, playable: (track: number, bar: number) => boolean): void {
        const held = this.voxHeld.size > 0;
        if (
            held === this.sustaining ||
            !playable(this.lane, Math.floor(round(tick, defaultQuant) / ticksPerBar))
        ) {
            return;
        }
        this.sustaining = held;
        if (held && this.stripId === 0) {
            this.stripId = this.nextStripId++;
            this.trails.startStrip(this.lane, this.stripId, tick, sustainBlend);
        } else if (!held && this.stripId !== 0) {
            this.trails.stopStrip(this.stripId, tick);
            this.stripId = 0;
        }
    }

    private selectTrack(
        lane: number,
        tick: number,
        playable: (track: number, bar: number) => boolean,
    ): void {
        this.stopRiff();
        if (this.voxHeld.size > 0) {
            this.voxHeld.clear();
            this.updateSustain(tick, playable);
        }
        this.lane = lane;
    }

    /**
     * Replays the input from the last tick up to a tick. Going backwards only skips input.
     *
     * @param tick Current song tick.
     * @param lane Track the player is on.
     * @param kind Kind of the player's track.
     * @param playable Predicate that accepts the track bars input may affect.
     */
    public update(
        tick: number,
        lane: number,
        kind: TrackKind,
        playable: (track: number, bar: number) => boolean,
    ): void {
        const from = this.last;
        this.last = tick;
        if (from === null || tick <= from) {
            while (this.cursor < this.ticks.length && this.ticks[this.cursor] <= tick) {
                this.cursor++;
            }
            return;
        }
        const live = kind === 'axe' || kind === 'scratch';
        if (lane !== this.lane) {
            this.selectTrack(lane, from, playable);
        }
        const events = this.file.events;
        for (;;) {
            const e = this.cursor < this.ticks.length ? this.ticks[this.cursor] : Infinity;
            const n = this.notes.length > 0 ? this.notes[0] : Infinity;
            const c = this.command ?? Infinity;
            const next = Math.min(e, n, c);
            if (next > tick) {
                break;
            }
            if (next === n) {
                this.notes.shift();
                const blend = this.axis * axisBlendScale + axisBlendBase;
                this.trails.addSegment(this.lane, n, blend, n + noteGemTicks, blend);
            } else if (next === c) {
                this.command = null;
                if (playable(this.lane, Math.floor(c / ticksPerBar))) {
                    this.playRiff(c);
                }
            } else {
                const [, button, value] = events[this.cursor++];
                if (button === axisButton) {
                    this.axis = value;
                    continue;
                }
                const level = riffLevels.get(button);
                if (!live || level === undefined) {
                    continue;
                }
                if (value !== 0) {
                    this.pitchRiff(level, e, kind, playable);
                } else {
                    this.releaseRiff(level, e, kind, playable);
                }
            }
        }
    }
}
