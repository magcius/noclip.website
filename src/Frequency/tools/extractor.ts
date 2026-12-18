import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import ArrayBufferSlice from '../../ArrayBufferSlice.js';
import { Manager, generatedName } from '../rnd.js';
import type { AttractFile, RiffData, RiffSetData } from '../freestyle.js';

const outRoot = 'data/Frequency';

const arkPrefixes: { [ark: string]: string } = {
    'ROOT.ARK': '',
    'ARENAS.ARK': 'arenas/',
    'LEVELS.ARK': 'levels/',
};

class Ark {
    private files = new Map<string, () => Uint8Array>();

    public add(path: string, prefix: string): void {
        const data = readFileSync(path);
        const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        const u32 = (o: number) => view.getUint32(o, true);
        const cstr = (o: number) => {
            let s = '';
            while (data[o] !== 0) {
                s += String.fromCharCode(data[o++]);
            }
            return s;
        };
        if (cstr(0) !== 'ARK' || u32(4) !== 2) {
            throw new Error(`${path}: not a FreQuency ARK`);
        }
        const recordOffset = u32(0x08);
        const recordCount = u32(0x0c);
        const dirOffset = u32(0x10);
        const dirCount = u32(0x14);
        const sectorSize = u32(0x24) || 0x800;
        const dirs: string[] = [];
        for (let i = 0; i < dirCount; i++) {
            dirs.push(cstr(u32(dirOffset + i * 8 + 4)));
        }
        for (let i = 0; i < recordCount; i++) {
            const base = recordOffset + i * 0x18;
            const name = cstr(u32(base + 4));
            const dir = dirs[view.getUint16(base + 8, true)] ?? '';
            const offset = u32(base + 0x0c) * sectorSize + view.getUint16(base + 0x0a, true);
            const size = u32(base + 0x10);
            let full = (prefix + (dir ? `${dir}/${name}` : name)).replace(/\\/g, '/').toLowerCase();
            const gz = full.endsWith('.gz');
            if (gz) {
                full = full.slice(0, -3);
            }
            this.files.set(full, () => {
                const blob = data.subarray(offset, offset + size);
                return gz && blob[0] === 0x1f && blob[1] === 0x8b ? gunzipSync(blob) : blob;
            });
        }
    }

    public paths(): string[] {
        return [...this.files.keys()];
    }

    public has(path: string): boolean {
        return this.files.has(path.toLowerCase());
    }

    public read(path: string): Uint8Array {
        const f = this.files.get(path.toLowerCase());
        if (f === undefined) {
            throw new Error(`missing ${path}`);
        }
        return f();
    }
}

const written: string[] = [];

function write(path: string, data: Uint8Array | string): void {
    written.push(path);
    const full = join(outRoot, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, data);
}

const keptClasses = new Set([
    'Mesh',
    'Mat',
    'Tex',
    'Movie',
    'TransAnim',
    'MatAnim',
    'MeshAnim',
    'LightAnim',
    'Cam',
    'Light',
    'Environ',
    'View',
    'Arena',
    'MultiMesh',
    'Generator',
    'ParticleSys',
    'Tunnel',
    'Animatable',
    'Drawable',
    'Collideable',
    'Transformable',
    'Blur',
    'Font',
    'Text',
    'String',
]);

const recordMarker = [0xad, 0xde, 0xad, 0xde];

