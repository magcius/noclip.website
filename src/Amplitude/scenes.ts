import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { CameraController } from '../Camera.js';
import { DataFetcher } from '../DataFetcher.js';
import { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import { SceneContext, SceneDesc, SceneGroup } from '../SceneBase.js';
import * as UI from '../ui.js';
import InputManager from '../InputManager.js';
import { SceneGfx, ViewerRenderInput } from '../viewer.js';
import {
    BitmapResolver,
    FrequencyRenderer,
    MovieTexture,
    createFittedSelect,
} from '../Frequency/render.js';
import { MovieNode, World } from '../Frequency/scene.js';
import type { Tex } from '../Frequency/rnd.js';
import { DataArray, findPath, findSymbol, parseDataArray } from './dta.js';
import { freestylusSceneDesc } from './freestylus.js';
import { FreqAvatar, FreqAvatars, Prefab, freqsSceneDesc } from './freqs.js';
import { AmpGameScene, ArenaPathInfo, SongInfo } from './gameplay.js';
import type { HudInfo } from './hud.js';
import { IpuMovie } from './ipu.js';
import { type MemcardInfo, memoryCardIconSceneDesc } from './memcard.js';
import { type MetaInfo, MetaScene, metaArenas, metaScreens } from './meta.js';
import { bandTexName } from './metaui.js';
import { powerupsSceneDesc } from './powerups.js';
import { projectorSceneDesc } from './projector.js';
import { Manager, decodeChunkStream, decodeGzip, decodeHmxBitmap } from './rnd.js';
import { ShipsScene } from './ships.js';
import { VortexScene } from './vortex.js';

const frontEndCameraSpeedMult = 1 / 1000;
const defaultArenaIndex = 0;
const arenaTitles: { [world: string]: string } = {
    Tutorial: 'Training',
    Constructo: 'Neotropolis',
    Factory: 'Beat Factory',
    DarkMetropolis: 'Metaclouds',
    PowerSrc: 'Elektro Kore',
    Wasteland: 'Blastlands',
};
const arenaScreenIndex = metaScreens.findIndex((s) => s.screen === 's_g_sel_arena');

const pathBase = 'Amplitude';
const tutorialWorld = 'Tutorial';

interface Manifest {
    arenaForceMerge: string[];
    arenaPaths: ArenaPathInfo[];
    common: { path: string; mergeAll: boolean; forceMerge: string[] }[];
    files: string[];
    gfx: DataArray;
    songs: SongInfo[];
    meta: MetaInfo;
    freqs: { avatar: DataArray; prefabs: Prefab[] };
    hud: HudInfo;
    memcard: MemcardInfo;
}

class FileCache {
    private files = new Map<string, Promise<ArrayBufferSlice>>();
    public manifest: Manifest | null = null;
    private present = new Set<string>();

    constructor(private dataFetcher: DataFetcher) {}

    public destroy(_device: GfxDevice): void {}

    public async init(): Promise<void> {
        if (this.manifest !== null) {
            return;
        }
        const data = await this.dataFetcher.fetchData(`${pathBase}/manifest.json`);
        this.manifest = JSON.parse(
            new TextDecoder().decode(data.createTypedArray(Uint8Array)),
        ) as Manifest;
        this.present = new Set(this.manifest.files);
    }

    public has(path: string): boolean {
        return this.present.has(path);
    }

    public fetch(path: string): Promise<ArrayBufferSlice> {
        let p = this.files.get(path);
        if (p === undefined) {
            p = this.dataFetcher.fetchData(`${pathBase}/${encodeURI(path)}`).then((d) => {
                const slice = d as ArrayBufferSlice;
                if (path.endsWith('.rnd')) {
                    return decodeChunkStream(slice);
                }
                if (path.endsWith('.gz')) {
                    return decodeGzip(slice);
                }
                return slice;
            });
            this.files.set(path, p);
        }
        return p;
    }
}

/**
 * Lowercases a path, turns backslashes into slashes, and resolves its `.` and `..` components.
 *
 * @param path Path with either slash style.
 * @returns Relative path without a leading or trailing slash.
 */
export function normalizePath(path: string): string {
    const out: string[] = [];
    for (const c of path.replace(/\\/g, '/').toLowerCase().split('/')) {
        if (c === '..') {
            out.pop();
        } else if (c !== '.' && c !== '') {
            out.push(c);
        }
    }
    return out.join('/');
}

function bitmapPath(loadDir: string, file: string): string {
    const p = normalizePath(`${loadDir}/${file}`);
    const slash = p.lastIndexOf('/');
    return `${p.slice(0, slash + 1)}gen/${p.slice(slash + 1)}.gz`;
}

class IpuMovieTexture implements MovieTexture {
    public width: number;
    public height: number;
    public dirty = true;
    private frame = 0;
    private out: Uint8Array;

    constructor(private movie: IpuMovie) {
        this.width = movie.width;
        this.height = movie.height;
        this.out = new Uint8Array(this.width * this.height * 4);
    }

    public setFrame(f: number): void {
        const n = this.movie.frameCount;
        const index = ((Math.trunc(f) % n) + n) % n;
        if (index !== this.frame) {
            this.frame = index;
            this.dirty = true;
        }
    }

    public pixels(): Uint8Array {
        return this.movie.decodeFrame(this.frame, this.out);
    }
}

interface Loaded {
    manager: Manager;
    resolver: BitmapResolver;
    movies: Map<string, IpuMovieTexture>;
}

interface RndFile {
    path: string;
    forceMerge: string[];
}

/**
 * Loads Rnd files in order into one manager, with the bitmaps and movies the files refer to.
 *
 * @param cache File cache to fetch from.
 * @param files Files in load order, each with the objects that replace earlier definitions.
 * @returns Manager, bitmap resolver, and movie decoders by movie name.
 */
export async function loadRnds(cache: FileCache, files: RndFile[]): Promise<Loaded> {
    const buffers = await Promise.all(files.map((f) => cache.fetch(f.path)));
    const manager = new Manager();
    files.forEach((f, i) =>
        manager.readAmp(
            buffers[i],
            f.path.slice(0, f.path.lastIndexOf('/')),
            new Set(f.forceMerge),
        ),
    );

    const bitmapPaths = new Map<string, string>();
    const moviePaths = new Map<string, string>();
    for (const o of manager.objects.values()) {
        const dir = manager.loadDirs.get(o.name) ?? '';
        if (o.className === 'Tex' && o.bitmap !== '') {
            const p = bitmapPath(dir, o.bitmap);
            if (cache.has(p)) {
                bitmapPaths.set(o.name, p);
            }
        } else if (o.className === 'Movie' && o.file !== '') {
            const p = normalizePath(`${dir}/${o.file}`);
            if (cache.has(p)) {
                moviePaths.set(o.name, p);
            }
        }
    }
    const bitmaps = new Map<string, ArrayBufferSlice>();
    await Promise.all(
        [...bitmapPaths].map(async ([name, p]) => bitmaps.set(name, await cache.fetch(p))),
    );
    const movies = new Map<string, IpuMovieTexture>();
    await Promise.all(
        [...moviePaths].map(async ([name, p]) =>
            movies.set(name, new IpuMovieTexture(new IpuMovie(await cache.fetch(p)))),
        ),
    );
    const resolver: BitmapResolver = (tex) => {
        const data = bitmaps.get(tex.name);
        return data !== undefined ? decodeHmxBitmap(data) : null;
    };
    return { manager, resolver, movies };
}

function fetchPattern(cache: FileCache, song: SongInfo): Promise<ArrayBufferSlice | null> {
    return song.remixPattern !== undefined && song.remixPattern !== ''
        ? cache.fetch(song.remixPattern)
        : Promise.resolve(null);
}

function songMovieFile(cache: FileCache, song: SongInfo): RndFile[] {
    const path = `${song.dir}/movie.rnd`;
    return cache.has(path) ? [{ path, forceMerge: [] }] : [];
}

function loadSong(cache: FileCache, song: SongInfo, arena: ArenaPathInfo | null): Promise<Loaded> {
    const m = cache.manifest!;
    const files: RndFile[] = m.common.map((c) => ({ path: c.path, forceMerge: c.forceMerge }));
    files.push(...songMovieFile(cache, song));
    if (arena !== null && arena.rnd !== '') {
        files.push({ path: arena.rnd, forceMerge: m.arenaForceMerge });
    }
    return loadRnds(cache, files);
}

/**
 * Gives a world's movies their decoders.
 *
 * @param world World whose movie nodes receive decoders.
 * @param movies Decoders by movie name.
 * @returns Decoders by target texture name.
 */
export function bindMovies(
    world: World,
    movies: Map<string, IpuMovieTexture>,
): Map<string, MovieTexture> {
    const out = new Map<string, MovieTexture>();
    for (const m of world.movies) {
        const player = movies.get(m.name) ?? null;
        (m as MovieNode).player = player;
        if (player !== null) {
            for (const t of m.data.tracks) {
                out.set(t.tex, player);
            }
        }
    }
    return out;
}

const skillNames = ['Mellow', 'Normal', 'Brutal', 'Insane'];
const defaultSkill = 1;
const disabledOpacity = '0.4';

class AmplitudeRenderer extends FrequencyRenderer {
    public songIndex = 0;
    public skill = defaultSkill;
    private songSelect: UI.SingleSelect | null = null;
    private skillSelect: UI.SingleSelect | null = null;
    private arenaSelect: UI.SingleSelect | null = null;
    private everyNote: UI.Checkbox | null = null;
    private crippler: UI.Checkbox | null = null;
    private hud: UI.Checkbox | null = null;
    private arenaLoad = 0;

    constructor(
        private device: GfxDevice,
        private files: FileCache,
        private songs: SongInfo[],
        scene: AmpGameScene,
        loaded: Loaded,
        movies: Map<string, MovieTexture>,
        private arenas: ArenaPathInfo[],
        private arenaIndex: number,
    ) {
        super(device, scene, loaded.manager, loaded.resolver, movies);
        this.sharedOptions.push(
            { get: () => this.songIndex, set: (v) => this.selectSong(v) },
            { get: () => this.skill, set: (v) => this.selectSkill(v) },
            {
                get: () => (this.ampScene.everyNote ? 1 : 0),
                set: (v) => this.setEveryNote(v !== 0),
            },
        );
        if (arenas.length > 1) {
            this.sharedOptions.push({
                get: () => this.arenaIndex,
                set: (v) => this.selectArena(v),
            });
        }
        this.sharedOptions.push({
            get: () => (this.ampScene.cripplerAttacks ? 1 : 0),
            set: (v) => this.setCripplerAttacks(v !== 0),
        });
        this.sharedOptions.push({
            get: () => (this.ampScene.showHud ? 1 : 0),
            set: (v) => this.setShowHud(v !== 0),
        });
    }

    private setShowHud(on: boolean): void {
        this.ampScene.showHud = on;
        this.hud?.setChecked(on);
    }

    private setCripplerAttacks(on: boolean): void {
        this.ampScene.cripplerAttacks = on;
        this.crippler?.setChecked(on);
    }

    private selectArena(index: number): void {
        if (index === this.arenaIndex || index >= this.arenas.length) {
            return;
        }
        this.arenaIndex = index;
        this.arenaSelect?.setHighlighted(index);
        void this.loadArena(index);
    }

    private async loadArena(index: number): Promise<void> {
        const load = ++this.arenaLoad;
        const old = this.ampScene;
        const { scene, loaded, movies } = await buildScene(
            this.files,
            this.songs[this.songIndex],
            this.arenas[index],
            this.skill,
        );
        if (load !== this.arenaLoad) {
            return;
        }
        scene.everyNote = old.everyNote;
        scene.cripplerAttacks = old.cripplerAttacks;
        scene.showHud = old.showHud;
        scene.seek(old.tick);
        this.replaceScene(this.device, scene, loaded.manager, loaded.resolver, movies);
        scene.world.getBitmap = (n) => this.textures.bitmap(n);
    }

    private get ampScene(): AmpGameScene {
        return this.scene as AmpGameScene;
    }

    private selectSong(index: number): void {
        if (index === this.songIndex || index >= this.songs.length) {
            return;
        }
        this.songSelect?.setHighlighted(index);
        void this.loadSong(index);
    }

    private selectSkill(skill: number): void {
        if (skill === this.skill || skill >= skillNames.length) {
            return;
        }
        this.skill = skill;
        this.skillSelect?.setHighlighted(skill);
        this.ampScene.setSkill(skill);
    }

    private setEveryNote(on: boolean): void {
        this.ampScene.everyNote = on;
        this.everyNote?.setChecked(on);
    }

    private syncEveryNote(): void {
        const elem = this.everyNote?.elem;
        if (elem === undefined) {
            return;
        }
        elem.style.pointerEvents = this.followGameCamera ? 'none' : '';
        elem.style.opacity = this.followGameCamera ? disabledOpacity : '';
    }

    public override deserializeSaveState(src: ArrayBufferSlice): void {
        super.deserializeSaveState(src);
        this.syncEveryNote();
    }

    public async loadSong(index: number): Promise<void> {
        const song = this.songs[index];
        this.songIndex = index;
        const [loaded, midi, pattern] = await Promise.all([
            loadRnds(this.files, songMovieFile(this.files, song)),
            this.files.fetch(song.midi),
            fetchPattern(this.files, song),
        ]);
        const scene = this.ampScene;
        if (
            this.songIndex !== index ||
            (scene.song.key === song.key && scene.skill === this.skill)
        ) {
            return;
        }
        if (loaded.movies.size > 0) {
            this.textures.setMovies(bindMovies(scene.world, loaded.movies));
        }
        scene.setSong(song, midi, this.skill, pattern);
    }

    public createPanels(): UI.Panel[] {
        const panel = new UI.Panel();
        panel.customHeaderBackgroundColor = UI.COOL_BLUE_COLOR;
        panel.setTitle(UI.TIME_OF_DAY_ICON, 'Song');
        const songSelect = createFittedSelect();
        songSelect.setStrings(
            this.songs.map((s) =>
                s.artist !== '' && s.artist !== s.title ? `${s.artist}: ${s.title}` : s.title,
            ),
        );
        songSelect.onselectionchange = (i: number) => {
            this.selectSong(i);
            this.onstatechanged?.();
        };
        songSelect.setHighlighted(this.songIndex);
        this.songSelect = songSelect;
        panel.contents.appendChild(songSelect.elem);

        const skillSelect = createFittedSelect();
        skillSelect.setStrings(skillNames);
        skillSelect.onselectionchange = (i: number) => {
            this.selectSkill(i);
            this.onstatechanged?.();
        };
        skillSelect.setHighlighted(this.skill);
        this.skillSelect = skillSelect;
        panel.contents.appendChild(skillSelect.elem);

        if (this.arenas.length > 1) {
            const arenaSelect = createFittedSelect();
            arenaSelect.setStrings(this.arenas.map((a) => arenaLabel(a.name)));
            arenaSelect.onselectionchange = (i: number) => {
                this.selectArena(i);
                this.onstatechanged?.();
            };
            arenaSelect.setHighlighted(this.arenaIndex);
            this.arenaSelect = arenaSelect;
            panel.contents.appendChild(arenaSelect.elem);
        }

        const everyNote = new UI.Checkbox('Show every note', this.ampScene.everyNote);
        everyNote.onchanged = () => {
            this.ampScene.everyNote = everyNote.checked;
            this.onstatechanged?.();
        };
        this.everyNote = everyNote;
        const follow = this.createFollowCheckbox();
        const followChanged = follow.onchanged;
        follow.onchanged = () => {
            followChanged?.();
            this.syncEveryNote();
        };
        this.syncEveryNote();
        panel.contents.appendChild(everyNote.elem);
        panel.contents.appendChild(follow.elem);
        const crippler = new UI.Checkbox('Crippler attacks', this.ampScene.cripplerAttacks);
        crippler.onchanged = () => {
            this.ampScene.cripplerAttacks = crippler.checked;
            this.onstatechanged?.();
        };
        this.crippler = crippler;
        panel.contents.appendChild(crippler.elem);
        const hud = new UI.Checkbox('Show HUD', this.ampScene.showHud);
        hud.onchanged = () => {
            this.ampScene.showHud = hud.checked;
            this.onstatechanged?.();
        };
        this.hud = hud;
        panel.contents.appendChild(hud.elem);
        return [panel];
    }
}

function arenaLabel(name: string): string {
    const m = /(?:P(\d)|_(Boss))$/.exec(name);
    return m === null ? name : m[1] !== undefined ? `Path ${m[1]}` : 'Boss';
}

async function buildScene(
    cache: FileCache,
    song: SongInfo,
    arena: ArenaPathInfo | null,
    skill: number,
) {
    const m = cache.manifest!;
    const loaded = await loadSong(cache, song, arena);
    const [midi, pattern] = await Promise.all([cache.fetch(song.midi), fetchPattern(cache, song)]);
    const triggerPaths = [arena?.triggers ?? '', 'tunnel/gen/triggers.txt.bin'].filter(
        (p) => p !== '' && cache.has(p),
    );
    const triggers = await Promise.all(
        triggerPaths.map(async (p) => parseDataArray(await cache.fetch(p))),
    );
    const scene = new AmpGameScene(
        loaded.manager,
        song,
        arena,
        m.gfx,
        midi,
        skill,
        triggers,
        m.hud,
        pattern,
    );
    const movies = bindMovies(scene.world, loaded.movies);
    const avatars = new FreqAvatars(cache, m.freqs.avatar, m.freqs.prefabs, loaded.manager);
    const resolver = loaded.resolver;
    loaded.resolver = (tex) => {
        const data = avatars.bitmaps.get(tex.name);
        return data !== undefined ? decodeHmxBitmap(data) : resolver(tex);
    };
    scene.setAvatar(
        await avatars.load(
            Math.max(
                0,
                m.freqs.prefabs.findIndex((p) => !p.locked),
            ),
        ),
    );
    return { scene, loaded, movies };
}

function worldOf(arenaPath: string): string {
    const m = /^(Constructo|Factory|DarkMetropolis|PowerSrc|Wasteland|Tutorial)/.exec(arenaPath);
    return m !== null ? m[1] : '';
}

/**
 * Gets the shared file cache.
 *
 * @param context Scene context whose data share stores the cache.
 * @returns File cache with its manifest loaded.
 */
export async function fileCache(context: SceneContext): Promise<FileCache> {
    const cache = await context.dataShare.ensureObject<FileCache>(
        `${pathBase}/FileCache`,
        async () => new FileCache(context.dataFetcher),
    );
    await cache.init();
    return cache;
}

class WorldSceneDesc implements SceneDesc {
    constructor(
        public id: string,
        public name: string,
        private world: string = id,
        private arena: string | null = null,
        private defaultArena: string | null = null,
    ) {}

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const cache = await fileCache(context);
        const all = cache.manifest!.songs;
        const own =
            this.world === ''
                ? all.filter((s) => worldOf(s.arenaPath) !== tutorialWorld)
                : all.filter((s) => worldOf(s.arenaPath) === this.world);
        const songs =
            this.arena === null ? own : own.map((s) => ({ ...s, arenaPath: this.arena! }));
        const index = Math.max(
            0,
            own.findIndex((s) => s.arenaPath === this.defaultArena),
        );
        const arenaPaths = cache.manifest!.arenaPaths;
        const arenas =
            this.arena === null && this.world !== ''
                ? arenaPaths.filter((a) => worldOf(a.name) === this.world)
                : [];
        const arena = arenaPaths.find((a) => a.name === songs[index].arenaPath) ?? null;
        const { scene, loaded, movies } = await buildScene(
            cache,
            songs[index],
            arena,
            defaultSkill,
        );
        const r = new AmplitudeRenderer(
            device,
            cache,
            songs,
            scene,
            loaded,
            movies,
            arenas,
            Math.max(
                0,
                arenas.findIndex((a) => a === arena),
            ),
        );
        r.songIndex = index;
        scene.world.getBitmap = (n) => r.textures.bitmap(n);
        return r;
    }
}

