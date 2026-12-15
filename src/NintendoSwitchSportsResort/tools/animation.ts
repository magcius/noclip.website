import { cstr, floats, nameAt, Params, range } from './common.js';
import { Random } from './random.js';

export class AnimationGraph {
    private nodes: number;
    private strings: number;
    readonly commands = new Map<string, number>();
    constructor(private data: Buffer) {
        this.nodes = this.word(0x18);
        this.strings = this.word(0x3c);
        for (let i = 0, p = this.word(16); i < this.word(12); i++, p += 48)
            this.commands.set(this.string(p), data.readUInt16LE(p + 44));
    }
    private word(p: number) {
        return this.data.readUInt32LE(p);
    }
    private string(p: number) {
        return cstr(this.data, this.strings + this.word(p));
    }
    boatRoutes() {
        const routes: Params = {};
        for (let i = 0; i < this.word(20); i++) {
            const node = this.nodes + i * 36;
            if (this.data[node] !== 8) continue;
            const body = this.word(node + 8);
            for (let j = 0; j < this.data[body + 24] - 1; j++) {
                const branch = this.word(body + 32 + j * 4);
                const target = this.nodes + 36 * this.word(branch + 8);
                if (this.data[target] === 3) routes[this.word(branch + 4)] = this.string(this.word(target + 8) + 4);
            }
        }
        return routes;
    }
    resolve(
        behaviour: number,
        gender: number,
        age: number,
        rng?: Random,
        command = 'Wait',
        choices?: [string, number][]
    ) {
        const values = [behaviour, gender, 0, -1, age, 0];
        const visit = (index: number, result: Params = {}): Params => {
            const node = this.nodes + index * 36,
                kind = this.data[node],
                body = this.word(node + 8);
            if (kind === 3 || kind === 18) {
                result[kind === 3 ? 'clip' : 'vis'] ??= this.string(body + 4);
                return result;
            }
            if (kind === 12 || kind === 19) return result;
            const header = body + ({ 7: 28, 8: 24, 9: 8, 14: 36, 21: 24 } as Record<number, number>)[kind];
            if (!Number.isFinite(header)) throw new Error('Unsupported AS node ' + kind);
            const links = range(this.data[header], i => this.word(header + 8 + 4 * i));
            if (kind === 8) {
                const value = values[this.word(body) & 0xffff];
                const p = links.slice(0, -1).find(p => this.word(p + 4) === value) ?? links.at(-1)!;
                visit(this.word(p + 8), result);
            } else if (kind === 21) {
                visit(this.word(links[1]), result);
            } else if (kind === 14) {
                const weights = links.map(p => this.data.readFloatLE(p + 4));
                if (choices) links.forEach((p, i) => choices.push([visit(this.word(p + 8)).clip, weights[i]]));
                const i = rng ? rng.weighted(weights) : weights.indexOf(Math.max(...weights));
                visit(this.word(links[i] + 8), result);
            } else if (kind === 9) {
                for (const p of links) visit(this.word(p), result);
            } else {
                const sequence = links
                    .map(p => visit(this.word(p)))
                    .flatMap(step => (step.clip ? (step.sequence ?? [step]) : []));
                if (sequence.length) Object.assign(result, sequence[0]);
                if (sequence.length > 1) result.sequence = sequence;
            }
            return result;
        };
        if (!this.commands.has(command)) throw new Error('Missing AS command ' + command);
        return visit(this.commands.get(command)!);
    }
}

export function compensated(data: Buffer, bones: string[]) {
    const header = data.indexOf('FSKL');
    if (header < 0 || (data.readUInt32LE(header + 4) & 0x300) !== 0x200) return [];
    if (data.readUInt16LE(header + 56) !== bones.length) throw new Error('Unexpected skeleton size');
    const table = data.readUInt32LE(header + 16);
    return bones.flatMap((name, i) => {
        const p = table + 88 * i;
        if (nameAt(data, data.readUInt32LE(p)) !== name) throw new Error('Incorrect skeleton order');
        return data.readUInt32LE(p + 44) & 0x800000 ? [i] : [];
    });
}

