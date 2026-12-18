import * as Rnd from '../Frequency/rnd.js';
import { Matrix43 } from '../Frequency/rnd.js';
import {
    DrawContext,
    MeshNode,
    MultiMeshNode,
    Node,
    ParticleSysNode,
    RtMat,
    TextNode,
    ViewNode,
    World,
} from '../Frequency/scene.js';
import { Autoplay } from './autoplay.js';
import { AmpGem, AmpSong, ampTicksPerBar } from './midi.js';
import { GfxConfig, TnlGeom, compose } from './tunnel.js';

const vf = Rnd.meshVertexFloats;
const slotWidth = 0.295;
const slotOffset = 0.205;
const lookaheadTicks = 13000;
const staggerDivisor = 10;
const trailTicks = 960;
const rotationKeys = 9;
const fullTurn = 2 * Math.PI;
const spriteNames = [
    'gem_drum.ps',
    'gem_bass.ps',
    'gem_synth.ps',
    'gem_guitar.ps',
    'gem_vox.ps',
    'gem_fx.ps',
];

/**
 * Gives the lateral position of a gem slot across its track.
 *
 * @param lane Gem lane from 0, left to right.
 * @returns Position across the track from 0 to 1.
 */
export function slotLateral(lane: number): number {
    return lane * slotWidth + slotOffset;
}

const powerupGroups = ['gem_auto', 'gem_mult', 'gem_slow', 'gem_free', 'gem_bump', 'gem_crip'];

interface Light {
    track: number;
    tick: number;
    lateral: number;
}

const unscaledVerts = new WeakMap<MeshNode, Float32Array>();

function scaleVerts(node: MeshNode, scale: number[]): void {
    const v = node.geometry!.verts;
    const unscaled = unscaledVerts.get(node) ?? v.slice();
    unscaledVerts.set(node, unscaled);
    for (let i = 0; i < v.length; i += vf) {
        for (let c = 0; c < 3; c++) {
            v[i + c] = unscaled[i + c] * scale[c];
        }
    }
    node.geometry!.version++;
}

class RotatingMesh {
    private base: Float32Array;
    private keys: Float32Array[] = [];

    constructor(
        public node: MeshNode,
        xyScale: number,
        zScale: number,
    ) {
        const v = node.geometry!.verts;
        const unscaled = unscaledVerts.get(node) ?? v.slice();
        unscaledVerts.set(node, unscaled);
        v.set(unscaled);
        for (let i = 0; i < v.length; i += vf) {
            v[i] *= xyScale;
            v[i + 1] *= xyScale;
            v[i + 2] *= zScale;
        }
        node.geometry!.version++;
        this.base = v.slice();
        for (let k = 0; k < rotationKeys; k++) {
            const a = (fullTurn * k) / (rotationKeys - 1);
            const c = Math.cos(a);
            const s = Math.sin(a);
            const key = new Float32Array((v.length / vf) * 3);
            let j = 0;
            for (let i = 0; i < v.length; i += vf, j += 3) {
                key[j] = c * v[i] - s * v[i + 1];
                key[j + 1] = s * v[i] + c * v[i + 1];
                key[j + 2] = v[i + 2];
            }
            this.keys.push(key);
        }
    }

    public setFrame(frame: number, period: number): void {
        let f = frame % period;
        if (f < 0) {
            f += period;
        }
        const x = (f / period) * (rotationKeys - 1);
        const k = Math.min(Math.floor(x), rotationKeys - 2);
        const t = x - k;
        const a = this.keys[k];
        const b = this.keys[k + 1];
        const v = this.node.geometry!.verts;
        let j = 0;
        for (let i = 0; i < v.length; i += vf, j += 3) {
            for (let c = 0; c < 3; c++) {
                v[i + c] = a[j + c] * (1 - t) + b[j + c] * t;
            }
        }
        this.node.geometry!.version++;
    }
}