const transitionSpeedStep = 0.25;
const maxTransitionSpeed = 4;

function transitionSpeedLabel(speed: number): string {
    return `Transition speed: ${speed}x`;
}

class MetaRenderer extends FrequencyRenderer {
    private screens: UI.SingleSelect | null = null;
    private arenas: UI.SingleSelect | null = null;
    private title: UI.Checkbox | null = null;
    private speed: UI.Slider | null = null;
    private screenIndex = 0;
    private arenaIndex = defaultArenaIndex;
    private freqs: FreqSwitcher;
    private repeat: BracketRepeat;

    constructor(
        device: GfxDevice,
        scene: MetaScene,
        manager: Manager,
        bitmaps: BitmapResolver,
        movies: Map<string, MovieTexture>,
        avatars: FreqAvatars,
        freqIndex: number,
        private input: InputManager,
    ) {
        super(device, scene, manager, bitmaps, movies);
        this.freqs = new FreqSwitcher(avatars, freqIndex, (name, avatar) =>
            scene.setFreq(name, avatar),
        );
        this.repeat = new BracketRepeat(input);
        this.sharedOptions.push(
            { get: () => this.screenIndex, set: (v) => this.selectScreen(v) },
            { get: () => this.arenaIndex, set: (v) => this.selectArena(v) },
            {
                get: () => (scene.showHud ? 1 : 0),
                set: (v) => {
                    scene.showHud = v !== 0;
                    this.title?.setChecked(scene.showHud);
                },
            },
            {
                get: () => Math.round(scene.transitionSpeed / transitionSpeedStep),
                set: (v) => this.setTransitionSpeed(v * transitionSpeedStep),
            },
            { get: () => this.freqs.index, set: (v) => this.freqs.select(v) },
            {
                get: () => scene.songIndex,
                set: (v) => {
                    scene.songIndex = v;
                },
            },
            {
                get: () => (scene.pictureShowing ? 1 : 0),
                set: (v) => {
                    scene.pictureShowing = v !== 0;
                },
            },
        );
    }

