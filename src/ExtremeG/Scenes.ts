import * as UI from '../ui.js';
import { mat4, vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { CameraController, FPSCameraController } from '../Camera.js';
import { colorNewFromRGBA, TransparentBlack } from '../Color.js';
import { Vec3NegY, Vec3UnitY, Vec3UnitZ } from '../MathHelpers.js';
import {
    makeAttachmentClearDescriptor,
    makeBackbufferDescSimple,
} from '../gfx/helpers/RenderGraphHelpers.js';
import { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import { GfxrAttachmentSlot, type GfxrResolveTextureID } from '../gfx/render/GfxRenderGraph.js';
import { GfxRenderHelper } from '../gfx/render/GfxRenderHelper.js';
import {
    type GfxRenderInst,
    GfxRenderInstList,
    setSortKeyDepth,
} from '../gfx/render/GfxRenderInstManager.js';
import { SceneContext, SceneDesc, SceneGroup } from '../SceneBase.js';
import { FakeTextureHolder } from '../TextureHolder.js';
import { SceneGfx, ViewerRenderInput } from '../viewer.js';
import {
    XG1,
    XG2PC,
    decodeLevelGeometry,
    decodeLevelTextures,
    trackChunkBases,
    readChunkMotion,
    readTrackRegion,
    readTextureBank,
    type Dialect,
    type LevelMesh,
    type LevelTexture,
} from './Level.js';
import {
    type PickupAnimation,
    appendBillboards,
    appendPickupGlow,
    appendScrollingDecoration,
    appendScrollingSurfaces,
    objectFrames,
    placePickups,
    unpackObjectArt,
    readEntities,
    readTrackHeat,
    readObjectModels,
    readSpinningPlanes,
} from './Objects.js';
import { bikes, extraBikes, riders } from './Vehicles.js';
import {
    type ParticleKind,
    type TrackEffectDraw,
    type TrackSpriteArt,
    type TrackLightArt,
    type TrackHeatArt,
    SceneParticles,
} from './SceneParticles.js';
import {
    readCinematicSprite,
    readCinematicStrip,
    readCinematicVariant,
    readScrollingMesh,
    readUnlockArtwork,
} from './MenuSprite.js';
import { decompress } from '../Common/Compression/LZSS.js';
import { SceneAnimation, type AnimationSlot } from './Animation.js';
import {
    readXG2TrackAnimations,
    readTrackAnimations,
    type TrackAnimation,
} from './TrackAnimation.js';
import { RiderClip, RiderSkin } from './Rider.js';
import { appendModel, appendVehicle, readProbeRing } from './Vehicle.js';
import { PathFog, TrackFog, type FogSample } from './Fog.js';
import { GridCountdown } from './Countdown.js';
import { parkedBikePose, readGridStart, type GridStart } from './StartingGrid.js';
import { readLitEmitters, addScheduledEmitters, LitTrackParticles } from './LitParticles.js';
import { readTrackSprites } from './TrackSprites.js';
import { LensFlare, TrackLensFlares, fetchXG2FlareArt, xg1FlareArt } from './LensFlare.js';
import { OpeningPlaylist } from './OpeningPlaylist.js';
import { SceneAttachments } from './SceneAttachments.js';
import { CupWheel } from './CupWheel.js';
import { CupTitles } from './CupTitles.js';
import { ResultTimes } from './ResultTimes.js';
import { ResultNotice } from './ResultNotice.js';
import { PostRaceRiders } from './PostRace.js';
import { TournamentBracket } from './Bracket.js';
import { ResultBike } from './ResultBike.js';
import { ResultPage } from './ResultPageTurn.js';
import { VehicleSelection } from './VehicleSelection.js';
import type { VehicleMenuData } from './VehicleHUD.js';
import type { TrackCollision } from './TrackCollision.js';
import { TrackPickups } from './TrackPickups.js';
import { TrackFish } from './TrackFish.js';
import { TrackModels } from './TrackModel.js';
import { TrackPortals } from './Portal.js';
import { TrackFlashes } from './TrackFlash.js';
import { readTrackEmitters } from './Emitter.js';
import { readTrackBank, readTrackObjects } from './TrackObjects.js';
import { TrackBackground } from './Background.js';
import { LEVEL_SCALE, LevelRenderer, bindingLayouts, type AnimatedModel } from './Render.js';

const xg2SharedModels: Record<number, number> = { 40: 100, 41: 101, 52: 104, 53: 103 };
const pathBase = `ExtremeG`;

const scratchEye = vec3.create();
const mirrorX = mat4.fromScaling(mat4.create(), [-1, 1, 1]);

/** Scene controller and renderer shared by the two Extreme-G games. */
class ExtremeGRenderer implements SceneGfx {
    /** Texture viewer registry for all uploaded scene images. */
    public textureHolder = new FakeTextureHolder([]);
    /** Render graph and instruction manager for this scene. */
    public renderHelper: GfxRenderHelper;
    private decalDepthList = new GfxRenderInstList();
    private renderInstListMain = new GfxRenderInstList();
    private chunks: LevelRenderer[] = [];
    private pickups?: TrackPickups;
    private trackFish?: TrackFish;
    private countdown?: GridCountdown;
    private trackModels?: TrackModels;
    private fog?: TrackFog | PathFog;
    /** Portal renderer for tracks with linked endpoints. */
    public portals?: TrackPortals;
    /** Clip and transition controller for the XG1 opening. */
    public opening?: OpeningPlaylist;
    /** Lens flare renderer for cinematic scenes. */
    public lensFlare?: LensFlare;
    /** Animated model lights and exhaust attachments. */
    public attachments?: SceneAttachments;
    /** Track emitters that draw lit model particles. */
    public litParticles?: LitTrackParticles;
    /** Depth-tested lens flares on the current track. */
    public trackFlares?: TrackLensFlares;
    /** Carousel transition for cup scenes. */
    public cupWheel?: CupWheel;
    /** Titles and unlock text associated with the current cup clip. */
    public cupTitles?: CupTitles;
    /** Tournament bracket menu geometry. */
    public bracket?: TournamentBracket;
    /** Results bike and roller platform. */
    public resultBike?: ResultBike;
    private resultField?: UI.SingleSelect;
    private resultPage?: UI.SingleSelect;
    /** Interactive bike preview and selection state. */
    public vehicleSelection?: VehicleSelection;
    /** Post-race rider and backdrop renderer. */
    public postRace?: PostRaceRiders;
    private get menuPreview() {
        return this.vehicleSelection ?? this.bracket ?? this.postRace;
    }
    private get menuItems() {
        return this.postRace
            ? riders
            : (this.vehicleSelection?.names ?? this.resultBike?.names ?? this.cupTitles?.codeNames);
    }
    private get menuItemIndex() {
        return (
            this.postRace?.index ??
            this.vehicleSelection?.index ??
            this.resultBike?.index ??
            this.cupTitles!.codeIndex
        );
    }
    /**
     * Selects the up axis for the current camera convention.
     * @returns Positive Z for cinematics, negative Y for menu previews and positive Y for tracks.
     */
    public get worldUp() {
        return this.animation ? Vec3UnitZ : this.menuPreview ? Vec3NegY : Vec3UnitY;
    }
    private sky?: TrackBackground;
    private specialTrackModel?: LevelRenderer;
    private actors: (AnimatedModel & {
        slot: AnimationSlot;
        animation: SceneAnimation;
        model: LevelRenderer;
        sequence?: TrackAnimation;
        rider?: { skin: RiderSkin; clips: Map<number, RiderClip> };
    })[] = [];
    private models = new Map<LevelMesh[], LevelRenderer>();
    /** Rider skins paired with the animation used by each preview. */
    public previewRiders: {
        /** Deformable rider mesh for the preview. */
        skin: RiderSkin;
        /** Animation driving the paired preview skin. */
        clip: RiderClip;
    }[] = [];
    private schedules: TrackAnimation[] = [];
    private lap = 1;
    private itemSelect?: UI.SingleSelect;
    private lapSelect?: UI.SingleSelect;
    private particles: SceneParticles[] = [];
    private animation?: SceneAnimation;
    /** Whether to use the standalone menu projection and rendering rules. */
    public standaloneMenu = false;
    /** Clip frame used when initializing the scene camera. */
    public defaultCameraFrame = 0;
    private totalFrames: number;
    /** Pickup states advanced alongside the scene clock. */
    public pickupAnimations: PickupAnimation[] = [];
    private playbackTime = 0;
    private playbackPaused = false;
    private clearColor = colorNewFromRGBA(0.05, 0.05, 0.07);
    private clearDescriptor = makeAttachmentClearDescriptor(this.clearColor);
    private framed = false;
    private controller = new FPSCameraController();
    private effects = {
        fog: false,
        culling: true,
        camera: false,
        flareDither: false,
        menuFrame: true,
        scrollingScenery: true,
    };
    private variant = 0;
    private variantSelect?: UI.SingleSelect;
    /** Viewer callback invoked when a serializable selection changes. */
    public onstatechanged: () => void;

    /**
     * Creates the scene render resources and configures the game, track or clip timeline.
     * @param device Graphics device that owns the scene resources.
     * @param file Track bytes, or null for a scene assembled from separate resources.
     * @param dialect Level format describing the source game's data layout.
     * @param trackIndex Native track index used by the resource tables.
     * @param playlist Animated clips in playback order.
     * @param loopFrame Frame at which playback resumes on looping.
     * @param loopOnLastFrame Enables looping at the final authored frame.
     */
    constructor(
        device: GfxDevice,
        file: ArrayBufferSlice | null,
        private dialect: Dialect,
        trackIndex = -1,
        private playlist: SceneAnimation[] = [],
        private loopFrame = 0,
        loopOnLastFrame = false,
    ) {
        this.animation = playlist[0];
        this.totalFrames = playlist.reduce((total, clip) => total + clip.frameCount, 0);
        if (loopFrame > 0 || loopOnLastFrame) {
            this.totalFrames--;
        }
        this.renderHelper = new GfxRenderHelper(device);
        if (file) {
            this.fog =
                dialect === XG1 ? new TrackFog(file, 0) : new PathFog(file, dialect, trackIndex);
        }
    }

    /**
     * Loads bikes and riders and places them on each route's starting grid.
     * @param routes Starting slots grouped by route.
     * @param terrain Track geometry or collision surfaces used to settle placements.
     * @param fetch Loads an extracted asset by its relative name.
     */
    public async addStartingGrid(
        routes: GridStart[][],
        terrain: LevelMesh[],
        fetch: (name: string) => Promise<ArrayBufferSlice>,
    ): Promise<void> {
        const xg2 = this.dialect === XG2PC;
        const models = routes[0].map(({ slot }) => {
            const opponent = routes[0].length === 8 && slot > 0;
            if (xg2) {
                const name = opponent ? `Enemy${slot}` : bikes[slot];
                return { name, file: `${name.toLowerCase()}.cmp` };
            }
            const index = opponent ? 10 + slot - 1 : slot;
            return { name: `Vehicle ${index + 1}`, file: `vehicle-${index}` };
        });
        const files = await Promise.all(models.map((model) => fetch(model.file)));
        for (const [i, file] of files.entries()) {
            const { name } = models[i];
            const meshes: LevelMesh[] = [];
            const textures: LevelTexture[] = [];
            appendVehicle(file, name, meshes, textures, xg2);
            let tireBottom = Infinity;
            for (const mesh of meshes) {
                for (const vertex of mesh.vertices) {
                    tireBottom = Math.min(tireBottom, vertex.y);
                }
            }
            const poses = routes.map((starts, route) =>
                parkedBikePose(starts[i], terrain, route, tireBottom),
            );
            if (xg2) {
                poses.push(
                    ...poses.map((pose) => {
                        const mirrored = mat4.mul(mat4.create(), mirrorX, pose);
                        return mat4.scale(mirrored, mirrored, [-1, 1, 1]);
                    }),
                );
            }
            this.chunks.push(
                new LevelRenderer(
                    this.renderHelper.renderCache,
                    meshes,
                    textures,
                    this.textureHolder,
                    this.dialect,
                    [],
                    null,
                    'static',
                    poses,
                ),
            );
        }
    }

    /**
     * Decodes the XG2 object bank and loads the assets referenced by this track.
     * @param bank Extracted track object bank.
     * @param trackIndex Native track index used by the resource tables.
     * @param terrain Track geometry or collision surfaces used to settle placements.
     * @param collision Track surface collision data for placing objects.
     * @param fetch Loads an extracted asset by its relative name.
     */
    public async loadTrackObjects(
        bank: ArrayBufferSlice,
        trackIndex: number,
        terrain: LevelMesh[],
        collision: (TrackCollision | undefined)[],
        fetch: (name: string) => Promise<ArrayBufferSlice>,
    ): Promise<void> {
        const path = this.fog as PathFog;
        if (trackIndex >= 13) {
            this.addBackground([], [bank]);
            const objects = await fetch(`arena${trackIndex - 12}-objects.bin`);
            const { starts, pickups } = readTrackObjects(objects, path);
            this.pickups = await TrackPickups.load(
                this.renderHelper.renderCache,
                this.textureHolder,
                pickups,
                path,
                collision,
                true,
                fetch,
            );
            await this.addStartingGrid([starts, starts, starts], terrain, fetch);
            return;
        }
        const entry = readTrackBank(bank);
        this.sky = TrackBackground.fromTrack(
            this.renderHelper.renderCache,
            this.textureHolder,
            entry,
            trackIndex,
        );
        const grid = [0, 1, 2].map((route) => path.startingGrid(route));
        const [housing, display] = await Promise.all([
            fetch('countdown-model.bin'),
            fetch('countdown-display.bin'),
            this.addStartingGrid(grid, terrain, fetch),
        ]);
        this.countdown = new GridCountdown(
            this.renderHelper.renderCache,
            this.textureHolder,
            housing,
            display,
            grid,
        );
        const { planes, heat, lights, emitters, flashes, flares, flocks, models, fish, pickups } =
            readTrackObjects(entry(0), path);
        this.pickups = await TrackPickups.load(
            this.renderHelper.renderCache,
            this.textureHolder,
            pickups,
            path,
            collision,
            false,
            fetch,
        );
        if (models.length) {
            const files = [
                'oscillating-model.bin',
                'harmonic-model.bin',
                'wandering-model.bin',
                'alternate-wandering-model.bin',
            ];
            const kinds = Array.from(new Set(models.map((e) => e.kind)));
            const resources = await Promise.all(
                kinds.map(
                    async (kind) =>
                        [kind, await fetch(kind === 8 ? 'damped-model.bin' : files[kind])] as const,
                ),
            );
            this.trackModels = new TrackModels(
                this.renderHelper.renderCache,
                this.textureHolder,
                models,
                new Map(resources),
            );
        }
        if (fish.length) {
            const art = await fetch(fish[0].kind === 4 ? 'jumping-fish.bin' : 'track-cluster.bin');
            this.trackFish = new TrackFish(
                this.renderHelper.renderCache,
                this.textureHolder,
                fish,
                art,
            );
        }
        if (flocks.length) {
            const atlases = await Promise.all(
                [2, 3].map((kind) =>
                    flocks.some((f) => f.kind === kind) ? fetch(`track-flock-${kind}.bin`) : null,
                ),
            );
            this.addParticles({ path, atlases, flocks }, 'trackSprites');
        }
        if (flares.length) {
            const art = await fetchXG2FlareArt(
                fetch,
                flares.map((f) => f.kind),
            );
            this.trackFlares = new TrackLensFlares(
                this.renderHelper.renderCache,
                this.textureHolder,
                art,
                flares,
                true,
            );
        }
        if (flashes.length) {
            this.addParticles(await fetch('track-flash.bin'), 'trackFlash').flashes =
                new TrackFlashes(flashes, true);
        }
        if (emitters.length) {
            this.addParticles(await fetch('emitter.bin'), 'xg2TrackSmoke').setTrackSmoke(emitters);
        }
        if (planes.length) {
            const art = this.addParticles(await fetch('two-color.bin'), 'twoColor');
            art.placements = planes;
        }
        if (heat.length) {
            const art = this.addParticles(await fetch('heat.bin'), 'heat');
            art.setTrackHeat(heat);
        }
        if (lights.length) {
            const art = new Set(lights.filter((p) => !p.bound).map((p) => p.artwork));
            const [quad, bound, ...masks] = await Promise.all([
                fetch('variant-quad.bin'),
                fetch('track-lights.bin'),
                ...[0, 1, 2].map((i) => (art.has(i) ? fetch(`variant-${i}.bin`) : undefined)),
            ] as const);
            masks.push(quad.subarray(64), bound.subarray(64, 512), bound.subarray(576, 512));
            this.addParticles({ quad, boundQuad: bound, masks }, 'trackLight').placements = lights;
        }
    }

    /**
     * Adds terrain geometry, optional animation frames and chunk motion.
     * @param file Source resource containing the encoded data.
     * @param base Byte offset of the level header.
     * @param meshes Decoded geometry grouped by material.
     * @param textures Decoded textures referenced by the geometry.
     * @param frames Additional mesh sets in animation frame order.
     */
    public addChunk(
        file: ArrayBufferSlice,
        base: number,
        meshes: LevelMesh[],
        textures: LevelTexture[],
        frames: LevelMesh[][] = [],
    ): void {
        if (this.chunks.length > 0) {
            for (const texture of textures) {
                texture.name = `Model ${this.chunks.length} / ${texture.name}`;
            }
        }
        const motion = readChunkMotion(file, base, this.dialect);
        const chunk = new LevelRenderer(
            this.renderHelper.renderCache,
            meshes,
            textures,
            this.textureHolder,
            this.dialect,
            frames,
            motion,
        );
        this.chunks.push(chunk);
        if (motion?.[0] === 99) {
            this.specialTrackModel = chunk;
        }
    }

    /**
     * Adds the combined vehicle or rider lineup geometry.
     * @param meshes Decoded geometry grouped by material.
     * @param textures Decoded textures referenced by the geometry.
     */
    public addLineup(meshes: LevelMesh[], textures: LevelTexture[]): void {
        this.chunks.push(
            new LevelRenderer(
                this.renderHelper.renderCache,
                meshes,
                textures,
                this.textureHolder,
                this.dialect,
            ),
        );
    }

    /**
     * Uploads the sky and secondary background layers for the scene.
     * @param skies Sky texture banks in slot order, with null for empty slots.
     * @param grids Secondary background banks in slot order, with null for empty slots.
     */
    public addBackground(
        skies: (ArrayBufferSlice | null)[],
        grids: (ArrayBufferSlice | null)[],
    ): void {
        this.sky = new TrackBackground(
            this.renderHelper.renderCache,
            this.textureHolder,
            skies,
            grids,
            this.animation !== undefined || this.postRace !== undefined,
        );
    }

    /**
     * Fetches the sky resources used by the supplied cinematic clips.
     * @param clips Clips that supply animations for this scene.
     * @param fetch Loads an extracted asset by its relative name.
     */
    public async loadCinematicSky(
        clips: SceneAnimation[],
        fetch: (name: string) => Promise<ArrayBufferSlice>,
    ): Promise<void> {
        const layers = clips.flatMap((clip) => clip.slots.filter((slot) => slot.kind === 11));
        const [skies, grids] = await Promise.all([
            Promise.all(
                [0, 1, 2, 3].map((i) =>
                    layers.some((slot) => slot.color[0] === i && slot.color[1] < 255)
                        ? fetch(`background-${9 + i}.bin`)
                        : null,
                ),
            ),
            Promise.all(
                [0, 1].map((i) =>
                    layers.some((slot) => slot.color[2] === i && slot.parameter < 255)
                        ? fetch(`background-${13 + i}.bin`)
                        : null,
                ),
            ),
        ]);
        this.addBackground(skies, grids);
    }

    /**
     * Creates and registers an effect renderer for this scene.
     * @param file Source resource containing the encoded data.
     * @param kind Native effect kind selecting artwork or simulation behavior.
     * @param heatSlots Optional animation slots driving heat distortion.
     * @returns Registered effect renderer for further setup.
     */
    public addParticles(
        file: ArrayBufferSlice | TrackLightArt | TrackHeatArt | TrackSpriteArt,
        kind: ParticleKind,
        heatSlots?: AnimationSlot[],
    ): SceneParticles {
        const art = new SceneParticles(
            this.renderHelper.renderCache,
            this.textureHolder,
            file,
            kind,
            heatSlots,
        );
        this.particles.push(art);
        return art;
    }

    /**
     * Loads glow and exhaust assets referenced by the supplied clips.
     * @param clips Clips that supply animations for this scene.
     * @param fetch Loads an extracted asset by its relative name.
     * @param heat Optional renderer for exhaust heat distortion.
     */
    public async loadAttachments(
        clips: SceneAnimation[],
        fetch: (file: string) => Promise<ArrayBufferSlice>,
        heat?: SceneParticles,
    ): Promise<void> {
        const slots = clips.flatMap((clip) => clip.slots);
        if (!slots.some((s) => SceneAttachments.uses(s.kind))) {
            return;
        }
        const [quad, mask, mounts] = await Promise.all([
            fetch('variant-quad.bin'),
            fetch('attached-glow.bin'),
            slots.some((s) => s.kind === 42) ? fetch('exhaust-mounts.bin') : null,
        ]);
        const glows = new SceneParticles(
            this.renderHelper.renderCache,
            this.textureHolder,
            { quad, masks: [mask, quad.subarray(64)] },
            'trackLight',
        );
        this.attachments = new SceneAttachments(clips, glows, heat, mounts);
    }

    /**
     * Binds decoded geometry and optional rider animations to a cinematic slot.
     * @param animation Clip supplying the actor slots, lights and current frame.
     * @param slot Sampled animation slot driving the effect.
     * @param meshes Decoded geometry grouped by material.
     * @param textures Decoded textures referenced by the geometry.
     * @param screenSprite Whether the actor should use screen-facing sprite rendering.
     * @param sequence Optional track schedule selecting this effect's animation.
     * @param clips Optional map from rider clip reference to decoded skeletal animation.
     */
    public addActor(
        animation: SceneAnimation,
        slot: AnimationSlot,
        meshes: LevelMesh[],
        textures: LevelTexture[],
        screenSprite: boolean,
        sequence?: TrackAnimation,
        clips?: Map<number, RiderClip>,
    ): void {
        const rider = clips ? { skin: meshes[0].riderSkin!, clips } : undefined;
        let model = this.models.get(meshes);
        if (!model) {
            model = new LevelRenderer(
                this.renderHelper.renderCache,
                meshes,
                textures,
                this.textureHolder,
                this.dialect,
                [],
                null,
                animation.deferredPrize && slot.kind === 11
                    ? 'prize'
                    : animation.xg1 && slot.kind === 38
                      ? 'scroll'
                      : !animation.xg1 && slot.kind >= 36 && slot.kind <= 38
                        ? 'cockpit'
                        : slot.kind === 54
                          ? 'strip'
                          : slot.kind === 59
                            ? 'ring'
                            : 'animated',
            );
            this.models.set(meshes, model);
        }
        const unlitColor = (animation.xg1 ? slot.kind === 38 : [61, 62, 67].includes(slot.kind))
            ? slot.color
            : undefined;
        const canopy =
            !animation.xg1 && slot.kind === 38
                ? { tint: [...slot.color, slot.parameter].map((byte) => byte / 255) }
                : undefined;
        this.actors.push({
            slot,
            animation,
            unlitColor,
            canopy,
            matrix: mat4.create(),
            brightness: 1,
            screenSprite,
            model,
            sequence,
            rider,
        });
    }

    /**
     * Loads XG1 track animation schedules and optional asteroid geometry.
     * @param packed Packed XG1 track animation resource.
     * @param kinds Native effect or actor kinds whose resources are needed.
     * @param asteroid Optional asteroid mesh and its textures.
     */
    public addTrackAnimations(
        packed: ArrayBufferSlice,
        kinds: number[],
        asteroid: {
            /** Geometry for the asteroid actor. */
            meshes: LevelMesh[];
            /** Texture images referenced by the asteroid geometry. */
            textures: LevelTexture[];
        } | null,
    ): void {
        const bank = decompress(packed.createDataView(4), packed.createDataView().getUint32(0));
        this.schedules = readTrackAnimations(bank, kinds.length);
        const models = new Map<number, { meshes: LevelMesh[]; textures: LevelTexture[] }>();
        if (asteroid) {
            models.set(22, asteroid);
        }
        for (const sequence of this.schedules) {
            for (const slot of sequence.animation.slots) {
                const index = kinds.indexOf(slot.kind);
                if (index < 0 && slot.kind !== 22) {
                    continue;
                }
                let model = models.get(slot.kind);
                if (!model) {
                    model = { meshes: [], textures: [] };
                    appendModel(
                        bank,
                        'Track animation / ' + slot.kind,
                        model.meshes,
                        model.textures,
                        false,
                        false,
                        index,
                    );
                    models.set(slot.kind, model);
                }
                this.addActor(
                    sequence.animation,
                    slot,
                    model.meshes,
                    model.textures,
                    false,
                    sequence,
                );
            }
        }
    }

    /**
     * Adds scheduled and placed emitters sharing a lit particle model.
     * @param art Decoded artwork used by the renderer.
     * @param emitters Collection of particle sources for this track.
     * @param path Racing-line sampler providing placement and orientation.
     * @param broad Selects the broad particle dispersion pattern.
     */
    public addLitParticles(
        art: {
            /** Geometry instanced for each lit particle. */
            meshes: LevelMesh[];
            /** Texture images referenced by the particle model. */
            textures: LevelTexture[];
        },
        emitters: ReturnType<typeof readLitEmitters>,
        path: PathFog,
        broad: boolean,
    ): void {
        if (!broad && this.schedules.length) {
            addScheduledEmitters(emitters, this.schedules, path);
        }
        let model = this.models.get(art.meshes);
        if (!model) {
            model = new LevelRenderer(
                this.renderHelper.renderCache,
                art.meshes,
                art.textures,
                this.textureHolder,
                XG1,
                [],
                null,
                'animated',
            );
            this.models.set(art.meshes, model);
        }
        this.litParticles = new LitTrackParticles(emitters, model, broad);
    }

    /**
     * Loads the animation resources referenced by the XG2 track object bank.
     * @param bank Extracted track object bank.
     * @param fetch Loads an extracted asset by its relative name.
     */
    public async addXG2TrackAnimations(
        bank: ArrayBufferSlice,
        fetch: (name: string) => Promise<ArrayBufferSlice>,
    ): Promise<void> {
        this.schedules = readXG2TrackAnimations(bank);
        await this.loadAttachments(
            this.schedules.map((s) => s.animation),
            fetch,
        );
        const kinds = new Set(
            this.schedules.flatMap((s) =>
                s.animation.slots.filter((slot) => slot.kind >= 13).map((slot) => slot.kind),
            ),
        );
        await Promise.all(
            [...kinds].map(async (kind) => {
                const index = xg2SharedModels[kind];
                const data = await fetch(`model-${index}.bin`);
                const meshes: LevelMesh[] = [];
                const textures: LevelTexture[] = [];
                appendModel(data, 'Track animation / ' + kind, meshes, textures, true, false, 0);
                for (const sequence of this.schedules) {
                    for (const slot of sequence.animation.slots) {
                        if (slot.kind === kind) {
                            this.addActor(
                                sequence.animation,
                                slot,
                                meshes,
                                textures,
                                false,
                                sequence,
                            );
                        }
                    }
                }
            }),
        );
    }

    /**
     * Builds the controls and texture viewer for this scene.
     * @returns Panels applicable to the current scene.
     */
    public createPanels(): UI.Panel[] {
        const hacks = new UI.Panel();
        hacks.customHeaderBackgroundColor = UI.COOL_BLUE_COLOR;
        hacks.setTitle(UI.RENDER_HACKS_ICON, 'Render Hacks');
        const addToggle = (label: string, key: keyof typeof this.effects) => {
            const toggle = new UI.Checkbox(label, this.effects[key]);
            toggle.onchanged = () => {
                this.effects[key] = toggle.checked;
            };
            hacks.contents.appendChild(toggle.elem);
        };
        if (this.cupWheel || this.vehicleSelection || this.postRace) {
            addToggle('Enable Menu Frame', 'menuFrame');
        }
        addToggle('Enable Backface Culling', 'culling');
        if (this.trackFlares?.hasFlash) {
            addToggle('Dither Lens Flare Flash', 'flareDither');
        }
        if (this.animation || this.menuPreview) {
            addToggle('Follow Scene Camera', 'camera');
        }
        if (this.fog || this.animation || this.vehicleSelection) {
            addToggle('Enable Fog', 'fog');
        }
        if (this.chunks.some((chunk) => chunk.hasScrollingScenery)) {
            addToggle('Show Scrolling Scenery', 'scrollingScenery');
        }
        const panels = [hacks];
        const items = this.menuItems;
        if (items) {
            const panel = new UI.Panel();
            panel.setTitle(
                UI.LAYER_ICON,
                this.postRace
                    ? 'Rider'
                    : this.vehicleSelection || this.resultBike
                      ? 'Bike'
                      : 'Prize Code',
            );
            this.itemSelect = new UI.SingleSelect();
            this.itemSelect.setStrings(items);
            this.itemSelect.setHighlighted(this.menuItemIndex);
            this.itemSelect.onselectionchange = (index) => {
                this.selectMenuItem(index);
                this.onstatechanged();
            };
            panel.contents.appendChild(this.itemSelect.elem);
            if (this.vehicleSelection) {
                panel.elem.title = '{ previous bike, } next bike';
                document.addEventListener('keydown', this.onBikeKeyDown);
            }
            panels.unshift(panel);
        }
        if (this.resultBike || this.postRace) {
            const panel = new UI.Panel();
            panel.setTitle(UI.LAYER_ICON, 'Race Results');
            const select = new UI.SingleSelect();
            if (this.resultBike) {
                const bike = this.resultBike;
                this.resultField = select;
                select.setStrings([
                    '1 finisher',
                    ...Array.from({ length: 7 }, (_, i) => `${i + 2} finishers`),
                    'CPU winner',
                    'Championship – 8 racers',
                ]);
                select.setHighlighted(bike.field - 1);
                select.onselectionchange = (index) => {
                    bike.field = index + 1;
                    this.onstatechanged();
                };
            } else if (this.postRace) {
                const turn = this.postRace.turn;
                this.resultPage = select;
                select.setStrings(['Finish times', 'Best laps', 'Points']);
                select.setHighlighted(turn.target);
                select.onselectionchange = (index) => {
                    turn.select(index, Math.floor(this.playbackTime * 0.06), !this.playbackPaused);
                    this.onstatechanged();
                };
            }
            panel.contents.appendChild(select.elem);
            panels.push(panel);
        }
        if (
            this.pickups?.hasLaterLaps ||
            this.schedules.some((s) => s.laps !== (s.animation.xg1 ? 255 : 7))
        ) {
            const panel = new UI.Panel();
            panel.setTitle(UI.LAYER_ICON, 'Race Lap');
            this.lapSelect = new UI.SingleSelect();
            this.lapSelect.setStrings(['Lap 1', 'Lap 2', 'Lap 3']);
            this.lapSelect.setHighlighted(this.lap - 1);
            this.lapSelect.onselectionchange = (index) => {
                this.lap = index + 1;
                this.onstatechanged();
            };
            panel.contents.appendChild(this.lapSelect.elem);
            panels.unshift(panel);
        }
        if (!this.dialect.triangleFlags) {
            return panels;
        }
        const panel = new UI.Panel();
        panel.setTitle(UI.LAYER_ICON, 'Track Variant');
        this.variantSelect = new UI.SingleSelect();
        this.variantSelect.setStrings([
            'Route 1',
            'Route 2',
            'Route 3',
            'Route 1 (Mirror)',
            'Route 2 (Mirror)',
            'Route 3 (Mirror)',
        ]);
        this.variantSelect.setHighlighted(this.variant);
        this.variantSelect.onselectionchange = (index) => {
            if (index >= 3 !== this.variant >= 3) {
                const camera = this.controller.camera;
                mat4.mul(camera.worldMatrix, mirrorX, camera.worldMatrix);
                mat4.mul(camera.worldMatrix, camera.worldMatrix, mirrorX);
                camera.worldMatrixUpdated();
            }
            this.variant = index;
            this.onstatechanged();
        };
        panel.contents.appendChild(this.variantSelect.elem);
        return [panel, ...panels];
    }

    private onBikeKeyDown = (e: KeyboardEvent): void => {
        if (
            e.defaultPrevented ||
            e.repeat ||
            e.ctrlKey ||
            e.metaKey ||
            e.altKey ||
            (e.target instanceof HTMLElement &&
                (e.target.isContentEditable || e.target.closest('input, textarea, select')))
        ) {
            return;
        }
        const previous = e.key === '{' || (e.shiftKey && e.code === 'BracketLeft');
        const next = e.key === '}' || (e.shiftKey && e.code === 'BracketRight');
        if (previous || next) {
            e.preventDefault();
            const { index, names } = this.vehicleSelection!;
            this.itemSelect!.selectItem(
                (index + (previous ? -1 : 1) + names.length) % names.length,
            );
        }
    };

    private selectMenuItem(index: number): void {
        if (this.vehicleSelection) {
            this.vehicleSelection.select(index, Math.floor(this.playbackTime * 0.06));
        } else if (this.postRace) {
            this.postRace.index = index;
        } else if (this.resultBike) {
            this.resultBike.index = index;
        } else if (this.cupTitles?.codeNames) {
            this.cupTitles.codeIndex = index;
        }
    }

    /**
     * Writes the scene's route and menu choices into a viewer save state.
     * @param buffer Viewer save-state storage.
     * @param offset First available byte in the save-state buffer.
     * @returns Offset of the first byte following the saved choices.
     */
    public serializeSaveState(buffer: ArrayBuffer, offset: number): number {
        if (this.dialect.triangleFlags) {
            new DataView(buffer).setUint8(offset++, this.variant);
        }
        if (this.menuItems) {
            new DataView(buffer).setUint8(offset++, this.menuItemIndex);
        }
        if (this.resultBike) {
            new DataView(buffer).setUint8(offset++, this.resultBike.field);
        }
        if (this.postRace && this.postRace.turn.target !== ResultPage.Finish) {
            new DataView(buffer).setUint8(offset++, this.postRace.turn.target);
        }
        if (this.lapSelect) {
            new DataView(buffer).setUint8(offset++, this.lap);
        }
        return offset;
    }

    /**
     * Restores supported scene choices from a viewer save state.
     * @param buffer Saved viewer data starting at the scene-specific payload.
     */
    public deserializeSaveState(buffer: ArrayBufferSlice): void {
        const items = this.menuItems;
        if (items) {
            const index = buffer.byteLength ? buffer.createDataView().getUint8(0) : 0;
            const selected = index < items.length ? index : 0;
            this.selectMenuItem(selected);
            this.itemSelect?.setHighlighted(selected);
        }
        if (this.postRace) {
            const stored =
                buffer.byteLength > 1 ? buffer.createDataView().getUint8(1) : ResultPage.Finish;
            const page = stored <= ResultPage.Points ? stored : ResultPage.Finish;
            this.postRace.turn.select(page);
            this.resultPage?.setHighlighted(page);
        }
        if (this.resultBike) {
            const racers = buffer.byteLength > 1 ? buffer.createDataView().getUint8(1) : 1;
            this.resultBike.field = racers >= 1 && racers <= 10 ? racers : 1;
            this.resultField?.setHighlighted(this.resultBike.field - 1);
        }
        if (this.dialect.triangleFlags) {
            const variant = buffer.byteLength > 0 ? buffer.createDataView().getUint8(0) : 0;
            this.variant = variant < 6 ? variant : 0;
            this.variantSelect?.setHighlighted(this.variant);
        }
        if (this.lapSelect) {
            const offset = this.dialect.triangleFlags ? 1 : 0;
            const lap = buffer.byteLength > offset ? buffer.createDataView().getUint8(offset) : 1;
            this.lap = lap >= 1 && lap <= 3 ? lap : 1;
            this.lapSelect.setHighlighted(this.lap - 1);
        }
    }

    /**
     * Creates the navigable controller with the scene's camera conventions.
     * @returns Camera controller configured for the current scene.
     */
    public createCameraController(): CameraController {
        return this.controller;
    }

    private updateSceneCamera(
        camera: ViewerRenderInput['camera'],
        view: AnimationSlot,
        aspect: number,
    ): void {
        view.cameraMatrix(camera.worldMatrix, LEVEL_SCALE);
        camera.worldMatrixUpdated();
        camera.setPerspective(
            (view.scale * 33 * Math.PI) / 180,
            aspect,
            160 * LEVEL_SCALE,
            20000 * LEVEL_SCALE,
        );
        const correction = Math.fround(1.33) / (4 / 3);
        camera.left *= correction;
        camera.right *= correction;
        camera.updateProjectionMatrix();
    }

    /**
     * Writes the initial camera world matrix for the selected scene.
     * @param dst Destination matrix updated in place.
     */
    public getDefaultWorldMatrix(dst: mat4): void {
        mat4.identity(dst);
        if (this.opening) {
            this.opening.defaultCamera(dst);
        } else if (this.menuPreview) {
            this.menuPreview.setCameraMatrix(dst);
        } else if (this.animation?.camera) {
            this.animation.seek(this.defaultCameraFrame);
            this.animation.camera.cameraMatrix(dst, LEVEL_SCALE);
        }
    }

    private frameCamera(camera: ViewerRenderInput['camera']): void {
        if (this.framed) {
            return;
        }
        this.framed = true;
        const position = camera.worldMatrix;
        if (Math.hypot(position[12], position[13], position[14]) > 1) {
            return;
        }
        const { center, radius } = this.chunks[0];
        if (this.fog) {
            vec3.set(scratchEye, center[0], center[1] + radius * 0.8, center[2] + radius * 1.4);
        } else {
            const distance = (1.12 * radius) / (Math.tan(camera.fovY * 0.5) * camera.aspect);
            vec3.set(scratchEye, center[0], center[1] + distance * 0.32, center[2] + distance);
        }
        mat4.targetTo(camera.worldMatrix, scratchEye, center, Vec3UnitY);
        camera.worldMatrixUpdated();
    }

    private drawSky(
        input: ViewerRenderInput,
        animation: SceneAnimation,
        fog: FogSample,
        tick: number,
        compareDepth: boolean,
    ): boolean {
        if (!this.sky) {
            return false;
        }
        let drewGrid = false;
        for (const slot of animation.slots) {
            if (slot.kind !== 11 || !slot.visible || slot.scale <= 0.01) {
                continue;
            }
            const layer = {
                ...fog,
                skySlot: slot.color[0],
                skyOpacity: Math.trunc((255 - slot.color[1]) * slot.scale),
                gridSlot: slot.color[2],
                gridOpacity: Math.trunc((255 - slot.parameter) * slot.scale),
            };
            if (
                this.sky.prepareToRender(
                    this.renderHelper.renderInstManager,
                    input,
                    layer,
                    tick,
                    compareDepth,
                )
            ) {
                drewGrid = true;
            }
        }
        return drewGrid;
    }

    private updateXG1Actor(actor: (typeof this.actors)[number]): void {
        const slot = actor.slot;
        actor.brightness = slot.kind === 38 ? slot.parameter / 255 : 1;
        const fixedBike = slot.kind >= 12 && slot.kind <= 21 && slot.scale !== 0;
        slot.modelMatrix(actor.matrix, LEVEL_SCALE, fixedBike ? 1 : slot.scale);
    }

    private drawOpeningLayer(
        input: ViewerRenderInput,
        animation: SceneAnimation,
        tick: number,
        list: GfxRenderInstList,
        authoredCamera: boolean,
        wipe: boolean,
    ): void {
        const opening = this.opening!;
        const manager = this.renderHelper.renderInstManager;
        const view = animation.camera!;
        const camera = opening.camera;
        camera.clipSpaceNearZ = input.camera.clipSpaceNearZ;
        if (authoredCamera) {
            this.updateSceneCamera(camera, view, input.camera.aspect);
        } else {
            opening.outgoingFreeCamera(input.camera);
        }
        const layerInput = { ...input, camera };
        const fog = this.effects.fog
            ? {
                  near: 160,
                  far: 20000,
                  start: 996 - view.parameter,
                  red: view.color[0],
                  green: view.color[1],
                  blue: view.color[2],
              }
            : undefined;
        manager.setCurrentList(list);
        if (wipe) {
            opening.drawWipe(manager, view.color, animation === opening.overlay);
        }
        for (const actor of this.actors) {
            if (actor.animation !== animation) {
                continue;
            }
            this.updateXG1Actor(actor);
            actor.model.prepareToRender(
                manager,
                layerInput,
                this.variant,
                this.effects,
                fog,
                actor,
            );
        }
        for (const effect of this.particles) {
            effect.render(manager, layerInput, animation, tick, fog);
        }
        this.cupTitles?.draw(manager, camera, animation);
        if (wipe && animation !== opening.overlay) {
            this.lensFlare?.draw(
                manager,
                camera,
                animation,
                opening.outgoingFrame,
                tick,
                authoredCamera,
                opening.outgoingFlareOcclusionFrame,
                opening.progress,
            );
        }
    }

    /**
     * Advances the scene and executes its render graph for a viewer frame.
     * @param device Graphics device that owns the scene resources.
     * @param viewerInput Viewer frame containing camera, viewport and timing.
     */
    public render(device: GfxDevice, viewerInput: ViewerRenderInput): void {
        this.playbackPaused = viewerInput.deltaTime === 0;
        this.playbackTime += viewerInput.deltaTime;
        let frame = 0;
        const opening = this.opening;
        if (this.animation) {
            frame = Math.floor(this.playbackTime * 0.06) * 0.5;
            if (opening) {
                opening.seek(frame);
                opening.updateFreeCamera(viewerInput.camera, this.effects.camera);
                this.animation = this.playlist[opening.index];
                frame = opening.frame;
            } else {
                if (frame >= this.totalFrames) {
                    frame =
                        this.loopFrame +
                        ((frame - this.totalFrames) % (this.totalFrames - this.loopFrame));
                }
                for (const clip of this.playlist) {
                    if (frame < clip.frameCount) {
                        this.animation = clip;
                        break;
                    }
                    frame -= clip.frameCount;
                }
            }
            this.animation.seek(frame);
            for (const actor of this.actors) {
                if (actor.animation !== this.animation) {
                    actor.brightness = 0;
                    continue;
                }
                const slot = actor.slot;
                const fade = slot.kind >= 43 && slot.kind <= 50;
                actor.brightness = fade ? Math.max(0, Math.min(slot.scale - 1, 1)) : 1;
                if (actor.screenSprite) {
                    actor.brightness = Math.max(
                        0,
                        Math.min((slot.scale - 1) * (slot.kind === 51 ? 208 / 255 : 1), 1),
                    );
                    continue;
                }
                if (this.animation.xg1) {
                    this.updateXG1Actor(actor);
                    continue;
                }
                if (slot.kind === 61 || slot.kind === 62) {
                    actor.brightness = slot.roll > 0 ? (Math.trunc(slot.roll) & 0xff) / 255 : 0;
                    slot.endingEffectMatrix(actor.matrix, this.animation.frame, LEVEL_SCALE);
                    continue;
                }
                if (slot.kind === 54) {
                    actor.brightness =
                        slot.scale > 0.01 ? (Math.trunc(slot.scale * 255) & 0xff) / 255 : 0;
                }
                slot.modelMatrix(
                    actor.matrix,
                    LEVEL_SCALE,
                    fade || [36, 37, 39, 54, 59].includes(slot.kind) ? 1 : slot.scale,
                );
                if (actor.rider) {
                    const rider = actor.rider;
                    const tick = Math.min(
                        Math.floor(frame * 2),
                        2 * (this.animation.frameCount - 1),
                    );
                    let cue = slot.riderCues[0];
                    for (const next of slot.riderCues) {
                        if (next.tick > tick) {
                            break;
                        }
                        cue = next;
                    }
                    if (slot.visible) {
                        rider.skin.sample(
                            rider.clips.get(cue.reference)!,
                            cue.reference ? (tick - cue.tick) / 2 : 0,
                        );
                    }
                    mat4.scale(actor.matrix, actor.matrix, [-0.2, -0.2, 0.2]);
                } else if (slot.kind === 60) {
                    mat4.rotateZ(
                        actor.matrix,
                        actor.matrix,
                        (-Math.floor(frame * 2) * 5 * Math.PI) / 180,
                    );
                }
            }
        } else if (this.menuPreview) {
            if (this.effects.camera) {
                const camera = viewerInput.camera;
                this.menuPreview.setCameraMatrix(camera.worldMatrix);
                const [near, far] = this.menuPreview.clipPlanes;
                camera.setPerspective(
                    (33 * Math.PI) / 180,
                    camera.aspect,
                    near * LEVEL_SCALE,
                    far * LEVEL_SCALE,
                );
                camera.worldMatrixUpdated();
            }
        } else {
            this.frameCamera(viewerInput.camera);
        }
        const eye = viewerInput.camera.worldMatrix;
        const cameraSlot = this.animation?.camera;
        let fog = cameraSlot
            ? {
                  near: 160,
                  far: 20000,
                  start: 996 - cameraSlot.parameter,
                  red: cameraSlot.color[0],
                  green: cameraSlot.color[1],
                  blue: cameraSlot.color[2],
              }
            : this.fog?.at(
                  eye[12] / LEVEL_SCALE,
                  eye[13] / LEVEL_SCALE,
                  eye[14] / LEVEL_SCALE,
                  this.variant,
              );
        if (cameraSlot?.visible && this.effects.camera) {
            this.updateSceneCamera(viewerInput.camera, cameraSlot, viewerInput.camera.aspect);
        } else if ((this.effects.fog || (this.animation && this.effects.camera)) && fog) {
            viewerInput.camera.setClipPlanes(fog.near * LEVEL_SCALE, fog.far * LEVEL_SCALE);
        } else if (!(this.menuPreview && this.effects.camera)) {
            viewerInput.camera.setClipPlanes(10, 1000000);
        }
        const menuTick = Math.floor(this.playbackTime * 0.06);
        for (const pickup of this.pickupAnimations) {
            pickup.seek(menuTick);
        }
        for (const effect of this.particles) {
            if (!effect.flashes || !fog) {
                continue;
            }
            const white = effect.updateTrackFlashes(
                menuTick,
                eye,
                fog.far,
                this.variant,
                viewerInput.deltaTime,
            );
            if (white) {
                const brighten = (channel: number) =>
                    Math.trunc((channel * (255 - white)) / 255) + white;
                fog = {
                    ...fog,
                    whiteness: white,
                    red: brighten(fog.red),
                    green: brighten(fog.green),
                    blue: brighten(fog.blue),
                };
            }
        }
        const tick =
            this.standaloneMenu || (!this.animation && !this.menuPreview && this.dialect === XG1)
                ? Math.floor(menuTick / 2)
                : menuTick;
        for (const sequence of this.schedules) {
            sequence.update(menuTick, eye, fog!.far, this.lap, LEVEL_SCALE, this.variant);
        }
        this.trackFish?.update(menuTick, this.variant, eye);
        this.trackModels?.update(menuTick, this.variant);
        if (this.litParticles && fog) {
            this.litParticles.update(menuTick, eye, fog.far);
        }
        for (const actor of this.actors) {
            if (!actor.sequence) {
                continue;
            }
            actor.brightness = actor.sequence.visible ? 1 : 0;
            actor.sequence.modelMatrix(actor.matrix, actor.slot, LEVEL_SCALE);
            if (
                this.effects.fog &&
                Math.hypot(
                    (this.variant >= 3 ? -actor.matrix[12] : actor.matrix[12]) - eye[12],
                    actor.matrix[13] - eye[13],
                    actor.matrix[14] - eye[14],
                ) >
                    Math.max(fog!.far + 500, actor.sequence.minimumCullDistance) * LEVEL_SCALE
            ) {
                actor.brightness = 0;
            }
        }
        if (fog) {
            this.clearColor.r = (fog.red >>> 3) / 31;
            this.clearColor.g = (fog.green >>> 3) / 31;
            this.clearColor.b = (fog.blue >>> 3) / 31;
        }
        const template = this.renderHelper.pushTemplateRenderInst();
        template.setBindingLayouts(bindingLayouts);
        const renderInstManager = this.renderHelper.renderInstManager;
        const wheel = this.effects.menuFrame ? this.cupWheel : undefined;
        if (wheel && this.animation) {
            wheel.update(this.playlist.indexOf(this.animation), frame, this.animation.frameCount);
        }
        const masked = !!wheel?.phase;
        let clearDescriptor = this.clearDescriptor;
        const menu = masked ? wheel : this.postRace;
        if (menu) {
            const view = menu.backdrop.camera!;
            const camera = menu.backdropCamera;
            camera.clipSpaceNearZ = viewerInput.camera.clipSpaceNearZ;
            this.updateSceneCamera(camera, view, viewerInput.camera.aspect);
            const [red, green, blue] = view.color;
            clearDescriptor = makeAttachmentClearDescriptor(
                colorNewFromRGBA((red >>> 3) / 31, (green >>> 3) / 31, (blue >>> 3) / 31),
            );
            const input = { ...viewerInput, camera };
            const backdropFog = {
                near: 160,
                far: 20000,
                start: 996 - view.parameter,
                red,
                green,
                blue,
            };
            renderInstManager.setCurrentList(menu.backdropList);
            const backdropTick = this.postRace ? Math.floor(menuTick / 2) : tick;
            this.drawSky(input, menu.backdrop, backdropFog, backdropTick, false);
            if (this.postRace) {
                for (const effect of this.particles) {
                    effect.render(
                        renderInstManager,
                        input,
                        menu.backdrop,
                        backdropTick,
                        this.effects.fog ? backdropFog : undefined,
                    );
                }
            }
            wheel?.drawMask(
                renderInstManager,
                camera.aspect,
                this.clearColor.r,
                this.clearColor.g,
                this.clearColor.b,
            );
        }
        const trackDecals =
            this.effects.scrollingScenery && this.chunks.some((chunk) => chunk.trackDepthProgram);
        const drawDecals =
            trackDecals ||
            !!this.vehicleSelection ||
            this.actors.some(
                (a) =>
                    a.animation === this.animation &&
                    a.slot.kind === 61 &&
                    a.slot.visible &&
                    a.brightness > 0,
            );
        if (drawDecals) {
            renderInstManager.setCurrentList(this.decalDepthList);
            for (const chunk of this.chunks) {
                if (trackDecals && chunk.trackDepthProgram) {
                    chunk.prepareToRender(
                        renderInstManager,
                        viewerInput,
                        this.variant,
                        this.effects,
                        this.effects.fog ? fog : undefined,
                        undefined,
                        true,
                    );
                }
            }
            if (wheel && masked) {
                wheel.drawMask(renderInstManager, viewerInput.camera.aspect, 0, 0, 0);
            }
            for (const actor of this.actors) {
                if (actor.animation === this.animation && actor.slot.kind < 61) {
                    actor.model.prepareToRender(
                        renderInstManager,
                        viewerInput,
                        this.variant,
                        this.effects,
                        this.effects.fog ? fog : undefined,
                        { ...actor, writeDecalDepth: true },
                    );
                }
            }
        }
        renderInstManager.setCurrentList(this.renderInstListMain);
        let drewGrid = false;
        if (fog && this.animation) {
            drewGrid = this.drawSky(viewerInput, this.animation, fog, tick, masked);
        } else if (fog) {
            this.sky?.prepareToRender(renderInstManager, viewerInput, fog, tick);
        }
        for (const rider of this.previewRiders) {
            rider.skin.sample(rider.clip, Math.floor(this.playbackTime * 0.03));
        }
        if (this.vehicleSelection) {
            this.vehicleSelection.draw(
                renderInstManager,
                viewerInput,
                tick,
                this.effects,
                this.decalDepthList,
            );
        } else {
            (this.bracket ?? this.postRace)?.draw(
                renderInstManager,
                viewerInput,
                tick,
                this.effects,
            );
        }
        this.countdown?.draw(
            renderInstManager,
            viewerInput,
            this.effects,
            this.effects.fog ? fog : undefined,
            menuTick,
            this.variant,
        );
        for (const chunk of this.chunks) {
            chunk.prepareToRender(
                renderInstManager,
                viewerInput,
                this.variant,
                this.effects,
                this.effects.fog ? fog : undefined,
            );
        }
        for (const actor of this.actors) {
            actor.bayer = drewGrid;
            actor.model.prepareToRender(
                renderInstManager,
                viewerInput,
                this.variant,
                this.effects,
                this.effects.fog ? fog : undefined,
                actor,
            );
            if (actor.slot.visible && actor.brightness > 0) {
                this.attachments?.drawModelLights(
                    renderInstManager,
                    viewerInput,
                    actor.slot,
                    actor.matrix,
                    this.variant >= 3,
                    this.effects.fog ? fog : undefined,
                );
            }
        }
        let framebufferDraws: Map<GfxRenderInst, object> | undefined;
        for (const effect of this.particles) {
            if (effect.trackSmoke) {
                effect.updateTrackSmoke(menuTick, this.variant, viewerInput.deltaTime);
            }
        }
        if (fog) {
            for (const effect of this.particles) {
                if (effect.sprites) {
                    effect.updateSprites(
                        menuTick,
                        viewerInput.camera.worldMatrix,
                        fog.far,
                        this.variant,
                        viewerInput.deltaTime,
                    );
                }
            }
        }
        if (this.trackFlares && fog) {
            this.trackFlares.drawTrack(
                renderInstManager,
                viewerInput.camera,
                fog,
                menuTick,
                this.variant,
                this.effects.flareDither,
            );
        }
        this.resultBike?.draw(
            renderInstManager,
            viewerInput,
            menuTick,
            this.effects,
            this.decalDepthList,
        );
        const trackDraws: TrackEffectDraw[] = [];
        this.pickups?.draw(
            renderInstManager,
            viewerInput,
            this.variant,
            menuTick,
            this.lap,
            this.chunks,
            this.effects.fog ? fog : undefined,
            trackDraws,
        );
        this.trackFish?.draw(
            renderInstManager,
            viewerInput,
            this.effects,
            this.effects.fog ? fog : undefined,
        );
        this.trackModels?.draw(
            renderInstManager,
            viewerInput,
            this.effects,
            this.effects.fog ? fog : undefined,
            menuTick,
            this.variant,
        );
        this.litParticles?.draw(
            renderInstManager,
            viewerInput,
            this.effects,
            this.effects.fog ? fog : undefined,
        );
        this.portals?.draw(
            renderInstManager,
            viewerInput,
            menuTick,
            this.effects.fog ? fog : undefined,
        );
        for (const effect of this.particles) {
            if (effect.placements.length || effect.trackSmoke || effect.flashes || effect.sprites) {
                effect.renderTrack(
                    renderInstManager,
                    viewerInput,
                    this.variant,
                    menuTick,
                    this.effects.fog ? fog : undefined,
                    trackDraws,
                    this.specialTrackModel,
                );
                continue;
            }
            if (this.animation) {
                const draws = effect.render(
                    renderInstManager,
                    viewerInput,
                    this.animation,
                    tick,
                    this.effects.fog ? fog : undefined,
                );
                if (draws) {
                    trackDraws.push(...draws);
                }
            }
            for (const sequence of this.schedules) {
                if (sequence.active) {
                    effect.render(
                        renderInstManager,
                        viewerInput,
                        sequence.animation,
                        tick,
                        this.effects.fog ? fog : undefined,
                        sequence,
                    );
                }
            }
        }
        trackDraws.sort((a, b) => b.distance - a.distance);
        for (const draw of trackDraws) {
            draw.inst.sortKey = setSortKeyDepth(draw.inst.sortKey, Math.sqrt(draw.distance));
            if (draw.framebufferPlane) {
                (framebufferDraws ??= new Map()).set(draw.inst, draw.framebufferPlane);
            }
            renderInstManager.submitRenderInst(draw.inst);
        }
        if (this.animation) {
            this.attachments?.draw(
                renderInstManager,
                viewerInput,
                this.animation,
                this.effects.fog ? fog : undefined,
            );
            this.cupTitles?.draw(
                renderInstManager,
                viewerInput.camera,
                this.animation,
                tick >= this.totalFrames * 2,
            );
            this.lensFlare?.draw(
                renderInstManager,
                viewerInput.camera,
                this.animation,
                frame,
                tick,
                this.effects.camera,
            );
        }
        if (opening) {
            if (opening.hasOverlay(opening.index)) {
                this.drawOpeningLayer(
                    viewerInput,
                    opening.overlay,
                    tick,
                    opening.overlayList,
                    true,
                    false,
                );
            }
            if (opening.progress < 1) {
                const outgoing = this.playlist[opening.index - 1];
                outgoing.seek(opening.outgoingFrame);
                this.drawOpeningLayer(
                    viewerInput,
                    outgoing,
                    tick,
                    opening.outgoingList,
                    this.effects.camera,
                    true,
                );
                if (opening.hasOverlay(opening.index - 1)) {
                    this.drawOpeningLayer(
                        viewerInput,
                        opening.overlay,
                        tick,
                        opening.outgoingOverlayList,
                        true,
                        true,
                    );
                }
            }
        }
        wheel?.draw(renderInstManager, viewerInput.camera.aspect);
        renderInstManager.popTemplate();

        const builder = this.renderHelper.renderGraph.newGraphBuilder();
        const mainColorDesc = makeBackbufferDescSimple(
            GfxrAttachmentSlot.Color0,
            viewerInput,
            clearDescriptor,
        );
        const mainDepthDesc = makeBackbufferDescSimple(
            GfxrAttachmentSlot.DepthStencil,
            viewerInput,
            clearDescriptor,
        );
        if (masked) {
            mainDepthDesc.clearDepth = 1;
        }
        const mainColorTargetID = builder.createRenderTargetID(mainColorDesc, 'Main Color');
        const mainDepthTargetID = builder.createRenderTargetID(mainDepthDesc, 'Main Depth');
        let decalDepthResolve: GfxrResolveTextureID | undefined;
        if (drawDecals || this.decalDepthList.renderInsts.length > 0) {
            const color = makeBackbufferDescSimple(
                GfxrAttachmentSlot.Color0,
                viewerInput,
                clearDescriptor,
            );
            color.sampleCount = 1;
            color.clearColor = TransparentBlack;
            const depth = makeBackbufferDescSimple(
                GfxrAttachmentSlot.DepthStencil,
                viewerInput,
                clearDescriptor,
            );
            depth.sampleCount = 1;
            depth.clearDepth = mainDepthDesc.clearDepth;
            const surface = builder.createRenderTargetID(color, 'RDP Z and delta');
            const zBuffer = builder.createRenderTargetID(depth, 'Decal surface depth');
            builder.pushPass((pass) => {
                pass.setDebugName('Decal surfaces');
                pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, surface);
                pass.attachRenderTargetID(GfxrAttachmentSlot.DepthStencil, zBuffer);
                pass.exec((renderer) =>
                    this.decalDepthList.drawOnPassRenderer(this.renderHelper.renderCache, renderer),
                );
            });
            decalDepthResolve = builder.resolveRenderTarget(surface);
        }
        const pushMainPass = (list: GfxRenderInstList, framebuffer?: GfxrResolveTextureID) => {
            builder.pushPass((pass) => {
                pass.setDebugName(framebuffer === undefined ? 'Main' : 'Track effect framebuffer');
                pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, mainColorTargetID);
                pass.attachRenderTargetID(GfxrAttachmentSlot.DepthStencil, mainDepthTargetID);
                if (decalDepthResolve !== undefined) {
                    pass.attachResolveTexture(decalDepthResolve);
                }
                if (framebuffer !== undefined) {
                    pass.attachResolveTexture(framebuffer);
                }
                pass.exec((renderer, scope) => {
                    if (decalDepthResolve !== undefined) {
                        list.resolveLateSamplerBinding('RDP Decal Depth', {
                            gfxTexture: scope.getResolveTextureForID(decalDepthResolve),
                            gfxSampler: null,
                        });
                    }
                    if (framebuffer !== undefined) {
                        list.resolveLateSamplerBinding('RDP Framebuffer', {
                            gfxTexture: scope.getResolveTextureForID(framebuffer),
                            gfxSampler: null,
                        });
                    } else if (menu) {
                        menu.backdropList.drawOnPassRenderer(
                            this.renderHelper.renderCache,
                            renderer,
                        );
                    }
                    list.drawOnPassRenderer(this.renderHelper.renderCache, renderer);
                });
            });
        };
        if (framebufferDraws || this.renderInstListMain.hasLateSamplerBinding('RDP Framebuffer')) {
            this.renderInstListMain.ensureSorted();
            let list = new GfxRenderInstList(null);
            let framebuffer: GfxrResolveTextureID | undefined;
            let previous: object | undefined;
            for (const inst of this.renderInstListMain.renderInsts) {
                const plane =
                    framebufferDraws?.get(inst) ??
                    (inst.hasLateSamplerBinding('RDP Framebuffer') ? inst : undefined);
                if (plane && plane !== previous) {
                    pushMainPass(list, framebuffer);
                    framebuffer = builder.resolveRenderTarget(mainColorTargetID);
                    list = new GfxRenderInstList(null);
                }
                list.renderInsts.push(inst);
                previous = plane;
            }
            pushMainPass(list, framebuffer);
        } else {
            pushMainPass(this.renderInstListMain);
        }
        if (opening) {
            let depth = mainDepthTargetID;
            const drawLayer = (name: string, list: GfxRenderInstList, clearDepth: boolean) => {
                if (clearDepth) {
                    depth = builder.createRenderTargetID(mainDepthDesc, name + ' depth');
                }
                builder.pushPass((pass) => {
                    pass.setDebugName(name);
                    pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, mainColorTargetID);
                    pass.attachRenderTargetID(GfxrAttachmentSlot.DepthStencil, depth);
                    pass.exec((renderer) =>
                        list.drawOnPassRenderer(this.renderHelper.renderCache, renderer),
                    );
                });
            };
            if (opening.hasOverlay(opening.index)) {
                drawLayer('Extreme-G title', opening.overlayList, true);
            }
            if (opening.progress < 1) {
                drawLayer('Outgoing opening scene', opening.outgoingList, false);
                if (opening.hasOverlay(opening.index - 1)) {
                    drawLayer('Outgoing title', opening.outgoingOverlayList, false);
                }
            }
        }
        if (wheel && masked) {
            const rimDepth = builder.createRenderTargetID(
                makeBackbufferDescSimple(
                    GfxrAttachmentSlot.DepthStencil,
                    viewerInput,
                    this.clearDescriptor,
                ),
                'Carousel Depth',
            );
            builder.pushPass((pass) => {
                pass.setDebugName('Carousel wheel');
                pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, mainColorTargetID);
                pass.attachRenderTargetID(GfxrAttachmentSlot.DepthStencil, rimDepth);
                pass.exec((renderer) =>
                    wheel.rimList.drawOnPassRenderer(this.renderHelper.renderCache, renderer),
                );
            });
        }
        if (this.trackFlares && fog) {
            this.trackFlares.depth.pushPasses(renderInstManager, builder, mainDepthTargetID);
        }
        this.renderHelper.antialiasingSupport.pushPasses(builder, viewerInput, mainColorTargetID);
        builder.resolveRenderTargetToExternalTexture(
            mainColorTargetID,
            viewerInput.onscreenTexture,
        );

        this.renderHelper.prepareToRender();
        builder.execute();
        menu?.backdropList.reset();
        wheel?.rimList.reset();
        this.renderInstListMain.reset();
    }

    /**
     * Releases the GPU resources owned by this extreme grenderer instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        this.opening?.restoreViewerZoom(this.controller.camera);
        if (this.vehicleSelection) {
            document.removeEventListener('keydown', this.onBikeKeyDown);
        }
        this.sky?.destroy(device);
        this.portals?.destroy(device);
        for (const effect of this.particles) {
            effect.destroy(device);
        }
        for (const chunk of this.chunks) {
            chunk.destroy(device);
        }
        this.pickups?.destroy(device);
        this.trackFish?.destroy(device);
        this.trackModels?.destroy(device);
        this.countdown?.destroy(device);
        for (const model of this.models.values()) {
            model.destroy(device);
        }
        this.menuPreview?.destroy(device);
        this.resultBike?.destroy(device);
        this.cupWheel?.destroy(device);
        this.cupTitles?.destroy(device);
        this.lensFlare?.destroy(device);
        this.attachments?.destroy(device);
        this.trackFlares?.destroy(device);
        this.renderHelper.destroy();
    }
}

const slug = (name: string) => name.replace(/[^A-Za-z0-9]/g, '');

/** Catalogue entry for an XG1 track or multiplayer arena. */
class XG1SceneDesc implements SceneDesc {
    /** Stable scene identifier used in viewer links. */
    public id: string;
    /** Display name shown in the scene catalogue. */
    public name: string;