/** The song's gems, drawn as meshes until hit or captured and as instrument sprites after. */
export class TnlGems {
    private meshA: RotatingMesh | null = null;
    private meshB: RotatingMesh | null = null;
    private glow: ParticleSysNode | null;
    private glowSize = 0;
    private glowHeight: number;
    private sprites: (ParticleSysNode | null)[];
    private spriteSize: number[] = [];
    private spriteRaise: number;
    private rotatePeriod: number;
    private captureSpeed: number;
    private hitTicks: Set<AmpGem>[];
    /** Whether every gem of the song shows, with none caught, captured, or passed. */
    public fullTrack = false;
    /** Whether the whole song also shows gems of tracks and phrases not enabled. */
    public everyNote = false;
    /** Glow sizes replacing the usual size for the gems the connector beam links. */
    public glowSizes: Map<AmpGem, number> | null = null;
    private powerupMeshes: (RotatingMesh | null)[];
    private lights: Light[] = [];
    private spot: MeshNode | null;
    private spotGlow: MeshNode | null;
    private spotAnim: Node | null;
    private spotGlowAnim: Node | null;
    private spotScale: number[];
    private spotFade: [number, number];

    constructor(
        world: World,
        cfg: GfxConfig,
        private song: AmpSong,
        private geom: TnlGeom,
        private play: Autoplay,
        s: number,
    ) {
        const meshScale = cfg.number('mesh_gem_scale', 1);
        const a = world.find<MeshNode>('gem_ba_0.mesh');
        const b = world.find<MeshNode>('gem_bb_0.mesh');
        if (a?.geometry) {
            this.meshA = new RotatingMesh(a, meshScale * s, s);
        }
        if (b?.geometry) {
            this.meshB = new RotatingMesh(b, meshScale * s, s);
        }
        for (const name of [
            'gem_b_0.mm',
            'gem_g_0.mm',
            'gem_p_0.mm',
            'gem_r_0.mm',
            'gem_y_0.mm',
            'gem_slot0.mm',
            'gem_duel_slot0.mm',
            'grid.mm',
            'gem_auto0.mm',
            'gem_mult0.mm',
            'gem_slow0.mm',
            'gem_free0.mm',
            'gem_crip0.mm',
            'gem_bump0.mm',
            'gem_neut0.mm',
            'gem_miss0.mm',
            'monkey0.mm',
        ]) {
            const mm = world.find(name) as { xfms?: Matrix43[] } | null;
            if (mm?.xfms !== undefined) {
                mm.xfms = [];
            }
        }
        this.glow = world.find<ParticleSysNode>('gem_b.ps');
        if (this.glow !== null) {
            this.glowSize = this.glow.data.size[0] * meshScale * s;
        }
        this.glowHeight = cfg.number('gem_particle_height', 0) * s;
        const spriteScale = cfg.number('sprite_gem_scale', 1);
        this.sprites = spriteNames.map((n) => world.find<ParticleSysNode>(n));
        this.spriteSize = this.sprites.map((p) => (p?.data.size[0] ?? 0) * spriteScale * s);
        this.spriteRaise = 1 - cfg.number('sprite_gem_height', 0) * s;
        this.rotatePeriod = cfg.number('gem_rotate_period', 2000);
        this.captureSpeed = cfg.number('track_capture_speed', 1);
        this.hitTicks = song.tracks.map(() => new Set());
        for (const h of play.hits) {
            this.hitTicks[h.track].add(h.gem);
        }
        this.powerupMeshes = powerupGroups.map((g) => {
            const mesh = world.find<MultiMeshNode>(`${g}0.mm`)?.mesh ?? null;
            return mesh?.geometry ? new RotatingMesh(mesh, meshScale * s, s) : null;
        });
        this.spot = world.find<MeshNode>('gem spotlight.mesh');
        this.spotGlow = world.find<MeshNode>('gem base glow.mesh');
        this.spotAnim = world.find('gem spotlight.mnm');
        this.spotGlowAnim = world.find('gem base glow.mnm');
        const spotScale = cfg.numbers('spotlight_scale');
        const baseScale = cfg.number('spotlight_base_scale', 1);
        const fade = cfg.numbers('spotlight_fade_ticks');
        this.spotFade = [
            Math.min(fade[0] ?? 480, fade[1] ?? 960),
            Math.max(fade[0] ?? 480, fade[1] ?? 960),
        ];
        this.spotScale = [0, 1, 2].map((i) => (spotScale[i] ?? 1) * s);
        if (this.spotGlow?.geometry) {
            scaleVerts(
                this.spotGlow,
                [0, 1, 2].map((i) => baseScale / (spotScale[i] ?? 1)),
            );
        }
    }

