/**
 * Extracts the scene assets used by both Extreme-G viewers from the US cartridges and the XG2 PC
 * installation.
 * Run with Deno read and write access. The arguments are the XG1 ROM, PC TRACKS directory, optional
 * output directory,
 * and optional XG2 ROM. By default the script writes to data/ExtremeG and looks for the US XG2 ROM
 * beside the XG1 ROM.
 * @module
 */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RING_SIZE = 0x1000;
const RING_MASK = RING_SIZE - 1;
const LOOKAHEAD = 60;
const THRESHOLD = 2;
const SYMBOL_COUNT = 256 - THRESHOLD + LOOKAHEAD;
const TABLE_SIZE = SYMBOL_COUNT * 2 - 1;
const ROOT = TABLE_SIZE - 1;
const MAX_FREQ = 0x8000;
const POSITION_BITS = 6;
const POSITION_MASK = (1 << POSITION_BITS) - 1;

const positionRuns: [codes: number, repeats: number, length: number][] = [
    [1, 32, 3],
    [3, 16, 4],
    [8, 8, 5],
    [12, 4, 6],
    [24, 2, 7],
    [16, 1, 8],
];

/**
 * Builds the static lookup tables for decoding LZHUF match distances.
 * @returns Position codes and their bit lengths indexed by the first byte.
 */
function buildPositionTables(): [codes: Uint8Array, lengths: Uint8Array] {
    const codes = new Uint8Array(256);
    const lengths = new Uint8Array(256);
    let at = 0;
    let code = 0;
    for (const [count, repeats, length] of positionRuns) {
        for (let i = 0; i < count; i++) {
            for (let j = 0; j < repeats; j++) {
                codes[at] = code;
                lengths[at] = length;

                at++;
            }

            code++;
        }
    }
    return [codes, lengths];
}

const [positionCodes, positionLengths] = buildPositionTables();

/** Maintains the adaptive Huffman codes shared by LZHUF literals and match lengths. */
class AdaptiveHuffmanTree {
    /** Frequency of each node in ascending weight order, followed by the sentinel weight. */
    public freq = new Uint16Array(TABLE_SIZE + 1);
    /** Maps each node or encoded leaf to its parent in the current tree. */
    public parent = new Uint16Array(TABLE_SIZE + SYMBOL_COUNT);
    /** Locates a node's first child or its encoded leaf symbol. */
    public son = new Uint16Array(TABLE_SIZE);

    /** Builds the initial tree with equal weight for every symbol. */
    constructor() {
        for (let i = 0; i < SYMBOL_COUNT; i++) {
            this.freq[i] = 1;
            this.son[i] = i + TABLE_SIZE;
            this.parent[i + TABLE_SIZE] = i;
        }
        for (let i = SYMBOL_COUNT; i < TABLE_SIZE; i++) {
            const child = (i - SYMBOL_COUNT) * 2;
            this.freq[i] = this.freq[child] + this.freq[child + 1];
            this.son[i] = child;
            this.parent[child] = this.parent[child + 1] = i;
        }
        this.freq[TABLE_SIZE] = 0xffff;
        this.parent[ROOT] = 0;
    }

    private rebuild(): void {
        let leaf = 0;
        for (let i = 0; i < TABLE_SIZE; i++) {
            if (this.son[i] >= TABLE_SIZE) {
                this.freq[leaf] = (this.freq[i] + 1) >> 1;
                this.son[leaf] = this.son[i];
                leaf++;
            }
        }
        for (let i = SYMBOL_COUNT; i < TABLE_SIZE; i++) {
            const child = (i - SYMBOL_COUNT) * 2;
            const weight = this.freq[child] + this.freq[child + 1];
            let at = i - 1;
            while (weight < this.freq[at]) {
                at--;
            }
            at++;
            this.freq.copyWithin(at + 1, at, i);
            this.son.copyWithin(at + 1, at, i);
            this.freq[at] = weight;
            this.son[at] = child;
        }
        for (let i = 0; i < TABLE_SIZE; i++) {
            const child = this.son[i];
            this.parent[child] = i;
            if (child < TABLE_SIZE) {
                this.parent[child + 1] = i;
            }
        }
    }

    /**
     * Increments a decoded symbol's weight and reorders the tree, halving weights when the root
     * saturates.
     * @param symbol Decoded literal or length symbol.
     */
    public update(symbol: number): void {
        if (this.freq[ROOT] === MAX_FREQ) {
            this.rebuild();
        }

        let node = this.parent[symbol + TABLE_SIZE];
        do {
            const weight = ++this.freq[node];
            if (weight > this.freq[node + 1]) {
                let ahead = node + 2;
                while (weight > this.freq[ahead]) {
                    ahead++;
                }
                ahead--;

                this.freq[node] = this.freq[ahead];
                this.freq[ahead] = weight;

                const left = this.son[node];
                const right = this.son[ahead];
                this.parent[left] = ahead;
                if (left < TABLE_SIZE) {
                    this.parent[left + 1] = ahead;
                }
                this.parent[right] = node;
                if (right < TABLE_SIZE) {
                    this.parent[right + 1] = node;
                }
                this.son[ahead] = left;
                this.son[node] = right;

                node = ahead;
            }
            node = this.parent[node];
        } while (node !== 0);
    }
}

