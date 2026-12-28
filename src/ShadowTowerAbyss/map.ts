import { mat3, mat4, vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import * as GS from '../Common/PS2/GS.js';
import { setMatrixTranslation } from '../MathHelpers.js';
import { align, assert, assertExists, readString } from '../util.js';

function* children(chunk: ArrayBufferSlice): Generator<[string, ArrayBufferSlice]> {
    const view = chunk.createDataView();
    let offs = view.getUint32(8, true) >>> 8;
    assert(offs >= 0x10 && offs <= chunk.byteLength, 'Invalid STAM child offset');
    for (let i = 0; i < view.getUint16(0x0E, true); i++) {
        const size = view.getUint32(offs + 4, true);
        assert(size >= 0x10 && offs + size <= chunk.byteLength, 'Invalid STAM child size');
        yield [readString(chunk, offs, 4), chunk.subarray(offs, size)];
        offs += size;
    }
}

function blockData(chunk: ArrayBufferSlice, offs = 0x10): ArrayBufferSlice {
    const view = chunk.createDataView();
    const start = offs + 0x10 + align(view.getUint32(offs + 0x0C, true), 16);
    const size = view.getUint32(offs + 4, true);
    assert(start >= offs && start + size <= chunk.byteLength, 'Invalid STAM data block');
    return chunk.subarray(start, size);
}

interface StageTexture {
    width: number;
    height: number;
    pixels: Uint8Array;
    rgba: boolean;
}

function readTextures(data: ArrayBufferSlice, used: Set<string>): Map<string, StageTexture> {
    const view = data.createDataView();
    assert(readString(data, 0, 4) === 'TTIX' && view.getUint32(4, true) === data.byteLength);
    const textures = new Map<string, StageTexture>();
    const vram = GS.gsMemoryMapNew();
    const paletteBase = 0x3E00;
    for (let i = 0; i < view.getUint32(8, true); i++) {
        const offs = 0x10 + i * 0x50;
        const key = readString(data, offs, 8, false);
        if (!used.has(key))
            continue;
        const tex = GS.getGSRegisterTEX0(view.getUint32(offs + 0x40, true), view.getUint32(offs + 0x44, true));
        const width = 1 << tex.tw, height = 1 << tex.th;
        const fourBit = tex.psm === GS.GSPixelStorageFormat.PSMT4;
        assert(fourBit || tex.psm === GS.GSPixelStorageFormat.PSMT8);
        const palette16 = tex.cpsm === GS.GSCLUTPixelStorageFormat.PSMCT16;
        assert((fourBit && palette16) || tex.cpsm === GS.GSCLUTPixelStorageFormat.PSMCT32);
        const image = view.getUint32(offs + 8, true), palette = view.getUint32(offs + 0x24, true);
        const imageSize = width * height / (fourBit ? 2 : 1);
        const paletteSize = (fourBit ? 16 : 256) * (palette16 ? 2 : 4);
        assert(imageSize === (view.getUint16(image + 0x70, true) & 0x7FFF) * 16 && image + 0x80 + imageSize <= data.byteLength);
        assert(paletteSize === (view.getUint16(palette + 0x70, true) & 0x7FFF) * 16 && palette + 0x80 + paletteSize <= data.byteLength);
        GS.gsMemoryMapUploadImage(vram, tex.psm, 0, tex.tbw, 0, 0, width, height, data.subarray(image + 0x80, imageSize));
        const paletteFormat = palette16 ? GS.GSPixelStorageFormat.PSMCT16 : GS.GSPixelStorageFormat.PSMCT32;
        GS.gsMemoryMapUploadImage(vram, paletteFormat, paletteBase, 1, 0, 0, fourBit ? 8 : 16, fourBit ? 2 : 16, data.subarray(palette + 0x80, paletteSize));
        const pixels = new Uint8Array(width * height * 4);
        const alpha = tex.tcc === GS.GSTextureColorComponent.RGBA ? -1 : 0x80;
        if (palette16)
            GS.gsMemoryMapReadImagePSMT4_PSMCT16(pixels, vram, 0, tex.tbw, width, height, paletteBase, 0);
        else if (fourBit)
            GS.gsMemoryMapReadImagePSMT4_PSMCT32(pixels, vram, 0, tex.tbw, width, height, paletteBase, 0, alpha);
        else
            GS.gsMemoryMapReadImagePSMT8_PSMCT32(pixels, vram, 0, tex.tbw, width, height, paletteBase, alpha);
        textures.set(key, { width, height, pixels, rgba: tex.tcc === GS.GSTextureColorComponent.RGBA });
    }
    return textures;
}

export const vertexStride = 9;

export interface TextureLayer {
    texture: string;
    stepU: number; stepV: number;
    waveU: number; waveV: number; waveSpeed: number;
    sizeU: number; sizeV: number; u: number; v: number;
    color: number[];
    blend: number;
}

export interface Stage {
    vertices: Float32Array;
    indices: Uint32Array;
    draws: { texture: string, first: number, count: number }[];
    textures: Map<string, StageTexture>;
    animations: Map<string, TextureLayer[]>;
    camera: mat4;
    links: Map<number, vec3>;
}

export function placeStages(graph: Map<number, Stage['links']>): Map<number, vec3> {
    const origins = new Map([[140, vec3.create()]]);
    while (origins.size < graph.size) {
        let bestRank = Infinity, next = -1;
        const position = vec3.create();
        for (const [id, origin] of origins) {
            for (const [target, offset] of assertExists(graph.get(id))) {
                if (origins.has(target) || !graph.has(target))
                    continue;
                const back = graph.get(target)!.get(id);
                const reciprocal = back !== undefined && back[0] === -offset[0] && back[1] === -offset[1] && back[2] === -offset[2];
                const rank = Math.floor(id / 10) === Math.floor(target / 10) ? 0 : reciprocal ? 1 : 2;
                if (rank < bestRank) {
                    bestRank = rank;
                    next = target;
                    vec3.add(position, origin, offset);
                }
            }
        }
        assert(next !== -1, 'Unconnected Shadow Tower Abyss stage');
        origins.set(next, position);
    }
    return origins;
}

interface Mesh {
    info: DataView;
    packets: DataView;
    world: mat4;
}

function readModel(sections: Map<string, ArrayBufferSlice>) {
    const meshes: Mesh[] = [];
    let world = mat4.create();
    for (const [tag, chunk] of children(assertExists(sections.get('MODL')))) {
        if (tag === 'WMRX')
            world = blockData(chunk).createTypedArray(Float32Array, 0, 16);
        if (tag === 'GEOM')
            meshes.push({ info: blockData(chunk).createDataView(), packets: blockData(chunk, 0x10 + chunk.createDataView().getUint32(0x10, true)).createDataView(), world });
    }
    const materials: string[] = [];
    const materialChunk = sections.get('MATL');
    if (materialChunk !== undefined) {
        const materialData = blockData(materialChunk);
        for (let m = 0; m < materialData.byteLength; m += 0x40) {
            const name = readString(materialData, m + 0x28, 8, false);
            materials.push(name);
        }
    }
    return { meshes, materials };
}

function placement(view: DataView, p: number): mat4 {
    const transform = mat4.fromTranslation(mat4.create(), [view.getFloat32(p, true), view.getFloat32(p + 4, true), view.getFloat32(p + 8, true)]);
    mat4.rotateY(transform, transform, view.getInt16(p + 0x0E, true) / 4096);
    mat4.rotateZ(transform, transform, view.getInt16(p + 0x10, true) / 4096);
    mat4.rotateX(transform, transform, view.getInt16(p + 0x0C, true) / 4096);
    return mat4.scale(transform, transform, [view.getUint16(p + 0x12, true) / 4096, view.getUint16(p + 0x14, true) / 4096, view.getUint16(p + 0x16, true) / 4096]);
}

export function parseStage(data: ArrayBufferSlice): Stage {
    assert(readString(data, 0, 4) === 'STAM' && data.createDataView().getUint32(4, true) === data.byteLength);
    const root = new Map(children(data));
    const animations = new Map<string, TextureLayer[]>();
    const effects = root.get('STTE');
    if (effects !== undefined) {
        for (const [tag, chunk] of children(effects)) {
            if (tag === 'MXTa') {
                const id = chunk.createDataView().getUint16(0x1A, true);
                const count = chunk.createDataView().getUint16(0x18, true) & 0xFFF;
                const data = blockData(chunk), view = data.createDataView();
                assert(count > 0 && count <= 8 && data.byteLength === count * 0x30, 'Invalid MXTa layers');
                const layers: TextureLayer[] = [];
                for (let p = 0; p < data.byteLength; p += 0x30) {
                    const blend = view.getUint8(p + 0x28);
                    assert(p === 0 || (blend === 0x01 || blend === 0x42 || blend === 0x48) && !(view.getUint8(p + 0x2A) & 1), 'Unsupported MXTa blend');
                    layers.push({
                        texture: readString(data, p, 8, false),
                        stepU: view.getInt16(p + 8, true), stepV: view.getInt16(p + 0x0A, true),
                        waveU: view.getInt16(p + 0x0C, true), waveV: view.getInt16(p + 0x0E, true), waveSpeed: view.getInt16(p + 0x10, true),
                        color: Array.from(data.createTypedArray(Uint8Array, p + 0x14, 4), (v) => v / 128),
                        sizeU: view.getFloat32(p + 0x18, true), sizeV: view.getFloat32(p + 0x1C, true),
                        u: view.getFloat32(p + 0x20, true), v: view.getFloat32(p + 0x24, true), blend,
                    });
                }
                animations.set('TXMIX' + id.toString().padStart(3, '0'), layers);
            }
        }
    }
    const vertices: number[] = [];
    const groups = new Map<string, number[]>();
    const pos = vec3.create(), nrm = vec3.create(), normalTransform = mat3.create();
    function appendMesh(mesh: Mesh, transform: mat4, materials: string[]): void {
        if (mat3.normalFromMat4(normalTransform, transform) === null)
            return;
        const flags = mesh.info.getUint8(0x0F);
        const batchStride = (flags & 2) ? 0x20 : 0x10;
        let batch = (flags & 1) ? 0x20 : 0x10;
        for (let b = 0; b < mesh.info.getUint16(0, true); b++, batch += batchStride) {
            let material = mesh.info.getUint16(batch, true);
            if (material === 0xFFFF)
                material = mesh.info.getUint16(0x0A, true);
            const texture = material === 0xFFFF ? '' : assertExists(materials[material], 'stage material');
            let indices = groups.get(texture);
            if (indices === undefined)
                groups.set(texture, indices = []);
            const count = mesh.info.getUint16(batch + 2, true);
            const packet = mesh.info.getUint16(batch + 4, true) * 16;
            const stream = mesh.packets;
            assert(mesh.info.getUint16(batch + 8, true) === 1 + count * 2 && stream.getUint8(packet + 15) === 0x6D, 'Unsupported GEOM vertex packet');
            const first = vertices.length / vertexStride;
            for (let j = 0; j < count; j++) {
                const v = packet + 16 + j * 32;
                vec3.set(pos, stream.getInt16(v, true), stream.getInt16(v + 2, true), stream.getInt16(v + 4, true));
                vec3.transformMat4(pos, pos, transform);
                vec3.set(nrm, stream.getInt16(v + 8, true), stream.getInt16(v + 10, true), stream.getInt16(v + 12, true));
                vec3.transformMat3(nrm, nrm, normalTransform);
                vec3.normalize(nrm, nrm);
                const light = 0.75 + 0.25 * (-0.3 * nrm[0] - 0.8 * nrm[1] + 0.5 * nrm[2]);
                vertices.push(pos[0], -pos[1], -pos[2], stream.getInt16(v + 16, true) / 4096, stream.getInt16(v + 18, true) / 4096);
                for (let c = 0; c < 3; c++)
                    vertices.push(light + stream.getInt16(v + 24 + c * 2, true) / 8192);
                vertices.push(stream.getInt16(v + 30, true) / 4096);
                if (j >= 2 && !(stream.getUint16(v + 6, true) & 0x8000)) {
                    const last = first + j;
                    indices.push(last - 2 + (j & 1), last - 1 - (j & 1), last);
                }
            }
        }
    }
    const info = new Map(children(assertExists(root.get('STMI'))));
    const linkSlots = new Set<number>();
    const parts = blockData(assertExists(info.get('PARa'))).createDataView();
    const model = readModel(root);
    for (let p = 0; p < parts.byteLength; p += 0x30) {
        linkSlots.add(parts.getInt16(p + 0x1E, true));
        const index = parts.getInt16(p + 0x18, true);
        if (index !== -1)
            appendMesh(assertExists(model.meshes[index], 'stage mesh'), placement(parts, p), model.materials);
    }
    const objectFiles = Array.from(children(assertExists(root.get('STOI'))));
    const objects = objectFiles.filter(([tag]) => tag === 'STAM').map(([, file]) => readModel(new Map(children(file))));
    const placements = blockData(assertExists(info.get('OBJa'))).createDataView();
    const meshTransform = mat4.create();
    for (let p = 0; p < placements.byteLength; p += 0x30) {
        linkSlots.add(placements.getInt16(p + 0x26, true));
        if (placements.getUint8(p + 0x24) & 2)
            continue;
        const object = assertExists(objects[placements.getUint16(p + 0x18, true)], 'placed object');
        const transform = placement(placements, p);
        for (const mesh of object.meshes)
            appendMesh(mesh, mat4.mul(meshTransform, transform, mesh.world), object.materials);
    }
    const draws: Stage['draws'] = [];
    const indices = new Uint32Array(Array.from(groups.values()).reduce((sum, group) => sum + group.length, 0));
    let first = 0;
    for (const [texture, group] of groups) {
        indices.set(group, first);
        draws.push({ texture, first, count: group.length });
        first += group.length;
    }
    const used = new Set(groups.keys());
    for (const [name, layers] of animations) {
        if (!used.has(name))
            animations.delete(name);
        else
            for (const layer of layers)
                used.add(layer.texture);
    }
    const textures = readTextures(blockData(assertExists(root.get('TDIC'))), used);
    for (const layers of animations.values())
        assert(layers.every((layer) => textures.has(layer.texture)), 'Missing MXTa source texture');
    const start = blockData(assertExists(info.get('SYSa'))).createDataView();
    const links = new Map<number, vec3>();
    for (const slot of linkSlots) {
        if (slot === -1)
            continue;
        assert(slot >= 0 && slot < 16, 'Invalid stage link');
        const p = 0x36 + 8 * slot;
        const id = start.getUint16(p, true);
        if (id !== 0 && id !== 0xFFFF)
            links.set(id, vec3.fromValues(start.getInt16(p + 2, true), -start.getInt16(p + 4, true), -start.getInt16(p + 6, true)));
    }
    const camera = mat4.fromYRotation(mat4.create(), Math.PI - start.getFloat32(12, true));
    const x = start.getFloat32(0, true), y = start.getFloat32(4, true), z = start.getFloat32(8, true);
    let floorY = y;
    const route = info.get('ROUT');
    if (route !== undefined) {
        const points = blockData(route).createDataView();
        let nearest = Infinity;
        for (let p = 0x10010; p + 16 <= points.byteLength; p += 16) {
            if (points.getFloat32(p + 12, true) <= 0)
                continue;
            const py = points.getFloat32(p + 4, true);
            const distance = Math.hypot(points.getFloat32(p, true) - x, py - y, points.getFloat32(p + 8, true) - z);
            if (distance < nearest) {
                nearest = distance;
                floorY = Math.max(y, py);
            }
        }
    }
    setMatrixTranslation(camera, [x, 145 - floorY, -z]);
    return { vertices: new Float32Array(vertices), indices, draws, textures, animations, camera, links };
}