    /**
     * Finds the bar after the last one the track display has placed.
     *
     * @param track Track index.
     * @param tick Song tick.
     * @returns Bar number, at most one past the song's last bar, or 0 before the first update.
     */
    public drawnEndBar(track: number, tick: number): number {
        if (this.song.remix) {
            const start = this.play.cfg.startTick;
            const update = start + Math.floor((tick - start) / ampTicksPerBar) * ampTicksPerBar;
            return Math.min(
                Math.trunc((update + lookaheadTicks) / ampTicksPerBar),
                this.play.sections.numBars + 1,
            );
        }
        const stagger = Math.trunc(((track + 1) * ampTicksPerBar) / staggerDivisor);
        const startBar = Math.trunc(this.play.cfg.startTick / ampTicksPerBar) + 1;
        const k = Math.floor((tick - stagger) / ampTicksPerBar);
        if (k < startBar) {
            return 0;
        }
        const update = k * ampTicksPerBar + stagger;
        return Math.min(
            Math.trunc((update + lookaheadTicks) / ampTicksPerBar),
            this.play.sections.numBars + 1,
        );
    }

    /**
     * Draws the gems. Uncaptured gems draw as meshes with their glow, and hit or captured gems as
     * instrument sprites.
     *
     * @param ctx Draw list for the frame.
     * @param tick Song tick.
     * @param ms Song time in milliseconds.
     */
    public draw(ctx: DrawContext, tick: number, ms: number): void {
        const meshXfms: Matrix43[] = [];
        const glowPos: Float32Array[] = [];
        const glowSizes: number[] = [];
        const spritePos: Float32Array[][] = this.sprites.map(() => []);
        const powerupXfms: Matrix43[][] = this.powerupMeshes.map(() => []);
        this.lights = [];
        this.song.tracks.forEach((t, track) => {
            const full = this.fullTrack;
            const end = full ? this.play.sections.numBars + 1 : this.drawnEndBar(track, tick);
            for (const g of t.gems) {
                if (!full && g.tick < tick - trailTicks) {
                    continue;
                }
                const bar = Math.floor(g.tick / ampTicksPerBar);
                if (bar >= end || bar < 0) {
                    break;
                }
                const lateral = slotLateral(g.lane);
                const cap = full ? null : this.play.captureAt(track, bar, tick);
                let sprite = false;
                if (full) {
                    if (
                        !(this.everyNote
                            ? this.play.wouldEnableBar(track, bar)
                            : this.play.isEnabledBar(track, bar, tick))
                    ) {
                        continue;
                    }
                } else if (this.hitTicks[track].has(g) && g.tick <= tick) {
                    sprite = true;
                } else if (cap !== null) {
                    sprite = tick > cap.tick + (g.tick - cap.tick) / this.captureSpeed;
                } else if (!this.play.isEnabledBar(track, bar, tick)) {
                    continue;
                }
                if (sprite) {
                    const m = this.geom.placeCell(track, g.tick, lateral, this.spriteRaise);
                    spritePos[t.instrument].push(m.slice(9, 12));
                } else if (this.powerupMeshes[this.play.powerupAt(track, bar) - 1]) {
                    powerupXfms[this.play.powerupAt(track, bar) - 1].push(
                        this.geom.cellXfm(track, false, g.tick, lateral),
                    );
                    if (
                        !full ||
                        (bar < this.drawnEndBar(track, tick) && g.tick > tick - trailTicks)
                    ) {
                        this.lights.push({ track, tick: g.tick, lateral });
                    }
                } else {
                    const m = this.geom.cellXfm(track, false, g.tick, lateral);
                    meshXfms.push(m);
                    glowPos.push(
                        Float32Array.of(
                            m[9] + m[6] * this.glowHeight,
                            m[10] + m[7] * this.glowHeight,
                            m[11] + m[8] * this.glowHeight,
                        ),
                    );
                    glowSizes.push(this.glowSizes?.get(g) ?? this.glowSize);
                }
            }
        });
        this.meshA?.setFrame(ms, this.rotatePeriod);
        this.meshB?.setFrame(ms, this.rotatePeriod);
        if (this.meshA !== null) {
            for (const x of meshXfms) {
                this.meshA.node.pushDraw(ctx, x, true);
            }
        }
        if (this.glow !== null && glowPos.length > 0) {
            this.pushSprites(ctx, this.glow, glowPos, glowSizes);
        }
        if (this.meshB !== null) {
            for (const x of meshXfms) {
                this.meshB.node.pushDraw(ctx, x, true);
            }
        }
        this.powerupMeshes.forEach((m, i) => {
            if (m === null || powerupXfms[i].length === 0) {
                return;
            }
            m.setFrame(ms, this.rotatePeriod);
            for (const x of powerupXfms[i]) {
                m.node.pushDraw(ctx, x, true);
            }
        });
        this.sprites.forEach((p, i) => {
            if (p !== null && spritePos[i].length > 0) {
                this.pushSprites(ctx, p, spritePos[i], this.spriteSize[i]);
            }
        });
    }