/**
 * Expands the adaptive-Huffman bitstream using the sliding LZ dictionary.
 * @param bytes Source bytes containing the compressed payload.
 * @param offset Byte offset where the bitstream starts.
 * @param decompressedSize Expected uncompressed length in bytes.
 * @param fill Initial byte used to fill the dictionary.
 * @returns Decompressed data and the number of source bytes consumed.
 */
function decodeLZHUF(bytes: Uint8Array, offset: number, decompressedSize: number, fill = 0) {
    const dst = new Uint8Array(decompressedSize);
    const tree = new AdaptiveHuffmanTree();

    const ring = new Uint8Array(RING_SIZE).fill(fill);
    let cursor = RING_SIZE - LOOKAHEAD;

    let at = offset;
    let dstOffs = 0;
    let held = 0;
    let bitsHeld = 0;

    const readBit = (): number => {
        if (bitsHeld === 0) {
            held = at < bytes.length ? bytes[at] : 0;
            at++;
            bitsHeld = 8;
        }
        bitsHeld--;
        return (held >>> bitsHeld) & 1;
    };

    const readByte = (): number => {
        while (bitsHeld < 8) {
            held = (held << 8) | (at < bytes.length ? bytes[at] : 0);
            at++;
            bitsHeld += 8;
        }
        bitsHeld -= 8;
        return (held >>> bitsHeld) & 0xff;
    };

    while (dstOffs < decompressedSize) {
        let node = tree.son[ROOT];
        while (node < TABLE_SIZE) {
            node = tree.son[node + readBit()];
        }
        const symbol = node - TABLE_SIZE;
        tree.update(symbol);

        if (symbol < 256) {
            dst[dstOffs++] = symbol;
            ring[cursor] = symbol;
            cursor = (cursor + 1) & RING_MASK;
            continue;
        }

        const length = symbol - 255 + THRESHOLD;
        let code = readByte();
        const high = positionCodes[code] << POSITION_BITS;
        for (let extra = positionLengths[code] - 2; extra > 0; extra--) {
            code = ((code << 1) | readBit()) & 0xffff;
        }

        let source = (cursor - (high | (code & POSITION_MASK)) - 1) & RING_MASK;
        for (let i = 0; i < length && dstOffs < decompressedSize; i++) {
            const value = ring[source];
            dst[dstOffs++] = value;
            ring[cursor] = value;
            source = (source + 1) & RING_MASK;
            cursor = (cursor + 1) & RING_MASK;
        }
    }

    return { data: dst, bytesRead: at - offset };
}

/**
 * Expands the XG2 LZSS payload into a fixed-size buffer.
 * @param source Compressed bytes after the resource header.
 * @param size Expected output length in bytes.
 * @returns Uncompressed resource bytes.
 */
function decodeLZSS(source: Buffer, size: number): Buffer {
    const output = Buffer.alloc(size);
    const ring = Buffer.alloc(4096);
    let at = 0;
    let written = 0;
    let cursor = 4096 - 18;
    while (written < output.length) {
        const command = source.readUInt8(at++);
        for (let bit = 0; bit < 8 && written < output.length; bit++) {
            let offset = 0;
            let count = 1;
            const literal = command & (1 << bit);
            const byte = source.readUInt8(at++);
            if (!literal) {
                const length = source.readUInt8(at++);
                offset = byte | ((length & 0xf0) << 4);
                count = (length & 15) + 3;
            }
            for (let j = 0; j < count && written < output.length; j++) {
                const value = literal ? byte : ring[(offset + j) & 4095];
                output[written++] = ring[cursor] = value;
                cursor = (cursor + 1) & 4095;
            }
        }
    }
    return output;
}

/**
 * Opens an indexed XG2 scene archive.
 * @param archive Buffer containing the archive header and payload.
 * @param base Offset of the archive in the buffer.
 * @param le Whether the archive uses little-endian fields.
 * @returns Accessor that accepts a zero-based entry index and returns its bytes.
 * @throws If the archive or requested entry is invalid.
 */
function readBankEntry(archive: Buffer, base: number, le: boolean): (index: number) => Buffer {
    const read = (file: Buffer, offset: number) =>
        le ? file.readUInt32LE(offset) : file.readUInt32BE(offset);
    if (read(archive, base) !== 1 || read(archive, base + 12) !== 0x4c5a5353) {
        throw new Error('Invalid XG2 LZSS archive');
    }
    const start = base + read(archive, base + 8);
    const source = archive.subarray(start, start + read(archive, base + 20));
    const output = decodeLZSS(source, read(archive, base + 16));
    return (index: number) => {
        const offset = read(output, 12 * index);
        const length = read(output, 12 * index + 4);
        if (offset < read(output, 0) || offset + length > output.length) {
            throw new Error(`Invalid scene bank entry ${index}`);
        }
        return output.subarray(offset, offset + length);
    };
}

const [
    romPath,
    tracksPath,
    output = fileURLToPath(new URL('../../../data/ExtremeG/', import.meta.url)),
    xg2Path = join(dirname(romPath ?? '.'), 'Extreme-G XG2 (U) [!].z64'),
] = Deno.args;
if (!romPath || !tracksPath || Deno.args.length > 4) {
    throw new Error(
        'Expected <US .z64 ROM> <XG2 PC TRACKS directory> ' +
            '[output directory] [Extreme-G XG2 US.z64]',
    );
}
if (existsSync(join(output, 'extreme-g.z64'))) {
    throw new Error(
        'Move the old extreme-g.z64 outside the served data directory before rebuilding',
    );
}
const rom = readFileSync(romPath);
if (
    createHash('sha256').update(rom).digest('hex') !==
    '9e67bc574e40ef273759d587972655003d5213e625bfa68d3071dc9782d2071c'
) {
    throw new Error('Expected the US Extreme-G .z64 ROM');
}

