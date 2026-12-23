import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { archive, Context, dir, find, Params, range, save } from './common.js';

function programs(bytes: Buffer) {
    const u = (at: number) => bytes.readUInt32LE(at);
    if (bytes.toString('ascii', 0, 4) !== 'BAHS' || u(4) !== 11) throw new Error('Unsupported shader archive');
    const table = 0x150 + u(20),
        programs = table + u(table),
        offsets: number[] = [];
    for (let i = 0, p = table + 8; i < u(table + 4); i++, p += u(p)) offsets.push(u(28) + u(p + 16));
    const slots: Record<string, number> = {};
    for (let i = 0, p = programs + 8; i < u(programs + 4); i++, p += u(p))
        slots[bytes.toString('utf8', p + 16, p + 16 + u(p + 4)).replace(/\0+$/, '')] = u(p + 12);
    return (name: string, index = 0) => {
        const start = offsets[slots[name] + index],
            end = offsets.reduce((a, b) => (b > start && b < a ? b : a), bytes.length);
        if (!start) throw new Error('Missing shader ' + name);
        const fragment = name === 'noise_gradient';
        const data = bytes.subarray(start + (fragment ? 128 : 0), end);
        if (fragment) {
            let n = data.length;
            while (n && !data[n - 1]) n--;
            return data.subarray(0, (n + 15) & ~15);
        }
        const last = data.lastIndexOf(Buffer.from([0x4d, 0x79, 0, 0]));
        if (last < 0 || last % 16) throw new Error('Malformed cloud kernel');
        return data.subarray(0, last + 16);
    };
}

interface Instruction {
    pred: string;
    op: string;
    args: string[];
}

function instructions(ctx: Context, program: Buffer) {
    const path = join(ctx.cache, 'cloud-sm87.bin');
    writeFileSync(path, program);
    const asm = execFileSync(ctx.disassembler, ['-b', 'SM87', '-ndf', path], {
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
    });
    const rows = new Map<number, Instruction>();
    for (const match of asm.matchAll(/\/\*([0-9a-f]+)\*\/\s+(?:@(!?P\d+)\s+)?([A-Z][A-Z0-9._]+) (.*?) ;/g)) {
        const [, addr, pred, op, operands] = match;
        rows.set(parseInt(addr, 16), { pred, op, args: operands.replaceAll('.reuse', '').split(', ') });
    }
    if (!rows.size) throw new Error('No cloud instructions from nvdisasm');
    return rows;
}

function shaders(ctx: Context) {
    const pack = archive(find(join(ctx.rom, 'Lib/agl'), /^agl_resource\..+\.sarc\.zs$/));
    const cloud = programs(pack.get('agl_technique.sharcb')!),
        proc = programs(pack.get('agl_technique_proc.sharcb')!);
    const noise = (i: number) => instructions(ctx, cloud('volumetric_cloud_noise', i));
    const fog = instructions(ctx, proc('noise_gradient', 5));
    let end = -1;
    for (const [pc, row] of fog) {
        if (row.op === 'IPA.PASS') row.op = 'MOV';
        if (row.op === 'MOV' && row.args.join() === 'R2,R0') end = pc;
    }
    if (end < 0) throw new Error('Unsupported gradient kernel');
    fog.set(end + 16, { pred: '', op: 'SUST', args: ['fragment', 'R0'] });
    return {
        low: noise(1),
        high: noise(2),
        coverage: noise(0),
        weather: instructions(ctx, cloud('volumetric_cloud_weather')),
        fog,
    };
}

type Code = Map<number, Instruction>;
const clamp = (x: number) => Math.min(1, Math.max(0, x));
const bits = new Uint32Array(1),
    float = new Float32Array(bits.buffer);

function literal(key: string) {
    const n = Number(key);
    if (!Number.isFinite(n)) throw new Error('Unsupported shader operand ' + key);
    if (!key.startsWith('0x') || n <= 0xffffff) return n;
    if (n === 0xffffffff) return -1;
    bits[0] = n;
    return float[0];
}

