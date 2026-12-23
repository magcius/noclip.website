import { mat3, quat } from 'gl-matrix';
import { identity43, mul43, transformPoint43 } from '../Frequency/anim.js';
import * as Rnd from '../Frequency/rnd.js';
import {
    CamNode,
    DrawContext,
    MeshNode,
    Node,
    RtMat,
    TextNode,
    TransAnimNode,
    ViewNode,
    World,
} from '../Frequency/scene.js';
import { DataArray, findArray, findNumber, findNumbers, findSymbol } from './dta.js';
import type { FreqAvatar } from './freqs.js';

/** One arena's songs, in the order the front end lists them. */
export interface MetaArenaSongs {
    /** The arena. */
    name: string;
    /** The songs. */
    songs: {
        /** The song's key. */
        key: string;
        /** The song's type, such as the training song. */
        type: number;
        /** The lowest skill level that lists the song. */
        skill: number;
        /** Whether game mode lists the song. */
        game: boolean;
        /** The song's tempo in beats per minute. */
        bpm: number;
    }[];
}

/** The front-end HUD descriptions, strings, and song data the extractor records. */
export interface MetaUiInfo {
    /** The style entries of the HUD description. */
    styles: DataArray[];
    /** The screen entries the solo path shows. */
    screens: DataArray[];
    /** The panel entries of the solo path's screens. */
    panels: DataArray[];
    /** The text objects each panel's file loads. */
    texts: {
        /** The text objects of a panel. */
        [panel: string]: string[];
    };
    /** The localised strings the HUD reads. */
    text: {
        /** The localised string of a token. */
        [token: string]: string;
    };
    /** The songs of each arena. */
    arenas: MetaArenaSongs[];
    /** The band picture file of the songs the song screen focuses first. */
    bands: {
        /** The band picture file of a song. */
        [song: string]: string;
    };
    /** The default panel entry and exit frames. */
    enterExit: DataArray;
    /** The projector settings of the screens. */
    freqScreen: DataArray;
    /** The projector settings of the panels. */
    freqPanel: DataArray;
    /** The fonts of the help text marks. */
    helpFonts: DataArray;
    /** The space between help text runs. */
    helpOffset: number;
    /** The scores that unlock each arena's bonus, by skill. */
    arenaScores: DataArray;
}

/** The state of the player's game the HUD shows. */
export interface MetaProfile {
    /** The player's FreQ name, or null for none. */
    freq: string | null;
    /** The skill level. */
    skill: number;
    /** The arena chosen on the arena screen. */
    arena: string;
}

/** What the HUD reports to the scene behind it. */
export interface MetaUiHost {
    /**
     * Reports that a panel moved its focus to a component.
     *
     * @param component Component with focus, or an empty string for none.
     * @param panel Panel whose focus moved.
     */
    focusChanged(component: string, panel: string): void;
}

const enum CompState {
    Normal = 0,
    Selected = 1,
    Disabled = 2,
}

const enum PanelState {
    Shown = 0,
    Hidden = 1,
    Entering = 2,
    Exiting = 3,
}

const idleFrame = 9999.999;
const earliestStart = 1e-6;
const textSuffix = '.txt';
const typeIndex = 0;
const nameIndex = 1;
const firstEntryIndex = 2;
const buttonStyleIndex = 2;
const buttonBaseIndex = 3;
const labelBaseIndex = 2;
const labelStyleIndex = 3;
const helpTextCount = 7;
const defaultHelpFont = 'F1';
const titleMinWidth = 119;
const titleWidthRange = 314;
const titleFrames = 100;
const songButtonCount = 6;
const songTypeTutorial = 4;
const tutorialArena = 'Tutorial';
const songExitDelayMs = 100;
const firstSkillRow = 1;
const half = 0.5;
const translationIndex = 9;
const basisYIndex = 3;
const basisZIndex = 6;
const radiansToDegrees = 180 / Math.PI;
const approxGlyphWidth = 0.55;
const gizmoScreenMat = 'freqscreen.mat';
const gizmoMovieTex = 'gizmo movie.tex';
const skillTokens = ['skill_easy', 'skill_norm', 'skill_exp', 'skill_insane'];
const skillButtons = ['novice_but', 'intermediate_but', 'advanced_but', 'insane_but'];
const gizmoOffsetKeys = ['panel_gizmo_offset_1', 'panel_gizmo_offset_2', 'panel_gizmo_offset_3'];