    /**
     * Creates a track entry from its resource address and display title.
     * @param base Byte offset of the level header.
     * @param title Track display name in the scene catalogue.
     * @param arena Selects multiplayer arena placement and timing.
     */
    constructor(
        private base: number,
        title: string,
        private arena: boolean,
    ) {
        this.id = slug(title);
        this.name = title.replace(/^.*? - /, '');
    }

    /**
     * Loads the XG1 track geometry, scenery and starting grid.
     * @param device Graphics device that owns the scene resources.
     * @param context Viewer context providing data fetching and scene services.
     * @returns Initialized track scene.
     */
    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const fetch = (name: string) =>
            context.dataFetcher.fetchData(`${pathBase}/xg1/${name}.bin`);
        const packed = await fetch(`track-${this.base.toString(16)}`);
        const header = packed.createDataView(0, 16);
        const track = packed.slice(16);
        const counts = [header.getUint32(4), header.getUint32(12)];
        const { meshes, collision } = decodeLevelGeometry(track, 0, XG1, counts, true);
        const terrain = meshes.slice();
        const region = readTrackRegion(track, 0, XG1)!;
        const entities = readEntities(region);
        const emitters = readTrackEmitters(entities, region);
        const flares = TrackLensFlares.readXG1(entities, region);
        const planes = readSpinningPlanes(entities, region);
        const path = entities.some(
            (e) =>
                e.type === 0 ||
                e.type === 1 ||
                e.type === 2 ||
                e.type === 5 ||
                e.type === 8 ||
                e.type === 10 ||
                e.type === 13 ||
                e.type === 14,
        )
            ? new PathFog(track, XG1, 0, region)
            : null;
        const rocks = path ? readLitEmitters(entities, region, path) : [];
        const sprites = path
            ? readTrackSprites(entities, region, path, this.base === 0x6819f0)
            : [];
        const heat = path ? readTrackHeat(entities, region, path) : [];
        const flashes =
            path && entities.some((e) => e.type === 8)
                ? TrackFlashes.fromXG1(entities, path)
                : null;
        const banksNeeded = new Set<number>();
        for (const { texture } of meshes) {
            if (texture !== null && texture < 0) {
                banksNeeded.add((-texture - 1) >>> 8);
            }
        }
        const schedule =
            this.base === 0x502ff0
                ? 'expanded'
                : this.base === 0x24fdb0
                  ? 'spinning'
                  : this.base === 0x5eb9f0
                    ? 'sway'
                    : null;
        const [
            banks,
            pickups,
            billboards,
            sequence,
            asteroid,
            surfaces,
            decoration,
            planeArt,
            heatArt,
            heatPalettes,
            emitterArt,
            flashArt,
            portalArt,
            flareArt,
            spriteArt,
            directionalArt,
        ] = await Promise.all([
            Promise.all(
                counts.map(async (_, i) =>
                    banksNeeded.has(i)
                        ? readTextureBank(
                              await fetch(`bank-${header.getUint32(i * 8).toString(16)}`),
                              i,
                          )
                        : [],
                ),
            ),
            entities.some((e) => e.type === 0) ? fetch('pickups').then(unpackObjectArt) : null,
            entities.some((e) => e.type === 9) || schedule === 'expanded' || schedule === 'sway'
                ? fetch('billboards')
                : null,
            schedule ? fetch(schedule) : null,
            rocks.length || schedule === 'expanded' ? fetch('asteroid') : null,
            entities.some((e) => e.type === 19)
                ? fetch('scrolling-surfaces').then(unpackObjectArt)
                : null,
            entities.some((e) => e.type === 17)
                ? fetch('scrolling-decoration').then(unpackObjectArt)
                : null,
            planes.length ? fetch('spinning-plane') : null,
            heat.length ? fetch('heat') : null,
            heat.slice(0, 4).some((e) => e.palette) ? fetch('heat-palettes') : null,
            emitters.length ? fetch('emitter') : null,
            flashes ? fetch('track-flash') : null,
            entities.some((e) => e.type === 5) ? fetch('portal') : null,
            flares.length ? fetch('lens-flare') : null,
            sprites.some((s) => !s.directional) ? fetch('track-sprites') : null,
            sprites.some((s) => s.directional) ? fetch('directional-sprites') : null,
        ]);
        const textures = decodeLevelTextures(track, 0, XG1, banks);
        if (surfaces) {
            appendScrollingSurfaces(entities, surfaces, meshes, textures);
        }
        if (decoration) {
            appendScrollingDecoration(entities, decoration, meshes, textures);
        }
        const renderer = new ExtremeGRenderer(device, track, XG1);
        let frames: LevelMesh[][] = [];
        if (billboards) {
            appendBillboards(entities, region, unpackObjectArt(billboards), meshes, textures);
        }
        if (pickups) {
            const models = readObjectModels(pickups);
            const placed = placePickups(entities, region, collision!, path!, this.arena);
            renderer.pickupAnimations = [...new Set(placed.map((p) => p.animation))];
            frames = objectFrames(placed, models);
            appendPickupGlow(placed, pickups, models, meshes, textures);
        }
        renderer.addChunk(track, 0, meshes, textures, frames);
        if (path) {
            const view = region.createDataView();
            const starts = entities
                .filter((e) => e.type === 2 && e.subtype < 8)
                .map((e) => readGridStart(view, e.offset, e.subtype, path));
            await renderer.addStartingGrid([starts], terrain, fetch);
        }
        if (sprites.length && path) {
            renderer.addParticles(
                { atlases: [spriteArt, directionalArt], emitters: sprites, path },
                'trackSprites',
            );
        }
        if (flareArt) {
            renderer.trackFlares = new TrackLensFlares(
                renderer.renderHelper.renderCache,
                renderer.textureHolder,
                xg1FlareArt(flareArt),
                flares,
                false,
            );
        }
        if (portalArt && path) {
            renderer.portals = new TrackPortals(
                renderer.renderHelper.renderCache,
                renderer.textureHolder,
                portalArt,
                region,
                entities,
                path,
            );
        }
        if (flashArt && flashes) {
            renderer.addParticles(flashArt, 'trackFlash').flashes = flashes;
        }
        if (emitterArt) {
            renderer.addParticles(emitterArt, 'trackSmoke').setTrackSmoke(emitters);
        }
        if (heatArt) {
            renderer.addParticles(
                { artwork: heatArt, placements: heat, palettes: heatPalettes },
                'heat',
            );
        }
        if (planeArt) {
            renderer.addParticles(planeArt, 'spinningPlane').placements = planes;
        }
        const rockModel = asteroid
            ? { meshes: [] as LevelMesh[], textures: [] as LevelTexture[] }
            : null;
        if (asteroid && rockModel) {
            appendModel(
                asteroid,
                'Asteroid',
                rockModel.meshes,
                rockModel.textures,
                false,
                false,
                0,
            );
            for (const mesh of rockModel.meshes) {
                mesh.doubleSided = false;
                for (const v of mesh.vertices) {
                    v.a = v.postScaleST ? 255 : 127.5;
                }
            }
        }
        if (sequence) {
            renderer.addTrackAnimations(
                sequence,
                schedule === 'expanded'
                    ? [25, 26, 30, 31]
                    : schedule === 'spinning'
                      ? [27, 28]
                      : [33, 34],
                rockModel,
            );
        }
        if (rockModel && path && rocks.length) {
            renderer.addLitParticles(rockModel, rocks, path, schedule === 'expanded');
        }
        if (billboards && (schedule === 'expanded' || schedule === 'sway')) {
            renderer.addParticles(billboards, 'billboard');
        }
        return renderer;
    }
}

