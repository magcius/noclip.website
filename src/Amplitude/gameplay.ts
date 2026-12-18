import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import { ViewerRenderInput } from '../viewer.js';
import { TransNode, identity43 } from '../Frequency/anim.js';
import { FrequencyScene } from '../Frequency/render.js';
import * as F from '../Frequency/rnd.js';
import { Matrix43 } from '../Frequency/rnd.js';
import {
    CamNode,
    CamState,
    DrawContext,
    EnvironNode,
    LightNode,
    MatAnimNode,
    MeshNode,
    MovieNode,
    MultiMeshNode,
    Node,
    ParticleSysNode,
    RtMat,
    TransAnimNode,
    World,
    resetRandom,
} from '../Frequency/scene.js';
import { ParticleArms } from './arms.js';
import { ConnectorBeam, Seeker, ShipBeams } from './beams.js';
import { Autoplay, Capture, Deploy, Powerup, Sections } from './autoplay.js';
import { CamJiggle, CripplerFx } from './crippler.js';
import { DataArray, findArray, findNumber } from './dta.js';
import { TnlFires, chunkFirePlayer, freestyleFirePlayer } from './fire.js';
import { Freestyle, blendXfm } from './freestyle.js';
import { FreqAvatar, PlayerFreq } from './freqs.js';
import { GateLoop } from './gates.js';
import { AmpHud, HudInfo } from './hud.js';
import { GemBursts, HitFlashes, StreakArrows, TnlGems, slotLateral } from './gems.js';
import { AmpSong, Instrument, ampTicksPerBar, parseAmpSong } from './midi.js';
import { BlendedPath } from './pathblend.js';
import { Manager } from './rnd.js';
import { SlowdownOverlay, SlowdownRules, slowdownSpeed } from './slowdown.js';
import { TriggerMgr } from './triggers.js';
import {
    GfxConfig,
    PanelState,
    TnlGeom,
    TnlGrid,
    compose,
    ringBars,
    drawGeometry,
    identity,
    interpBasis,
    lerp,
    orthonormal,
    passMaterial,
    rotateBasisAboutX,
    xfmPoint,
} from './tunnel.js';

/** A song entry of the game database. */
export interface SongInfo {
    /** Database key, also the prefix of the song's text entries. */
    key: string;
    /** Directory of the song files. */
    dir: string;
    /** Path of the song MIDI. */
    midi: string;
    /** Display title. */
    title: string;
    /** Display artist. */
    artist: string;
    /** Default arena path for the song. */
    arenaPath: string;
    /** Tempo in beats per minute. */
    bpm: number;
    /** Song length in bars, without the intro. */
    songBars: number;
    /** Intro bars removed from the MIDI. */
    introBars: number;
    /** Tunnel scroll scale. */
    tunnelScale: number;
    /** 1-based start bar of each section. */
    sectionStartBars: number[];
    /** Groups of 1-based track numbers, enabled one group per capture. */
    enableOrder: number[][];
    /** Song type. Only type 0, a normal song, unlocks an arena path on a win. */
    type: number;
    /** First remix pattern file, or empty. A remix-only song takes its pitch track gems from it. */
    remixPattern?: string;
    /** Whether a tutorial script hides the seeker frame before its first wait. */
    noSeeker?: boolean;
}

/** An arena path entry of the gfx config. */
export interface ArenaPathInfo {
    /** Arena path title. */
    name: string;
    /** Path of the arena scene file, or empty. */
    rnd: string;
    /** Path of the arena trigger file. */
    triggers: string;
    /** Camera path length in frames, rescaled to the song length. */
    length: number;
    /** Path length factor of the tunnel scroll speed. */
    pathLength: number;
    /** Arena path index. Index 4 is the boss path. */
    path: number;
}

/** Ticks in one beat. */
export const ticksPerBeat = 480;
/** Ticks in one bar. */
export const ticksPerBar = ampTicksPerBar;

const pathStartTick = -7680;
const scrollLengthTicks = 184320;
const scrollTempo = 120;
const scrollDivisor = 850;
const clockLeadTicks = 50;
const defaultTweaks = [1, 1, 0.93, 0.8];
const insaneSkill = 3;
const groupSongCount = 4;
const tutorialWorld = 'Tutorial';
const degToRad = Math.PI / 180;
const introStartTick = -7680;
const introEndTick = -3840;
const bankStartTick = -7300;
const bankThreshold = 0.003;
const moveLengthMs = 400;
const camMoveSpeed = 0.01;
const checkpointMinTicks = 3840;
const trackCenter = 0.5;
const riseStart = -3840;
const riseLength = 480;
const riseFrames = 100;
const poseRest = 1000;
const hitLength = 160;
const armFrameRate = 0.06;
const ruleSetGame = 0;
const gameStateBegin = 4;
const instrumentNames = ['drum', 'bass', 'synth', 'guitar', 'vocal', 'fx'];
const armNames = ['left', 'middle', 'right'];
const targetCount = 3;
const dividerMargin = 1.2;
const dividerShrink = 1.1;
const beatStart = 'A';
const beatEnd = 'B';
const beatMovie = 3;
const renderTargetsWork = true;
const bossArenaPath = 4;
const winArena = 'Winarena';
const testAnim = 'test anim';
const healthEvent = 'health';
const endEvent = 'end';
const pathUnlockedEvent = 'path_unlocked';
const endStateWon = 0;
const normalSongType = 0;
const defaultWinSequenceTicks = 3840;
const remixTutorialTrack = 3;
const white = [1, 1, 1, 1];
const powerupKeys = [
    '',
    'autocatcher',
    'multiplier',
    'slowdown',
    'freestyle',
    'bumper',
    'crippler',
];
const soloRow = 1;
const gemPassTicks = -20;
const focusPlayer = 0;
const localPlayer = 0;
const catchTrackType = 5;
const pitchTrackType = 2;
const stageCompleteEvent = 'stage_complete';
const particleArmsSuffix = '_arena_particle_arms';
const particleArmsKey = 'particle_arms';

function setTransChildren(parent: Node, children: Node[]): void {
    if (parent.trans === null) {
        return;
    }
    for (const c of parent.trans.children) {
        c.parent = null;
    }
    parent.trans.children = [];
    for (const c of children) {
        if (c.trans === null) {
            continue;
        }
        c.trans.parent = parent.trans;
        parent.trans.children.push(c.trans);
    }
}

const avatarCamera = 'game_close';
const avatarNear = 0.02;
const avatarFar = 0.05;

function resetXfmTree(t: TransNode): void {
    t.local.set(identity());
    for (const c of t.children) {
        resetXfmTree(c);
    }
}

function clamp01(x: number): number {
    return Math.min(Math.max(x, 0), 1);
}

/**
 * Amplitude in-game scene played by a deterministic autoplay. The scene draws the arena, the solo
 * tunnel of tracks and gems, the ship, and the camera rig.
 */
