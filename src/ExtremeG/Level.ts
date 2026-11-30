import type { vec3 } from 'gl-matrix';
import { Endianness } from '../endian.js';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import {
    ImageSize,
    TextureLUT,
    decodeTex_CI4,
    decodeTex_CI8,
    decodeTex_I8,
    getTLUTSize,
    parseTLUT,
    r5g5b5a1,
} from '../Common/N64/Image.js';
import type { PickupAnimation } from './Objects.js';
import type { RiderSkin } from './Rider.js';
import { type CollisionBlock, TrackCollision } from './TrackCollision.js';
import { decodeLZHUF } from './LZHUF.js';

const OBJECT_RECORD_SIZE = 0x28;
const VERTEX_SIZE = 10;
const NORMAL_SIZE = 6;
const COORD_SIZE = 4;
const TEXTURE_RECORD_SIZE = 12;
const VERTEX_SLOTS = 32;
const INDEX_BITS = 5;
const INDEX_MASK = (1 << INDEX_BITS) - 1;

const BANK_TABLE_START = 8;
const BANK_RECORD_SIZE = 8;
const BANK_MAX_SIZE = 0x200000;
const MAX_TEXTURE_SIDE = 256;
const TLUT_ENTRIES = 256;
const TLUT_BYTES = TLUT_ENTRIES * 2;

/** Commands interpreted while reconstructing a level object's display list. */
const enum Opcode {
    /** Ends the current object's command stream. */
    End = 0,
    /** Loads packed positions and colors into the vertex slots. */
    Vertices = 1,
    /** Selects a texture descriptor from the current level. */
    Texture = 2,
    /** Sets the RGB primitive color for subsequent triangles. */
    PrimColor = 3,
    /** Emits one triangle from three vertex slots. */
    Triangle = 4,
    /** Emits two triangles from packed slot indices. */
    TrianglePair = 5,
    /** Selects the texture-times-shade combiner. */
    TexturedCombine = 6,
    /** Selects primitive color modulated by vertex shade. */
    FlatCombine = 7,
    /** Loads vertices carrying packed normals. */
    Normals = 8,
    /** Replaces a loaded vertex's texture coordinates. */
    ModifyST = 9,
    /** Selects a texture from the shared bank. */
    SharedBank = 12,
    /** Selects a texture from the track-specific bank. */
    LevelBank = 13,
}

/** Layout and bytecode conventions for one version of the track format. */
export interface Dialect {
    /** Size of a chunk header in bytes. */
    readonly headerSize: number;
    /** True for a file with verbatim sections. Otherwise sections are LZHUF-compressed. */
    readonly rawSections?: boolean;
    /**
     * Header word indices for the object table and count, texture table and count, pixel data and
     * size, coordinate table and count, and command stream and size, in that order.
     */
    readonly fields: readonly number[];
    /** Header word indices of the track-region offset and its unpacked byte length. */
    readonly regionFields: readonly [number, number];
    /** Header word index locating the region root, or null for XG1's flat region header. */
    readonly regionStructField: number | null;
    /** Highest valid geometry opcode in this dialect. */
    readonly maxOpcode: number;
    /** Payload byte counts for fixed-length commands, indexed by opcode. */
    readonly operands: Readonly<Record<number, number>>;
    /** Whether the geometry stream carries XG2 triangle flags. */
    readonly triangleFlags: boolean;
    /** Whether multibyte fields use little-endian storage. */
    readonly littleEndian: boolean;
    /** RSP texture-coordinate multiplier applied when preparing mesh vertices. */
    readonly textureScale: number;
}

const xg2Operands: Record<number, number> = {
    2: 1,
    3: 3,
    6: 0,
    7: 0,
    9: 2,
    10: 0,
    11: 0,
    12: 1,
    13: 1,
    14: 0,
    15: 0,
    16: 0,
    17: 0,
    18: 0,
    19: 0,
    20: 2,
};

/** Big-endian level format used by the original Extreme-G cartridge. */
export const XG1: Dialect = {
    headerSize: 0x44,
    fields: [0, 1, 3, 4, 5, 6, 13, 14, 15, 16],
    regionFields: [7, 8],
    regionStructField: null,
    maxOpcode: 15,
    operands: { 2: 1, 3: 3, 6: 0, 7: 0, 9: 2, 10: 0, 11: 0, 12: 1, 13: 1, 14: 0, 15: 0 },
    triangleFlags: false,
    littleEndian: false,
    textureScale: 0.5,
};

/** Big-endian XG2 cartridge format with linked chunks and per-triangle flags. */
export const XG2: Dialect = {
    headerSize: 0x50,
    fields: [1, 2, 4, 5, 6, 7, 14, 15, 16, 17],
    regionFields: [8, 9],
    regionStructField: 13,
    maxOpcode: 20,
    operands: xg2Operands,
    triangleFlags: true,
    littleEndian: false,
    textureScale: 0.5,
};

