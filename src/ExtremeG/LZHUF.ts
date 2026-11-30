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
 * Expands an Extreme-G LZHUF stream through a 4096-byte sliding dictionary.
 * @param bytes Buffer containing the compressed bitstream.
 * @param offset Byte offset of its first encoded bitstream byte.
 * @param decompressedSize Number of output bytes specified by the enclosing archive.
 * @param fill Initial dictionary byte, zero by default.
 * @returns An object containing the uncompressed data and the number of input bytes read starting
 *     at offset.
 */
export function decodeLZHUF(
    bytes: Uint8Array,
    offset: number,
    decompressedSize: number,
    fill = 0,
): {
    /** Decompressed bytes in output order. */
    data: Uint8Array<ArrayBuffer>;
    /** Number of compressed bytes consumed from the supplied offset. */
    bytesRead: number;
} {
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