const xg2Rom = readFileSync(xg2Path);
if (
    createHash('sha256').update(xg2Rom).digest('hex') !==
    '0b5d9904cf45a92396396308506da0ae258afe44a902c96e50d0ff4969c67500'
) {
    throw new Error('Expected the US Extreme-G XG2 .z64 ROM');
}

const names = ['aqua', 'farron', 'forge', 'canous', 'earth', 'tart'].flatMap((world) => [
    world + '1.pcb',
    world + '2.pcb',
]);
for (let i = 1; i <= 6; i++) {
    names.push(`arena${i}.pcb`);
}
const pcFiles = new Map(readdirSync(tracksPath).map((name) => [name.toLowerCase(), name]));
for (const name of names) {
    if (!pcFiles.has(name.toLowerCase())) {
        throw new Error(`Missing XG2 track: ${name}`);
    }
}

const bankDir = join(tracksPath, '..', 'BULK', 'DATA');
const bankFiles = new Map(readdirSync(bankDir).map((name) => [name.toLowerCase(), name]));
const raceBanks = names.slice(0, 12).map((name) => name.replace('.pcb', '.bin'));
for (const name of raceBanks) {
    if (!bankFiles.has(name)) {
        throw new Error(`Missing XG2 scene bank: ${name}`);
    }
}

const xg1 = join(output, 'xg1');
mkdirSync(xg1, { recursive: true });
for (let i = 0; i < 18; i++) {
    const descriptor = 0x12e8 + 16 * i;
    const address = rom.readUInt32BE(descriptor);
    const size = rom.readUInt32BE(descriptor + 4);
    writeFileSync(join(xg1, `vehicle-${i}.bin`), rom.subarray(address, address + size));
}
for (const [name, descriptor] of [
    ['bracket', 0x1288],
    ['presentation', 0x12a8],
    ['expanded', 0x12b8],
    ['spinning', 0x12c8],
    ['sway', 0x12d8],
] as const) {
    const address = rom.readUInt32BE(descriptor);
    writeFileSync(
        join(xg1, name + '.bin'),
        rom.subarray(address, address + rom.readUInt32BE(descriptor + 4)),
    );
}
const bankCounts = new Map<number, number>();
const tracks = new Set<number>();
for (let i = 0; i < 18; i++) {
    const track = rom.readUInt32BE(0x1408 + 4 * i);
    if (tracks.has(track)) {
        continue;
    }
    tracks.add(track);
    const sources = [rom.readUInt32BE(0x1280), rom.readUInt32BE(0x1450 + 4 * i)];
    const banks = Buffer.alloc(16);
    for (const [index, address] of sources.entries()) {
        if (!bankCounts.has(address)) {
            const { data, bytesRead } = decodeLZHUF(rom, address + 4, rom.readUInt32BE(address));
            const firstImage = new DataView(data.buffer).getUint32(8);
            bankCounts.set(address, (firstImage - 8) / 8);
            writeFileSync(
                join(xg1, `bank-${address.toString(16)}.bin`),
                rom.subarray(address, address + 4 + bytesRead),
            );
        }
        banks.writeUInt32BE(address, index * 8);
        banks.writeUInt32BE(bankCounts.get(address)!, index * 8 + 4);
    }
    const stream = track + rom.readUInt32BE(track + 0x3c);
    const { bytesRead } = decodeLZHUF(rom, stream, rom.readUInt32BE(track + 0x40));
    writeFileSync(
        join(xg1, `track-${track.toString(16)}.bin`),
        Buffer.concat([banks, rom.subarray(track, stream + bytesRead)]),
    );
}

const segmentBase = 0x8009b898;
const segment = Buffer.from(decodeLZHUF(rom, 0x2f484, 0xb8128).data);
const word = (address: number) => segment.readUInt32BE(address - segmentBase);
const opening = Buffer.from(segment.subarray(0x8010b720 - segmentBase, 0x8010b800 - segmentBase));
for (let i = 0; i < opening.length; i += 16) {
    const index = opening.readUInt32BE(i);
    if (index >= 7) {
        throw new Error('Invalid opening animation index');
    }
    opening.writeUInt32BE(word(0x8010b6cc + 12 * index), i);
}
writeFileSync(
    join(xg1, 'opening-playlist.bin'),
    Buffer.concat([opening, segment.subarray(0x8010b804 - segmentBase, 0x8010b866 - segmentBase)]),
);

const asteroidBase = 0x80152d18;
const asteroidList = 0x80153678;
const asteroidEnd = 0x801539b8;
const asteroid = Buffer.concat([
    Buffer.alloc(8),
    segment.subarray(asteroidBase - segmentBase, asteroidEnd - segmentBase),
]);
const modelPointer = (address: number) => 0x05000008 + address - asteroidBase;
asteroid.writeUInt32BE(0x05000004, 0);
asteroid.writeUInt32BE(modelPointer(asteroidList), 4);
for (let p = asteroidList; p < asteroidEnd; p += 8) {
    const opcode = word(p) >>> 24;
    if (opcode === 0x04 || opcode === 0xfd) {
        asteroid.writeUInt32BE(modelPointer(word(p + 4)), p - asteroidBase + 12);
    }
}
writeFileSync(join(xg1, 'asteroid.bin'), asteroid);

