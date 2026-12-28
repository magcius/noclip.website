import { mul43 } from './anim.js';
import * as Rnd from './rnd.js';
import { Matrix43 } from './rnd.js';
import { Difficulty, Instrument, Song, ticksPerBar, ticksPerBeat } from './midi.js';
import {
    DrawContext,
    Geometry,
    MeshNode,
    MultiMeshNode,
    Node,
    Particle,
    ParticleSysNode,
    World,
} from './scene.js';
import { TunnelNode } from './tunnel.js';

/** The order a song plays its MIDI sections in. */
export class PlayMap {
    private steps: number[];
    private order: number[];
    private windowStarts: number[] = [];
    private period: number;
    /** The sections of one pass, in play order. */
    public readonly pattern: number[];

    constructor(boundaries: number[], instances: number[], laps: number) {
        this.steps = [0, ...boundaries];
        const one = instances.length > 0 ? instances : boundaries.map((_, i) => i);
        this.pattern = one;
        this.order = [];
        for (let l = 0; l < laps; l++) {
            this.order.push(...one);
        }
        let n = 0;
        for (const s of this.order) {
            this.windowStarts.push(n);
            n += this.len(s);
        }
        this.period = Math.max(n, 1);
    }

    private len(s: number): number {
        return Math.max(1, (this.steps[s + 1] ?? this.steps[s] + 1) - this.steps[s]);
    }

    /** Bars in one pass through the song. */
    public get lengthBars(): number {
        return this.period;
    }

    private slot(songBar: number): { k: number; start: number } {
        const lap = Math.floor(songBar / this.period);
        const bar = songBar - lap * this.period;
        let k = this.order.length - 1;
        for (let i = 0; i < this.order.length; i++) {
            if (bar < this.windowStarts[i] + this.len(this.order[i])) {
                k = i;
                break;
            }
        }
        return { k, start: this.windowStarts[k] + lap * this.period };
    }

    /**
     * Maps a song bar to the MIDI bar it plays.
     *
     * @param songBar Zero-based bar of the song as played; later passes repeat the first.
     * @returns Zero-based MIDI bar.
     */
    public mapBar(songBar: number): number {
        const { k, start } = this.slot(songBar);
        const s = this.order[k];
        return this.steps[s] + ((songBar - start) % this.len(s));
    }

    /**
     * Finds the section of a song bar.
     *
     * @param songBar Zero-based bar of the song as played.
     * @returns MIDI section index.
     */
    public stepIndex(songBar: number): number {
        return this.order[this.slot(songBar).k];
    }

    /**
     * Finds where the next section starts.
     *
     * @param songBar Zero-based bar of the song as played.
     * @returns Song bar after the end of the bar's section.
     */
    public followingStepBar(songBar: number): number {
        const { k, start } = this.slot(songBar);
        return start + this.len(this.order[k]);
    }

    /**
     * Finds the place of a song bar's section in one pass of the pattern.
     *
     * @param songBar Zero-based bar of the song as played.
     * @returns Index into `pattern`.
     */
    public patternIndex(songBar: number): number {
        return this.slot(songBar).k % this.pattern.length;
    }

    /**
     * Finds where a song bar's section starts.
     *
     * @param songBar Zero-based bar of the song as played.
     * @returns Song bar of the section start.
     */
    public stepStartBar(songBar: number): number {
        return this.slot(songBar).start;
    }

    /**
     * Finds where a section starts in the MIDI.
     *
     * @param section MIDI section index.
     * @returns First MIDI bar of the section, or 0 for an unknown section.
     */
    public sectionStart(section: number): number {
        return this.steps[section] ?? 0;
    }

    /**
     * Measures a section.
     *
     * @param section MIDI section index.
     * @returns Section length in bars, at least 1.
     */
    public sectionLength(section: number): number {
        return this.len(section);
    }

    /** The MIDI bars the song's sections cover. */
    public get midiLength(): number {
        return this.steps[this.steps.length - 1];
    }

    /**
     * Tests whether a section starts at a MIDI bar.
     *
     * @param midiBar Zero-based MIDI bar.
     * @returns Whether a section boundary falls on the bar.
     */
    public isSectionStart(midiBar: number): boolean {
        return this.steps.includes(midiBar);
    }
}

