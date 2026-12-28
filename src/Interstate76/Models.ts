import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { mat4, vec3 } from 'gl-matrix';
import { DataFetcher } from '../DataFetcher.js';
import { Geo, parseGEO, parseParts, Part, worldXform, xform } from './Geo.js';
import {
    decodeM16,
    decodeMAPIndices,
    decodeVQMIndices,
    I76Texture,
    indicesToTexture,
    parseCBK,
    vqmCodebookName,
} from './Texture.js';
import { placeModelLight, readModelLight, shadowLight, shadowPlane } from './Shadow.js';
import { AABB } from '../Geometry.js';
import { readString } from '../util.js';
import { drapeRoadTriangle } from '../Common/Heightfield.js';
import { fitJunctionPlacement, TERRAIN_SPACING, TERRAIN_HEIGHT_SCALE } from './RoadSurface.js';
import { MSN, MSNObject, missionLight, objectWorldMatrix, readChunks } from './MSN.js';

const pathBase = `Interstate76`;

/** Contiguous vertices for one projected shadow. */
interface ShadowGeometry {
    /** First vertex in the shared shadow buffer. */
    start: number;
    /** Number of vertices to draw. */
    count: number;
    /** Axis-aligned bounds of the projected vertices. */
    bounds: AABB;
}

/** Bounding sphere for a vehicle or its headlight beam. */
interface Sphere {
    /** Center relative to the scene origin. */
    center: vec3;
    /** Distance from the center to the sphere surface. */
    radius: number;
}

interface HeadlightPlacement {
    obj: MSNObject;
    mount: mat4;
    owner: Sphere;
}

/** Vehicle headlight geometry and its shared mask. */
export interface HeadlightMesh {
    /** Interleaved scene-relative XYZ positions and UV coordinates for beam triangles. */
    verts: Float32Array;
    /** Beam draws with vehicle and camera visibility information. */
    ranges: {
        /** First vertex in the headlight buffer. */
        start: number;
        /** Number of vertices in the beam draw. */
        count: number;
        /** Bounding sphere of the exterior beam. */
        sphere: Sphere;
        /** Bounding sphere of the vehicle. */
        owner: Sphere;
        /**
         * True for a cockpit-only beam, false for an exterior-only beam, or absent for both views.
         */
        cockpit?: boolean;
    }[];
    /** Mask applied to the beam geometry. */
    texture: I76Texture;
}

/** Scene-relative geometry and textures for mission objects. */
export interface BuiltMesh {
    /**
     * Interleaved model triangle vertices with position, UV, tint, atlas, animation and lighting
     * attributes.
     */
    verts: Float32Array;
    /** Projected shadow vertices with three position components and opacity. */
    shadows: Float32Array;
    /** Default shadow draws with alternatives for nearby lights. */
    shadowRanges: (ShadowGeometry & {
        /** Center of the shadow caster relative to the scene origin. */
        center: vec3;
        /** Shadow draws under individual lamps, ordered by decreasing light strength. */
        alternatives: (ShadowGeometry & {
            /** Index into the mesh's lamp list. */
            lamp: number;
        })[];
    })[];
    /** Local light sources available for shadow selection. */
    lamps: {
        /** Lamp position relative to the scene origin. */
        center: vec3;
        /** Light radius in game units. */
        radius: number;
    }[];
    /** RGB bytes of the mission palette entry for shadows. */
    shadowPalette: Uint8Array;
    /** Optional vehicle beam geometry and mask. */
    headlights?: HeadlightMesh;
    /** Packed texture image shared by model draws. */
    atlas: I76Texture;
    /** Junction triangles in world coordinates for connecting road strips. */
    junctionFaces: [vec3, vec3, vec3][];
    /** Draw ranges and bounds for individual object placements. */
    placements: {
        /** First model vertex for the placement. */
        start: number;
        /** Number of model vertices in the placement. */
        count: number;
        /** Axis-aligned bounds of the placed geometry relative to the scene origin. */
        bounds: AABB;
        /** Whether to draw the placement as a surface decal. */
        decal: boolean;
        /** Optional scene-relative decal outline for depth calculations. */
        decalPoints?: vec3[];
    }[];
}

interface Tri {
    p: [vec3, vec3, vec3];
    uv: [[number, number], [number, number], [number, number]];
    normals: vec3[];
    faceNormal: vec3;
    partCenter: vec3;
    shadowBlend: boolean;
    colorKey: boolean;
    parkingLot?: boolean;
    tex: string;
    rgb: [number, number, number];
}