/** Catalogue entry displaying all vehicles and riders for one game. */
class VehicleLineup implements SceneDesc {
    /** Stable lineup identifier used in viewer links. */
    public id = 'VehicleLineup';
    /** Display name identifying the lineup. */
    public name: string;

    /**
     * Selects which game's lineup assets to load.
     * @param xg2 Selects XG2 data layout and simulation rules.
     */
    constructor(private xg2 = false) {
        this.name = xg2 ? 'Bikes and Riders' : 'Lineup';
    }

    /**
     * Loads and arranges the bikes and riders side by side.
     * @param device Graphics device that owns the scene resources.
     * @param context Viewer context providing data fetching and scene services.
     * @returns Initialized vehicle lineup scene.
     */
    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const renderer = new ExtremeGRenderer(device, null, XG1);
        const previews = [218, 5, 14, 176, 92, 101, 93, 2, 6, 98, 7, 178, 3];
        const models: {
            file: string;
            name: string;
            x: number;
            z: number;
            scale: number;
            rider: boolean;
        }[] = [];
        if (this.xg2) {
            const add = (name: string, x: number, z: number, scale = 1, rider = false) =>
                models.push({ file: `xg2pc/${name.toLowerCase()}.cmp`, name, x, z, scale, rider });
            const previewScales = [
                0.9, 0.98, 0.95, 1, 1.05, 0.95, 1.05, 1, 1, 0.98, 0.95, 0.85, 1.2,
            ];
            for (const [i, bike] of bikes.entries()) {
                add(bike, 252 * i, 0);
                add(riders[i], 252 * i + 87, -20, (0.065 / 0.5) * previewScales[i], true);
            }
            for (const [i, bike] of extraBikes.entries()) {
                add(bike, 252 * i, -280);
            }
            add('Honda', 87, -300, (0.065 / 0.5) * previewScales[9], true);
        } else {
            for (let i = 0; i < 18; i++) {
                models.push({
                    file: `xg1/vehicle-${i}.bin`,
                    name: `Vehicle ${i + 1}`,
                    x: i * 164,
                    z: 0,
                    scale: 1,
                    rider: false,
                });
            }
        }
        const [files, clips] = await Promise.all([
            Promise.all(
                models.map((model) => context.dataFetcher.fetchData(`${pathBase}/${model.file}`)),
            ),
            Promise.all(
                (this.xg2 ? previews : []).map(async (id) => {
                    const file = await context.dataFetcher.fetchData(
                        `${pathBase}/xg2pc/menu-${id}.bin`,
                    );
                    return new RiderClip(
                        decompress(
                            file.createDataView(4),
                            file.createDataView().getUint32(0, true),
                        ),
                    );
                }),
            ),
        ]);
        const meshes: LevelMesh[] = [];
        const textures: LevelTexture[] = [];
        for (const [i, file] of files.entries()) {
            const model = models[i];
            const first = meshes.length;
            const skin = appendVehicle(file, model.name, meshes, textures, this.xg2, model.rider);
            const parts = meshes.slice(first);
            const angle = model.rider ? -Math.PI / 9 : Math.PI / 4;
            const c = Math.cos(angle);
            const s = Math.sin(angle);
            if (skin) {
                const clip = clips[model.name === 'Honda' ? 9 : riders.indexOf(model.name)];
                skin.sample(clip, 0);
                const m = (skin.placement = mat4.create());
                let ground = -Infinity;
                for (const part of parts) {
                    for (const v of part.vertices) {
                        ground = Math.max(ground, skin.positions[v.skinIndex! * 3 + 1]);
                    }
                }
                mat4.fromTranslation(m, [model.x, ground * model.scale, model.z]);
                mat4.rotateY(m, m, angle);
                mat4.scale(m, m, [model.scale, -model.scale, -model.scale]);
                for (const part of parts) {
                    for (const v of part.vertices) {
                        const p = v.skinIndex! * 3;
                        vec3.set(
                            scratchEye,
                            skin.positions[p],
                            skin.positions[p + 1],
                            skin.positions[p + 2],
                        );
                        vec3.transformMat4(scratchEye, scratchEye, m);
                        [v.x, v.y, v.z] = scratchEye;
                    }
                }
                renderer.previewRiders.push({ skin, clip });
                continue;
            }
            let ground = Infinity;
            for (const mesh of parts) {
                for (const v of mesh.vertices) {
                    ground = Math.min(ground, v.y);
                }
            }
            for (const mesh of parts) {
                for (const v of mesh.vertices) {
                    const x = v.x;
                    const z = v.z;
                    const nx = v.r;
                    const nz = v.b;
                    v.x = (x * c + z * s) * model.scale + model.x;
                    v.y = (v.y - ground) * model.scale;
                    v.z = (-x * s + z * c) * model.scale + model.z;
                    v.r = nx * c + nz * s;
                    v.b = -nx * s + nz * c;
                }
            }
        }
        renderer.addLineup(meshes, textures);
        return renderer;
    }
}

