import { createHash } from 'node:crypto';

export class Random {
    private state = new Uint32Array(624);
    private index = 624;

    constructor(seed: bigint | string) {
        if (typeof seed === 'string') {
            const hash = createHash('sha512').update(seed).digest('hex');
            seed = BigInt('0x' + Buffer.from(seed).toString('hex') + hash);
        }
        const keys: number[] = [];
        do {
            keys.push(Number(seed & 0xffffffffn));
            seed >>= 32n;
        } while (seed > 0n);
        const s = this.state;
        s[0] = 19650218;
        for (let i = 1; i < 624; i++) s[i] = Math.imul(s[i - 1] ^ (s[i - 1] >>> 30), 1812433253) + i;
        let i = 1;
        for (const factor of [1664525, 1566083941]) {
            const length = factor === 1664525 ? Math.max(624, keys.length) : 623;
            for (let j = 0; j < length; j++) {
                const k = j % keys.length;
                s[i] =
                    (s[i] ^ Math.imul(s[i - 1] ^ (s[i - 1] >>> 30), factor)) + (factor === 1664525 ? keys[k] + k : -i);
                if (++i === 624) {
                    s[0] = s[623];
                    i = 1;
                }
            }
        }
        s[0] = 0x80000000;
    }

    private word() {
        const s = this.state;
        if (this.index === 624) {
            for (let i = 0; i < 624; i++) {
                const bit = (s[i] & 0x80000000) | (s[(i + 1) % 624] & 0x7fffffff);
                s[i] = s[(i + 397) % 624] ^ (bit >>> 1) ^ (bit & 1 ? 0x9908b0df : 0);
            }
            this.index = 0;
        }
        let x = s[this.index++];
        x ^= x >>> 11;
        x ^= (x << 7) & 0x9d2c5680;
        x ^= (x << 15) & 0xefc60000;
        return (x ^ (x >>> 18)) >>> 0;
    }
    next() {
        return ((this.word() >>> 5) * 67108864 + (this.word() >>> 6)) / 9007199254740992;
    }
    indexOfChoice(count: number) {
        if (count < 1) throw new Error('Empty selection');
        let index: number;
        do {
            index = this.word() >>> Math.clz32(count);
        } while (index >= count);
        return index;
    }
    weighted(weights: number[]) {
        let n = this.next() * weights.reduce((sum, w) => sum + w, 0);
        for (let i = 0; i < weights.length; i++) if ((n -= weights[i]) < 0) return i;
        return weights.length - 1;
    }
}