function stripRnd(data: Uint8Array): Uint8Array {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let pos = 0;
    const cstr = () => {
        const start = pos;
        while (data[pos] !== 0) {
            pos++;
        }
        return data.subarray(start, pos++);
    };
    const version = view.getInt32(0, true);
    const count = view.getInt32(4, true);
    pos = 8;
    const entries: { cls: Uint8Array; name: Uint8Array; merge: number; body?: Uint8Array }[] = [];
    for (let i = 0; i < count; i++) {
        const cls = cstr();
        const name = cstr();
        const merge = version >= 1 ? data[pos++] : 1;
        entries.push({ cls, name, merge });
    }
    for (const e of entries) {
        const start = pos;
        while (pos + 4 <= data.length && !recordMarker.every((b, k) => data[pos + k] === b)) {
            pos++;
        }
        e.body = data.subarray(start, pos);
        pos += 4;
    }
    const kept = entries.filter((e) => keptClasses.has(String.fromCharCode(...e.cls)));
    const parts: number[] = [];
    const pushI32 = (v: number) =>
        parts.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff);
    pushI32(version);
    pushI32(kept.length);
    for (const e of kept) {
        parts.push(...e.cls, 0, ...e.name, 0);
        if (version >= 1) {
            parts.push(e.merge);
        }
    }
    const header = Uint8Array.from(parts);
    const size = header.length + kept.reduce((n, e) => n + e.body!.length + 4, 0);
    const out = new Uint8Array(size);
    out.set(header);
    let o = header.length;
    for (const e of kept) {
        out.set(e.body!, o);
        o += e.body!.length;
        out.set(recordMarker, o);
        o += 4;
    }
    return out;
}

function copyScene(ark: Ark, rndPath: string, loadDir: string, missing: Set<string>): void {
    const raw = ark.read(rndPath);
    write(rndPath, stripRnd(raw));
    const m = new Manager();
    m.read(new ArrayBufferSlice(raw.buffer as ArrayBuffer, raw.byteOffset, raw.byteLength));
    for (const o of m.order) {
        if (o.className === 'Tex' && o.bitmap !== '') {
            const base = generatedName(`${loadDir}/${o.bitmap}`, 'abm');
            copyFile(ark, base, missing);
            if (o.flags & 0x04) {
                for (let level = 1; ark.has(base.replace(/\.abm$/, `_m${level}.abm`)); level++) {
                    copyFile(ark, base.replace(/\.abm$/, `_m${level}.abm`), missing);
                }
            }
        } else if (o.className === 'Movie' && o.file !== '') {
            copyFile(ark, generatedName(`${loadDir}/${o.file}`, 'mmv'), missing);
        }
    }
}

function copyFile(ark: Ark, path: string, missing: Set<string>): void {
    const norm = normalizePath(path);
    if (ark.has(norm)) {
        write(norm, ark.read(norm));
    } else {
        missing.add(norm);
    }
}

function normalizePath(path: string): string {
    const out: string[] = [];
    for (const c of path.split('/')) {
        if (c === '..') {
            out.pop();
        } else if (c !== '.' && c !== '') {
            out.push(c);
        }
    }
    return out.join('/');
}

function stripMidi(data: Uint8Array): Uint8Array {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const headerLen = 8 + view.getUint32(4, false);
    const chunks: Uint8Array[] = [];
    let pos = headerLen;
    let index = 0;
    while (pos + 8 <= data.length) {
        const len = view.getUint32(pos + 4, false);
        const chunk = data.subarray(pos, pos + 8 + len);
        const name = midiTrackName(chunk).toLowerCase();
        if (index === 0 || (name[0] === 't' && name[4] === ':')) {
            chunks.push(chunk);
        }
        pos += 8 + len;
        index++;
    }
    const header = data.slice(0, headerLen);
    new DataView(header.buffer).setUint16(10, chunks.length, false);
    const out = new Uint8Array(headerLen + chunks.reduce((n, c) => n + c.length, 0));
    out.set(header);
    let o = headerLen;
    for (const c of chunks) {
        out.set(c, o);
        o += c.length;
    }
    return out;
}

const trackCount = 8;

function midiTrackKinds(data: Uint8Array): string[] {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const kinds = new Array<string>(trackCount).fill('catch');
    let pos = 8 + view.getUint32(4, false);
    while (pos + 8 <= data.length) {
        const len = view.getUint32(pos + 4, false);
        const m = /^t(\d+) (axe|scratch|vocal)$/.exec(
            midiTrackName(data.subarray(pos, pos + 8 + len)).toLowerCase(),
        );
        if (m !== null && +m[1] >= 1 && +m[1] <= trackCount) {
            kinds[+m[1] - 1] = m[2];
        }
        pos += 8 + len;
    }
    return kinds;
}