function kernel(
    code: Code,
    uniforms: number[],
    size: number,
    slices: number,
    mode: 'noise' | 'weather' | 'fog' | 'coverage'
) {
    const count = size * size,
        out = new Float32Array(count * slices);
    const registers = new Map<string, Float32Array>();
    const constant = (v: number) => new Float32Array(count).fill(v);
    function reg(key: string) {
        if (!registers.has(key)) registers.set(key, constant(0));
        return registers.get(key)!;
    }
    const zero = reg('RZ');
    registers.set('PT', constant(1));
    registers.set('!PT', zero);
    registers.set('a[0x7c]', constant(1));
    for (let i = 0; i < count; i++) {
        const x = i % size,
            y = Math.floor(i / size);
        reg('SR_CTAID.X')[i] = x >> 4;
        reg('SR_CTAID.Y')[i] = y >> 4;
        reg('SR_TID.X')[i] = x & 15;
        reg('SR_TID.Y')[i] = y & 15;
        reg('a[0x80]')[i] = (x + 0.5) / size;
        reg('a[0x84]')[i] = (y + 0.5) / size;
        if (mode === 'weather') {
            reg('R0')[i] = y * (100000 / size);
            reg('R1')[i] = x * (100000 / size);
            reg('R3')[i] = reg('P0')[i] = 1;
            reg('R4')[i] = x;
            reg('R5')[i] = y;
        }
    }
    const scratch = [constant(0), constant(0), constant(0)];
    function operand(key: string, index: number): Float32Array {
        if (!key) return zero;
        if (registers.has(key)) return registers.get(key)!;
        if (key.startsWith('-') || key.startsWith('|')) {
            const negative = key[0] === '-',
                v = operand(negative ? key.slice(1) : key.slice(1, -1), index);
            const tmp = scratch[index];
            if (negative) for (let i = 0; i < count; i++) tmp[i] = -v[i];
            else for (let i = 0; i < count; i++) tmp[i] = Math.abs(v[i]);
            return tmp;
        }
        const offset = /^c\[0x[34]\]\[(0x[\da-f]+)\]$/.exec(key);
        const value = offset ? uniforms[Number(offset[1])] : literal(key);
        if (!Number.isFinite(value)) throw new Error('Missing cloud uniform ' + key);
        const array = constant(value);
        registers.set(key, array);
        return array;
    }
    const last = Math.max(...code.keys());
    for (let z = 0; z < slices; z++) {
        reg('SR_CTAID.Z').fill(z);
        if (mode === 'fog') {
            reg('c[0x3][0xc]').fill((z + 0.5) / size);
            reg('c[0x4][0x0]').fill(1);
        }
        let pc = mode === 'weather' ? 0x400 : 0,
            steps = 0;
        for (;;) {
            if (++steps > 200000 || pc > last) throw new Error('Cloud kernel failed to terminate');
            const row = code.get(pc);
            pc += 16;
            if (!row) continue;
            const { op, pred, args } = row,
                kind = op.split('.')[0];
            const invert = pred?.startsWith('!') ?? false,
                condition = pred && reg(invert ? pred.slice(1) : pred);
            if (kind === 'BRA' || kind === 'CALL') {
                if (!condition || !!condition[0] !== invert) pc = Number(args[0]);
                continue;
            }
            if (kind === 'SUST') {
                out.set(reg(args[1]), z * count);
                break;
            }
            const target = reg(args[0]);
            const dst = condition ? reg('predicated') : target;
            if (kind === 'LDC') {
                const addr = /^c\[0x3\]\[R3\+(0x[\da-f]+)\]$/.exec(args[1]);
                if (!addr) throw new Error('Unsupported cloud address ' + args[1]);
                const offset = reg('R3')[0] + Number(addr[1]);
                dst.fill(uniforms[offset]);
                if (op === 'LDC.64') reg('R' + (+args[0].slice(1) + 1)).fill(uniforms[offset + 4]);
            } else if (kind === 'CS2R') {
                dst.fill(0);
                reg('R' + (+args[0].slice(1) + 1)).fill(0);
            } else if (kind === 'FSETP' || kind === 'ISETP') {
                const a = operand(args[2], 0),
                    b = operand(args[3], 1),
                    lt = op.includes('.LT.');
                for (let i = 0; i < count; i++) dst[i] = +(lt ? a[i] < b[i] : a[i] >= b[i]);
            } else {
                const a = operand(args[1], 0),
                    b = operand(args[2], 1),
                    c = operand(args[3], 2);
                switch (kind === 'MUFU' ? op : kind) {
                    case 'MOV':
                    case 'S2R':
                    case 'I2FP':
                        dst.set(a);
                        break;
                    case 'LEA':
                        for (let i = 0; i < count; i++) dst[i] = a[i] * (1 << c[i]) + b[i];
                        break;
                    case 'IADD3':
                        for (let i = 0; i < count; i++) dst[i] = a[i] + b[i] + c[i];
                        break;
                    case 'FMNMX':
                        for (let i = 0; i < count; i++) dst[i] = c[i] ? Math.min(a[i], b[i]) : Math.max(a[i], b[i]);
                        break;
                    case 'FFMA':
                    case 'IMAD':
                        for (let i = 0; i < count; i++) dst[i] = a[i] * b[i] + c[i];
                        break;
                    case 'FADD':
                        for (let i = 0; i < count; i++) dst[i] = a[i] + b[i];
                        break;
                    case 'FMUL':
                        if (op.endsWith('.RZ')) {
                            for (let i = 0; i < count; i++) {
                                const v = a[i] * b[i];
                                float[0] = v;
                                if (Math.abs(float[0]) > Math.abs(v)) bits[0]--;
                                dst[i] = float[0];
                            }
                        } else for (let i = 0; i < count; i++) dst[i] = a[i] * b[i];
                        break;
                    case 'FRND':
                        for (let i = 0; i < count; i++) dst[i] = Math.floor(a[i]);
                        break;
                    case 'MUFU.RCP':
                        for (let i = 0; i < count; i++) dst[i] = 1 / a[i];
                        break;
                    case 'MUFU.RSQ':
                        for (let i = 0; i < count; i++) dst[i] = 1 / Math.fround(Math.sqrt(a[i]));
                        break;
                    case 'MUFU.SQRT':
                        for (let i = 0; i < count; i++) dst[i] = Math.sqrt(a[i]);
                        break;
                    case 'MUFU.LG2':
                        for (let i = 0; i < count; i++) dst[i] = Math.log2(a[i]);
                        break;
                    case 'MUFU.EX2':
                        for (let i = 0; i < count; i++) dst[i] = 2 ** a[i];
                        break;
                    case 'MUFU.SIN':
                        for (let i = 0; i < count; i++) dst[i] = Math.sin((a[i] - Math.floor(a[i])) * 2 * Math.PI);
                        break;
                    default:
                        throw new Error('Unsupported cloud instruction ' + op);
                }
                if (op.endsWith('.SAT')) for (let i = 0; i < count; i++) dst[i] = clamp(dst[i]);
            }
            if (condition) for (let i = 0; i < count; i++) if (!!condition[i] !== invert) target[i] = dst[i];
        }
    }
    return out;
}