    /**
     * Switches FreQs on `{` and `}`, then draws the frame. On the Song screen, `[` and `]` switch
     * songs and `p` toggles the photo and bio.
     *
     * @param device Device to render with.
     * @param viewerInput Viewer frame input with the clock in milliseconds.
     */
    public override render(device: GfxDevice, viewerInput: ViewerRenderInput): void {
        const step = this.repeat.poll(viewerInput.time);
        const scene = this.scene as MetaScene;
        if (
            step !== null &&
            (step.shift ? this.freqs.step(step.forward) : scene.stepSong(step.forward))
        ) {
            this.onstatechanged?.();
        }
        if (this.input.isKeyDownEventTriggered('KeyP') && scene.togglePicture()) {
            this.onstatechanged?.();
        }
        super.render(device, viewerInput);
    }

    private setTransitionSpeed(speed: number): void {
        if (!(speed >= transitionSpeedStep && speed <= maxTransitionSpeed)) {
            return;
        }
        (this.scene as MetaScene).transitionSpeed = speed;
        this.speed?.setValue(speed);
        this.speed?.setLabel(transitionSpeedLabel(speed));
    }

    /**
     * Slows the free camera to the scale of the front end's rooms.
     *
     * @param c Camera controller to adjust.
     */
    public override adjustCameraController(c: CameraController): void {
        c.setSceneMoveSpeedMult(frontEndCameraSpeedMult);
    }