/** Loads mission graphics assets on demand and shares requests for the same filename. */
export class GraphicsFiles {
    private cache = new Map<string, Promise<ArrayBufferSlice | undefined>>();
    /**
     * Creates a loader for assets in a mission manifest.
     * @param dataFetcher Viewer service for fetching asset bytes.
     * @param manifest Set of lowercase asset filenames.
     * @param paletted Whether texture decoding uses the 8-bit asset set.
     */
    constructor(
        private dataFetcher: DataFetcher,
        private manifest: Set<string>,
        /** Selects 8-bit mission textures during decoding. */
        public readonly paletted = false,
    ) {}
    /**
     * Fetches an asset and caches the request by lowercase filename.
     * @param name Asset filename, including extension.
     * @returns File bytes, or `undefined` for a missing or empty file.
     */
    public get(name: string): Promise<ArrayBufferSlice | undefined> {
        const key = name.toLowerCase();
        let p = this.cache.get(key);
        if (p === undefined) {
            p = this.fetchOne(key);
            this.cache.set(key, p);
        }
        return p;
    }
    private async fetchOne(key: string): Promise<ArrayBufferSlice | undefined> {
        if (!this.manifest.has(key)) {
            return undefined;
        }
        const buf = await this.dataFetcher.fetchData(`${pathBase}/gfx/${key}`, { allow404: true });
        return buf === null || buf.byteLength === 0 ? undefined : buf;
    }
}

interface VehicleConfig {
    chassis: string;
    paint: string;
    axles: string[];
}

async function loadVehicleConfig(
    files: GraphicsFiles,
    name: string,
): Promise<VehicleConfig | undefined> {
    const file = await files.get(name + '.vcf');
    if (!file) {
        return undefined;
    }
    const chunk = readChunks(file.createDataView(), 0, file.byteLength).find(
        (c) => c.tag === 'VCFC',
    );
    if (!chunk || chunk.length < 93) {
        return undefined;
    }
    const field = (offset: number) => readString(file, chunk.offs + offset, 13).toLowerCase();
    return { chassis: field(16), paint: field(29), axles: [field(54), field(67), field(80)] };
}

function vehicleMount(file: ArrayBufferSlice, type: number): mat4 | undefined {
    const view = file.createDataView();
    const chunk = readChunks(view, 0, file.byteLength).find(
        (c) => c.tag === 'VLOC' && c.length >= 52 && view.getUint32(c.offs, true) === type,
    );
    if (!chunk) {
        return undefined;
    }
    const pose = mat4.create();
    for (let row = 0; row < 4; row++) {
        for (let col = 0; col < 3; col++) {
            pose[row * 4 + col] = view.getFloat32(chunk.offs + 4 + (row * 3 + col) * 4, true);
        }
    }
    return pose;
}

async function buildHeadlights(
    files: GraphicsFiles,
    vehicles: HeadlightPlacement[],
    centerX: number,
    centerZ: number,
): Promise<HeadlightMesh | undefined> {
    if (!vehicles.length) {
        return undefined;
    }
    const [exterior, cockpit, map] = await Promise.all([
        files.get('hdlt_msk.geo'),
        vehicles.some((v) => v.obj.flags & 0x10) ? files.get('hdlv_msk.geo') : undefined,
        files.get('headlt.map'),
    ]);
    const mask = map && decodeMAPIndices(map);
    if (!exterior || !mask) {
        return undefined;
    }
    const palette = Uint8Array.from({ length: 16 * 3 }, (_, i) => Math.floor(i / 3) * 17);
    const texture = indicesToTexture(mask.width, mask.height, mask.idx, palette);
    const variants = [parseGEO(exterior), cockpit && parseGEO(cockpit)];
    const exteriorGeo = variants[0];
    if (!exteriorGeo) {
        return undefined;
    }
    const localBounds = new AABB(),
        localCenter = vec3.create();
    for (const v of exteriorGeo.verts) {
        localBounds.unionPoint(v);
    }
    localBounds.centerPoint(localCenter);
    const radius = Math.max(...exteriorGeo.verts.map((v) => vec3.distance(v, localCenter)));
    const verts: number[] = [],
        ranges: HeadlightMesh['ranges'] = [];
    for (const { obj, mount, owner } of vehicles) {
        const world = mat4.create();
        objectWorldMatrix(world, obj);
        world[12] -= centerX;
        world[14] -= centerZ;
        mat4.mul(world, world, mount);
        const sphere = { center: vec3.transformMat4(vec3.create(), localCenter, world), radius };
        const player = !!(obj.flags & 0x10) && !!variants[1];
        for (const [variant, geo] of variants.entries()) {
            if (!geo || (variant === 1 && !player)) {
                continue;
            }
            const start = verts.length / 5;
            const positions = geo.verts.map((v) => vec3.transformMat4(vec3.create(), v, world));
            for (const face of geo.faces) {
                const last = face.fv.length - 1;
                for (let k = 1; k < last; k++) {
                    for (const i of [last, k - 1, k]) {
                        verts.push(...positions[face.fv[i]], ...face.uvs[i]);
                    }
                }
            }
            ranges.push({
                start,
                count: verts.length / 5 - start,
                sphere,
                owner,
                cockpit: player ? variant === 1 : undefined,
            });
        }
    }
    return { verts: new Float32Array(verts), ranges, texture };
}

