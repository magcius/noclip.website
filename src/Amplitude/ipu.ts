import ArrayBufferSlice from '../ArrayBufferSlice.js';

const headerSize = 16;
const magicIpum = 0x6d757069;

const flagIdpMask = 0x03;
const flagDtd = 0x04;
const flagAlternateScan = 0x10;
const flagIntraVlc = 0x20;
const flagQst = 0x40;
const flagMpeg1 = 0x80;

const idecQuantiserCode = 1;

const zigzag = [
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20,
    13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59,
    52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];
const alternateScan = [
    0, 8, 16, 24, 1, 9, 2, 10, 17, 25, 32, 40, 48, 56, 57, 49, 41, 33, 26, 18, 3, 11, 4, 12, 19, 27,
    34, 42, 50, 58, 35, 43, 51, 59, 20, 28, 5, 13, 6, 14, 21, 29, 36, 44, 52, 60, 37, 45, 53, 61,
    22, 30, 7, 15, 23, 31, 38, 46, 54, 62, 39, 47, 55, 63,
];
const intraMatrix = [
    8, 16, 19, 22, 26, 27, 29, 34, 16, 16, 22, 24, 27, 29, 34, 37, 19, 22, 26, 27, 29, 34, 34, 38,
    22, 22, 26, 27, 29, 34, 37, 40, 22, 26, 27, 29, 32, 35, 40, 48, 26, 27, 29, 32, 35, 40, 48, 58,
    26, 27, 29, 34, 38, 46, 56, 69, 27, 29, 35, 38, 46, 56, 69, 83,
];
const nonLinearQscale = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 18, 20, 22, 24, 28, 32, 36, 40, 44, 48, 52, 56, 64,
    72, 80, 88, 96, 104, 112,
];

const dcLumCodes = [
    [4, 3],
    [0, 2],
    [1, 2],
    [5, 3],
    [6, 3],
    [14, 4],
    [30, 5],
    [62, 6],
    [126, 7],
    [254, 8],
    [510, 9],
    [511, 9],
];
const dcChromaCodes = [
    [0, 2],
    [1, 2],
    [2, 2],
    [6, 3],
    [14, 4],
    [30, 5],
    [62, 6],
    [126, 7],
    [254, 8],
    [510, 9],
    [1022, 10],
    [1023, 10],
];

