import ArrayBufferSlice from "../ArrayBufferSlice";
import {assertExists} from "../util";
import { HD, parseHD, SQ, parseSQ } from "./OsdSnd/OsdSnd";
import {
    buildTEXCCRYS, buildTEXCORB,
    buildTEXOBLPC,
    buildTEXOFOGC,
    loadTexture,
    makeTextureLoadContext,
    Texture,
    TextureLoadContext
} from "./Textures";
import {GfxDevice} from "../gfx/platform/GfxPlatform";
import {ResourceID} from "./ResourceIDs";
import {downloadBufferSlice} from "../DownloadUtils";
import {BinConsts, loadBinConsts} from "./BinConsts";

const RESET = new Uint8Array([0x52, 0x45, 0x53, 0x45, 0x54, 0, 0, 0, 0, 0]);

function findInBuffer(needle: Uint8Array, haystack: Uint8Array): number {
    let needleCur = 0;
    for (let i = 0; i < haystack.byteLength; ++i) {
        if (haystack[i] === needle[needleCur]) {
            ++needleCur;
            if (needleCur == needle.byteLength) {
                return i + 1 - needleCur;
            }
        } else {
            needleCur = 0;
        }
    }
    return -1;
}

export function ps2BiosDecompress(data: ArrayBufferSlice): ArrayBufferSlice {
    const length = data.createTypedArray(Uint32Array, 0, 1)[0];
    const src = data.createTypedArray(Uint8Array);
    const dst = new Uint8Array(length);
    let si = 4;
    let di = 0;
    let run = 0;
    let desc = 0;
    let mask = 0;
    let shift = 0;

    function rd(buf: Uint8Array, idx: number) {
        return idx >= 0 && idx < buf.length ? buf[idx] : 0;
    }

    while (di <= length) {
        if (run === 0) {
            run = 30
            desc = 0
            for (let i = 0; i < 4; ++i) {
                desc = (desc << 8) | rd(src, si)
                si += 1
            }
            const n = desc & 3
            shift = 14 - n
            mask = 0x3FFF >>> n
        }
        if ((desc & (1 << (run + 1))) === 0) {
            if (di < length) {
                dst[di] = rd(src, si)
            }
            di += 1
            si += 1
        } else {
            let h = rd(src, si) << 8
            si += 1
            h |= rd(src, si)
            si += 1
            let co = di - ((h & mask) + 1)
            for (let i = 0, end = 2 + (h >> shift) + 1; i < end; ++i) {
                if (di < length) {
                    dst[di] = rd(dst, co)
                }
                di += 1
                co += 1
            }
        }
        run -= 1
    }

    return ArrayBufferSlice.fromView(dst);
}

export class ROMDir {
    constructor(public name: string, public extInfoSize: number, public fileSize: number, public fileOffset: number) {
    }

    static parse(buffer: ArrayBufferSlice, fileOffset: number): ROMDir {
        let nameEnd = buffer.createTypedArray(Uint8Array, 0, 10).indexOf(0);
        if (nameEnd === -1) {
            nameEnd = 10;
        }
        const name = new TextDecoder("utf-8").decode(buffer.createTypedArray(Uint8Array, 0, nameEnd));
        const extInfoSize = buffer.createTypedArray(Uint16Array, 10, 1)[0];
        const fileSize = buffer.createTypedArray(Uint32Array, 12, 1)[0];
        return new ROMDir(name, extInfoSize, fileSize, fileOffset);
    }

    public get(imageData: ArrayBufferSlice): ArrayBufferSlice {
        return imageData.slice(this.fileOffset, this.fileOffset + this.fileSize);
    }

    public writeInto(buffer: Uint8Array, offset: number) {
        buffer.set(new TextEncoder().encode(this.name), offset);
        const view = new DataView(buffer.buffer);
        view.setUint16(offset + 10, this.extInfoSize, true);
        view.setUint32(offset + 12, this.fileSize, true);
    }
}

export class ROMImage {
    constructor(public buffer: ArrayBufferSlice, public romdirMap: Map<string, ROMDir>) {
    }