    private selectScreen(index: number): void {
        if (index >= metaScreens.length) {
            return;
        }
        this.screenIndex = index;
        this.screens?.setHighlighted(index);
        (this.scene as MetaScene).goToScreen(index);
    }

    private flyToScreen(index: number): void {
        const scene = this.scene as MetaScene;
        if (scene.onArrive === null) {
            const follow = this.sharedOptions[0];
            const before = follow.get();
            follow.set(1);
            scene.onArrive = () => {
                follow.set(before);
                this.onstatechanged?.();
            };
        }
        this.selectScreen(index);
    }

    private selectArena(index: number): void {
        if (index >= metaArenas.length) {
            return;
        }
        this.arenaIndex = index;
        this.arenas?.setHighlighted(index);
        (this.scene as MetaScene).focusArena(metaArenas[index]);
    }

    public createPanels(): UI.Panel[] {
        const scene = this.scene as MetaScene;
        const panel = new UI.Panel();
        panel.customHeaderBackgroundColor = UI.COOL_BLUE_COLOR;
        panel.setTitle(UI.LAYER_ICON, 'Frontend');
        const screens = createFittedSelect();
        screens.setStrings(metaScreens.map((s) => s.label));
        screens.onselectionchange = (i: number) => {
            this.flyToScreen(i);
            this.onstatechanged?.();
        };
        screens.setHighlighted(this.screenIndex);
        this.screens = screens;
        panel.contents.appendChild(screens.elem);
        const arenas = createFittedSelect();
        arenas.setStrings(metaArenas.map((a) => arenaTitles[a] ?? a));
        arenas.onselectionchange = (i: number) => {
            this.selectArena(i);
            if (this.screenIndex > arenaScreenIndex) {
                this.flyToScreen(arenaScreenIndex);
            }
            this.onstatechanged?.();
        };
        arenas.setHighlighted(this.arenaIndex);
        this.arenas = arenas;
        panel.contents.appendChild(arenas.elem);
        const title = new UI.Checkbox('Show HUD', scene.showHud);
        title.onchanged = () => {
            scene.showHud = title.checked;
            this.onstatechanged?.();
        };
        this.title = title;
        panel.contents.appendChild(title.elem);
        const speed = new UI.Slider();
        speed.setRange(transitionSpeedStep, maxTransitionSpeed, transitionSpeedStep);
        speed.setValue(scene.transitionSpeed);
        speed.setLabel(transitionSpeedLabel(scene.transitionSpeed));
        speed.onvalue = (v: number) => {
            this.setTransitionSpeed(v);
            this.onstatechanged?.();
        };
        this.speed = speed;
        panel.contents.appendChild(speed.elem);
        panel.contents.appendChild(this.createFollowCheckbox().elem);
        return [panel];
    }
}