/** Catalogue entry for a cinematic clip or multi-clip frontend sequence. */
class Cinematic implements SceneDesc {
    /**
     * Stores the scene identity, resource sequence and optional prize model.
     * @param id Stable identifier used in viewer scene links.
     * @param name Display name used to identify the asset.
     * @param resources Model or clip resources referenced by the sequence.
     * @param xg1 Selects the original Extreme-G resource format and animation conventions.
     * @param unlockModel Optional model identifier for prize and unlock sequences.
     */
    constructor(
        /** Stable identifier used in viewer scene links. */
        public id: string,
        /** Display name used to identify the asset. */
        public name: string,
        private resources: number[],
        private xg1 = false,
        private unlockModel?: number,
    ) {}

    /**
     * Loads the clips and their referenced models, artwork and effect resources.
     * @param device Graphics device that owns the scene resources.
     * @param context Viewer context providing data fetching and scene services.
     * @returns Initialized cinematic scene.
     */
    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const files = new Map<string, Promise<ArrayBufferSlice>>();
        const fetch = (file: string) => {
            if (!files.has(file)) {
                files.set(
                    file,
                    context.dataFetcher.fetchData(
                        `${pathBase}/${this.xg1 ? 'xg1' : 'xg2pc'}/${file}`,
                    ),
                );
            }
            return files.get(file)!;
        };
        const unpack = async (resource: number) => {
            const clip = await fetch(`menu-${resource}.bin`);
            return decompress(
                clip.createDataView(4),
                clip.createDataView().getUint32(0, !this.xg1),
            );
        };
        const unpackCartridge = async (file: string) => {
            const packed = await fetch(file);
            return decompress(packed.createDataView(4), packed.createDataView().getUint32(0));
        };
        const opening =
            this.xg1 && this.id === 'Intro' ? await fetch('opening-playlist.bin') : null;
        if (opening) {
            const table = opening.createDataView();
            this.resources = Array.from({ length: 14 }, (_, i) => table.getUint32(i * 16));
        }
        const ids = [...new Set(this.resources)];
        if (opening) {
            ids.push(49);
        }
        const clips = await Promise.all(
            ids.map(
                async (id) =>
                    new SceneAnimation(await unpack(id), this.xg1, (this.unlockModel ?? 0) >= 10),
            ),
        );
        const playlist = this.resources.map((id) => clips[ids.indexOf(id)]);
        const models = new Map<string, { meshes: LevelMesh[]; textures: LevelTexture[] }>();
        const performances = new Map<string, Promise<RiderClip>>();
        const riderClips = (slot: AnimationSlot) =>
            Promise.all(
                slot.riderCues.map(async ({ reference }) => {
                    const external = reference === 4 || reference === 5;
                    const file = external
                        ? `menu-${reference === 4 ? 82 : 12}.bin`
                        : `motion-${reference === 2 ? 4 : 5}.bin`;
                    if (!performances.has(file)) {
                        performances.set(
                            file,
                            fetch(file).then(
                                (f) =>
                                    new RiderClip(
                                        external
                                            ? decompress(
                                                  f.createDataView(4),
                                                  f.createDataView().getUint32(0, true),
                                              )
                                            : f,
                                    ),
                            ),
                        );
                    }
                    return [reference, await performances.get(file)!] as const;
                }),
            ).then((entries) => new Map(entries));
        const actors = await Promise.all(
            clips.flatMap((animation) =>
                animation.slots.map(async (slot) => {
                    const kind = slot.kind;
                    let name: string;
                    let model: ArrayBufferSlice;
                    let list: number | undefined;
                    const rider = !this.xg1 && kind >= 24 && kind <= 34;
                    const endingEffect = !this.xg1 && (kind === 61 || kind === 62);
                    const sharedList = !this.xg1 ? xg2SharedModels[kind] : undefined;
                    if (!this.xg1 && kind === 67) {
                        const [quad, mask] = await Promise.all([
                            fetch('variant-quad.bin'),
                            fetch(`variant-${slot.parameter}.bin`),
                        ]);
                        name = `Variant effect ${slot.parameter}`;
                        if (!models.has(name)) {
                            models.set(name, readCinematicVariant(quad, mask, slot.parameter));
                        }
                        return {
                            animation,
                            slot,
                            screenSprite: false,
                            clips: undefined,
                            ...models.get(name)!,
                        };
                    }
                    if (!this.xg1 && kind === 54) {
                        return {
                            animation,
                            slot,
                            screenSprite: false,
                            clips: undefined,
                            ...readCinematicStrip(await unpackCartridge('effect-161.bin')),
                        };
                    }
                    if (!this.xg1 && kind === 59) {
                        const [ring, spectrum, opacity] = await Promise.all(
                            [89, 107, 96].map((id) => unpackCartridge(`effect-${id}.bin`)),
                        );
                        return {
                            animation,
                            slot,
                            screenSprite: false,
                            clips: undefined,
                            ...readProbeRing(ring, spectrum, opacity),
                        };
                    }
                    if (!this.xg1 && [51, 56, 57, 58, 63, 64].includes(kind)) {
                        const file = await unpack(kind === 51 ? 175 : 142);
                        return {
                            animation,
                            slot,
                            screenSprite: true,
                            clips: undefined,
                            ...readCinematicSprite(file, kind, this.name + ' / ' + kind),
                        };
                    }
                    if (this.xg1) {
                        if (kind === 11 && this.unlockModel === 11) {
                            return null;
                        }
                        if (kind === 11 && animation.deferredPrize) {
                            return {
                                animation,
                                slot,
                                screenSprite: false,
                                clips: undefined,
                                ...readUnlockArtwork(await unpack(27)),
                            };
                        }
                        if (kind === 38) {
                            const [quad, masks] = await Promise.all([
                                fetch('scrolling-quad.bin'),
                                unpack(44),
                            ]);
                            if (!models.has('scrolling mesh')) {
                                models.set('scrolling mesh', readScrollingMesh(quad, masks));
                            }
                            return {
                                animation,
                                slot,
                                screenSprite: false,
                                clips: undefined,
                                ...models.get('scrolling mesh')!,
                            };
                        } else if (kind >= 11 && kind <= 21) {
                            const selected = this.unlockModel ?? 0;
                            const index = kind === 11 ? selected : kind - 12;
                            name = `Vehicle ${index + 1}`;
                            model = await fetch(`vehicle-${index}.bin`);
                        } else {
                            list = [23, 24, 29, 32, 35, 36, 37].indexOf(kind);
                            if (list < 0) {
                                return null;
                            }
                            name = `${this.name} / ${kind}`;
                            model = await fetch('presentation.bin');
                        }
                    } else if (endingEffect) {
                        name = `${this.name} / ${kind}`;
                        model = await fetch(`effect-${kind === 61 ? 94 : 95}.bin`);
                    } else if (sharedList !== undefined) {
                        name = `Shared model ${sharedList}`;
                        list = 0;
                        model = await fetch(`model-${sharedList}.bin`);
                    } else if ((kind >= 13 && kind <= 23) || kind === 39 || rider) {
                        name = rider
                            ? riders[kind === 24 ? 0 : kind - 25]
                            : bikes[kind === 13 || kind === 39 ? 0 : kind - 14];
                        model = await fetch(name.toLowerCase() + '.cmp');
                    } else {
                        const resource =
                            kind >= 43 && kind <= 50
                                ? 1
                                : (
                                      { 35: 76, 36: 73, 37: 75, 38: 74, 55: 94, 60: 97 } as Record<
                                          number,
                                          number
                                      >
                                  )[kind];
                        if (resource === undefined) {
                            return null;
                        }
                        name = `${this.name} / ${kind}`;
                        list = kind >= 43 && kind <= 50 ? kind - 43 : 0;
                        model = await fetch(`menu-${resource}.bin`);
                    }
                    let geometry = rider ? undefined : models.get(name);
                    if (!geometry) {
                        geometry = { meshes: [], textures: [] };
                        if (endingEffect) {
                            const file = decompress(
                                model.createDataView(4),
                                model.createDataView().getUint32(0),
                            );
                            appendModel(
                                file,
                                name,
                                geometry.meshes,
                                geometry.textures,
                                false,
                                false,
                                0,
                                false,
                                true,
                            );
                            for (const mesh of geometry.meshes) {
                                mesh.translucent = true;
                            }
                        } else if (!this.xg1 && kind === 38) {
                            const file = decompress(
                                model.createDataView(4),
                                model.createDataView().getUint32(0, true),
                            );
                            appendModel(
                                file,
                                name,
                                geometry.meshes,
                                geometry.textures,
                                true,
                                false,
                                0,
                            );
                            const shell: LevelMesh[] = [];
                            appendModel(file, name, shell, geometry.textures, true, false, 1);
                            for (const mesh of shell) {
                                mesh.cupShell = true;
                                mesh.translucent = true;
                                geometry.meshes.push(mesh);
                            }
                        } else if (sharedList !== undefined) {
                            appendModel(
                                model,
                                name,
                                geometry.meshes,
                                geometry.textures,
                                true,
                                false,
                                list,
                            );
                        } else {
                            appendVehicle(
                                model,
                                name,
                                geometry.meshes,
                                geometry.textures,
                                !this.xg1,
                                rider,
                                list,
                                list === undefined && !rider,
                            );
                        }
                        if (!rider) {
                            models.set(name, geometry);
                        }
                    }
                    return {
                        animation,
                        slot,
                        ...geometry,
                        screenSprite: false,
                        clips: rider ? await riderClips(slot) : undefined,
                    };
                }),
            ),
        );
        const kinds = new Set(clips.flatMap((clip) => clip.slots.map((slot) => slot.kind)));
        const [billboards, emitters, heat, planes] = await Promise.all([
            this.xg1 && kinds.has(39) ? fetch('billboards.bin') : null,
            (this.xg1 ? kinds.has(40) : kinds.has(68) || kinds.has(72))
                ? fetch('emitter.bin')
                : null,
            (
                this.xg1
                    ? kinds.has(41)
                    : kinds.has(69) || clips.some((c) => c.slots.some((s) => s.hasExhaustFlame))
            )
                ? fetch('heat.bin')
                : null,
            !this.xg1 && kinds.has(71) ? fetch('two-color.bin') : null,
        ]);
        const renderer = new ExtremeGRenderer(
            device,
            null,
            XG1,
            -1,
            playlist,
            this.unlockModel !== undefined ? 300 : 0,
            this.xg1 && this.id === 'IntroOverlay',
        );
        renderer.standaloneMenu = this.xg1
            ? ids.length === 1 && ids[0] >= 18 && ids[0] <= 22
            : this.id === 'Carousel';
        if (this.xg1 && this.id === 'Results') {
            const data: VehicleMenuData = JSON.parse(
                new TextDecoder().decode(
                    (await fetch('vehicle-select.json')).createTypedArray(Uint8Array),
                ),
            );
            const [bikes, roller] = await Promise.all([
                Promise.all(data.bikes.map((_, i) => fetch(`vehicle-${i}.bin`))),
                fetch('asteroid.bin'),
            ]);
            const view = mat4.create();
            renderer.getDefaultWorldMatrix(view);
            renderer.resultBike = new ResultBike(
                renderer.renderHelper.renderCache,
                renderer.textureHolder,
                data.bikes.map((b) => b.name),
                bikes,
                roller,
                view,
            );
        }
        const probeTitle = this.xg1 ? 14 : 96;
        const overlay = this.xg1 ? clips[ids.indexOf(49)] : undefined;
        if (opening) {
            renderer.opening = new OpeningPlaylist(
                renderer.renderHelper.renderCache,
                opening,
                playlist,
                overlay!,
            );
            renderer.lensFlare = new LensFlare(
                renderer.renderHelper.renderCache,
                renderer.textureHolder,
                xg1FlareArt(await fetch('lens-flare.bin')),
                clips,
            );
        } else if (!this.xg1 && kinds.has(70)) {
            const slots = clips.flatMap((clip) => clip.slots.filter((slot) => slot.kind === 70));
            const art = await fetchXG2FlareArt(
                fetch,
                slots.map((slot) => slot.parameter),
            );
            renderer.lensFlare = new LensFlare(
                renderer.renderHelper.renderCache,
                renderer.textureHolder,
                art,
                clips,
            );
        }
        if (this.unlockModel !== undefined) {
            const [font, text, codesFile] = await Promise.all([
                fetch('font.bin'),
                fetch('unlock-text.json'),
                this.unlockModel === 11 ? fetch('unlock-codes.json') : null,
            ]);
            const decoder = new TextDecoder();
            const strings = JSON.parse(decoder.decode(text.createTypedArray(Uint8Array)));
            const codes = codesFile
                ? JSON.parse(decoder.decode(codesFile.createTypedArray(Uint8Array)))
                : undefined;
            renderer.cupTitles = new CupTitles(
                renderer.renderHelper.renderCache,
                renderer.textureHolder,
                font,
                {
                    prize: {
                        heading: strings.heading,
                        lines: strings.bikes[this.unlockModel - 8]?.split(/[\r\n]+/) ?? [],
                        codes,
                    },
                },
            );
        } else if (ids.includes(0) || ids.includes(probeTitle) || overlay) {
            const [font, mark, logo] = await Promise.all([
                ids.includes(0) || ids.includes(probeTitle) ? fetch('font.bin') : null,
                ids.includes(0)
                    ? unpackCartridge(this.xg1 ? 'menu-24.bin' : 'sprite-98.bin')
                    : null,
                overlay ? unpack(45) : undefined,
            ]);
            renderer.cupTitles = new CupTitles(
                renderer.renderHelper.renderCache,
                renderer.textureHolder,
                font,
                { acclaim: clips[ids.indexOf(0)], probe: clips[ids.indexOf(probeTitle)], overlay },
                mark,
                logo,
            );
        }
        if (!this.xg1 && this.resources.every(CupWheel.usesWheel)) {
            const [wheel, mask, backdrop] = await Promise.all([
                fetch('cup-wheel.bin'),
                fetch('cup-mask.bin'),
                unpack(4),
            ]);
            renderer.cupWheel = new CupWheel(
                renderer.renderHelper.renderCache,
                renderer.textureHolder,
                wheel,
                mask,
                new SceneAnimation(backdrop),
                this.resources,
            );
        }
        if (!this.xg1 && this.resources[0] === 0) {
            renderer.defaultCameraFrame = playlist[0].frameCount - 1;
        }
        if (!this.xg1 && (kinds.has(11) || renderer.cupWheel)) {
            const skyClips = renderer.cupWheel ? [...clips, renderer.cupWheel.backdrop] : clips;
            await renderer.loadCinematicSky(skyClips, fetch);
        }
        if (billboards) {
            renderer.addParticles(billboards, 'billboard');
        }
        if (planes) {
            renderer.addParticles(planes, 'twoColor');
        }
        if (emitters) {
            const smoke = renderer.addParticles(
                emitters,
                !this.xg1 ? 'coloredSmoke' : renderer.standaloneMenu ? 'menuSmoke' : 'smoke',
            );
            if (!this.xg1) {
                smoke.setCinematicSmoke(playlist);
            }
        }
        const sceneHeat = heat
            ? renderer.addParticles(
                  heat,
                  'heat',
                  this.xg1
                      ? clips.flatMap((clip) => clip.slots.filter((slot) => slot.kind === 41))
                      : undefined,
              )
            : undefined;
        if (!this.xg1) {
            sceneHeat?.setCinematicHeat(playlist);
            await renderer.loadAttachments(clips, fetch, sceneHeat);
        }
        for (const actor of actors) {
            if (actor) {
                renderer.addActor(
                    actor.animation,
                    actor.slot,
                    actor.meshes,
                    actor.textures,
                    actor.screenSprite,
                    undefined,
                    actor.clips,
                );
            }
        }
        return renderer;
    }
}