export class AmpGameScene implements FrequencyScene {
    /** Loaded scene graph. */
    public world: World;
    /** Current song tick. Negative during the intro. */
    public tick: number;
    /** Skill level, 0 to 3. */
    public skill!: number;
    /** Tunnel scroll speed factor for the song, arena, and skill. */
    public scrollScale = 1;
    private lastTime: number | null = null;
    private lastTick!: number;
    private startTick!: number;
    private msPerTick!: number;
    private songTicks!: number;
    private camPath: TransAnimNode | null = null;
    private arenaView: Node | null;
    private arenaLocalView: Node | null;
    private tnlView: Node | null;
    private localCam: CamNode | null;
    private frameScale = 1;
    private frameOffset = 0;
    private arenaMovies: MovieNode[] = [];
    private movieMats: { mat: RtMat; stage: number; tex: string }[] = [];
    private movieAnims: MatAnimNode[] = [];
    private beatTick: number | null = null;
    private winner = false;
    private freq = new PlayerFreq();
    private victoryLap = false;
    private winnerBar = Number.NaN;
    private clear: Float32Array = Float32Array.of(0, 0, 0, 1);
    private baseClear: Float32Array = Float32Array.of(0, 0, 0, 1);
    private camPathFrames: number[][] | null = null;
    private camPlanes = new Map<string, number[]>();
    private lightColors: { light: LightNode; diffuse: Float32Array }[] = [];
    private cfg!: GfxConfig;
    private ampSong!: AmpSong;
    private sections!: Sections;
    private play!: Autoplay;
    private geom!: TnlGeom;
    private gems!: TnlGems;
    private bursts!: GemBursts;
    private flashes!: HitFlashes;
    private arrows!: StreakArrows;
    private connector!: ConnectorBeam;
    private shipBeams!: ShipBeams;
    private grid!: TnlGrid;
    private fires!: TnlFires;
    private triggers!: TriggerMgr;
    private gates: GateLoop | null = null;
    private passMats: RtMat[][] = [];
    private trackColors: Float32Array[] = [];
    private ckptMat!: RtMat | null;
    private ckptFinishMat!: RtMat | null;
    private highlightMat!: RtMat | null;
    private introMats: (RtMat | null)[] = [];
    private trackColorLight!: LightNode | null;
    private viewDistance!: number;
    private views: { [k: string]: Node | null } = {};
    private flyIn!: TransAnimNode | null;
    private introTilt!: number;
    private ship!: ShipRig;
    private catcher!: CatcherRig;
    private divider!: Divider;
    private trackFade!: number;
    private tutorial!: boolean;
    private bank = { level: 0, vel: 0 };
    private velocity = 0;
    private free = false;
    private path!: BlendedPath;
    private paths: boolean[] = [];
    private winShell: Node | null;
    private winShellTicks: number;
    private winShellRate: number;
    private winShellStart: number | null = null;
    private winShellUnlock = false;
    private winSequenceTicks: number;
    private unlockDoneTicks = 0;
    private won = false;
    private wonBar = 0;
    private resultDoneTick = Infinity;
    private arms: ParticleArms;
    private freestyle: Freestyle | null = null;
    private crippler!: CripplerFx;
    private jiggle!: CamJiggle;
    private jiggleOffset = [0, 0, 0];
    /** Whether cripplers hit the player's track in a row while the view follows the game camera. */
    public cripplerAttacks = false;
    /** Whether the free view shows every gem and panel of every track, enabled or not. */
    public everyNote = true;
    /** Whether the in-game HUD draws while the view follows the game camera. */
    public showHud = true;
    private hud: AmpHud;
    private slowdownOverlay: SlowdownOverlay;
    private slowdownRules: SlowdownRules;
    private slowdowns: Deploy[] = [];

    constructor(
        manager: Manager,
        /** Song being played. */
        public song: SongInfo,
        /** Arena path, or null for the song's scene without one. */
        public arena: ArenaPathInfo | null,
        /** Gfx config. */
        public gfx: DataArray,
        /** Song MIDI. */
        public midi: ArrayBufferSlice,
        skill: number,
        private triggerFiles: DataArray[],
        private hudInfo: HudInfo,
        /** First remix pattern file, or null. */
        public pattern: ArrayBufferSlice | null = null,
    ) {
        resetRandom();
        this.world = new World(manager);
        const w = this.world;
        this.skill = skill;
        this.cfg = new GfxConfig(gfx);
        this.hud = new AmpHud(w, this.cfg, hudInfo);
        this.slowdownOverlay = new SlowdownOverlay(w);
        this.slowdownRules = {
            speed: findNumber(hudInfo.game, 'slowdown_speed') ?? 1,
            startTicks: findNumber(hudInfo.game, 'slowdown_start_ticks') ?? 1,
            stopTicks: findNumber(hudInfo.game, 'slowdown_stop_ticks') ?? 1,
        };
        this.arenaView = w.find('arena top.view');
        this.arenaLocalView = w.find('tnl local1 arena.view');
        this.tnlView = w.find('tnl.view');
        if (this.tnlView !== null) {
            this.tnlView.anims = this.tnlView.anims.filter((n) => n.name !== testAnim);
        }
        this.localCam = w.find<CamNode>('tnl cam1');
        this.winShell = w.find('win_shell.view');
        const arms = w.find('win_arms.view');
        if (this.winShell !== null && arms !== null) {
            arms.draws.push(this.winShell);
        }
        const shell = this.cfg.array('win_shell') ?? [];
        this.winShellTicks = findNumber(shell, 'duration') ?? 0;
        this.winShellRate =
            this.winShellTicks === 0
                ? 1
                : (findNumber(shell, 'anim_length') ?? 0) / this.winShellTicks;
        this.winSequenceTicks = this.cfg.number('win_sequence_duration', defaultWinSequenceTicks);

        if (arena !== null && arena.rnd !== '') {
            for (const o of manager.order) {
                if (
                    o.className === 'Environ' &&
                    manager.loadDirs.get(o.name) === arena.rnd.slice(0, arena.rnd.lastIndexOf('/'))
                ) {
                    this.baseClear = o.fogColor.slice();
                    break;
                }
            }
            for (const n of w.nodes.values()) {
                if (n instanceof TransAnimNode && n.data.trans === 'outer 1.cam') {
                    this.camPath = n;
                    n.target = null;
                    w.find('outer 1.cam')?.trans?.local.set(identity43());
                    break;
                }
            }
        }
        if (this.camPath === null) {
            this.camPath = w.find<TransAnimNode>('tunnel path');
        }
        const amp = this.camPath?.keys.amp;
        if (amp !== undefined) {
            this.camPathFrames = [amp.transKeys, amp.rotKeys, amp.scaleKeys].map((keys) =>
                keys.map((k) => k.frame),
            );
        }
        this.setupMovies();

        const boss = arena !== null && arena.path === bossArenaPath;
        this.flyIn = w.find<TransAnimNode>(
            boss ? 'tnl cam boss fly-in_s.tnm' : 'tnl cam fly-in_s.tnm',
        );
        this.introTilt =
            this.cfg.number(boss ? 'camera_boss_intro_tilt' : 'camera_intro_tilt', 90) * degToRad;
        for (const name of [
            'tnl cam fly-in_s.tnm',
            'tnl cam boss fly-in_s.tnm',
            'tnl cam intro1.tnm',
        ]) {
            const anim = w.find<TransAnimNode>(name);
            if (anim !== null) {
                anim.target = null;
            }
        }
        for (const name of ['tnl cam1', 'tnl win cam1', 'outer 1.cam']) {
            const cam = w.find<CamNode>(name);
            if (cam !== null) {
                this.camPlanes.set(name, [cam.data.near, cam.data.far]);
            }
        }
        this.trackColorLight = w.find<LightNode>('tunnel track color.lit');
        for (const env of ['tunnel solo.env', 'ship.env']) {
            for (const l of w.find<EnvironNode>(env)?.lights ?? []) {
                this.lightColors.push({ light: l, diffuse: l.diffuse.slice() });
            }
        }
        const multiEnv = w.find('tunnel multi.env');
        if (multiEnv !== null) {
            multiEnv.showing = false;
        }
        const soloEnv = w.find('tunnel solo.env');
        if (soloEnv !== null) {
            soloEnv.showing = true;
        }
        for (const name of [
            'tnl local1.view',
            'tnl local1 part2.view',
            'tnl local1 part3.view',
            'tnl local1 part4.view',
            'panel mat render.view',
            'grid1.view',
            'tnl opaque',
            'activator0.view',
            'boundary.view',
            'boundary top.view',
        ]) {
            this.views[name] = w.find(name);
        }
        const part2 = this.views['tnl local1 part2.view'];
        if (part2 !== null) {
            part2.draws = part2.draws.filter((d) => d.name !== 'tnl transparent');
        }
        for (let i = 1; i <= 3; i++) {
            const v = w.find(`activator${i}.view`);
            if (v !== null) {
                v.showing = false;
            }
        }
        const armsConfig =
            (arena !== null ? findArray(gfx, `${arena.name}${particleArmsSuffix}`) : null) ??
            findArray(gfx, particleArmsKey) ??
            [];
        this.arms = new ParticleArms(w, armsConfig);
        this.setSong(song, midi, skill, pattern);
    }