const backKey = 'BracketLeft';
const nextKey = 'BracketRight';
const firstRepeatMs = 500;
const repeatMs = 20;

/**
 * Reads `[` and `]` presses with key repeat, and whether Shift turned the presses into `{` and `}`.
 */
export class BracketRepeat {
    private key: string | null = null;
    private nextAt = 0;

    constructor(private input: InputManager) {}

    /**
     * Reads the step pressed or repeated.
     *
     * @param time Viewer time in milliseconds.
     * @returns Step with its Shift state and direction, or null for none.
     */
    public poll(time: number): { shift: boolean; forward: boolean } | null {
        const input = this.input;
        let key: string | null = null;
        for (const k of [backKey, nextKey]) {
            if (input.isKeyDownEventTriggered(k)) {
                key = this.key = k;
                this.nextAt = time + firstRepeatMs;
            }
        }
        if (key === null && this.key !== null) {
            if (!input.isKeyDown(this.key)) {
                this.key = null;
            } else if (this.nextAt <= time) {
                key = this.key;
                this.nextAt = time + repeatMs;
            }
        }
        if (key === null) {
            return null;
        }
        return {
            shift: input.isKeyDown('ShiftLeft') || input.isKeyDown('ShiftRight'),
            forward: key === nextKey,
        };
    }
}