function midiTrackName(chunk: Uint8Array): string {
    for (let i = 8; i + 3 < chunk.length && i < 64; i++) {
        if (chunk[i] === 0xff && chunk[i + 1] === 0x03) {
            const len = chunk[i + 2];
            return String.fromCharCode(...chunk.subarray(i + 3, i + 3 + len));
        }
    }
    return '';
}

interface MidiNote {
    tick: number;
    note: number;
    length: number;
}

function midiTracks(data: Uint8Array): { name: string; notes: MidiNote[] }[] {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const tracks: { name: string; notes: MidiNote[] }[] = [];
    let pos = 8 + view.getUint32(4, false);
    while (pos + 8 <= data.length) {
        const end = pos + 8 + view.getUint32(pos + 4, false);
        const notes: MidiNote[] = [];
        const open = new Map<number, number>();
        let p = pos + 8;
        let tick = 0;
        let status = 0;
        const varLen = () => {
            let v = 0;
            let c;
            do {
                c = data[p++];
                v = (v << 7) | (c & 0x7f);
            } while (c & 0x80);
            return v;
        };
        while (p < end) {
            tick += varLen();
            if (data[p] === 0xff) {
                p += 2;
                const skip = varLen();
                p += skip;
                continue;
            }
            if (data[p] === 0xf0 || data[p] === 0xf7) {
                p++;
                const skip = varLen();
                p += skip;
                continue;
            }
            if (data[p] & 0x80) {
                status = data[p++];
            }
            const kind = status & 0xf0;
            const a = data[p++];
            const b = kind !== 0xc0 && kind !== 0xd0 ? data[p++] : 0;
            if (kind === 0x90 && b > 0) {
                open.set(a, tick);
            } else if ((kind === 0x80 || kind === 0x90) && open.has(a)) {
                notes.push({ tick: open.get(a)!, note: a, length: tick - open.get(a)! });
                open.delete(a);
            }
        }
        tracks.push({
            name: midiTrackName(data.subarray(pos, end)),
            notes: notes.sort((x, y) => x.tick - y.tick),
        });
        pos = end;
    }
    return tracks;
}

const firstGemOctave = 5;
const gemClasses: { [pitchClass: number]: number } = { 0: 0, 4: 1, 7: 2 };
const riffsPerSet = 3;
const snapToStartTicks = 2;
const lateTicks = 30;

function riffSets(data: Uint8Array): AttractFile['riffs'] {
    const tracks = midiTracks(data);
    const out: AttractFile['riffs'] = {};
    midiTrackKinds(data).forEach((kind, index) => {
        if (kind !== 'axe') {
            return;
        }
        const prefix = `t${index + 1} `;
        const spans =
            tracks
                .find((t) => t.name.toLowerCase().startsWith(prefix) && t.name[4] === ':')
                ?.notes.filter(
                    (n) =>
                        Math.floor(n.note / 12) === firstGemOctave &&
                        gemClasses[n.note % 12] !== undefined,
                ) ?? [];
        const riffNotes = tracks.find((t) => t.name.toLowerCase() === `${prefix}axe`)?.notes ?? [];
        const sets: RiffSetData[] = [];
        const riffs: RiffData[] = [];
        let level = -1;
        for (const s of spans) {
            const gem = gemClasses[s.note % 12];
            if (gem === 0) {
                sets.push({ start: s.tick, riffs: new Array(riffsPerSet).fill(null) });
                level = 0;
            } else {
                level++;
            }
            const riff: RiffData = { length: s.length, notes: [] };
            riffs.push(riff);
            if (sets.length > 0 && level < riffsPerSet) {
                sets[sets.length - 1].riffs[level] = riff;
            }
        }
        for (const n of riffNotes) {
            let k = -1;
            while (k + 1 < spans.length && spans[k + 1].tick <= n.tick) {
                k++;
            }
            if (k < 0) {
                continue;
            }
            const offset = n.tick - spans[k].tick;
            riffs[k].notes.push(
                offset <= snapToStartTicks ? 0 : offset > lateTicks ? offset + 1 : offset,
            );
        }
        if (sets.length > 0) {
            out[index] = sets;
        }
    });
    return out;
}

