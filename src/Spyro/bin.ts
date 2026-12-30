import ArrayBufferSlice from "../ArrayBufferSlice";
import { parseVRAMImage, SpyroVRAMImage } from "./bin/texture";

export const SPYRO_POSITION_SCALE = 1.0 / 16.0;
const VRAM_SIZE = 0x80000;
const EMPTY_ARRAYBUFFERSLICE = new ArrayBufferSlice(new Uint8Array().buffer);

interface ClassTableEntry {
    index: number;
    offset: number;
    classId: number;
}

export interface SpyroModelTable {
    data: ArrayBufferSlice;
    classes: ClassTableEntry[];
}

export interface SpyroReflection {
    page: number;
    clut: number;
}

export interface SpyroLevelRawData {
    vram: ArrayBufferSlice;
    vramImages: SpyroVRAMImage[];
    textureTable: ArrayBufferSlice;
    ground: ArrayBufferSlice;
    sky: ArrayBufferSlice;
    mobyInstances: ArrayBufferSlice;
    portals: ArrayBufferSlice;
    modelTable: SpyroModelTable;
    reflection: SpyroReflection;
}

class Parser {
    public offset: number = 0;
    private data: DataView;

    constructor(public buffer: ArrayBufferSlice) {
        this.data = buffer.createDataView();
    }

    public getSubfile(i: number): ArrayBufferSlice {
        const ret = this.offset;
        this.offset = i * 8;
        const sf_off = this.getUint32();
        const sf_size = this.getUint32();
        let subfile;
        if (sf_off === 0 || sf_size === 0) {
            subfile = EMPTY_ARRAYBUFFERSLICE;
        } else {
            subfile = this.buffer.subarray(sf_off, sf_size);
        }
        this.offset = ret;
        return subfile;
    }

    public readSection(): ArrayBufferSlice {
        const size = this.getUint32();
        if (size <= 8 && size >= 4) {
            // "empty" sections will be just the size itself or size + 4 padding bytes
            this.offset += size - 4;
            return EMPTY_ARRAYBUFFERSLICE;
        } else if (size > 8) {
            const section = this.buffer.subarray(this.offset, size - 4);
            this.offset += size - 4;
            return section;
        } else {
            console.warn("Section size too small. Hexpat is wrong!", `${size} at 0x${this.offset - 4}`);
            return EMPTY_ARRAYBUFFERSLICE;
        }
    }

    public skipSection() {
        const size = this.getUint32();
        if (size < 4) {
            console.warn("Section size too small. Further problems may occur...", `${size} at 0x${this.offset - 4}`);
        }
        this.offset += size - 4;
    }

    public skip(n: number) {
        this.offset += n;
    }

    public getUint8(): number {
        const n = this.data.getUint8(this.offset);
        this.offset += 1;
        return n;
    }

    public getUint32(): number {
        const n = this.data.getUint32(this.offset, true);
        this.offset += 4;
        return n;
    }

    public getUint32At(offset: number): number {
        return this.data.getUint32(offset, true);
    }

    public getInt32At(offset: number): number {
        return this.data.getInt32(offset, true);
    }
}

function parseModelTable(data: ArrayBufferSlice, baseOffset: number, gameNumber: number): SpyroModelTable {
    const view = data.createDataView();
    const classes = baseOffset + 64 * 4;
    const entries: ClassTableEntry[] = [];
    for (let index = 0; index < 64; index++) {
        const offset = view.getInt32(baseOffset + index * 4, true);
        const classId = view.getUint16(classes + index * 2, true);
        if (index > 0 && (offset <= 0 || (gameNumber !== 1 && classId === 0))) {
            break;
        }
        entries.push({ index, offset, classId });
    }
    return { data, classes: entries };
}

function parseReflection(scene: ArrayBufferSlice, gameNumber: number): SpyroReflection {
    if (scene.byteLength < 0x86 + 2) {
        return { page: 0, clut: 0 };
    }
    const data = scene.createDataView();
    if (gameNumber === 1) {
        return { page: data.getUint16(0x86, true), clut: data.getUint16(0x82, true) };
    }
    const word = data.getUint32([0, 0x10, 0x14][gameNumber - 1], true);
    return { page: word & 0xFFFF, clut: word >>> 16 };
}

export function parseColors(data: DataView, offset: number, count: number): number[][] {
    const colors: number[][] = Array(count);
    for (let i = 0; i < count; i++, offset += 4) {
        colors[i] = [data.getUint8(offset), data.getUint8(offset + 1), data.getUint8(offset + 2)];
    }
    return colors;
}