/** Switches the preset FreQ shown, loading each on demand and showing only the latest request. */
export class FreqSwitcher {
    private load = 0;

    constructor(
        private avatars: FreqAvatars,
        /** The preset shown or loading. */
        public index: number,
        private show: (name: string, avatar: FreqAvatar | null) => void,
    ) {
        this.select(index);
    }

    /**
     * Shows a preset.
     *
     * @param index Preset index from 0; an index past the end is ignored.
     */
    public select(index: number): void {
        if (index >= this.avatars.prefabs.length) {
            return;
        }
        this.index = index;
        const load = ++this.load;
        void this.avatars.load(index).then((avatar) => {
            if (load === this.load) {
                this.show(this.avatars.prefabs[index].name, avatar);
            }
        });
    }

    /**
     * Shows the previous or next preset, wrapping.
     *
     * @param forward True for the next preset, false for the previous one.
     * @returns Always true.
     */
    public step(forward: boolean): boolean {
        const n = this.avatars.prefabs.length;
        this.select((this.index + (forward ? 1 : -1) + n) % n);
        return true;
    }
}

const bandPictureTex = 'band_pic.bmp';

function addBandTextures(
    manager: Manager,
    bands: [string, ArrayBufferSlice][],
): Map<string, ArrayBufferSlice> {
    const out = new Map<string, ArrayBufferSlice>();
    const base = manager.find<Tex>(bandPictureTex, 'Tex');
    if (base === null) {
        return out;
    }
    for (const [song, data] of bands) {
        const name = bandTexName(song);
        manager.objects.set(name, { ...base, name });
        out.set(name, data);
    }
    return out;
}