const controllerCmd = 2;
const playCmd = 4;
const recordedButtons = new Set([7, 4, 8, 1, 6, 2, 100]);
const recordedPad = 1;

function attractRecording(data: Uint8Array): { level: string; events: number[][] } {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let p = 0;
    const i32 = () => {
        p += 4;
        return view.getInt32(p - 4, true);
    };
    const str = () => {
        const n = i32();
        p += n;
        return String.fromCharCode(...data.subarray(p - n, p));
    };
    str();
    str();
    str();
    i32();
    i32();
    i32();
    const level = str();
    str();
    for (let i = 0; i < 7; i++) {
        i32();
    }
    const events: number[][] = [];
    let start = 0;
    while (p < data.length) {
        const due = Number(view.getBigInt64(p, true));
        p += 8 + 4 + 8 + 1 + 4;
        if (data[p++] !== 0x31) {
            break;
        }
        const id = i32();
        if (id === playCmd) {
            start = due;
            continue;
        }
        if (id !== controllerCmd) {
            break;
        }
        p += 3;
        i32();
        const pad = i32();
        const button = i32();
        const value = view.getFloat32(p, true);
        p += 4 + 3;
        if (pad === recordedPad && recordedButtons.has(button)) {
            events.push([
                Math.round((due - start) / 1000),
                button,
                Math.round(value * 1000) / 1000,
            ]);
        }
    }
    return { level, events };
}

interface SongInfo {
    dir: string;
    name: string;
    artist: string;
    stage: number;
    order: number;
    materials: string[];
    sectionBoundaries: number[];
    sectionInstances: number[];
    linearForm: boolean;
    trackKinds: string[];
    enableCriteria: number[][];
    linkedSections: number[][][];
}

function scriptString(py: string, fn: string): string {
    const m = new RegExp(`def ${fn}\\s*\\(self\\):\\s*return\\s*"([^"]*)"`).exec(py);
    return m ? m[1] : '';
}

function pyList(py: string, name: string): number[] {
    const m = new RegExp(`${name.replace('.', '\\.')}\\s*=\\s*\\[([^\\]]*)\\]`).exec(
        py.replace(/#.*$/gm, ''),
    );
    return m ? [...m[1].matchAll(/-?\d+/g)].map((x) => parseInt(x[0], 10)) : [];
}

function scoring(ark: Ark): { [k: string]: number[] } {
    const py = new TextDecoder().decode(ark.read('global/defaults.py'));
    return {
        pointsPerPeriod: pyList(py, 'points_per_period'),
        scoreBoundaries: pyList(py, 'score_boundaries'),
        catchPoints: pyList(py, 'self.catch_points'),
        initialPoints: pyList(py, 'self.initial_points'),
        maxPoints: pyList(py, 'self.max_points'),
    };
}

function enableCriteria(py: string): number[][] {
    const m = /self\.track_enable_criteria\s*=\s*\((.*)\)\s*$/m.exec(py);
    if (m === null) {
        return [];
    }
    return [...m[1].matchAll(/'yes'|"yes"|\([^)]*\)|-?\d+/g)].map((x) =>
        x[0].includes('yes') ? [] : [...x[0].matchAll(/-?\d+/g)].map((n) => parseInt(n[0], 10) - 1),
    );
}

function linkedSections(py: string): number[][][] {
    const start = py.search(/self\.linked_sections\s*=\s*\[/);
    if (start < 0) {
        return [];
    }
    let i = py.indexOf('[', start);
    let depth = 0;
    let text = '';
    for (; i < py.length; i++) {
        const c = py[i];
        if (c === '#') {
            i = py.indexOf('\n', i);
            continue;
        }
        text += c;
        if (c === '[') {
            depth++;
        } else if (c === ']' && --depth === 0) {
            break;
        }
    }
    return JSON.parse(text.replace(/,\s*\]/g, ']')) as number[][][];
}