function coverage(code: Code, params: Params) {
    const size = 128,
        constants: number[] = [];
    constants[8] = constants[12] = 1 / size;
    const defaults = [
        [0.3, 0.8, 1, 0.75, 2, 2],
        [0.77, 1, 1, 0.7, 1.3, 1.1],
        [1, 1, 1, 0.85, 1.1, 2],
    ];
    for (let k = 0; k < 3; k++)
        for (let layer = 0; layer < 4; layer++) {
            const key = 'Coverage' + k + layer,
                values = layer === 0 ? defaults[k] : [1, 1, 1, 0.9, 1.3, 1.5];
            const [top, bottom, density, center, a, b] = [
                'TopRange',
                'BottomRange',
                'DensityRange',
                'ShapeCenter',
                'TopShapeControl',
                'BottomShapeControl',
            ].map((n, i) => params[key + n] ?? values[i]);
            const pairs = [top, bottom, density].flatMap(v => [(1 - v) / Math.max(0.001, v), 1 / Math.max(0.001, v)]);
            const block = [
                params[key + 'Distortion'] ?? 0,
                params[key + 'Strength'] ?? +(layer === 0),
                0,
                ...pairs,
                center - 0.5,
                Math.max(0.001, a),
                Math.max(0.001, b),
            ];
            block.forEach((v, i) => (constants[80 + k * 192 + layer * 48 + 4 * i] = Math.fround(v)));
        }
    const field = kernel(code, constants, size, 3, 'coverage').map(clamp),
        out = new Uint8ClampedArray(field.length * 4);
    for (let k = 0; k < 3; k++) {
        const strength = params['Coverage' + k + 'AmbientStrength'] ?? 10,
            start = k * size * size;
        const path = (p: number, step: number, count: number) => {
            let sum = 0;
            for (let i = 0; i < count && field[p + step] > 0; i++) sum += field[(p += step)];
            return Math.exp(-sum / strength);
        };
        for (let y = 0; y < size; y++)
            for (let x = 0; x < size; x++) {
                const p = start + y * size + x,
                    across = path(p, -1, x),
                    up = path(p, -size, y),
                    down = path(p, size, size - 1 - y);
                const normal = 0.5 + (0.5 * (up - down)) / Math.max(across + Math.abs(up - down), 1e-20);
                out.set(
                    [
                        field[p] * 255,
                        field[p] > 0 ? 255 * Math.max(across, up, down) : 255,
                        field[p] > 0 ? normal * 255 : 127.5,
                        255,
                    ],
                    4 * p
                );
            }
    }
    return out;
}