/** Catalogue entry for an XG2 track backed by the PC track resources. */
class PCSceneDesc implements SceneDesc {
    /** Stable scene identifier derived from the track filename. */
    public id: string;

    /**
     * Associates the track file with its display name and object-bank index.
     * @param file Track resource filename used to derive the scene identifier.
     * @param name Display name used to identify the asset.
     * @param trackIndex Native track index used by the resource tables.
     */
    constructor(
        private file: string,
        /** Display name used to identify the asset. */
        public name: string,
        private trackIndex: number,
    ) {
        this.id = slug(name);
    }

    /**
     * Loads the XG2 track, route variants, objects and starting grid.
     * @param device Graphics device that owns the scene resources.
     * @param context Viewer context providing data fetching and scene services.
     * @returns Initialized XG2 track scene.
     */
    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const fetch = (name: string) => context.dataFetcher.fetchData(`${pathBase}/xg2pc/${name}`);
        const [track, bank, schedules] = await Promise.all([
            fetch(this.file),
            fetch(this.file.replace('.pcb', this.trackIndex >= 13 ? '-grid.bin' : '.bin')),
            [1, 3, 5, 8].includes(this.trackIndex)
                ? fetch(`race-${this.trackIndex}.bin`)
                : undefined,
        ]);
        const renderer = new ExtremeGRenderer(device, track, XG2PC, this.trackIndex);
        let terrain: LevelMesh[] = [];
        const collision: (TrackCollision | undefined)[] = [];
        for (const base of trackChunkBases(track, 0, XG2PC)) {
            const { meshes, collision: model } = decodeLevelGeometry(track, base, XG2PC, [], true);
            collision.push(model);
            if (base === 0) {
                terrain = meshes;
            }
            renderer.addChunk(track, base, meshes, decodeLevelTextures(track, base, XG2PC));
        }
        await renderer.loadTrackObjects(bank, this.trackIndex, terrain, collision, fetch);
        if (schedules) {
            await renderer.addXG2TrackAnimations(schedules, fetch);
        }
        return renderer;
    }
}