/**
 * Writes the XG1 object artwork referenced by the requested effect family.
 * @param name Artwork family used to select the resources and output filename.
 */
function extractArt(
    name: 'pickups' | 'billboards' | 'scrolling-surfaces' | 'scrolling-decoration',
) {
    const ranges: [number, number][] = [];
    const visited = new Set<number>();
    function include(address: number, size: number) {
        if (address < 0x80106418 || address + size > segmentBase + segment.length) {
            throw new Error(`Invalid ${name} resource at 0x${address.toString(16)}`);
        }
        ranges.push([address, address + size]);
    }
    function displayList(address: number) {
        if (visited.has(address)) {
            return;
        }
        visited.add(address);
        for (let p = address; ; p += 8) {
            const command = word(p);
            const target = word(p + 4);
            switch (command >>> 24) {
                case 0x04:
                    include(target, (command & 0x3ff) + 1);
                    break;
                case 0x06:
                    displayList(target);
                    break;
                case 0xb8:
                    include(address, p + 8 - address);
                    return;
            }
        }
    }
    if (name === 'pickups') {
        const variants = 0x80106994;
        const models = 0x80106b04;
        include(variants, models - variants);
        for (let p = variants; p < models; p += 4) {
            const sequence = word(p);
            let at = sequence;
            for (; ; at += 2) {
                const id = segment.readInt16BE(at - segmentBase);
                if (id < 0) {
                    break;
                }
                const model = models + id * 12;
                include(model, 4);
                displayList(word(model));
            }
            include(sequence, at + 2 - sequence);
        }
        displayList(0x801064f0);
        include(0x80146160, 2 * 512);
    } else if (name === 'billboards') {
        displayList(0x8010b360);
        include(0x8013f6d8, 4 * 512);
    } else if (name === 'scrolling-decoration') {
        displayList(0x8014bcb8);
        displayList(0x8014c018);
        include(0x8014c210, 2 * 512);
    } else {
        include(0x80110550, (64 * 64) / 2);
        include(0x80110e28, 6 * 4 + 6 * 8);
        for (let i = 0; i < 6; i++) {
            displayList(word(0x80110e28 + i * 4));
        }
    }
    const joined: [number, number][] = [];
    for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
        const last = joined.at(-1);
        if (last && start <= last[1]) {
            last[1] = Math.max(last[1], end);
        } else {
            joined.push([start, end]);
        }
    }
    const header = Buffer.alloc(4);
    header.writeUInt32BE(joined.at(-1)![1] - 0x80106418);
    const parts = [header];
    for (const [start, end] of joined) {
        const record = Buffer.alloc(8);
        record.writeUInt32BE(start, 0);
        record.writeUInt32BE(end - start, 4);
        parts.push(record, segment.subarray(start - segmentBase, end - segmentBase));
    }
    writeFileSync(join(xg1, name + '.bin'), Buffer.concat(parts));
}
extractArt('pickups');
extractArt('billboards');
extractArt('scrolling-surfaces');
extractArt('scrolling-decoration');
writeFileSync(
    join(xg1, 'lens-flare.bin'),
    Buffer.concat([
        segment.subarray(0x8014f440 - segmentBase, 0x8014f7f8 - segmentBase),
        segment.subarray(0x8014f9d8 - segmentBase, 0x801511d8 - segmentBase),
    ]),
);
const heatPalettes = Array.from({ length: 6 }, (_, i) => {
    const offset = word(0x80107140 + 4 * i) - segmentBase;
    return segment.subarray(offset, offset + 98);
});
writeFileSync(
    join(xg1, 'heat.bin'),
    Buffer.concat([
        segment.subarray(0x801071f8 - segmentBase, 0x80107238 - segmentBase),
        heatPalettes[0],
        segment.subarray(0x80107158 - segmentBase, 0x80107189 - segmentBase),
    ]),
);
writeFileSync(join(xg1, 'heat-palettes.bin'), Buffer.concat(heatPalettes.slice(1)));
writeFileSync(
    join(xg1, 'scrolling-quad.bin'),
    segment.subarray(0x8010dc30 - segmentBase, 0x8010dc70 - segmentBase),
);
writeFileSync(
    join(xg1, 'spinning-plane.bin'),
    Buffer.concat([
        segment.subarray(0x8010b120 - segmentBase, 0x8010b160 - segmentBase),
        segment.subarray(0x8010e608 - segmentBase, 0x8010f608 - segmentBase),
    ]),
);
writeFileSync(
    join(xg1, 'portal.bin'),
    segment.subarray(0x8014d880 - segmentBase, 0x8014dc80 - segmentBase),
);
for (const [i, address] of [0x80151a18, 0x80152398].entries()) {
    writeFileSync(
        join(xg1, i ? 'directional-sprites.bin' : 'track-sprites.bin'),
        Buffer.concat([
            segment.subarray(0x8010e330 - segmentBase, 0x8010e530 - segmentBase),
            segment.subarray(address - segmentBase, address - segmentBase + 1952),
        ]),
    );
}
writeFileSync(
    join(xg1, 'track-flash.bin'),
    Buffer.concat([
        segment.subarray(0x8010e0c8 - segmentBase, 0x8010e108 - segmentBase),
        segment.subarray(0x801511f8 - segmentBase, 0x801519f8 - segmentBase),
    ]),
);
writeFileSync(
    join(xg1, 'emitter.bin'),
    Buffer.concat([
        segment.subarray(0x80107328 - segmentBase, 0x80107368 - segmentBase),
        segment.subarray(0x8014c610 - segmentBase, 0x8014ca10 - segmentBase),
    ]),
);