/** How the game draws one gem. */
export const enum GemView {
    /** Not drawn. */
    Hidden,
    /** A hex gem of the track's free colour. */
    Free,
    /** A hex gem of the player's colour. */
    Player,
    /** A particle of the track's instrument. */
    Effect,
}

/** A track panel as the game draws it, or null when hidden. */
export interface PanelView {
    /** The panel material. */
    mat: string;
    /** The panel vertex colour. */
    color: ArrayLike<number>;
    /** The vertex colour animation over the panel, if one runs. */
    anim: Rnd.MeshAnim | null;
    /** The animation frame. */
    animFrame: number;
    /** The colour of the track's walls. */
    divider: ArrayLike<number>;
}

/** The game rules that decide what the tube shows while a player plays. */
export interface PlayRules {
    /**
     * Decides how a gem draws.
     *
     * @param track Track index.
     * @param songBar Zero-based bar of the song as played.
     * @param frame Song tick of the gem.
     * @param tick Current song tick.
     * @returns Gem appearance.
     */
    gemView(track: number, songBar: number, frame: number, tick: number): GemView;
    /**
     * Decides how a track's panel draws.
     *
     * @param track Track index.
     * @param songBar Zero-based bar of the song as played.
     * @param section MIDI section index the bar plays.
     * @param tick Current song tick.
     * @returns Panel appearance, or null when hidden.
     */
    panelView(track: number, songBar: number, section: number, tick: number): PanelView | null;
    /**
     * Tests whether a track's bar is locked to the player.
     *
     * @param track Track index.
     * @param songBar Zero-based bar of the song as played.
     * @returns Whether the bar is locked.
     */
    isLocked(track: number, songBar: number): boolean;
    /**
     * Flashes a gem that arrives at the playhead.
     *
     * @param pos World position of the gem.
     */
    flash(pos: ArrayLike<number>): void;
}

const gemLaneScale = 0.315;
const gemLaneBase = 0.185;
const horizonBars = 5;
const gemDropTicks = 240;
const nullDividerColor = [0, 0, 0.25, 1];
const whiteColor = [1, 1, 1, 1];
const panelMaterialCount = 4;
const boundaryLead = 2000;
const boundaryHold = 480;
const flashLeadFrames = 20;
const playerParticleColor = [0, 1, 0, 1];
const instrumentEffects: { [k: number]: string } = {
    [Instrument.Drums]: 'gem_drum.ps',
    [Instrument.Bass]: 'gem_bass.ps',
    [Instrument.Synth]: 'gem_synth.ps',
    [Instrument.Guitar]: 'gem_guitar.ps',
    [Instrument.Vocal]: 'gem_vox.ps',
    [Instrument.Fx]: 'gem_fx.ps',
};

/** The song's gems, track panels, and section gate on the tube. */
export class SongDisplay {
    private gemsByMidiBar: Map<number, { track: number; tick: number; gem: number }[]> = new Map();
    private hexLevels: MultiMeshNode[] = [];
    private playerLevels: MultiMeshNode[] = [];
    private effectSystems: (ParticleSysNode | null)[] = [];
    private flashed = new Set<string>();
    private cellKeys: string[] = [];
    /** The game rules while a player plays, or null to show every gem. */
    public rules: PlayRules | null = null;
    private gemMultiMeshes: MultiMeshNode[] = [];
    private boundaryView: Node | null;
    private boundaryStep = 0;
    private trackSections: Set<string> = new Set();
    private fullTrack = false;
    private gates: GateDraws | null = null;

    constructor(
        private world: World,
        private tunnel: TunnelNode,
        private song: Song,
        /** The song's play map. */
        public playMap: PlayMap,
        difficulty: Difficulty,
    ) {
        for (const n of world.nodes.values()) {
            if (n instanceof MultiMeshNode && /^gem_.*\d\.mm$/.test(n.name)) {
                n.xfms = [];
                this.gemMultiMeshes.push(n);
            }
        }
        for (let level = 0; ; level++) {
            const mm = world.find<MultiMeshNode>(`gem_hex_b${level}.mm`);
            if (mm === null) {
                break;
            }
            this.hexLevels.push(mm);
        }
        for (let level = 0; ; level++) {
            const mm = world.find<MultiMeshNode>(`gem_hex_g${level}.mm`);
            if (mm === null) {
                break;
            }
            this.playerLevels.push(mm);
        }
        for (const t of song.tracks) {
            this.effectSystems[t.scoreTrack] = world.find<ParticleSysNode>(
                instrumentEffects[t.instrument] ?? '',
            );
        }
        this.boundaryView = world.find('boundary.view');
        const ring = world.find('boundary_ring.mesh');
        if (this.boundaryView !== null && ring !== null) {
            this.gates = new GateDraws(world, ring, this.boundaryView, tunnel, playMap);
        }
        this.setDifficulty(difficulty);
        tunnel.onPlaceSlice = (s, slot) => this.refreshPanels(s, slot);
    }