    /**
     * Draws each waiting power-up gem's glow and its spotlight, fading as the gem nears.
     *
     * @param ctx Draw list for the frame.
     * @param tick Song tick.
     * @param ms Song time in milliseconds.
     */
    public drawSpotlights(ctx: DrawContext, tick: number, ms: number): void {
        if (this.lights.length === 0) {
            return;
        }
        this.spotAnim?.setFrame(tick);
        this.spotGlowAnim?.setFrame(ms);
        const [fadeStart, fadeEnd] = this.spotFade.map((t) => tick + t);
        const xfms = this.lights.map((l) => {
            const m = this.geom.cellXfm(l.track, false, l.tick, l.lateral);
            for (let c = 0; c < 9; c++) {
                m[c] *= this.spotScale[Math.floor(c / 3)];
            }
            return m;
        });
        if (this.spotGlow !== null) {
            for (const x of xfms) {
                this.spotGlow.pushDraw(ctx, x, true);
            }
        }
        if (this.spot === null) {
            return;
        }
        const env = ctx.env;
        this.lights.forEach((l, i) => {
            if (l.tick <= fadeStart) {
                return;
            }
            const level = l.tick < fadeEnd ? (l.tick - fadeStart) / (fadeEnd - fadeStart) : 1;
            ctx.env = { ...env, ambient: Float32Array.of(level, level, level, 1) };
            this.spot!.pushDraw(ctx, xfms[i], l.tick >= fadeEnd);
        });
        ctx.env = env;
    }

    private pushSprites(
        ctx: DrawContext,
        sys: ParticleSysNode,
        pos: Float32Array[],
        size: number | number[],
    ): void {
        const n = pos.length;
        const positions = new Float32Array(n * 3);
        const colors = new Float32Array(n * 4);
        const sizes =
            typeof size === 'number' ? new Float32Array(n).fill(size) : Float32Array.from(size);
        for (let i = 0; i < n; i++) {
            positions.set(pos[i], i * 3);
            colors.set(sys.data.startColorLow, i * 4);
        }
        ctx.commands.push({
            kind: 'sprites',
            positions,
            colors,
            sizes,
            count: n,
            mat: sys.mat,
            readZ: false,
            cam: ctx.cam,
        });
    }
}