    /**
     * Plays another song of the same arena, or the same song at another skill, from its intro.
     *
     * @param song Song metadata, including tempo and length in bars.
     * @param midi Song MIDI file.
     * @param skill Skill level from 0 to 3.
     * @param pattern Remix pattern file that supplies the pitch track gems, or null.
     */
    public setSong(
        song: SongInfo,
        midi: ArrayBufferSlice,
        skill: number,
        pattern: ArrayBufferSlice | null = null,
    ): void {
        const w = this.world;
        const arena = this.arena;
        this.song = song;
        this.midi = midi;
        this.pattern = pattern;
        this.skill = skill;
        this.msPerTick = 60000 / song.bpm / ticksPerBeat;
        this.songTicks = song.songBars * ticksPerBar;
        this.startTick = -song.introBars * ticksPerBar - clockLeadTicks;
        this.tutorial = (this.arena?.name ?? song.arenaPath).startsWith(tutorialWorld);
        this.frameScale = 1;
        this.frameOffset = 0;
        this.restoreCamPath();
        if (arena !== null && arena.rnd !== '' && !this.tutorial) {
            this.setSongTicks(arena);
        }
        this.scrollScale = this.computeScrollScale();
        const s = this.scrollScale;

        this.ampSong = parseAmpSong(midi, song.introBars, song.songBars, skill, pattern);
        this.sections = new Sections(song.sectionStartBars, song.songBars);
        const checkpointBars = skill === insaneSkill || this.ampSong.remix ? 0 : 2;
        this.play = new Autoplay(this.ampSong, this.sections, {
            enableOrder: song.enableOrder,
            checkpointBars,
            strandBars: 11,
            captureThreshold: 2,
            moveLengthTicks: moveLengthMs / this.msPerTick,
            camMoveSpeed,
            startTick: this.startTick,
        });
        this.victoryLap = arena?.name === winArena;
        if (this.victoryLap) {
            this.play.victoryLap();
        } else if (this.ampSong.remix) {
            this.play.remix(remixTutorialTrack);
        } else if (!this.tutorial) {
            this.placePowerups();
        }
        this.slowdowns = this.play.deploys.filter((d) => d.kind === Powerup.Slowdown);
        this.hud.setSong({
            song: this.ampSong,
            sections: this.sections,
            play: this.play,
            skill,
            songTicks: this.songTicks,
            msPerTick: this.msPerTick,
            tutorial: this.tutorial,
            victoryLap: this.victoryLap,
        });
        const numTracks = Math.max(this.ampSong.tracks.length, 1);
        this.path = new BlendedPath(this.camPath, this.msPerTick);
        this.geom = new TnlGeom(
            this.path,
            this.cfg,
            numTracks,
            s,
            this.tutorial ? Infinity : song.songBars + 1,
        );
        this.gems = new TnlGems(w, this.cfg, this.ampSong, this.geom, this.play, s);
        this.bursts = new GemBursts(w, this.cfg, this.geom, s);
        this.flashes = new HitFlashes(w, this.cfg, this.geom, s);
        this.arrows = new StreakArrows(w, this.cfg, this.geom, s, numTracks, this.hud.nextPhrases);
        this.grid = new TnlGrid(this.geom, w.find<MultiMeshNode>('grid.mm'));
        this.fires = new TnlFires(w, this.cfg, this.geom, s);
        this.setFreeCamera(this.free);
        this.viewDistance = this.cfg.number('view_distance', 2) * s;

        this.setupCameras(s);
        this.setupMaterials();
        this.trackFade = 1 / s;
        for (const { light, diffuse } of this.lightColors) {
            for (let c = 0; c < 4; c++) {
                light.diffuse[c] = diffuse[c] / s;
            }
        }
        const realtime = w.find('realtime.view');
        if (realtime !== null && realtime.filters.length > 0) {
            realtime.filters[0].filter.params = [this.msPerTick, 0];
        }

        this.ship = new ShipRig(w, this.cfg, s);
        this.connector = new ConnectorBeam(w, this.cfg, this.ampSong, this.play, this.geom, s);
        this.connector.free = this.free;
        if (this.cfg.number('show_seeker', 1) !== 0 && song.noSeeker !== true) {
            this.connector.seeker = new Seeker(w, this.cfg, this.geom, s);
        }
        this.gems.glowSizes = this.connector.glowSizes;
        this.shipBeams = new ShipBeams(
            w,
            this.gfx,
            this.geom,
            s,
            Float32Array.from(this.cfg.numbers('player_color_green')),
        );
        this.freestyle =
            this.ampSong.freestyle !== null
                ? new Freestyle(w, this.cfg, this.ampSong.freestyle, s)
                : null;
        this.crippler?.stop(null, false);
        this.crippler = new CripplerFx(w, this.cfg, s);
        this.jiggle = new CamJiggle(this.cfg, s);
        this.catcher = new CatcherRig(w, this.cfg, s, this.geom.panelWidth);
        this.divider = new Divider(w, this.geom, this.sections, s, this.tutorial);

        const paths: boolean[] = [];
        if (!this.tutorial) {
            for (let i = 0; i < groupSongCount; i++) {
                paths.push(arena !== null && i < arena.path);
            }
        }
        this.paths = paths;
        this.clear = this.baseClear.slice();
        this.beatTick = null;
        this.winner = false;
        this.winnerBar = Number.NaN;
        this.showPanelTex();
        this.triggers = new TriggerMgr(
            w,
            {
                getClearColor: () => this.clear,
                setClearColor: (c) => this.clear.set(Array.from(c).slice(0, 4)),
                handleBeat: (note) => this.handleBeat(note),
                blendToPath: (anim, loop, useTime, length, start, frame, loopStart, loopEnd) =>
                    this.path.blendTo(
                        anim,
                        loop,
                        useTime,
                        length,
                        start,
                        frame,
                        loopStart,
                        loopEnd,
                    ),
                arenaDoneIn: (ms, command) => this.arenaDoneIn(ms, command),
                moveParticleArms: (name, from, to, ticks) => this.arms.move(name, from, to, ticks),
                avatarInstrument: (player, pose) => {
                    if (player === localPlayer) {
                        this.freq.setPose(pose);
                    }
                },
                avatarBodyAnimate: (player, clip, oneShot) => {
                    if (player === localPlayer) {
                        this.freq.setBaseAnim(clip, oneShot);
                    }
                },
                avatarGemCatch: (player, lane, restartPose) => {
                    if (player === localPlayer) {
                        this.freq.catchGem(lane, restartPose);
                    }
                },
            },
            paths,
        );
        for (const f of this.triggerFiles) {
            this.triggers.load(f);
        }
        this.gates = new GateLoop(w);
        this.bank = { level: 0, vel: 0 };
        this.velocity = 0;
        this.restart();
    }

    private restoreCamPath(): void {
        const amp = this.camPath?.keys.amp;
        if (amp === undefined || this.camPathFrames === null) {
            return;
        }
        [amp.transKeys, amp.rotKeys, amp.scaleKeys].forEach((keys, i) =>
            keys.forEach((k, j) => (k.frame = this.camPathFrames![i][j])),
        );
    }

    private restart(): void {
        this.triggers.reset();
        this.path.set(this.camPath);
        this.won = false;
        this.resultDoneTick = Infinity;
        this.unlockDoneTicks = 0;
        this.winShellStart = null;
        if (this.winShell !== null) {
            this.winShell.showing = false;
        }
        this.winnerBar = Number.NaN;
        this.setWinner(false);
        this.fires.reset();
        this.bursts.reset();
        this.flashes.reset();
        this.arrows.reset();
        this.connector.reset();
        this.shipBeams.reset();
        this.tick = this.startTick;
        this.lastTick = this.tick;
        this.arms.reset(this.tick);
        this.crippler.stop(this.geom, true);
        this.jiggle.reset();
        if (this.victoryLap && !this.free) {
            this.freestyle?.start(this.tick, false, this.tick * this.msPerTick);
        } else {
            this.freestyle?.stop();
        }
        this.triggers.gameState = gameStateBegin;
        this.triggers.ruleSet = ruleSetGame;
        this.triggers.setTime(this.tick, this.tick * this.msPerTick, 0);
        this.freq.clear(this.tick);
        this.triggers.fire('begin');
        this.triggers.lyricEvent('');
        if (this.victoryLap && this.ampSong.freestyle !== null) {
            this.fireFreestyleTrack();
        } else {
            this.fireNewTrack(this.play.startTrack);
        }
    }

    private setSongTicks(arena: ArenaPathInfo): void {
        const L = arena.length;
        const S = this.songTicks;
        const P = pathStartTick;
        if (S <= 0) {
            return;
        }
        this.frameScale = (L - P) / (S - P);
        this.frameOffset = P - this.frameScale * P;
        const path = this.camPath;
        if (path === null || path.keys.amp === undefined) {
            return;
        }
        const scale = (S - P) / (L - P);
        const offset = P - scale * P;
        const fit = (keys: F.Key<Float32Array>[]) =>
            keys.forEach((k) => (k.frame = k.frame * scale + offset));
        fit(path.keys.amp.transKeys);
        fit(path.keys.amp.rotKeys);
        fit(path.keys.amp.scaleKeys);
    }

    private setupMovies(): void {
        const w = this.world;
        const texes: string[] = [];
        for (let i = 1; i <= 4; i++) {
            const m = w.find<MovieNode>(`movie${i}.mov`);
            if (m === null) {
                continue;
            }
            this.arenaMovies.push(m);
            texes.push(m.data.tracks[0]?.tex ?? '');
        }
        const movieNodes = new Set<Node>(this.arenaMovies);
        for (const n of w.nodes.values()) {
            if (
                n instanceof MatAnimNode &&
                n.keys.stages.some((st) => st.tex.some((k) => texes.includes(k.value)))
            ) {
                movieNodes.add(n);
            }
        }
        for (const n of w.nodes.values()) {
            n.anims = n.anims.filter((a) => !movieNodes.has(a));
        }
        for (const n of movieNodes) {
            if (n instanceof MatAnimNode) {
                this.movieAnims.push(n);
            }
        }
        for (const o of w.manager.objects.values()) {
            if (o.className !== 'Mat') {
                continue;
            }
            o.stages.forEach((st, k) => {
                if (texes.includes(st.tex)) {
                    const mat = w.mat(o.name);
                    if (mat !== null) {
                        this.movieMats.push({ mat, stage: k, tex: st.tex });
                    }
                }
            });
        }
    }