const acB14 = [
    0x3, 2, 0x4, 4, 0x5, 5, 0x6, 7, 0x26, 8, 0x21, 8, 0xa, 10, 0x1d, 12, 0x18, 12, 0x13, 12, 0x10,
    12, 0x1a, 13, 0x19, 13, 0x18, 13, 0x17, 13, 0x1f, 14, 0x1e, 14, 0x1d, 14, 0x1c, 14, 0x1b, 14,
    0x1a, 14, 0x19, 14, 0x18, 14, 0x17, 14, 0x16, 14, 0x15, 14, 0x14, 14, 0x13, 14, 0x12, 14, 0x11,
    14, 0x10, 14, 0x18, 15, 0x17, 15, 0x16, 15, 0x15, 15, 0x14, 15, 0x13, 15, 0x12, 15, 0x11, 15,
    0x10, 15, 0x3, 3, 0x6, 6, 0x25, 8, 0xc, 10, 0x1b, 12, 0x16, 13, 0x15, 13, 0x1f, 15, 0x1e, 15,
    0x1d, 15, 0x1c, 15, 0x1b, 15, 0x1a, 15, 0x19, 15, 0x13, 16, 0x12, 16, 0x11, 16, 0x10, 16, 0x5,
    4, 0x4, 7, 0xb, 10, 0x14, 12, 0x14, 13, 0x7, 5, 0x24, 8, 0x1c, 12, 0x13, 13, 0x6, 5, 0xf, 10,
    0x12, 12, 0x7, 6, 0x9, 10, 0x12, 13, 0x5, 6, 0x1e, 12, 0x14, 16, 0x4, 6, 0x15, 12, 0x7, 7, 0x11,
    12, 0x5, 7, 0x11, 13, 0x27, 8, 0x10, 13, 0x23, 8, 0x1a, 16, 0x22, 8, 0x19, 16, 0x20, 8, 0x18,
    16, 0xe, 10, 0x17, 16, 0xd, 10, 0x16, 16, 0x8, 10, 0x15, 16, 0x1f, 12, 0x1a, 12, 0x19, 12, 0x17,
    12, 0x16, 12, 0x1f, 13, 0x1e, 13, 0x1d, 13, 0x1c, 13, 0x1b, 13, 0x1f, 16, 0x1e, 16, 0x1d, 16,
    0x1c, 16, 0x1b, 16, 0x1, 6, 0x2, 2,
];
const acB15 = [
    0x02, 2, 0x06, 3, 0x07, 4, 0x1c, 5, 0x1d, 5, 0x05, 6, 0x04, 6, 0x7b, 7, 0x7c, 7, 0x23, 8, 0x22,
    8, 0xfa, 8, 0xfb, 8, 0xfe, 8, 0xff, 8, 0x1f, 14, 0x1e, 14, 0x1d, 14, 0x1c, 14, 0x1b, 14, 0x1a,
    14, 0x19, 14, 0x18, 14, 0x17, 14, 0x16, 14, 0x15, 14, 0x14, 14, 0x13, 14, 0x12, 14, 0x11, 14,
    0x10, 14, 0x18, 15, 0x17, 15, 0x16, 15, 0x15, 15, 0x14, 15, 0x13, 15, 0x12, 15, 0x11, 15, 0x10,
    15, 0x02, 3, 0x06, 5, 0x79, 7, 0x27, 8, 0x20, 8, 0x16, 13, 0x15, 13, 0x1f, 15, 0x1e, 15, 0x1d,
    15, 0x1c, 15, 0x1b, 15, 0x1a, 15, 0x19, 15, 0x13, 16, 0x12, 16, 0x11, 16, 0x10, 16, 0x05, 5,
    0x07, 7, 0xfc, 8, 0x0c, 10, 0x14, 13, 0x07, 5, 0x26, 8, 0x1c, 12, 0x13, 13, 0x06, 6, 0xfd, 8,
    0x12, 12, 0x07, 6, 0x04, 9, 0x12, 13, 0x06, 7, 0x1e, 12, 0x14, 16, 0x04, 7, 0x15, 12, 0x05, 7,
    0x11, 12, 0x78, 7, 0x11, 13, 0x7a, 7, 0x10, 13, 0x21, 8, 0x1a, 16, 0x25, 8, 0x19, 16, 0x24, 8,
    0x18, 16, 0x05, 9, 0x17, 16, 0x07, 9, 0x16, 16, 0x0d, 10, 0x15, 16, 0x1f, 12, 0x1a, 12, 0x19,
    12, 0x17, 12, 0x16, 12, 0x1f, 13, 0x1e, 13, 0x1d, 13, 0x1c, 13, 0x1b, 13, 0x1f, 16, 0x1e, 16,
    0x1d, 16, 0x1c, 16, 0x1b, 16, 0x01, 6, 0x06, 4,
];
const acRun = [
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3,
    3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14,
    15, 15, 16, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31,
];
const acLevel = [
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26,
    27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    13, 14, 15, 16, 17, 18, 1, 2, 3, 4, 5, 1, 2, 3, 4, 1, 2, 3, 1, 2, 3, 1, 2, 3, 1, 2, 1, 2, 1, 2,
    1, 2, 1, 2, 1, 2, 1, 2, 1, 2, 1, 2, 1, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
];

const acEscape = -1;
const acEnd = -2;

