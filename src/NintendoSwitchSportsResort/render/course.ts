import type {
    Course,
    Disposable,
    FetchAsset,
    ModelBatch,
    Own,
    Params,
    Period,
    Placement,
    Progress,
    Shader,
} from './types.js';
import type { GfxDevice, GfxTexture } from '../../gfx/platform/GfxPlatform.js';
import type { Layer } from '../../ui.js';
import type { ReadonlyMat4 } from 'gl-matrix';
import { ResortRenderer } from './gfx/device.js';
import { spectators } from './spectators.js';
import { levelFor, meshLevels } from './lod.js';
import { addCourseEffects } from './effects.js';
import { modelWindPower, turfBlades, turfPaint } from './golf/turf.js';
import { courseInstanceCulling } from './instance-culling.js';
import { cloudProjection, setDaylight, shadeSurface } from './lighting.js';
import { applyMaterialOcclusion } from './material-occlusion.js';
import { cloudTextures, cloudWeather, courseSky } from './sky.js';
import { golfEnvironment, golfLightUniforms, golfScenarios } from './golf/scenarios.js';
import { courseHaze } from './atmosphere.js';
import { createCourseProbe } from './reflections.js';
import { makeBloom } from './bloom.js';
import { flightSunFlare } from './flight/flare.js';
import { animationPaths } from './animation-paths.js';
import {
    flightAnimalIdle,
    flightSpotReaction,
    flightVehicleBones,
    guidePath,
    makeRig,
    placementMatrix,
    skinGeometry,
} from './animation.js';
import {
    AdditiveBlending,
    BackSide,
    Box3,
    BufferAttribute,
    BufferGeometry,
    ClampToEdgeWrapping,
    Color,
    CompressedTexture,
    DataTexture,
    DirectionalLight,
    DoubleSide,
    Euler,
    Float32BufferAttribute,
    Fog,
    FogExp2,
    FrontSide,
    Group,
    HemisphereLight,
    InstancedBufferAttribute,
    InstancedMesh,
    Material,
    MathUtils,
    Matrix4,
    Mesh,
    MeshStandardMaterial,
    NoColorSpace,
    NormalBlending,
    Object3D,
    PerspectiveCamera,
    Quaternion,
    Raycaster,
    RepeatWrapping,
    SRGBColorSpace,
    Scene,
    SkinnedMesh,
    Sphere,
    Texture,
    Vector2,
    Vector3,
    Vector4,
    VideoTexture,
} from './gfx/model.js';
import { islandSeaSource, oceanGeometry, reflectionCube, waterMaterial } from './water.js';
import { courseClip, courseClipping, courseViewport, updateCourseProjection } from './camera.js';
import { courseShadows } from './shadows.js';
import { loadHalfIrradiance, loadIrradiance } from './lightmap.js';
import { greenAxes } from './golf/green.js';
import {
    applyDistanceExposure,
    applyFirefly,
    applyFlightBlend,
    applyFlightSection,
    applyScrollPattern,
    bindFlightChannels,
    materialTexture,
    terrainMaterialKey,
    wetVertexAttribute,
} from './flight/material.js';
import { preloadFlight, readFlightCatalog } from './flight/preload.js';
import { flightSkinBounds, flightTransparentSort, flightWorld, setupFlightCamera } from './flight/world.js';
import { islandCache, islandMoveSpeed, islandScenarios, layerOrder, scenarioCache } from './flight/scenarios.js';
import { flightTextures } from './flight/textures.js';
import { flightPeople, golfPeople } from './people.js';
import { fadeGeometry } from './flight/lod.js';
import { flightSunDepth } from './flight/shadows.js';
import { flightIrradiance } from './flight/probes.js';
import { flightLocalLights } from './flight/lights.js';
import { flightFogNoise, flightVolumes, islandTerrain } from './flight/surface.js';

export interface LoadedView extends CourseView {
    resume(): void;
}

export type Frame = Parameters<CourseView['draw']>;

interface Viewport {
    width: number;
    height: number;
}

export interface CourseView {
    readonly frame: GfxTexture | null;
    readonly initialMatrix: ReadonlyMat4;
    readonly fovY: number;
    readonly moveSpeed: number;
    readonly layers: Layer[];
    setScenario?(period: Period, onProgress: Progress): Promise<boolean>;
    setWireframe(enabled: boolean): void;
    setAnimationPaths(colors: Record<string, number>): void;
    setPhysics(name: 'collision' | 'sensors', enabled: boolean): Promise<void>;
    draw(
        worldMatrix: ArrayLike<number>,
        fovY: number,
        width: number,
        height: number,
        time: number,
        deltaTime: number,
        projection?: ArrayLike<number>
    ): void;
}

const highQuality = {
    renderScale: 1,
    reflectionScale: 1,
    samples: 2,
    shadows: [1, 1, 1],
    shadowInterval: [0, 0, 0],
    lodScale: 1,
    maxFps: 0,
};
const flyoverShadows = { ...highQuality, shadowInterval: [0, 1 / 30, 1 / 12] };
const wind = Object.freeze({ speed: 0, angle: 0 });

function courseReader(fetchAsset: FetchAsset, signal: AbortSignal) {
    return async function read(path: string, type = 'json') {
        signal.throwIfAborted();
        const data = await fetchAsset(path);
        signal.throwIfAborted();
        if (type === 'arrayBuffer') return data;
        if (type === 'gzipJson')
            return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'))).json();
        return JSON.parse(new TextDecoder().decode(data));
    };
}

export async function loadCourse(
    device: GfxDevice,
    id: string,
    fetchAsset: FetchAsset,
    signal: AbortSignal,
    report: Progress = () => {},
    viewport?: Viewport
): Promise<CourseView> {
    const renderer = new ResortRenderer(device);
    signal.addEventListener('abort', () => renderer.dispose(), { once: true });
    if (id !== 'wuhu') return buildCourse(renderer, id, fetchAsset, signal, report, viewport);
    const base = await readFlightCatalog(courseReader(fetchAsset, signal));
    signal.throwIfAborted();
    const shared: ReturnType<typeof islandCache> & Params = islandCache(signal);
    renderer.transparentSort = flightTransparentSort;
    const bloom = (shared.bloom = makeBloom(renderer, true));
    const read = (shared.read = courseReader((path: string) => shared.packs?.read(path) ?? fetchAsset(path), signal));
    shared.prepare = (progress: Progress) =>
        shared.once('common', async () => {
            if (base.packs) shared.packs = await preloadFlight(renderer, base.packs, fetchAsset, signal, progress);
            const path = base.bindings.vertexBuffer;
            const [catalog, vertexBytes] = await Promise.all([
                read('assets/flight/texture-catalog.json'),
                path &&
                    read('assets/flight/' + path, 'arrayBuffer').then(bytes =>
                        new Response(
                            new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
                        ).arrayBuffer()
                    ),
            ]);
            const maps = await flightTextures(renderer, read, shared.own, catalog, signal, shared.packs?.tiers);
            return { catalog, vertexBytes, maps };
        });
    const view = islandScenarios(base, signal, report, (period, active, progress, getFrame) =>
        buildCourse(renderer, id, fetchAsset, active, progress, viewport, period, base, shared, getFrame)
    );
    signal.addEventListener(
        'abort',
        () => {
            shared.packs = null;
            bloom.dispose();
        },
        { once: true }
    );
    return view;
}