    private handleBeat(note: string): void {
        if (this.arenaMovies.length <= beatMovie) {
            return;
        }
        if (note === beatStart) {
            this.beatTick = this.tick;
            this.arenaMovies[beatMovie].setFrame(0);
            this.showPanelTex();
        } else if (note === beatEnd && this.beatTick !== null) {
            this.beatTick = null;
            this.showPanelTex();
        }
    }

    private showPanelTex(): void {
        const beat =
            this.beatTick !== null ? this.arenaMovies[beatMovie]?.data.tracks[0]?.tex : undefined;
        const tex = this.winner ? this.freq.avatar?.targetTex : beat;
        for (const m of this.movieMats) {
            m.mat.stages[m.stage].tex = tex ?? m.tex;
        }
    }

    /**
     * Sets the player's FreQ. The arena screens show the FreQ while the player is winning.
     *
     * @param avatar FreQ to show, or null for none.
     */
    public setAvatar(avatar: FreqAvatar | null): void {
        avatar?.snapCamera(avatarCamera, avatarNear, avatarFar);
        this.freq.setAvatar(avatar, this.tick ?? 0);
        this.showPanelTex();
    }

    private updateWinner(t: number): void {
        const bar = Math.floor(t / ticksPerBar);
        if (bar === this.winnerBar || bar < 0 || bar >= this.song.songBars) {
            return;
        }
        this.winnerBar = bar;
        const n = this.ampSong.tracks.length;
        const tick = bar * ticksPerBar;
        const fullMix =
            !this.free &&
            !this.victoryLap &&
            n > 0 &&
            this.ampSong.tracks.every((_, track) => this.play.captureAt(track, bar, tick) !== null);
        this.setWinner(fullMix);
    }

    private setWinner(winner: boolean): void {
        if (winner === this.winner) {
            return;
        }
        this.winner = winner;
        this.showPanelTex();
    }

    private arenaDoneIn(ms: number, command: string): void {
        if (command === 'unlock') {
            this.unlockDoneTicks = ms / this.msPerTick;
        } else if (command === 'all') {
            this.unlockDoneTicks = ms;
        }
    }

    private finish(): void {
        const unlocked =
            this.song.type === normalSongType &&
            this.arena !== null &&
            this.paths[this.arena.path] === false;
        this.triggers.player = 0;
        this.triggers.fire(healthEvent);
        this.triggers.gameState = endStateWon;
        this.triggers.fire(endEvent);
        this.fireFreestyleTrack();
        this.resultDoneTick =
            this.tick + this.winSequenceTicks + (unlocked ? this.unlockDoneTicks : 0);
        this.winShellStart = this.tick;
        this.winShellUnlock = unlocked;
        this.won = true;
        this.wonBar = Math.floor(this.tick / ticksPerBar);
        this.freestyle?.start(this.tick, true, this.tick * this.msPerTick);
    }

    private updateWinShell(t: number): void {
        const shell = this.winShell;
        if (shell === null || this.winShellStart === null) {
            return;
        }
        const elapsed = t - this.winShellStart;
        if (this.winShellTicks <= elapsed) {
            if (this.winShellUnlock && this.arena !== null) {
                this.paths[this.arena.path] = true;
                this.triggers.fire(pathUnlockedEvent);
            }
            this.winShellStart = null;
            shell.showing = false;
            return;
        }
        shell.setFrame(elapsed * this.winShellRate);
        shell.updateWorld(null);
        shell.showing = true;
    }

    private setupCameras(s: number): void {
        const w = this.world;
        const fov = this.cfg.number('camera_fov', 70) * degToRad;
        const z = (k: string) => Float32Array.from(this.cfg.numbers(k));
        const tnlZ = z('tnl_z');
        const tnlzZ = z('tnlz_z');
        const arenaZ = z('arena_z');
        const cam = w.find<CamNode>('tnl cam1');
        const planes = this.camPlanes.get('tnl cam1');
        if (cam === null || planes === undefined) {
            return;
        }
        const near = planes[0] * s;
        const far = planes[1] * s;
        const set = (name: string, n: number, f: number, zr: Float32Array) => {
            const c = w.find<CamNode>(name);
            if (c === null) {
                return;
            }
            c.data.near = n;
            c.data.far = f;
            c.data.fov = fov;
            c.data.zRange = zr;
        };
        set('tnl cam1', near, far, tnlZ);
        set('tnl cam1z', near, far, tnlzZ);
        const win = this.camPlanes.get('tnl win cam1');
        if (win !== undefined) {
            set('tnl win cam1', win[0], win[1], Float32Array.of(tnlzZ[1], tnlzZ[1]));
        }
        const outer = this.camPlanes.get('outer 1.cam');
        if (outer !== undefined) {
            set('outer 1.cam', outer[0], outer[1], arenaZ);
        }
        set('outer near 1.cam', near, far, tnlzZ);
        const pitch = this.cfg.number('player_cam_base_pitch', 0) * degToRad;
        const offset = this.cfg.numbers('player_cam_base_offset').map((x) => x * s);
        const c = Math.cos(pitch);
        const sn = Math.sin(pitch);
        cam.trans?.local.set([
            1,
            0,
            0,
            0,
            c,
            sn,
            0,
            -sn,
            c,
            offset[0] ?? 0,
            offset[1] ?? 0,
            offset[2] ?? 0,
        ]);
    }

    private setupMaterials(): void {
        const w = this.world;
        const colors = instrumentNames.map((n) => {
            const c = w.manager.find<F.Mat>(`panel mat ${n}.mat`, 'Mat');
            const base = c?.amp?.base ?? Float32Array.of(1, 1, 1, 1);
            return Float32Array.of(base[0], base[1], base[2], 1);
        });
        this.trackColors = this.ampSong.tracks.map((t) => colors[t.instrument]);
        if (this.trackColors.length === 0) {
            this.trackColors.push(colors[Instrument.Bass]);
        }
        const panel = w.manager.find<F.Mat>('panel mat bass.mat', 'Mat');
        if (panel !== null) {
            this.passMats = colors.map((color, inst) =>
                panel.stages.map((st, i) =>
                    i === 0
                        ? passMaterial(
                              `tnl std panel mat pass ${i} ${inst}`,
                              panel,
                              i,
                              panel.blend,
                              st.blend,
                              true,
                              color,
                          )
                        : passMaterial(
                              `tnl std panel mat pass ${i}`,
                              panel,
                              i,
                              st.blend,
                              F.Blend.Src,
                              false,
                              Float32Array.of(0, 0, 0, 0),
                          ),
                ),
            );
        }
        if (!renderTargetsWork) {
            this.substituteTargetTextures();
        }
        this.ckptMat = w.mat('panel ckpt.mat');
        this.ckptFinishMat = w.mat('panel ckpt finish.mat');
        this.highlightMat = w.mat('panel mat highlight.mat');
        for (let i = 1; i <= 4; i++) {
            this.introMats.push(w.mat(`panel intro ${i}.mat`));
        }
    }

    private substituteTargetTextures(): void {
        const interference = this.world.mat('panel render interference.mat');
        const scale = this.world.mat('panel render scale.mat');
        for (const passes of this.passMats) {
            const [first, second] = passes;
            if (first !== undefined && interference !== null) {
                first.stages[0] = interference.stages[0];
                first.data.stages[0] = {
                    ...first.data.stages[0],
                    tex: interference.data.stages[0].tex,
                    useXfm: interference.data.stages[0].useXfm,
                };
            }
            if (second !== undefined && scale !== null) {
                second.stages[0] = { xfm: second.stages[0].xfm, tex: scale.stages[0].tex };
                second.data.stages[0] = { ...second.data.stages[0], tex: scale.data.stages[0].tex };
            }
        }
        const view = this.world.find('panel mat render.view');
        if (view !== null) {
            view.showing = false;
        }
    }

