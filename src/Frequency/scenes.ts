import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { DataFetcher } from '../DataFetcher.js';
import { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import { SceneContext, SceneDesc, SceneGroup } from '../SceneBase.js';
import * as UI from '../ui.js';
import { SceneGfx } from '../viewer.js';
import { GameScene, MenuScene } from './gameplay.js';
import { memoryCardIconSceneDesc } from './memcard.js';
import { Difficulty, Song, parseSong } from './midi.js';
import { PanelModel, PanelScene } from './models.js';
import { MoviePlayer } from './movie.js';
import type { Scoring } from './solo.js';
import type { AttractFile } from './freestyle.js';
import {
    BitmapResolver,
    FrequencyRenderer,
    FrequencyScene,
    MovieTexture,
    abmResolver,
    createFittedSelect,
    normalizePath,
} from './render.js';
import * as Rnd from './rnd.js';
import { MovieNode, World } from './scene.js';
import './tunnel.js';

const pathBase = 'Frequency';

interface SongInfo {
    dir: string;
    name: string;
    artist: string;
    stage: number;
    order: number;
    materials: string[];
    sectionBoundaries: number[];
    sectionInstances: number[];
    linearForm: boolean;
    trackKinds?: string[];
    enableCriteria?: number[][];
    linkedSections?: number[][][];
}

interface Manifest {
    arenas: string[];
    files: string[];
    songs: SongInfo[];
    scoring?: Scoring;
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
            p = this.dataFetcher
                .fetchData(`${pathBase}/${path}`)
                .then((x) => x as ArrayBufferSlice);
            this.files.set(path, p);
        }
        return p;
    }
}

interface RndFile {
    path: string;
    loadDir: string;
}

function songImagesFile(song: string): RndFile {
    return { path: `levels/${song}/images/gen/images.rnd`, loadDir: `levels/${song}/images` };
}

async function attractFile(cache: FileCache, song: string): Promise<AttractFile | null> {
    const path = `levels/${song}/attract.json`;
    if (!cache.has(path)) {
        return null;
    }
    return JSON.parse(
        new TextDecoder().decode((await cache.fetch(path)).createTypedArray(Uint8Array)),
    ) as AttractFile;
}

function songMidiPath(song: string): string {
    return `levels/${song}/${song}f1_c.mid`;
}

function gameFiles(arena: string, song: string): RndFile[] {
    return [
        { path: 'tunnel/gen/tunnel_new.rnd', loadDir: 'tunnel' },
        { path: 'tunnel/gen/launch.rnd', loadDir: 'tunnel' },
        { path: 'hud/gen/hud.rnd', loadDir: 'hud' },
        songImagesFile(song),
        { path: `arenas/${arena}/gen/${arena}.rnd`, loadDir: `arenas/${arena}` },
    ];
}

interface Loaded {
    manager: Rnd.Manager;
    bitmaps: Map<string, ArrayBufferSlice>;
    moviePlayers: Map<string, MoviePlayer>;
}

async function loadRnds(cache: FileCache, files: RndFile[]): Promise<Loaded> {
    const buffers = await Promise.all(files.map((f) => cache.fetch(f.path)));
    const manager = new Rnd.Manager();
    files.forEach((f, i) => manager.read(buffers[i], f.loadDir));

    const bitmapPaths = new Set<string>();
    const moviePaths = new Map<string, string>();
    for (const o of manager.objects.values()) {
        const dir = manager.loadDirs.get(o.name) ?? '';
        if (o.className === 'Tex' && o.bitmap !== '') {
            const base = normalizePath(Rnd.generatedName(`${dir}/${o.bitmap}`, 'abm'));
            for (let level = 0; ; level++) {
                const p = level === 0 ? base : base.replace(/\.abm$/, `_m${level}.abm`);
                if (!cache.has(p)) {
                    break;
                }
                bitmapPaths.add(p);
            }
        } else if (o.className === 'Movie' && o.file !== '') {
            const p = normalizePath(Rnd.generatedName(`${dir}/${o.file}`, 'mmv'));
            if (cache.has(p)) {
                moviePaths.set(o.name, p);
            }
        }
    }
    const bitmaps = new Map<string, ArrayBufferSlice>();
    await Promise.all([...bitmapPaths].map(async (p) => bitmaps.set(p, await cache.fetch(p))));
    const moviePlayers = new Map<string, MoviePlayer>();
    await Promise.all(
        [...moviePaths].map(async ([name, p]) =>
            moviePlayers.set(name, new MoviePlayer(await cache.fetch(p))),
        ),
    );
    return { manager, bitmaps, moviePlayers };
}

function bindMovies(world: World, loaded: Loaded): Map<string, MovieTexture> {
    const out = new Map<string, MovieTexture>();
    for (const m of world.movies) {
        const player = loaded.moviePlayers.get(m.name) ?? null;
        (m as MovieNode).player = player;
        if (player !== null) {
            for (const t of m.data.tracks) {
                const track = player.tracks.get(t.track);
                if (track !== undefined) {
                    out.set(t.tex, track);
                }
            }
        }
    }
    return out;
}