    /**
     * Tests whether a track's bar is locked. A bar with no gems in the MIDI bar it plays is locked.
     *
     * @param track Track index.
     * @param songBar Zero-based bar of the song as played; negative bars are locked.
     * @returns Whether the bar is locked.
     */
    public isTrackBarLocked(track: number, songBar: number): boolean {
        if (this.rules !== null && !this.fullTrack) {
            return songBar < 0 || this.rules.isLocked(track, songBar);
        }
        return songBar < 0 || !this.trackSections.has(`${track}:${this.playMap.mapBar(songBar)}`);
    }

    /**
     * Shows the whole song at once, with every gem and a gate at every section, instead of the
     * game's window around the current tick.
     *
     * @param full Whether the whole song shows.
     */
    public setFullTrack(full: boolean): void {
        this.fullTrack = full;
        this.tunnel.setFullTrack(full ? this.playMap.lengthBars : 0);
        if (this.gates !== null) {
            this.gates.full = full;
        }
    }

    /** The node that draws the section gates, standing in for the gate ring in its view. */
    public get gateNode(): Node | null {
        return this.gates;
    }

    /**
     * Shows the gems of a difficulty.
     *
     * @param difficulty Difficulty whose gem spans are shown.
     */
    public setDifficulty(difficulty: Difficulty): void {
        this.gemsByMidiBar.clear();
        this.trackSections.clear();
        for (const t of this.song.tracks) {
            for (const g of t.spans[difficulty]) {
                const bar = Math.floor(g.tick / ticksPerBar);
                let list = this.gemsByMidiBar.get(bar);
                if (list === undefined) {
                    list = [];
                    this.gemsByMidiBar.set(bar, list);
                }
                list.push({ track: t.scoreTrack, tick: g.tick, gem: g.gem });
                this.trackSections.add(`${t.scoreTrack}:${bar}`);
            }
        }
        this.tunnel.invalidateSlices();
    }

    /** Forgets which gems have flashed, for a song played again. */
    public resetFlashes(): void {
        this.flashed.clear();
    }

    private refreshPanels(songBar: number, slot: number): void {
        const N = this.tunnel.data.ringCount;
        for (let track = 0; track < N; track++) {
            this.cellKeys[slot * N + track] = '';
        }
        const midiBar = this.playMap.mapBar(songBar);
        const section = this.playMap.stepIndex(songBar);
        for (let track = 0; track < N; track++) {
            const idx = slot * N + track;
            const enabled = songBar >= 0 && this.trackSections.has(`${track}:${midiBar}`);
            this.tunnel.cellShowing[idx] = enabled;
            if (enabled) {
                this.tunnel.cellMat[idx] = `tunnel mat${section % panelMaterialCount}`;
                this.tunnel.setCellColor(idx, whiteColor);
            }
            this.tunnel.setLaneDividerColor(track, songBar, nullDividerColor);
        }
    }

    private applyRules(rules: PlayRules, tick: number): void {
        const t = this.tunnel;
        const N = t.data.ringCount;
        for (let s = t.windowStart; s < t.windowStart + t.data.sliceCount; s++) {
            const slot = s % t.data.sliceCount;
            const section = this.playMap.stepIndex(s);
            for (let track = 0; track < N; track++) {
                const idx = slot * N + track;
                const view = s >= 0 ? rules.panelView(track, s, section, tick) : null;
                const animKey =
                    view !== null && view.anim !== null
                        ? `${view.anim.name}:${Math.floor(view.animFrame)}`
                        : ':';
                const key =
                    view === null ? `${s}` : `${s}:${view.mat}:${animKey}:${view.divider[1]}`;
                if (this.cellKeys[idx] === key) {
                    continue;
                }
                this.cellKeys[idx] = key;
                t.cellShowing[idx] = view !== null;
                t.setLaneDividerColor(track, s, view?.divider ?? nullDividerColor);
                if (view === null) {
                    continue;
                }
                t.cellMat[idx] = view.mat;
                t.setCellColor(idx, view.color);
                if (view.anim !== null) {
                    applyColorKeys(t.cells[idx], view.anim, view.animFrame);
                }
            }
        }
    }