function songInfo(ark: Ark, dir: string, stage: number, order: number): SongInfo {
    const py = new TextDecoder().decode(ark.read(`levels/${dir}/${dir}.py`));
    const mats = /self\.materials\s*=\s*\(([^)]*)\)/.exec(py);
    const materials = mats ? [...mats[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]) : [];
    const numbers = (field: string) => {
        const m = new RegExp(`self\\.${field}\\s*=\\s*\\[([^\\]]*)\\]`).exec(py);
        return m
            ? m[1]
                  .split(',')
                  .map((x) => parseInt(x, 10))
                  .filter((x) => !Number.isNaN(x))
            : [];
    };
    return {
        dir,
        name: scriptString(py, 'get_name') || dir,
        artist: scriptString(py, 'get_artist'),
        stage,
        order,
        materials,
        sectionBoundaries: numbers('section_boundaries'),
        sectionInstances: numbers('section_instances'),
        linearForm: /def use_linear_song_form\s*\(self\)\s*:\s*return\s*1/.test(py),
        trackKinds: midiTrackKinds(ark.read(`levels/${dir}/${dir}f1_c.mid`)),
        enableCriteria: enableCriteria(py),
        linkedSections: linkedSections(py),
    };
}

function main(): void {
    const arkDir = process.argv[2];
    if (arkDir === undefined) {
        throw new Error('usage: build:Frequency <ARK directory>');
    }
    const ark = new Ark();
    for (const [name, prefix] of Object.entries(arkPrefixes)) {
        ark.add(join(arkDir, name), prefix);
    }

    const missing = new Set<string>();
    copyFile(ark, 'mc/freq1.icn', missing);

    copyScene(ark, 'tunnel/gen/tunnel_new.rnd', 'tunnel', missing);
    copyScene(ark, 'tunnel/gen/launch.rnd', 'tunnel', missing);
    copyScene(ark, 'hud/gen/hud.rnd', 'hud', missing);
    copyScene(ark, 'metagame/arena/gen/meta_arena.rnd', 'metagame/arena', missing);
    copyScene(ark, 'metagame/shared/gen/freq_logo_panel.rnd', 'metagame/shared', missing);
    for (const panel of ['left_panel_small', 'left_panel_large', 'right_panel_large']) {
        copyScene(ark, `metagame/shared/gen/${panel}.rnd`, 'metagame/shared', missing);
    }

    const album = new TextDecoder().decode(ark.read('levels/album.py'));
    const arenas = [...album.matchAll(/\('(\w+)',\s*(\d+)\)/g)].map((m) => m[1]);
    for (const a of arenas) {
        copyScene(ark, `arenas/${a}/gen/${a}.rnd`, `arenas/${a}`, missing);
    }

    const songs: SongInfo[] = [];
    for (const m of album.matchAll(/\('(\w+)',\s*(\d+),\s*(\d+)\)/g)) {
        songs.push(songInfo(ark, m[1], +m[2], +m[3]));
    }
    songs.push(songInfo(ark, 'tutorial', 0, 1));
    songs.push(songInfo(ark, 'godspeed', 0, 2));
    for (const s of songs) {
        const mid = `levels/${s.dir}/${s.dir}f1_c.mid`;
        write(mid, stripMidi(ark.read(mid)));
        copyScene(ark, `levels/${s.dir}/images/gen/images.rnd`, `levels/${s.dir}/images`, missing);
    }

    for (const path of ark
        .paths()
        .filter((x) => /^levels\/[^/]+\.bin$/.test(x))
        .sort()) {
        const { level, events } = attractRecording(ark.read(path));
        if (!songs.some((s) => s.dir === level)) {
            continue;
        }
        const riffs = riffSets(ark.read(`levels/${level}/${level}f1_c.mid`));
        write(
            `levels/${level}/attract.json`,
            JSON.stringify({ events, riffs } satisfies AttractFile),
        );
    }

    const files = [...new Set(written)].sort();
    write(
        'manifest.json',
        JSON.stringify({ arenas, files, songs, scoring: scoring(ark) }, null, 2) + '\n',
    );
    console.log(`songs ${songs.length}, arenas ${arenas.length}, missing ${missing.size}`);
    for (const m of [...missing].sort()) {
        console.log(`  missing ${m}`);
    }
}

main();