const difficultyNames = ['Easy', 'Normal', 'Expert'];

class GameRenderer extends FrequencyRenderer {
    public songIndex = 0;
    public difficulty = Difficulty.Normal;

    private songSelect: UI.SingleSelect | null = null;
    private diffSelect: UI.SingleSelect | null = null;
    private hudCheckbox: UI.Checkbox | null = null;

    constructor(
        device: GfxDevice,
        private files: FileCache,
        private arena: string,
        scene: FrequencyScene,
        loaded: Loaded,
        movies: Map<string, MovieTexture>,
    ) {
        super(device, scene, loaded.manager, abmResolver(loaded.manager, loaded.bitmaps), movies);
        this.sharedOptions.push(
            { get: () => this.songIndex, set: (v) => this.selectSong(v) },
            { get: () => this.difficulty, set: (v) => this.selectDifficulty(v) },
            {
                get: () => ((this.scene as GameScene).showHud ? 1 : 0),
                set: (v) => this.setShowHud(v !== 0),
            },
        );
    }

    private setShowHud(on: boolean): void {
        (this.scene as GameScene).showHud = on;
        this.hudCheckbox?.setChecked(on);
    }

    private selectSong(index: number): void {
        if (index === this.songIndex || index >= this.files.manifest!.songs.length) {
            return;
        }
        this.songIndex = index;
        this.songSelect?.setHighlighted(index);
        void this.loadSong(index);
    }

    private selectDifficulty(difficulty: number): void {
        if (difficulty >= difficultyNames.length) {
            return;
        }
        this.difficulty = difficulty as Difficulty;
        this.diffSelect?.setHighlighted(difficulty);
        (this.scene as GameScene).setDifficulty(this.difficulty);
    }

    public async loadSong(index: number): Promise<void> {
        const info = this.files.manifest!.songs[index];
        const [loaded, midi, attract] = await Promise.all([
            loadRnds(this.files, [songImagesFile(info.dir)]),
            this.files.fetch(songMidiPath(info.dir)),
            attractFile(this.files, info.dir),
        ]);
        if (this.songIndex !== index) {
            return;
        }
        const scene = this.scene as GameScene;
        this.textures.setMovies(bindMovies(scene.world, loaded));
        scene.setSong(parseSong(midi), info, attract);
    }

    public createPanels(): UI.Panel[] {
        const songs = this.files.manifest!.songs;
        const panel = new UI.Panel();
        panel.customHeaderBackgroundColor = UI.COOL_BLUE_COLOR;
        panel.setTitle(UI.TIME_OF_DAY_ICON, 'Song');
        const songSelect = createFittedSelect();
        songSelect.setStrings(
            songs.map((s) => (s.artist !== '' ? `${s.artist}: ${s.name}` : s.name)),
        );
        songSelect.onselectionchange = (i: number) => {
            this.selectSong(i);
            this.onstatechanged?.();
        };
        this.songSelect = songSelect;
        panel.contents.appendChild(songSelect.elem);
        songSelect.setHighlighted(this.songIndex);

        const diffSelect = createFittedSelect();
        diffSelect.setStrings(difficultyNames);
        diffSelect.onselectionchange = (i: number) => {
            this.selectDifficulty(i);
            this.onstatechanged?.();
        };
        this.diffSelect = diffSelect;
        diffSelect.setHighlighted(this.difficulty);
        panel.contents.appendChild(diffSelect.elem);

        const hud = new UI.Checkbox('Show HUD', (this.scene as GameScene).showHud);
        hud.onchanged = () => {
            (this.scene as GameScene).showHud = hud.checked;
            this.onstatechanged?.();
        };
        this.hudCheckbox = hud;
        panel.contents.appendChild(hud.elem);
        panel.contents.appendChild(this.createFollowCheckbox().elem);
        return [panel];
    }
}

class ArenaSceneDesc implements SceneDesc {
    constructor(
        public id: string,
        public name: string,
        private defaultSong = 'fear',
    ) {}

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const cache = await context.dataShare.ensureObject<FileCache>(
            `${pathBase}/FileCache`,
            async () => new FileCache(context.dataFetcher),
        );
        await cache.init();
        const songs = cache.manifest!.songs;
        const songIndex = Math.max(
            0,
            songs.findIndex((s) => s.dir === this.defaultSong),
        );
        const info = songs[songIndex];
        const loaded = await loadRnds(cache, gameFiles(this.id, info.dir));
        const song = parseSong(await cache.fetch(songMidiPath(info.dir)));
        const scene = new GameScene(
            loaded.manager,
            song,
            info,
            Difficulty.Normal,
            await attractFile(cache, info.dir),
        );
        scene.setScoring(cache.manifest!.scoring ?? null);
        const movies = bindMovies(scene.world, loaded);
        const r = new GameRenderer(device, cache, this.id, scene, loaded, movies);
        r.songIndex = songIndex;
        return r;
    }
}

class MenuRenderer extends FrequencyRenderer {
    private titleCheckbox: UI.Checkbox | null = null;