function weather(code: Code, p: Params, dest: string, cloudy?: number) {
    const uniforms = Array(48).fill(0);
    for (const [i, region] of ['Near', 'Middle', 'Far'].entries()) {
        const k = 'Weather' + region,
            [a, b] = [p[k + 'PerlinValueRange'].X, p[k + 'PerlinValueRange'].Y].map(v => {
                if (cloudy === undefined) return v;
                const white = clamp(2 * cloudy - 1);
                return v * clamp(2 * cloudy) * (1 - white) + white;
            });
        [
            p[k + 'PerlinFrequency'],
            p[k + 'PerlinNumOctaves'] ?? 1,
            p[k + 'PerlinValueScale'] ?? 1,
            a,
            b,
            p[k + 'CloudType'],
            p[k + 'RainAbsorption'] ?? 0,
        ].forEach((v, j) => (uniforms[48 + 28 * i + 4 * j] = v));
    }
    const bytes = new Uint8ClampedArray(512 * 512 * 2);
    for (const i of [0, 1]) {
        uniforms[32] = -1;
        uniforms[36] = uniforms[44] = 1;
        uniforms[40] = i ? -1 : 1e9;
        kernel(code, uniforms, 512, 1, 'weather').forEach((v, j) => (bytes[2 * j + i] = v * 255));
    }
    save(join(dest, 'cloud-weather.bin'), bytes);
}

export function clouds(ctx: Context, golf: Params, levels: Record<string, Params>) {
    const { low, high, weather: map, coverage: curve, fog } = shaders(ctx);
    const dest = dir(ctx.assets, 'flight');
    save(
        join(dest, 'fog-noise.bin.gz'),
        gzipSync(
            Uint8ClampedArray.from(
                kernel(
                    fog,
                    range(28, i => +(i < 12)),
                    64,
                    64,
                    'fog'
                ),
                v => v * 255
            )
        )
    );
    levels.day.fogNoise = 'fog-noise.bin.gz';
    for (const [period, level] of Object.entries(levels)) {
        const p = level.lighting.clouds;
        if (period !== 'day' && JSON.stringify(p) === JSON.stringify(levels.day.lighting.clouds)) continue;
        weather(map, p, period === 'day' ? dest : dir(dest, period), p.WeatherCloudy);
        if (period !== 'day') level.weatherFile = period + '/cloud-weather.bin';
    }
    weather(map, golf, ctx.assets);
    save(join(ctx.assets, 'cloud-coverage.bin'), coverage(curve, golf));
    const c: number[] = [];
    for (const k of [16, 20, 40]) c[k] = 1 / 128;
    for (const k of [24, 28, 64]) c[k] = 1 / 32;
    const params = [
        'LowPerlinFrequency',
        'LowPerlinValueScale',
        'LowPerlinNumOctaves',
        'LowWorleyFrequency',
        'LowWorleyOffsetScale',
        'HighWorleyFrequency',
        'HighWorleyOffsetScale',
    ];
    [44, 48, 52, 56, 60, 68, 72].forEach((k, i) => (c[k] = golf['Noise' + params[i]]));
    for (const [name, code, size] of [
        ['high', high, 32],
        ['low', low, 128],
    ] as const) {
        const pixels = kernel(code, c, size, size, 'noise');
        save(
            join(ctx.assets, 'cloud-' + name + '.bin'),
            Uint8ClampedArray.from(pixels, v => 255 * v)
        );
    }
}