export function parseSubfile(data: ArrayBufferSlice, isStandard: boolean): SpyroLevelRawData {
    const file = new Parser(data);

    let vram;
    if (!isStandard && file.getUint32At(4) === 0) {
        // flyover levels will have smaller vram and no sound data
        // but the subfile 1 size is set to 0 sometimes for some reason (???), use the subfile 2 offset to determine size
        vram = data.subarray(file.getUint32At(0), file.getUint32At(8) - file.getUint32At(0));
    } else {
        const subfile1 = file.getSubfile(0);
        vram = subfile1.subarray(0, Math.min(VRAM_SIZE, subfile1.byteLength));
        // remainder of subfile 1 is sound data (if present)
    }

    const subfile2 = new Parser(file.getSubfile(1));
    const textureTable = subfile2.readSection();
    const ground = subfile2.readSection();
    if (isStandard) {
        subfile2.skipSection(); // visibility
        subfile2.skipSection(); // surface types
        subfile2.skipSection(); // collision data
    }
    const sky = subfile2.readSection();
    let portals = EMPTY_ARRAYBUFFERSLICE;
    if (isStandard) {
        portals = subfile2.buffer.subarray(subfile2.offset);
        // moby class data
        // sound effect section
    }

    // subfile 3 is entirely mobys

    // scene subfile, will replace later with more data parsed
    const subfile4 = new Parser(file.getSubfile(3));
    let mobyInstances;
    if (isStandard) {
        subfile4.skip(136); // header (start pos, angle, some other stuff)
        subfile4.skipSection(); // texture frames
        subfile4.skipSection(); // texture scroll
        subfile4.skipSection(); // animated vertices
        subfile4.skipSection(); // animated low vertices
        subfile4.skipSection(); // collision tirangles
        subfile4.skipSection(); // animated colors
        subfile4.skipSection(); // animated low colors
        mobyInstances = subfile4.readSection();
        // moby data (need to check if same as class data)
        // moby groups
        // "grid" (space reserved for moby lists in memory or something), exactly 0x2004 bytes after size
        // pointers
        // demo controller input (when there)
    } else {
        mobyInstances = EMPTY_ARRAYBUFFERSLICE;
    }

    // any subfiles beyond 4 are related to dragon statues, majority of data is their voice lines

    const modelTable = parseModelTable(data, 0x50, 1);
    const reflection = parseReflection(file.getSubfile(3), 1);
    return { vram, vramImages: [], textureTable, ground, sky, mobyInstances, portals, modelTable, reflection };
}

export function parseSubfile2(data: ArrayBufferSlice, gameNumber: number, levelNumber: number, isFlyover: boolean): SpyroLevelRawData {
    const file = new Parser(data);

    const subfile1 = file.getSubfile(0);
    const vram = subfile1.subarray(0, Math.min(VRAM_SIZE, subfile1.byteLength));
    // remainder of subfile 1 is sound data (if present)
    const vramImages: SpyroVRAMImage[] = [];
    const addVRAMImage = (data: DataView, offset: number) => {
        const image = parseVRAMImage(data, offset);
        if (image !== null) {
            vramImages.push(image);
        }
    };

    if (gameNumber === 3 && !isFlyover) {
        const models = file.getSubfile(2);
        if (models.byteLength >= 4) {
            const modelsData = models.createDataView();
            addVRAMImage(modelsData, modelsData.getUint32(0, true));
        }
    }

    let ground = EMPTY_ARRAYBUFFERSLICE;
    let sky = EMPTY_ARRAYBUFFERSLICE;
    let mobyInstances = EMPTY_ARRAYBUFFERSLICE;
    let modelTable: SpyroModelTable | null = null;

    const subfile2 = new Parser(file.getSubfile(1));
    const textureTable = subfile2.readSection();
    if (levelNumber === 0) {
        ground = subfile2.readSection();
    } else {
        // sublevel is specified, don't bother reading parent ground
        subfile2.skipSection();
    }
    subfile2.skipSection();
    subfile2.skipSection();
    if (!isFlyover) {
        if (gameNumber === 2) {
            subfile2.skipSection();
            subfile2.skipSection();
        }
        subfile2.skip(12);
        subfile2.skipSection(); // collision data
    }
    sky = subfile2.readSection();
    let portals = EMPTY_ARRAYBUFFERSLICE;
    if (levelNumber === 0 && !isFlyover) {
        portals = subfile2.readSection();
    }
    // some other stuff like particle and sound effects, egg names in s3

    // sublevels' first subfile (up to 3)
    if (gameNumber === 3 && levelNumber > 0) {
        const i = [4, 6, 8][levelNumber - 1];
        const sf = file.getSubfile(i);
        if (sf.byteLength > 0) {
            const subfile = new Parser(sf);
            subfile.skipSection();
            modelTable = parseModelTable(sf.subarray(4), subfile.offset - 4, gameNumber);
            subfile.skip(64 * 6);
            ground = subfile.readSection();
            subfile.skipSection();
            subfile.skipSection();
            subfile.skipSection();
            subfile.skipSection();
            addVRAMImage(sf.createDataView(), subfile.offset);
        } else {
            console.warn("Could not find first subfile for sublevel", levelNumber);
        }
    }

    const scene = file.getSubfile(gameNumber === 3 && levelNumber > 0 ? [5, 7, 9][levelNumber - 1] : 3);
    const reflection = parseReflection(scene, gameNumber);
    if (scene.byteLength === 0) {
        console.warn("Could not find scene for sublevel", levelNumber);
    } else if (!isFlyover) {
        const subfile4 = new Parser(scene);
        // some sort of header
        if (gameNumber === 3) {
            subfile4.skip(48);
            const sceneSky = subfile4.readSection();
            if (sceneSky.byteLength > 0) {
                sky = sceneSky;
            }
        } else {
            // weird fix for s2
            subfile4.skip(25);
            const unk = subfile4.getUint8();
            if (unk === 0xFF) {
                subfile4.skip(18);
            } else {
                subfile4.skip(-6);
            }
            subfile4.skipSection();
        }
        subfile4.skipSection();
        subfile4.skipSection();
        subfile4.skipSection();
        subfile4.skipSection();
        subfile4.skipSection();
        subfile4.skipSection();
        subfile4.skipSection();
        if (gameNumber === 3) {
            subfile4.skipSection(); // help text
            subfile4.skipSection();
            subfile4.skipSection();
            subfile4.skipSection();
        }
        mobyInstances = subfile4.readSection();
        // same remaining sections as s1 except there's no grid section
    }

    if (modelTable === null) {
        modelTable = parseModelTable(data, [0x40, 0xA0][gameNumber - 2], gameNumber);
    }
    return { vram, vramImages, textureTable, ground, sky, mobyInstances, portals, modelTable: modelTable, reflection };
}