    constructor(
        device: GfxDevice,
        scene: MenuScene,
        manager: Rnd.Manager,
        bitmaps: BitmapResolver,
        movies: Map<string, MovieTexture>,
    ) {
        super(device, scene, manager, bitmaps, movies);
        this.sharedOptions.push({
            get: () => (scene.showTitle ? 1 : 0),
            set: (v) => {
                scene.showTitle = v !== 0;
                this.titleCheckbox?.setChecked(scene.showTitle);
            },
        });
    }

    public createPanels(): UI.Panel[] {
        const panel = new UI.Panel();
        panel.customHeaderBackgroundColor = UI.COOL_BLUE_COLOR;
        panel.setTitle(UI.LAYER_ICON, 'Display');
        const title = new UI.Checkbox('Show HUD', (this.scene as MenuScene).showTitle);
        title.onchanged = () => {
            (this.scene as MenuScene).showTitle = title.checked;
            this.onstatechanged?.();
        };
        this.titleCheckbox = title;
        panel.contents.appendChild(title.elem);
        return [panel];
    }
}

class MenuSceneDesc implements SceneDesc {
    constructor(
        public id: string,
        public name: string,
    ) {}

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const cache = await context.dataShare.ensureObject<FileCache>(
            `${pathBase}/FileCache`,
            async () => new FileCache(context.dataFetcher),
        );
        await cache.init();
        const loaded = await loadRnds(cache, [
            { path: 'metagame/arena/gen/meta_arena.rnd', loadDir: 'metagame/arena' },
            { path: 'metagame/shared/gen/freq_logo_panel.rnd', loadDir: 'metagame/shared' },
        ]);
        const scene = new MenuScene(loaded.manager);
        const movies = bindMovies(scene.world, loaded);
        const r = new MenuRenderer(
            device,
            scene,
            loaded.manager,
            abmResolver(loaded.manager, loaded.bitmaps),
            movies,
        );
        scene.world.getBitmap = (n) => r.textures.bitmap(n);
        return r;
    }
}

const panelDir = 'metagame/shared';

class PanelSceneDesc implements SceneDesc {
    public id: string;

    constructor(
        public name: string,
        private model: PanelModel,
    ) {
        this.id = model.container;
    }

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const cache = await context.dataShare.ensureObject<FileCache>(
            `${pathBase}/FileCache`,
            async () => new FileCache(context.dataFetcher),
        );
        await cache.init();
        const loaded = await loadRnds(cache, [
            { path: `${panelDir}/gen/${this.model.container}.rnd`, loadDir: panelDir },
        ]);
        const scene = new PanelScene(loaded.manager, this.model);
        return new FrequencyRenderer(
            device,
            scene,
            loaded.manager,
            abmResolver(loaded.manager, loaded.bitmaps),
            bindMovies(scene.world, loaded),
        );
    }
}

const id = 'Frequency';
const name = 'FreQuency';

/** FreQuency's main menu and arenas, each arena with song and difficulty options. */
export const sceneGroup: SceneGroup = {
    id,
    name,
    sceneDescs: [
        'Menu',
        new MenuSceneDesc('meta_arena', 'Main Menu'),
        'Arenas',
        new ArenaSceneDesc('blue', 'Blue Pylon'),
        new ArenaSceneDesc('carn', 'Carnival'),
        new ArenaSceneDesc('const', 'Constructo'),
        new ArenaSceneDesc('eqlizer', 'Equalizer'),
        new ArenaSceneDesc('glas', 'Glasshaus'),
        new ArenaSceneDesc('para', 'Paralaxia'),
        new ArenaSceneDesc('green', 'Green'),
        new ArenaSceneDesc('wall', 'Videowall'),
        new ArenaSceneDesc('blank', 'Blank'),
        'Models',
        new PanelSceneDesc('Left Panel (large)', {
            screen: 'lll',
            container: 'left_panel_large',
            idleViews: ['lll_gizmo.view', 'lll_gizmo_kscope.view'],
            environ: 'left_panel_large.env',
        }),
        new PanelSceneDesc('Left Panel (small)', {
            screen: 'lls',
            container: 'left_panel_small',
            idleViews: ['lls_gyro.view', 'lls_gizmo_kscope.view'],
            environ: 'gyro.env',
        }),
        memoryCardIconSceneDesc,
        new PanelSceneDesc('Right Panel (large)', {
            screen: 'rpl',
            container: 'right_panel_large',
            idleViews: ['rpl_gizmo.view', 'rpl_gizmo_eq.view', 'rpl_gizmo_kscope.view'],
            environ: 'rpl.env',
        }),
        'Multiplayer Arenas',
        new ArenaSceneDesc('green_multi', 'Green (Multiplayer)'),
        new ArenaSceneDesc('blue_multi', 'Blue Pylon (Multiplayer)'),
        new ArenaSceneDesc('wall_multi', 'Videowall (Multiplayer)'),
        new ArenaSceneDesc('const_multi', 'Constructo (Multiplayer)'),
    ],
};