function byName(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

function format(fmt: string, ...args: (string | number)[]): string {
    let i = 0;
    return fmt.replace(/%[sd]/g, (m) => {
        const v = args[i++];
        return m === '%d' ? String(Math.trunc(Number(v ?? 0))) : String(v ?? '');
    });
}

function textWidth(text: TextNode, s: string): number {
    const measured = (text as TextNode & { measureWidth?(s: string): number }).measureWidth?.(s);
    if (measured !== undefined) {
        return measured;
    }
    const font = text.world.manager.find<Rnd.Font>(text.data.font, 'Font');
    return font === null ? 0 : s.length * (font.size * approxGlyphWidth + font.space);
}

function setFont(text: TextNode, font: string | null): void {
    if (font === null || text.data.font === font) {
        return;
    }
    text.data = { ...text.data, font };
    text.setText(text.text);
}

function bounds(mesh: MeshNode): { lo: Float32Array; hi: Float32Array } | null {
    const v = mesh.vertsOwner.geometry?.verts;
    if (v === undefined || v.length === 0) {
        return null;
    }
    const lo = Float32Array.of(Infinity, Infinity, Infinity);
    const hi = Float32Array.of(-Infinity, -Infinity, -Infinity);
    for (let i = 0; i < v.length; i += Rnd.meshVertexFloats) {
        for (let c = 0; c < 3; c++) {
            lo[c] = Math.min(lo[c], v[i + c]);
            hi[c] = Math.max(hi[c], v[i + c]);
        }
    }
    return { lo, hi };
}

class Style {
    public mats: (string | null)[] = [null, null, null];
    public fonts: (string | null)[] = [null, null, null];

    constructor(
        public name: string,
        data: DataArray,
    ) {
        ['normal', 'selected', 'grey'].forEach((key, i) => {
            const s = findArray(data, key);
            if (s !== null) {
                this.mats[i] = s[1] as string;
                this.fonts[i] = s[2] as string;
            }
        });
    }
}

class Component {
    public state = CompState.Normal;
    public showing = true;

    constructor(
        public name: string,
        public style: Style | null,
        public text: TextNode | null,
        public mesh: MeshNode | null,
        private button: boolean,
    ) {
        this.apply();
    }

    private apply(): void {
        if (this.style === null) {
            return;
        }
        if (this.text !== null) {
            setFont(this.text, this.style.fonts[this.state]);
        }
        if (this.mesh !== null && this.button) {
            const mat = this.style.mats[this.state];
            if (mat !== null) {
                this.mesh.mat = this.mesh.world.mat(mat);
            }
        }
    }

    public setState(state: CompState, force = false): void {
        if (!force && state === this.state) {
            return;
        }
        this.state = state;
        this.apply();
    }

    public setStyle(style: Style | null): void {
        this.style = style;
        this.apply();
    }

    public setText(s: string): void {
        this.text?.setText(s);
    }

    public setShowing(showing: boolean): void {
        this.showing = showing;
        if (this.text !== null) {
            this.text.showing = showing;
        }
        if (this.mesh !== null && this.button) {
            this.mesh.showing = showing;
        }
    }
}

class Panel {
    public components = new Map<string, Component>();
    public focus: Component | null = null;
    public state = PanelState.Hidden;
    public frame = idleFrame;
    public view: ViewNode | null;
    public texts: TextNode[] = [];
    public navigator: Component[][] = [];
    private stepRow: Component[] | null = null;
    private stepHorizontal = false;
    private loopAnim: Node | null;
    private enterExitAnim: Node | null;
    public panelMesh: Node | null;
    public bgMesh: MeshNode | null;
    public gizmoOffset: number;
    private transitionStart = 0;
    private shownFrame: number;
    private hiddenFrame: number;
    private enterMs: number;
    private exitMs: number;
    private enterReversed: boolean;
    private exitReversed: boolean;
    private enterStartFrame: number;
    private exitStartFrame: number;
    private matEntering = true;
    private matStart = 0;

    constructor(
        public ui: MetaUi,
        public name: string,
        public type: string,
        public data: DataArray,
    ) {
        const w = ui.world;
        this.view = w.find<ViewNode>(`${name}.view`);
        this.loopAnim = w.find(`${name}_always.anim`);
        this.enterExitAnim = w.find(`${name}_enterexit.anim`);
        this.panelMesh = w.find(`${name}_panel.mesh`);
        this.bgMesh = w.find<MeshNode>(`${name}_bg.mesh`);
        this.gizmoOffset = findNumber(data, 'gizmoOffsetIndex') ?? 0;
        const frames = findArray(data, 'panel_enter_exit') ?? ui.info.enterExit;
        const frame = (key: string) =>
            findNumber(frames, key) ?? findNumber(ui.info.enterExit, key) ?? 0;
        const enterStart = frame('enter_start_frame');
        const enterStop = frame('enter_stop_frame');
        const exitStart = frame('exit_start_frame');
        const exitStop = frame('exit_stop_frame');
        this.hiddenFrame = exitStop;
        this.shownFrame = enterStop;
        this.enterMs = Math.abs(enterStop - enterStart);
        this.exitMs = Math.abs(exitStop - exitStart);
        this.enterReversed = enterStop < enterStart;
        this.exitReversed = exitStop < exitStart;
        this.enterStartFrame = enterStart;
        this.exitStartFrame = exitStart;

        for (const n of ui.info.texts[name] ?? []) {
            const t = w.find<TextNode>(n);
            if (t === null) {
                continue;
            }
            this.texts.push(t);
            t.showing = false;
            const token = n.endsWith(textSuffix) ? n.slice(0, -textSuffix.length) : n;
            const s = ui.info.text[token];
            if (s !== undefined) {
                t.setText(s);
            }
        }

        let focusName: string | null = null;
        for (const e of data.slice(firstEntryIndex)) {
            if (!Array.isArray(e) || typeof e[typeIndex] !== 'string') {
                continue;
            }
            const kind = e[typeIndex] as string;
            const compName = String(e[nameIndex]);
            if (kind === 'button_comp' || kind === 'lrbutton_comp') {
                const base = e.length > buttonBaseIndex ? String(e[buttonBaseIndex]) : compName;
                this.components.set(
                    compName,
                    new Component(
                        compName,
                        ui.styles.get(String(e[buttonStyleIndex])) ?? null,
                        w.find<TextNode>(`${name}_${base}.txt`),
                        w.find<MeshNode>(`${name}_${base}.mesh`),
                        true,
                    ),
                );
            } else if (kind === 'label_comp') {
                const base = e.length > labelBaseIndex ? String(e[labelBaseIndex]) : compName;
                const style =
                    e.length > labelStyleIndex
                        ? (ui.styles.get(String(e[labelStyleIndex])) ?? null)
                        : null;
                this.components.set(
                    compName,
                    new Component(
                        compName,
                        style,
                        w.find<TextNode>(`${name}_${base}.txt`),
                        null,
                        false,
                    ),
                );
            } else if (kind === 'focus' && focusName === null) {
                focusName = compName;
            } else if (kind === 'navigator') {
                for (const row of (e as DataArray).slice(1)) {
                    if (!Array.isArray(row)) {
                        continue;
                    }
                    const comps = row
                        .slice(1)
                        .map((c) => this.components.get(String(c)))
                        .filter((c): c is Component => c !== undefined);
                    this.navigator.push(comps);
                    if (
                        row[0] === 'horizontal'
                            ? this.stepRow === null || !this.stepHorizontal
                            : this.stepRow === null
                    ) {
                        this.stepHorizontal = row[0] === 'horizontal';
                        this.stepRow = comps;
                    }
                }
            }
        }
        this.components = new Map([...this.components].sort((a, b) => byName(a[0], b[0])));
        if (type === 'song_pic_panel') {
            const picture = w.find(`${name}.mesh`);
            if (picture !== null) {
                picture.showing = false;
            }
        }
        this.focus =
            (focusName !== null ? this.components.get(focusName) : undefined) ??
            this.components.values().next().value ??
            null;
        for (const row of this.navigator) {
            this.highlight(null, row);
        }
    }

    public find(name: string): Component | null {
        return this.components.get(name) ?? null;
    }

    public step(forward: boolean): void {
        const row = this.stepRow;
        const index = row !== null && this.focus !== null ? row.indexOf(this.focus) : -1;
        if (row === null || index < 0) {
            return;
        }
        for (let next = index; ;) {
            next = (((next + (forward ? 1 : -1)) % row.length) + row.length) % row.length;
            if (next === index) {
                return;
            }
            const c = row[next];
            if (c.state !== CompState.Disabled && c.showing) {
                this.setFocus(c);
                return;
            }
        }
    }

    public setTextsShowing(showing: boolean): void {
        for (const t of this.texts) {
            t.showing = showing;
        }
    }

    private highlight(focus: Component | null, row: Component[]): void {
        for (const c of row) {
            if (c.state !== CompState.Disabled) {
                c.setState(c === focus ? CompState.Selected : CompState.Normal);
            }
        }
    }

    public setFocus(c: Component | null): void {
        if (c === this.focus) {
            return;
        }
        this.ui.focusChanged(this, c);
        for (const row of this.navigator) {
            this.highlight(c, row);
        }
        this.focus = c;
    }

    public enter(time: number): void {
        this.setTextsShowing(true);
        this.matEntering = true;
        if (this.state === PanelState.Shown) {
            this.ui.matEnterExit?.setFrame(this.shownFrame);
        } else {
            this.matStart = time;
        }
        if (this.state === PanelState.Exiting) {
            this.transitionStart =
                time + this.enterMs * ((time - this.transitionStart) / this.exitMs - 1);
            if (this.transitionStart === 0) {
                this.transitionStart = earliestStart;
            }
            this.state = PanelState.Entering;
        } else if (this.state === PanelState.Hidden) {
            this.transitionStart = time === 0 ? earliestStart : time;
            this.state = PanelState.Entering;
            const f = this.focus;
            this.focus = null;
            this.setFocus(f);
        }
    }

    public exit(time: number): void {
        this.matEntering = false;
        if (this.state === PanelState.Hidden) {
            this.ui.matEnterExit?.setFrame(this.hiddenFrame);
        } else {
            this.matStart = time;
        }
        if (this.state === PanelState.Entering) {
            this.state = PanelState.Exiting;
            this.transitionStart =
                time + this.exitMs * ((time - this.transitionStart) / this.enterMs - 1);
        } else if (this.state === PanelState.Shown) {
            this.state = PanelState.Exiting;
            this.transitionStart = time;
        }
    }

    public get animating(): boolean {
        return this.transitionStart !== 0;
    }

    private computeFrame(time: number): number {
        if (this.transitionStart === 0) {
            return idleFrame;
        }
        const elapsed = time - this.transitionStart;
        if (this.state === PanelState.Entering) {
            if (this.enterMs < elapsed) {
                this.transitionStart = 0;
                this.state = PanelState.Shown;
                return this.shownFrame;
            }
            return this.enterReversed
                ? this.enterStartFrame - elapsed
                : elapsed + this.enterStartFrame;
        }
        if (this.exitMs < elapsed) {
            this.transitionStart = 0;
            this.state = PanelState.Hidden;
            this.setTextsShowing(false);
            return this.hiddenFrame;
        }
        return this.exitReversed ? this.exitStartFrame - elapsed : elapsed + this.exitStartFrame;
    }

    public poll(time: number): void {
        this.loopAnim?.setFrame(time);
        this.frame = this.computeFrame(time);
        if (this.frame !== idleFrame) {
            this.enterExitAnim?.setFrame(this.frame);
            const anim = this.ui.panelAnim;
            if (anim !== null && this.panelMesh !== null) {
                anim.target = this.panelMesh;
                anim.setFrame(this.frame);
            }
        }
        this.view?.updateWorld(null);
    }

    public draw(ctx: DrawContext, time: number): void {
        this.ui.matAlways?.setFrame(time);
        const mat = this.ui.matEnterExit;
        if (this.matStart !== 0) {
            let f = time - this.matStart;
            let stop = this.ui.matEnterStop;
            if (!this.matEntering) {
                f += this.ui.matExitStart;
                stop = this.ui.matExitStop;
            }
            if (stop < f) {
                this.matStart = 0;
                f = stop;
            }
            mat?.setFrame(f);
        } else {
            mat?.setFrame(this.matEntering ? this.ui.matEnterStop : this.ui.matExitStop);
        }
        if (this.state !== PanelState.Hidden) {
            this.view?.draw(ctx);
        }
    }
}

class Screen {
    public panels: Panel[];
    public focusPanel: Panel | null;
    public gizmoPos: Float32Array;
    public gizmoRot: quat;
    public noGizmo: boolean;
    public next: Screen | null = null;
    public prev: Screen | null = null;
    public exitAt = 0;
    public pendingExit: Screen | null = null;

    constructor(
        ui: MetaUi,
        public name: string,
        public type: string,
        data: DataArray,
    ) {
        const names = (findArray(data, 'panels') ?? [])
            .slice(1)
            .filter((p): p is string => typeof p === 'string');
        this.panels = names
            .map((p) => ui.panels.get(p))
            .filter((p): p is Panel => p !== undefined)
            .sort((a, b) => byName(a.name, b.name));
        const focus = findSymbol(data, 'focus');
        this.focusPanel =
            (focus !== null ? ui.panels.get(focus) : undefined) ?? this.panels[0] ?? null;
        this.gizmoPos = Float32Array.from(
            findNumbers(data, 'gizmoOrig').concat([0, 0, 0]).slice(0, 3),
        );
        const rot = findNumbers(data, 'gizmoRot').concat([0, 0, 0]);
        this.gizmoRot = quat.fromEuler(
            quat.create(),
            rot[0] * radiansToDegrees,
            rot[1] * radiansToDegrees,
            rot[2] * radiansToDegrees,
        );
        this.noGizmo = (findNumber(data, 'no_gizmo') ?? 0) !== 0;
    }

    public get transition(): boolean {
        return this.type === 'transition_screen';
    }
}

/**
 * The front-end projector with its frame, lights, particles, and screen, showing the player's FreQ
 * or an idle movie.
 */
export class Gizmo {
    /** Whether the projector is drawn. */
    public showing = true;
    private view: ViewNode | null;
    private mesh: MeshNode | null;
    private pos = new Float32Array(3);
    private rot = quat.create();
    private fromPos = new Float32Array(3);
    private fromRot = quat.create();
    private moveStart = 0;
    private beginFrame: number;
    private animStart: number;
    private animEnd: number;
    private severity: number;
    private screen: RtMat | null;
    private avatar: FreqAvatar | null = null;
    private songTick = 0;

    constructor(world: World, /** The projector settings of the screens. */ config: DataArray) {
        this.view = world.find<ViewNode>('gizmo.view');
        this.mesh = world.find<MeshNode>('gizmo.mesh');
        this.beginFrame = findNumber(config, 'panel_gizmo_begin_frame') ?? 0;
        this.animStart = findNumber(config, 'panel_gizmo_anim_start') ?? 0;
        this.animEnd = findNumber(config, 'panel_gizmo_anim_end') ?? 0;
        this.severity = findNumber(config, 'panel_gizmo_interp_severity') ?? 1;
        this.screen = world.mat(gizmoScreenMat);
        this.setAvatar(null);
    }

    /**
     * Shows a FreQ on the screen.
     *
     * @param avatar FreQ to show, or null for the idle movie.
     */
    public setAvatar(avatar: FreqAvatar | null): void {
        this.avatar = avatar;
        if (this.screen === null || this.screen.stages.length === 0) {
            return;
        }
        this.screen.stages[0].tex = avatar?.targetTex ?? gizmoMovieTex;
        this.screen.data = {
            ...this.screen.data,
            blend: avatar !== null ? Rnd.Blend.SrcAlpha : Rnd.Blend.Add,
        };
    }

    private interp(x: number): number {
        const low = Math.atan(-this.severity);
        const linear =
            -this.severity +
            ((x - this.animStart) / (this.animEnd - this.animStart)) * this.severity * 2;
        return Math.atan(linear) / (-low - low) + half;
    }

    /**
     * Places the projector at once.
     *
     * @param pos World position, copied.
     * @param rot World rotation, copied.
     */
    public setTo(pos: Float32Array, rot: quat): void {
        this.pos.set(pos);
        quat.copy(this.rot, rot);
    }

    /**
     * Glides the projector to a place and shows it.
     *
     * @param pos World position to glide to, copied.
     * @param rot World rotation to glide to, copied.
     * @param time Front-end time of the start in milliseconds.
     */
    public moveTo(pos: Float32Array, rot: quat, time: number): void {
        this.showing = true;
        this.fromPos.set(this.pos);
        quat.copy(this.fromRot, this.rot);
        this.moveStart = time;
        this.setTo(pos, rot);
    }

    /**
     * Gives the projector frame's world transform.
     *
     * @returns World transform, or identity without a placed mesh.
     */
    public world(): Float32Array {
        return this.mesh?.trans?.world ?? identity43();
    }

    /**
     * Advances the projector's animations, movie, and FreQ.
     *
     * @param time Front-end time in milliseconds.
     * @param movieFrame Song tick for the movie and the FreQ.
     */
    public poll(time: number, movieFrame: number): void {
        this.songTick = movieFrame;
        if (!this.showing || this.view === null || this.mesh?.trans == null) {
            return;
        }
        const pos = Float32Array.from(this.pos);
        const rot = quat.clone(this.rot);
        if (this.moveStart !== 0) {
            const elapsed = Math.min(time - this.moveStart, this.animEnd);
            if (this.beginFrame <= elapsed) {
                const f = this.animStart + (elapsed - this.beginFrame);
                const t = this.interp(f);
                for (let i = 0; i < 3; i++) {
                    pos[i] = this.pos[i] * t + this.fromPos[i] * (1 - t);
                }
                quat.slerp(rot, this.fromRot, this.rot, t);
                if (this.animEnd <= f) {
                    this.moveStart = 0;
                }
            }
        }
        for (const a of this.view.anims) {
            a.setFrame(a.data.className === 'Movie' ? movieFrame : time);
        }
        const m = mat3.fromQuat(mat3.create(), rot);
        const xfm = Float32Array.of(
            m[0],
            m[1],
            m[2],
            m[3],
            m[4],
            m[5],
            m[6],
            m[7],
            m[8],
            pos[0],
            pos[1],
            pos[2],
        );
        const hover = this.mesh.trans.local.slice();
        hover.fill(0, translationIndex);
        mul43(this.mesh.trans.local, hover, xfm);
        this.view.updateWorld(null);
    }

    /**
     * Renders the FreQ into the screen's texture, then draws the projector.
     *
     * @param ctx Draw list for the frame.
     */
    public draw(ctx: DrawContext): void {
        this.avatar?.render(ctx, this.songTick);
        if (this.showing) {
            this.view?.draw(ctx);
        }
    }
}

/**
 * Amplitude's front-end HUD. Each screen's panels, buttons, labels, help, and projector enter and
 * exit as in the game.
 */
export class MetaUi {
    /** The panels by name. */
    public panels = new Map<string, Panel>();
    /** The styles by name. */
    public styles = new Map<string, Style>();
    /** The shared transform animation that scales each panel in and out. */
    public panelAnim: TransAnimNode | null;
    /** The shared material animation that runs while panels show. */
    public matAlways: Node | null;
    /** The shared material animation of panel entry and exit. */
    public matEnterExit: Node | null;
    /** The frame the shared material entry stops at. */
    public matEnterStop: number;
    /** The frame the shared material exit starts at. */
    public matExitStart: number;
    /** The frame the shared material exit stops at. */
    public matExitStop: number;
    private screens = new Map<string, Screen>();
    private current: Screen | null = null;
    private time = 0;
    private gizmo: Gizmo;
    private gizmoOffsets: Float32Array[];
    private pyramid: MeshNode | null;
    private uiCam: CamNode | null;
    private uiEnv: Node | null;
    private musicView: Node | null;
    private helpTexts: TextNode[] = [];
    private actionTexts: TextNode[] = [];
    private helpOrigin = new Float32Array(3);
    private actionOrigin = new Float32Array(3);
    private helpText = '';
    private selectedSong = 0;
    private pendingPicture: boolean | null = null;
    private actionText = '';

    constructor(
        /** The scene's objects. */
        public world: World,
        /** The HUD data. */
        public info: MetaUiInfo,
        private profile: MetaProfile,
        private host: MetaUiHost,
    ) {
        const w = world;
        for (const s of info.styles) {
            this.styles.set(String(s[nameIndex]), new Style(String(s[nameIndex]), s));
        }
        this.panelAnim = w.find<TransAnimNode>(findSymbol(info.freqPanel, 'panel_anim_name') ?? '');
        this.matAlways = w.find('mat_2d_always.anim');
        this.matEnterExit = w.find('mat_2d_EE.anim');
        this.matEnterStop = findNumber(info.freqPanel, 'panel_mat_anim_enter_stop') ?? 0;
        this.matExitStart = findNumber(info.freqPanel, 'panel_mat_anim_exit_start') ?? 0;
        this.matExitStop = findNumber(info.freqPanel, 'panel_mat_anim_exit_stop') ?? 0;
        this.gizmoOffsets = gizmoOffsetKeys.map((k) =>
            Float32Array.from(findNumbers(info.freqPanel, k)),
        );
        this.pyramid = w.find<MeshNode>('pyramid.mesh');
        this.uiCam = w.find<CamNode>(findSymbol(info.freqScreen, 'ui_camera') ?? '');
        this.uiEnv = w.find(findSymbol(info.freqScreen, 'ui_environ') ?? '');
        this.musicView = w.find('logo_music_anim.view');
        this.gizmo = new Gizmo(w, info.freqScreen);

        for (const p of info.panels) {
            this.panels.set(
                String(p[nameIndex]),
                new Panel(this, String(p[nameIndex]), String(p[typeIndex]), p),
            );
        }
        for (let i = 1; i <= helpTextCount; i++) {
            const h = w.find<TextNode>(`help_help${i}.txt`);
            const a = w.find<TextNode>(`help_action${i}.txt`);
            if (h === null || a === null) {
                continue;
            }
            h.setText('');
            a.setText('');
            this.helpTexts.push(h);
            this.actionTexts.push(a);
        }
        if (this.helpTexts.length > 0) {
            this.helpOrigin.set(this.helpTexts[0].trans!.local.subarray(translationIndex));
            this.actionOrigin.set(this.actionTexts[0].trans!.local.subarray(translationIndex));
        }
        for (const s of info.screens) {
            this.screens.set(
                String(s[nameIndex]),
                new Screen(this, String(s[nameIndex]), String(s[typeIndex]), s),
            );
        }
    }

    private localize(token: string): string {
        return this.info.text[token] ?? token;
    }

    private arenaSongs(arena: string): MetaArenaSongs['songs'] {
        return (this.info.arenas.find((a) => a.name === arena)?.songs ?? []).filter(
            (s) => s.skill <= this.profile.skill && s.game,
        );
    }

    private songText(song: string, suffix: string): string {
        return this.localize(`${song}_${suffix}`);
    }

    private scoreToBeat(arena: string): number {
        const row = findArray(this.info.arenaScores, arena);
        const v = row?.[this.profile.skill + firstSkillRow];
        return typeof v === 'number' ? v : 0;
    }

    private get tutorial(): boolean {
        return this.profile.arena === tutorialArena;
    }

    private title(s: Screen): string {
        if (s.transition) {
            return '';
        }
        const fmt = this.localize(`${s.name}_TITLE`);
        const mode = this.localize('mode_game');
        const skill = this.localize(skillTokens[this.profile.skill]);
        if (s.type === 'meta_arena_screen') {
            return format(fmt, mode, skill);
        }
        if (s.type === 'meta_song_screen') {
            return this.tutorial
                ? this.localize('training_select_TITLE')
                : format(fmt, mode, skill, this.localize(this.profile.arena));
        }
        return fmt;
    }

    /**
     * Reports a panel's focus change to the scene, the help text, and the current screen.
     *
     * @param panel Panel whose focus moved.
     * @param c Component with focus, or null for none.
     */
    public focusChanged(panel: Panel, c: Component | null): void {
        this.host.focusChanged(c?.name ?? '', panel.name);
        const s = this.current;
        if (c !== null && s !== null && s.focusPanel === panel) {
            this.showHelp(panel, c);
        }
        if (s === null) {
            return;
        }
        if (s.type === 'meta_skill_screen' && c !== null && panel === s.focusPanel) {
            this.setHelpText(this.localize(`${panel.name}_${c.name}_HELP`));
        } else if (s.type === 'meta_arena_screen') {
            this.updateBand(c, panel);
        } else if (s.type === 'meta_song_screen') {
            this.updatePreview(c, panel);
        }
    }

    /**
     * Changes to a screen, exiting the current one's panels first.
     *
     * @param name Screen to show; an unknown screen is ignored.
     */
    public gotoScreen(name: string): void {
        const screen = this.screens.get(name);
        if (screen === undefined) {
            return;
        }
        const cur = this.current;
        if (cur !== null && (cur === screen || cur.next === screen || cur.pendingExit === screen)) {
            return;
        }
        this.screenChanged(screen);
        if (cur === null) {
            this.enterScreen(screen, null);
        } else if (cur.type === 'meta_song_screen') {
            cur.pendingExit = screen;
            cur.exitAt = this.time + songExitDelayMs;
        } else {
            this.exitScreen(cur, screen);
        }
    }

    private screenChanged(screen: Screen): void {
        const text = this.world.find<TextNode>('title_title.txt');
        const view = this.world.find<ViewNode>('title.view');
        if (text === null || view === null) {
            return;
        }
        const title = this.title(screen);
        text.setText(title);
        if (title.length === 0) {
            view.showing = false;
            return;
        }
        view.showing = true;
        view.setFrame(
            (1 - (textWidth(text, title) - titleMinWidth) / titleWidthRange) * titleFrames,
        );
    }

    private exitScreen(cur: Screen, next: Screen): void {
        if (cur.noGizmo) {
            this.gizmo.setTo(next.gizmoPos, next.gizmoRot);
        } else {
            this.gizmo.moveTo(next.gizmoPos, next.gizmoRot, this.time);
        }
        cur.next = next;
        cur.prev = null;
        for (const p of cur.panels) {
            if (!next.panels.includes(p)) {
                p.exit(this.time);
            } else if (p.state === PanelState.Exiting) {
                p.enter(this.time);
            }
        }
    }

    private enterScreen(s: Screen, prev: Screen | null): void {
        this.beforeEnter(s);
        if (!this.gizmo.showing) {
            this.gizmo.setTo(s.gizmoPos, s.gizmoRot);
        }
        this.gizmo.showing = !s.noGizmo;
        s.prev = prev;
        s.next = null;
        this.current = s;
        for (const p of s.panels) {
            p.enter(this.time);
        }
        this.pollScreen(s);
        this.afterEnter(s);
    }

    private beforeEnter(s: Screen): void {
        if (s.type === 'meta_start_screen') {
            this.world.find<TextNode>('start_version.txt')?.setText('');
        } else if (s.type === 'meta_skill_screen' && s.focusPanel !== null) {
            s.focusPanel.setFocus(s.focusPanel.find(skillButtons[this.profile.skill]));
        } else if (s.type === 'meta_arena_screen') {
            const panel = this.panels.get('s_g_sel_arena');
            if (panel === undefined) {
                return;
            }
            for (const [name, c] of panel.components) {
                c.setState(
                    this.arenaSongs(name).length === 0 ? CompState.Disabled : CompState.Normal,
                );
            }
            panel.setFocus(panel.find(this.profile.arena) ?? panel.focus);
        } else if (s.type === 'meta_song_screen') {
            this.setUpSongs();
        }
    }

    private afterEnter(s: Screen): void {
        if (s.type === 'confirm_screen') {
            const panel = this.panels.get('f_confirm');
            const confirm = panel?.find('confirm') ?? null;
            const edit = panel?.find('edit') ?? null;
            if (this.profile.freq !== null) {
                s.focusPanel?.setFocus(confirm);
            } else {
                confirm?.setState(CompState.Disabled);
                edit?.setState(CompState.Disabled);
                const focus = panel?.find('create') ?? null;
                s.focusPanel?.setFocus(focus);
                focus?.setState(CompState.Selected, true);
            }
            this.showFreqName();
        } else if (s.type === 'mode_screen') {
            s.focusPanel?.find('jbox_but')?.setState(CompState.Disabled);
        } else if (s.type === 'meta_song_screen') {
            this.showPicture(this.pendingPicture ?? true);
            this.pendingPicture = null;
            const arena = this.profile.arena;
            const beat = this.world.find<TextNode>('s_g_sel_song_band_07.txt');
            const hi = this.world.find<TextNode>('s_g_sel_song_band_hi_07.txt');
            const label = this.world.find<TextNode>('s_g_sel_song_band_label.txt');
            if (arena !== tutorialArena) {
                beat?.setText(
                    format(this.localize('s_g_sel_song_band_07'), this.scoreToBeat(arena)),
                );
                hi?.setText(format(this.localize('s_g_sel_song_band_hi_07'), 0));
                label?.setText(this.localize('s_g_sel_arena_band_label'));
            } else {
                beat?.setText('');
                hi?.setText('');
                label?.setText(this.localize('programs_label'));
            }
        }
    }

    private transitionComplete(s: Screen): void {
        this.refreshHelp();
        this.showActions(s);
        if (s.type === 'meta_song_screen' && s.focusPanel !== null) {
            this.updatePreview(s.focusPanel.focus, s.focusPanel);
        }
    }

    private pollScreen(s: Screen): void {
        let wasAnimating = false;
        let animating = false;
        for (const p of s.panels) {
            wasAnimating ||= p.animating;
            p.poll(this.time);
            animating ||= p.animating;
        }
        if (s.pendingExit !== null && s.exitAt <= this.time) {
            const next = s.pendingExit;
            s.pendingExit = null;
            this.exitScreen(s, next);
            return;
        }
        if ((s.next === null && s.prev === null) || animating) {
            return;
        }
        if (s.next !== null) {
            const next = s.next;
            s.next = null;
            this.enterScreen(next, s);
        } else if (!wasAnimating) {
            s.prev = null;
            this.transitionComplete(s);
        }
    }

    /**
     * Advances the HUD and the projector.
     *
     * @param time Front-end time in milliseconds.
     * @param songTick Song tick for the music view and the projector.
     */
    public poll(time: number, songTick: number): void {
        this.time = time;
        if (this.current !== null) {
            this.pollScreen(this.current);
        }
        this.musicView?.setFrame(songTick);
        this.gizmo.poll(time, songTick);
    }

    /**
     * Draws the projector and the current screen's panels.
     *
     * @param ctx Draw list for the frame.
     */
    public draw(ctx: DrawContext): void {
        this.uiCam?.draw(ctx);
        this.gizmo.draw(ctx);
        this.uiEnv?.draw(ctx);
        const s = this.current;
        if (s === null) {
            return;
        }
        if (this.gizmo.showing && !s.noGizmo) {
            for (const p of s.panels) {
                this.drawBeam(ctx, p);
            }
        }
        for (const p of s.panels) {
            p.draw(ctx, this.time);
        }
    }

    private drawBeam(ctx: DrawContext, p: Panel): void {
        const pyramid = this.pyramid;
        const bg = p.bgMesh;
        const offset = this.gizmoOffsets[p.gizmoOffset];
        if (
            pyramid?.trans == null ||
            bg?.trans == null ||
            offset === undefined ||
            offset.length < 3
        ) {
            return;
        }
        const box = bounds(bg);
        if (box === null) {
            return;
        }
        const tip = new Float32Array(3);
        const lo = new Float32Array(3);
        const hi = new Float32Array(3);
        transformPoint43(this.gizmo.world(), offset[0], offset[1], offset[2], tip);
        transformPoint43(bg.trans.world, box.lo[0], box.lo[1], box.lo[2], lo);
        transformPoint43(bg.trans.world, box.hi[0], box.hi[1], box.hi[2], hi);
        const local = pyramid.trans.local;
        local.fill(0);
        local[0] = Math.abs(hi[0] - lo[0]);
        for (let i = 0; i < 3; i++) {
            local[basisYIndex + i] = tip[i] - (hi[i] * half + lo[i] * half);
        }
        local[basisZIndex + 2] = Math.abs(hi[2] - lo[2]);
        local.set(tip, translationIndex);
        pyramid.trans.updateWorld(p.view?.trans ?? null);
        pyramid.draw(ctx);
    }

    private showFreqName(): void {
        const panel = this.panels.get('f_confirm');
        const name = this.profile.freq ?? '';
        panel?.find('confirm')?.setText(format(this.localize('f_confirm_01_but'), name));
        panel?.find('edit')?.setText(format(this.localize('f_confirm_02_but'), name));
    }

    /**
     * Makes a FreQ the player's, showing it on the projector and its name on the FreQ screen.
     *
     * @param name FreQ name.
     * @param avatar FreQ to show, or null for the idle movie.
     */
    public setFreq(name: string, avatar: FreqAvatar | null): void {
        this.profile.freq = name;
        this.gizmo.setAvatar(avatar);
        if (this.current?.type === 'confirm_screen') {
            this.showFreqName();
        }
    }

    /**
     * Moves the arena screen's focus to an arena.
     *
     * @param arena Arena from `metaArenas`.
     */
    public focusArena(arena: string): void {
        this.profile.arena = arena;
        if (this.current?.type === 'meta_arena_screen') {
            const panel = this.panels.get('s_g_sel_arena');
            panel?.setFocus(panel.find(arena));
        }
    }

    private refreshHelp(): void {
        const s = this.current;
        if (s?.focusPanel == null) {
            this.layoutHelp([]);
            return;
        }
        this.showHelp(s.focusPanel, s.focusPanel.focus);
    }

    private showHelp(panel: Panel, c: Component | null): void {
        let text = this.info.text[`${this.current!.name}_HELP`];
        if (text === undefined) {
            const key = `${panel.name}_HELP`;
            text =
                this.info.text[key] ??
                (c !== null ? this.localize(`${panel.name}_${c.name}_HELP`) : key);
        }
        if (text === this.helpText) {
            return;
        }
        this.setHelpText(text);
    }

    private showActions(s: Screen): void {
        const text =
            this.info.text[`${s.name}_ACTION`] ??
            (s.focusPanel !== null ? this.info.text[`${s.focusPanel.name}_ACTION`] : undefined) ??
            this.localize('default_ACTION');
        if (text === this.actionText) {
            return;
        }
        this.setActionText(text);
    }

    private parseRuns(text: string): { font: string; text: string }[] {
        const runs: { font: string; text: string }[] = [];
        const fontOf = (mark: string) => findSymbol(this.info.helpFonts, mark) ?? '';
        let font = defaultHelpFont;
        let rest = text;
        for (;;) {
            const open = rest.indexOf('<F');
            const close = rest.indexOf('>');
            if (open < 0 || close < 0) {
                break;
            }
            if (open > 0) {
                runs.push({ font: fontOf(font), text: rest.slice(0, open) });
            }
            font = rest.slice(open + 1, close);
            rest = rest.slice(close + 1);
        }
        if (rest.length > 0) {
            runs.push({ font: fontOf(font), text: rest });
        }
        return runs;
    }

    private place(t: TextNode, run: { font: string; text: string }, pos: Float32Array): void {
        t.trans!.local.set(pos, translationIndex);
        setFont(t, run.font);
        t.setText(run.text);
    }

    private setHelpText(text: string): void {
        this.helpText = text;
        this.layoutHelp(this.parseRuns(text));
    }

    private setActionText(text: string): void {
        this.actionText = text;
        const runs = this.parseRuns(text);
        this.panels.get('help')?.setTextsShowing(true);
        for (const t of this.actionTexts) {
            t.setText('');
        }
        const pos = Float32Array.from(this.actionOrigin);
        for (let i = Math.min(runs.length, this.actionTexts.length) - 1; i >= 0; i--) {
            const t = this.actionTexts[i];
            this.place(t, runs[i], pos);
            pos[0] -= textWidth(t, runs[i].text) + this.info.helpOffset;
        }
        this.panels.get('help')?.view?.updateWorld(null);
    }

    private layoutHelp(runs: { font: string; text: string }[]): void {
        for (const t of this.helpTexts) {
            t.setText('');
        }
        this.panels.get('help')?.setTextsShowing(true);
        const pos = Float32Array.from(this.helpOrigin);
        const n = Math.min(runs.length, this.helpTexts.length);
        for (let i = 0; i < n; i++) {
            const t = this.helpTexts[i];
            this.place(t, runs[i], pos);
            pos[0] += textWidth(t, runs[i].text) + this.info.helpOffset;
        }
        const shift = (pos[0] - this.helpOrigin[0]) * half;
        for (let i = 0; i < n; i++) {
            this.helpTexts[i].trans!.local[translationIndex] -= shift;
        }
        this.panels.get('help')?.view?.updateWorld(null);
    }

    private updateBand(c: Component | null, panel: Panel): void {
        if (c === null || panel.name !== 's_g_sel_arena') {
            return;
        }
        const arena = c.name;
        const songs = this.arenaSongs(arena);
        const band = this.panels.get('s_g_sel_arena_band');
        if (songs.length > 0 && band !== undefined) {
            let i = 0;
            for (const label of band.components.values()) {
                const song = songs[i++];
                label.setText(song !== undefined ? this.songText(song.key, 'ARTIST_SHORT') : '');
            }
            if (arena !== tutorialArena) {
                band.find('score_hi')?.setText(
                    format(this.localize('s_g_sel_arena_band_score_hi'), 0),
                );
                band.find('score_beat')?.setText(
                    format(this.localize('s_g_sel_arena_band_score_beat'), this.scoreToBeat(arena)),
                );
            } else {
                band.find('score_hi')?.setText('');
                band.find('score_beat')?.setText('');
            }
        }
        this.world
            .find<TextNode>('s_g_sel_arena_band_label.txt')
            ?.setText(
                this.localize(
                    arena === tutorialArena ? 'programs_label' : 's_g_sel_arena_band_label',
                ),
            );
    }

    private setUpSongs(): void {
        const band = this.panels.get('s_g_sel_song_band');
        if (band === undefined) {
            return;
        }
        const songs = this.arenaSongs(this.profile.arena);
        const style = this.styles.get('unlocked_song_style') ?? null;
        for (let i = 0; i < songButtonCount; i++) {
            const id = String(i + 1).padStart(2, '0');
            const button = band.find(id);
            const score = band.find(`hi_${id}`);
            const grade = this.world.find<MeshNode>(`s_g_sel_song_band_g_${id}.mesh`);
            const song = songs[i];
            score?.setText('');
            score?.setShowing(false);
            if (grade !== null) {
                grade.showing = false;
            }
            if (song === undefined) {
                button?.setText('');
                button?.setState(CompState.Disabled);
                button?.setShowing(false);
                continue;
            }
            button?.setState(CompState.Normal);
            button?.setShowing(true);
            score?.setStyle(style);
            button?.setStyle(style);
            button?.setText(this.songText(song.key, 'ARTIST'));
        }
        band.setFocus(band.find(songButtonId(this.songIndex)) ?? band.find(songButtonId(0)));
    }

    /** The song button focused on the Song screen, counted from 0. */
    public get songIndex(): number {
        return this.selectedSong;
    }

    /**
     * Selects a song of the Song screen. The song's button takes focus when the button is shown
     * and enabled.
     *
     * @param index Song index from 0.
     */
    public set songIndex(index: number) {
        this.selectedSong = index;
        const band = this.panels.get('s_g_sel_song_band');
        const c = band?.find(songButtonId(index)) ?? null;
        if (
            band !== undefined &&
            this.current?.type === 'meta_song_screen' &&
            c !== null &&
            c.showing &&
            c.state !== CompState.Disabled
        ) {
            band.setFocus(c);
        }
    }

    /** Whether the Song screen shows the band photo rather than the artist bio. */
    public get pictureShowing(): boolean {
        return this.world.find<ViewNode>('s_g_sel_song_pic_bio.view')?.showing !== true;
    }

    /**
     * Shows the band photo or the artist bio on the Song screen.
     *
     * @param picture True for the band photo, false for the artist bio.
     */
    public set pictureShowing(picture: boolean) {
        if (this.current?.type === 'meta_song_screen') {
            this.showPicture(picture);
        } else {
            this.pendingPicture = picture;
        }
    }

    /**
     * Toggles the Song screen between the band photo and the artist bio.
     * @returns Whether the Song screen is current.
     */
    public togglePicture(): boolean {
        if (this.current?.type !== 'meta_song_screen') {
            return false;
        }
        this.showPicture(!this.pictureShowing);
        return true;
    }

    /**
     * Steps the Song screen's focus to the previous or next song, wrapping.
     *
     * @param forward True for the next song, false for the previous one.
     * @returns Whether the Song screen is current.
     */
    public stepSong(forward: boolean): boolean {
        const s = this.current;
        const band = this.panels.get('s_g_sel_song_band');
        if (s?.type !== 'meta_song_screen' || band === undefined) {
            return false;
        }
        band.step(forward);
        return true;
    }

    private showPicture(picture: boolean): void {
        const bio = this.world.find<ViewNode>('s_g_sel_song_pic_bio.view');
        const image = this.world.find<ViewNode>('s_g_sel_song_pic_image.view');
        const tut = this.profile.arena === tutorialArena;
        const first = this.localize(tut ? 'info_label' : 's_g_sel_song_pic_label_01');
        const second = this.localize(tut ? 'program_label' : 's_g_sel_song_pic_label_02');
        if (bio !== null) {
            bio.showing = !picture;
        }
        if (image !== null) {
            image.showing = picture;
        }
        const panel = this.panels.get('s_g_sel_song_pic');
        panel?.find('label_01')?.setText(picture ? second : first);
        panel?.find('label_02')?.setText(picture ? first : second);
    }

    private updatePreview(c: Component | null, panel: Panel): void {
        if (c === null || panel.name !== 's_g_sel_song_band') {
            return;
        }
        const index = Number(c.name) - 1;
        this.selectedSong = index;
        const song = this.arenaSongs(this.profile.arena)[index];
        if (song === undefined) {
            return;
        }
        const text = (n: string) => this.world.find<TextNode>(`s_g_sel_song_pic_${n}.txt`);
        text('bio')?.setText(this.songText(song.key, 'BIO'));
        const genre = this.info.text[`${song.key}_GENRE`] ?? '';
        const g = text('genre');
        if (g !== null) {
            g.showing = true;
            g.setText(genre === '' ? '' : format(this.localize('GENRE_BPM'), genre, song.bpm));
        }
        text('lock')?.setText(this.localize('unlocked_label'));
        text('bio_01')?.setText(
            this.songText(song.key, song.key === 'POD' ? 'ARTIST_SHORT' : 'ARTIST'),
        );
        text('bio_02')?.setText(this.songText(song.key, 'WWW'));
        this.showBand(song.key);
        const tut = song.type === songTypeTutorial;
        this.setActionText(
            this.localize(tut ? 's_g_sel_song_band_tut_ACTION' : 's_g_sel_song_band_song_ACTION'),
        );
        this.setHelpText(
            this.localize(tut ? 's_g_sel_song_band_tut_HELP' : 's_g_sel_song_band_song_HELP'),
        );
        for (let i = 1; i <= songButtonCount; i++) {
            const id = String(i).padStart(2, '0');
            panel.find(`hi_${id}`)?.setState(c.name === id ? CompState.Selected : CompState.Normal);
        }
    }

    private showBand(song: string): void {
        const mesh = this.world.find<MeshNode>('s_g_sel_song_pic.mesh');
        const tex = bandTexName(song);
        const mat = this.world.mat('band_pic.mat');
        if (
            mesh === null ||
            mat === null ||
            this.world.manager.find<Rnd.Tex>(tex, 'Tex') === null
        ) {
            return;
        }
        mat.stages[0].tex = tex;
        mesh.showing = true;
        const beat = this.world.find<MeshNode>('s_g_sel_song_pic_beat.mesh');
        if (beat !== null) {
            beat.mat = this.world.mat('band_unlock.mat') ?? beat.mat;
        }
    }
}

function songButtonId(index: number): string {
    return String(index + 1).padStart(2, '0');
}

/**
 * Gives the texture a song's band picture loads into.
 *
 * @param song Song key.
 * @returns Texture name.
 */
export function bandTexName(song: string): string {
    return `${song}_band.bmp`;
}