/** Little-endian version of the XG2 level format used by PC tracks. */
export const XG2PC: Dialect = { ...XG2, littleEndian: true };

/** Early PC track format with verbatim sections and a single chunk header. */
export const TK99: Dialect = {
    ...XG2PC,
    headerSize: 0x4c,
    fields: XG1.fields,
    regionFields: XG1.regionFields,
    regionStructField: 12,
    rawSections: true,
};

function readSection(
    file: ArrayBufferSlice,
    offset: number,
    size: number,
    dialect: Dialect,
): ArrayBufferSlice {
    if (dialect.rawSections) {
        return file.subarray(offset, size);
    }
    return new ArrayBufferSlice(
        decodeLZHUF(file.createTypedArray(Uint8Array), offset, size).data.buffer,
    );
}

/** Section locations and counts decoded from one track chunk. */
export interface LevelHeader {
    /** Byte offset of the object records relative to the chunk base. */
    objects: number;
    /** Number of object records in this chunk. */
    objectCount: number;
    /** Byte offset of the texture descriptor table relative to the chunk base. */
    textures: number;
    /** Number of texture descriptors in the table. */
    textureCount: number;
    /** Byte offset of the texture data section relative to the chunk base. */
    pixels: number;
    /** Unpacked byte length of the texture data section. */
    pixelsSize: number;
    /** Byte offset of the texture-coordinate section relative to the chunk base. */
    coords: number;
    /** Number of signed texture-coordinate pairs in the section. */
    coordCount: number;
    /** Byte offset of the geometry command stream relative to the chunk base. */
    stream: number;
    /** Unpacked byte length of the geometry command stream. */
    streamSize: number;
}

/** Stored dimensions, encoding and pool offsets for a level texture. */
export interface TextureDescriptor {
    /** Width in texels. */
    width: number;
    /** Height in texels. */
    height: number;
    /** Game-specific image format tag selecting the decoder. */
    format: number;
    /** Byte offset of the texels in the unpacked texture pool. */
    pixels: number;
    /** Byte offset of the palette in the unpacked texture pool for indexed images. */
    palette: number;
}

/** Position, texture coordinates and shading inputs for a decoded mesh vertex. */
export interface Vertex {
    /** Optional index of the rider skin vertex supplying its pose. */
    skinIndex?: number;
    /** Marks coordinates written by a display-list command after the RSP texture scale. */
    postScaleST?: boolean;
    /** X position in game geometry units before the viewer's level scale. */
    x: number;
    /** Y position in game geometry units before the viewer's level scale. */
    y: number;
    /** Z position in game geometry units before the viewer's level scale. */
    z: number;
    /** Horizontal texture coordinate in the game's fixed-point texture units. */
    s: number;
    /** Vertical texture coordinate in the game's fixed-point texture units. */
    t: number;
    /** Red shade byte, or signed X normal component for a lit model. */
    r: number;
    /** Green shade byte, or signed Y normal component for a lit model. */
    g: number;
    /** Blue shade byte, or signed Z normal component for a lit model. */
    b: number;
    /** Optional alpha or material attribute byte. Opaque vertices default to 255. */
    a?: number;
    /** X coordinate of the pivot for a turning vertex. */
    ox?: number;
    /** Y coordinate of the pivot for a turning vertex. */
    oy?: number;
    /** Z coordinate of the pivot for a turning vertex. */
    oz?: number;
    /** Course-surface up vector used to orient a pickup about its pivot. */
    pickupUp?: vec3;
}

/** Indexed triangles sharing a texture, render state and optional animation behavior. */
export interface LevelMesh {
    /** Skin used to deform the rider vertices before rendering. */
    riderSkin?: RiderSkin;
    /** Key of the primary image, or null for an untextured material. */
    texture: number | null;
    /** Optional secondary image key for masking or a second texture stage. */
    alphaTexture?: number;
    /** Bit mask enabling the mesh on the three course layouts. Defaults to all three. */
    routeMask?: number;
    /** Decoded vertices addressed by indices in this mesh. */
    vertices: Vertex[];
    /** Triangle vertex indices in draw order, three per triangle. */
    indices: number[];
    /** Requests alpha blending even when opacity cannot be inferred from the texture. */
    translucent?: boolean;
    /** Enables rotation around the per-vertex pivot to face the camera. */
    turns?: boolean;
    /** Enables the pickup's animated rotations around its local axes. */
    swings?: boolean;
    /** Uses the camera-facing sprite transform. */
    billboard?: boolean;
    /** Identifies the secondary glow geometry drawn around a pickup. */
    pickupGlow?: boolean;
    /** Animation state shared by the pickup mesh and its glow. */
    pickupAnimation?: PickupAnimation;
    /** Scrolling surface material and its position for distance sorting. */
    trackScroll?: {
        /** Packed environment color for the scrolling material. */
        environment: number;
        /** XYZ position used to sort the surface against other track effects. */
        origin: [number, number, number];
        /** Selects the decal-depth or translucent decoration pass when supplied. */
        decorationLayer?: 'decal' | 'translucent';
    };
    /** Identifies the model format and rendering context for bike, rider or scene geometry. */
    vehicle?: 'xg1Bike' | 'xg2Bike' | 'rider' | 'scene';
    /** Packed RRGGBBAA primitive color, defaulting to opaque white. */
    primitiveColor?: number;
    /** Uses the tinted cockpit-shell material in XG2 cup cinematics. */
    cupShell?: boolean;
    /** Applies the N64 sample positions and horizontal-edge coverage rule to a white wing. */
    rdpWing?: boolean;
    /** Uses the cinematic wipe material and its animated mask. */
    wipe?: boolean;
    /** S and T scale factors for reflection coordinates generated from normals. */
    texGen?: [number, number];
    /** Renders both triangle faces when the model display list disables backface culling. */
    doubleSided?: boolean;
    /** Restores face culling when the results bike geometry is drawn again over its depth pass. */
    cullOnRepeat?: boolean;
}