const xg1Levels: [string, [number, string][]][] = [
    [
        'Desert',
        [
            [0x10ff70, 'Desert 1 - Aztec Ruins'],
            [0x17c6f0, 'Desert 2 - Bones and Pipes'],
            [0x1dd8b0, 'Desert 3 - Spaceship Graveyard'],
        ],
    ],
    [
        'Mines',
        [
            [0x24fdb0, 'Mines 1 - The Tunnel'],
            [0x2c2970, 'Mines 2 - The Canyon'],
            [0x332a30, 'Mines 3 - The Volcano'],
        ],
    ],
    [
        'City',
        [
            [0x3a5630, 'City 1 - Industrial Zone'],
            [0x4185f0, 'City 2 - Urban Motorway'],
            [0x48db70, 'City 3 - Carpark Hazard'],
        ],
    ],
    [
        'Space',
        [
            [0x502ff0, 'Space 1 - Asteroid Belt'],
            [0x576c70, 'Space 2 - Habitat Domes'],
            [0x5eb9f0, 'Space 3 - Alien Doves'],
        ],
    ],
    ['Bonus', [[0x6819f0, 'Bonus - The Island']]],
    [
        'Multiplayer Arenas',
        [
            [0x6604f0, 'Arena 1'],
            [0x668a70, 'Arena 2'],
            [0x66fcf0, 'Arena 3'],
            [0x676df0, 'Arena 4'],
        ],
    ],
];