    /**
     * Places the gems near a tick and moves the section gate.
     *
     * @param tick Current song tick.
     */
    public update(tick: number): void {
        for (const mm of this.gemMultiMeshes) {
            mm.xfms = [];
        }
        const rules = this.fullTrack ? null : this.rules;
        if (rules !== null) {
            this.applyRules(rules, tick);
        }
        const effects = new Map<ParticleSysNode, Particle[]>();
        for (const ps of this.effectSystems) {
            if (ps) {
                effects.set(ps, []);
            }
        }
        const players: Matrix43[][] = this.playerLevels.map(() => []);
        const curBar = Math.floor(tick / ticksPerBar);
        const levels: Matrix43[][] = this.hexLevels.map(() => []);
        const first = this.fullTrack ? 0 : Math.max(0, curBar - 1);
        const last = this.fullTrack ? this.playMap.lengthBars : curBar + horizonBars + 1;
        for (let songBar = first; songBar < last; songBar++) {
            const midiBar = this.playMap.mapBar(songBar);
            const gems = this.gemsByMidiBar.get(midiBar);
            if (gems === undefined) {
                continue;
            }
            for (const g of gems) {
                const frame = songBar * ticksPerBar + (g.tick - midiBar * ticksPerBar);
                if (!this.fullTrack && tick - frame > gemDropTicks) {
                    continue;
                }
                const view =
                    rules !== null ? rules.gemView(g.track, songBar, frame, tick) : GemView.Free;
                if (view === GemView.Hidden) {
                    continue;
                }
                const xfm = this.tunnel.ringXfm(g.track, frame, g.gem * gemLaneScale + gemLaneBase);
                if (rules !== null && view !== GemView.Free && frame - tick < flashLeadFrames) {
                    const key = `${g.track}:${frame}:${g.gem}`;
                    if (!this.flashed.has(key)) {
                        this.flashed.add(key);
                        rules.flash(xfm.subarray(9, 12));
                    }
                }
                const ps = this.effectSystems[g.track];
                if (view === GemView.Effect && ps) {
                    effects.get(ps)!.push(effectParticle(xfm, ps.data.size[0]));
                    continue;
                }
                const target =
                    view === GemView.Player && this.playerLevels.length > 0 ? players : levels;
                let level = 0;
                while (
                    !this.fullTrack &&
                    level < target.length - 1 &&
                    !(tick + this.lodDistance(level) < frame)
                ) {
                    level++;
                }
                target[level].push(xfm);
            }
        }
        this.hexLevels.forEach((mm, i) => (mm.xfms = levels[i]));
        this.playerLevels.forEach((mm, i) => (mm.xfms = players[i]));
        for (const [ps, live] of effects) {
            ps.live = live;
        }
        if (this.gates !== null) {
            this.gates.tick = tick;
        }
        if (!this.fullTrack) {
            this.updateBoundary(tick);
        }
    }

    private lodDistance(level: number): number {
        return this.hexLevels[level].mesh?.data.minScreen ?? 0;
    }

    private updateBoundary(tick: number): void {
        const v = this.boundaryView;
        if (v === null || v.trans === null) {
            return;
        }
        if (tick < 0) {
            this.boundaryStep = 0;
        }
        while (tick - this.boundaryStep * ticksPerBar > boundaryHold) {
            this.boundaryStep = this.playMap.followingStepBar(this.boundaryStep);
        }
        v.trans.local.set(this.tunnel.pathXfm(this.boundaryStep * ticksPerBar));
        v.setFrame(tick - this.boundaryStep * ticksPerBar + boundaryLead);
        if (v.trans.parent === null) {
            v.updateWorld(null);
        }
    }
}