    static parse(buffer: ArrayBufferSlice): ROMImage {
        let romdirCur = findInBuffer(RESET, buffer.createTypedArray(Uint8Array));
        let fileOffset = 0
        let romdirMap: Map<string, ROMDir> = new Map();
        while (true) {
            const romdir = ROMDir.parse(buffer.slice(romdirCur, romdirCur + 16), fileOffset);
            fileOffset += (romdir.fileSize + 15) >>> 4 << 4;
            if (romdir.name === "") {
                break;
            }
            romdirMap.set(romdir.name, romdir);
            romdirCur += 16;
        }
        return new ROMImage(buffer, romdirMap);
    }

    public get(name: string): ArrayBufferSlice {
        return assertExists(this.romdirMap.get(name)).get(this.buffer);
    }

    public has(name: string): boolean {
        return this.romdirMap.has(name);
    }
}

export interface SequencePair {
    hd: HD;
    sq: SQ;
}

export class BIOSROM {
    public sequences: Map<ResourceID, SequencePair> = new Map<ResourceID, SequencePair>();
    public textures: Map<ResourceID, Texture> = new Map<ResourceID, Texture>();
    public binConsts: BinConsts;
    public romver: string;

    constructor(biosBuffer: ArrayBufferSlice, device: GfxDevice) {
        const mainImage = ROMImage.parse(biosBuffer);

        // Load ROMVER as string.
        const romverBin = mainImage.get("ROMVER");
        const romverStrEnd = romverBin.createTypedArray(Uint8Array).indexOf(0);
        this.romver = new TextDecoder("utf-8").decode(romverBin.createTypedArray(Uint8Array, 0, romverStrEnd)).trim();

        // Load BinConsts.
        const osdsysBin = mainImage.get("OSDSYS");
        this.binConsts = loadBinConsts(this.romver, osdsysBin);

        // Load SNDIMAGE span of resources.
        if (mainImage.has(ResourceID[ResourceID.SNDIMAGE])) {
            const sndImage = ROMImage.parse(mainImage.get(ResourceID[ResourceID.SNDIMAGE]));
            // SNDOSDDH and SNDOSDDB appear to be unused, so just use SNDBOOTH and SNDBOOTB for everything.
            const sndBootB = ps2BiosDecompress(sndImage.get(ResourceID[ResourceID.SNDBOOTB]));
            const sndBootH = parseHD(ps2BiosDecompress(sndImage.get(ResourceID[ResourceID.SNDBOOTH])), sndBootB.createTypedArray(Uint8Array));
            for (let i = ResourceID.SNDIMAGE + 1; i < ResourceID.TEXIMAGE; ++i) {
                const id: ResourceID = i;
                const name = ResourceID[id];
                if (name.endsWith("S")) {
                    this.sequences.set(id, {
                        hd: sndBootH,
                        sq: parseSQ(ps2BiosDecompress(sndImage.get(name)))
                    });
                }
            }
        }

        const loadContext: TextureLoadContext = makeTextureLoadContext();

        // Load TEXIMAGE span of resources.
        const texImage = ROMImage.parse(mainImage.get(ResourceID[ResourceID.TEXIMAGE]));
        for (let i = ResourceID.TEXIMAGE + 1; i < ResourceID.ICOIMAGE; ++i) {
            const id: ResourceID = i;
            this.textures.set(id, loadTexture(id, ps2BiosDecompress(texImage.get(ResourceID[id])), device, loadContext));
        }

        // Combine TEXOFOG4,2,1 into channel-packed texture.
        this.textures.set(ResourceID.TEXOFOGC, buildTEXOFOGC(device, loadContext));

        // Combine TEXOBLPR,TEXOBLP into channel-packed texture.
        this.textures.set(ResourceID.TEXOBLPC, buildTEXOBLPC(device, loadContext));

        // Combine TEXCBUMP,TEXCBINV,TEXCFLOW into channel-packed texture.
        this.textures.set(ResourceID.TEXCCRYS, buildTEXCCRYS(device, loadContext));

        // Combine TEXCBLUR,TEXCNAVI into channel-packed texture.
        this.textures.set(ResourceID.TEXCORB, buildTEXCORB(device, loadContext));
    }

    public destroy(device: GfxDevice) {
        this.textures.forEach((texture) => device.destroyTexture(texture.gfxTexture));
    }
}