    private computeScrollScale(): number {
        const tweaks = this.cfg.numbers('difficulty_scale_tweaks');
        const tweak = tweaks[this.skill] ?? defaultTweaks[this.skill];
        const scrollTicks = this.tutorial ? 0 : this.songTicks;
        const songLength = scrollTicks > 0 && this.arena !== null ? scrollTicks : scrollLengthTicks;
        const pathLength =
            scrollTicks > 0 && this.arena !== null ? this.arena.pathLength : scrollDivisor;
        return (
            (tweak * this.song.tunnelScale * scrollLengthTicks * scrollTempo * pathLength) /
            (songLength * this.song.bpm * scrollDivisor)
        );
    }

    /**
     * Continues the song from a tick without firing the events before it.
     *
     * @param tick Song tick to continue from.
     */
    public seek(tick: number): void {
        this.tick = tick;
        this.lastTick = tick;
    }

    /**
     * Plays the song at another skill level from its intro.
     *
     * @param skill Skill level from 0 to 3.
     */
    public setSkill(skill: number): void {
        this.setSong(this.song, this.midi, skill, this.pattern);
    }

    /**
     * Evaluates the tunnel path.
     *
     * @param tick Song tick to evaluate.
     * @returns Path frame at the tick, with its translation in world units.
     */
    public pathXfm(tick: number): Matrix43 {
        return this.geom.path.xfm(tick);
    }

    private fireNewTrack(track: number): void {
        const t = this.ampSong.tracks[track];
        this.triggers.player = 0;
        this.triggers.instrument = t?.instrument ?? -1;
        this.triggers.mode = this.ampSong.remix ? pitchTrackType : catchTrackType;
        this.triggers.fire('new_track');
    }

    private fireFreestyleTrack(): void {
        if (this.ampSong.freestyle === null) {
            return;
        }
        this.triggers.player = localPlayer;
        this.triggers.instrument = this.ampSong.freestyleInstrument;
        this.triggers.mode = this.ampSong.freestyle;
        this.triggers.fire('new_track');
    }

    private placePowerups(): void {
        const game = this.hudInfo.game;
        const dist = findArray(game, 'powerup_dist') ?? [];
        const weights = powerupKeys.map((k) => {
            const row = findArray(dist, k)?.[soloRow];
            return Array.isArray(row) ? row.map(Number) : [];
        });
        this.play.placePowerups(findNumber(game, 'powerup_prob_solo') ?? 0, weights, {
            multiplierBars: findNumber(game, 'multiplier_duration_bars') ?? 0,
            slowdownBars: findNumber(game, 'slowdown_duration_bars') ?? 0,
            freestyleBars: findNumber(game, 'freestyle_duration_bars_solo') ?? 0,
        });
    }

    private fireEvents(from: number, to: number): void {
        for (const b of this.ampSong.world) {
            if (b.tick > from && b.tick <= to) {
                this.triggers.note = b.letter;
                this.triggers.fire('beat');
            }
        }
        for (const l of this.ampSong.lyrics) {
            if (l.tick > from && l.tick <= to) {
                this.triggers.lyricEvent(l.text);
            }
        }
        if (this.free) {
            return;
        }
        if (!this.victoryLap && !this.tutorial) {
            for (const end of this.sections.ends.slice(0, -1)) {
                if (end * ticksPerBar > from && end * ticksPerBar <= to) {
                    this.triggers.player = 0;
                    this.triggers.fire(stageCompleteEvent);
                }
            }
        }
        for (const m of this.play.moves) {
            if (m.tick > from && m.tick <= to) {
                this.fireNewTrack(m.to);
            }
        }
        for (const h of this.play.hits) {
            if (h.gem.tick > from && h.gem.tick <= to) {
                this.triggers.player = 0;
                this.triggers.gemPos = h.gem.lane;
                this.triggers.fire('hit');
                this.ship.fire(h.gem.lane, this.tick * this.msPerTick);
                this.catcher.hit(h.gem.lane, this.tick * this.msPerTick);
                const kind = this.play.powerupAt(h.track, Math.floor(h.gem.tick / ticksPerBar));
                this.bursts.start(
                    h.track,
                    h.gem.tick,
                    slotLateral(h.gem.lane),
                    this.tick * this.msPerTick,
                    kind,
                );
                this.flashes.start(h.track, h.gem.tick, slotLateral(h.gem.lane));
                this.connector.catchGem(h.gem.tick);
                this.shipBeams.fire(h.gem.lane, h.track, this.tick * this.msPerTick);
            }
        }
        for (const c of this.play.captures) {
            if (c.tick > from && c.tick <= to) {
                this.triggers.fire('phrase_capture');
                this.showCapture(c);
            }
        }
        this.arrows.fire(from, to);
        this.fireDeploys(from, to);
        if (this.ampSong.remix) {
            this.fireFocusHits(from, to);
        }
    }

    private fireFocusHits(from: number, to: number): void {
        const track = this.ampSong.tracks[this.play.trackAt(to)];
        for (const g of track?.gems ?? []) {
            const passTick = g.tick + gemPassTicks;
            if (passTick > to) {
                break;
            }
            if (passTick > from) {
                this.triggers.player = focusPlayer;
                this.triggers.gemPos = g.lane;
                this.triggers.fire('hit');
            }
        }
    }

    private showCapture(c: Capture): void {
        const end = c.endBar * ticksPerBar;
        const color = this.trackColors[c.track] ?? this.trackColors[0];
        if (c.freestyle === true) {
            this.fires.start(
                freestyleFirePlayer,
                c.track,
                false,
                c.tick,
                c.tick,
                end,
                color,
                color,
                color,
                [],
            );
            return;
        }
        const playable = (bar: number) =>
            this.play.isEnabledBar(c.track, bar, c.tick) &&
            this.play.captureAt(c.track, bar, c.tick - 1) === null;
        const gemTicks = this.fires.gemTicks(c.tick, end, playable);
        if (c.auto === true) {
            this.fires.start(
                chunkFirePlayer,
                c.track,
                true,
                c.tick,
                c.tick,
                end,
                white,
                white,
                color,
                gemTicks,
            );
        } else {
            this.fires.start(
                chunkFirePlayer,
                c.track,
                false,
                c.tick,
                c.tick,
                end,
                color,
                color,
                color,
                gemTicks,
            );
        }
    }

    private fireDeploys(from: number, to: number): void {
        const ms = this.tick * this.msPerTick;
        for (const d of this.play.deploys) {
            if (d.tick > from && d.tick <= to) {
                if (d.kind === Powerup.Freestyle) {
                    this.freestyle?.start(d.tick, false, ms);
                } else if (d.kind === Powerup.Multiplier) {
                    this.connector.seeker?.startMultiplier(d.tick, d.endTick);
                }
            }
            if (d.kind === Powerup.Freestyle && d.endTick > from && d.endTick <= to) {
                this.freestyle?.stop();
            }
        }
    }

    private panelState(track: number, bar: number, tick: number): PanelState {
        const drawn =
            bar >= 0 &&
            bar < (this.free ? this.song.songBars + 1 : this.gems.drawnEndBar(track, tick));
        if (!drawn) {
            return { transparent: true, checkpoint: null };
        }
        const enabled =
            this.free && this.everyNote
                ? this.play.wouldEnableBar(track, bar)
                : this.play.isEnabledBar(track, bar, tick);
        const inSong = bar < this.song.songBars && enabled;
        const barTick = bar * ticksPerBar;
        if (!inSong && barTick > checkpointMinTicks) {
            let since = Infinity;
            for (const d of this.divider.ticks) {
                if (d <= barTick) {
                    since = barTick - d;
                }
            }
            if (since < ticksPerBar) {
                return {
                    transparent: true,
                    checkpoint: barTick >= this.songTicks ? this.ckptFinishMat : this.ckptMat,
                };
            }
        }
        const owned = !this.free && this.play.captureAt(track, bar, tick) !== null;
        return { transparent: owned || !inSong, checkpoint: null };
    }

    private drawPanels(ctx: DrawContext, tick: number, playerTrack: number): void {
        const g = this.geom;
        const n = this.ampSong.tracks.length;
        const first = this.free ? 0 : Math.max(g.firstBar, 0);
        const end = this.free ? this.song.songBars + 1 : g.firstBar + ringBars;
        const states = new Map<number, PanelState>();
        const state = (t: number, b: number) => {
            const key = t * 4096 + b;
            let st = states.get(key);
            if (st === undefined) {
                st = this.panelState(t, b, tick);
                states.set(key, st);
            }
            return st;
        };
        for (let t = 0; t < n; t++) {
            for (let b = end - 1; b >= first; b--) {
                const geo = g.panelGeometry(t, b);
                const st = state(t, b);
                if (geo !== null && st.checkpoint !== null) {
                    drawGeometry(ctx, geo, st.checkpoint, F.ZMode.ZRead);
                }
            }
        }
        const passes = this.passMats[0]?.length ?? 0;
        for (let p = 0; p < passes; p++) {
            for (let t = 0; t < n; t++) {
                for (let b = end - 1; b >= first; b--) {
                    const geo = g.panelGeometry(t, b);
                    const st = state(t, b);
                    if (geo !== null && !st.transparent && st.checkpoint === null) {
                        drawGeometry(
                            ctx,
                            geo,
                            this.passMats[this.ampSong.tracks[t].instrument][p],
                            F.ZMode.ZReadWrite,
                        );
                    }
                }
            }
        }
        if (!this.free) {
            this.drawBarValues(ctx, first, end, playerTrack, false, state);
        }
    }