/**
 * Locates camera mounts on the player vehicle or a spawn marker.
 * @param files Mission graphics asset loader.
 * @param msn Mission with vehicle and spawn placements.
 * @returns Available driver and bumper transforms, or an empty object without a usable starting
 * position.
 */
export async function loadStartCameras(
    files: GraphicsFiles,
    msn: MSN,
): Promise<{ driver?: mat4; bumper?: mat4 }> {
    let start: MSNObject | undefined;
    let chassis = 'vppirnha.vdf';
    for (const obj of msn.objects) {
        if (!(obj.flags & 0x10)) {
            continue;
        }
        const config = await loadVehicleConfig(files, obj.name);
        if (!config) {
            continue;
        }
        chassis = config.chassis;
        start = obj;
        break;
    }
    start ??=
        msn.objects.find((obj) => /^(?:spawn|#spawn1)$/i.test(obj.name)) ??
        msn.objects.find((obj) => /^#spawn\d+$/i.test(obj.name));
    if (!start) {
        return {};
    }

    const camera = mat4.create();
    objectWorldMatrix(camera, start);
    const bumper = mat4.translate(mat4.create(), camera, [0, 0.7, 3.5]);
    const vehicle = await files.get(chassis);
    const mount = vehicle && vehicleMount(vehicle, 40);
    if (mount) {
        mat4.mul(camera, camera, mount);
    }
    return {
        driver: mat4.rotateY(camera, camera, Math.PI),
        bumper: mat4.rotateY(bumper, bumper, Math.PI),
    };
}

/**
 * Decodes a vector-quantized texture with its codebook and falls back to a MAP texture.
 * @param fetch Mission graphics asset loader.
 * @param base Texture filename without extension.
 * @returns Image dimensions and palette indices, or `undefined` without a usable texture.
 */
export async function decodeIndexedTexture(fetch: GraphicsFiles, base: string) {
    const vqm = await fetch.get(base + '.vqm');
    if (vqm) {
        const cbk = await fetch.get(vqmCodebookName(vqm));
        const decoded = cbk && decodeVQMIndices(vqm, parseCBK(cbk));
        if (decoded) {
            return decoded;
        }
    }
    const map = await fetch.get(base + '.map');
    return map && decodeMAPIndices(map);
}

/**
 * Decodes a texture in the loader's selected color mode.
 * @param fetch Mission graphics asset loader.
 * @param base Texture filename without extension.
 * @param pal RGB triples for indexed source images.
 * @returns RGBA texture, or `undefined` if loading or decoding fails.
 */
export async function decodeTexture(
    fetch: GraphicsFiles,
    base: string,
    pal: Uint8Array,
): Promise<I76Texture | undefined> {
    try {
        const m16 = fetch.paletted ? undefined : await fetch.get(base + '.m16');
        if (m16) {
            return decodeM16(m16);
        }
        const d = await decodeIndexedTexture(fetch, base);
        return d && indicesToTexture(d.width, d.height, d.idx, pal);
    } catch {
        return undefined;
    }
}

async function assembleParts(
    fetch: GraphicsFiles,
    parts: Part[],
    paint?: Map<string, string>,
    mount?: { rot: number[]; pos: vec3 },
): Promise<Tri[]> {
    if (parts.length === 0) {
        return [];
    }
    const n2p = new Map<string, Part>();
    for (const pt of parts) {
        n2p.set(pt.name, pt);
    }
    const cache = new Map<string, { rot: number[]; pos: vec3 }>();
    const geoCache = new Map<string, Geo | undefined>();
    const tris: Tri[] = [];
    await Promise.all(
        [...new Set(parts.map((p) => p.name))].map(async (nm) => {
            const gbuf = await fetch.get(nm + '.geo');
            geoCache.set(nm, gbuf !== undefined ? parseGEO(gbuf) : undefined);
        }),
    );
    const origin = vec3.create();
    for (const part of parts) {
        const geo = geoCache.get(part.name);
        if (geo === undefined) {
            continue;
        }
        const w = worldXform(part.name, n2p, cache);
        const parkingLot = /lot[0-9]$/i.test(part.name);
        let wv = geo.verts.map((v) => xform(w.rot, w.pos, v));
        if (mount) {
            wv = wv.map((v) => xform(mount.rot, mount.pos, v));
        }
        let normals = geo.normals.map((n) => xform(w.rot, origin, n));
        if (mount) {
            normals = normals.map((n) => xform(mount.rot, origin, n));
        }
        let partCenter = xform(w.rot, w.pos, part.center);
        if (mount) {
            partCenter = xform(mount.rot, mount.pos, partCenter);
        }
        for (const face of geo.faces) {
            let faceNormal = xform(w.rot, origin, face.normal);
            if (mount) {
                faceNormal = xform(mount.rot, origin, faceNormal);
            }
            const tex = (paint?.get(face.tex.toUpperCase()) ?? face.tex).replace(/\.map$/i, '');
            for (let k = 1; k < face.fv.length - 1; k++) {
                const i0 = face.fv[0],
                    i1 = face.fv[k],
                    i2 = face.fv[k + 1];
                if (wv[i0] === undefined || wv[i1] === undefined || wv[i2] === undefined) {
                    continue;
                }
                tris.push({
                    p: [wv[i0], wv[i1], wv[i2]],
                    uv: [face.uvs[0], face.uvs[k], face.uvs[k + 1]],
                    normals: [
                        face.normalIndices[0],
                        face.normalIndices[k],
                        face.normalIndices[k + 1],
                    ].map((i) => normals[i] ?? origin),
                    tex,
                    faceNormal,
                    partCenter,
                    shadowBlend: face.shadowBlend,
                    colorKey: face.colorKey,
                    parkingLot,
                    rgb: face.rgb,
                });
            }
        }
    }
    return tris;
}

const SPAWN_CARS = [
    'vppirna1',
    'vjsovrn1',
    'vcvan1',
    'vfratlr1',
    'vcroyal1',
    'vcmanta1',
    'vcgcour1',
    'vleoprd1',
    'vfcoupe1',
    'vfypony1',
    'vdstag1',
    'vccameo1',
    'vfdclyd1',
    'vchacnd1',
];

function vehiclePaint(file: ArrayBufferSlice): Map<string, string> {
    const paint = new Map<string, string>();
    const chunk = readChunks(file.createDataView(), 0, file.byteLength).find(
        (c) => c.tag === 'VTFC',
    );
    if (!chunk || chunk.length < 29 + 91 * 13) {
        return paint;
    }
    const bind = (name: string, slot: number) => {
        const ref = readString(file, chunk.offs + 29 + slot * 13, 13);
        paint.set(name, ref.toUpperCase() === 'NULL' ? '' : ref);
    };
    for (const [group, version] of [1, 3, 5].entries()) {
        for (const [area, panel] of ['FT', 'MD', 'BK', 'TP'].entries()) {
            for (const [side, face] of ['FT', 'BK', 'RT', 'LF', 'TP', 'UN'].entries()) {
                bind(`V${version} ${panel} ${face}`, group * 26 + area * 6 + side);
            }
        }
        bind(`V${version} FB FT`, 24);
        bind(`V${version} BB BK`, 25);
    }
    bind('V1 BO DY', 90);
    return paint;
}

async function assembleVehicle(files: GraphicsFiles, config: VehicleConfig): Promise<Tri[]> {
    const [vdf, vtf] = await Promise.all([files.get(config.chassis), files.get(config.paint)]);
    if (!vdf || !vtf) {
        return [];
    }
    const paint = vehiclePaint(vtf);
    const view = vdf.createDataView();
    const mounts = readChunks(view, 0, vdf.byteLength).find((c) => c.tag === 'WLOC');
    const groups = [assembleParts(files, parseParts(vdf, 'VGEO', 100), paint)];
    if (mounts && mounts.length >= 6 * 56) {
        for (const [axle, name] of config.axles.entries()) {
            if (name === 'null' || !name) {
                continue;
            }
            const wheel = await files.get(name);
            if (!wheel) {
                continue;
            }
            for (let side = 0; side < 2; side++) {
                const p = mounts.offs + (axle * 2 + side) * 56;
                const parts = parseParts(wheel, 'WGEO', 100, side * 8);
                if (!parts.length || view.getUint32(p, true) === 0) {
                    continue;
                }
                const rot = Array.from({ length: 9 }, (_, i) =>
                    view.getFloat32(p + 4 + i * 4, true),
                );
                const pos = vec3.fromValues(
                    view.getFloat32(p + 40, true),
                    view.getFloat32(p + 44, true),
                    view.getFloat32(p + 48, true),
                );
                groups.push(assembleParts(files, parts, paint, { rot, pos }));
            }
        }
    }
    return (await Promise.all(groups)).flat();
}

interface AtlasRect {
    x: number;
    y: number;
    w: number;
    h: number;
}

function packAtlas(textures: Map<string, I76Texture>): {
    atlas: I76Texture;
    rects: Map<string, AtlasRect>;
    white: AtlasRect;
} {
    const PAD = 1;
    const items = [...textures.entries()].sort((a, b) => b[1].height - a[1].height);
    const area = items.reduce((sum, [, tex]) => sum + (tex.width + PAD) * (tex.height + PAD), 25);
    const ATLAS_W = Math.max(
        1024,
        ...items.map(([, tex]) => tex.width),
        2 ** Math.ceil(Math.log2(Math.sqrt(area))),
    );
    const rects = new Map<string, AtlasRect>();
    const white: AtlasRect = { x: 0, y: 0, w: 4, h: 4 };
    let shelfX = 4 + PAD,
        shelfY = 0,
        shelfH = 4;
    for (const [name, tex] of items) {
        if (shelfX + tex.width > ATLAS_W) {
            shelfY += shelfH + PAD;
            shelfX = 0;
            shelfH = 0;
        }
        rects.set(name, { x: shelfX, y: shelfY, w: tex.width, h: tex.height });
        shelfX += tex.width + PAD;
        shelfH = Math.max(shelfH, tex.height);
    }
    const ATLAS_H = Math.max(4, shelfY + shelfH);
    const rgba = new Uint8Array(ATLAS_W * ATLAS_H * 4);
    for (let i = 0; i < 4 * 4; i++) {
        const px = Math.floor(i / 4) * ATLAS_W + (i % 4);
        rgba[px * 4 + 0] = 255;
        rgba[px * 4 + 1] = 255;
        rgba[px * 4 + 2] = 255;
        rgba[px * 4 + 3] = 255;
    }
    for (const [name, tex] of items) {
        const r = rects.get(name)!;
        for (let y = 0; y < tex.height; y++) {
            for (let x = 0; x < tex.width; x++) {
                const s = (y * tex.width + x) * 4;
                const d = ((r.y + y) * ATLAS_W + (r.x + x)) * 4;
                rgba[d] = tex.rgba[s];
                rgba[d + 1] = tex.rgba[s + 1];
                rgba[d + 2] = tex.rgba[s + 2];
                rgba[d + 3] = tex.rgba[s + 3];
            }
        }
    }
    return { atlas: { width: ATLAS_W, height: ATLAS_H, rgba }, rects, white };
}

function fitBridgeToBanks(
    obj: MSNObject,
    tris: Tri[],
    sample: (gx: number, gz: number) => number,
): MSNObject | undefined {
    let min = Infinity,
        max = -Infinity;
    for (const tri of tris) {
        if (tri.tex.toLowerCase() !== 'eb_1rd_1') {
            continue;
        }
        for (const v of tri.p) {
            if (Math.abs(v[1]) > 0.01) {
                continue;
            }
            const [x, y, z] = xform(obj.rotation, obj.position, v);
            const lift =
                sample(Math.round(x / TERRAIN_SPACING), Math.round(z / TERRAIN_SPACING)) *
                    TERRAIN_HEIGHT_SCALE -
                y;
            min = Math.min(min, lift);
            max = Math.max(max, lift);
        }
    }
    if (!Number.isFinite(min) || min <= TERRAIN_HEIGHT_SCALE || max - min >= TERRAIN_HEIGHT_SCALE) {
        return;
    }
    return { ...obj, position: vec3.add(vec3.create(), obj.position, [0, min, 0]) };
}

/**
 * Assembles scenery and vehicles in scene coordinates.
 * @param fetch Mission graphics asset loader.
 * @param msn Mission with object placements and road geometry.
 * @param pal Mission palette as RGB triples.
 * @param centerX World X coordinate of the scene origin.
 * @param centerZ World Z coordinate of the scene origin.
 * @param sampleHeight Optional raw height lookup at integer terrain grid coordinates for
 * terrain-dependent geometry.
 * @returns Geometry, texture atlas and lighting for placed models, or `undefined` without drawable
 * geometry.
 */
export async function buildModels(
    fetch: GraphicsFiles,
    msn: MSN,
    pal: Uint8Array,
    centerX: number,
    centerZ: number,
    sampleHeight?: (gx: number, gz: number) => number,
): Promise<BuiltMesh | undefined> {
    const placed: (Tri & { light: number[] })[] = [];
    const light = missionLight(msn.hour);
    const sx = -light.strength * light.x,
        sy = -light.strength * light.y;

    const intersections = new Map<string, string>();
    const junctionFaces: BuiltMesh['junctionFaces'] = [];
    const modelCache = new Map<string, Tri[]>();
    const lightDefs = new Map<string, NonNullable<ReturnType<typeof readModelLight>>>();
    const headlightMounts = new Map<string, mat4>();
    let spawnIndex = 0;
    const models = msn.objects.map((obj) => {
        const name = obj.name.toLowerCase();
        return name === 'spawn' ? SPAWN_CARS[spawnIndex++ % SPAWN_CARS.length] : name;
    });
    await Promise.all(
        [...new Set(models)].map(async (name) => {
            try {
                if (name === 'ag11drvr') {
                    const chassis = await fetch.get('vagrappl.vdf');
                    if (chassis) {
                        modelCache.set(
                            name,
                            await assembleParts(
                                fetch,
                                parseParts(chassis, 'VGEO', 100).filter(
                                    (p) => p.name.toLowerCase() === name,
                                ),
                            ),
                        );
                    }
                    return;
                }
                const sdf = await fetch.get(name + '.sdf');
                let lightFile = sdf;
                if (sdf) {
                    const header = readChunks(sdf.createDataView(), 0, sdf.byteLength).find(
                        (c) => c.tag === 'SDFC',
                    );
                    const type = header
                        ? readString(sdf, header.offs, Math.min(header.length, 32))
                        : '';
                    if (type.startsWith('Intersection')) {
                        intersections.set(name, type);
                    }
                    modelCache.set(name, await assembleParts(fetch, parseParts(sdf, 'SGEO', 120)));
                } else {
                    const config = await loadVehicleConfig(fetch, name);
                    if (config) {
                        modelCache.set(name, await assembleVehicle(fetch, config));
                        if (!light.daylight && sampleHeight) {
                            lightFile = await fetch.get(config.chassis);
                            const mount = lightFile && vehicleMount(lightFile, 38);
                            if (mount) {
                                headlightMounts.set(name, mount);
                            }
                        }
                    }
                }
                if (!light.daylight && sampleHeight && lightFile) {
                    const def = readModelLight(lightFile);
                    if (def) {
                        lightDefs.set(name, def);
                    }
                }
            } catch (e) {
                console.warn('Unable to load Interstate 76 model', name, e);
            }
        }),
    );
    const lamps = msn.objects
        .flatMap((obj) => {
            const def = lightDefs.get(obj.name.toLowerCase());
            return def && sampleHeight ? [placeModelLight(def, obj, sampleHeight)] : [];
        })
        .slice(0, 512);
    const shadowVerts: number[] = [];
    const shadowRanges: BuiltMesh['shadowRanges'] = [];
    const modelCenters = new Map<Tri[], vec3>();
    const headlightPlacements: HeadlightPlacement[] = [];
    const direction = vec3.fromValues(light.x, light.y, 0);
    const placements: BuiltMesh['placements'] = [];
    const place = (obj: MSNObject, tris: Tri[], owner: MSNObject): void => {
        if (tris.length === 0) {
            return;
        }
        const junction = intersections.has(obj.name.toLowerCase());
        let placement: BuiltMesh['placements'][number] | undefined;
        let currentFace: vec3 | undefined;
        const r = obj.rotation;
        const sun = vec3.fromValues(
            r[0] * sx + r[1] * sy,
            r[3] * sx + r[4] * sy,
            r[6] * sx + r[7] * sy,
        );

        for (const tri of tris) {
            const light = tri.normals.map((n) => Math.max(0, vec3.dot(n, sun)));
            const decal = junction || !!tri.parkingLot;
            if (
                !placement ||
                placement.decal !== decal ||
                (decal && currentFace !== tri.faceNormal)
            ) {
                if (placement) {
                    placement.count = placed.length * 3 - placement.start;
                }
                placement = { start: placed.length * 3, count: 0, bounds: new AABB(), decal };
                currentFace = tri.faceNormal;
                placements.push(placement);
            }
            const bounds = placement.bounds;
            const p: [vec3, vec3, vec3] = [
                xform(obj.rotation, obj.position, tri.p[0]),
                xform(obj.rotation, obj.position, tri.p[1]),
                xform(obj.rotation, obj.position, tri.p[2]),
            ];
            if (decal) {
                const points = (placement.decalPoints ??= []);
                for (let i = points.length ? 2 : 0; i < p.length; i++) {
                    points.push(vec3.fromValues(p[i][0] - centerX, p[i][1], p[i][2] - centerZ));
                }
            }
            if (placement.decal && sampleHeight) {
                if (junction) {
                    junctionFaces.push(p);
                }
                drapeRoadTriangle(
                    p.map((v, i) => [v[0], v[2], ...tri.uv[i], light[i]]),
                    TERRAIN_SPACING,
                    TERRAIN_HEIGHT_SCALE,
                    sampleHeight,
                    (face) => {
                        const verts = face.map(([x, y, z]) =>
                            vec3.fromValues(x - centerX, y, z - centerZ),
                        );
                        for (const v of verts) {
                            bounds.unionPoint(v);
                        }
                        for (let k = 2; k < face.length; k++) {
                            const uv = (j: number): [number, number] => [face[j][3], face[j][4]];
                            placed.push({
                                ...tri,
                                p: [verts[0], verts[k - 1], verts[k]],
                                uv: [uv(0), uv(k - 1), uv(k)],
                                light: [face[0][5]!, face[k - 1][5]!, face[k][5]!],
                            });
                        }
                    },
                    () => true,
                );
                continue;
            }
            if (tri.tex.toLowerCase() === 'eb_1rd_1') {
                junctionFaces.push([vec3.clone(p[0]), vec3.clone(p[1]), vec3.clone(p[2])]);
            }
            for (const v of p) {
                v[0] -= centerX;
                v[2] -= centerZ;
                bounds.unionPoint(v);
            }
            placed.push({ ...tri, p, light });
        }
        if (sampleHeight && !junction) {
            let localCenter = modelCenters.get(tris);
            if (!localCenter) {
                const bounds = new AABB();
                for (const tri of tris) {
                    for (const v of tri.p) {
                        bounds.unionPoint(v);
                    }
                }
                localCenter = vec3.create();
                bounds.centerPoint(localCenter);
                modelCenters.set(tris, localCenter);
            }
            const center = xform(r, obj.position, localCenter);
            const mount = headlightMounts.get(obj.name.toLowerCase());
            if (mount) {
                let radius = 0;
                for (const tri of tris) {
                    for (const v of tri.p) {
                        radius = Math.max(radius, vec3.squaredDistance(v, localCenter));
                    }
                }
                const owner = {
                    center: vec3.fromValues(center[0] - centerX, center[1], center[2] - centerZ),
                    radius: Math.sqrt(radius),
                };
                headlightPlacements.push({ obj, mount, owner });
            }
            const project = (dir: vec3): ShadowGeometry => {
                const start = shadowVerts.length / 4,
                    bounds = new AABB();
                const local = vec3.fromValues(
                    r[0] * dir[0] + r[1] * dir[1] + r[2] * dir[2],
                    r[3] * dir[0] + r[4] * dir[1] + r[5] * dir[2],
                    r[6] * dir[0] + r[7] * dir[1] + r[8] * dir[2],
                );
                let lastPart: vec3 | undefined,
                    plane: ReturnType<typeof shadowPlane> = null;
                for (const tri of tris) {
                    if (
                        tri.parkingLot ||
                        (tri.colorKey && obj.objectType !== 9) ||
                        vec3.dot(tri.faceNormal, local) < 0
                    ) {
                        continue;
                    }
                    if (tri.partCenter !== lastPart) {
                        plane = shadowPlane(
                            xform(r, obj.position, tri.partCenter),
                            dir,
                            sampleHeight,
                        );
                        lastPart = tri.partCenter;
                    }
                    if (!plane) {
                        continue;
                    }
                    const alpha = obj.objectType === 9 && !tri.shadowBlend ? 1 : 191 / 255;
                    for (const point of tri.p) {
                        const v = xform(r, obj.position, point);
                        const projected = vec3.subtract(vec3.create(), v, plane.point);
                        const distance = vec3.dot(projected, plane.normal) / plane.divisor;
                        vec3.scaleAndAdd(projected, v, dir, -distance);
                        projected[0] -= centerX;
                        projected[2] -= centerZ;
                        bounds.unionPoint(projected);
                        shadowVerts.push(projected[0], projected[1], projected[2], alpha);
                    }
                }
                return { start, count: shadowVerts.length / 4 - start, bounds };
            };
            const base = project(direction);
            const candidates = lamps
                .flatMap((lamp, index) => {
                    const hit =
                        lamp.owner === owner
                            ? undefined
                            : shadowLight(center, lamp, 1.5 * light.strength);
                    return hit ? [{ ...hit, index }] : [];
                })
                .sort((a, b) => b.strength - a.strength);
            const alternatives = candidates.map((c) => ({
                ...project(c.direction),
                lamp: c.index,
            }));
            if (base.count || alternatives.some((a) => a.count)) {
                center[0] -= centerX;
                center[2] -= centerZ;
                shadowRanges.push({ ...base, alternatives, center });
            }
        }
        if (placement) {
            placement.count = placed.length * 3 - placement.start;
        }
    };
    const ends = msn.roads.flatMap((road) => {
        const p = road.points,
            last = p.length - 1;
        return [
            ...(road.startsRoad ? [{ end: p[0], adj: p[1] }] : []),
            ...(road.endsRoad ? [{ end: p[last], adj: p[last - 1] }] : []),
        ];
    });
    msn.objects.forEach((obj, i) => {
        const triangles = modelCache.get(models[i]);
        if (triangles) {
            const type = intersections.get(models[i]);
            const fitted = type
                ? fitJunctionPlacement(obj, type, ends)
                : sampleHeight && models[i].startsWith('bebridg')
                  ? fitBridgeToBanks(obj, triangles, sampleHeight)
                  : undefined;
            place(fitted ?? obj, triangles, obj);
        }
    });
    if (placed.length === 0) {
        return undefined;
    }

    const texNames = new Set<string>();
    for (const t of placed) {
        if (t.tex) {
            texNames.add(t.tex.toLowerCase());
        }
    }
    const decoded = new Map<string, I76Texture>();
    const aliases = new Map<string, string>();
    const images = new Map<string, Promise<I76Texture | undefined>>();
    const load = (name: string): Promise<I76Texture | undefined> => {
        let image = images.get(name);
        if (!image) {
            image = decodeTexture(fetch, name, pal);
            images.set(name, image);
        }
        return image;
    };
    const animation = new Map<string, { count: number; rate: number }>();
    await Promise.all(
        [...texNames].map(async (name) => {
            let first = name;
            if (name.endsWith('.tmt')) {
                const table = await fetch.get(name);
                if (!table || table.byteLength < 72) {
                    return;
                }
                first = readString(table, 64, 8).toLowerCase();
                const v = table.createDataView(),
                    count = v.getUint32(24, true),
                    rate = v.getFloat32(40, true);
                if (
                    v.getUint32(20, true) === 1 &&
                    (v.getUint32(44, true) & 3) === 3 &&
                    count > 1 &&
                    64 + count * 8 <= table.byteLength &&
                    Number.isFinite(rate) &&
                    rate > 0
                ) {
                    const frames = await Promise.all(
                        Array.from({ length: count }, (_, i) =>
                            load(readString(table, 64 + i * 8, 8).toLowerCase()),
                        ),
                    );
                    const base = frames[0];
                    if (
                        base &&
                        frames.every((f) => f && f.width === base.width && f.height === base.height)
                    ) {
                        const width = base.width * count,
                            height = base.height;
                        const rgba = new Uint8Array(width * height * 4);
                        frames.forEach((f, i) => {
                            const row = base.width * 4;
                            for (let y = 0; y < height; y++) {
                                rgba.set(
                                    f!.rgba.subarray(y * row, (y + 1) * row),
                                    y * width * 4 + i * row,
                                );
                            }
                        });
                        decoded.set(name, { width, height, rgba });
                        animation.set(name, { count, rate });
                        return;
                    }
                }
            }
            aliases.set(name, first);
            const tex = await load(first);
            if (tex && tex.width > 0 && tex.height > 0) {
                decoded.set(first, tex);
            }
        }),
    );
    const { atlas, rects, white } = packAtlas(decoded);

    const colorCache = new Uint8Array(32 ** 3).fill(0xff);
    const paletteIndex = ([r, g, b]: Tri['rgb']): number => {
        const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
        if (colorCache[key] !== 0xff) {
            return colorCache[key];
        }
        let best = 0,
            distance = Infinity;
        for (let i = 0; i < 0xff; i++) {
            const d = (r - pal[i * 3]) ** 2 + (g - pal[i * 3 + 1]) ** 2 + (b - pal[i * 3 + 2]) ** 2;
            if (d < distance) {
                best = i;
                distance = d;
            }
        }
        return (colorCache[key] = best);
    };
    const out = new Float32Array(placed.length * 3 * 17);
    let o = 0;
    const localUV = (uv: number): number => (Math.abs(uv) < 0x1000000 ? uv : uv > 0 ? 1 : 0);
    for (const t of placed) {
        const name = t.tex.toLowerCase(),
            rect = rects.get(aliases.get(name) ?? name) ?? white;
        const anim = animation.get(name),
            count = anim?.count ?? 1,
            width = rect.w / count;
        const color = 3 * paletteIndex(t.rgb);
        for (let i = 0; i < 3; i++) {
            const p = t.p[i];
            out[o++] = p[0];
            out[o++] = p[1];
            out[o++] = p[2];
            out[o++] = localUV(t.uv[i][0]);
            out[o++] = localUV(t.uv[i][1]);
            out[o++] = rect === white ? pal[color] / 255 : 1;
            out[o++] = rect === white ? pal[color + 1] / 255 : 1;
            out[o++] = rect === white ? pal[color + 2] / 255 : 1;
            out[o++] = t.colorKey ? 1 : 0;
            out[o++] = (rect.x + 0.5) / atlas.width;
            out[o++] = (rect.y + 0.5) / atlas.height;
            out[o++] = (width - 1) / atlas.width;
            out[o++] = (rect.h - 1) / atlas.height;
            out[o++] = width / atlas.width;
            out[o++] = count;
            out[o++] = anim?.rate ?? 0;
            out[o++] = t.light[i];
        }
    }
    const headlights = await buildHeadlights(fetch, headlightPlacements, centerX, centerZ);
    return {
        verts: out,
        atlas,
        placements,
        junctionFaces,
        headlights,
        shadows: new Float32Array(shadowVerts),
        shadowRanges,
        lamps: lamps.map((l) => ({
            center: vec3.fromValues(
                l.position[0] - centerX,
                l.position[1],
                l.position[2] - centerZ,
            ),
            radius: l.radius,
        })),
        shadowPalette: pal.subarray(254 * 3, 255 * 3),
    };
}