const pcOut = join(output, 'xg2pc');
mkdirSync(pcOut, { recursive: true });
for (const name of names) {
    copyFileSync(join(tracksPath, pcFiles.get(name.toLowerCase())!), join(pcOut, name));
}
for (const name of raceBanks) {
    copyFileSync(join(bankDir, bankFiles.get(name)!), join(pcOut, name));
}

const bikeDir = join(tracksPath, '..', 'BIKES');
const riders = [
    'Velocity',
    'Roxy',
    'Mooga',
    'Grimace',
    'Billy',
    'Bird1',
    'Iva',
    'Albeano',
    'Phlux',
    'Honda2',
    'Toxic',
    'Tiger',
    'Alien',
    'Honda',
];
const riderEntries = [6, 11, 4, 9, 1, 2, 3, 0, 5, 10, 12, 8, 7];
for (const [i, model] of riders.entries()) {
    const file = model.toLowerCase() + '.cmp';
    if (i < riderEntries.length) {
        const at = 0x1300 + riderEntries[i] * 8;
        const start = xg2Rom.readUInt32BE(at);
        const size = xg2Rom.readUInt32BE(at + 4);
        writeFileSync(join(pcOut, file), xg2Rom.subarray(start, start + size));
        continue;
    }
    const source = bankFiles.get(file);
    if (!source) {
        throw new Error(`Missing XG2 rider: ${model}`);
    }
    copyFileSync(join(bankDir, source), join(pcOut, file));
}
const bikes = new Map(readdirSync(bikeDir).map((file) => [file.toLowerCase(), file]));
const bikeNames = [
    ...Array.from({ length: 13 }, (_, i) => `bike${i + 1}`),
    'bike10a',
    'bike99',
    'enemy',
    ...Array.from({ length: 7 }, (_, i) => `enemy${i + 1}`),
];
for (const name of bikeNames) {
    const source = bikes.get(name + '.cmp');
    if (!source) {
        throw new Error(`Missing XG2 bike: ${name}`);
    }
    copyFileSync(join(bikeDir, source), join(pcOut, name + '.cmp'));
}

/**
 * Writes the requested entries from a frontend bank as individual files.
 * @param archive Buffer containing the resource table.
 * @param base Byte offset of the resource table.
 * @param outputDir Directory receiving the extracted entries.
 * @param ids Resource identifiers to extract.
 * @param le Whether table fields are little endian.
 * @param prefix Filename prefix for the emitted resources.
 */
function extractMenuResources(
    archive: Buffer,
    base: number,
    outputDir: string,
    ids: number[],
    le: boolean,
    prefix = 'menu',
) {
    const read = (at: number) => (le ? archive.readUInt32LE(at) : archive.readUInt32BE(at));
    for (const id of ids) {
        const entry = base + 8 + id * 16;
        if (id >= read(base) || read(entry + 4) !== 0x4c5a5353) {
            throw new Error(`Invalid menu resource ${id} in ${outputDir}`);
        }
        const start = base + read(entry);
        const end = start + read(entry + 12);
        if (end > archive.length) {
            throw new Error(`Truncated menu resource ${id} in ${outputDir}`);
        }
        writeFileSync(
            join(outputDir, `${prefix}-${id}.bin`),
            Buffer.concat([archive.subarray(entry + 8, entry + 12), archive.subarray(start, end)]),
        );
    }
}
extractMenuResources(
    rom,
    rom.readUInt32BE(0x1250),
    xg1,
    [
        0, 1, 2, 3, 4, 5, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 24, 25, 27, 35, 36, 39, 40, 44,
        45, 48, 49,
    ],
    false,
);
const vehicleNames = Array.from({ length: 10 }, (_, i) => {
    const start = word(0x8010d188 + i * 4) - segmentBase;
    const end = segment.indexOf(0, start);
    if (start < 0 || end <= start || end - start > 16) {
        throw new Error('Invalid vehicle selection name');
    }
    return segment.toString('ascii', start, end);
});
const stringsBase = rom.readUInt32BE(0x1250);
const stringsEntry = stringsBase + 8 + 7 * 16;
const stringsStart = stringsBase + rom.readUInt32BE(stringsEntry);
const strings = decodeLZSS(
    rom.subarray(stringsStart, stringsStart + rom.readUInt32BE(stringsEntry + 12)),
    rom.readUInt32BE(stringsEntry + 8),
);
/**
 * Reads a localized message from the menu string bank.
 * @param strings Buffer containing message offsets and text.
 * @param id Identifier of the requested message.
 * @returns Decoded frontend text.
 */