function effectParticle(xfm: Matrix43, size: number): Particle {
    return {
        birth: -Infinity,
        death: Infinity,
        pos: xfm.slice(9, 12),
        prevPos: xfm.slice(9, 12),
        vel: new Float32Array(3),
        col: Float32Array.from(playerParticleColor),
        colVel: new Float32Array(4),
        size,
        bubbleFreq: 0,
        bubblePhase: 0,
        bubbleSize: new Float32Array(3),
    };
}

function applyColorKeys(g: Geometry, anim: Rnd.MeshAnim, frame: number): void {
    const keys = anim.colors;
    if (keys.length === 0) {
        return;
    }
    let i = 0;
    while (i < keys.length - 1 && keys[i + 1].frame <= frame) {
        i++;
    }
    const a = keys[i];
    const b = keys[Math.min(i + 1, keys.length - 1)];
    const w =
        b.frame > a.frame ? Math.min(Math.max((frame - a.frame) / (b.frame - a.frame), 0), 1) : 0;
    const n = Math.min(g.verts.length / Rnd.meshVertexFloats, a.value.length / 4);
    for (let v = 0; v < n; v++) {
        for (let c = 0; c < 4; c++) {
            g.verts[v * Rnd.meshVertexFloats + 6 + c] *=
                a.value[v * 4 + c] * (1 - w) + b.value[v * 4 + c] * w;
        }
    }
    g.version++;
}

class GateDraws extends Node {
    public full = false;
    public tick = 0;
    private pools: Map<Geometry, Geometry>[] = [];

    constructor(
        world: World,
        private ring: Node,
        private view: Node,
        private tunnel: TunnelNode,
        private playMap: PlayMap,
    ) {
        super(world, {
            className: 'View',
            name: '[section gates]',
            anim: null,
            trans: null,
            draw: null,
        });
    }

    public override drawShowing(ctx: DrawContext): boolean {
        if (!this.full) {
            this.ring.draw(ctx);
            return true;
        }
        const t = this.view.trans;
        if (t === null) {
            return true;
        }
        const saved = t.local.slice();
        let gate = 0;
        let next = 0;
        for (let bar = 0; bar < this.playMap.lengthBars; bar = next, gate++) {
            next = this.playMap.followingStepBar(bar);
            if (next <= bar) {
                break;
            }
            t.local.set(this.tunnel.pathXfm(bar * ticksPerBar));
            this.view.setFrame(this.tick - bar * ticksPerBar + boundaryLead);
            this.view.updateWorld(null);
            const sub = new DrawContext();
            sub.cam = ctx.cam;
            sub.env = ctx.env;
            this.ring.draw(sub);
            const pool = (this.pools[gate] ??= new Map());
            for (const cmd of sub.mainCommands) {
                if (cmd.kind === 'mesh') {
                    let copy = pool.get(cmd.geometry);
                    if (copy === undefined) {
                        copy = new Geometry(
                            cmd.geometry.verts.slice(),
                            cmd.geometry.faces,
                            cmd.geometry.edges,
                        );
                        pool.set(cmd.geometry, copy);
                    } else {
                        copy.verts.set(cmd.geometry.verts);
                        copy.version++;
                    }
                    ctx.commands.push({ ...cmd, geometry: copy });
                } else {
                    ctx.commands.push(cmd);
                }
            }
        }
        t.local.set(saved);
        this.view.updateWorld(null);
        return true;
    }
}

const turnStep = 0.15;
const turnPerTrack = 0.125;
const introEndFrame = -1920;
const framesPerTarget = 100;
const targetCount = 3;
const hitResetUpdates = 10;
const hitFramesPerUpdate = 2;
const idleHitCount = 1e8;

/** The track kinds the pointer shows an icon for. */
export const enum PointerKind {
    /** The catcher, with no pointer icon. */
    Catch,
    /** The freestyle axe. */
    Axe,
    /** The scratch plate. */
    Scratch,
    /** The voice target. */
    Vocal,
}

const pointerMeshes: { [k: number]: string[] } = {
    [PointerKind.Axe]: ['axe', 'plate'],
    [PointerKind.Scratch]: ['scratch', 'plate'],
    [PointerKind.Vocal]: ['vox', 'tgt'],
};