/** Packed CI8 image and shared RGBA5551 palette from an external track texture bank. */
export interface BankTexture {
    /** Negative texture key encoding the bank and record number. */
    key: number;
    /** Width in texels. */
    width: number;
    /** Height in texels. */
    height: number;
    /** Row-major eight-bit palette indices. */
    pixels: Uint8Array;
    /** Packed big-endian RGBA5551 entries shared by the bank. */
    palette: Uint8Array;
}

function bankTextureKey(bank: number, record: number): number {
    return -(bank * 0x100 + record + 1);
}

const UNTEXTURED = Number.NEGATIVE_INFINITY;

/**
 * Unpacks an external XG1 texture bank and validates its image records.
 * @param file Size-prefixed LZHUF bank resource.
 * @param bank Bank index used to construct mesh texture keys.
 * @returns Valid indexed images and their shared palette. An invalid size or table yields an empty
 *     array.
 */
export function readTextureBank(file: ArrayBufferSlice, bank: number): BankTexture[] {
    const size = file.createDataView().getUint32(0);
    if (size <= 0 || size >= BANK_MAX_SIZE) {
        return [];
    }
    const blob = readSection(file, 4, size, XG1);
    const view = blob.createDataView();
    const bytes = blob.createTypedArray(Uint8Array);

    const records: { pixels: number; width: number; height: number }[] = [];
    for (let at = BANK_TABLE_START; at + BANK_RECORD_SIZE <= bytes.length; at += BANK_RECORD_SIZE) {
        const pixels = view.getUint32(at + 0, false);
        const width = view.getUint16(at + 4, false);
        const height = view.getUint16(at + 6, false);
        if (
            pixels === 0 ||
            pixels >= bytes.length ||
            width === 0 ||
            width > MAX_TEXTURE_SIDE ||
            height === 0 ||
            height > MAX_TEXTURE_SIDE
        ) {
            break;
        }
        records.push({ pixels, width, height });
    }
    const paletteOffset = view.getUint32(0, false);
    if (
        records.length === 0 ||
        records[0].pixels < BANK_TABLE_START + records.length * BANK_RECORD_SIZE ||
        paletteOffset + TLUT_BYTES > bytes.length
    ) {
        return [];
    }

    const palette = bytes.subarray(paletteOffset, paletteOffset + TLUT_BYTES);
    const out: BankTexture[] = [];
    for (let i = 0; i < records.length; i++) {
        const { pixels, width, height } = records[i];
        if (pixels + width * height > bytes.length) {
            continue;
        }
        out.push({
            key: bankTextureKey(bank, i),
            width,
            height,
            pixels: bytes.subarray(pixels, pixels + width * height),
            palette,
        });
    }
    return out;
}

/** An image ready for upload and inspection in the Texture Viewer. */
export interface LevelTexture {
    /** Image key referenced by meshes in the same level or model. */
    key: number;
    /** Display name for GPU debugging and the Texture Viewer. */
    name: string;
    /** Width in texels. */
    width: number;
    /** Height in texels. */
    height: number;
    /** Row-major eight-bit RGBA pixels, four bytes per texel. */
    pixels: Uint8Array;
}

const formatSize: Readonly<Record<number, ImageSize>> = {
    1: ImageSize.G_IM_SIZ_8b,
    2: ImageSize.G_IM_SIZ_4b,
};

/**
 * Converts an RGBA5551 texture lookup table to RGBA8.
 * @param data Buffer containing the palette halfwords.
 * @param offset Byte offset of the first palette entry.
 * @param size Indexed texel size determining how many palette entries to read.
 * @param littleEndian Whether palette halfwords are stored little-endian.
 * @returns An RGBA8 color table suitable for decoding indexed texels.
 */
