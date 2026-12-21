import ArrayBufferSlice from "../ArrayBufferSlice";
import {ps2BiosDecompress} from "./BIOSROM";
import {assertExists} from "../util";

interface _TypedArrayConstructor<T extends ArrayBufferView> {
    readonly BYTES_PER_ELEMENT: number;
    new(buffer: ArrayBufferLike, byteOffset: number, length?: number): T;
}

interface CommonInfo {
    length: number
}

interface CommonInfoClazz<ClazzType extends ArrayBufferView> {
    clazz: _TypedArrayConstructor<ClazzType>
}

interface VersionedInfo {
    extractBin: (osdsysBin: ArrayBufferSlice) => ArrayBufferSlice;
    symbolOffsets: BinSymbol<number, {}, {}, {}, {}>;
}

function extractCompressedBin(osdsysBin: ArrayBufferSlice): ArrayBufferSlice {
    return ps2BiosDecompress(osdsysBin.slice(0xE00));
}

interface BinSymbol<Common, UInt8, UInt16, UInt32, Float32> {
    TOWER_GRID_BASE_TRANSLATIONS: Common & Float32;
    TOWER_GRID_COORDINATE_ALLOCATION_TABLE: Common & UInt32;
    BASE_TOWER_VERTEX_Z_DISPLACEMENTS_1: Common & Float32;
    BASE_TOWER_VERTEX_Z_DISPLACEMENTS_2: Common & Float32;
    FLARE_COLORS: Common & Float32;
    OPENING_CUBE_BASE_TRANSLATIONS: Common & Float32;
    WARNING_CUBE_BASE_TRANSLATIONS: Common & Float32;
    CAMERA_Z_STATE_THRESHOLDS: Common & UInt32;
    HOUR_REFRACTION_COLOR_TABLE: Common & UInt32;
    MAIN_REFRACTION_COLOR_TABLE: Common & UInt32;
    CLOCK_ORB_COLORS: Common & UInt32;
    CLOCK_CRYSTAL_VERT_TRANSLATIONS: Common & Float32;
    CLOCK_CRYSTAL_VERT_STS: Common & Float32;
    CLOCK_CRYSTAL_QUAD_NORMALS: Common & Float32;
}

const COMMON_SYMBOL_INFO: BinSymbol<CommonInfo, CommonInfoClazz<Uint8Array>, CommonInfoClazz<Uint16Array>, CommonInfoClazz<Uint32Array>, CommonInfoClazz<Float32Array>> = {
    TOWER_GRID_BASE_TRANSLATIONS: { clazz: Float32Array, length: 14 * 9 * 4 },
    TOWER_GRID_COORDINATE_ALLOCATION_TABLE: { clazz: Uint32Array, length: 21 * 6 * 2 },
    BASE_TOWER_VERTEX_Z_DISPLACEMENTS_1: { clazz: Float32Array, length: 14 },
    BASE_TOWER_VERTEX_Z_DISPLACEMENTS_2: { clazz: Float32Array, length: 14 },
    FLARE_COLORS: { clazz: Float32Array, length: 4 * 4 },
    OPENING_CUBE_BASE_TRANSLATIONS: { clazz: Float32Array, length: 5 * 4 },
    WARNING_CUBE_BASE_TRANSLATIONS: { clazz: Float32Array, length: 5 * 4 },
    CAMERA_Z_STATE_THRESHOLDS: { clazz: Uint32Array, length: 8 },
    HOUR_REFRACTION_COLOR_TABLE: { clazz: Uint32Array, length: 5 * 4 },
    MAIN_REFRACTION_COLOR_TABLE: { clazz: Uint32Array, length: 2 * 4 },
    CLOCK_ORB_COLORS: { clazz: Uint32Array, length: 8 * 4 },
    CLOCK_CRYSTAL_VERT_TRANSLATIONS: { clazz: Float32Array, length: 16 * 4 * 4 },
    CLOCK_CRYSTAL_VERT_STS: { clazz: Float32Array, length: 16 * 4 * 4 },
    CLOCK_CRYSTAL_QUAD_NORMALS: { clazz: Float32Array, length: 16 * 4 },
}

const VERSIONED_SYMBOL_INFOS: { [key: string]: VersionedInfo } = {
    "0200EC20040614": {
        extractBin: extractCompressedBin,
        symbolOffsets: {
            TOWER_GRID_BASE_TRANSLATIONS: 0x895f0,
            TOWER_GRID_COORDINATE_ALLOCATION_TABLE: 0x891e0,
            BASE_TOWER_VERTEX_Z_DISPLACEMENTS_1: 0x89e98,
            BASE_TOWER_VERTEX_Z_DISPLACEMENTS_2: 0x89e60,
            FLARE_COLORS: 0x89080,
            OPENING_CUBE_BASE_TRANSLATIONS: 0x89190,
            WARNING_CUBE_BASE_TRANSLATIONS: 0x89ed0,
            CAMERA_Z_STATE_THRESHOLDS: 0x89058,
            HOUR_REFRACTION_COLOR_TABLE: 0x965b0,
            MAIN_REFRACTION_COLOR_TABLE: 0x96610,
            CLOCK_ORB_COLORS: 0x966b0,
            CLOCK_CRYSTAL_VERT_TRANSLATIONS: 0x95bd0,
            CLOCK_CRYSTAL_VERT_STS: 0x95fd0,
            CLOCK_CRYSTAL_QUAD_NORMALS: 0x963d0,
        }
    }
};

export type BinConsts = BinSymbol<{}, Uint8Array, Uint16Array, Uint32Array, Float32Array>;

export function loadBinConsts(romver: string, osdsysBin: ArrayBufferSlice): BinConsts {
    const versionInfo = assertExists(VERSIONED_SYMBOL_INFOS[romver], `PS2 BIOS version ${romver}`);
    const decompBin = versionInfo.extractBin(osdsysBin);

    let result: { [index: string]: any } = {};
    for (const key in COMMON_SYMBOL_INFO) {
        const symKey = key as keyof BinSymbol<any, any, any, any, any>;
        const value = COMMON_SYMBOL_INFO[symKey];
        const offset = versionInfo.symbolOffsets[symKey];
        result[key] = decompBin.createTypedArray(value.clazz as _TypedArrayConstructor<ArrayBufferView>, offset, value.length);
    }
    return result as BinConsts;
}