/** The player's activator, with the catcher turned toward the current track, and its intro. */
export class ActivatorDisplay {
    private angle = 0;
    private targetAngle = 0;
    private rotView: Node | null;
    private mesh: Node | null;
    private introView: Node | null;
    private catcher: Node | null;
    private pointer: Node | null;
    private introPlaying = true;
    private targets: (MeshNode | null)[] = [];
    private upMat: string;
    private downMat: string;
    private target = 0;
    private hitCount = idleHitCount;

    constructor(
        private world: World,
        private localView: Node | null,
        colorLetter: string,
    ) {
        this.rotView = world.find('activator rot0');
        this.mesh = world.find('activator0');
        this.introView = world.find(`act_${colorLetter} intro.view`);
        this.catcher = world.find(`catcher_${colorLetter}`);
        const pointer = world.find(`ptr_${colorLetter}`);
        this.pointer = pointer;
        this.upMat = `act_${colorLetter} tar up.mat`;
        this.downMat = `act_${colorLetter} tar dn.mat`;
        for (let i = 0; i < targetCount; i++) {
            this.targets.push(world.find<MeshNode>(`act_${colorLetter}tar${i}.mesh`));
        }
        const fx = world.find('activator fx0');
        if (fx !== null && fx.trans !== null) {
            fx.draws = [];
            for (const c of fx.trans.children) {
                c.parent = null;
            }
            fx.trans.children = [];
            for (const n of [this.catcher, pointer]) {
                if (n === null) {
                    continue;
                }
                fx.draws.push(n);
                if (n.trans !== null) {
                    fx.trans.children.push(n.trans);
                    n.trans.parent = fx.trans;
                }
            }
        }
        if (pointer !== null) {
            for (const d of pointer.draws) {
                d.showing = false;
            }
        }
        if (this.mesh !== null) {
            this.mesh.showing = false;
        }
        if (this.rotView !== null) {
            this.localView?.draws.push(this.rotView);
        }
    }

    /**
     * Shows or hides the activator and every attached part.
     *
     * @param visible Whether the activator shows.
     */
    public setVisible(visible: boolean): void {
        if (this.rotView !== null) {
            this.rotView.showing = visible;
        }
    }

    /**
     * Turns toward a track.
     *
     * @param track Track index to face.
     */
    public moveToTrack(track: number): void {
        this.targetAngle = (1 - track * turnPerTrack) * 2 * Math.PI;
    }

    /**
     * Shows the catcher on a catch track, or the pointer icon of another kind.
     *
     * @param kind Kind of the current track.
     */
    public setKind(kind: PointerKind): void {
        if (this.catcher !== null) {
            this.catcher.showing = kind === PointerKind.Catch;
        }
        const shown = (pointerMeshes[kind] ?? []).map((m) => `${this.pointer?.name}_${m}.mesh`);
        for (const d of this.pointer?.draws ?? []) {
            d.showing = shown.includes(d.name);
        }
    }

    /**
     * Presses a catcher target down. Nothing happens while the catcher is hidden.
     *
     * @param target Index of the target, matching the gem lane.
     */
    public hit(target: number): void {
        if (this.catcher === null || !this.catcher.showing) {
            return;
        }
        this.setTargetMats();
        const mesh = this.targets[target];
        if (mesh) {
            mesh.mat = this.world.mat(this.downMat);
        }
        this.target = target;
        this.hitCount = 0;
    }

    private setTargetMats(): void {
        for (const t of this.targets) {
            if (t) {
                t.mat = this.world.mat(this.upMat);
            }
        }
    }

    /**
     * Steps the turn, the intro, and the catcher pose.
     *
     * @param tick Current song tick.
     * @param updates Game updates elapsed since the previous call.
     */
    public update(tick: number, updates = 0): void {
        if (this.targetAngle !== this.angle) {
            let d = (this.targetAngle - this.angle + Math.PI) % (2 * Math.PI);
            if (d < 0) {
                d += 2 * Math.PI;
            }
            d -= Math.PI;
            const step = d > 0 ? turnStep : -turnStep;
            this.angle = Math.abs(d) < Math.abs(step) ? this.targetAngle : this.angle + step;
            const m = this.rotView?.trans?.local;
            if (m !== undefined) {
                const c = Math.cos(this.angle);
                const s = Math.sin(this.angle);
                m.set([c, 0, -s, 0, 1, 0, s, 0, c], 0);
            }
        }
        if (this.introPlaying) {
            this.introView?.setFrame(tick);
            if (this.introView !== null) {
                this.introView.showing = tick <= 0;
            }
            if (tick > introEndFrame && this.mesh !== null && !this.mesh.showing) {
                this.mesh.showing = true;
                if (this.localView !== null && this.rotView !== null) {
                    this.localView.draws = this.localView.draws.filter((n) => n !== this.rotView);
                }
            }
            if (tick > 0) {
                this.introPlaying = false;
            }
        }
        const before = this.hitCount;
        this.hitCount += updates;
        if (before < hitResetUpdates && this.hitCount >= hitResetUpdates) {
            this.setTargetMats();
        }
        if (tick >= 0) {
            this.catcher?.setFrame(
                this.target * framesPerTarget +
                    Math.min(this.hitCount * hitFramesPerUpdate, framesPerTarget),
            );
        }
    }
}