    private drawBarValues(
        ctx: DrawContext,
        first: number,
        end: number,
        playerTrack: number,
        writeDepth: boolean,
        state: (t: number, b: number) => PanelState,
    ): void {
        for (let b = end - 1; b >= first; b--) {
            const geo = this.geom.panelGeometry(playerTrack, b);
            if (geo === null || !state(playerTrack, b).transparent) {
                continue;
            }
            const intro = this.introMats.length + b;
            const mat = b < 0 && intro >= 0 ? this.introMats[intro] : this.highlightMat;
            drawGeometry(ctx, geo, mat, writeDepth ? F.ZMode.ZReadWrite : F.ZMode.ZRead);
        }
    }

    private placeCamera(t: number): { camera: Matrix43; view: Matrix43 } {
        const track = this.geom.blendCell(true, this.play.position(t), t, trackCenter);
        let camera = identity();
        rotateBasisAboutX(track, this.cfg.number('view_down_angle', -35) * degToRad, camera);
        for (let c = 0; c < 3; c++) {
            camera[9 + c] = track[9 + c] - camera[3 + c] * this.viewDistance;
        }
        const view = camera.slice();
        if (t < introEndTick && !this.tutorial && this.flyIn !== null) {
            let f = t;
            for (const flt of this.flyIn.filters) {
                f = flt.apply(f);
            }
            camera = compose(this.flyIn.evalFrame(f), camera);
            const tilt =
                lerp(1, 0, clamp01((t - introStartTick) / (introEndTick - introStartTick))) *
                this.introTilt;
            view.set(camera);
            rotateBasisAboutX(camera, tilt, view);
        }
        const level = this.tutorial
            ? this.cfg.number('view_tutorial_pull_back_level', 0)
            : this.cfg.number('view_pull_back_base_levels', 0);
        const pull = this.cfg.numbers('view_pull_back').map((x) => x * this.scrollScale * level);
        for (let c = 0; c < 3; c++) {
            view[9 + c] =
                camera[9 + c] +
                (pull[0] ?? 0) * track[c] +
                (pull[1] ?? 0) * track[3 + c] +
                (pull[2] ?? 0) * track[6 + c];
        }
        const fs = this.freestyle;
        const slid =
            fs !== null && fs.active && !this.free
                ? blendXfm(view, fs.camXfm(this.geom.path.xfm(t)), fs.blend(t))
                : view;
        const slide = this.world.find('tnl cam slide1');
        slide?.trans?.local.set(slid);
        const fx = identity();
        fx.set(this.jiggleOffset, 9);
        this.world.find('tnl cam fx1')?.trans?.local.set(fx);
        return { camera, view };
    }

    /**
     * Advances the song by the elapsed viewer time.
     *
     * @param viewerInput Viewer frame input, with its time in milliseconds.
     * @returns Draw commands of the frame.
     */
    public update(viewerInput: ViewerRenderInput): DrawContext {
        const time = viewerInput.time;
        const realDt = this.lastTime !== null ? time - this.lastTime : 0;
        if (this.lastTime !== null) {
            const speed = this.free
                ? 1
                : slowdownSpeed(this.slowdowns, this.slowdownRules, this.tick);
            this.tick += ((time - this.lastTime) / this.msPerTick) * speed;
            if (this.tick > this.songTicks) {
                if (this.free || this.tutorial || this.victoryLap) {
                    this.restart();
                } else if (!this.won) {
                    this.finish();
                } else if (this.tick >= this.resultDoneTick) {
                    this.restart();
                }
            }
        }
        this.lastTime = time;
        const t = this.tick;
        const ms = t * this.msPerTick;
        const dt = t - this.lastTick;
        this.fireEvents(this.lastTick, t);
        const prevPos = this.play.position(this.lastTick);
        this.lastTick = t;

        const frame = this.frameScale * t + this.frameOffset;
        this.arenaView?.setFrame(frame);
        this.triggers.setTime(t, ms, clamp01(t / this.songTicks));
        this.triggers.poll();
        this.gates?.update(time);
        this.updateWinner(t);
        if (this.won) {
            this.setWinner((Math.floor(t / ticksPerBar) - this.wonBar) % 2 === 0);
        }
        this.updateWinShell(t);
        if (this.beatTick === null && !this.winner) {
            for (const a of this.movieAnims) {
                a.setFrame(t);
            }
        }
        if (this.beatTick === null) {
            for (const m of this.arenaMovies) {
                m.setFrame(t);
            }
        } else if (this.arenaMovies.length > beatMovie) {
            this.arenaMovies[beatMovie].setFrame(t - this.beatTick);
        }
        this.tnlView?.setFrame(t);

        this.geom.poll(t);
        this.fires.update(t, ms, dt);
        const playerTrack = this.play.trackAt(t);
        this.connector.seeker?.update(t, ms);
        this.connector.update(t, dt * this.msPerTick);
        if (!this.free) {
            this.updateCrippler(t, ms, dt * this.msPerTick, playerTrack);
            this.jiggleOffset = this.jiggle.update(realDt);
            this.arms.poll(t, (x) => this.geom.path.xfm(x));
        }
        if (Math.abs(dt) > 1) {
            this.velocity = (this.play.position(t) - prevPos) / Math.abs(dt);
        }
        this.updateTrackLight(t);
        const { camera, view } = this.placeCamera(t);
        this.arenaLocalView?.updateWorld(null);
        this.arenaView?.updateWorld(null);

        const fs =
            this.freestyle !== null && this.freestyle.active && !this.free ? this.freestyle : null;
        const activator = this.views['activator0.view'];
        if (activator !== null && activator !== undefined && !this.free) {
            activator.showing = fs?.showShip ?? true;
        }
        if (activator?.trans) {
            activator.trans.local.set(
                this.geom.blendCell(true, this.play.camPosition(t), t, trackCenter),
            );
            this.catcher.update(t, ms);
            activator.updateWorld(null);
        }
        this.grid.update(
            t,
            playerTrack,
            (tr, b) => this.play.isEnabledBar(tr, b, t) && this.play.captureAt(tr, b, t) === null,
        );
        this.updateBank(t);
        this.ship.hidden = !(fs?.showShip ?? true);
        this.ship.update(
            t,
            ms,
            camera,
            view,
            this.viewDistance,
            this.bank.level,
            fs !== null ? { xfm: fs.shipXfm(t, this.geom.path.xfm(t)), blend: fs.blend(t) } : null,
        );
        this.divider.update(t);

        const ctx = new DrawContext();
        this.freq.avatar?.render(ctx, t);
        this.arenaLocalView?.draw(ctx);
        const cam = ctx.cam;
        const env = ctx.env;
        this.views['panel mat render.view']?.draw(ctx);
        ctx.currentTarget = null;
        ctx.cam = cam;
        ctx.env = env;
        this.views['tnl local1.view']?.draw(ctx);
        this.fires.drawChunks(ctx);
        this.divider.draw(ctx);
        this.drawPanels(ctx, t, playerTrack);
        this.connector.seeker?.draw(ctx);
        this.views['tnl local1 part2.view']?.draw(ctx);
        this.gems.draw(ctx, t, ms);
        if (!this.free) {
            this.crippler.draw(ctx, ms);
        }
        this.views['grid1.view']?.draw(ctx);
        this.gems.drawSpotlights(ctx, t, ms);
        this.connector.draw(ctx);
        if (!this.free) {
            this.bursts.draw(ctx, t, ms);
            this.arrows.draw(ctx, t, dt * this.msPerTick);
            this.flashes.draw(ctx, dt * this.msPerTick);
            const shipXfm = this.ship.node?.trans?.world;
            if (shipXfm !== undefined) {
                this.shipBeams.draw(ctx, shipXfm, t, ms);
            }
        }
        this.fires.drawFlames(ctx);
        this.views['tnl local1 part3.view']?.draw(ctx);
        if (this.geom.firstBar < 0 && !this.free) {
            const state = (tr: number, b: number) => this.panelState(tr, b, t);
            this.drawBarValues(
                ctx,
                this.geom.firstBar,
                Math.min(this.geom.firstBar + 8, 0),
                playerTrack,
                true,
                state,
            );
        }
        if (!this.free) {
            this.ship.draw(ctx);
            fs?.draw(ctx, this.ship.node, t, ms);
        }
        this.views['tnl local1 part4.view']?.draw(ctx);
        if (!this.free) {
            this.slowdownOverlay.draw(ctx, this.slowdowns, this.slowdownRules.stopTicks, t);
        }
        if (this.showHud && !this.free) {
            this.hud.update(t, ms, realDt);
            this.hud.draw(ctx, t, ms);
        }
        return ctx;
    }