function readMenuMessage(strings: Buffer, id: number): string {
    let text = '';
    for (let offset = strings.readUInt32BE(id * 4); ; offset += 2) {
        const code = strings.readUInt16BE(offset);
        if (code === 0) {
            return text;
        }
        text += String.fromCharCode(code);
    }
}
const menuMessage = (id: number) => readMenuMessage(strings, id);
writeFileSync(
    join(xg1, 'vehicle-select.json'),
    JSON.stringify({
        bikes: vehicleNames.map((name, i) => ({
            name,
            classification: menuMessage(205 + word(0x8010cf40 + 4 * i)),
            statistics: Array.from({ length: 5 }, (_, j) => word(0x8010ce78 + 4 * (i * 5 + j))),
        })),
        labelFrames: [...segment.subarray(0x8010d180 - segmentBase, 0x8010d185 - segmentBase)],
        hint: menuMessage(195),
    }),
);
writeFileSync(
    join(xg1, 'unlock-text.json'),
    JSON.stringify({ heading: menuMessage(202), bikes: [menuMessage(199), menuMessage(200)] }),
);
const cheatNames: string[] = [];
for (let p = 0x8010c45c; word(p) !== 0; p += 4) {
    const start = word(p) - segmentBase;
    const end = segment.indexOf(0, start);
    if (start < 0 || end < start || end - start > 15) {
        throw new Error('Invalid unlock code name');
    }
    cheatNames.push(segment.toString('ascii', start, end));
}
writeFileSync(
    join(xg1, 'unlock-codes.json'),
    JSON.stringify({
        names: cheatNames.slice(0, -4),
        label: menuMessage(203),
        messages: [198, 201, 204].map(menuMessage),
    }),
);
extractMenuResources(
    readFileSync(join(bankDir, bankFiles.get('bulk.bin')!)),
    0,
    pcOut,
    [
        0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 91,
        92, 93, 94, 96, 97, 98, 99, 100, 101, 102, 142, 175, 176, 177, 178, 179, 217, 218,
    ],
    true,
);

extractMenuResources(
    xg2Rom,
    xg2Rom.readUInt32BE(0x1258),
    pcOut,
    [89, 94, 95, 96, 107, 161],
    false,
    'effect',
);

const menuBase = xg2Rom.readUInt32BE(0x1258);
extractMenuResources(xg2Rom, menuBase, pcOut, [84, 171], false, 'result');
extractMenuResources(xg2Rom, menuBase, pcOut, [98, 102, 105, 110], false, 'sprite');
const textEntry = menuBase + 8 + 78 * 16;
if (xg2Rom.readUInt32BE(textEntry + 4) !== 0x4c485546) {
    throw new Error('Invalid XG2 menu string bank');
}
const resultStrings = Buffer.from(
    decodeLZHUF(
        xg2Rom,
        menuBase + xg2Rom.readUInt32BE(textEntry),
        xg2Rom.readUInt32BE(textEntry + 8),
    ).data,
);
writeFileSync(
    join(pcOut, 'result-notices.json'),
    JSON.stringify([0x8e, 0x97, 0x98].map((id) => readMenuMessage(resultStrings, id))),
);
writeFileSync(
    join(pcOut, 'result-columns.json'),
    JSON.stringify(
        [220, 231, 194, 219, 230, 225, 226].map((id) => readMenuMessage(resultStrings, id)),
    ),
);
for (const [cartridge, descriptor, directory] of [
    [rom, 0x1248, xg1],
    [xg2Rom, 0x1250, pcOut],
] as const) {
    const start = cartridge.readUInt32BE(descriptor);
    const size = cartridge.readUInt32BE(descriptor + 4);
    if (size < 8 || start + size > cartridge.length) {
        throw new Error('Invalid menu font bank');
    }
    writeFileSync(join(directory, 'font.bin'), cartridge.subarray(start, start + size));
}
/**
 * Extracts the carousel textures from selected sprite frames.
 * @param resource Menu resource containing the wheel sprite.
 * @param frames Pairs of frame index and destination filename.
 */
function extractWheelFrames(resource: number, frames: [number, string][]): void {
    const entry = menuBase + 8 + resource * 16;
    const source = menuBase + xg2Rom.readUInt32BE(entry);
    if (xg2Rom.readUInt32BE(entry + 4) !== 0x4c5a5353) {
        throw new Error(`Invalid wheel sprite ${resource}`);
    }
    const wheel = decodeLZSS(
        xg2Rom.subarray(source, source + xg2Rom.readUInt32BE(entry + 12)),
        xg2Rom.readUInt32BE(entry + 8),
    );
    const palette = wheel.readUInt32BE(12) + 8;
    for (const [frame, name] of frames) {
        const tile = wheel.readUInt32BE(frame * 24 + 16);
        const end = tile + 8 + wheel.readUInt16BE(tile) * wheel.readUInt16BE(tile + 2);
        if (end > wheel.length || palette + 512 > wheel.length) {
            throw new Error(`Invalid wheel texture ${resource}/${frame}`);
        }
        writeFileSync(
            join(pcOut, name),
            Buffer.concat([wheel.subarray(tile, end), wheel.subarray(palette, palette + 512)]),
        );
    }
}
extractWheelFrames(111, [[7, 'cup-wheel.bin']]);
extractWheelFrames(135, [
    [3, 'result-wheel-3.bin'],
    [4, 'result-wheel-4.bin'],
]);
const frontend = decodeLZHUF(xg2Rom, 0x3d9a0, xg2Rom.readUInt32BE(0x3d998)).data;
writeFileSync(
    join(pcOut, 'result-lights.bin'),
    frontend.subarray(0x800e3ec0 - 0x800b55c0, 0x800e3f10 - 0x800b55c0),
);
writeFileSync(
    join(pcOut, 'cup-mask.bin'),
    frontend.subarray(0x800e1958 - 0x800b55c0, 0x800e1b68 - 0x800b55c0),
);