async function buildCourse(
    renderer: ResortRenderer,
    id: string,
    fetchAsset: FetchAsset,
    signal: AbortSignal,
    report: Progress,
    viewport: Viewport | undefined,
    period: Period | null = null,
    base?: Params,
    shared?: Params,
    getFrame: () => Frame | undefined = () => undefined
): Promise<LoadedView> {
    const flight = period !== null && shared !== undefined;
    const resources = new Set<Disposable>(),
        layers = new Map();
    const own: Own = resource => {
        if (signal.aborted) resource.dispose();
        else resources.add(resource);
        return resource;
    };
    const activeLayers = new Map();
    const wireLayers = ['Terrain', 'Scenery', 'Spectators', 'Water'];
    let wireframe = false,
        physics: Promise<(name: string, enabled: boolean) => boolean> | null = null,
        showPhysics = false,
        paths: Params;
    const pendingShadows = new Set<Material>();
    let flightSky: ((material: Material) => void) | undefined, flightProbe: Texture | undefined;
    function layerMaterial(name: string, material: Material) {
        if (!layers.has(name)) layers.set(name, new Set());
        layers.get(name).add(material);
        material.visible = activeLayers.get(name) ?? true;
        if (wireframe && wireLayers.includes(name)) material.wireframe = true;
        if (flight) pendingShadows.add(material);
    }
    const ownLayer =
        (name: string): Own =>
        resource => {
            if (resource instanceof Material) layerMaterial(name, resource);
            return own(resource);
        };
    let preloaded: Params;
    const read = courseReader(
        (path: string) => preloaded?.read(path) ?? shared?.packs?.read(path) ?? fetchAsset(path),
        signal
    );
    async function loadImage(path: string) {
        const bytes = await read(path, 'arrayBuffer');
        const image = await createImageBitmap(new Blob([bytes]), {
            colorSpaceConversion: 'none',
            premultiplyAlpha: 'none',
        });
        own({ dispose: () => image.close() });
        signal.throwIfAborted();
        return image;
    }
    async function loadTexture(path: string) {
        const image = await loadImage(path);
        const texture = new Texture(image);
        texture.needsUpdate = true;
        return texture;
    }
    signal.throwIfAborted();
    const islandCatalog = flight ? readFlightCatalog(read, period, base) : null;
    const [level, textureCatalog, lodSettings, golf, cloudFields, bladeBuffer] = await Promise.all([
        islandCatalog ?? read('assets/courses/' + id + '.json.gz', 'gzipJson'),
        flight ? null : read('assets/textures.json'),
        flight ? null : read('assets/lods.json'),
        flight ? null : read('assets/golf.json'),
        islandCatalog && shared
            ? islandCatalog.then(({ weatherFile }) =>
                  shared.once(weatherFile, async () => {
                      const fields = await Promise.all(
                          [
                              'assets/cloud-low.bin',
                              'assets/cloud-high.bin',
                              weatherFile,
                              'assets/cloud-coverage.bin',
                          ].map(path => shared.read(path, 'arrayBuffer'))
                      );
                      return cloudTextures(fields).map(shared.own);
                  })
              )
            : Promise.all(
                  ['low', 'high', 'weather', 'coverage'].map(n => read('assets/cloud-' + n + '.bin', 'arrayBuffer'))
              ).then(cloudTextures),
        flight ? null : read('assets/turf-mesh.bin', 'arrayBuffer'),
    ]);
    signal.throwIfAborted();
    const course: Course = flight ? level.course : level;
    const textureList: Record<string, Params> = {};
    const size = renderer.viewport;
    const bladeAtlas = flight ? { texture: null, update() {} } : turfBlades(renderer, bladeBuffer);
    const scene = new Scene(),
        camera = new PerspectiveCamera(60, 1, courseClip.near, courseClip.far);
    scene.matrixWorldAutoUpdate = false;
    if (flight) scene.matrixAutoUpdate = false;
    scene.fog = new FogExp2(0xc9e4ed, 0.00075);
    const ambient = new HemisphereLight();
    scene.add(ambient);
    const sun = new DirectionalLight(0xfff5dc, 1.15);
    sun.position.set(-120, 260, 90);
    scene.add(sun);
    ambient.layers.enable(1);
    ambient.layers.enable(2);
    const configureShadows = courseShadows(scene, sun);
    const bloom = shared?.bloom ?? makeBloom(renderer);
    if (flight) for (const light of scene.children) if (light instanceof DirectionalLight) own(light.shadow);
    signal.addEventListener(
        'abort',
        () => {
            for (const resource of resources) resource.dispose();
            resources.clear();
            if (shared) return;
            bloom.dispose();
        },
        { once: true }
    );
    const waterTime = { value: 0 },
        next = new Group(),
        maps = new Map();
    if (flight) next.matrixAutoUpdate = false;
    let tee,
        green,
        teeHeading = null,
        prepareProbe: (() => void) | null = null,
        refreshProbe: (() => void) | null = null,
        nativeProjection: ArrayLike<number> | undefined;
    const updateProjection = () => updateCourseProjection(camera, nativeProjection);
    const flightBounds = flight ? level.models : null;
    report(0.04);
    let flightMaps!: Awaited<ReturnType<typeof flightTextures>>, vertexBytes!: ArrayBuffer;
    if (flight) {
        const [common, packs] = await Promise.all([
            shared.prepare((part: number) => report(0.04 + 0.46 * part)),
            level.packs && preloadFlight(renderer, level.packs, fetchAsset, signal, () => {}, period),
        ]);
        signal.throwIfAborted();
        preloaded = packs;
        vertexBytes = common.vertexBytes;
        for (const [name, info] of Object.entries<Params>(common.catalog))
            if (!info.period || info.period === period) textureList[name] = info;
        flightMaps = await flightTextures(renderer, read, own, textureList, signal, preloaded?.tiers, common.maps);
        report(0.53);
    }
    const textures = new Set<string>(flight ? Object.keys(textureList) : textureCatalog);
    const bindings = flight ? level.bindings : {};
    const terrainMaterials = new Map(),
        terrainOwners = new WeakMap();
    const release = (resource: Disposable) => {
        const shared = terrainOwners.get(resource);
        if (shared) {
            if (--shared.owners > 0) return;
            terrainOwners.delete(resource);
            terrainMaterials.delete(shared.key);
        }
        if (resource instanceof Material) {
            pendingShadows.delete(resource);
            for (const group of layers.values()) group.delete(resource);
        }
        resources.delete(resource);
        resource.dispose();
    };
    const island = flight
        ? flightWorld(
              course,
              flightBounds,
              flightMaps,
              camera,
              next,
              own,
              layerMaterial,
              release,
              signal,
              bindings,
              shared
          )
        : null;
    const applyLocalLights = flight ? flightLocalLights(level, own) : null;
    const localEnvironments = new Map<string, Texture>(
        await Promise.all(
            (course.environmentCubes ?? []).map(async (name: string) => {
                if (!shared) throw new Error('Missing island environment cache');
                const path = 'assets/flight/' + name + '.bin.gz';
                return [
                    name,
                    await shared.once(path, async () => {
                        const bytes = await shared.read(path, 'arrayBuffer');
                        const data = await new Response(
                            new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
                        ).arrayBuffer();
                        return shared.own(reflectionCube(data));
                    }),
                ];
            })
        )
    );
    function skyAssets({ lighting, sunFlare }: Params, time: Period | null) {
        async function skyTexture(name: string) {
            const texture = own(await loadTexture('assets/flight/' + time + '/' + name + '.webp'));
            if (name === 'stars') texture.flipY = false;
            return texture;
        }
        return Promise.all([
            sunFlare &&
                renderer.extensions.has('EXT_color_buffer_float') &&
                flightSunFlare(sunFlare, lighting, bloom.surface, loadTexture, own),
            time && lighting.disc && skyTexture('disc'),
            time && lighting.StarIsEnable && skyTexture('stars'),
        ]);
    }
    const [applyProbe, applySun, fogNoise, [initialFlare, disc, stars]] = await Promise.all([
        course.irradianceProbes &&
            read('assets/flight/' + course.irradianceProbes, 'arrayBuffer').then(bytes => flightIrradiance(bytes, own)),
        course.staticSunDepth &&
            Promise.all([
                read('assets/flight/' + course.staticSunDepth, 'arrayBuffer'),
                course.seaSunMask && read('assets/flight/' + course.seaSunMask, 'arrayBuffer'),
            ]).then(([depth, seaMask]) => flightSunDepth(depth, own, course.lighting.StaticShadowBias, seaMask)),
        course.fogNoise &&
            shared &&
            shared.once(course.fogNoise, () =>
                shared
                    .read('assets/flight/' + course.fogNoise, 'arrayBuffer')
                    .then((bytes: ArrayBuffer) => flightFogNoise(bytes, shared.own))
            ),
        skyAssets(course, period),
    ]);
    const volumes = flight ? flightVolumes(course, fogNoise) : null;
    function illuminateActor(material: Material, binding: Params) {
        applySun?.(material);
        applyProbe?.(material);
        if (material.isMeshStandardMaterial) {
            applyLocalLights?.(material);
            applyFlightSection(material, course.lighting.sectionLights?.[binding?.lightSection]);
            volumes?.apply(material);
        }
    }
    if (flight) {
        const frame = getFrame();
        if (frame) {
            const [matrix, fov, width, height] = frame;
            camera.matrix.fromArray(matrix).decompose(camera.position, camera.quaternion, camera.scale);
            camera.fov = MathUtils.radToDeg(fov);
            camera.aspect = width / height;
        } else {
            setupFlightCamera(camera, course);
            camera.aspect = 16 / 9;
        }
        camera.updateProjectionMatrix();
        camera.updateMatrixWorld();
    }
    const motions: ((time: number, deltaTime: number) => void)[] = [],
        metals: Params[] = [],
        cloudOffset = { value: new Vector2(), projector: flight ? cloudProjection(course.lighting) : null };
    let courseWater = false,
        translucentMeshes = false;
    const scroll = course.lighting.ProjShadowScrollAnim,
        cloudStep = new Vector2();
    let previousFrame: number | null = null;
    motions.push((t: number) => {
        cloudStep.set(scroll.X, scroll.Y);
        if (flight && cloudOffset.projector) {
            if (course.lighting.ProjShadowIsSyncModelWindDir) {
                const angle = MathUtils.degToRad(course.lighting.ModelWindDir);
                const speed = cloudStep.length() * (course.lighting.ModelWindIntensity ?? 0.4);
                cloudStep.set(Math.sin(angle) * speed, Math.cos(angle) * speed);
            }
            cloudOffset.value.copy(cloudStep).multiplyScalar(t);
            return;
        }
        if (course.lighting.ProjShadowIsSyncModelWindDir) {
            const speed = cloudStep.length();
            const angle = flight ? MathUtils.degToRad(course.lighting.ModelWindDir) : wind.angle;
            cloudStep.set(speed * Math.sin(angle), -speed * Math.cos(angle));
        }
        if (previousFrame !== null && t < previousFrame) cloudOffset.value.set(0, 0);
        cloudOffset.value.addScaledVector(cloudStep, Math.max(0, Math.min(0.1, t - (previousFrame ?? t))) * 0.12);
        previousFrame = t;
    });
    const paint = turfPaint(renderer, own),
        readGreen = { value: 0 },
        puttingAxes = { value: new Vector4(0, 0, 0, 0) },
        turfWind = { value: new Vector3() };
    const sea = course.lighting.sea;
    const seabed = flight
        ? (course.lighting.GeneralTexResName00 ?? sea?.UnderSeaTexturePath)
        : sea?.UnderSeaTexturePath;
    const seaName = (path: string) =>
        path
            .split('/')
            .pop()!
            .replace(/\.ftxb$/, '');
    const modelWindAngle = flight ? MathUtils.degToRad(course.lighting.ModelWindDir) : wind.angle;
    turfWind.value.set(
        Math.sin(modelWindAngle),
        -Math.cos(modelWindAngle),
        flight ? (course.lighting.ModelWindIntensity ?? 1) : modelWindPower(wind.speed, golf.modelWindCurve)
    );
    let fieldVideo: VideoTexture, firstVideoFrame;
    function billboard() {
        if (fieldVideo) return fieldVideo;
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.preload = 'auto';
        let index = 0,
            sourceURL: string;
        const play = () => video.play().catch(() => {});
        const advance = async () => {
            const path = 'assets/movies/' + golf.movies[index];
            index = (index + 1) % golf.movies.length;
            const data = await read(path, 'arrayBuffer');
            signal.throwIfAborted();
            if (sourceURL) URL.revokeObjectURL(sourceURL);
            sourceURL = URL.createObjectURL(new Blob([data], { type: 'video/webm' }));
            video.src = sourceURL;
            play();
        };
        const nextMovie = () =>
            advance().catch(() => {
                if (!signal.aborted) video.dispatchEvent(new Event('error'));
            });
        video.addEventListener('ended', nextMovie);
        document.addEventListener('pointerdown', play);
        firstVideoFrame = new Promise((resolve, reject) => {
            video.addEventListener('loadeddata', resolve, { once: true, signal });
            video.addEventListener('error', () => reject(Error('Could not decode the course billboard')), {
                once: true,
                signal,
            });
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        firstVideoFrame.catch(() => {});
        own({
            dispose() {
                document.removeEventListener('pointerdown', play);
                video.removeEventListener('ended', nextMovie);
                video.pause();
                video.removeAttribute('src');
                video.load();
                if (sourceURL) URL.revokeObjectURL(sourceURL);
            },
        });
        fieldVideo = own(new VideoTexture(video));
        fieldVideo.flipY = false;
        fieldVideo.colorSpace = SRGBColorSpace;
        nextMovie();
        return fieldVideo;
    }
    const cups = new Map(),
        cupGeometry: [BufferAttribute, Matrix4][] = [];
    let pin: Object3D | undefined;
    const singleTeeGroup = new Group();
    next.add(singleTeeGroup);
    const singleTeeActors = new Set(course.singleTeeActors);
    const attachments = new Map(),
        carriers = new Map();
    const placementParent = (hash: string) =>
        attachments.get(hash) ?? (singleTeeActors.has(hash) ? singleTeeGroup : next);
    const groundMeshes: Mesh[] = [],
        groundDistance = { value: 7 },
        groundRay = new Raycaster();
    const probePosition = new Vector3(Infinity, Infinity, Infinity);
    let nextProbe = 0;
    groundRay.ray.direction.set(0, -1, 0);
    groundRay.far = 7;
    motions.push((t: number) => {
        if (t < nextProbe || probePosition.distanceToSquared(camera.position) < 0.01) return;
        nextProbe = t + 0.12;
        probePosition.copy(camera.position);
        groundRay.ray.origin.copy(camera.position);
        groundDistance.value = groundRay.intersectObjects(groundMeshes)[0]?.distance ?? 7;
    });
    let bake: Params | null = null,
        environment: Texture;
    let teeBox = new Box3(),
        greenBox = new Box3(),
        ground = new Box3();
    function texture(name: string) {
        if (flight) {
            if (!maps.has(name)) maps.set(name, flightMaps.get(name));
            return maps.get(name);
        }
        if (!maps.has(name)) {
            if (name.startsWith('RBake_') && name.includes('_d1_')) {
                const compressed = renderer.extensions.has('EXT_texture_compression_bptc');
                const tex = own(compressed ? new CompressedTexture() : new DataTexture());
                maps.set(name, tex);
                const url = 'assets/textures/' + name + (compressed ? '.bc6' : '.rgb16.gz');
                tex.userData.ready = read(url, 'arrayBuffer').then(buffer =>
                    compressed ? loadIrradiance(tex, buffer) : loadHalfIrradiance(tex, buffer)
                );
                tex.userData.ready.catch(() => {});
                return tex;
            }
            const tex = own(new Texture());
            tex.userData.ready = loadImage('assets/textures/' + name + '.webp').then(image => {
                tex.image = image;
                tex.needsUpdate = true;
            });
            tex.userData.ready.catch(() => {});
            tex.wrapS = tex.wrapT = RepeatWrapping;
            tex.colorSpace = /_(Alb|Emm)\d*$/.test(name) ? SRGBColorSpace : NoColorSpace;
            tex.flipY = false;
            tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
            maps.set(name, tex);
        }
        return maps.get(name);
    }
    const batches: ModelBatch[] = [],
        transportEffects = [],
        guides = new Map(Object.entries<Params>(course.paths ?? {}).map(([id, path]) => [id, guidePath(path)])),
        movingRigs: Params[] = [],
        instanceCulling = courseInstanceCulling();
    if (flight) {
        const path = 'assets/flight/' + (course.bakeFile ?? 'bake.json');
        const layout = await shared.once(path, () => shared.read(path));
        bake = course.bakeAtlases ? { ...layout, atlases: course.bakeAtlases } : layout;
    }
    const pairedHashes = new Set(
        Object.entries<Params>(course.farPlacements ?? {}).flatMap(([far, p]) => [far, p.near])
    );
    for (const [model, placements] of Object.entries(course.objects)) {
        const fixed = new Map();
        for (const placement of placements) {
            const hash = placement[3] ?? '',
                kind = placement[6] ?? '',
                parent = placementParent(hash);
            const route = course.transportRoutes?.[hash];
            if (!route) {
                const patch = flight && course.rules[kind]?.flowerTile != null ? '/' + hash.split('/')[0] : '';
                const key = flight
                    ? (pairedHashes.has(hash) ? hash : kind + patch) +
                      '/' +
                      (placement[7] ?? '') +
                      '/' +
                      Object.values<number[]>(bake!.rects[hash] ?? {})
                          .map(r => [r[4], r[9] ?? r[4]].join('/'))
                          .join(',')
                    : parent;
                if (!fixed.has(key)) fixed.set(key, [parent, []]);
                fixed.get(key)[1].push(placement);
                continue;
            }
            const carrier = new Group();
            carrier.name = model;
            const follow = guides.get(route.path)!.follow(carrier, route, kind);
            follow(0);
            parent.add(carrier);
            carriers.set(hash, carrier);
            if (route.effect) transportEffects.push({ event: route.effect, parent: carrier });
            let start;
            motions.push((t: number) => {
                start ??= t;
                follow(t - start);
            });
            const moving: Placement = [...placement];
            moving[0] = [0, 0, 0];
            moving[1] = [0, 0, 0];
            batches.push([model, [moving], carrier]);
        }
        for (const [parent, instances] of fixed.values()) batches.push([model, instances, parent]);
    }
    if (flight) {
        for (const [model, placements, parent] of batches) island!.build(model, placements, parent);
        for (const person of course.spectators) {
            const carrier = carriers.get(person.parent);
            if (!carrier || !person.attachPosition) continue;
            const frame = new Group();
            frame.matrixAutoUpdate = false;
            frame.matrix
                .compose(
                    new Vector3(...person.attachPosition),
                    new Quaternion().setFromEuler(
                        new Euler(...(person.attachRotation as [number, number, number]), 'ZYX')
                    ),
                    new Vector3(1, 1, 1)
                )
                .invert();
            carrier.add(frame);
            attachments.set(person.hash, frame);
        }
    }
    const ownResource = own;
    const spotGroups = new Map();
    async function addModel([model, placements, parent, cell]: ModelBatch, packed?: Params) {
        const flight = !!cell && !!packed && !!island;
        const own: Own = cell
            ? resource => {
                  cell.resources.add(resource);
                  return ownResource(resource);
              }
            : ownResource;
        const url = 'assets/' + model;
        const [meshes, buffer] = flight
            ? [packed.meshes, packed.buffer]
            : await Promise.all([read(url + '.json', 'json'), read(url + '.bin', 'arrayBuffer')]);
        if (signal.aborted) return;
        const matrices = placements.map(placementMatrix);
        const rigs = [];
        const distantPair = course.distantPairs?.find((p: Params) => p.near === model || p.far === model);
        const distanceMeshes: Params[] = [];
        if (meshes.some((m: Params) => m.skin >= 0)) {
            const rig = flight
                ? packed.rig
                : meshes[0].rigEncoding === 'gzip'
                  ? await read(url + '.rig.json.gz', 'gzipJson')
                  : await read(url + '.rig.json', 'json');
            const effectTable = flight ? await effects : null;
            if (signal.aborted) return;
            for (const [i, matrix] of matrices.entries()) {
                const [, , , hash, clip, , kind] = placements[i];
                const phase = hash && cell?.items[i].rule.ambientPhase ? Number(BigInt(hash) & 65535n) / 65536 : 0;
                const actor = makeRig(rig, matrix, own, id, clip, wind, model === 'Obj_Glf_Pin', phase);
                if (!flight && model !== 'Obj_Glf_Pin') movingRigs.push({ model, matrix, rig, actor });
                rigs.push(actor);
                parent.add(actor.root);
                if (flight) actor.flightParts = island.rig(actor.root, cell, i);
                const source = kind && effectTable?.actors?.[kind];
                if (cell && source && hash) {
                    const reaction = flightSpotReaction(source, hash, rig, actor, camera, spotGroups);
                    const tickEffects = addCourseEffects(
                        effectTable,
                        reaction.locators,
                        actor.root,
                        texture,
                        resource => {
                            if (resource instanceof Material) layerMaterial('Particles', resource);
                            return own(resource);
                        },
                        waterTime,
                        renderer.extensions.has('EXT_color_buffer_float') ? bloom.surface : null,
                        camera,
                        wind,
                        groundDistance,
                        course.lighting,
                        lightDirection,
                        flightMaps.mark
                    );
                    cell.rigMotion.push((time: number) => {
                        if (!actor.root.visible && !source.groups) return;
                        reaction.update(time);
                        if (!actor.root.visible) return;
                        tickEffects(time);
                    });
                    continue;
                }
                const choices = cell?.items[i].rule.ambientClips;
                if (choices?.length && cell && typeof clip === 'string') {
                    const animate = flightAnimalIdle(rig, actor, choices, clip, phase);
                    cell.rigMotion.push((time: number) => {
                        if (actor.root.visible) animate(time);
                    });
                    continue;
                }
                const hideStrong = placements[i][5];
                const syncToRider = !flight && typeof clip === 'string' && clip.startsWith('GolfCourse');
                (flight ? cell.rigMotion : motions).push((t: number) => {
                    if (hideStrong) actor.root.visible = wind.speed < 10;
                    if (actor.root.visible) actor.update(t, syncToRider);
                });
                if (model === 'Obj_Glf_Pin') pin = actor.root;
            }
        }
        const baseTexture = texture;
        for (const m of meshes) {
            if (
                m.shader.proximityBarrier ||
                m.shader.face === 'none' ||
                (m.shader.shadowOnly && m.shader.shadow !== '1')
            )
                continue;
            if (/Water_Capture/i.test(m.material) || /^Map(?:OB|Water|Sea|Pond)/i.test(m.material)) continue;
            const bindingId = bindings.models?.[model]?.[m.material];
            const binding = bindings.materials?.[bindingId];
            const texture = materialTexture(baseTexture, m, bindings, binding);
            const tile = cell?.items[0].rule.flowerTile;
            const g = new BufferGeometry();
            if (!flight || rigs.length || m.shader.turfPaint) own(g);
            let offset = m.offset;
            g.setAttribute('position', new BufferAttribute(new Float32Array(buffer, offset, m.vertices * 3), 3));
            offset += m.vertices * 12;
            g.setIndex(new BufferAttribute(new Uint32Array(buffer, offset, m.indices), 1));
            if (m.uv)
                g.setAttribute(
                    'uv',
                    new BufferAttribute(new Float32Array(buffer, offset + m.indices * 4, m.vertices * 2), 2)
                );
            if (m.normals >= 0)
                g.setAttribute('normal', new BufferAttribute(new Float32Array(buffer, m.normals, m.vertices * 3), 3));
            else g.computeVertexNormals();
            if (tile != null && cell) {
                const rule = cell.items[0].rule,
                    [scale, height] = placements[0][2];
                const bend = rule.flowerBend ?? 0,
                    ratio = scale / height;
                const dz = Math.cos(bend),
                    dy = Math.sin(bend) * ratio;
                const center = 1 - (rule.flowerDent ?? 0) * ratio;
                g.setAttribute(
                    'position',
                    new Float32BufferAttribute(
                        [-1, 1 - dy, -dz, 1, 1 - dy, -dz, -1, 1 + dy, dz, 1, 1 + dy, dz, 0, center, 0],
                        3
                    )
                );
                g.setAttribute('uv', new Float32BufferAttribute([0, 1, 1, 1, 0, 0, 1, 0, 0.5, 0.5], 2));
                g.setIndex([0, 2, 4, 2, 3, 4, 3, 1, 4, 1, 0, 4]);
                g.deleteAttribute('normal');
                g.computeVertexNormals();
            }
            if (flight && !rigs.length && tile == null) {
                if (!m.bounds) {
                    g.computeBoundingBox();
                    m.bounds = g.boundingBox;
                } else g.boundingBox = m.bounds;
            } else g.computeBoundingBox();
            const staticBounds =
                flight &&
                !cell.moving &&
                !rigs.length &&
                matrices.length === 1 &&
                !course.windmills[model] &&
                !m.shader.turfWind?.wave &&
                tile == null
                    ? g.boundingBox!.clone().applyMatrix4(matrices[0])
                    : null;
            if (flight && island && !m.shader.shadowOnly) island.textureBounds(cell, m, g);

            if (id === 'island' && model.includes('GroundSet')) {
                const box = g.boundingBox!.clone().applyMatrix4(matrices[0]);
                ground.union(box);
                if (/teeing/i.test(m.name)) teeBox.union(box);
            }
            if (model === 'Fld_Glf_Course' + id) {
                ground.union(g.boundingBox!);
                if (/teeing/i.test(m.name)) teeBox.union(g.boundingBox!);
                if (/holecup/i.test(m.name)) {
                    greenBox.union(g.boundingBox!);
                    for (const matrix of matrices) cupGeometry.push([g.attributes.position, matrix]);
                }
            }
            const sparkle = binding?.sparkle;
            if (vertexBytes && tile == null)
                bindFlightChannels(
                    g,
                    bindings.vertices?.[model]?.[m.name],
                    buffer,
                    vertexBytes,
                    m.vertices,
                    !!m.shader.normal
                );
            const fixedColor = sparkle ? [0, 0, 0] : m.shader.fallingWater ? null : m.shader.albedoConstant;
            const albedo = !sparkle && !m.shader.fallingWater && binding?.albedo;
            const ref = albedo
                ? (albedo.map ?? null)
                : fixedColor
                  ? null
                  : textures.has(m.shader.albedo)
                    ? m.shader.albedo
                    : m.refs.find((x: string) => textures.has(x) && x.includes('_Alb'));
            const water = !!m.shader.waterSurface && !m.shader.fallingWater;

            const colorValue = albedo ? albedo.color : fixedColor;
            const color = colorValue ? new Color(...colorValue.slice(0, 3)) : 0xffffff;
            if (m.shader.turfPaint && ref) {
                if (flight) cell.persistent = true;
                paint.add(g, matrices, texture(ref), m.shader.alpha);
                continue;
            }
            const normal = m.shader?.normal;
            const emission = binding?.emission;
            const unlit = m.shader.nightEmission && !course.lighting.AdHocNightFactor;
            const emissive =
                flight && (unlit || (binding?.caustics && binding.caustics.color === m.shader.emission))
                    ? null
                    : (sparkle?.texture ?? (emission ? emission.map : m.shader.emission));
            const tint = !unlit && (sparkle?.color ?? emission?.color);
            const rough = binding?.terrainSurface && textures.has(m.shader.secondAlbedo) ? null : m.shader?.rough;
            const metalMap = textures.has(m.shader.metal) ? texture(m.shader.metal) : null;
            const mode = m.shader.mode,
                blend = mode === 'translucent' || (mode === 'custom' && !m.shader.turfBase);
            const alphaRef = sparkle ? null : (binding?.alpha ?? m.shader.alphaMap);
            const opacityMask = textures.has(alphaRef) ? texture(alphaRef) : null;
            let bakeScale: [number, number] | undefined;
            let material = own(
                water
                    ? waterMaterial(
                          waterTime,
                          renderer.extensions.has('EXT_color_buffer_float') ? bloom.terrain : null,
                          m.shader,
                          environment,
                          course.lighting,
                          m.shader.fog ? haze : null,
                          flight,
                          golfLight
                      )
                    : new MeshStandardMaterial({
                          color,
                          map: ref ? texture(ref, '_a0') : null,
                          normalMap: textures.has(normal) && m.uv ? texture(normal, '_n0') : null,
                          emissive: tint
                              ? new Color(...tint.slice(0, 3))
                              : binding?.scrollPattern || textures.has(emissive)
                                ? 0xffffff
                                : 0,
                          emissiveMap: textures.has(emissive) ? texture(emissive) : null,
                          emissiveIntensity: m.shader?.glow ?? 1,
                          roughnessMap: textures.has(rough) ? texture(rough, '_r0') : null,
                          roughness: m.shader.roughConstant ?? 1,
                          metalnessMap: metalMap,
                          metalness: metalMap ? 1 : (m.shader.metalConstant ?? 0),
                          opacity: m.shader.opacity ?? 1,
                          side:
                              m.shader.face === 'front' ? FrontSide : m.shader.face === 'back' ? BackSide : DoubleSide,
                          transparent: blend,
                          blending:
                              blend && m.shader.rgbSrc === 'src_alpha' && m.shader.rgbDst === 'one'
                                  ? AdditiveBlending
                                  : NormalBlending,
                          depthWrite: m.shader.depthWrite === 'true',
                          alphaTest: m.shader.alpha ?? 0,
                      })
            );
            layerMaterial(
                water ? 'Water' : model.startsWith('Fld_') || model.includes('_HoleCover') ? 'Terrain' : 'Scenery',
                material
            );
            if (binding) applyFlightBlend(material, binding.blend);
            if (m.shader.shadowOnly) {
                material.colorWrite = false;
                material.depthWrite = false;
            }
            if (!water) {
                const localCube = m.refs.find((name: string) => localEnvironments.has(name));
                if (localCube) material.envMap = localEnvironments.get(localCube);
                else if (
                    material.metalness > 0 ||
                    (flight &&
                        !m.shader.shadowOnly &&
                        !m.shader.emissionOnly &&
                        (m.shader.window || m.shader.wet || m.shader.fallingWater))
                ) {
                    if (flightProbe) material.envMap = flightProbe;
                    else metals.push(material);
                }
                if (!flight && m.material === 'ReplaceVideo0_M') {
                    material.map = billboard();
                    material.color.set(0xffffff);
                }
                if (m.shader.waterfall && m.vertexColor >= 0) {
                    g.setAttribute(
                        'color',
                        new BufferAttribute(new Float32Array(buffer, m.vertexColor, m.vertices * 4), 4)
                    );
                    material.vertexColors = true;
                }
                const turfMask =
                    m.shader.turfBlend && m.detailUv >= 0 && textures.has(m.shader.mask)
                        ? texture(m.shader.mask)
                        : null;
                const albedoUv2 = ref && m.shader.albedoUv2 && m.detailUv >= 0;
                if (turfMask || albedoUv2)
                    g.setAttribute(
                        'detailUv',
                        new BufferAttribute(new Float32Array(buffer, m.detailUv, m.vertices * 2), 2)
                    );
                let baked = null;
                const rects = placements.map(p => bake?.rects[p[3] ?? '']?.[m.material]);
                const firstRect = rects[0];
                const layers = firstRect && [
                    bake!.atlases[firstRect[4]]?.[0],
                    bake!.atlases[firstRect[9] ?? firstRect[4]]?.[1],
                ];
                if (
                    (m.shader.baked || m.shader.bakeAo) &&
                    m.uv1 >= 0 &&
                    !rigs.length &&
                    layers?.every((n: string) => textures.has(n)) &&
                    rects.every(r => r && r[4] === firstRect[4] && (r[9] ?? r[4]) === (firstRect[9] ?? firstRect[4]))
                ) {
                    baked = layers.map(texture);
                    if (flight && placements.length === 1 && m.material.startsWith('FieldTex_')) {
                        const atlas = textureList[layers[0]];
                        if (atlas.shadowRG && atlas.shadowRG[0] < atlas.size[0])
                            bakeScale = [atlas.shadowRG[0] * firstRect[2], atlas.shadowRG[1] * firstRect[3]];
                    }
                    if (rects.some(r => r.length > 5)) {
                        material.defines = { ...material.defines, SEPARATE_BAKE_GI_UV: 1 };
                        g.setAttribute(
                            'giRect',
                            new InstancedBufferAttribute(
                                new Float32Array(rects.flatMap(r => (r.length > 5 ? r.slice(5, 9) : r.slice(0, 4)))),
                                4
                            )
                        );
                    }
                    g.setAttribute('bakeUv', new BufferAttribute(new Float32Array(buffer, m.uv1, m.vertices * 2), 2));
                    g.setAttribute(
                        'bakeRect',
                        new InstancedBufferAttribute(new Float32Array(rects.flatMap(r => r.slice(0, 4))), 4)
                    );
                }
                const turfBaseMap =
                    m.shader.turfBase && textures.has(m.shader.secondAlbedo) ? texture(m.shader.secondAlbedo) : null;
                const windField = m.shader.turfWind;
                const turfMotion =
                    windField?.wave && textures.has(windField.field)
                        ? { wind: turfWind, field: texture(windField.field) }
                        : null;
                const greenDisplay =
                    m.shader.contour && course.greenMap
                        ? { enabled: readGreen, capture: course.greenMap, axes: puttingAxes }
                        : null;
                let caustics = null;
                const wet = wetVertexAttribute(m, buffer);
                if (wet) g.setAttribute('wetVertex', wet);
                const causticParams = binding?.caustics ?? m.shader.caustics;
                const sourceColor = g.getAttribute('sourceColor0');
                if (causticParams?.size && (causticParams.heightRange || sourceColor || m.vertexColor >= 0)) {
                    const causticColor =
                        causticParams.color ??
                        m.refs.find((n: string) => n.includes('Caustics') && n.endsWith('_Emm') && textures.has(n));
                    const causticNormal =
                        causticParams.flow ??
                        m.refs.find((n: string) => n.includes('Caustics') && n.endsWith('_Nrm') && textures.has(n));
                    if (textures.has(causticColor) && textures.has(causticNormal)) {
                        if (!causticParams.heightRange)
                            g.setAttribute(
                                'causticVertex',
                                sourceColor ??
                                    new BufferAttribute(new Float32Array(buffer, m.vertexColor, m.vertices * 4), 4)
                            );
                        caustics = {
                            color: texture(causticColor),
                            normal: texture(causticNormal),
                            params: causticParams,
                        };
                    }
                }
                shadeSurface(material, {
                    caustics,
                    paint,
                    bladeAtlas: bladeAtlas.texture,
                    turfBaseMap,
                    turfMotion,
                    source: m.shader,
                    green: greenDisplay,
                    albedoUv2,
                    roughChannel: m.shader.roughChannel,
                    turfMask,
                    turfColor: m.shader.color0,
                    forceOpaque: mode === 'custom' && !opacityMask,
                    opacityMask,
                    maskChannel: binding?.maskChannel ?? m.shader.alphaChannel,
                    cloud: cloudMap,
                    cloudOffset,
                    env: course.lighting,
                    golfLight,
                    haze,
                    time: waterTime,
                    baked,
                    projection: m.shader?.cloud,
                });
                if (!flight) applyMaterialOcclusion(material, g, m, buffer, textures, texture);
                if (flight) {
                    if (!sparkle && !m.shader.emissionOnly && !m.shader.shadowOnly) {
                        if (!baked || m.shader.bakeShadow === false) applySun?.(material);
                        if (!baked || m.shader.bakeGi === false) applyProbe?.(material);
                        applyLocalLights?.(material, false, staticBounds);
                        applyFlightSection(material, course.lighting.sectionLights?.[binding?.lightSection]);
                    }
                    if (binding?.vertexAlpha != null && g.hasAttribute('sourceColor0'))
                        g.setAttribute('opacityWeights', g.getAttribute('sourceColor0'));
                    islandTerrain(
                        material,
                        g,
                        m,
                        buffer,
                        textures,
                        texture,
                        placements[0][7],
                        binding,
                        !!opacityMask,
                        course.lighting.AdHocNightFactor
                    );
                    if (model === 'Fld_Isd_SimpleOceanFloor') material.defines.ISLAND_OCEAN_FLOOR = 1;
                    const nativeColor = g.getAttribute('sourceColor0');
                    if (nativeColor)
                        for (const alias of [
                            'rockWeights',
                            'sealWeights',
                            'opacityWeights',
                            'terrainColor',
                            'causticVertex',
                            'lightWeights',
                        ])
                            if (g.hasAttribute(alias)) g.setAttribute(alias, nativeColor);
                    if (binding?.scrollPattern) applyScrollPattern(material, binding.scrollPattern, texture, waterTime);
                    if (sparkle) applyFirefly(material, g, sparkle, bindings.coverage[model]?.[m.name]);
                    if (tile != null) {
                        const compile = material.onBeforeCompile,
                            key = material.customProgramCacheKey;
                        material.customProgramCacheKey = () => key() + '/petal' + tile;
                        material.onBeforeCompile = (shader: Shader) => {
                            compile(shader);
                            shader.vertexShader = shader.vertexShader.replace(
                                '#include <uv_vertex>',
                                '#include <uv_vertex>\nvMapUv = (vMapUv + vec2(' +
                                    (tile % 2) +
                                    '.0,' +
                                    Math.floor(tile / 2) +
                                    '.0))*0.5;'
                            );
                        };
                    }
                    if (m.shader.fog) volumes!.apply(material);
                    applyDistanceExposure(material, course.lighting, binding?.distanceExposure);
                    if (cell.transition) island.fadeMaterial(material, cell.transition);
                    if (cell.modelWeight) {
                        const compile = material.onBeforeCompile,
                            key = material.customProgramCacheKey;
                        material.customProgramCacheKey = () => key.call(material) + '/visibilityModel';
                        material.onBeforeCompile = (shader: Shader) => {
                            compile(shader);
                            shader.uniforms.modelWeight = cell.modelWeight;
                            shader.fragmentShader =
                                'uniform float modelWeight;\n' +
                                shader.fragmentShader.replace(
                                    '#include <opaque_fragment>',
                                    'diffuseColor.a *= modelWeight;\n#include <opaque_fragment>'
                                );
                        };
                    }
                    if (cell.visibilitySteps) island.fadeVisibility(material);
                    const hasLod = m.lods?.length || cell.items[0].rule.distance?.length > 1;
                    if (hasLod && !rigs.length && !blend && !m.shader.shadowOnly) {
                        material.userData.fadeGeometry = true;
                        fadeGeometry(material);
                    }
                    flightMaps.bindSamplers(material);
                    if (
                        model.startsWith('Fld_Isd_') &&
                        !rigs.length &&
                        mode === 'opaque' &&
                        !turfMotion &&
                        !m.shader.shadowOnly &&
                        !m.shader.waterfall &&
                        !cell.transition &&
                        !cell.modelWeight &&
                        !greenDisplay
                    ) {
                        const key = terrainMaterialKey(
                            m,
                            bindingId,
                            material,
                            g,
                            baked && layers,
                            tile,
                            placements[0][7]
                        );
                        const shared = terrainMaterials.get(key);
                        if (shared) {
                            if (!cell.resources.has(shared.material)) {
                                shared.owners++;
                                cell.resources.add(shared.material);
                            }
                            const pendingProbe = metals.indexOf(material);
                            if (pendingProbe >= 0) metals.splice(pendingProbe, 1);
                            cell.resources.delete(material);
                            release(material);
                            material = shared.material;
                        } else {
                            const record = { material, key, owners: 1 };
                            terrainMaterials.set(key, record);
                            terrainOwners.set(material, record);
                        }
                    }
                }
            }
            if (water) {
                if (flight) {
                    applySun?.(material, true);
                    volumes!.apply(material, true);
                    applyDistanceExposure(material, course.lighting, binding?.distanceExposure);
                    if (m.shader.waterSurface.overrideRayleigh) {
                        applyProbe?.(material, true);
                        applyLocalLights?.(material, true);
                    }
                }
                if (m.vertexColor >= 0) {
                    const colors = new Float32Array(buffer, m.vertexColor, m.vertices * 4);
                    g.setAttribute('shoreVertex', new BufferAttribute(colors, 4));
                    const channel = Number(m.shader.alphaChannel ?? 3);
                    if (material.transparent && (m.shader.waterSurface.vertexAlpha ?? true)) {
                        material.userData.partialCoverage = colors.some((value, i) => i % 4 === channel && value < 1);
                    }
                }
                const tangent = m.shader.waterSurface.tangent;
                if (tangent != null)
                    g.setAttribute(
                        'riverTangent',
                        new BufferAttribute(new Float32Array(buffer, tangent, m.vertices * 4), 4)
                    );
                if (m.shader.waterSurface.flowUv2 && m.detailUv >= 0)
                    g.setAttribute(
                        'flowUv',
                        new BufferAttribute(new Float32Array(buffer, m.detailUv, m.vertices * 2), 2)
                    );
                const flow = m.refs.find((n: string) => n.includes('Flowmap') && textures.has(n));
                material.uniforms.flowMap.value = flow ? texture(flow) : null;
                material.uniforms.hasFlow.value = !!flow;
                material.uniforms.waveMap.value = texture(
                    m.refs.find((n: string) => n.endsWith('_Nrm') && textures.has(n)) ?? 'Fld_Cmn_Water_Nrm'
                );
                const bed =
                    m.shader.waterSurface.underSea &&
                    (m.refs.find((n: string) => /Undersea.*_Alb/i.test(n) && textures.has(n)) ??
                        (flight && seabed && m.refs.includes('Fld_Cmn_Water_Replace_Alb') && seaName(seabed)));
                material.uniforms.bedMap.value = bed ? texture(bed) : null;
                material.uniforms.hasBed.value = !!bed;
                const foam =
                    m.refs.find((n: string) => n.includes('Water_Wave') && textures.has(n)) ??
                    m.refs.find((n: string) => n === m.shader.albedo && !n.includes('Undersea') && textures.has(n));
                material.uniforms.foamMap.value = foam ? texture(foam) : null;
                material.uniforms.hasFoam.value = !!foam;
            }

            const late = m.shader.waterfall || (!m.shader.decal && blend && (mode === 'translucent' || !!opacityMask));
            const layer = water ? 1 : late ? 2 : 0;
            if (water) courseWater = true;
            else if (late) translucentMeshes = true;
            if (rigs.length) {
                if (flight && m.skinCount <= 1) {
                    for (const attr of ['position', 'normal', 'tangent']) {
                        if (g.hasAttribute(attr)) g.setAttribute(attr, g.getAttribute(attr).clone());
                    }
                }
                if (flight && rigs.length === 1 && m.shader.vehiclePalette)
                    flightVehicleBones(material, rigs[0].skeleton);
                skinGeometry(g, m, buffer, rigs[0].bindWorld);
                const levels = flight ? meshLevels(g, m, buffer, own) : [];
                const bones = flight ? flightSkinBounds(g, rigs[0].skeleton) : [];
                for (const rig of rigs) {
                    const mesh = new SkinnedMesh(g, material);
                    mesh.name = m.name;
                    mesh.bind(rig.skeleton, new Matrix4());
                    if (parent.userData.headlightMatrix && m.shader.emissionOnly)
                        mesh.bindMatrix = parent.userData.headlightMatrix;
                    mesh.frustumCulled = flight && bones.length > 0;
                    if (flight) {
                        mesh.boundingSphere = new Sphere();
                        let rigLevels = levels,
                            detail: InstancedBufferAttribute | undefined;
                        if (cell.visibilitySteps) {
                            detail = new InstancedBufferAttribute(new Float32Array([1]), 1);
                            rigLevels = levels.map((level: Params) => {
                                const geometry = rigs.length === 1 ? level : own(new BufferGeometry());
                                if (geometry !== level) {
                                    geometry.setIndex(level.index);
                                    Object.assign(geometry.attributes, level.attributes);
                                    geometry.setDrawRange(level.drawRange.start, level.drawRange.count);
                                }
                                geometry.setAttribute('instanceDetail', detail);
                                return geometry;
                            });
                        }
                        rig.flightParts.push({ mesh, levels: rigLevels, bones, detail });
                    }
                    mesh.layers.set(layer);
                    mesh.castShadow = m.shader.shadow === '1';
                    mesh.receiveShadow = true;
                    rig.root.add(mesh);
                    rig.bindShape(mesh);
                }
                continue;
            }
            const obj = new InstancedMesh(g, material, matrices.length);
            if (water && m.shader.waterSurface.graph === '3871585693') obj.renderOrder = 1;
            obj.name = m.name;
            own(obj);
            obj.userData.model = model;
            if (
                model === 'Fld_Glf_Course' + id &&
                (m.material === 'BlendGrassColorB_M' || m.material === 'KiwaBlack_M')
            ) {
                obj.renderOrder = m.material === 'BlendGrassColorB_M' ? 1 : 2;
                material.polygonOffset = true;
                material.polygonOffsetUnits = -2 * obj.renderOrder;
            }
            if (distantPair) distanceMeshes.push(obj);
            if (
                !flight &&
                (model === 'Fld_Glf_Course' + id ||
                    model === 'BGOBJ_Glf_GREEN' + id ||
                    model.includes('Island_GroundSet')) &&
                !blend
            )
                groundMeshes.push(obj);
            obj.layers.set(layer);
            obj.receiveShadow = !water;
            obj.castShadow = !water && m.shader.shadow === '1';
            if (flight) {
                if (material.polygonOffset && renderer.capabilities.reverseDepthBuffer) {
                    material.polygonOffsetFactor = Math.abs(material.polygonOffsetFactor ?? 0);
                    material.polygonOffsetUnits = Math.abs(material.polygonOffsetUnits ?? 0);
                }
                if (water) cell.persistent = true;
                if (water && flightSky) flightSky(material);
                island.addGeometry(obj, m, buffer, cell, own, staticBounds, bakeScale);
                continue;
            }
            matrices.forEach((mat, i) => obj.setMatrixAt(i, mat));
            if (
                matrices.length >= 4 &&
                (parent === next || parent === singleTeeGroup) &&
                !obj.castShadow &&
                !water &&
                !blend &&
                !m.lods?.length &&
                !distantPair &&
                !placements.some(p => p[5]) &&
                model !== 'BGOBJ_Isd_OceanWindmillS_Wing' &&
                !groundMeshes.includes(obj)
            ) {
                instanceCulling.add(obj, matrices);
            }
            if (m.lods?.length && lodSettings[model]) {
                const levels = meshLevels(g, m, buffer, own),
                    centers = matrices.map(mat => g.boundingBox!.getCenter(new Vector3()).applyMatrix4(mat)),
                    localEye = new Vector3();
                motions.push(() => {
                    let level = levels.length - 1;
                    const eye = parent === next ? camera.position : parent.worldToLocal(localEye.copy(camera.position));
                    for (const center of centers) {
                        level = Math.min(
                            level,
                            levelFor(center, eye, lodSettings[model], levels.length, highQuality.lodScale)
                        );
                        if (!level) break;
                    }
                    obj.geometry = levels[level];
                });
            }
            if (placements.some(p => p[5])) {
                let previous: boolean | undefined;
                const hidden = new Matrix4().makeScale(0, 0, 0);
                motions.push(() => {
                    const strong = wind.speed >= 10;
                    if (strong === previous) return;
                    previous = strong;
                    placements.forEach((p, i) => obj.setMatrixAt(i, strong && p[5] ? hidden : matrices[i]));
                    obj.instanceMatrix.needsUpdate = true;
                });
            }
            if (model === 'BGOBJ_Isd_OceanWindmillS_Wing') {
                const turn = new Matrix4(),
                    local = new Matrix4();
                motions.push((t: number) => {
                    turn.makeRotationZ(t * 2 * Math.PI * golf.windmillRps);
                    matrices.forEach((base, i) => obj.setMatrixAt(i, local.multiplyMatrices(base, turn)));
                    obj.instanceMatrix.needsUpdate = true;
                });
            }
            const cover = model.match(/_HoleCover([0-9]+)$/);
            if (cover) {
                const n = Number(cover[1]),
                    box = g.boundingBox!.clone().applyMatrix4(matrices[0]),
                    position = box.getCenter(new Vector3());
                if (!cups.has(n)) cups.set(n, { position, meshes: [] });
                cups.get(n).meshes.push(obj);
            }
            parent.add(obj);
        }
        if (distantPair) {
            const center = new Vector3(...distantPair.origin),
                isFar = model === distantPair.far;
            let last: boolean | undefined;
            motions.push(() => {
                const visible = camera.position.distanceToSquared(center) >= distantPair.radius ** 2 === isFar;
                if (visible !== last) for (const obj of distanceMeshes) obj.visible = visible;
                last = visible;
            });
        }
    }
    const cloudMap = texture(
        flight ? course.lighting.ProjShadowResName.split('/').pop().split('.')[0] : 'Sky_Glf_CloundTex_Alb'
    );
    const lightDirection = new Vector3();
    const golfLight = flight ? null : golfLightUniforms(course.lighting, lightDirection);
    const haze = courseHaze(course.lighting, lightDirection);
    const envPath =
        (flight && !course.lighting.ReflectionSkyEnvMap ? 'assets/flight/' : 'assets/') +
        (course.lighting.ReflectionSkyEnvMap || 'water-environment') +
        '.bin';
    [bake, environment] = await Promise.all([
        flight ? bake : read('assets/' + id + '.bake.json', 'json'),
        flight
            ? shared.once(envPath, () => shared.read(envPath, 'arrayBuffer').then(reflectionCube).then(shared.own))
            : read(envPath, 'arrayBuffer').then(reflectionCube),
    ]);
    const effects = read(flight ? level.effectsFile : 'assets/fountains.json');
    const spectatorsLayer = ownLayer('Spectators');
    const peopleAssets = shared ?? { read, signal, once: scenarioCache(signal) };
    const people = flight
        ? flightPeople(
              read,
              texture,
              spectatorsLayer,
              course,
              flightMaps.mark,
              release,
              signal,
              illuminateActor,
              bindings,
              vertexBytes,
              shared
          )
        : golfPeople(
              renderer,
              read,
              spectatorsLayer,
              course,
              lodSettings.Mii.distance,
              release,
              signal,
              illuminateActor,
              peopleAssets
          );
    const makeSpectators = (people: Params | null | undefined) =>
        spectators(
            course.spectators ?? [],
            placementParent,
            peopleAssets,
            spectatorsLayer,
            signal,
            flight ? { distance: course.npcLod } : lodSettings.Mii,
            camera,
            guides,
            loadTexture,
            people
        );
    const [effectData, tickSpectators] = await Promise.all([
        effects,
        people.then(makeSpectators),
        island
            ? island.start(
                  addModel,
                  { haze, cloud: cloudMap, drift: cloudOffset, probe: applyProbe, sun: applySun },
                  (part: number) => report(0.54 + 0.19 * part)
              )
            : Promise.all(batches.map(b => addModel(b))),
    ]);
    motions.push((t: number) => tickSpectators(t, highQuality, size.height, !!prepareProbe));
    if (!signal.aborted) {
        const bounds = island ? island.worldBounds : new Box3().setFromObject(next),
            point = new Vector3();
        for (const path of Object.values<Params>(course.paths ?? {})) {
            for (const p of path.points) bounds.expandByPoint(point.fromArray(p));
            for (const pair of path.handles ?? [])
                for (const p of pair) if (p) bounds.expandByPoint(point.fromArray(p));
        }
        const fitClipping = courseClipping(
            camera,
            bounds,
            updateProjection,
            flight ? course.introCamera?.near : undefined,
            flight ? 0 : undefined,
            flight && course.projection
                ? { ...course.projection, IsReversedZ: renderer.capabilities.reverseDepthBuffer }
                : undefined
        );
        motions.unshift(fitClipping);
        const locators = course.fountains.map((f: Params) => ({ ...f, parent: placementParent(f.hash) }));
        for (const { event, parent } of transportEffects) {
            if (flight && effectData.locators[event]) {
                locators.push({ key: event, parent, position: [0, 0, 0], rotation: [0, 0, 0], wake: true });
                continue;
            }
            const set = effectData.transportEffects?.[event];
            if (set) locators.push({ set, parent, position: [0, 0, 0], rotation: [0, 0, 0] });
        }
        motions.push(
            addCourseEffects(
                effectData,
                locators,
                next,
                texture,
                ownLayer('Particles'),
                waterTime,
                renderer.extensions.has('EXT_color_buffer_float') ? bloom.surface : null,
                camera,
                wind,
                groundDistance,
                course.lighting,
                lightDirection,
                flightMaps?.mark,
                golfLight?.effects
            )
        );
    }
    signal.throwIfAborted();
    report(0.75);
    const wave = sea && texture(seaName(sea.SeaNormalTexturePath)),
        bed = sea && texture(seaName(seabed));
    await Promise.all([...maps.values()].map(t => t.userData.ready).concat(firstVideoFrame));
    signal.throwIfAborted();
    await paint.bake(signal);
    signal.throwIfAborted();
    const vertex = new Vector3();
    for (const cup of cups.values()) {
        const { x, z } = cup.position;
        let nearest = Infinity;
        for (const [positions, matrix] of cupGeometry)
            for (let i = 0; i < positions.count; i++) {
                vertex.fromBufferAttribute(positions, i).applyMatrix4(matrix);
                const distance = (vertex.x - x) ** 2 + (vertex.z - z) ** 2;
                if (distance < nearest || (distance === nearest && vertex.y < cup.position.y)) {
                    nearest = distance;
                    cup.position.copy(vertex);
                }
            }
    }
    const selectedPin = id === '26' && cups.has(5) ? 5 : Math.min(...cups.keys());
    for (const [key, cup] of cups) for (const mesh of cup.meshes) mesh.visible = key !== selectedPin;
    const cup = cups.get(selectedPin);
    if (pin && cup) {
        pin.position.copy(cup.position);
        pin.rotation.y = -wind.angle;
    }
    scene.add(next);
    tee = teeBox.isEmpty() ? new Vector3() : teeBox.getCenter(new Vector3());
    green = greenBox.isEmpty() ? ground.getCenter(new Vector3()) : greenBox.getCenter(new Vector3());
    const markers = Object.entries<Placement[]>(course.objects).find(([name]) =>
        name.startsWith('BGOBJ_Glf_TeeMark')
    )?.[1];
    teeHeading = null;
    if (markers?.length === 2) {
        tee.fromArray(markers[0][0]).lerp(new Vector3(...markers[1][0]), 0.5);
        teeHeading = markers[0][1][1];
    }
    if (cup) puttingAxes.value.set(cup.position.x, cup.position.z, ...greenAxes(tee, cup.position));
    if (island) {
        tee.fromArray(course.cameraStart.position);
        green.copy(island.worldBounds.getCenter(new Vector3()));
        ground.copy(island.worldBounds);
    }
    if (sea) {
        const material = own(
            waterMaterial(
                waterTime,
                renderer.extensions.has('EXT_color_buffer_float') ? bloom.terrain : null,
                islandSeaSource(sea, flight ? course.lighting : null),
                environment,
                course.lighting,
                haze,
                flight
            )
        );
        layerMaterial('Water', material);
        if (flight) {
            applySun?.(material, true);
            if (course.lighting.BakeProbeIsEnable) applyProbe?.(material, true);
            applyLocalLights?.(material, true);
            volumes!.apply(material, true);
            applyDistanceExposure(material, course.lighting, 1);
        }
        material.uniforms.waveMap.value = wave;
        material.uniforms.bedMap.value = flight
            ? bed.userData.flightSampler(ClampToEdgeWrapping, ClampToEdgeWrapping)
            : bed;
        material.uniforms.hasBed.value = true;
        const region = material.uniforms.seaRegion && seaName(sea.MapChipTexturePath);
        const oceanRefs = region && [seaName(sea.SeaNormalTexturePath), seaName(seabed)];
        if (region) {
            material.uniforms.seaRegion.value = await flightMaps.seaMask(region);
            const [width, height] = textureList[region].size;
            material.uniforms.regionExtent.value.set(width * sea.MapChipSize.X, height * sea.MapChipSize.Y);
        }
        if (material.uniforms.horizonDistance)
            material.uniforms.horizonDistance.value = Math.min(camera.far, material.uniforms.horizonDistance.value);
        const surface = new Mesh(own(oceanGeometry(camera.far)), material);
        surface.rotation.x = -Math.PI / 2;
        surface.layers.set(1);
        next.add(surface);
        motions.push(() => {
            if (oceanRefs) flightMaps.mark(oceanRefs, 0);
            surface.position.x = camera.position.x;
            surface.position.z = camera.position.z;
        });
        courseWater = true;
    }
    let lighting = course.lighting,
        inactiveFog: boolean;
    const skyDirection = new Vector3(),
        lightCenter = tee.clone().lerp(green, 0.5);
    function updateLight() {
        setDaylight(scene, sun, ambient, lighting, lightCenter);
        inactiveFog = !scene.fog;
        if (inactiveFog) scene.fog = new Fog(0);
        lightDirection.copy(sun.position).sub(sun.target.position).normalize();
        skyDirection.copy(lightDirection);
        if (lighting.SunLensFlareIsManualDir) {
            skyDirection.setFromSphericalCoords(
                1,
                MathUtils.degToRad(90 - lighting.SunLensFlareLatitude),
                MathUtils.degToRad(lighting.SunLensFlareLongitude)
            );
            if (lightDirection.y > 0) sun.intensity *= MathUtils.clamp(skyDirection.y / lightDirection.y, 0, 1);
        }
        bladeAtlas.update(lightDirection);
    }
    updateLight();
    const followCamera = configureShadows(
        next,
        lighting.shadows,
        lightDirection,
        flight ? null : { tee, green: pin?.position ?? green }
    );
    function bindShadows() {
        for (const material of pendingShadows) followCamera.bindMaterial(material);
        pendingShadows.clear();
    }
    motions.push((t: number) => followCamera(camera, flight ? flyoverShadows : highQuality, t));
    motions.push(() => instanceCulling.update(camera, !prepareProbe));
    let sky = courseSky(renderer, camera, lighting, skyDirection, turfWind, cloudFields, own, flight, disc, stars);
    let sunFlare = initialFlare;
    if (flight) own(sky.reflection);
    function attachSky() {
        layerMaterial('Sky', sky.mesh.material);
        next.add(sky.mesh);
        if (sunFlare) {
            layerMaterial('Sky', sunFlare.mesh.material);
            next.add(sunFlare.mesh);
        }
        if (haze) haze.hazeTable.value = sky.inscatter;
    }
    attachSky();
    motions.push((t: number, dt: number) => {
        sky.update(t, dt);
        if (sunFlare) sunFlare.update(camera, skyDirection, sky.color);
    });
    const reflectionProbe = flight ? lighting.reflectionProbe : golf.reflectionProbe;
    const dynamicProbe = flight && lighting.EnvMapIsEnableUpdate;
    if ((metals.length || dynamicProbe) && reflectionProbe?.Enable) {
        const probe = { ...reflectionProbe, Position: lighting.envMapSamplePos ?? reflectionProbe.Position };
        const capture = createCourseProbe(renderer, scene, sky, probe, metals, own, dynamicProbe, shared);
        if (capture && island) {
            const refresh = dynamicProbe && !lighting.EnvMapUpdateByCameraPos;
            prepareProbe = () => {
                flightProbe = island.capture(probe, waterTime.value, capture, refresh);
                metals.length = 0;
            };
            if (refresh) refreshProbe = prepareProbe;
        } else if (capture) prepareProbe = () => capture(sky);
    }
    const waterMaterials = [...resources].filter((r): r is Material => r instanceof Material && !!r.uniforms?.skyView);
    function lightWater({ uniforms }: Params) {
        uniforms.skyView.value = sky.reflection;
        if (uniforms.horizonSky) uniforms.horizonSky.value = sky.color;
        uniforms.sunDirection.value.copy(skyDirection);
        uniforms.sunLight.value.copy(sun.color).multiplyScalar(lighting.MainLightIntensity);
        uniforms.skyLight.value.copy(ambient.color).multiplyScalar(lighting.BakeHemisphereLightIntensity);
    }
    for (const material of waterMaterials) lightWater(material);
    if (flight)
        flightSky = (material: Material) => {
            lightWater(material);
            waterMaterials.push(material);
            bloom.setWaterMaterials(waterMaterials);
        };
    signal.throwIfAborted();
    bloom.setWaterMaterials(waterMaterials);

    const forward =
        teeHeading === null ? green.clone().sub(tee) : new Vector3(-Math.sin(teeHeading), 0, -Math.cos(teeHeading));
    forward.y = 0;
    forward.normalize();
    const right = new Vector3(-forward.z, 0, forward.x);
    const fromTee = (p: Params) =>
        tee.clone().addScaledVector(right, p.X).addScaledVector(forward, p.Z).addScaledVector(camera.up, p.Y);
    if (!flight) {
        const shot = golf.shotCamera;
        camera.position.copy(fromTee(shot.Pos));
        camera.lookAt(fromTee(shot.At));
        camera.fov = shot.Fovy;
    }
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    const initialMatrix = new Float32Array(camera.matrixWorld.elements),
        fovY = (camera.fov * Math.PI) / 180;
    const terrainCenter = ground.isEmpty() ? tee : ground.getCenter(new Vector3());
    const terrainHalfSize = ground.getSize(new Vector3()).multiplyScalar(0.5);
    const viewAxis = new Vector3();
    const hasEffects = course.fountains.length > 0 || transportEffects.length > 0;
    const preparationTarget = flight && renderer.extensions.has('EXT_color_buffer_float') ? bloom.terrain : null;
    function compile(progress: Progress, preload = false) {
        renderer.setRenderTarget(preparationTarget);
        try {
            if (preload && island) renderer.preloadGeometry(scene, island.residentGeometry());
            return renderer.compile(scene, signal, progress);
        } finally {
            renderer.setRenderTarget(null);
        }
    }
    if (flight) {
        report(0.8);
        bindShadows();
        await compile((part: number) => report(0.82 + 0.03 * part), true);
        signal.throwIfAborted();
    }
    const quality = flight ? { ...highQuality, reflectionScale: lighting.SSReflectionScale ?? 1 } : highQuality;
    const resize = courseViewport(renderer, bloom, quality);
    const view: LoadedView = {
        get frame() {
            return renderer.output;
        },
        initialMatrix,
        fovY,
        layers: layerOrder
            .filter(name => flight || layers.has(name))
            .map<Layer>(name => ({
                name,
                visible: true,
                setVisible(visible) {
                    if (visible === this.visible) return;
                    if (refreshProbe && name !== 'Water' && name !== 'Particles') prepareProbe = refreshProbe;
                    this.visible = visible;
                    activeLayers.set(name, visible);
                    island?.resume();
                    for (const mat of layers.get(name) ?? []) mat.visible = visible;
                },
            })),
        moveSpeed: flight ? islandMoveSpeed : 0.01,
        resume() {
            island?.resume();
            bloom.setWaterMaterials(waterMaterials);
            prepareProbe = refreshProbe;
        },
        setWireframe(enabled) {
            if (wireframe === enabled) return;
            wireframe = enabled;
            island?.resume();
            for (const name of wireLayers) for (const material of layers.get(name) ?? []) material.wireframe = enabled;
        },
        setAnimationPaths(colors) {
            if (!paths && !Object.keys(colors).length) return;
            paths ??= animationPaths(
                scene,
                own,
                course,
                guides,
                movingRigs,
                flight ? effectData.actors : null,
                peopleAssets,
                signal
            );
            paths.show(colors);
        },
        async setPhysics(name, enabled) {
            if (!enabled && !physics) return;
            try {
                const loadPhysics = async () => {
                    const compressed = await fetchAsset(
                        flight ? 'assets/flight/physics.bin.gz' : 'assets/courses/' + id + '.physics.bin.gz',
                        true
                    );
                    if (!compressed.byteLength) throw new Error('Missing collision data for ' + id);
                    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
                    return new Response(stream).arrayBuffer();
                };
                physics ??= Promise.all([
                    import('./physics.js'),
                    flight ? shared.once('physics', loadPhysics) : loadPhysics(),
                ]).then(([{ coursePhysics }, buffer]) => {
                    signal.throwIfAborted();
                    return coursePhysics(buffer, batches, own, flight ? null : { pin, selectedPin });
                });
                const toggle = await physics;
                if (!signal.aborted) showPhysics = toggle(name, enabled);
            } catch (error) {
                physics = null;
                if (!signal.aborted) throw error;
            }
        },
        draw(worldMatrix, fov, width, height, time, dt, projection) {
            renderer.cache.prepareToRender();
            resize(width, height);
            camera.matrix.fromArray(worldMatrix);
            camera.matrix.decompose(camera.position, camera.quaternion, camera.scale);
            if (projection?.[15] === 1) {
                viewAxis.setFromMatrixColumn(camera.matrix, 2).normalize();
                const depthExtent =
                    Math.abs(viewAxis.x) * terrainHalfSize.x +
                    Math.abs(viewAxis.y) * terrainHalfSize.y +
                    Math.abs(viewAxis.z) * terrainHalfSize.z;
                const viewDistance = Math.max(depthExtent + courseClip.near, 1 / (projection[5] * Math.tan(fov / 2)));
                camera.position.addScaledVector(
                    viewAxis,
                    viewDistance + terrainCenter.dot(viewAxis) - camera.position.dot(viewAxis)
                );
            }
            camera.updateMatrixWorld();
            camera.fov = (fov * 180) / Math.PI;
            camera.aspect = width / height;
            nativeProjection = projection;
            updateProjection();
            waterTime.value = time;
            if (refreshProbe && island?.needsProbe) prepareProbe = refreshProbe;
            for (const tick of motions) tick(time, dt);
            if (inactiveFog) {
                scene.fog!.near = camera.far;
                scene.fog!.far = camera.far * 2;
            }
            if (island) {
                volumes!.update(camera, time, turfWind.value);
                island.tick(time, height);
            }
            scene.updateMatrixWorld(false, flight);
            if (island) {
                island.prepareRigs();
                bindShadows();
            }
            if (paths?.visible) paths.update(size.width, size.height, camera.near);
            bloom.render(
                scene,
                camera,
                lighting,
                courseWater,
                translucentMeshes || hasEffects || !!sunFlare || showPhysics || !!paths?.visible,
                dt
            );
            if (prepareProbe) {
                prepareProbe();
                prepareProbe = null;
            }
        },
    };
    if (!flight) {
        const day = { lighting, sky, sunFlare };
        const capture = prepareProbe;
        view.setScenario = golfScenarios(
            day,
            signal,
            async (time, once) => {
                const profile = await read('assets/flight/' + time + '/environment.json');
                const env = golfEnvironment(day.lighting, profile.lighting);
                const [[flare, disc, stars], field] = await Promise.all([
                    skyAssets(profile, time),
                    once(profile.weatherFile, async () => {
                        const bytes = await read('assets/flight/' + profile.weatherFile, 'arrayBuffer');
                        return own(cloudWeather(bytes));
                    }),
                ]);
                signal.throwIfAborted();
                const fields = [cloudFields[0], cloudFields[1], field, cloudFields[3]];
                return {
                    lighting: env,
                    sunFlare: flare,
                    sky: courseSky(renderer, camera, env, skyDirection, turfWind, fields, own, true, disc, stars),
                };
            },
            preset => {
                next.remove(sky.mesh);
                if (sunFlare) next.remove(sunFlare.mesh);
                ({ lighting, sky, sunFlare } = preset);
                updateLight();
                followCamera.updateLight();
                golfLight!.update(lighting);
                if (haze) {
                    const nextHaze = courseHaze(lighting, lightDirection);
                    if (nextHaze)
                        for (const key of Object.keys(haze) as (keyof typeof haze)[])
                            haze[key].value = nextHaze[key].value;
                }
                attachSky();
                for (const material of waterMaterials) lightWater(material);
                prepareProbe = capture;
            }
        );
    } else if (island) {
        const renderInitialView = () => {
            const [matrix, fov, width, height, time, , projection] = getFrame() ?? [
                initialMatrix,
                fovY,
                Math.max(1, viewport?.width || size.width),
                Math.max(1, viewport?.height || size.height),
                0,
            ];
            view.draw(matrix, fov, width, height, time, 0, projection);
        };
        report(0.85);
        renderInitialView();
        signal.throwIfAborted();
        await island.compileResident(() => compile((part: number) => report(0.86 + 0.02 * part)));
        report(0.88);
        await flightMaps.prepareView(signal, (part: number) => report(0.88 + 0.06 * part));
        signal.throwIfAborted();
        report(0.94);
        await flightMaps.preparePreviews(signal, (part: number) => report(0.94 + 0.05 * part));
        signal.throwIfAborted();
        renderInitialView();
        signal.throwIfAborted();
    }
    return view;
}