    private updateCrippler(t: number, ms: number, dtMs: number, playerTrack: number): void {
        if (
            this.cripplerAttacks &&
            this.crippler.idle &&
            t >= 0 &&
            t < this.songTicks &&
            !this.won
        ) {
            this.crippler.start(this.geom, ms, t);
        }
        const position = this.play.position(t);
        const kick = this.crippler.update(
            this.geom,
            { position, track: playerTrack, idle: position === playerTrack },
            ms,
            t,
            dtMs,
        );
        if (kick !== 0) {
            this.jiggle.kick(kick);
        }
    }

    private updateBank(t: number): void {
        const vel = t < bankStartTick ? 0 : this.velocity;
        const magnitude = this.cfg.number('ship_bank_magnitude', 0.4);
        const target = vel <= -bankThreshold ? -magnitude : vel >= bankThreshold ? magnitude : 0;
        const spring = this.cfg.number('ship_bank_spring', 0.1);
        const damper = this.cfg.number('ship_bank_damper', 0.5);
        this.bank.vel += spring * (target - this.bank.level) - damper * this.bank.vel;
        this.bank.level += this.bank.vel;
    }

    private updateTrackLight(t: number): void {
        const light = this.trackColorLight;
        if (light === null) {
            return;
        }
        const p = this.play.position(t);
        const n = this.trackColors.length;
        const i = Math.floor(p);
        const f = p - i;
        const from = this.trackColors[((i % n) + n) % n];
        const to = this.trackColors[(((i + 1) % n) + n) % n];
        const fade = lerp(0, this.trackFade, clamp01((t + ticksPerBeat) / ticksPerBeat));
        for (let c = 0; c < 4; c++) {
            light.diffuse[c] = (to[c] * f + from[c] * (1 - f)) * fade;
        }
    }

    /**
     * Reads the clear colour.
     *
     * @returns The live RGBA clear colour, not a copy.
     */
    public clearColor(): Float32Array {
        return this.clear;
    }

    /**
     * Reads the game camera.
     *
     * @returns Game camera state, or null without a game camera.
     */
    public followCamera(): CamState | null {
        return this.localCam?.state() ?? null;
    }

    /**
     * Builds the whole song and hides the ship for a free camera, or restores the game view.
     *
     * @param free Whether the viewer camera moves freely.
     */
    public setFreeCamera(free: boolean): void {
        if (free && !this.free) {
            this.fires?.reset();
            this.bursts?.reset();
            this.flashes?.reset();
            this.arrows?.reset();
            this.connector?.reset();
            this.shipBeams?.reset();
            this.arms?.reset(this.tick);
            this.crippler?.stop(this.geom, true);
            this.jiggle?.reset();
            this.jiggleOffset = [0, 0, 0];
            this.freestyle?.stop();
        } else if (!free && this.free && this.victoryLap) {
            this.freestyle?.start(this.tick, false, this.tick * this.msPerTick);
        }
        if (this.connector !== undefined && this.connector.free !== free) {
            this.connector.reset();
            this.connector.free = free;
        }
        this.free = free;
        this.world.showAllViews = free;
        for (const name of ['activator0.view', 'grid1.view']) {
            const v = this.views[name];
            if (v !== null && v !== undefined) {
                v.showing = !free;
            }
        }
        this.geom.fullTrackEnd = free ? this.song.songBars + 1 : null;
        this.gems.fullTrack = free;
        this.gems.everyNote = free && this.everyNote;
    }

    /**
     * Places the game camera at the end of the intro fly-in, then restores it.
     *
     * @returns Camera state at the end of the intro, or null without a game camera.
     */
    public startCamera(): CamState | null {
        this.geom.poll(introEndTick);
        this.placeCamera(introEndTick);
        this.arenaLocalView?.updateWorld(null);
        const state = this.localCam?.state() ?? null;
        this.geom.poll(this.tick);
        this.placeCamera(this.tick);
        this.arenaLocalView?.updateWorld(null);
        return state;
    }

    /**
     * Does not release resources. The scene does not create GPU resources.
     *
     * @param _device Unused GPU device.
     */
    public destroy(_device: GfxDevice): void {}
}

const trodeSizes = new WeakMap<Node, number>();

class ShipRig {
    private view: Node | null;
    private mesh: MeshNode | null;
    private env: Node | null;
    private trodes: Node[] = [];
    private allAnim: Node | null;
    private introAnim: Node | null;
    private armAnims: (Node | null)[];
    private fireMs: (number | null)[] = [null, null, null];
    private offsetPivot: number[];
    private pivot: Float32Array;
    private introPos: number[];
    private scale: number;
    private introXfm: Matrix43;
    private introActive = true;
    private introEndTick: number;
    private introBlendEndTick: number;
    private fireScale: number;
    private fireOffset: number;
    private trodeSize = 1;
    private introTrode: number[][];
    private fireTrode: number[][];
    public hidden = false;

    constructor(
        private world: World,
        cfg: GfxConfig,
        s: number,
    ) {
        const v = (k: string) => [0, 1, 2].map((i) => cfg.numbers(k)[i] ?? 0);
        const offset = v('ship_offset');
        this.pivot = Float32Array.from(v('ship_pivot'));
        this.offsetPivot = offset.map((x, i) => (x + this.pivot[i]) * s);
        this.introPos = v('ship_intro_pos').map((x) => x * s);
        this.scale = cfg.number('ship_scale', 1) * s;
        this.introEndTick = cfg.number('ship_intro_end_tick', -5760);
        this.introBlendEndTick = cfg.number('ship_intro_blend_end_tick', -6800);
        this.fireScale = cfg.number('ship_fire_scale', 1);
        this.fireOffset = cfg.number('ship_fire_offset', 0);
        const keys = (k: string) =>
            (cfg.array(k) ?? [])
                .slice(1)
                .filter(Array.isArray)
                .map((a) => [Number(a[0]), Number(a[1])]);
        this.introTrode = keys('ship_intro_trode_size_mult');
        this.fireTrode = keys('ship_fire_trode_size_mult');
        this.view = world.find('ship_s.view');
        this.mesh = world.find<MeshNode>('ship_s.mesh');
        this.env = world.find('ship.env');
        this.allAnim = world.find('ship all.anim');
        this.introAnim = world.find('ship intro.anim');
        this.armAnims = armNames.map((a) => world.find(`ship arm ${a}_s.tnm`));
        const removed = new Set(['ship_s.mesh', 'scratch ribbon_s.line', 'ship ass_s.part']);
        for (const a of armNames) {
            removed.add(`ship ${a}_s.ps`);
            removed.add(`ship trode core ${a}_s.mesh`);
            const trode = world.find(`ship trode core ${a}_s.mesh`);
            if (trode !== null) {
                this.trodes.push(trode);
            }
        }
        const first = this.trodes[0];
        const local = first?.trans?.local;
        if (first !== undefined && local !== undefined) {
            this.trodeSize = trodeSizes.get(first) ?? Math.hypot(local[0], local[1], local[2]);
            trodeSizes.set(first, this.trodeSize);
        }
        if (this.view !== null) {
            this.view.draws = this.view.draws.filter((d) => !removed.has(d.name));
            this.view.anims = this.view.anims.filter((a) => !(a instanceof ParticleSysNode));
            if (this.view.trans !== null) {
                this.view.trans.origin = this.pivot.slice();
            }
        }
        const fx = world.find('ship fx_s.view');
        if (fx?.trans) {
            fx.trans.local.set(identity());
            fx.trans.children = fx.trans.children.filter((c) => c.name !== 'scratch ribbon_s.line');
        }
        const flyIn = world.find<TransAnimNode>('ship intro fly-in_s.tnm');
        const intro = world.find<TransAnimNode>('ship intro_s.tnm');
        const loadMs = 5200;
        const evalAt = (n: TransAnimNode | null) => {
            if (n === null) {
                return identity();
            }
            let f = loadMs;
            for (const flt of n.filters) {
                f = flt.apply(f);
            }
            return n.evalFrame(f);
        };
        if (flyIn !== null) {
            flyIn.target = null;
        }
        if (intro !== null) {
            intro.target = null;
        }
        this.introXfm = compose(evalAt(intro), evalAt(flyIn));
        for (let c = 9; c < 12; c++) {
            this.introXfm[c] *= this.scale;
        }
    }