/**
 * Writes the selected XG2 background textures.
 * @param descriptor Location of the bank descriptor in the cartridge.
 * @param entries Entry indices to extract.
 * @param name Maps each index to an output asset name.
 */
function extractBackgroundBank(
    descriptor: number,
    entries: number[],
    name: (entry: number) => string,
): void {
    const entryData = readBankEntry(xg2Rom, xg2Rom.readUInt32BE(descriptor), false);
    for (const entry of entries) {
        const rgba16 = entryData(entry);
        if (rgba16.length !== 4096) {
            throw new Error(`Invalid XG2 background entry ${entry}`);
        }
        writeFileSync(join(pcOut, name(entry)), Buffer.from(rgba16).swap16());
    }
}
extractBackgroundBank(0x12f0, [9, 10, 12, 13, 14], (i) => `background-${i}.bin`);
for (let i = 0; i < 6; i++) {
    const descriptor = 0x1370 + i * 8;
    extractBackgroundBank(descriptor, [5], () => `arena${i + 1}-grid.bin`);
    const entry = readBankEntry(xg2Rom, xg2Rom.readUInt32BE(descriptor), false);
    writeFileSync(join(pcOut, `arena${i + 1}-objects.bin`), entry(0));
}

const motion = readBankEntry(xg2Rom, xg2Rom.readUInt32BE(0x12f8), false);
writeFileSync(join(pcOut, 'motion-5.bin'), motion(5));

const general = readFileSync(join(bankDir, bankFiles.get('general.bin')!));
const model = readBankEntry(general, 0, true);
for (const i of [100, 101, 103, 104]) {
    writeFileSync(join(pcOut, `model-${i}.bin`), model(i));
}

