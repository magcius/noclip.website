import {
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    renameSync,
    writeFileSync,
    mkdtempSync,
    rmSync,
} from 'node:fs';
import { basename, dirname, join, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { decompress } from 'fzstd';
import ArrayBufferSlice from '../../ArrayBufferSlice.js';
import * as SARC from '../../fres_nx/sarc.js';
import type { Course, Params } from '../data.js';
import { readByml } from './byml.js';

export const tools = dirname(fileURLToPath(import.meta.url));
export type { Params, Placement, Objects, Course } from '../data.js';

export interface Context {
    rom: string;
    assets: string;
    cache: string;
    converter: string;
    materials: string;
    jobs: number;
    disassembler: string;
    particles: Buffer;
    effectLinks: Buffer;
}

export function dir(...paths: string[]) {
    const path = join(...paths);
    mkdirSync(path, { recursive: true });
    return path;
}

export function temporary<T>(root: string, callback: (directory: string) => T): T {
    const directory = mkdtempSync(join(root, 'work-'));
    try {
        return callback(directory);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

export function read<T = Params>(path: string): T {
    return JSON.parse(readFileSync(path, 'utf8'));
}

export function save(path: string, data: Uint8Array | Uint8ClampedArray) {
    writeFileSync(path + '.tmp', data);
    renameSync(path + '.tmp', path);
}

export function json(path: string, value: unknown) {
    const bytes = Buffer.from(JSON.stringify(value));
    save(path, path.endsWith('.gz') ? gzipSync(bytes, { level: 5 }) : bytes);
}

export function find(folder: string, pattern: RegExp) {
    const name = readdirSync(folder).find(n => pattern.test(n));
    if (!name) throw new Error('Missing ' + pattern + ' in ' + folder);
    return join(folder, name);
}

export function unpack(...path: string[]) {
    const data = decompress(readFileSync(join(...path)));
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

export function archive(...path: string[]) {
    const bytes = unpack(...path);
    const sarc = SARC.parse(new ArrayBufferSlice(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    return new Map(
        sarc.files.map(({ name, buffer }) => [
            name,
            bytes.subarray(
                buffer.byteOffset - bytes.byteOffset,
                buffer.byteOffset - bytes.byteOffset + buffer.byteLength
            ),
        ])
    );
}

export function stem(path: string) {
    return parse(path).name;
}

export function sceneName(level: Course) {
    return basename(level.lighting.SceneBakeSource).split('.')[0];
}

export function resource(ref: string) {
    return ref
        .replace(/^Work\//, '')
        .replace(/^\?/, '')
        .replace(/\.gyml$/, '.bgyml');
}

export function xyz(v: Params = {}) {
    return [v.X ?? 0, v.Y ?? 0, v.Z ?? 0];
}

export function rgb(v: Params) {
    return [v.R, v.G, v.B];
}

export function range<T>(length: number, fn: (i: number) => T) {
    return Array.from({ length }, (_, i) => fn(i));
}

export function floats(data: Buffer, p: number, count: number) {
    return range(count, i => data.readFloatLE(p + i * 4));
}

export function words(...values: number[]) {
    return Buffer.from(new Uint32Array(values).buffer);
}

export function nameAt(data: Buffer, p: number) {
    return data.toString('utf8', p + 2, p + 2 + data.readUInt16LE(p));
}

export function cstr(data: Buffer, p: number) {
    return data.toString('utf8', p, data.indexOf(0, p));
}

function merge(parent: Params, child: Params) {
    const out = { ...parent };
    for (const [k, v] of Object.entries(child)) {
        if (k !== '$parent') out[k] = v && v.constructor === Object ? merge(parent?.[k] ?? {}, v) : v;
    }
    return out;
}

export class Scene {
    private resident: Map<string, Buffer>;
    private parsed = new WeakMap<Buffer, Params>();
    readonly models: Record<string, string> = {};
    readonly animations: Record<string, string> = {};
    readonly used = new Set<string>();
    readonly missing = new Set<string>();
    flowerModel: string;
    constructor(public rom: string) {
        this.resident = archive(find(join(rom, 'Pack'), /^Bootup\..+\.pack\.zs$/));
        for (const file of readdirSync(join(rom, 'Model')))
            if (/^.+\..+\.bfres\.zs$/.test(file)) this.models[file.split('.')[1]] = join(rom, 'Model', file);
    }
    pack(actor: string) {
        return archive(this.rom, 'Pack/Actor', actor + '.pack.zs');
    }
    addParameter(name: string, data: Buffer) {
        this.resident.set(name, Buffer.from(data));
    }
    register(actor: string) {
        if (!existsSync(join(this.rom, 'Pack/Actor', actor + '.pack.zs'))) return;
        for (const [name, data] of this.pack(actor)) if (name.endsWith('.bgyml')) this.resident.set(name, data);
    }
    params(ref?: string): Params {
        if (!ref) return {};
        const key = resource(ref);
        let data = this.resident.get(key);
        if (!data) {
            if (!existsSync(join(this.rom, key))) return {};
            data = readFileSync(join(this.rom, key));
            this.resident.set(key, data);
        }
        let value = this.parsed.get(data);
        if (!value) {
            const own = readByml(data);
            value = merge(this.params(own.$parent), own);
            this.parsed.set(data, value);
        }
        return value;
    }
    param(group: string, name: string) {
        return this.params('Parameter/' + group + '/' + name + '.anna__' + group + '.bgyml');
    }
    banc(ref: string): Params {
        return readByml(
            unpack(this.rom, ref.replace('Work/Banc/Scene/', 'Banc/').replace('.bcett.json', '.bcett.byml.zs'))
        );
    }
}