function samples(data: Buffer, start: number, type: number, count: number) {
    switch (type) {
        case 0:
            return floats(data, start, count);
        case 1:
            return range(count, i => data.readUInt16LE(start + 2 * i));
        case 2:
            return range(count, i => data[start + i]);
        default:
            throw new Error('Invalid curve format');
    }
}

export function clips(data: Buffer, bones: string[] | null, wanted?: Set<string>) {
    const result: Params[] = [];
    const u = (p: number) => data.readUInt32LE(p),
        f = (p: number) => data.readFloatLE(p);
    for (let h = data.indexOf('FSKA'); h >= 0; h = data.indexOf('FSKA', h + 4)) {
        const name = nameAt(data, u(h + 8));
        if (wanted && !wanted.has(name)) continue;
        const tracks: Params[] = [];
        for (let i = 0; i < data.readUInt16LE(h + 76); i++) {
            const b = u(h + 40) + 56 * i,
                bone = nameAt(data, u(b)),
                flags = u(b + 40);
            if (bones && !bones.includes(bone)) continue;
            const track: Params = { bone: bones ? bones.indexOf(bone) : bone, curves: [] };
            let base = u(b + 16);
            for (const [bit, label, n] of [
                [8, 'scale', 3],
                [16, 'rotation', 4],
                [32, 'position', 3],
            ] as const) {
                if (!(flags & bit)) continue;
                track[label] = floats(data, base, n);
                base += 4 * n;
            }
            for (let j = 0; j < data[b + 46]; j++) {
                const p = u(b + 8) + 48 * j,
                    mode = data.readUInt16LE(p + 16),
                    n = data.readUInt16LE(p + 18);
                const fmt = mode & 3,
                    type = (mode >> 2) & 3,
                    keys = u(p + 8),
                    packed = mode & 0x800;
                if (mode >> 12 !== 4 || mode & 0x70 || (!packed && type)) throw new Error('Invalid FSKA curve ' + mode);
                const scale = f(p + 32) || (fmt === 1 ? 1 / 32 : 1);
                const frames = samples(data, u(p), fmt, n).map(t => t * scale);
                const pairs = samples(data, keys + (packed ? 8 : 0), type, 2 * n);
                const values = range(n, k => (packed ? pairs[2 * k] * f(p + 36) + f(p + 40) : pairs[2 * k]));
                const slopes = range(n, k => (packed ? pairs[2 * k + 1] * f(keys) + f(keys + 4) : pairs[2 * k + 1]));
                track.curves.push({ offset: u(p + 20), frames, values, slopes });
            }
            tracks.push(track);
        }
        if (tracks.length)
            result.push({ name, frames: u(h + 64), loop: !!(u(h + 4) & 4), quaternion: !(u(h + 4) & 0x1000), tracks });
    }
    return result;
}

export function visibility(data: Buffer, filter: Set<string>, animated = false) {
    const result: Params = {},
        u = (p: number) => data.readUInt32LE(p);
    const bit = (p: number, i: number) => !!(data[p + (i >> 3)] & (1 << (i & 7)));
    for (let h = data.indexOf('FBVS'); h >= 0; h = data.indexOf('FBVS', h + 4)) {
        const name = nameAt(data, u(h + 8)),
            count = data.readUInt16LE(h + 90);
        if (animated ? !filter.has(name) : count !== 0) continue;
        const bones = range(data.readUInt16LE(h + 88), i => nameAt(data, u(u(h + 56) + i * 8)));
        const base: Params = {},
            curves: Params = {};
        bones.forEach((bone, i) => {
            if (animated || filter.has(bone)) base[bone] = bit(u(h + 48), i);
        });
        for (let i = 0; i < count; i++) {
            const p = u(h + 40) + i * 48,
                flags = data.readUInt16LE(p + 16);
            if ((flags & 0x70) !== 0x60) throw new Error('Unsupported FBVS curve in ' + name);
            const scale = flags & 0x400 ? data.readFloatLE(p + 32) : (flags & 3) === 1 ? 1 / 32 : 1;
            curves[bones[u(p + 20)]] = samples(data, u(p), flags & 3, data.readUInt16LE(p + 18)).map((t, j) => [
                t * scale,
                bit(u(p + 8), j),
            ]);
        }
        if (animated) result[name] = { base, curves, frames: u(h + 80) };
        else if (Object.keys(base).length) result[name] = base;
    }
    return result;
}