const maxFlashes = 30;

/** The white flashes at caught gems, each shrinking away over the flash time. */
export class HitFlashes {
    private sys: ParticleSysNode | null;
    private flashes: { pos: Float32Array; size: number }[] = [];
    private size: number;
    private shrink: number;

    constructor(
        world: World,
        cfg: GfxConfig,
        private geom: TnlGeom,
        s: number,
    ) {
        this.sys = world.find<ParticleSysNode>('gem_flash.ps');
        this.size = cfg.number('gem_hit_flash_size', 1) * s;
        this.shrink = s / cfg.number('gem_hit_flash_time', 200);
    }

    /**
     * Flashes at a caught gem, unless every flash is busy.
     *
     * @param track Track of the gem.
     * @param tick Song tick of the gem.
     * @param lateral Position across the track from 0 to 1.
     */
    public start(track: number, tick: number, lateral: number): void {
        if (this.flashes.length >= maxFlashes) {
            return;
        }
        const m = this.geom.cellXfm(track, false, tick, lateral);
        this.flashes.push({ pos: m.slice(9, 12), size: this.size });
    }

    /** Ends every flash. */
    public reset(): void {
        this.flashes = [];
    }

    /**
     * Shrinks the flashes and draws them.
     *
     * @param ctx Draw list for the frame.
     * @param deltaMs Milliseconds since the last draw; the sign is ignored.
     */
    public draw(ctx: DrawContext, deltaMs: number): void {
        for (const f of this.flashes) {
            f.size -= Math.abs(deltaMs) * this.shrink;
        }
        this.flashes = this.flashes.filter((f) => f.size > 0);
        const n = this.flashes.length;
        if (this.sys === null || n === 0) {
            return;
        }
        const positions = new Float32Array(n * 3);
        const colors = new Float32Array(n * 4).fill(1);
        const sizes = new Float32Array(n);
        this.flashes.forEach((f, i) => {
            positions.set(f.pos, i * 3);
            sizes[i] = f.size;
        });
        ctx.commands.push({
            kind: 'sprites',
            positions,
            colors,
            sizes,
            count: n,
            mat: this.sys.mat,
            readZ: false,
            cam: ctx.cam,
        });
    }
}

/**
 * Where a capture points the player next. The target is the first gem of the next phrase on another
 * track, with the multiplier the phrase would earn.
 */
export interface NextPhrase {
    /** The tick of the capture that finds the phrase. */
    tick: number;
    /** The track of the gem. */
    track: number;
    /** The tick of the gem. */
    gemTick: number;
    /** The slot of the gem. */
    slot: number;
    /** The multiplier text, or empty below the first shown multiplier. */
    text: string;
}

const fadeStartTicks = 120;
const fadeEndTicks = 600;

/**
 * Arrows blinking onto the first gem of the next phrase on each other track after a capture, with
 * the next multiplier.
 */
export class StreakArrows {
    private view: ViewNode | null;
    private text: TextNode | null;
    private mesh: MeshNode | null;
    private mat: RtMat | null;
    private fontMat: RtMat | null;
    private blinkRate: number;
    private arrows: {
        alpha: number;
        rate: number;
        tick: number;
        slot: number;
        pending: boolean;
        xfm: Matrix43 | null;
    }[];
    private pendingText: string | null = null;
    private shownMask = 0;

    constructor(
        world: World,
        cfg: GfxConfig,
        private geom: TnlGeom,
        private s: number,
        numTracks: number,
        private phrases: NextPhrase[],
    ) {
        this.view = world.find<ViewNode>('streakarrow.view');
        this.text = world.find<TextNode>('streakarrow.txt');
        this.mesh = world.find<MeshNode>('streakarrow.mesh');
        this.mat = world.mat('streakarrow_s.mat');
        this.fontMat = world.mat('streakarrow font_s.mat');
        this.blinkRate = Math.min(Math.max(1 / cfg.number('streak_arrow_fade_ms', 1000), 0), 1);
        this.arrows = Array.from({ length: numTracks }, () => ({
            alpha: 0,
            rate: 0,
            tick: -1e9,
            slot: 0,
            pending: false,
            xfm: null,
        }));
        this.text?.setText('');
    }