const xg2Tracks: [string, string][] = [
    ['aqua1.pcb', 'Aqua 1'],
    ['aqua2.pcb', 'Aqua 2'],
    ['farron1.pcb', 'Farron 1'],
    ['farron2.pcb', 'Farron 2'],
    ['forge1.pcb', 'Forge 1'],
    ['forge2.pcb', 'Forge 2'],
    ['canous1.pcb', 'Canous 1'],
    ['canous2.pcb', 'Canous 2'],
    ['earth1.pcb', 'Earth 1'],
    ['earth2.pcb', 'Earth 2'],
    ['tart1.pcb', 'Tart 1'],
    ['tart2.pcb', 'Tart 2'],
    ['arena1.pcb', 'Arena 1'],
    ['arena2.pcb', 'Arena 2'],
    ['arena3.pcb', 'Arena 3'],
    ['arena4.pcb', 'Arena 4'],
    ['arena5.pcb', 'Arena 5'],
    ['arena6.pcb', 'Arena 6'],
];

/** Viewer catalogue for Extreme-G tracks, arenas, vehicles and cinematics. */
export const sceneGroup: SceneGroup = {
    /** Stable game identifier used in viewer URLs. */
    id: 'ExtremeG',

    /** Game title shown in the scene selector. */
    name: 'Extreme-G',

    /** Legacy viewer scene identifiers mapped to their current entries. */
    sceneIdMap: new Map([1, 2, 3, 4].map((i) => [`TestTrack${i}`, `Arena${i}`])),

    /** Ordered catalogue of section headings and selectable scenes. */
    sceneDescs: [
        ...xg1Levels.flatMap(([group, levels]) => [
            group,
            ...levels.map(
                ([base, name]) => new XG1SceneDesc(base, name, group === 'Multiplayer Arenas'),
            ),
        ]),
        'Vehicles',
        new VehicleLineup(),
        {
            id: 'VehicleSelect',
            name: 'Selection',
            async createScene(device: GfxDevice, context: SceneContext) {
                const fetch = (name: string) =>
                    context.dataFetcher.fetchData(`${pathBase}/xg1/${name}`);
                const data: VehicleMenuData = JSON.parse(
                    new TextDecoder().decode(
                        (await fetch('vehicle-select.json')).createTypedArray(Uint8Array),
                    ),
                );
                const [background, bikes, scans, font, stats] = await Promise.all([
                    Promise.all([17, 39, 40].map((id) => fetch(`menu-${id}.bin`))),
                    Promise.all(data.bikes.map((_, i) => fetch(`vehicle-${i}.bin`))),
                    fetch('menu-44.bin'),
                    fetch('font.bin'),
                    fetch('menu-25.bin'),
                ]);
                const renderer = new ExtremeGRenderer(device, null, XG1);
                renderer.vehicleSelection = new VehicleSelection(
                    renderer.renderHelper.renderCache,
                    renderer.textureHolder,
                    data,
                    background,
                    bikes,
                    scans,
                    font,
                    stats,
                );
                return renderer;
            },
        },
        'Cinematics',
        new Cinematic('Intro', 'Opening Sequence', [], true),
        new Cinematic('IntroOverlay', 'Opening Sequence Overlay', [49], true),
        new Cinematic('Unlock', 'Unlock Presentation – First Bike', [15], true, 8),
        new Cinematic('Unlock2', 'Unlock Presentation – Second Bike', [15], true, 9),
        new Cinematic('Unlock3', 'Unlock Presentation – Track Artwork', [15], true, 10),
        new Cinematic('UnlockCode', 'Unlock Presentation – Prize Code', [15], true, 11),
        new Cinematic('Result1', 'Result Presentation 1', [13], true),
        new Cinematic('Result2', 'Result Presentation 2', [16], true),
        new Cinematic('Result3', 'Result Presentation 3', [48], true),
        'Menu Backdrops',
        new Cinematic('RaceMode', 'Race Mode Selection', [18], true),
        new Cinematic('Results', 'Race Results', [19], true),
        new Cinematic('CourseSelect', 'Course Selection', [20], true),
        new Cinematic('Options', 'Game Options', [21], true),
        new Cinematic('ArenaSelect', 'Multiplayer Course Selection', [22], true),
        {
            id: 'TournamentBracket',
            name: 'Tournament Bracket',
            async createScene(device: GfxDevice, context: SceneContext) {
                const files = await Promise.all(
                    ['bracket', 'menu-17', 'menu-35', 'menu-36'].map((name) =>
                        context.dataFetcher.fetchData(`${pathBase}/xg1/${name}.bin`),
                    ),
                );
                const renderer = new ExtremeGRenderer(device, null, XG1);
                renderer.bracket = new TournamentBracket(
                    renderer.renderHelper.renderCache,
                    renderer.textureHolder,
                    files,
                );
                return renderer;
            },
        },
    ],
};

