import { vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { F3DEX_GBI as G, MODIFYVTX_Locations, RSP_Geometry } from '../BanjoKazooie/f3dex.js';
import { F3DEX2_GBI as G2, RSP_Geometry as Geometry2 } from '../PokemonSnap/f3dex2.js';
import { decompress } from '../Common/Compression/LZSS.js';
import { decodeTex_I8, decodeTex_RGBA16, ImageFormat, ImageSize } from '../Common/N64/Image.js';
import { TileState, getTileWidth, getTileHeight } from '../Common/N64/RDP.js';
import { calcTextureScaleForShift } from '../Common/N64/RSP.js';
import { RiderSkin } from './Rider.js';
import { assert } from '../util.js';
import {
    decodeIndexed,
    readTLUT,
    type LevelMesh,
    type LevelTexture,
    type Vertex,
} from './Level.js';

/**
 * Builds the Probe logo ring from its model and paired color and opacity artwork.
 * @param model Source model used to build the geometry.
 * @param spectrum Color texture for the Probe logo ring.
 * @param opacity Packed opacity mask paired with the spectrum texture.
 * @returns Ring meshes and decoded textures.
 * @throws If the color texture or opacity mask is truncated.
 */
export function readProbeRing(
    model: ArrayBufferSlice,
    spectrum: ArrayBufferSlice,
    opacity: ArrayBufferSlice,
): {
    /** Indexed geometry for the decoded artwork. */
    meshes: LevelMesh[];
    /** Decoded images referenced by the returned meshes. */
    textures: LevelTexture[];
} {
    const meshes: LevelMesh[] = [];
    const textures: LevelTexture[] = [];
    appendModel(model, 'Probe ring', meshes, textures, false, false, 0, false, true);
    const width = 64;
    const height = 8;
    assert(spectrum.byteLength >= width * height * 2 && opacity.byteLength >= width * height);
    const color = new Uint8Array(width * height * 4);
    const mask = new Uint8Array(color.length);
    decodeTex_RGBA16(color, spectrum.createDataView(), 0, width, height);
    decodeTex_I8(mask, opacity.createDataView(), 0, width, height);
    textures.push(
        { key: 0, name: 'Probe ring / Spectrum', width, height, pixels: color },
        { key: 1, name: 'Probe ring / Opacity', width, height, pixels: mask },
    );
    for (const mesh of meshes) {
        mesh.texture = 0;
        mesh.alphaTexture = 1;
    }
    return { meshes, textures };
}

/**
 * Decodes a menu bike and its pivot for preview rotation.
 * @param file Source resource containing the encoded data.
 * @param name Display name used to identify the asset.
 * @param centerBike Recenters bike geometry for the standalone preview.
 * @returns Bike meshes, textures and preview pivot.
 */
export function readMenuBike(
    file: ArrayBufferSlice,
    name: string,
    centerBike: boolean,
): {
    /** Indexed geometry grouped by material. */
    meshes: LevelMesh[];
    /** Texture images referenced by the meshes. */
    textures: LevelTexture[];
    /** Model-space point about which the preview rotates. */
    pivot: vec3;
} {
    const model = decompress(file.createDataView(4), file.createDataView().getUint32(0));
    const view = model.createDataView();
    const origins = (view.getUint32(0) & 0xffffff) + 24;
    const pivot = vec3.create();
    for (let j = 0; j < 3; j++) {
        pivot[j] = (view.getFloat32(origins + j * 4) + view.getFloat32(origins + 12 + j * 4)) / 2;
    }
    const meshes: LevelMesh[] = [];
    const textures: LevelTexture[] = [];
    appendModel(model, name, meshes, textures, false, false, undefined, centerBike);
    return { meshes, textures, pivot };
}

/**
 * Decompresses a vehicle resource and appends its decoded geometry and textures.
 * @param file Source resource containing the encoded data.
 * @param name Display name used to identify the asset.
 * @param meshes Decoded geometry grouped by material.
 * @param textures Decoded textures referenced by the geometry.
 * @param pc Selects little-endian XG2 PC model data.
 * @param rider Enables skeletal skin bindings for a rider model.
 * @param sceneList Optional display list selector for multi-part scene models.
 * @param centerBike Recenters bike geometry for the standalone preview.
 * @returns Skin bindings when the resource is a skinned rider.
 * @throws If the vehicle resource has an invalid LZSS archive header.
 */
export function appendVehicle(
    file: ArrayBufferSlice,
    name: string,
    meshes: LevelMesh[],
    textures: LevelTexture[],
    pc = false,
    rider = false,
    sceneList?: number,
    centerBike = false,
): RiderSkin | undefined {
    const header = file.createDataView();
    if (rider) {
        pc = header.getUint32(0, true) === 1;
        assert(header.getUint32(0, pc) === 1 && header.getUint32(12, pc) === 0x4c5a5353);
    }
    const model = rider
        ? decompress(
              file.createDataView(header.getUint32(8, pc), header.getUint32(20, pc)),
              header.getUint32(16, pc),
          )
        : decompress(file.createDataView(4), header.getUint32(0, pc));
    return appendModel(model, name, meshes, textures, pc, rider, sceneList, centerBike);
}

/**
 * Decodes the selected display list and appends model geometry and textures.
 * @param model Source model used to build the geometry.
 * @param name Display name used to identify the asset.
 * @param meshes Decoded geometry grouped by material.
 * @param textures Decoded textures referenced by the geometry.
 * @param pc Selects little-endian XG2 PC model data.
 * @param rider Enables skeletal skin bindings for a rider model.
 * @param sceneList Optional display list selector for multi-part scene models.
 * @param centerBike Recenters bike geometry for the standalone preview.
 * @param f3dex2 Selects the F3DEX2 microcode command layout.
 * @returns Skin bindings when the decoded model includes a rider skeleton.
 * @throws If the display lists, vertex indices or texture data use an unsupported layout.
 */
export function appendModel(
    model: ArrayBufferSlice,
    name: string,
    meshes: LevelMesh[],
    textures: LevelTexture[],
    pc: boolean,
    rider: boolean,
    sceneList?: number,
    centerBike = false,
    f3dex2 = rider && !pc,
): RiderSkin | undefined {
    const view = model.createDataView();
    const word = (at: number) => view.getUint32(at, pc);
    const pointer = (at: number) => word(at) & 0xffffff;
    const root = pointer(0);
    const geometryFlags = f3dex2 ? Geometry2 : RSP_Geometry;
    const riderSkin = rider ? new RiderSkin(view, pointer, pc) : undefined;
    const smallRoot = pc && /^Enemy[1-7]$/i.test(name);
    const paletteAt = root + (pc ? (smallRoot ? 40 : 44) : 16);
    const tiles = Array.from({ length: 8 }, () => new TileState());
    const sources = new Map<number, { address: number; rowBytes: number }>();
    const images = new Map<string, number>();
    const vertices: Vertex[] = [];
    let originX = 0;
    let originY = 0;
    let originZ = 0;
    let imageAddress = 0;
    let imageWidth = 0;
    let imageSize = 0;
    const firstMesh = meshes.length;
    let firstCullChange: number | undefined;
    let geometry = 0;
    let textured = true;
    let scaleS = 0.5;
    let scaleT = 0.5;
    let reflection = false;
    let material: LevelMesh | undefined;
    const prefix = name;
    let primitiveColor = 0xffffffff;
    let primitiveFill = false;
    let wipe = false;

    function texture(index: number): number {
        const tile = tiles[index];
        const source = sources.get(tile.tmem)!;
        const intensity = tile.fmt === ImageFormat.G_IM_FMT_I;
        const palette = sources.get(0x100 + tile.palette * 16);
        const key = [
            source.address,
            palette?.address,
            tile.fmt,
            tile.siz,
            tile.uls,
            tile.ult,
            tile.lrs,
            tile.lrt,
        ].join('/');
        let id = images.get(key);
        if (id === undefined) {
            const width = wipe ? imageWidth : getTileWidth(tile);
            const height = getTileHeight(tile);
            let pixels: Uint8Array;
            if (intensity) {
                assert(tile.siz === ImageSize.G_IM_SIZ_8b);
                pixels = new Uint8Array(4 * width * height);
                decodeTex_I8(
                    pixels,
                    view,
                    source.address & 0xffffff,
                    width,
                    height,
                    source.rowBytes / 8,
                );
            } else {
                assert(palette !== undefined);
                const tlut = readTLUT(model, palette.address & 0xffffff, tile.siz, pc);
                pixels = decodeIndexed(
                    model,
                    source.address & 0xffffff,
                    width,
                    height,
                    tile.siz,
                    tlut,
                    source.rowBytes / 8,
                );
            }
            id = textures.length;
            textures.push({
                key: id,
                name: `${prefix} / ${source.address.toString(16)}`,
                width,
                height,
                pixels,
            });
            images.set(key, id);
        }
        return id;
    }

    function triangle(command: number): void {
        if (!material) {
            const secondary =
                reflection &&
                sceneList === undefined &&
                !centerBike &&
                !rider &&
                pointer(paletteAt) !== 0;
            material = {
                texture: textured && !primitiveFill ? texture(0) : null,
                alphaTexture: secondary ? texture(1) : undefined,
                primitiveColor: primitiveFill || wipe ? primitiveColor : undefined,
                riderSkin,
                wipe,
                translucent: wipe,
                vehicle:
                    sceneList !== undefined
                        ? 'scene'
                        : rider
                          ? 'rider'
                          : pc
                            ? 'xg2Bike'
                            : 'xg1Bike',
                texGen: geometry & geometryFlags.G_TEXTURE_GEN ? [scaleS, scaleT] : undefined,
                doubleSided: !(geometry & geometryFlags.G_CULL_BACK),
                vertices: [],
                indices: [],
            };
            meshes.push(material);
        }
        const tile = tiles[0];
        for (const shift of [16, 8, 0]) {
            const v = vertices[((command >>> shift) & 0xff) >>> 1];
            material.indices.push(material.vertices.length);
            material.vertices.push({
                ...v,
                s: v.s * 2 * scaleS * calcTextureScaleForShift(tile.shifts) - tile.uls * 16,
                t: v.t * 2 * scaleT * calcTextureScaleForShift(tile.shiftt) - tile.ult * 16,
            });
        }
    }

    function run(address: number, depth = 0): void {
        assert(depth < 16);
        if ([4, 6, 7, 8].includes(address >>> 24)) {
            if (!pc && sceneList !== undefined) {
                wipe = address >>> 24 === 6;
                if (wipe) {
                    primitiveColor = 0xff0000ff;
                }
            } else {
                reflection = address >>> 24 === 6;
            }
            material = undefined;
            return;
        }
        assert(address >>> 24 === 5);
        for (let at = address & 0xffffff; ; at += 8) {
            const w0 = word(at);
            const w1 = word(at + 4);
            const tile = tiles[(w1 >>> 24) & 7];
            const opcode = w0 >>> 24;
            switch (f3dex2 && opcode === G2.G_TRI2 ? G.G_TRI2 : opcode) {
                case G2.G_ENDDL:
                case G.G_ENDDL:
                    return;
                case G2.G_DL:
                case G.G_DL:
                    run(w1, depth + 1);
                    if (((w0 >>> 16) & 0xff) === 1) {
                        return;
                    }
                    break;
                case G2.G_VTX:
                case G.G_VTX: {
                    const vertexOp2 = opcode === G2.G_VTX;
                    const count = vertexOp2 ? (w0 >>> 12) & 0xff : (w0 >>> 10) & 63;
                    const first = vertexOp2 ? ((w0 >>> 1) & 0x7f) - count : (w0 >>> 17) & 63;
                    for (let i = 0; i < count; i++) {
                        const p = (w1 & 0xffffff) + 16 * i;
                        if (w1 >>> 24 === 8) {
                            assert(rider && p / 16 < word(pointer(4)));
                            const index = view.getUint16(pointer(8) + p / 8, pc);
                            const pos = pointer(12) + index * 6;
                            const st = pointer(16) + p / 4;
                            const normal = pointer(20) + index * 3;
                            vertices[first + i] = {
                                skinIndex: index,
                                x: view.getInt16(pos, pc),
                                y: view.getInt16(pos + 2, pc),
                                z: view.getInt16(pos + 4, pc),
                                s: ((view.getInt16(st, pc) * 2) << 16) >> 16,
                                t: ((view.getInt16(st + 2, pc) * 2) << 16) >> 16,
                                r: view.getInt8(normal),
                                g: -view.getInt8(normal + 2),
                                b: view.getInt8(normal + 1),
                                a: 255,
                            };
                        } else {
                            assert(w1 >>> 24 === 5);
                            vertices[first + i] = {
                                x: originX + view.getInt16(p, pc),
                                y: originY + view.getInt16(p + 2, pc),
                                z: originZ + view.getInt16(p + 4, pc),
                                s: view.getInt16(p + 8, pc),
                                t: view.getInt16(p + 10, pc),
                                r: view.getInt8(p + 12),
                                g: view.getInt8(p + 13),
                                b: view.getInt8(p + 14),
                                a: view.getUint8(p + 15),
                            };
                        }
                    }
                    break;
                }
                case G2.G_MODIFYVTX:
                case G.G_MODIFYVTX: {
                    assert(((w0 >>> 16) & 255) === MODIFYVTX_Locations.G_MWO_POINT_ST);
                    const v = vertices[(w0 & 0xffff) >>> 1];
                    v.postScaleST = true;
                    v.s = (w1 >> 16) / scaleS;
                    v.t = ((w1 << 16) >> 16) / scaleT;
                    break;
                }
                case G2.G_TRI1:
                    triangle(w0);
                    break;
                case G.G_TRI2:
                    triangle(w0);
                    triangle(w1);
                    break;
                case G.G_TRI1:
                    triangle(w1);
                    break;
                case G.G_TEXTURE:
                    textured = (w0 & 0xff) !== 0;
                    scaleS = (w1 >>> 16) / 65536;
                    scaleT = (w1 & 0xffff) / 65536;
                    material = undefined;
                    break;
                case G2.G_GEOMETRYMODE:
                    geometry = (geometry & (w0 & 0x00ffffff)) | w1;
                    material = undefined;
                    break;
                case G.G_SETGEOMETRYMODE:
                case G.G_CLEARGEOMETRYMODE:
                    if (w1 & geometryFlags.G_CULL_BACK) {
                        firstCullChange ??= meshes.length;
                    }
                    geometry = opcode === G.G_SETGEOMETRYMODE ? geometry | w1 : geometry & ~w1;
                    material = undefined;
                    break;
                case 0xac:
                case 0xad:
                    sources.set(0x100, { address: w1, rowBytes: 0 });
                    material = undefined;
                    break;
                case 0xa7:
                case 0xae: {
                    const format = (w0 >>> 16) & 0xff;
                    textured = true;
                    primitiveFill = false;
                    const width = (w0 >>> 8) & 255;
                    const height = w0 & 255;
                    tiles[0].set(
                        ImageFormat.G_IM_FMT_CI,
                        (format >>> 2) & 3,
                        0,
                        0,
                        0,
                        format >>> 6,
                        0,
                        0,
                        (format >>> 4) & 3,
                        0,
                        0,
                    );
                    tiles[0].setSize(0, 0, 4 * (width - 1), 4 * (height - 1));
                    sources.set(0, { address: w1, rowBytes: 0 });
                    material = undefined;
                    break;
                }
                case G.G_SETCOMBINE:
                    assert(
                        (w0 === 0xfc327fff && w1 === 0xfffffc38) ||
                            (w0 === 0xfc127fff && w1 === 0xfffff238),
                    );
                    primitiveFill = w0 === 0xfc327fff;
                    textured = !primitiveFill;
                    material = undefined;
                    break;
                case G.G_SETPRIMCOLOR:
                    primitiveColor = w1;
                    material = undefined;
                    break;
                case 0xaa:
                    assert(w1 === 9 || w1 === 10);
                    primitiveFill = w1 === 10;
                    material = undefined;
                    break;
                case G.G_SETTIMG:
                    imageAddress = w1;
                    imageWidth = (w0 & 0xfff) + 1;
                    imageSize = (w0 >>> 19) & 3;
                    break;
                case G.G_SETTILE:
                    tile.set(
                        (w0 >>> 21) & 7,
                        (w0 >>> 19) & 3,
                        (w0 >>> 9) & 511,
                        w0 & 511,
                        (w1 >>> 20) & 15,
                        (w1 >>> 18) & 3,
                        (w1 >>> 14) & 15,
                        (w1 >>> 10) & 15,
                        (w1 >>> 8) & 3,
                        (w1 >>> 4) & 15,
                        w1 & 15,
                    );
                    material = undefined;
                    break;
                case G.G_SETTILESIZE:
                    tile.setSize((w0 >>> 12) & 4095, w0 & 4095, (w1 >>> 12) & 4095, w1 & 4095);
                    material = undefined;
                    break;
                case G.G_LOADBLOCK:
                case G.G_LOADTLUT:
                    sources.set(tile.tmem, { address: imageAddress, rowBytes: 0 });
                    material = undefined;
                    break;
                case G.G_LOADTILE: {
                    const rowBytes = (imageWidth * (4 << imageSize)) / 8;
                    const start =
                        ((w0 & 4095) / 4) * rowBytes +
                        ((((w0 >>> 12) & 4095) / 4) * (4 << imageSize)) / 8;
                    sources.set(tile.tmem, { address: imageAddress + start, rowBytes });
                    if (f3dex2) {
                        textured = true;
                    }
                    material = undefined;
                    break;
                }
                case 0x00:
                case G2.G_MOVEWORD:
                case G2.G_CULLDL:
                case G.G_CULLDL:
                case G.G_MOVEWORD:
                case G.G_SETOTHERMODE_H:
                case G.G_RDPTILESYNC:
                case G.G_RDPPIPESYNC:
                case G.G_RDPLOADSYNC:
                    break;
                default:
                    throw new Error(
                        `Unknown ${prefix} display-list opcode ${(w0 >>> 24).toString(16)}`,
                    );
            }
        }
    }

    if (sceneList !== undefined) {
        geometry = geometryFlags.G_LIGHTING | geometryFlags.G_CULL_BACK;
        textured = false;
        run(word((pc || f3dex2 ? 0 : root) + 4 * sceneList));
        return;
    }
    if (rider) {
        geometry = geometryFlags.G_LIGHTING | geometryFlags.G_CULL_BACK;
        run(word(0));
        return riderSkin;
    }
    if (pointer(paletteAt)) {
        tiles[1].set(ImageFormat.G_IM_FMT_CI, ImageSize.G_IM_SIZ_4b, 2, 0x80, 1, 0, 4, 0, 0, 5, 14);
        tiles[1].setSize(0, 0, 31 * 4, 15 * 4);
        sources.set(0x110, { address: word(paletteAt), rowBytes: 0 });
        sources.set(0x80, { address: word(paletteAt + 4), rowBytes: 0 });
    }
    const center = [0, 0, 0];
    if (centerBike) {
        for (let i = 0; i < 3; i++) {
            center[i] =
                (view.getFloat32(paletteAt + 8 + 4 * i, pc) +
                    view.getFloat32(paletteAt + 20 + 4 * i, pc)) *
                0.5;
        }
    }
    for (let part = 0; part < 3; part++) {
        const address = word(root + 4 * part);
        if (!address) {
            continue;
        }
        if (part > 0) {
            const pivot = paletteAt + 8 + (part - 1) * 12;
            originX = view.getFloat32(pivot, pc);
            originY = view.getFloat32(pivot + 4, pc);
            originZ = view.getFloat32(pivot + 8, pc);
        }
        originX -= center[0];
        originY -= center[1];
        originZ -= center[2];
        reflection = false;
        material = undefined;
        run(address);
    }
    if (
        !pc &&
        centerBike &&
        firstCullChange !== undefined &&
        geometry & geometryFlags.G_CULL_BACK
    ) {
        for (let i = firstMesh; i < firstCullChange; i++) {
            meshes[i].cullOnRepeat = true;
        }
    }
    return undefined;
}
