import { vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import type { I82PointLight } from './MSA.js';

/** Number of coarse terrain cells along each axis. */
export const TERRAIN_DIM = 128;
/** Width of a coarse terrain cell in world units. */
export const CELL_SIZE = 32;
const CLHM_STRIDE = 0xa6;
const ZONV_MAGIC = 0x564e4f5a;
const CLHM_MAGIC = 0x4d484c43;
const HEIGHT_OFFSET = 0x80;
const HEIGHT_SCALE = Math.fround(0.01);
const CELL_SAMPLES = 3;
const SUB_PER_CELL = 2;
const SUB_DIM = TERRAIN_DIM * SUB_PER_CELL;
const FINE_DIM = TERRAIN_DIM * (CELL_SAMPLES - 1) + 1;
const STEP = CELL_SIZE / (CELL_SAMPLES - 1);

/** Terrain samples, cell bounds and texture assignments for a mission. */
export interface I82Terrain {
    /** Number of height samples along each axis, including the far boundary. */
    fineDim: number;
    /** Number of coarse terrain cells along each axis. */
    cellDim: number;
    /** Optional world-space culling spheres with XYZ center and radius per coarse cell. */
    cellSpheres?: Float32Array;
    /** Elevations in game units at sample index X times `fineDim` plus Z. */
    heights: Float32Array;
    /** Index into the normal table for each height sample. */
    normalIndices: Uint8Array;
    /** XYZ triples used for terrain lighting. */
    normalTable: Float32Array;
    /** Lowest sampled elevation in game units. */
    minHeight: number;
    /** Highest sampled elevation in game units. */
    maxHeight: number;
    /** Terrain texture filenames indexed by surface number. */
    surfaceTextures: string[];
    /** Number of surface subtiles along each axis. */
    subDim: number;
    /** Surface texture index for each subtile. */
    subtileSurface: Uint8Array;
    /** Texture rotation in quarter turns for each subtile. */
    subtileRot: Uint8Array;
    /** Diagonal used to split each subtile into triangles. */
    subtileDiagonal: Uint8Array;
    /** Horizontal texture flip flag for each subtile. */
    subtileHFlip: Uint8Array;
    /** Vertical texture flip flag for each subtile. */
    subtileVFlip: Uint8Array;
}

/**
 * Reads terrain heights, tile orientations and lighting normals.
 * @param buf MRM terrain bytes.
 * @returns Decoded terrain, or `undefined` for an unsupported or incomplete layout.
 */
export function parseTerrain(buf: ArrayBufferSlice): I82Terrain | undefined {
    const view = buf.createDataView();
    if (view.getUint32(0, true) !== ZONV_MAGIC) {
        return undefined;
    }
    const surfaceCount = view.getUint32(12, true);
    const surfaceTextures: string[] = [];
    const u8 = buf.createTypedArray(Uint8Array);
    for (let i = 0; i < surfaceCount; i++) {
        const o = 0x10 + i * 0x80;
        let s = '';
        for (let j = 0; j < 0x20 && u8[o + j] !== 0; j++) {
            s += String.fromCharCode(u8[o + j]);
        }
        surfaceTextures.push(s.toLowerCase());
    }

    let clhm = -1;
    for (let o = 0x10 + surfaceCount * 0x80; o + 4 <= u8.length; o += 4) {
        if (u8[o] === 0x43 && u8[o + 1] === 0x4c && u8[o + 2] === 0x48 && u8[o + 3] === 0x4d) {
            clhm = o;
            break;
        }
    }
    if (clhm < 0) {
        return undefined;
    }

    const fineDim = FINE_DIM;
    const cellSpheres = new Float32Array(TERRAIN_DIM * TERRAIN_DIM * 4);
    const heights = new Float32Array(fineDim * fineDim);
    const normalIndices = new Uint8Array(fineDim * fineDim);
    const subtileSurface = new Uint8Array(SUB_DIM * SUB_DIM);
    const subtileDiagonal = new Uint8Array(SUB_DIM * SUB_DIM);
    const subtileRot = new Uint8Array(SUB_DIM * SUB_DIM);
    const subtileHFlip = new Uint8Array(SUB_DIM * SUB_DIM);
    const subtileVFlip = new Uint8Array(SUB_DIM * SUB_DIM);
    const subtileBase = clhm + TERRAIN_DIM * TERRAIN_DIM * CLHM_STRIDE;
    const tableOffset = subtileBase + SUB_DIM * SUB_DIM * 4;
    if (tableOffset + 4 > u8.length) {
        return undefined;
    }
    const normalCount = view.getUint32(tableOffset, true);
    if (normalCount === 0 || normalCount > 255 || tableOffset + 4 + normalCount * 12 > u8.length) {
        return undefined;
    }
    const normalTable = buf.createTypedArray(Float32Array, tableOffset + 4, normalCount * 3);
    let minHeight = Infinity,
        maxHeight = -Infinity;
    for (let i = 0; i < TERRAIN_DIM * TERRAIN_DIM; i++) {
        const base = clhm + i * CLHM_STRIDE;
        if (base + CLHM_STRIDE > u8.length || view.getUint32(base, true) !== CLHM_MAGIC) {
            break;
        }
        const cellX = (view.getInt32(base + 8, true) / CELL_SIZE) | 0;
        const cellZ = (view.getInt32(base + 12, true) / CELL_SIZE) | 0;
        if (cellX < 0 || cellX >= TERRAIN_DIM || cellZ < 0 || cellZ >= TERRAIN_DIM) {
            continue;
        }
        const sphere = (cellZ * TERRAIN_DIM + cellX) * 4;
        for (let c = 0; c < 4; c++) {
            cellSpheres[sphere + c] = view.getFloat64(base + 0x60 + c * 8, true);
        }
        const so = subtileBase + i * SUB_PER_CELL * SUB_PER_CELL * 4;
        for (let s = 0; s < SUB_PER_CELL * SUB_PER_CELL; s++) {
            const surf = so + s * 4 + 3 <= u8.length ? view.getUint32(so + s * 4, true) : 0;
            const sx = s >> 1,
                sy = s & 1;
            const dst = (cellZ * SUB_PER_CELL + sy) * SUB_DIM + (cellX * SUB_PER_CELL + sx);
            subtileDiagonal[dst] = (view.getUint8(base + 0xa4) >> s) & 1;
            subtileSurface[dst] = surf < surfaceTextures.length ? surf : 0;
            subtileRot[dst] = view.getUint8(base + 0x54 + s) & 3;
            subtileHFlip[dst] = (view.getUint8(base + 0x4c) >> s) & 1;
            subtileVFlip[dst] = (view.getUint8(base + 0x50) >> s) & 1;
        }
        const fx0 = cellX * (CELL_SAMPLES - 1);
        const fz0 = cellZ * (CELL_SAMPLES - 1);
        for (let row = 0; row < CELL_SAMPLES; row++) {
            for (let col = 0; col < CELL_SAMPLES; col++) {
                const h =
                    view.getUint16(base + HEIGHT_OFFSET + (row * CELL_SAMPLES + col) * 2, true) *
                    HEIGHT_SCALE;
                const dst = (fz0 + col) * fineDim + (fx0 + row);
                heights[dst] = h;
                const normal = view.getUint8(base + 0x92 + (row * CELL_SAMPLES + col) * 2);
                if (normal >= normalCount) {
                    return undefined;
                }
                normalIndices[dst] = normal;
                minHeight = Math.min(minHeight, h);
                maxHeight = Math.max(maxHeight, h);
            }
        }
    }
    if (!Number.isFinite(minHeight)) {
        minHeight = maxHeight = 0;
    }
    return {
        fineDim,
        cellDim: TERRAIN_DIM,
        cellSpheres,
        heights,
        normalIndices,
        normalTable,
        minHeight,
        maxHeight,
        surfaceTextures,
        subDim: SUB_DIM,
        subtileSurface,
        subtileDiagonal,
        subtileRot,
        subtileHFlip,
        subtileVFlip,
    };
}

/**
 * Interpolates height on the terrain triangle under a point.
 * @param terrain Decoded terrain.
 * @param x World X coordinate.
 * @param z World Z coordinate.
 * @returns World-space height, or 10 outside the grid.
 */
export function terrainHeightAt(terrain: I82Terrain, x: number, z: number): number {
    const gx = x / STEP,
        gz = z / STEP,
        ix = Math.floor(gx),
        iz = Math.floor(gz);
    if (ix < 0 || iz < 0 || ix >= terrain.subDim || iz >= terrain.subDim) {
        return 10;
    }
    const flipped = terrain.subtileDiagonal[ix * terrain.subDim + iz] !== 0;
    const x0 = flipped ? ix + 1 : ix,
        x1 = flipped ? ix : ix + 1;
    const fx = Math.abs(gx - x0),
        fz = gz - iz,
        n = terrain.fineDim;
    const b = terrain.heights[x1 * n + iz],
        c = terrain.heights[x0 * n + iz + 1];
    if (fx + fz <= 1) {
        const a = terrain.heights[x0 * n + iz];
        return a + fx * (b - a) + fz * (c - a);
    }
    const d = terrain.heights[x1 * n + iz + 1];
    return d + (1 - fz) * (b - d) + (1 - fx) * (c - d);
}

/** Cached lighting fade for subtiles sharing a surface within a coarse cell. */
export interface TerrainLightBatch {
    /** World-space center of the combined subtile bounds. */
    center: vec3;
    /** Camera update for which the fade was calculated, or -1 before the first update. */
    generation: number;
    /** Distance-dependent weight of local terrain lighting. */
    fade: number;
}

/** Geometry and lighting batches for a triangulated heightfield. */
export interface TerrainMesh {
    /** Interleaved XYZ positions, XYZ normals and local RGB light contributions. */
    vertices: Float32Array;
    /** Vertex indices for the subtile triangles. */
    indices: Uint32Array;
    /** Lighting batches in subtile order, indexed by coarse cell. */
    lightBatches: Map<number, TerrainLightBatch[]>;
    /** Side length of the terrain in world units. */
    extent: number;
    /** World X coordinate at the middle of the terrain. */
    centerX: number;
    /** World Z coordinate at the middle of the terrain. */
    centerZ: number;
}

/**
 * Locates a subtile's triangles in the terrain index buffer.
 * @param x Subtile X coordinate.
 * @param z Subtile Z coordinate.
 * @param subDim Subtiles per axis.
 * @param batched Whether indices use cell-batched order.
 * @returns Offset of the subtile's first index, measured in index entries.
 */
export function terrainTileIndex(x: number, z: number, subDim: number, batched: boolean): number {
    if (!batched) {
        return (x * subDim + z) * 6;
    }
    const cell = (x >> 1) * (subDim >> 1) + (z >> 1);
    return cell * 24 + ((z & 1) * 2 + (x & 1)) * 6;
}

function writeTerrainTile(
    indices: Uint32Array | number[],
    i: number,
    a: number,
    stride: number,
    diagonal: number,
): void {
    const b = a + 1,
        c = a + stride,
        d = c + 1;
    if (diagonal) {
        indices[i++] = d;
        indices[i++] = c;
        indices[i++] = a;
        indices[i++] = d;
        indices[i++] = a;
        indices[i] = b;
    } else {
        indices[i++] = b;
        indices[i++] = d;
        indices[i++] = c;
        indices[i++] = b;
        indices[i++] = c;
        indices[i] = a;
    }
}

/**
 * Triangulates a heightfield and groups lit cells by their affecting lights.
 * @param terrain Decoded terrain.
 * @param lights Mission lights for terrain shading.
 * @returns Terrain buffers, light batches, extent and center.
 */
export function buildTerrainMesh(
    terrain: I82Terrain,
    lights: readonly I82PointLight[],
): TerrainMesh {
    const dim = terrain.fineDim;
    const verts = new Float32Array(dim * dim * 9);
    let vo = 0;
    for (let z = 0; z < dim; z++) {
        for (let x = 0; x < dim; x++) {
            verts[vo++] = z * STEP;
            verts[vo++] = terrain.heights[z * dim + x];
            verts[vo++] = x * STEP;
            const normal = terrain.normalIndices[z * dim + x] * 3;
            verts[vo++] = terrain.normalTable[normal];
            verts[vo++] = terrain.normalTable[normal + 1];
            verts[vo++] = terrain.normalTable[normal + 2];
            vo += 3;
        }
    }
    for (const { position, radius, color } of lights) {
        const radiusSq = Math.fround(radius * radius);
        const scale = Math.fround(0.5 / (255 * radius * radius));
        const gains = Float32Array.from(color, (c) => c * scale);
        const minX = Math.max(0, Math.ceil((position[0] - radius) / STEP));
        const maxX = Math.min(dim - 1, Math.floor((position[0] + radius) / STEP));
        const minZ = Math.max(0, Math.ceil((position[2] - radius) / STEP));
        const maxZ = Math.min(dim - 1, Math.floor((position[2] + radius) / STEP));
        for (let x = minX; x <= maxX; x++) {
            for (let z = minZ; z <= maxZ; z++) {
                const i = (x * dim + z) * 9;
                const dx = Math.fround(verts[i] - position[0]),
                    dy = Math.fround(verts[i + 1] - position[1]),
                    dz = Math.fround(verts[i + 2] - position[2]);
                const falloff = Math.fround(radiusSq - Math.fround(dx * dx + dy * dy + dz * dz));
                if (falloff <= 0) {
                    continue;
                }
                for (let c = 0; c < 3; c++) {
                    verts[i + 6 + c] += falloff * gains[c];
                }
            }
        }
    }
    const indices = new Uint32Array((dim - 1) * (dim - 1) * 6);
    for (let z = 0; z < dim - 1; z++) {
        for (let x = 0; x < dim - 1; x++) {
            const io = terrainTileIndex(z, x, dim - 1, !!terrain.cellSpheres);
            writeTerrainTile(
                indices,
                io,
                z * dim + x,
                dim,
                terrain.subtileDiagonal[z * terrain.subDim + x],
            );
        }
    }
    const lightBatches = new Map<number, TerrainLightBatch[]>();
    if (lights.length && terrain.cellSpheres) {
        for (let cell = 0; cell < terrain.cellDim * terrain.cellDim; cell++) {
            const start = cell * 24;
            const lit = indices.subarray(start, start + 24).some((index) => {
                const i = index * 9 + 6;
                return verts[i] !== 0 || verts[i + 1] !== 0 || verts[i + 2] !== 0;
            });
            if (!lit) {
                continue;
            }
            const grid =
                Math.floor(cell / terrain.cellDim) * 2 * terrain.subDim +
                (cell % terrain.cellDim) * 2;
            const surfaces = [0, terrain.subDim, 1, terrain.subDim + 1].map(
                (offset) => terrain.subtileSurface[grid + offset],
            );
            const batches = new Map<number, TerrainLightBatch>();
            const point = vec3.create();
            for (const surface of new Set(surfaces)) {
                const min = vec3.fromValues(Infinity, Infinity, Infinity),
                    max = vec3.negate(vec3.create(), min);
                for (let k = 0; k < 24; k++) {
                    if (surfaces[Math.floor(k / 6)] !== surface) {
                        continue;
                    }
                    const i = indices[start + k] * 9;
                    vec3.set(point, verts[i], verts[i + 1], verts[i + 2]);
                    vec3.min(min, min, point);
                    vec3.max(max, max, point);
                }
                const center = vec3.lerp(vec3.create(), min, max, 0.5);
                batches.set(surface, { center, generation: -1, fade: 0 });
            }
            lightBatches.set(
                cell,
                surfaces.map((surface) => batches.get(surface)!),
            );
        }
    }
    const extent = (dim - 1) * STEP;
    return {
        vertices: verts,
        indices,
        lightBatches,
        extent,
        centerX: extent / 2,
        centerZ: extent / 2,
    };
}

/** Water surface geometry and terrain cells eligible for reflections. */
export interface WaterMesh {
    /** World-space XYZ positions followed by a road overlap flag for each vertex. */
    vertices: Float32Array;
    /** Vertex indices for water triangles. */
    indices: Uint32Array;
    /** One byte per coarse terrain cell, set to one in and around submerged cells. */
    reflectiveCells: Uint8Array;
}

/**
 * Builds water geometry over submerged terrain.
 * @param terrain Decoded terrain.
 * @param waterLevel Water surface height in world units.
 * @param roadCells Terrain cells crossed by roads.
 * @returns Water triangles and reflective cells, or `undefined` for dry terrain.
 */
export function buildWaterMesh(
    terrain: I82Terrain,
    waterLevel: number,
    roadCells: ReadonlySet<number>,
): WaterMesh | undefined {
    const dim = terrain.fineDim;
    const cellDim = terrain.cellDim;
    const verts: number[] = [];
    const idx: number[] = [];
    const reflectiveCells = new Uint8Array(cellDim * cellDim);
    for (let cellZ = 0; cellZ < cellDim; cellZ++) {
        for (let cellX = 0; cellX < cellDim; cellX++) {
            const x0 = cellX * 2,
                z0 = cellZ * 2;
            let cmin = Infinity,
                atLevel = 0;
            for (let dz = 0; dz <= 2; dz++) {
                for (let dx = 0; dx <= 2; dx++) {
                    const h = terrain.heights[(z0 + dz) * dim + x0 + dx];
                    cmin = Math.min(cmin, h);
                    if (h === waterLevel) {
                        atLevel++;
                    }
                }
            }
            if (cmin >= waterLevel) {
                continue;
            }
            for (let z = Math.max(0, cellZ - 2); z <= Math.min(cellDim - 1, cellZ + 2); z++) {
                const reach = 2 - Math.abs(z - cellZ);
                reflectiveCells.fill(
                    1,
                    z * cellDim + Math.max(0, cellX - reach),
                    z * cellDim + Math.min(cellDim, cellX + reach + 1),
                );
            }
            const x1 = x0 + 2,
                z1 = z0 + 2;
            const wx0 = z0 * STEP,
                wx1 = z1 * STEP,
                wz0 = x0 * STEP,
                wz1 = x1 * STEP;
            const road = Number(roadCells.has(cellZ * cellDim + cellX));
            const b = verts.length / 4;
            if (atLevel >= 3) {
                for (let dz = 0; dz <= 2; dz++) {
                    for (let dx = 0; dx <= 2; dx++) {
                        verts.push((z0 + dz) * STEP, waterLevel, (x0 + dx) * STEP, road);
                    }
                }
                for (let dz = 0; dz < 2; dz++) {
                    for (let dx = 0; dx < 2; dx++) {
                        const diagonal =
                            terrain.subtileDiagonal[(z0 + dz) * terrain.subDim + x0 + dx];
                        writeTerrainTile(idx, idx.length, b + 3 * dz + dx, 3, diagonal);
                    }
                }
                continue;
            }
            verts.push(
                wx0,
                waterLevel,
                wz0,
                road,
                wx1,
                waterLevel,
                wz0,
                road,
                wx1,
                waterLevel,
                wz1,
                road,
                wx0,
                waterLevel,
                wz1,
                road,
            );
            idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
        }
    }
    if (idx.length === 0) {
        return undefined;
    }
    return { vertices: new Float32Array(verts), indices: new Uint32Array(idx), reflectiveCells };
}