/** Viewer catalogue for XG2 tracks, vehicles and cinematics. */
export const sceneGroupXG2: SceneGroup = {
    /** Stable game identifier used in viewer URLs. */
    id: 'ExtremeG2',

    /** Game title shown in the scene selector. */
    name: 'Extreme-G XG2',

    /** Ordered catalogue of section headings and selectable scenes. */
    sceneDescs: [
        'Tracks',
        ...xg2Tracks.map(([file, name], i) => new PCSceneDesc(file, name, i < 12 ? i : i + 1)),
        'Vehicles',
        new VehicleLineup(true),
        'Cinematics',
        new Cinematic('Intro', 'Opening Sequence', [0, 96, 11, 8, 9, 217]),
        new Cinematic('Acclaim', 'Acclaim Logo', [0]),
        new Cinematic('Intro2', 'Probe Logo', [96]),
        new Cinematic('CupIntro', 'Cup Intro', [11]),
        new Cinematic('CupIntro2', 'Cup Intro – Part 2', [8]),
        new Cinematic('CupIntro3', 'Cup Intro – Part 3', [9]),
        new Cinematic('CupIntro4', 'Cup Intro – Part 4', [217]),
        new Cinematic('GameOver', 'Game Over', [91]),
        new Cinematic('Ending', 'Ending', [177]),
        new Cinematic('Scene170', 'Scene 170', [179]),
        'Menu Backdrops',
        new Cinematic('Carousel', 'Menu Carousel', [4]),
        'Post-Race Results',
        ...(
            [
                ['Win', 171, 96],
                ['Loss', 84, 80],
                ['Neutral', 5, 64],
            ] as const
        ).map(([name, resource, rate]) => ({
            id: `Result${name}`,
            name,
            async createScene(device: GfxDevice, context: SceneContext) {
                const fetch = (file: string) =>
                    context.dataFetcher.fetchData(`${pathBase}/xg2pc/${file}`);
                const [
                    files,
                    lights,
                    motion,
                    background,
                    plane,
                    wheelFrames,
                    font,
                    pak,
                    buttons,
                    messages,
                    badges,
                    columns,
                ] = await Promise.all([
                    Promise.all(riders.map((rider) => fetch(`${rider.toLowerCase()}.cmp`))),
                    fetch('result-lights.bin'),
                    fetch(resource === 5 ? 'motion-5.bin' : `result-${resource}.bin`),
                    fetch('menu-4.bin'),
                    fetch('two-color.bin'),
                    Promise.all(
                        (name === 'Loss' ? [3] : [3, 4]).map((frame) =>
                            fetch(`result-wheel-${frame}.bin`),
                        ),
                    ),
                    fetch('font.bin'),
                    fetch('sprite-110.bin'),
                    fetch('sprite-105.bin'),
                    fetch('result-notices.json'),
                    fetch('sprite-102.bin'),
                    fetch('result-columns.json'),
                ]);
                const unpack = (file: ArrayBufferSlice) =>
                    decompress(file.createDataView(4), file.createDataView().getUint32(0));
                const clip = new RiderClip(resource === 5 ? motion : unpack(motion));
                const renderer = new ExtremeGRenderer(device, null, XG1);
                const notice = new ResultNotice(
                    renderer.renderHelper.renderCache,
                    renderer.textureHolder,
                    font,
                    unpack(pak),
                    unpack(buttons),
                    JSON.parse(new TextDecoder().decode(messages.createTypedArray(Uint8Array))),
                    name,
                );
                const times = new ResultTimes(
                    renderer.renderHelper.renderCache,
                    renderer.textureHolder,
                    font,
                    unpack(badges),
                    JSON.parse(new TextDecoder().decode(columns.createTypedArray(Uint8Array))),
                    name,
                );
                renderer.postRace = new PostRaceRiders(
                    renderer.renderHelper.renderCache,
                    renderer.textureHolder,
                    files,
                    lights,
                    clip,
                    rate,
                    new SceneAnimation(
                        decompress(
                            background.createDataView(4),
                            background.createDataView().getUint32(0, true),
                        ),
                    ),
                    wheelFrames,
                    font,
                    notice,
                    times,
                );
                renderer.addParticles(plane, 'twoColor');
                await renderer.loadCinematicSky([renderer.postRace.backdrop], fetch);
                return renderer;
            },
        })),
        'Additional PC Archive Sequences',
        ...[10, 77, 78, 79, 80, 81, 99, 100, 102].map(
            (id) => new Cinematic(`Archive${id}`, `Archive Sequence ${id}`, [id]),
        ),
    ],
};