    /** Hides every arrow at once. */
    public reset(): void {
        for (const a of this.arrows) {
            a.alpha = 0;
            a.rate = 0;
            a.pending = false;
        }
        this.shownMask = 0;
        this.pendingText = null;
        this.text?.setText('');
    }

    /**
     * Blinks the old arrows out and the new ones in for the captures in a span.
     *
     * @param from Song tick after which captures count, exclusive.
     * @param to Last song tick at which captures count, inclusive.
     */
    public fire(from: number, to: number): void {
        for (const p of this.phrases) {
            if (p.tick <= from || p.tick > to) {
                continue;
            }
            if (this.shownMask === 0) {
                this.text?.setText(p.text);
            } else {
                this.pendingText = p.text;
            }
            for (const a of this.arrows) {
                a.rate = -this.blinkRate;
            }
        }
        for (const p of this.phrases) {
            if (p.tick <= from || p.tick > to) {
                continue;
            }
            const a = this.arrows[p.track];
            if (a === undefined) {
                continue;
            }
            a.pending = true;
            a.tick = p.gemTick;
            a.slot = p.slot;
            if (a.rate >= 0) {
                a.rate = -this.blinkRate;
            }
        }
    }

    /**
     * Blinks the arrows and draws them.
     *
     * @param ctx Draw list for the frame.
     * @param tick Song tick.
     * @param deltaMs Milliseconds since the last draw; the sign is ignored.
     */
    public draw(ctx: DrawContext, tick: number, deltaMs: number): void {
        const dt = Math.abs(deltaMs);
        this.arrows.forEach((a, track) => {
            const bit = 1 << track;
            a.alpha += dt * a.rate;
            if (a.alpha > 0) {
                this.shownMask |= bit;
                a.alpha = Math.min(a.alpha, 1);
                return;
            }
            this.shownMask &= ~bit;
            let move = a.pending;
            if (this.pendingText !== null) {
                if (this.shownMask === 0) {
                    this.text?.setText(this.pendingText);
                    this.pendingText = null;
                } else {
                    move = false;
                }
            }
            if (!move) {
                a.alpha = 0;
                return;
            }
            a.alpha = Math.min(this.blinkRate * dt, 1);
            a.pending = false;
            a.rate = this.blinkRate;
            const m = this.geom.cellXfm(track, false, a.tick, slotLateral(a.slot));
            for (let c = 0; c < 9; c++) {
                m[c] *= this.s;
            }
            a.xfm = m;
        });
        const view = this.view;
        if (view === null || view.trans === null || this.mat === null || this.fontMat === null) {
            return;
        }
        for (const a of this.arrows) {
            if (a.alpha === 0 || a.xfm === null) {
                continue;
            }
            const fade = Math.min(
                Math.max((a.tick - tick - fadeStartTicks) / (fadeEndTicks - fadeStartTicks), 0),
                1,
            );
            const alpha = fade * a.alpha;
            if (!(alpha > 0)) {
                continue;
            }
            const mat = this.mat.snapshot();
            const fontMat = this.fontMat.snapshot();
            mat.diffuse[3] = alpha;
            mat.specular[3] = alpha;
            fontMat.diffuse[3] = alpha;
            if (this.mesh !== null) {
                this.mesh.mat = mat;
            }
            if (this.text !== null) {
                this.text.mat = fontMat;
            }
            view.trans.local.set(a.xfm);
            view.updateWorld(null);
            view.draw(ctx);
        }
    }
}