export function readTLUT(
    data: ArrayBufferSlice,
    offset: number,
    size: ImageSize,
    littleEndian: boolean,
): Uint8Array {
    const bytes = data.createTypedArray(Uint8Array, offset, getTLUTSize(size) * 2);
    const source = littleEndian ? bytes.slice() : bytes;
    if (littleEndian) {
        for (let i = 0; i + 1 < source.length; i += 2) {
            [source[i], source[i + 1]] = [source[i + 1], source[i]];
        }
    }
    const table = new Uint8Array(getTLUTSize(size) * 4);
    parseTLUT(
        table,
        new DataView(source.buffer, source.byteOffset, source.byteLength),
        0,
        size,
        TextureLUT.G_TT_RGBA16,
    );
    return table;
}

/**
 * Expands CI4 or CI8 texels through a decoded color table.
 * @param data Source image buffer.
 * @param offset Byte offset of the first texel.
 * @param width Image width in texels.
 * @param height Image height in texels.
 * @param size N64 indexed texel size.
 * @param tlut Decoded RGBA8 palette.
 * @param line N64 tile line stride in 64-bit words. Zero selects tightly packed rows.
 * @returns Row-major RGBA8 pixels.
 */
export function decodeIndexed(
    data: ArrayBufferSlice,
    offset: number,
    width: number,
    height: number,
    size: ImageSize,
    tlut: Uint8Array,
    line = 0,
): Uint8Array {
    const pixels = new Uint8Array(width * height * 4);
    const view = data.createDataView();
    if (size === ImageSize.G_IM_SIZ_8b) {
        decodeTex_CI8(pixels, view, offset, width, height, tlut, line);
    } else {
        decodeTex_CI4(pixels, view, offset, width, height, tlut, line);
    }
    return pixels;
}

/**
 * Decodes images referenced by a chunk's texture descriptors and supplied banks.
 * @param rom Track file containing the chunk.
 * @param base Byte offset of the chunk header.
 * @param dialect Packing and byte-order conventions for the track.
 * @param banks Decoded external texture banks, in bank-index order. Defaults to none.
 * @returns Decoded RGBA images keyed for the chunk's meshes.
 */
export function decodeLevelTextures(
    rom: ArrayBufferSlice,
    base: number,
    dialect: Dialect,
    banks: BankTexture[][] = [],
): LevelTexture[] {
    const out: LevelTexture[] = [];
    for (const [index, entries] of banks.entries()) {
        for (const [record, bank] of entries.entries()) {
            const tlut = readTLUT(
                new ArrayBufferSlice(
                    bank.palette.buffer,
                    bank.palette.byteOffset,
                    bank.palette.byteLength,
                ),
                0,
                ImageSize.G_IM_SIZ_8b,
                false,
            );
            const pixels = new ArrayBufferSlice(
                bank.pixels.buffer,
                bank.pixels.byteOffset,
                bank.pixels.byteLength,
            );
            out.push({
                key: bank.key,
                name: `Bank ${index + 1} / CI8 ${record}`,
                width: bank.width,
                height: bank.height,
                pixels: decodeIndexed(
                    pixels,
                    0,
                    bank.width,
                    bank.height,
                    ImageSize.G_IM_SIZ_8b,
                    tlut,
                ),
            });
        }
    }

    const header = readLevelHeader(rom.createDataView(), base, dialect);
    const descriptors = readTextureDescriptors(rom, base, header, dialect);
    if (descriptors.length === 0 || header.pixelsSize === 0) {
        return out;
    }
    const pool = readSection(rom, base + header.pixels, header.pixelsSize, dialect);

    const seen = new Set<number>();
    for (const entry of descriptors) {
        if (seen.has(entry.pixels)) {
            continue;
        }
        if (entry.format === 3 || entry.format === 4) {
            const { width, height } = entry;
            const count = width * height;
            const byteLength = count * (entry.format === 3 ? 2 : 1);
            if (entry.pixels + byteLength > pool.byteLength) {
                continue;
            }
            const pixels = new Uint8Array(count * 4);
            if (entry.format === 3) {
                const words = pool.createTypedArray(
                    Uint16Array,
                    entry.pixels,
                    count,
                    dialect.littleEndian ? Endianness.LITTLE_ENDIAN : Endianness.BIG_ENDIAN,
                );
                for (let i = 0; i < count; i++) {
                    r5g5b5a1(pixels, i * 4, words[i]);
                }
            } else {
                decodeTex_I8(pixels, pool.createDataView(), entry.pixels, width, height);
            }
            seen.add(entry.pixels);
            const format = entry.format === 3 ? 'RGBA16' : 'I8';
            out.push({
                key: entry.pixels,
                name: `${format} @ 0x${entry.pixels.toString(16)}`,
                width,
                height,
                pixels,
            });
            continue;
        }
        const size = formatSize[entry.format];
        if (size === undefined) {
            continue;
        }
        const width = entry.width || 1;
        const height = entry.height || 1;
        const rowBytes = (width * (size === ImageSize.G_IM_SIZ_8b ? 8 : 4)) / 8;
        if (
            entry.pixels + rowBytes * height > pool.byteLength ||
            entry.palette + getTLUTSize(size) * 2 > pool.byteLength
        ) {
            continue;
        }
        seen.add(entry.pixels);
        const format = size === ImageSize.G_IM_SIZ_8b ? 'CI8' : 'CI4';
        out.push({
            key: entry.pixels,
            name: `${format} @ 0x${entry.pixels.toString(16)}`,
            width,
            height,
            pixels: decodeIndexed(
                pool,
                entry.pixels,
                width,
                height,
                size,
                readTLUT(pool, entry.palette, size, dialect.littleEndian),
            ),
        });
    }
    return out;
}