class MetaSceneDesc implements SceneDesc {
    constructor(
        public id: string,
        public name: string,
    ) {}

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const cache = await fileCache(context);
        const meta = cache.manifest!.meta;
        const bands = Object.entries(meta.ui.bands);
        const [loaded, triggers, bandData] = await Promise.all([
            loadRnds(
                cache,
                meta.files.map((path) => ({ path, forceMerge: [] })),
            ),
            cache.fetch(meta.triggers),
            Promise.all(bands.map(([, path]) => cache.fetch(path))),
        ]);
        const bandTextures = addBandTextures(
            loaded.manager,
            bands.map(([song], i) => [song, bandData[i]]),
        );
        const freqs = cache.manifest!.freqs;
        const avatars = new FreqAvatars(cache, freqs.avatar, freqs.prefabs, loaded.manager);
        const resolver: BitmapResolver = (tex) => {
            const band = bandTextures.get(tex.name) ?? avatars.bitmaps.get(tex.name);
            return band !== undefined ? decodeHmxBitmap(band) : loaded.resolver(tex);
        };
        const freqIndex = Math.max(
            0,
            freqs.prefabs.findIndex((p) => !p.locked),
        );
        const scene = new MetaScene(
            loaded.manager,
            meta,
            parseDataArray(triggers),
            freqs.prefabs[freqIndex]?.name ?? null,
        );
        const r = new MetaRenderer(
            device,
            scene,
            loaded.manager,
            resolver,
            bindMovies(scene.world, loaded.movies),
            avatars,
            freqIndex,
            context.inputManager,
        );
        scene.world.getBitmap = (n) => r.textures.bitmap(n);
        return r;
    }
}