interface Burst {
    track: number;
    view: ViewNode;
    lateral: number;
    tick: number;
    startMs: number;
    spin: Matrix43;
}

const burstFrames = 1000;
const burstLengthMs = 1000;
const burstTravelTicks = 360;
const burstTurnChoices = 7;
const burstTurnsPerPeriod = 8;
const burstPoolSize = 8 + 12;
const burstFamilies = [
    'gem explode',
    'auto_explode',
    'mult_explode',
    'slow_explode',
    'free_explode',
    'bump_explode',
    'crip_explode',
];

function clearMeshSpheres(world: World, node: Node | null): void {
    if (node === null) {
        return;
    }
    if (node instanceof MeshNode) {
        node.data.sphere.fill(0);
    }
    for (const c of (node.data as { trans?: { children: string[] } }).trans?.children ?? []) {
        clearMeshSpheres(world, world.find(c));
    }
}

/** The bursts of caught gems, each an animated view spinning along its track. */
export class GemBursts {
    private views: ViewNode[][];
    private bursts: Burst[] = [];
    private scale: number[];
    private rotatePeriod: number;

    constructor(
        private world: World,
        cfg: GfxConfig,
        private geom: TnlGeom,
        s: number,
    ) {
        this.views = burstFamilies.map((family) => {
            const views: ViewNode[] = [];
            for (let i = 1; ; i++) {
                const v = world.find<ViewNode>(`${family} ${i}.view`);
                if (v === null) {
                    return views;
                }
                clearMeshSpheres(world, v);
                views.push(v);
            }
        });
        const meshScale = cfg.number('mesh_gem_scale', 1);
        this.scale = [meshScale * s, meshScale * s, s];
        this.rotatePeriod = cfg.number('gem_rotate_period', 2000);
    }

    /**
     * Bursts a caught gem, unless every burst is busy.
     *
     * @param track Track of the gem.
     * @param tick Song tick of the gem.
     * @param lateral Position across the track from 0 to 1.
     * @param ms Song time of the catch in milliseconds.
     * @param kind Power-up kind of the gem's bar, 0 for a plain gem.
     */
    public start(track: number, tick: number, lateral: number, ms: number, kind = 0): void {
        const views = this.views[kind] ?? [];
        if (views.length === 0 || this.bursts.length >= burstPoolSize) {
            return;
        }
        const view = views[Math.floor(Math.random() * views.length)];
        const turn = Math.floor(Math.random() * burstTurnChoices);
        const angle = (((ms * burstTurnsPerPeriod) / this.rotatePeriod + turn) * Math.PI) / 4;
        const c = Math.cos(angle);
        const sn = Math.sin(angle);
        const [sx, sy, sz] = this.scale;
        const spin = Float32Array.of(c * sx, sn * sx, 0, -sn * sy, c * sy, 0, 0, 0, sz, 0, 0, 0);
        this.bursts.push({ track, view, lateral, tick, startMs: ms, spin });
    }

    /** Ends every burst at once. */
    public reset(): void {
        this.bursts = [];
    }

    /**
     * Places, animates, and draws the bursts.
     *
     * @param ctx Draw list for the frame.
     * @param tick Song tick.
     * @param ms Song time in milliseconds.
     */
    public draw(ctx: DrawContext, tick: number, ms: number): void {
        this.bursts = this.bursts.filter((b) => {
            const elapsed = ms - b.startMs;
            if (elapsed >= burstLengthMs || elapsed < 0) {
                return false;
            }
            const t = elapsed / burstLengthMs;
            const at = b.tick + burstTravelTicks * t;
            if (tick - at > trailTicks) {
                return false;
            }
            if (elapsed === 0 || b.view.trans === null) {
                return true;
            }
            b.view.trans.local.set(
                compose(b.spin, this.geom.cellXfm(b.track, true, at, b.lateral)),
            );
            b.view.setFrame(burstFrames * t);
            b.view.updateWorld(null);
            b.view.draw(ctx);
            return true;
        });
    }
}
