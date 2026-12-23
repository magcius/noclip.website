import { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import { ViewerRenderInput } from '../viewer.js';
import { FrequencyScene } from './render.js';
import * as Rnd from './rnd.js';
import {
    CamNode,
    CamState,
    DrawContext,
    EnvironNode,
    LightNode,
    MovieNode,
    Node,
    TransAnimNode,
    World,
    resetRandom,
} from './scene.js';
import { Difficulty, Song, ticksPerBar, ticksPerBeat } from './midi.js';
import { TunnelNode } from './tunnel.js';
import { ActivatorDisplay, GridMarkers, PlayMap, SongDisplay } from './gems.js';
import { FreqHud } from './hud.js';
import { Scoring, SoloGame, TrackKind, TrackRules } from './solo.js';
import { AttractFile, AttractPlayer, GemTrails } from './freestyle.js';

/** A song's sections and track rules. */
export interface SongLayout extends TrackRules {
    /** The MIDI bar where each section ends. */
    sectionBoundaries: number[];
    /** The sections in play order. */
    sectionInstances: number[];
    /** Whether the song plays its sections once rather than three times. */
    linearForm: boolean;
    /** The song's directory. */
    dir?: string;
}

const nonLinearLaps = 3;
const tutorialDir = 'tutorial';
const exitDelayBars = 4;
const defaultMicrosecondsPerBeat = 500000;
const playerColorLetter = 'g';
const nowRingSegments = 8;

/** Ticks of intro before the song starts. */
export const introTicks = 4 * ticksPerBar;

const laneChangeMs = 400;
const culledFarSlicesOnePlayer = 2;
const tunnelBrightnessOnePlayer = 1;
const laneFloorColor = [0, 0, 0.4, 1];
const gameUpdatesPerSecond = 60;

function driveUnvisitedMovies(world: World, frame: number): void {
    for (const m of world.movies) {
        if (m.frame !== frame) {
            m.setFrame(frame);
        }
    }
}

/** A FreQuency song in an arena. */
export class GameScene implements FrequencyScene {
    /** The scene's objects. */
    public world: World;
    /** The song tick. */
    public tick = -introTicks;
    /** The track the camera follows. */
    public lane = 1;
    /** Whether the song clock is paused. */
    public paused = false;
    private tunnel: TunnelNode | null;
    private outerView: Node | null;
    private tnlView: Node | null;
    private hudView: Node | null;
    private localView: Node | null;
    private camIntro: TransAnimNode | null;
    private localCam: CamNode | null;
    private outerEnv: EnvironNode | null;
    private nsPerTick = 0;
    private songLengthTicks = 0;
    private lastTime: number | null = null;

    private display: SongDisplay | null = null;
    private activator: ActivatorDisplay | null = null;
    private solo: SoloGame | null = null;
    private tempoRate = 1;
    private startLane = 1;
    private hud: FreqHud | null = null;
    private scoring: Scoring | null = null;
    /** Whether the in-game HUD is drawn while the game camera is followed. */
    public showHud = true;
    private grid: GridMarkers | null = null;
    private tutorial = false;

    constructor(
        /** The loaded objects. */
        public manager: Rnd.Manager,
        /** The song's note data. */
        public song: Song | null,
        layout: SongLayout,
        difficulty: Difficulty,
        attract: AttractFile | null = null,
    ) {
        resetRandom();
        this.world = new World(manager);
        const w = this.world;
        this.tunnel = w.find<TunnelNode>('tunnel');
        this.outerView = w.find('outer.view');
        this.tnlView = w.find('tnl.view');
        this.hudView = w.find('hud.view');
        this.localView = w.find('tnl local1.view');
        this.camIntro = w.find<TransAnimNode>('tnl cam intro1.tnm');
        this.localCam = w.find<CamNode>('tnl cam1');
        this.outerEnv = w.find<EnvironNode>('outer.env');
        this.difficulty = difficulty;

        const outerCam = w.find<CamNode>('outer cam1');
        if (outerCam !== null && this.localCam !== null) {
            outerCam.fovOverride = this.localCam.data.fov;
        }
        if (this.tunnel !== null) {
            this.tunnel.culledFarSlices = culledFarSlicesOnePlayer;
            this.tunnel.seekers.length = Math.min(this.tunnel.seekers.length, 1);
            this.tunnel.setLaneFloorColor(
                laneFloorColor.map((c, i) => (i < 3 ? c * tunnelBrightnessOnePlayer : c)),
            );
            this.lane = this.tunnel.seekers[0]?.targetRing ?? 1;
            this.startLane = this.lane;
        }
        this.activator = new ActivatorDisplay(w, this.localView, playerColorLetter);
        this.setSong(song, layout, attract);
        const env = w.find<EnvironNode>('tunnel.env');
        const latLight = w.find<LightNode>('lat light1');
        if (env !== null && latLight !== null && !env.lights.includes(latLight)) {
            env.lights.push(latLight);
        }
        this.setLane(this.lane);
    }

    /** The difficulty shown. */
    public difficulty = Difficulty.Normal;
    private freeCamera = false;

    /**
     * Shows the whole track and hides the activator while the viewer flies freely.
     *
     * @param free Whether the viewer camera moves freely.
     */
    public setFreeCamera(free: boolean): void {
        if (free === this.freeCamera) {
            return;
        }
        this.freeCamera = free;
        this.world.showAllViews = free;
        this.display?.setFullTrack(free);
        this.applyDifficulty();
        this.startSolo();
        this.activator?.setVisible(!free);
        if (this.grid !== null) {
            this.grid.showing = !free;
        }
        this.setLane(this.lane);
    }

    /**
     * Plays another song in the same arena from its intro, with the attract recording of its
     * freestyle input when one exists.
     *
     * @param song Parsed song MIDI, or null for none.
     * @param layout Sections and track rules of the song.
     * @param attract Attract mode recording of the freestyle input, or null.
     */
    public setSong(
        song: Song | null,
        layout: SongLayout,
        attract: AttractFile | null = null,
    ): void {
        const w = this.world;
        this.song = song;
        this.tutorial = layout.dir === tutorialDir;
        const usPerBeat = song?.microsecondsPerBeat ?? defaultMicrosecondsPerBeat;
        this.nsPerTick = Math.floor((usPerBeat * 25) / 12);
        const tempoRate = usPerBeat / (ticksPerBeat * 1000);
        this.tempoRate = tempoRate;
        const playMap = new PlayMap(
            layout.sectionBoundaries,
            layout.sectionInstances,
            layout.linearForm ? 1 : nonLinearLaps,
        );
        this.songLengthTicks = playMap.lengthBars * ticksPerBar;
        if (this.tunnel !== null) {
            this.tunnel.laneChangeFrames = laneChangeMs / tempoRate;
        }
        const realtime = w.find('realtime.view');
        if (realtime !== null && realtime.filters.length > 0) {
            realtime.filters[0].filter = {
                ...realtime.filters[0].filter,
                params: [tempoRate, realtime.filters[0].filter.params[1]],
            };
        }
        this.display = null;
        this.grid = null;
        this.solo?.hide();
        this.solo = null;
        this.hud = null;
        const gridView = w.find('grid1.view');
        if (this.tunnel !== null && song !== null) {
            const display = new SongDisplay(w, this.tunnel, song, playMap, this.playDifficulty());
            this.display = display;
            this.grid = new GridMarkers(w, this.tunnel, (track, bar) =>
                display.isTrackBarLocked(track, bar),
            );
            this.grid.track = this.lane;
            this.grid.showing = !this.freeCamera;
            this.solo = new SoloGame(
                w,
                this.tunnel,
                song,
                playMap,
                layout,
                this.activator,
                this.lane,
                (lane) => this.setLane(lane),
            );
            this.solo.setDifficultyGems(song, this.playDifficulty());
            this.solo.setScoring(this.scoring);
            const instruments = Array.from(
                { length: this.tunnel.data.ringCount },
                (_, i) => song.tracks.find((t) => t.scoreTrack === i)?.instrument ?? 0,
            );
            const kinds = instruments.map(
                (_, i) => (layout.trackKinds?.[i] ?? 'catch') as TrackKind,
            );
            this.hud = new FreqHud(w, playMap, instruments, kinds, playMap.lengthBars);
            this.solo.events = this.hud;
            const template = w.manager.find<Rnd.Line>('sabre_g.str', 'Line');
            if (attract !== null && template !== null) {
                const trails = new GemTrails(w, this.tunnel, kinds, template);
                this.solo.freestyle = new AttractPlayer(
                    attract,
                    playMap,
                    this.nsPerTick,
                    -introTicks,
                    trails,
                );
            }
        }
        const strings = w.find('tnl strings');
        if (strings !== null) {
            strings.draws = strings.draws
                .filter((d) => !(d instanceof GemTrails))
                .concat(this.solo?.freestyle?.trails ?? []);
        }
        if (gridView !== null) {
            gridView.draws = this.grid !== null ? [this.grid] : [];
        }
        const gates = this.display?.gateNode ?? null;
        if (this.localView !== null && gates !== null) {
            this.localView.draws = this.localView.draws.map((n) =>
                n.name === 'boundary_ring.mesh' || n.name === '[section gates]' ? gates : n,
            );
        }
        this.display?.setFullTrack(this.freeCamera);
        this.tunnel?.invalidateSlices();
        this.tick = -introTicks;
        this.startSolo();
    }

    /**
     * Uses the game's scoring tables for the HUD.
     *
     * @param scoring Scoring tables, or null for none.
     */
    public setScoring(scoring: Scoring | null): void {
        this.scoring = scoring;
        this.solo?.setScoring(scoring);
        this.startSolo();
    }

    private startSolo(): void {
        this.hud?.reset();
        this.solo?.reset();
        this.display?.resetFlashes();
        if (this.display !== null) {
            this.display.rules = this.freeCamera ? null : this.solo;
        }
        this.tunnel?.invalidateSlices();
    }

    /**
     * Shows the gems of a difficulty. A tutorial plays on easy outside the free camera.
     *
     * @param difficulty Difficulty to show.
     */
    public setDifficulty(difficulty: Difficulty): void {
        this.difficulty = difficulty;
        this.applyDifficulty();
        this.startSolo();
    }

    private playDifficulty(): Difficulty {
        return this.tutorial && !this.freeCamera ? Difficulty.Easy : this.difficulty;
    }

    private applyDifficulty(): void {
        const difficulty = this.playDifficulty();
        this.display?.setDifficulty(difficulty);
        if (this.song !== null) {
            this.solo?.setDifficultyGems(this.song, difficulty);
        }
    }

    /**
     * Turns the camera toward a track.
     *
     * @param lane Track index.
     */
    public setLane(lane: number): void {
        this.lane = lane;
        if (this.tunnel !== null && this.tunnel.seekers.length > 0) {
            this.tunnel.seekers[0].targetRing = lane;
        }
        this.activator?.moveToTrack(lane);
        if (this.grid !== null) {
            this.grid.track = lane;
        }
        for (let i = 0; i < nowRingSegments; i++) {
            const seg = this.world.find(`nowmesh${i}`);
            if (seg !== null) {
                seg.showing = this.freeCamera || i !== lane;
            }
        }
    }

    /**
     * Advances the song by the elapsed viewer time.
     *
     * @param viewerInput Viewer frame input, with its time in milliseconds.
     * @returns Draw commands of the frame.
     */
    public update(viewerInput: ViewerRenderInput): DrawContext {
        const time = viewerInput.time;
        let updates = 0;
        if (this.lastTime !== null && !this.paused) {
            this.tick += ((time - this.lastTime) * 1e6) / this.nsPerTick;
            updates = (Math.max(0, time - this.lastTime) * gameUpdatesPerSecond) / 1000;
            if (
                this.tick >
                this.songLengthTicks + (this.freeCamera ? 0 : exitDelayBars * ticksPerBar)
            ) {
                this.tick = -introTicks;
                this.startSolo();
            }
        }
        this.lastTime = time;
        const t = this.tick;

        this.outerView?.setFrame(t);
        this.tnlView?.setFrame(t);
        this.hudView?.setFrame(t);
        driveUnvisitedMovies(this.world, t);
        if (!this.freeCamera) {
            this.solo?.update(t, updates, this.tempoRate);
        } else {
            this.solo?.updateFree(this.startLane, t, updates);
        }
        this.display?.update(t);
        this.activator?.update(t, updates);
        this.grid?.update(t);
        this.camIntro?.setFrame(Math.min(t, 0));
        this.outerView?.updateWorld(null);
        this.tnlView?.updateWorld(null);
        this.hudView?.updateWorld(null);
        this.hud?.setShowing(this.showHud && !this.freeCamera);
        if (this.showHud && !this.freeCamera) {
            this.hud?.update(t, t * this.tempoRate);
        }

        const ctx = new DrawContext();
        this.outerView?.draw(ctx);
        this.localView?.updateWorld(null);
        this.localView?.draw(ctx);
        this.hudView?.draw(ctx);
        return ctx;
    }

    /**
     * Reads the arena's clear colour.
     *
     * @returns RGBA fog colour of the arena, or opaque black without one.
     */
    public clearColor(): Float32Array {
        return this.outerEnv?.data.fogColor ?? Float32Array.of(0, 0, 0, 1);
    }

    /**
     * Reads the player's camera.
     *
     * @returns Camera state, or null without a player camera.
     */
    public followCamera(): CamState | null {
        return this.localCam?.state() ?? null;
    }

    /**
     * Places the player's camera at the end of the intro, then restores it.
     *
     * @returns Camera state at the end of the intro, or null without a player camera.
     */
    public startCamera(): CamState | null {
        if (this.localCam === null) {
            return null;
        }
        const tunnelFrame = this.tunnel?.frame ?? 0;
        this.tunnel?.setFrame(0);
        this.camIntro?.setFrame(0);
        this.tnlView?.updateWorld(null);
        this.localView?.updateWorld(null);
        const cam = this.localCam.state();
        this.tunnel?.setFrame(tunnelFrame);
        this.camIntro?.setFrame(Math.min(this.tick, 0));
        this.tnlView?.updateWorld(null);
        this.localView?.updateWorld(null);
        return cam;
    }

    /**
     * Does not release resources. The scene does not create GPU resources.
     *
     * @param _device Unused GPU device.
     */
    public destroy(_device: GfxDevice): void {}
}

const menuFrameRate = 500;
const menuFirstFrame = 1;

const titleRestFrame = 0;
const titleViewNames = [
    'fl_cam.cam',
    'lp_logo_panel.env',
    'freq_logo_group.view',
    'sonytext_panel.view',
];

/** The front-end city behind FreQuency's menus. */
export class MenuScene implements FrequencyScene {
    /** The scene's objects. */
    public world: World;
    /** Whether the HUD (the title logo and copyright) is drawn over the city. */
    public showTitle = true;
    private view: Node | null;
    private titleRoot: Node | null;
    private wave: Node | null;
    private titleParts: Node[];
    private cam: CamNode | null = null;
    private frame = menuFirstFrame;
    private lastTime: number | null = null;

    constructor(manager: Rnd.Manager) {
        resetRandom();
        this.world = new World(manager);
        this.view = this.world.find('Metagame_arena.view');
        this.titleRoot = this.world.find('freq_logo.view');
        this.wave = this.world.find('wave.view');
        this.titleParts = titleViewNames
            .map((n) => this.world.find(n))
            .filter((n): n is Node => n !== null);
        for (const p of this.titleParts) {
            if (p instanceof CamNode) {
                p.fixedToScreen = true;
            }
        }
        for (const n of this.world.nodes.values()) {
            if (n instanceof CamNode && n.data.targetTex === '' && this.cam === null) {
                this.cam = n;
            }
        }
    }

    /**
     * Advances the animation by the elapsed viewer time.
     *
     * @param viewerInput Viewer frame input, with its time in milliseconds.
     * @returns Draw commands of the frame.
     */
    public update(viewerInput: ViewerRenderInput): DrawContext {
        if (this.lastTime !== null) {
            this.frame += (menuFrameRate * (viewerInput.time - this.lastTime)) / 1000;
        }
        this.lastTime = viewerInput.time;
        this.view?.setFrame(this.frame);
        driveUnvisitedMovies(this.world, this.frame);
        this.view?.updateWorld(null);
        const ctx = new DrawContext();
        this.view?.draw(ctx);
        if (this.showTitle && this.titleRoot !== null) {
            this.titleRoot.setFrame(titleRestFrame);
            this.wave?.setFrame(this.frame);
            this.titleRoot.updateWorld(null);
            for (const part of this.titleParts) {
                part.draw(ctx);
            }
        }
        return ctx;
    }

    /**
     * Reads the clear colour.
     *
     * @returns New opaque black colour.
     */
    public clearColor(): Float32Array {
        return Float32Array.of(0, 0, 0, 1);
    }

    /**
     * Reads the city camera.
     *
     * @returns Camera state, or null without a city camera.
     */
    public followCamera(): CamState | null {
        return this.cam?.state() ?? null;
    }

    /**
     * Does not release resources. The scene does not create GPU resources.
     *
     * @param _device Unused GPU device.
     */
    public destroy(_device: GfxDevice): void {}
}

export { MovieNode };