/**
 * Reads the common section layout from a dialect-specific track header.
 * @param view View containing the header.
 * @param base Byte offset of the chunk header in the view.
 * @param dialect Header word layout and byte order.
 * @returns Section locations and element counts for this chunk.
 */
export function readLevelHeader(view: DataView, base: number, dialect: Dialect): LevelHeader {
    const word = (index: number) => view.getUint32(base + index * 4, dialect.littleEndian);
    const [
        objects,
        objectCount,
        textures,
        textureCount,
        pixels,
        pixelsSize,
        coords,
        coordCount,
        stream,
        streamSize,
    ] = dialect.fields.map(word);
    return {
        objects,
        objectCount,
        textures,
        textureCount,
        pixels,
        pixelsSize,
        coords,
        coordCount,
        stream,
        streamSize,
    };
}

/**
 * Reads the chunk's auxiliary track data, including its path and object records.
 * @param rom Track file containing the region section.
 * @param base Byte offset of the chunk header.
 * @param dialect Header layout and section compression conventions.
 * @returns Unpacked region data, or null when the offset or size is zero.
 */
export function readTrackRegion(
    rom: ArrayBufferSlice,
    base: number,
    dialect: Dialect,
): ArrayBufferSlice | null {
    const view = rom.createDataView();
    const [offsetField, sizeField] = dialect.regionFields;
    const offset = view.getUint32(base + offsetField * 4, dialect.littleEndian);
    const size = view.getUint32(base + sizeField * 4, dialect.littleEndian);
    if (offset === 0 || size === 0) {
        return null;
    }
    return readSection(rom, base + offset, size, dialect);
}

/**
 * Walks the forward chain of XG2 chunk headers, or yields the sole base of a single-chunk format.
 * @param file Track data containing the chain.
 * @param base Byte offset of the first chunk.
 * @param dialect Track format specifying the header size and link byte order.
 * @returns An iterator yielding absolute byte offsets into the supplied file.
 * @throws If an XG2 link points backward or outside the track.
 */
export function* trackChunkBases(
    file: ArrayBufferSlice,
    base: number,
    dialect: Dialect,
): Generator<number> {
    const view = file.createDataView();
    let at = base;
    for (;;) {
        yield at;
        if (dialect !== XG2PC && dialect !== XG2) {
            return;
        }
        const next = view.getUint32(at, dialect.littleEndian);
        if (next === 0) {
            return;
        }
        if (base + next <= at || base + next + dialect.headerSize > file.byteLength) {
            throw new Error('Invalid XG2 track chunk offset');
        }
        at = base + next;
    }
}

/**
 * Reads the movement record attached to an XG2 chunk's region root.
 * @param file Track file containing the chunk.
 * @param base Byte offset of its header.
 * @param dialect Track format and byte order.
 * @returns Motion words beginning with the kind, or null for a stationary chunk or one without a
 *     motion table.
 */
export function readChunkMotion(
    file: ArrayBufferSlice,
    base: number,
    dialect: Dialect,
): Int32Array | null {
    if (dialect.regionStructField === null) {
        return null;
    }
    const region = readTrackRegion(file, base, dialect);
    if (region === null) {
        return null;
    }
    const view = file.createDataView();
    const little = dialect.littleEndian;
    const root =
        view.getUint32(base + dialect.regionStructField * 4, little) -
        view.getUint32(base + dialect.regionFields[0] * 4, little);
    const data = region.createDataView();
    const at = data.getUint32(root + 0x5c, little) & REGION_POINTER_MASK;
    if (at === 0) {
        return null;
    }
    const kind = data.getInt32(at, little);
    if (kind === 0) {
        return null;
    }
    const length = kind === 1 ? 9 : kind === 2 ? 10 : 13;
    return region.createTypedArray(
        Int32Array,
        at,
        length,
        little ? Endianness.LITTLE_ENDIAN : Endianness.BIG_ENDIAN,
    );
}

/** Race start in game coordinates with a horizontal forward direction. */
export interface StartLine {
    /** X coordinate of the start. */
    x: number;
    /** Y coordinate of the start. */
    y: number;
    /** Z coordinate of the start. */
    z: number;
    /** X component of the horizontal starting direction. */
    dx: number;
    /** Z component of the horizontal starting direction. */
    dz: number;
}