const markerCount = 16;
const markerSpacing = 240;
const markerRowLength = 3840;
const markerRecycleDistance = 480;
const markerMaxAlpha = 0.8;
const markerTangentScale = 0.97;
const markerCentreLane = 0.5;

interface Marker {
    frame: number;
    source: Rnd.Mesh;
    geometry: Geometry;
}

/** The beat markers placed along the camera's track ahead of the now line. */
export class GridMarkers extends Node {
    private markers: Marker[] = [];
    /** Track the markers lie on. */
    public track = 0;

    constructor(
        world: World,
        private tunnel: TunnelNode,
        private isTrackBarLocked: (track: number, bar: number) => boolean,
    ) {
        super(world, {
            className: 'View',
            name: '[grid markers]',
            anim: null,
            trans: null,
            draw: null,
        });
        const beat = world.find<MeshNode>('grid4');
        const offBeat = world.find<MeshNode>('grid8');
        for (let i = 0; i < markerCount; i++) {
            const frame = i * markerSpacing;
            const onBeat = frame % ticksPerBar === 0 || frame % ticksPerBeat === 0;
            const src = onBeat ? beat : offBeat;
            if (src === null || src.geometry === null) {
                continue;
            }
            this.markers.push({
                frame,
                source: src.data,
                geometry: new Geometry(
                    src.geometry.verts.slice(),
                    src.geometry.faces,
                    src.geometry.edges,
                ),
            });
        }
    }

    /**
     * Recycles passed markers to the far end and fades them by distance.
     *
     * @param tick Current song tick.
     */
    public update(tick: number): void {
        for (const m of this.markers) {
            if (tick - m.frame > markerRecycleDistance) {
                m.frame += markerRowLength;
            }
            const alpha = Math.min(
                markerMaxAlpha,
                (markerRowLength - m.frame + tick) / ticksPerBar,
            );
            const v = m.geometry.verts;
            for (let i = 0; i < v.length; i += Rnd.meshVertexFloats) {
                v.set([1, 1, 1, alpha], i + 6);
            }
            m.geometry.version++;
        }
    }

    /**
     * Draws every marker whose bar is not locked.
     *
     * @param ctx Draw context that receives the commands.
     * @returns Always true.
     */
    public override drawShowing(ctx: DrawContext): boolean {
        for (const m of this.markers) {
            if (this.isTrackBarLocked(this.track, Math.floor(m.frame / ticksPerBar))) {
                continue;
            }
            ctx.commands.push({
                kind: 'mesh',
                geometry: m.geometry,
                lod: 0,
                xfm: this.projectSection(this.track, m.frame),
                mat: this.world.mat(m.source.mat),
                zMode: m.source.zMode,
                zFunc: m.source.zFunc,
                sphere: new Float32Array(4),
                multiMesh: false,
                cam: ctx.cam,
                env: ctx.env,
            });
        }
        return true;
    }

    private projectSection(ring: number, frame: number): Matrix43 {
        const N = this.tunnel.data.ringCount;
        const r = this.tunnel.rings[ring % N];
        const a = this.tunnel.rings[ring % N].T;
        const b = this.tunnel.rings[(ring + 1) % N].T;
        const t = [0, 1, 2].map(
            (c) => (a[c] * (1 - markerCentreLane) + b[c] * markerCentreLane) * markerTangentScale,
        );
        const local = Float32Array.from([...r.X, ...r.Y, ...r.Z, ...t]);
        mul43(local, local, this.tunnel.pathXfm(frame));
        return local;
    }
}