    private keyValue(keys: number[][], frame: number): number {
        if (keys.length === 0) {
            return 1;
        }
        if (frame <= keys[0][0]) {
            return keys[0][1];
        }
        for (let i = 1; i < keys.length; i++) {
            if (frame < keys[i][0]) {
                return lerp(
                    keys[i - 1][1],
                    keys[i][1],
                    (frame - keys[i - 1][0]) / (keys[i][0] - keys[i - 1][0]),
                );
            }
        }
        return keys[keys.length - 1][1];
    }

    private scaleTrode(i: number, scale: number): void {
        const local = this.trodes[i]?.trans?.local;
        if (local === undefined) {
            return;
        }
        const size = scale * this.trodeSize;
        local.set([size, 0, 0, 0, size, 0, 0, 0, size], 0);
    }

    public fire(lane: number, ms: number): void {
        this.fireMs[lane] = ms;
    }

    public update(
        t: number,
        ms: number,
        camera: Matrix43,
        view: Matrix43,
        viewDistance: number,
        bank: number,
        override: { xfm: Matrix43; blend: number } | null,
    ): void {
        const node = this.view;
        if (node?.trans == null) {
            return;
        }
        let m = identity();
        const pos = xfmPoint(camera, this.offsetPivot[0], this.offsetPivot[1], this.offsetPivot[2]);
        const up = [0, 1, 2].map((c) => camera[9 + c] + camera[3 + c] * viewDistance - pos[c]);
        const fwd = [0, 1, 2].map((c) => camera[6 + c] + camera[c] * bank);
        orthonormal(m, up, fwd);
        m.set(pos, 9);
        let origin = this.pivot.slice();
        if (override !== null) {
            m = blendXfm(m, override.xfm, override.blend);
            this.introActive = false;
        } else if (t < this.introEndTick && this.introActive) {
            const introPos = xfmPoint(view, this.introPos[0], this.introPos[1], this.introPos[2]);
            if (this.introBlendEndTick <= t) {
                const blend = clamp01(
                    (this.introEndTick - t) / (this.introEndTick - this.introBlendEndTick),
                );
                for (let c = 0; c < 3; c++) {
                    m[9 + c] = lerp(m[9 + c], introPos[c], blend);
                }
            } else {
                const blend = clamp01(
                    (this.introBlendEndTick - t) / (this.introBlendEndTick - introStartTick),
                );
                const introXfm = compose(this.introXfm, view);
                for (let c = 0; c < 3; c++) {
                    m[9 + c] = lerp(introPos[c], introXfm[9 + c], blend);
                }
                interpBasis(m, introXfm, m, blend);
                origin = this.pivot.map((x) => x * (1 - blend));
            }
        }
        for (let i = 0; i < 9; i++) {
            m[i] *= this.scale;
        }
        node.trans.local.set(m);
        node.trans.origin = origin;
        const introTrodes =
            this.introTrode.length > 0 && t < this.introTrode[this.introTrode.length - 1][0];
        if (introTrodes) {
            for (let i = 0; i < this.trodes.length; i++) {
                this.scaleTrode(i, this.keyValue(this.introTrode, t));
            }
        }
        const fireEnd =
            this.fireTrode.length > 0 ? this.fireTrode[this.fireTrode.length - 1][0] : 0;
        for (let i = 0; i < this.armAnims.length; i++) {
            const f = this.fireMs[i];
            if (f === null) {
                continue;
            }
            const since = ms - f;
            this.armAnims[i]?.setFrame(this.fireScale * since * armFrameRate + this.fireOffset);
            if (!introTrodes) {
                this.scaleTrode(i, this.keyValue(this.fireTrode, since));
            }
            if (since >= fireEnd) {
                this.fireMs[i] = null;
            }
        }
        node.setFrame(ms);
        node.updateWorld(null);
        this.allAnim?.setFrame(t);
        if (t < 0) {
            this.introAnim?.setFrame(t);
        }
    }

    public get node(): Node | null {
        return this.view;
    }

    public draw(ctx: DrawContext): void {
        if (this.view === null || !this.view.showing || this.hidden) {
            return;
        }
        this.env?.draw(ctx);
        this.mesh?.draw(ctx);
        this.view.draw(ctx);
        for (const tr of this.trodes) {
            tr.draw(ctx);
        }
    }
}

class CatcherRig {
    private ambient: Node | null;
    private anim: Node | null;
    private hits: (Node | null)[] = [];
    private hitMs: (number | null)[] = [];

    constructor(world: World, cfg: GfxConfig, s: number, panelWidth: number) {
        const fx = world.find('activator fx0');
        const catcher = world.find('catcher_g');
        const targets: Node[] = [];
        const size = cfg.number('target_size', 0.2) * s;
        const offset = cfg.number('target_offset', 0.01) * s;
        for (let i = 0; i < targetCount; i++) {
            const tv = world.find(`target ${i}_s.view`);
            this.hits.push(world.find(`target hit ${i}_s.tnm`));
            this.hitMs.push(null);
            if (tv === null) {
                continue;
            }
            targets.push(tv);
            for (const c of tv.trans?.children ?? []) {
                resetXfmTree(c);
            }
            tv.trans?.local.set([
                size,
                0,
                0,
                0,
                size,
                0,
                0,
                0,
                1,
                (slotLateral(i) - trackCenter) * panelWidth,
                0,
                offset,
            ]);
        }
        if (fx !== null && catcher !== null) {
            setTransChildren(fx, [catcher]);
            fx.draws = [catcher];
            catcher.draws = targets;
            setTransChildren(catcher, targets);
        }
        this.ambient = world.find('target ambient_s.view');
        this.anim = world.find('target anim_s.view');
    }

    public hit(lane: number, ms: number): void {
        this.hitMs[lane] = ms;
    }

    public update(t: number, ms: number): void {
        this.hits.forEach((h, i) => {
            let f = 0;
            const at = this.hitMs[i];
            if (at !== null) {
                f = ms - at;
                if (f > hitLength) {
                    this.hitMs[i] = null;
                    f = 0;
                }
            }
            h?.setFrame(f);
        });
        if (t <= 0) {
            this.anim?.setFrame(clamp01((t - riseStart) / riseLength) * riseFrames - riseFrames);
        } else {
            this.anim?.setFrame(poseRest);
        }
        this.ambient?.setFrame(ms);
    }
}

class Divider {
    public ticks: number[];
    private view: Node | null;
    private top: Node | null;
    private current = Number.NaN;

    constructor(
        private world: World,
        private geom: TnlGeom,
        sections: Sections,
        s: number,
        tutorial: boolean,
    ) {
        this.ticks = sections.dividerTicks();
        if (tutorial) {
            this.ticks.pop();
        }
        this.view = world.find('boundary.view');
        this.top = world.find('boundary top.view');
        let hx = -Infinity;
        let hy = -Infinity;
        for (const tr of geom.tracks) {
            for (const p of [tr.left, tr.right]) {
                hx = Math.max(hx, p[0]);
                hy = Math.max(hy, p[1]);
            }
        }
        const size = (Math.hypot(hx, hy) * dividerMargin) / dividerShrink;
        if (this.view?.trans) {
            this.view.trans.local.set([size, 0, 0, 0, size, 0, 0, 0, size, 0, 0, -s]);
            const transparent = world.find('boundary transparent.view');
            this.view.draws = this.view.draws.filter((d) => d !== transparent);
        }
        const topTrans = this.top?.trans;
        const viewTrans = this.view?.trans;
        if (topTrans && viewTrans && !topTrans.children.includes(viewTrans)) {
            topTrans.children.push(viewTrans);
            viewTrans.parent = topTrans;
        }
        const text = world.find('boundary msg');
        if (text !== null) {
            text.showing = false;
        }
        const flash = world.find('boundary flash.mesh');
        if (flash !== null) {
            flash.showing = false;
        }
    }

    public update(t: number): void {
        const section = this.ticks.find((x) => x - t >= -ticksPerBar);
        if (this.view === null || this.top?.trans == null) {
            return;
        }
        this.view.showing = section !== undefined;
        if (section === undefined) {
            return;
        }
        if (section !== this.current) {
            this.current = section;
            this.top.trans.local.set(this.geom.path.xfm(section));
        }
        this.view.setFrame(t);
        this.top.updateWorld(null);
    }

    public draw(ctx: DrawContext): void {
        const env = ctx.env;
        this.view?.draw(ctx);
        ctx.env = env;
    }
}