const REGION_POINTER_MASK = 0xffffff;
const RACING_LINE = 0x38;
const NODE_SIZE = 0x38;
const NODE_FLAG = 0x12;
const NODE_MAX = 8192;

/**
 * Scans the racing line for its first unflagged start node after node zero.
 * @param view View of the unpacked track region.
 * @param nodes Byte offset of the first racing-line node.
 * @param little Byte order for node flags.
 * @returns The node index, or null when the bounded scan finds no start.
 */
export function findStartLineNode(view: DataView, nodes: number, little: boolean): number | null {
    for (let i = 1; i < NODE_MAX && nodes + (i + 2) * NODE_SIZE <= view.byteLength; i++) {
        if (view.getUint16(nodes + i * NODE_SIZE + NODE_FLAG, little) === 0) {
            return i;
        }
    }
    return null;
}

/**
 * Derives starting position and horizontal heading from adjacent racing-line nodes.
 * @param rom Track file containing the region.
 * @param base Byte offset of the track header.
 * @param dialect Track and region format.
 * @returns Start-line pose, or null if the format or region supplies no usable racing line.
 */
export function readStartLine(
    rom: ArrayBufferSlice,
    base: number,
    dialect: Dialect,
): StartLine | null {
    if (dialect.regionStructField === null) {
        return null;
    }
    const region = readTrackRegion(rom, base, dialect);
    if (region === null) {
        return null;
    }
    const view = region.createDataView();
    const romView = rom.createDataView();
    const at =
        romView.getUint32(base + dialect.regionStructField * 4, dialect.littleEndian) -
        romView.getUint32(base + dialect.regionFields[0] * 4, dialect.littleEndian);
    if (at < 0 || at + RACING_LINE + 4 > region.byteLength) {
        return null;
    }
    const nodes = view.getUint32(at + RACING_LINE, dialect.littleEndian) & REGION_POINTER_MASK;
    if (nodes === 0) {
        return null;
    }

    const index = findStartLineNode(view, nodes, dialect.littleEndian);
    if (index === null) {
        return null;
    }
    const node = nodes + index * NODE_SIZE;
    const x = view.getInt32(node + 0, dialect.littleEndian);
    const y = view.getInt32(node + 4, dialect.littleEndian);
    const z = view.getInt32(node + 8, dialect.littleEndian);
    const dx = view.getInt32(node + NODE_SIZE + 0, dialect.littleEndian) - x;
    const dz = view.getInt32(node + NODE_SIZE + 8, dialect.littleEndian) - z;
    const length = Math.hypot(dx, dz) || 1;
    return { x, y, z, dx: dx / length, dz: dz / length };
}

/**
 * Reads the chunk's texture dimensions, encodings and offsets.
 * @param rom Track file containing the descriptor table.
 * @param base Byte offset of the chunk header.
 * @param header Decoded section offsets and descriptor count.
 * @param dialect Field byte order and section compression conventions.
 * @returns Texture descriptors in their stored order.
 */
export function readTextureDescriptors(
    rom: ArrayBufferSlice,
    base: number,
    header: LevelHeader,
    dialect: Dialect,
): TextureDescriptor[] {
    if (header.textures === 0 || header.textureCount === 0) {
        return [];
    }
    const table = readSection(
        rom,
        base + header.textures,
        header.textureCount * TEXTURE_RECORD_SIZE,
        dialect,
    );
    const view = table.createDataView();
    const out: TextureDescriptor[] = [];
    for (let i = 0; i < header.textureCount; i++) {
        const at = i * TEXTURE_RECORD_SIZE;
        out.push({
            width: view.getUint8(at + 0x00),
            height: view.getUint8(at + 0x01),
            format: view.getUint8(at + 0x02),
            pixels: view.getUint32(at + 0x04, dialect.littleEndian),
            palette: view.getUint32(at + 0x08, dialect.littleEndian),
        });
    }
    return out;
}

function readCoordinates(
    rom: ArrayBufferSlice,
    base: number,
    header: LevelHeader,
    dialect: Dialect,
): Int16Array {
    if (header.coords === 0 || header.coordCount === 0) {
        return new Int16Array(0);
    }
    const table = readSection(rom, base + header.coords, header.coordCount * COORD_SIZE, dialect);
    const view = table.createDataView();
    const out = new Int16Array(header.coordCount * 2);
    for (let i = 0; i < header.coordCount; i++) {
        out[i * 2 + 0] = view.getInt16(i * COORD_SIZE + 0, dialect.littleEndian);
        out[i * 2 + 1] = view.getInt16(i * COORD_SIZE + 2, dialect.littleEndian);
    }
    return out;
}

/** Accumulates decoded triangles into indexed meshes grouped by material and route mask. */
class MeshBuilder {
    /** Current RSP vertex slots, with null entries for unloaded vertices. */
    public slots: (Vertex | null)[] = new Array(VERTEX_SLOTS).fill(null);
    private meshes = new Map<string, LevelMesh>();
    private lookup = new Map<string, Map<string, number>>();

