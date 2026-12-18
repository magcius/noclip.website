import { mat4 } from 'gl-matrix';
import { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import { ViewerRenderInput } from '../viewer.js';
import { FrequencyScene, noclipCameraFromEngine } from '../Frequency/render.js';
import {
    CamNode,
    CamState,
    DrawContext,
    Node,
    ViewNode,
    World,
    resetRandom,
} from '../Frequency/scene.js';
import { DataArray } from './dta.js';
import type { FreqAvatar } from './freqs.js';
import {
    metaBackTransitions,
    metaFirstScreen,
    metaForwardTransitions,
    metaScreenPath,
} from './metapath.js';
import { MetaUi, MetaUiInfo } from './metaui.js';
import { Manager } from './rnd.js';
import { TriggerMgr } from './triggers.js';
import { childrenEndFrame, setInRange } from './view.js';

/** A front-end menu screen the city can show. */
export interface MetaScreen {
    /** The screen's name in the front end. */
    screen: string;
    /** The label shown in the viewer. */
    label: string;
}

/** The screens of the solo path that the viewer offers, in order. */
export const metaScreens: MetaScreen[] = [
    { screen: 'start', label: 'Title' },
    { screen: 'main', label: 'Main menu' },
    { screen: 'f_confirm', label: 'FreQ' },
    { screen: 's_g_sel_skill', label: 'Mode / Skill' },
    { screen: 's_g_sel_arena', label: 'Arena' },
    { screen: 's_g_sel_song', label: 'Song' },
];

/** The arenas of the arena screen, in the order its projector shows them. */
export const metaArenas = [
    'Tutorial',
    'Constructo',
    'Factory',
    'DarkMetropolis',
    'PowerSrc',
    'Wasteland',
];

const arenaScreen = 's_g_sel_arena';
/** The front end's song ticks per millisecond. */
export const metaTicksPerMs = 960 / 1000;
const unlockViewCount = 5;
const uiCamera = 'f2mg.cam';
const skillIntermediate = 1;
const cameraSampleStep = 25;
const translationIndex = 12;
/** The avatar camera the projector shows the FreQ through. */
export const metaAvatarCamera = 'bust';
/** The near end of the depth range the FreQ draws into. */
export const metaAvatarNear = 0.05;
/** The far end of the depth range the FreQ draws into. */
export const metaAvatarFar = 1;

/** The front end's files and timings, as the extractor records them. */
export interface MetaInfo {
    /** The name of the arena scene and its top view. */
    prefix: string;
    /** The compiled trigger file. */
    triggers: string;
    /** The scene files, in load order. */
    files: string[];
    /** The HUD's descriptions, strings, and song data. */
    ui: MetaUiInfo;
}

/** Amplitude's front-end city behind the menus, flown between screens by its trigger file. */
export class MetaScene implements FrequencyScene {
    /** The scene's objects. */
    public world: World;
    /** Whether the HUD of the current screen is drawn over the city. */
    public showHud = true;
    /** The screen shown or being flown to. */
    public screen = metaFirstScreen;
    private target = 0;
    private arriving = false;
    private lastFrame = 0;
    /**
     * Called once when a flight started by `goToScreen` lands on its screen and the flight's
     * animation has ended.
     */
    public onArrive: (() => void) | null = null;
    private view: ViewNode | null;
    private transition: Node | null;
    private ranged: { view: ViewNode; start: number; end: number }[] = [];
    private cam: CamNode | null;
    private triggers: TriggerMgr;
    private time = 0;
    private triggerTime = 0;
    /** How fast the camera flies between screens, as a multiple of the game's speed. */
    public transitionSpeed = 1;
    private lastTime: number | null = null;
    private ui: MetaUi;
    private free = false;
    private cameraSamples: { frame: number; x: number; y: number; z: number }[] = [];

    constructor(manager: Manager, info: MetaInfo, triggers: DataArray, freq: string | null) {
        resetRandom();
        this.world = new World(manager);
        const w = this.world;
        this.view = w.find<ViewNode>(`${info.prefix}.view`);
        this.transition = w.find('Transition.view');
        this.cam = w.find<CamNode>('Metagame_cam.cam');
        for (const a of this.view?.anims ?? []) {
            if (!(a instanceof ViewNode)) {
                continue;
            }
            const r = a.data.visibleRange;
            if (r === undefined || !(r[0] < r[1])) {
                continue;
            }
            this.ranged.push({ view: a, start: r[0], end: r[1] });
            a.data.visibleRange = Float32Array.of(-r[0], -r[1]);
        }

        const ui = w.find<CamNode>(uiCamera);
        if (ui !== null) {
            ui.fixedToScreen = true;
        }
        this.ui = new MetaUi(
            w,
            info.ui,
            { freq, skill: skillIntermediate, arena: metaArenas[0] },
            { focusChanged: (component, panel) => this.focus(component, panel) },
        );

        this.triggers = new TriggerMgr(
            w,
            {
                getClearColor: () => Float32Array.of(0, 0, 0, 1),
                setClearColor: () => {},
                handleBeat: () => {},
                changeScreen: (screen) => this.changeScreen(screen),
            },
            [],
        );
        this.sampleCamera();
        this.triggers.load(triggers);
        this.triggers.fire('begin');
        this.showUnlocks();
        this.changeScreen(metaFirstScreen);
    }

    private sampleCamera(): void {
        const t = this.transition;
        const cam = this.cam;
        if (t === null || cam === null) {
            return;
        }
        const end = Math.max(childrenEndFrame(t), ...this.ranged.map((r) => r.end));
        const m = mat4.create();
        for (let f = 0; f <= end; f += cameraSampleStep) {
            t.setFrame(f);
            this.view?.updateWorld(null);
            noclipCameraFromEngine(m, cam.state().world);
            this.cameraSamples.push({
                frame: f,
                x: m[translationIndex],
                y: m[translationIndex + 1],
                z: m[translationIndex + 2],
            });
        }
        t.setFrame(0);
        this.view?.updateWorld(null);
    }

    private nearestFrame(camera: mat4): number | null {
        let best: number | null = null;
        let bestDistance = Infinity;
        for (const s of this.cameraSamples) {
            const d = Math.hypot(
                s.x - camera[translationIndex],
                s.y - camera[translationIndex + 1],
                s.z - camera[translationIndex + 2],
            );
            if (d < bestDistance) {
                bestDistance = d;
                best = s.frame;
            }
        }
        return best;
    }

    private showUnlocks(): void {
        for (let i = 1; i <= unlockViewCount; i++) {
            const v = this.world.find(`ArenaUnlockAnim_0${i}.view`);
            v?.setFrame(childrenEndFrame(v));
        }
        this.focus('', arenaScreen);
    }

    private focus(component: string, panel: string): void {
        this.triggers.component = component;
        this.triggers.panel = panel;
        this.triggers.fire('component_focus');
    }

    private changeScreen(screen: string): void {
        this.triggers.oldScreen = this.screen;
        this.triggers.screen = screen;
        this.screen = screen;
        this.triggers.fire('screen_change');
        this.ui.gotoScreen(screen);
        this.step();
    }

    private step(): void {
        const index = metaScreenPath.indexOf(this.screen);
        if (index === this.target) {
            this.arriving = true;
        }
        if (index < 0 || index === this.target) {
            return;
        }
        const forward = this.target > index;
        const transition = forward ? metaForwardTransitions[index] : metaBackTransitions[index - 1];
        this.changeScreen(transition ?? metaScreenPath[forward ? index + 1 : index - 1]);
    }

    /**
     * Flies the city to a screen, through each screen between.
     *
     * @param index Index into `metaScreens`.
     */
    public goToScreen(index: number): void {
        this.target = metaScreenPath.indexOf(metaScreens[index].screen);
        this.arriving = false;
        this.step();
    }

    /**
     * Makes a FreQ the player's, shown on the projector and in the HUD.
     *
     * @param name Player name shown in the HUD.
     * @param avatar FreQ to show, or null for none.
     */
    public setFreq(name: string, avatar: FreqAvatar | null): void {
        avatar?.snapCamera(metaAvatarCamera, metaAvatarNear, metaAvatarFar);
        this.ui.setFreq(name, avatar);
    }

    /** The song focused on the Song screen, counted from 0. */
    public get songIndex(): number {
        return this.ui.songIndex;
    }

    /**
     * Focuses a song of the Song screen.
     *
     * @param index Song index from 0.
     */
    public set songIndex(index: number) {
        this.ui.songIndex = index;
    }

    /** Whether the Song screen shows the band photo rather than the artist bio. */
    public get pictureShowing(): boolean {
        return this.ui.pictureShowing;
    }

    /**
     * Shows the band photo or the artist bio on the Song screen.
     *
     * @param picture True for the band photo, false for the artist bio.
     */
    public set pictureShowing(picture: boolean) {
        this.ui.pictureShowing = picture;
    }

    /**
     * Toggles the Song screen between the band photo and the artist bio.
     * @returns Whether the Song screen is current.
     */
    public togglePicture(): boolean {
        return this.ui.togglePicture();
    }

    /**
     * Steps the Song screen to the previous or next song.
     *
     * @param forward True for the next song, false for the previous one.
     * @returns Whether the Song screen is current.
     */
    public stepSong(forward: boolean): boolean {
        return this.ui.stepSong(forward);
    }

    /**
     * Turns the arena screen's projector to an arena.
     *
     * @param arena Arena from `metaArenas`.
     */
    public focusArena(arena: string): void {
        this.ui.focusArena(arena);
    }

    /**
     * Advances the front-end clock.
     *
     * @param viewerInput Viewer frame input with the clock in milliseconds.
     * @returns Draws for the frame.
     */
    public update(viewerInput: ViewerRenderInput): DrawContext {
        if (this.lastTime !== null) {
            const delta = viewerInput.time - this.lastTime;
            this.time += delta;
            this.triggerTime += delta * this.transitionSpeed;
        }
        this.lastTime = viewerInput.time;
        this.triggers.setTime(this.triggerTime, this.triggerTime, 0);
        this.triggers.poll();
        const frame = this.transition?.frame ?? 0;
        if (this.arriving && frame === this.lastFrame) {
            this.arriving = false;
            const arrived = this.onArrive;
            this.onArrive = null;
            arrived?.();
        }
        this.lastFrame = frame;
        const shown = this.free
            ? (this.nearestFrame(viewerInput.camera.worldMatrix) ?? frame)
            : frame;
        for (const r of this.ranged) {
            setInRange(r.view, r.start <= shown && shown < r.end);
        }
        this.view?.setFrame(this.time * metaTicksPerMs);
        this.view?.updateWorld(null);
        const ctx = new DrawContext();
        this.view?.draw(ctx);
        this.ui.poll(this.time, this.time * metaTicksPerMs);
        if (this.showHud) {
            this.ui.draw(ctx);
        }
        return ctx;
    }

    /**
     * Sets whether the viewer camera is free. A free camera sees the parts of the city the game
     * shows at the nearest point of its flight.
     *
     * @param free True for a free camera.
     */
    public setFreeCamera(free: boolean): void {
        this.free = free;
    }

    /**
     * Gives the clear colour.
     *
     * @returns Opaque black as RGBA from 0 to 1.
     */
    public clearColor(): Float32Array {
        return Float32Array.of(0, 0, 0, 1);
    }

    /**
     * Gives the city camera.
     *
     * @returns Camera state, or null when the world has no camera.
     */
    public followCamera(): CamState | null {
        return this.cam?.state() ?? null;
    }

    /**
     * Releases the scene's resources.
     *
     * @param _device Device the scene drew with; unused.
     */
    public destroy(_device: GfxDevice): void {}
}