const scheduleSegment = Buffer.from(
    decodeLZHUF(xg2Rom, 0x2cbc0, xg2Rom.readUInt32BE(0x2cbb8)).data,
);
const heatArt = [
    [0x800b2d28, 64],
    [0x800b2a58, 98],
    [0x800b2cc8, 49],
];
writeFileSync(
    join(pcOut, 'heat.bin'),
    Buffer.concat(
        heatArt.map(([address, size]) => {
            const offset = address - 0x80096540;
            return scheduleSegment.subarray(offset, offset + size);
        }),
    ),
);
const smokeMasks = 0x800b2e28 - 0x80096540;
writeFileSync(join(pcOut, 'emitter.bin'), scheduleSegment.subarray(smokeMasks, smokeMasks + 1024));
const variantBase = 0x800b4dc0 - 0x80096540;
const variantQuad = 0x800b3dc0 - 0x80096540;
writeFileSync(
    join(pcOut, 'attached-glow.bin'),
    scheduleSegment.subarray(variantBase + 16, variantBase + 528),
);
const mounts = Buffer.alloc(10 * 24);
for (let bike = 0; bike < 10; bike++) {
    const start = xg2Rom.readUInt32BE(0x13b0 + bike * 16);
    const bytes = decodeLZSS(xg2Rom.subarray(start + 4), xg2Rom.readUInt32BE(start));
    const root = bytes.readUInt32BE(0) & 0xffffff;
    for (let axis = 0; axis < 3; axis++) {
        const p = root + axis * 4;
        const center = (bytes.readFloatBE(p + 0x34) + bytes.readFloatBE(p + 0x40)) / 2;
        for (let side = 0; side < 2; side++) {
            mounts.writeFloatBE(
                bytes.readFloatBE(p + 0x54 + 12 * side) - center,
                bike * 24 + side * 12 + axis * 4,
            );
        }
    }
}
writeFileSync(join(pcOut, 'exhaust-mounts.bin'), mounts);
const boundQuad = 0x800b3920 - 0x80096540;
const boundMasks = 0x800b34f0 - 0x80096540;
writeFileSync(
    join(pcOut, 'track-lights.bin'),
    Buffer.concat([
        scheduleSegment.subarray(boundQuad, boundQuad + 64),
        scheduleSegment.subarray(boundMasks + 512, boundMasks + 1024),
        scheduleSegment.subarray(boundMasks, boundMasks + 512),
    ]),
);
const commonEntry = readBankEntry(xg2Rom, xg2Rom.readUInt32BE(0x12f0), false);
writeFileSync(join(pcOut, 'countdown-model.bin'), commonEntry(72));
writeFileSync(join(pcOut, 'countdown-display.bin'), commonEntry(73));
writeFileSync(join(pcOut, 'wandering-model.bin'), commonEntry(97));
writeFileSync(join(pcOut, 'alternate-wandering-model.bin'), commonEntry(105));
writeFileSync(join(pcOut, 'oscillating-model.bin'), commonEntry(98));
writeFileSync(join(pcOut, 'harmonic-model.bin'), commonEntry(99));
writeFileSync(join(pcOut, 'flare-ghosts.bin'), commonEntry(0).subarray(0, 952));
writeFileSync(join(pcOut, 'flare-halos.bin'), commonEntry(1).subarray(0, 4096));
const raceSegment = decodeLZHUF(xg2Rom, 0x54c30, xg2Rom.readUInt32BE(0x54c28)).data;
const raceData = Buffer.from(raceSegment.buffer, raceSegment.byteOffset, raceSegment.byteLength);
const raceAddress = (address: number) => address - 0x800e6e40;
const pickupScripts = Buffer.alloc(75 * 2);
const iconEntries = new Set<number>();
for (let i = 0; i < 75; i++) {
    const script = raceAddress(raceData.readUInt32BE(raceAddress(0x8014d138) + i * 4));
    const weapon = raceData.readUInt16BE(script);
    const iconSlot = raceData.readInt16BE(raceAddress(0x8014d5b8) + weapon * 4);
    let record = raceAddress(raceData.readUInt32BE(raceAddress(0x8014d53c) + weapon * 4));
    while (raceData.readInt16BE(record) !== 0 || raceData.readInt16BE(record + 2) !== iconSlot) {
        if (raceData.readInt16BE(record) >= 2) {
            throw new Error(`Missing pickup icon for script ${i}`);
        }
        record += 8;
    }
    const entry = raceData.readUInt32BE(record + 4) - 0x10000;
    pickupScripts[i * 2] = entry;
    pickupScripts[i * 2 + 1] = Number(raceData.readInt16BE(script + 2) === -2);
    iconEntries.add(entry);
}
for (const entry of iconEntries) {
    writeFileSync(join(pcOut, `pickup-${entry}.bin`), commonEntry(entry).subarray(0, 2080));
}
writeFileSync(
    join(pcOut, 'pickup-effects.bin'),
    Buffer.concat([
        pickupScripts,
        commonEntry(40).subarray(0, 2048),
        commonEntry(41).subarray(0, 2048),
        commonEntry(42).subarray(0, 2048),
    ]),
);
for (const [file, address] of [
    ['jumping-fish.bin', 0x80160530],
    ['track-cluster.bin', 0x80160570],
] as const) {
    const quad = address - 0x800e6e40;
    writeFileSync(
        join(pcOut, file),
        Buffer.concat([raceSegment.subarray(quad, quad + 64), commonEntry(8).subarray(0, 1536)]),
    );
}
const engineQuad = 0x8015bb30 - 0x800e6e40;
writeFileSync(
    join(pcOut, 'damped-model.bin'),
    Buffer.concat([
        commonEntry(104),
        raceSegment.subarray(engineQuad, engineQuad + 64),
        scheduleSegment.subarray(variantBase, variantBase + 512),
        scheduleSegment.subarray(variantBase + 1536, variantBase + 2048),
    ]),
);
const flockFrames = 0x8015d178 - 0x800e6e40;
for (const kind of [2, 3]) {
    writeFileSync(
        join(pcOut, `track-flock-${kind}.bin`),
        Buffer.concat([
            raceSegment.subarray(flockFrames, flockFrames + 512),
            commonEntry(3 + kind).subarray(0, 1952),
        ]),
    );
}
writeFileSync(
    join(pcOut, 'track-flash.bin'),
    Buffer.concat([
        raceSegment.subarray(0x8015d0d8 - 0x800e6e40, 0x8015d118 - 0x800e6e40),
        commonEntry(2).subarray(0, 2048),
    ]),
);
writeFileSync(
    join(pcOut, 'two-color.bin'),
    Buffer.concat([
        scheduleSegment.subarray(variantQuad, variantQuad + 64),
        commonEntry(16),
        commonEntry(17),
    ]),
);
for (let i = 0; i < 3; i++) {
    writeFileSync(
        join(pcOut, `variant-${i}.bin`),
        scheduleSegment.subarray(variantBase + 512 * i, variantBase + 512 * (i + 1)),
    );
}
writeFileSync(
    join(pcOut, 'variant-quad.bin'),
    Buffer.concat([
        scheduleSegment.subarray(variantQuad, variantQuad + 64),
        scheduleSegment.subarray(variantBase + 1536, variantBase + 2048),
    ]),
);
const scheduleTable = 0x800b3348 - 0x80096540;
for (const [track, bankDescriptor] of [
    [1, 0x1298],
    [3, 0x12c8],
    [5, 0x12d8],
    [8, 0x12b0],
]) {
    const entryData = readBankEntry(xg2Rom, xg2Rom.readUInt32BE(bankDescriptor), false);
    const records: Buffer[] = [];
    const clips: Buffer[] = [];
    for (let i = 0; i < 13; i++) {
        const at = scheduleTable + 20 * i;
        if (scheduleSegment.readUInt32BE(at + 4) !== track) {
            continue;
        }
        const record = Buffer.from(scheduleSegment.subarray(at, at + 20));
        const entry = record.readUInt16BE(2);
        records.push(record);
        const clip = entryData(entry);
        if (clip.readUInt32BE(0) !== 0x73686177) {
            throw new Error(`Invalid animation for XG2 track ${track}`);
        }
        clips.push(clip);
    }
    const count = Buffer.alloc(4);
    count.writeUInt32BE(records.length);
    let offset = 4 + records.length * 20;
    for (const [i, record] of records.entries()) {
        record.writeUInt32BE(offset);
        offset += clips[i].length;
    }
    writeFileSync(join(pcOut, `race-${track}.bin`), Buffer.concat([count, ...records, ...clips]));
}