    /** Invalidates all vertex slots before decoding a new object. */
    public clearSlots(): void {
        this.slots.fill(null);
    }

    /**
     * Appends a triangle when all corners are loaded, distinct and enabled on at least one route.
     * @param texture Primary texture key or null for flat shading.
     * @param corners Three vertex-slot indices in winding order.
     * @param tint Optional RGB primitive color to multiply into the vertex shade.
     * @param alphaTexture Optional secondary texture key.
     * @param translucent Whether to place the triangle in a blended mesh.
     * @param routeMask Route bit mask, defaulting to all three layouts.
     */
    public triangle(
        texture: number | null,
        corners: readonly number[],
        tint: readonly number[] | null = null,
        alphaTexture?: number,
        translucent = false,
        routeMask = 7,
    ): void {
        if (routeMask === 0) {
            return;
        }
        let picked = corners.map((i) => (i < VERTEX_SLOTS ? this.slots[i] : null));
        if (picked.some((v) => v === null)) {
            return;
        }
        if (tint !== null) {
            picked = (picked as Vertex[]).map((v) => ({
                ...v,
                r: ((v.r * tint[0]) / 0xff) | 0,
                g: ((v.g * tint[1]) / 0xff) | 0,
                b: ((v.b * tint[2]) / 0xff) | 0,
            }));
        }

        const key = `${texture ?? UNTEXTURED}/${alphaTexture}/${translucent}/${routeMask}`;
        let mesh = this.meshes.get(key);
        let seen = this.lookup.get(key);
        if (mesh === undefined || seen === undefined) {
            mesh = { texture, alphaTexture, translucent, routeMask, vertices: [], indices: [] };
            seen = new Map();
            this.meshes.set(key, mesh);
            this.lookup.set(key, seen);
        }

        const indices: number[] = [];
        for (const vertex of picked as Vertex[]) {
            const id =
                `${vertex.x},${vertex.y},${vertex.z},` +
                `${vertex.s},${vertex.t},${vertex.r},${vertex.g},${vertex.b}`;
            let index = seen.get(id);
            if (index === undefined) {
                index = mesh.vertices.length;
                mesh.vertices.push(vertex);
                seen.set(id, index);
            }
            indices.push(index);
        }

        if (new Set(indices).size === indices.length) {
            mesh.indices.push(...indices);
        }
    }

    /**
     * Collects the populated material buckets.
     * @returns Indexed meshes containing at least one triangle.
     */
    public finish(): LevelMesh[] {
        return [...this.meshes.values()].filter((mesh) => mesh.indices.length > 0);
    }
}

function unpackTriangle(word: number): [number, number, number] {
    return [
        (word >>> (2 * INDEX_BITS)) & INDEX_MASK,
        (word >>> INDEX_BITS) & INDEX_MASK,
        word & INDEX_MASK,
    ];
}

/** Geometry, material references and decoding statistics for one track chunk. */
export interface LevelGeometry {
    /** Nonempty meshes built from the object's triangle commands. */
    meshes: LevelMesh[];
    /** Texture records used to resolve local image keys. */
    descriptors: TextureDescriptor[];
    /** Optional collision index for queries against the decoded track. */
    collision?: TrackCollision;
    /** Number of object command streams that ended with the terminator. */
    objectsRun: number;
    /** Number of bytes interpreted from the unpacked geometry stream. */
    bytesConsumed: number;
}

/**
 * Interprets the level bytecode into material-grouped meshes and optional collision data.
 * @param rom Track file containing the chunk.
 * @param base Byte offset of the chunk header.
 * @param dialect Bytecode, section layout and endianness conventions.
 * @param bankCounts Number of image records available in each external texture bank.
 * @param withCollision Requests reconstruction of the track collision index where available.
 * @returns Decoded meshes, descriptors, optional collision data and command-stream statistics.
 */