class VortexRenderer extends FrequencyRenderer {
    public createPanels(): UI.Panel[] {
        const panel = new UI.Panel();
        panel.customHeaderBackgroundColor = UI.COOL_BLUE_COLOR;
        panel.setTitle(UI.LAYER_ICON, 'Display');
        panel.contents.appendChild(this.createFollowCheckbox().elem);
        return [panel];
    }
}

class VortexSceneDesc implements SceneDesc {
    constructor(
        public id: string,
        public name: string,
    ) {}

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const cache = await fileCache(context);
        const config = findPath(cache.manifest!.gfx, 'vortices', this.id)!;
        const loaded = await loadRnds(cache, [
            { path: normalizePath(findSymbol(config, 'rnd')!), forceMerge: [] },
        ]);
        const scene = new VortexScene(loaded.manager, config);
        const r = new VortexRenderer(
            device,
            scene,
            loaded.manager,
            loaded.resolver,
            bindMovies(scene.world, loaded.movies),
        );
        scene.world.getBitmap = (n) => r.textures.bitmap(n);
        return r;
    }
}

class ShipsSceneDesc implements SceneDesc {
    constructor(
        public id: string,
        public name: string,
    ) {}

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const cache = await fileCache(context);
        const ship = cache.manifest!.common.find((c) => c.path.endsWith(shipFile))!;
        const loaded = await loadRnds(cache, [{ path: ship.path, forceMerge: [] }]);
        const scene = new ShipsScene(loaded.manager);
        const r = new FrequencyRenderer(
            device,
            scene,
            loaded.manager,
            loaded.resolver,
            bindMovies(scene.world, loaded.movies),
        );
        scene.world.getBitmap = (n) => r.textures.bitmap(n);
        return r;
    }
}

const shipFile = '/ship.rnd';
const id = 'Amplitude';
const name = 'Amplitude';

/** Amplitude's scenes in the viewer, grouped as front end, worlds, and models. */
export const sceneGroup: SceneGroup = {
    id,
    name,
    sceneDescs: [
        'Frontend',
        new MetaSceneDesc('Metagame_arena', 'City'),
        new VortexSceneDesc('launch', 'Launch Vortex'),
        'Worlds',
        new WorldSceneDesc('Tutorial', 'Training'),
        new WorldSceneDesc('Constructo', 'Neotropolis'),
        new WorldSceneDesc('Factory', 'Beat Factory'),
        new WorldSceneDesc('DarkMetropolis', 'Metaclouds'),
        new WorldSceneDesc('PowerSrc', 'Elektro Kore'),
        new WorldSceneDesc('Wasteland', 'Blastlands'),
        new WorldSceneDesc(
            'DarkMetropolis_Boss',
            'Metaclouds Boss',
            'DarkMetropolis',
            'DarkMetropolis_Boss',
        ),
        new WorldSceneDesc('Winarena', 'Win Arena', '', 'Winarena', 'Wasteland_Boss'),
        'Models',
        freestylusSceneDesc,
        freqsSceneDesc,
        memoryCardIconSceneDesc,
        powerupsSceneDesc,
        projectorSceneDesc,
        new ShipsSceneDesc('Ships', 'Ships'),
    ],
};