function buildVlc(codes: ArrayLike<number>, values: ArrayLike<number>, bits: number): Int32Array {
    const table = new Int32Array(1 << bits);
    for (let i = 0; i < values.length; i++) {
        const code = codes[i * 2];
        const length = codes[i * 2 + 1];
        const shift = bits - length;
        table.fill((values[i] << 8) | length, code << shift, (code + 1) << shift);
    }
    return table;
}

const dcBits = 10;
const acBits = 16;
const dcLumVlc = buildVlc(
    dcLumCodes.flat(),
    dcLumCodes.map((_, i) => i),
    dcBits,
);
const dcChromaVlc = buildVlc(
    dcChromaCodes.flat(),
    dcChromaCodes.map((_, i) => i),
    dcBits,
);
const acValues = acRun.map((run, i) => (run << 8) | acLevel[i]).concat([acEscape, acEnd]);
const acB14Vlc = buildVlc(acB14, acValues, acBits);
const acB15Vlc = buildVlc(acB15, acValues, acBits);

const idctBasis = new Float32Array(64);
for (let x = 0; x < 8; x++) {
    for (let u = 0; u < 8; u++) {
        idctBasis[x * 8 + u] =
            ((u === 0 ? Math.SQRT1_2 : 1) / 2) * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
}

const cscLum = new Int32Array(256);
const cscRCr = new Int32Array(256);
const cscGCr = new Int32Array(256);
const cscGCb = new Int32Array(256);
const cscBCb = new Int32Array(256);
for (let i = 0; i < 256; i++) {
    cscLum[i] = (0x95 * Math.max(0, i - 16)) >> 6;
    cscRCr[i] = (0xcc * (i - 128)) >> 6;
    cscGCr[i] = (-0x68 * (i - 128)) >> 6;
    cscGCb[i] = (-0x32 * (i - 128)) >> 6;
    cscBCb[i] = (0x102 * (i - 128)) >> 6;
}

class BitReader {
    public pos = 0;

    constructor(private data: Uint8Array) {}

    public peek(n: number): number {
        const d = this.data;
        const i = this.pos >>> 3;
        const end = d.length;
        const w =
            (((i < end ? d[i] : 0) << 24) |
                ((i + 1 < end ? d[i + 1] : 0) << 16) |
                ((i + 2 < end ? d[i + 2] : 0) << 8) |
                (i + 3 < end ? d[i + 3] : 0)) >>>
            0;
        return ((w << (this.pos & 7)) >>> 0) >>> (32 - n);
    }

    public read(n: number): number {
        const v = this.peek(n);
        this.pos += n;
        return v;
    }

    public vlc(table: Int32Array, bits: number): number {
        const e = table[this.peek(bits)];
        if (e === 0) {
            throw new Error(`IPU: invalid VLC at bit ${this.pos}`);
        }
        this.pos += e & 0xff;
        return e >> 8;
    }
}

/** A PS2 IPU movie, decoded one frame at a time. */
export class IpuMovie {
    /** Width in pixels. */
    public width: number;
    /** Height in pixels. */
    public height: number;
    /** Number of frames. */
    public frameCount: number;
    /** Whether frames are reduced to the 16-bit colour the game uploads. */
    public rgb16 = true;

    private data: Uint8Array;
    private frameStart: Uint32Array;
    private frameEnd: Uint32Array;
    private planeY: Uint8Array;
    private planeCb: Uint8Array;
    private planeCr: Uint8Array;
    private block = new Int32Array(64);
    private temp = new Float32Array(64);

    constructor(buffer: ArrayBufferSlice) {
        const view = buffer.createDataView();
        if (view.getUint32(0x00, true) !== magicIpum) {
            throw new Error('IPU: bad magic');
        }
        this.width = view.getUint16(0x08, true);
        this.height = view.getUint16(0x0a, true);
        const headerFrames = view.getUint32(0x0c, true);
        this.data = buffer.createTypedArray(Uint8Array);

        const d = this.data;
        this.frameStart = new Uint32Array(headerFrames);
        this.frameEnd = new Uint32Array(headerFrames);
        let pos = headerSize;
        let n = 0;
        for (let i = pos + 1; n < headerFrames && i + 2 < d.length; i++) {
            if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1) {
                this.frameStart[n] = pos;
                this.frameEnd[n++] = i;
                pos = i + 4;
                i = pos;
            }
        }
        this.frameCount = n;

        this.planeY = new Uint8Array(this.width * this.height);
        this.planeCb = new Uint8Array((this.width >> 1) * (this.height >> 1));
        this.planeCr = new Uint8Array((this.width >> 1) * (this.height >> 1));
    }

    /**
     * Decodes a frame into RGBA8, top row first.
     *
     * @param index Frame number from 0.
     * @param out Buffer of width times height times 4 bytes to reuse; a new one when omitted.
     * @returns Decoded pixels, `out` when given.
     */
    public decodeFrame(index: number, out?: Uint8Array): Uint8Array {
        const { width, height } = this;
        if (out === undefined) {
            out = new Uint8Array(width * height * 4);
        }
        if (!(index >= 0 && index < this.frameCount)) {
            throw new Error(`IPU: frame ${index} out of range`);
        }

        const bits = new BitReader(this.data.subarray(0, this.frameEnd[index]));
        bits.pos = this.frameStart[index] * 8;
        const flags = bits.read(8);
        const mpeg1 = (flags & flagMpeg1) !== 0;
        const dtd = (flags & flagDtd) !== 0;
        const qst = (flags & flagQst) !== 0;
        const dcShift = 3 - (flags & flagIdpMask);
        const scan = flags & flagAlternateScan ? alternateScan : zigzag;
        const acVlc = !mpeg1 && flags & flagIntraVlc ? acB15Vlc : acB14Vlc;
        const toQscale = (code: number) => (qst ? nonLinearQscale[code] : code << 1);

        const dcPred = [0, 0, 0];
        dcPred[0] = dcPred[1] = dcPred[2] = 1 << (7 + (flags & flagIdpMask));
        let qscale = toQscale(idecQuantiserCode);
        const chromaWidth = width >> 1;

        for (let mbY = 0; mbY < height; mbY += 16) {
            for (let mbX = 0; mbX < width; mbX += 16) {
                if ((mbX | mbY) !== 0 && bits.read(1) !== 1) {
                    throw new Error('IPU: unexpected macroblock address increment');
                }
                let quant = false;
                if (bits.read(1) === 0) {
                    if (bits.read(1) !== 1) {
                        throw new Error('IPU: bad macroblock type');
                    }
                    quant = true;
                }
                const fieldDct = dtd && bits.read(1) === 1;
                if (quant) {
                    qscale = toQscale(bits.read(5));
                }

                for (let n = 0; n < 6; n++) {
                    const component = n < 4 ? 0 : n - 3;
                    this.decodeBlock(bits, component, scan, acVlc, qscale, mpeg1, dcShift, dcPred);
                    if (n < 4) {
                        const x = mbX + ((n & 1) << 3);
                        const y = fieldDct ? mbY + (n >> 1) : mbY + ((n & 2) << 2);
                        this.idctPut(this.planeY, y * width + x, fieldDct ? width * 2 : width);
                    } else {
                        this.idctPut(
                            n === 4 ? this.planeCb : this.planeCr,
                            (mbY >> 1) * chromaWidth + (mbX >> 1),
                            chromaWidth,
                        );
                    }
                }
            }
        }

        this.convert(out);
        return out;
    }

    private decodeBlock(
        bits: BitReader,
        component: number,
        scan: number[],
        acVlc: Int32Array,
        qscale: number,
        mpeg1: boolean,
        dcShift: number,
        dcPred: number[],
    ): void {
        const block = this.block;
        block.fill(0);

        const size = bits.vlc(component === 0 ? dcLumVlc : dcChromaVlc, dcBits);
        if (size !== 0) {
            const v = bits.read(size);
            dcPred[component] += v < 1 << (size - 1) ? v - (1 << size) + 1 : v;
        }
        block[0] = mpeg1 ? dcPred[component] * intraMatrix[0] : dcPred[component] << dcShift;
        let sum = block[0];

        let i = 0;
        for (;;) {
            const e = bits.vlc(acVlc, acBits);
            if (e === acEnd) {
                break;
            }
            let run: number;
            let level: number;
            if (e === acEscape) {
                run = bits.read(6);
                if (mpeg1) {
                    level = bits.read(8);
                    if (level === 0) {
                        level = bits.read(8);
                    } else if (level === 128) {
                        level = bits.read(8) - 256;
                    } else if (level > 128) {
                        level -= 256;
                    }
                } else {
                    level = bits.read(12);
                    if (level >= 2048) {
                        level -= 4096;
                    }
                }
            } else {
                run = e >> 8;
                level = e & 0xff;
                if (bits.read(1)) {
                    level = -level;
                }
            }
            i += run + 1;
            if (i > 63) {
                throw new Error('IPU: coefficient index overflow');
            }
            const j = scan[i];
            const magnitude = Math.abs(level);
            let value = (magnitude * qscale * intraMatrix[j]) >> 4;
            if (mpeg1 && value !== 0) {
                value = (value - 1) | 1;
            }
            if (level < 0) {
                value = -value;
            }
            if (!mpeg1) {
                value = Math.max(-2048, Math.min(2047, value));
            }
            block[j] = value;
            sum += value;
        }
        if (!mpeg1 && (sum & 1) === 0) {
            block[63] ^= 1;
        }
    }

    private idctPut(plane: Uint8Array, offset: number, stride: number): void {
        const block = this.block;
        const temp = this.temp;
        for (let y = 0; y < 8; y++) {
            const r = y * 8;
            let nonZero = false;
            for (let u = 1; u < 8; u++) {
                if (block[r + u] !== 0) {
                    nonZero = true;
                    break;
                }
            }
            if (!nonZero) {
                temp.fill(block[r] * idctBasis[0], r, r + 8);
                continue;
            }
            for (let x = 0; x < 8; x++) {
                const b = x * 8;
                let s = 0;
                for (let u = 0; u < 8; u++) {
                    s += block[r + u] * idctBasis[b + u];
                }
                temp[r + x] = s;
            }
        }
        for (let x = 0; x < 8; x++) {
            for (let y = 0; y < 8; y++) {
                const b = y * 8;
                let s = 0;
                for (let v = 0; v < 8; v++) {
                    s += temp[v * 8 + x] * idctBasis[b + v];
                }
                plane[offset + y * stride + x] = Math.max(0, Math.min(255, Math.round(s)));
            }
        }
    }

    private convert(out: Uint8Array): void {
        const { width, height, planeY, planeCb, planeCr } = this;
        const mask = this.rgb16 ? 0xf8 : 0xff;
        const chromaWidth = width >> 1;
        for (let y = 0; y < height; y++) {
            let o = y * width * 4;
            let p = y * width;
            const c = (y >> 1) * chromaWidth;
            for (let x = 0; x < width; x++, o += 4, p++) {
                const cb = planeCb[c + (x >> 1)];
                const cr = planeCr[c + (x >> 1)];
                const lum = cscLum[planeY[p]];
                out[o + 0] = Math.max(0, Math.min(255, (lum + cscRCr[cr] + 1) >> 1)) & mask;
                out[o + 1] =
                    Math.max(0, Math.min(255, (lum + cscGCr[cr] + cscGCb[cb] + 1) >> 1)) & mask;
                out[o + 2] = Math.max(0, Math.min(255, (lum + cscBCb[cb] + 1) >> 1)) & mask;
                out[o + 3] = 0xff;
            }
        }
    }
}