export function decodeLevelGeometry(
    rom: ArrayBufferSlice,
    base: number,
    dialect: Dialect,
    bankCounts: number[] = [],
    withCollision = false,
): LevelGeometry {
    const romView = rom.createDataView();
    const header = readLevelHeader(romView, base, dialect);
    const descriptors = readTextureDescriptors(rom, base, header, dialect);
    const coords = readCoordinates(rom, base, header, dialect);
    const code = readSection(rom, base + header.stream, header.streamSize, dialect);
    const bytes = code.createTypedArray(Uint8Array);
    const view = code.createDataView();
    const little = dialect.littleEndian;

    const builder = new MeshBuilder();
    const blocks: CollisionBlock[] = [];
    let texture: number | null = null;
    let primitive: number[] | null = null;
    let flat = false;
    let alphaTexture: number | undefined;
    const translucentStart = dialect.triangleFlags
        ? romView.getInt32(base + dialect.headerSize - 8, little)
        : 0;
    const translucentEnd =
        translucentStart +
        (dialect.triangleFlags ? romView.getInt32(base + dialect.headerSize - 4, little) : 0);
    let at = 0;
    let objectsRun = 0;

    for (let object = 0; object < header.objectCount && at < bytes.length; object++) {
        const record = base + header.objects + object * OBJECT_RECORD_SIZE;
        const originX = romView.getInt32(record + 0x00, little);
        const originY = romView.getInt32(record + 0x04, little);
        const originZ = romView.getInt32(record + 0x08, little);
        builder.clearSlots();
        const translucent = object >= translucentStart && object < translucentEnd;

        while (at < bytes.length) {
            const opcode = bytes[at++];
            if (opcode === Opcode.End) {
                objectsRun++;
                break;
            }
            if (opcode > dialect.maxOpcode) {
                break;
            }

            if (withCollision && (opcode === Opcode.Vertices || opcode === Opcode.Normals)) {
                blocks.push({
                    offset: at + 1,
                    stride: opcode === Opcode.Vertices ? VERTEX_SIZE : NORMAL_SIZE,
                    origin: [originX, originY, originZ],
                });
            }
            if (opcode === Opcode.Vertices) {
                const count = bytes[at++];
                for (let i = 0; i < count; i++) {
                    if (at + VERTEX_SIZE > bytes.length) {
                        at = bytes.length;
                        break;
                    }
                    const entry = bytes[at + 6] * 2;
                    if (i < VERTEX_SLOTS) {
                        builder.slots[i] = {
                            x: originX + view.getInt16(at + 0, little),
                            y: originY + view.getInt16(at + 2, little),
                            z: originZ + view.getInt16(at + 4, little),
                            s: entry < coords.length ? coords[entry + 0] : 0,
                            t: entry < coords.length ? coords[entry + 1] : 0,
                            r: bytes[at + 7],
                            g: bytes[at + 8],
                            b: bytes[at + 9],
                        };
                    }
                    at += VERTEX_SIZE;
                }
            } else if (opcode === 20) {
                texture = descriptors[bytes[at++]]?.pixels ?? null;
                alphaTexture = descriptors[bytes[at++]]?.pixels;
            } else if (opcode === Opcode.Texture) {
                const index = bytes[at];
                texture = index < descriptors.length ? descriptors[index].pixels : null;
                at += 1;
            } else if (opcode === Opcode.PrimColor) {
                primitive = [bytes[at], bytes[at + 1], bytes[at + 2]];
                at += 3;
            } else if (opcode === Opcode.TexturedCombine || opcode === Opcode.FlatCombine) {
                flat = opcode === Opcode.FlatCombine;
                alphaTexture = undefined;
            } else if (opcode === 11 || opcode === 19) {
                alphaTexture = undefined;
            } else if (opcode === Opcode.SharedBank || opcode === Opcode.LevelBank) {
                const bank = opcode === Opcode.SharedBank ? 0 : 1;
                const index = bytes[at];
                if (index < (bankCounts[bank] ?? 0)) {
                    texture = bankTextureKey(bank, index);
                }
                at += 1;
            } else if (opcode === Opcode.Triangle || opcode === Opcode.TrianglePair) {
                const mask = dialect.triangleFlags ? bytes[at++] : 0x77;
                const count = opcode === Opcode.TrianglePair ? 2 : 1;
                const primitiveShade = flat && alphaTexture === undefined;
                for (let i = 0; i < count && at + 2 <= bytes.length; i++) {
                    const corners = unpackTriangle(view.getUint16(at, little));
                    builder.triangle(
                        primitiveShade ? null : texture,
                        corners,
                        primitiveShade ? primitive : null,
                        alphaTexture,
                        translucent,
                        (mask >>> (4 * i)) & 7,
                    );
                    at += 2;
                }
            } else if (opcode === Opcode.Normals) {
                at += 1 + bytes[at] * NORMAL_SIZE;
            } else if (opcode === Opcode.ModifyST) {
                const slot = bytes[at];
                const entry = bytes[at + 1] * 2;
                const current = slot < VERTEX_SLOTS ? builder.slots[slot] : null;
                if (current !== null && entry < coords.length) {
                    builder.slots[slot] = {
                        ...current,
                        s: coords[entry + 0],
                        t: coords[entry + 1],
                    };
                }
                at += 2;
            } else {
                at += dialect.operands[opcode] ?? 0;
            }
        }
    }

    let collision: TrackCollision | undefined;
    if (withCollision && (dialect === XG2PC || dialect === XG1)) {
        const region = readTrackRegion(rom, base, dialect);
        if (region) {
            const root =
                romView.getUint32(base + (dialect.regionStructField ?? 12) * 4, little) -
                romView.getUint32(base + dialect.regionFields[0] * 4, little);
            collision = new TrackCollision(region, root, view, blocks, little);
        }
    }
    return { meshes: builder.finish(), descriptors, objectsRun, bytesConsumed: at, collision };
}
