import {
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import ArrayBufferSlice from '../../ArrayBufferSlice.js';
import {
    DataArray,
    findArray,
    findNumber,
    findNumbers,
    findPath,
    findSymbol,
    parseDataArray,
} from '../dta.js';
import { metaPathScreens } from '../metapath.js';
import { Manager } from '../rnd.js';

const finalRoot = 'data/Amplitude';
const outRoot = `${finalRoot}.tmp`;
const rootDirectory = 0xffffffff;

class Ark {
    private files = new Map<string, Uint8Array>();
    public fallback: Ark | null = null;

    constructor(
        path: string,
        private encrypted = false,
    ) {
        const data = readFileSync(path);
        const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        if (view.getUint32(0, true) !== 2) {
            throw new Error(`${path}: not an Amplitude ARK`);
        }
        const count = view.getUint32(4, true);
        let pos = 8 + count * 20;
        const poolSize = view.getUint32(pos, true);
        const pool = data.subarray(pos + 4, pos + 4 + poolSize);
        pos += 4 + poolSize;
        const bucketCount = view.getUint32(pos, true);
        const bucket = (i: number) => view.getUint32(pos + 4 + i * 4, true);
        const name = (b: number) => {
            if (b === rootDirectory) {
                return '';
            }
            let o = bucket(b);
            let s = '';
            while (pool[o] !== 0) {
                s += String.fromCharCode(pool[o++]);
            }
            return s;
        };
        void bucketCount;
        for (let i = 0; i < count; i++) {
            const r = 8 + i * 20;
            const offset = view.getUint32(r, true);
            const file = name(view.getUint32(r + 4, true));
            const dir = name(view.getUint32(r + 8, true));
            const size = view.getUint32(r + 12, true);
            this.files.set(
                (dir ? `${dir}/${file}` : file).toLowerCase(),
                data.subarray(offset, offset + size),
            );
        }
    }

    public has(path: string): boolean {
        return this.files.has(path.toLowerCase()) || (this.fallback?.has(path) ?? false);
    }

    public read(path: string): Uint8Array {
        const f = this.files.get(path.toLowerCase());
        if (f === undefined) {
            if (this.fallback !== null) {
                return this.fallback.read(path);
            }
            throw new Error(`missing ${path}`);
        }
        return f;
    }

    public readData(path: string): DataArray {
        if (!this.files.has(path.toLowerCase()) && this.fallback !== null) {
            return this.fallback.readData(path);
        }
        const d = this.read(path);
        return parseDataArray(slice(this.encrypted ? decryptData(d) : d));
    }
}

const cryptTableSize = 256;
const cryptWrap = 249;
const cryptLag = 103;
const cryptMultiplier = 0x41c64e6d;
const cryptIncrement = 12345;
const cryptHighMask = 0x7fff0000;
const cryptSeedBytes = 4;

function decryptData(d: Uint8Array): Uint8Array {
    let v = new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(0, true);
    const table = new Uint32Array(cryptTableSize);
    for (let i = 0; i < cryptTableSize; i++) {
        v = (Math.imul(v, cryptMultiplier) + cryptIncrement) >>> 0;
        const high = v >>> 16;
        v = (Math.imul(v, cryptMultiplier) + cryptIncrement) >>> 0;
        table[i] = (high | (v & cryptHighMask)) >>> 0;
    }
    const out = d.slice(cryptSeedBytes);
    let index = 0;
    let lag = cryptLag;
    for (let i = 0; i < out.length; i++) {
        const x = table[index] ^ table[lag];
        table[index] = x;
        index = index + 1 >= cryptWrap ? 0 : index + 1;
        lag = lag + 1 >= cryptWrap ? 0 : lag + 1;
        out[i] ^= x & 0xff;
    }
    return out;
}

function parseTextData(src: string): DataArray {
    const stack: DataArray[] = [[]];
    for (const t of src.match(/\[[^\]]*\]|\{[^}]*\}|\(|\)|'[^']*'|"[^"]*"|[^\s()]+/g) ?? []) {
        if (t[0] === '[' || t[0] === '{') {
            continue;
        }
        if (t === '(') {
            const a: DataArray = [];
            stack[stack.length - 1].push(a);
            stack.push(a);
        } else if (t === ')') {
            stack.pop();
        } else if (t[0] === "'" || t[0] === '"') {
            stack[stack.length - 1].push(t.slice(1, -1));
        } else {
            const n = Number(t);
            stack[stack.length - 1].push(Number.isNaN(n) ? t : n);
        }
    }
    return stack[0];
}

function textEntry(src: string, key: string): { entry: DataArray; before: string[] } | null {
    const lines = src.split('\n');
    const at = lines.findIndex((l) => l.trim() === `'${key}'`);
    if (at < 1) {
        return null;
    }
    const indent = lines[at].length - lines[at].trimStart().length;
    let start = at;
    while (start > 0 && lines[start].trim() !== '(') {
        start--;
    }
    let depth = 0;
    let end = at;
    for (let i = start; i < lines.length; i++) {
        for (const c of lines[i].replace(/'[^']*'|"[^"]*"/g, '')) {
            depth += c === '(' ? 1 : c === ')' ? -1 : 0;
        }
        if (depth === 0) {
            end = i;
            break;
        }
    }
    const before: string[] = [];
    for (let i = start - 1; i >= 0; i--) {
        const l = lines[i];
        const lead = l.length - l.trimStart().length;
        if (lead < indent - 1 && /^\s*'/.test(l)) {
            break;
        }
        if (lead === indent && /^\s*'[^']*'$/.test(l)) {
            before.unshift(l.trim().slice(1, -1));
        }
    }
    return { entry: parseTextData(lines.slice(start, end + 1).join('\n'))[0] as DataArray, before };
}

function addExtraSong(config: DataArray, src: string, key: string): void {
    const found = textEntry(src, key);
    const songs = findPath(config, 'db', 'songs');
    if (found === null || songs === null) {
        return;
    }
    for (const group of songs.slice(1)) {
        if (!Array.isArray(group)) {
            continue;
        }
        const names = group.map((e) => (Array.isArray(e) ? e[0] : null));
        const last = Math.max(...found.before.map((b) => names.indexOf(b)));
        if (last < 0) {
            continue;
        }
        group.splice(last + 1, 0, found.entry);
        return;
    }
}

const written = new Set<string>();

function write(path: string, data: Uint8Array | string): void {
    written.add(path);
    const full = join(outRoot, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, data);
}

/**
 * Lowercases a path, turns backslashes into slashes, and resolves its `.` and `..` components.
 *
 * @param path Path with either slash style.
 * @returns Relative path without a leading or trailing slash.
 */
export function normalizePath(path: string): string {
    const out: string[] = [];
    for (const c of path.replace(/\\/g, '/').toLowerCase().split('/')) {
        if (c === '..') {
            out.pop();
        } else if (c !== '.' && c !== '') {
            out.push(c);
        }
    }
    return out.join('/');
}

/**
 * Finds the compressed file of a texture's bitmap.
 *
 * @param loadDir Directory of the file that loads the texture.
 * @param file Bitmap path relative to `loadDir`.
 * @returns Normalised path of the gzipped bitmap in the `gen` directory beside it.
 */
export function bitmapPath(loadDir: string, file: string): string {
    const p = normalizePath(`${loadDir}/${file}`);
    const slash = p.lastIndexOf('/');
    return `${p.slice(0, slash + 1)}gen/${p.slice(slash + 1)}.gz`;
}

function slice(d: Uint8Array): ArrayBufferSlice {
    return new ArrayBufferSlice(d.buffer as ArrayBuffer, d.byteOffset, d.byteLength);
}

function decodeRnd(d: Uint8Array): Uint8Array {
    const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
    const magic = view.getUint32(0, true);
    if (magic !== 0xccbedeaf && magic !== 0xcabedeaf) {
        return d;
    }
    const headerSize = view.getInt32(4, true);
    const blockCount = view.getInt32(8, true);
    const blocks: Uint8Array[] = [];
    let pos = headerSize;
    for (let i = 0; i < blockCount; i++) {
        const size = view.getInt32(16 + i * 4, true);
        const block = d.subarray(pos, pos + size);
        blocks.push(magic === 0xccbedeaf ? gunzipSync(block) : block);
        pos += size;
    }
    return Buffer.concat(blocks);
}

const missing = new Set<string>();

const media = new Set<string>();

function copyMedia(ark: Ark, path: string): void {
    if (copy(ark, path)) {
        media.add(normalizePath(path));
    }
}

function copy(ark: Ark, path: string): boolean {
    const p = normalizePath(path);
    if (!ark.has(p)) {
        missing.add(p);
        return false;
    }
    if (!written.has(p)) {
        write(p, ark.read(p));
    }
    return true;
}

const recordMarker = 0xdeaddead;
const firstLengthStringVersion = 7;
const firstFlagVersion = 1;
const lastFlagVersion = 7;
const firstTexturePathVersion = 9;
const chunkMagic = 0xccbedeaf;
const chunkHeaderSize = 0xd8;
const chunkMaxBlocks = 50;
const chunkMinBlockSize = 0x20000;
const chunkBlockCountOffset = 8;
const chunkMaxBlockOffset = 12;
const chunkSizesOffset = 16;
const strippedStats = { before: 0, after: 0, dropped: new Map<string, number>() };

function readStr(view: DataView, d: Uint8Array, pos: number, text: boolean): [string, number] {
    let s = '';
    if (text) {
        while (d[pos] !== 0) {
            s += String.fromCharCode(d[pos++]);
        }
        return [s, pos + 1];
    }
    const n = view.getInt32(pos, true);
    for (let i = 0; i < n; i++) {
        s += String.fromCharCode(d[pos + 4 + i]);
    }
    return [s, pos + 4 + n];
}

function markerAfter(view: DataView, from: number): number {
    for (let p = from; p + 4 <= view.byteLength; p++) {
        if (view.getUint32(p, true) === recordMarker) {
            return p + 4;
        }
    }
    return view.byteLength;
}

function chunkStream(d: Uint8Array): Uint8Array {
    const blockSize = Math.max(chunkMinBlockSize, Math.ceil(d.length / chunkMaxBlocks));
    const blocks: Uint8Array[] = [];
    for (let o = 0; o < d.length; o += blockSize) {
        blocks.push(gzipSync(d.subarray(o, Math.min(o + blockSize, d.length)), { level: 9 }));
    }
    const header = new Uint8Array(chunkHeaderSize);
    const view = new DataView(header.buffer);
    view.setUint32(0, chunkMagic, true);
    view.setInt32(4, chunkHeaderSize, true);
    view.setInt32(chunkBlockCountOffset, blocks.length, true);
    view.setInt32(chunkMaxBlockOffset, blockSize, true);
    blocks.forEach((b, i) => view.setInt32(chunkSizesOffset + i * 4, b.length, true));
    return Buffer.concat([header, ...blocks]);
}

function objectsJson(m: Manager): string {
    return JSON.stringify(m.order, (_k, v) =>
        ArrayBuffer.isView(v) ? Array.from(v as Float32Array) : v,
    );
}

function stripRnd(raw: Uint8Array, loadDir: string): Uint8Array {
    const d = decodeRnd(raw);
    const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
    const version = view.getInt32(0, true);
    const count = view.getInt32(4, true);
    const text = version < firstLengthStringVersion;
    const original = new Manager();
    original.readAmp(slice(d), loadDir);
    let pos = 8;
    const entries: { className: string; name: string; table: Uint8Array }[] = [];
    for (let i = 0; i < count; i++) {
        const start = pos;
        const [className, a] = readStr(view, d, pos, text);
        const [name, b] = readStr(view, d, a, text);
        pos = b + (version >= firstFlagVersion && version <= lastFlagVersion ? 1 : 0);
        entries.push({ className, name, table: d.subarray(start, pos) });
    }
    const resourceCount = view.getInt32(pos, true);
    pos += 4;
    if (version >= firstTexturePathVersion) {
        for (let i = 0; i < resourceCount; i++) {
            pos = readStr(view, d, pos, text)[1];
        }
    }
    const kept: Uint8Array[] = [];
    const table: Uint8Array[] = [];
    for (const e of entries) {
        const end = markerAfter(view, pos);
        const read = original.objects.get(e.name);
        if (read !== undefined && original.loadDirs.has(e.name)) {
            table.push(e.table);
            kept.push(d.subarray(pos, end));
        } else {
            strippedStats.dropped.set(
                e.className,
                (strippedStats.dropped.get(e.className) ?? 0) + end - pos,
            );
        }
        pos = end;
    }
    const head = new Uint8Array(8);
    new DataView(head.buffer).setInt32(0, version, true);
    new DataView(head.buffer).setInt32(4, table.length, true);
    const out = Buffer.concat([head, ...table, new Uint8Array(4), ...kept]);
    const check = new Manager();
    check.readAmp(slice(out), loadDir);
    if (
        check.inexactAmp.length > original.inexactAmp.length ||
        objectsJson(check) !== objectsJson(original)
    ) {
        return raw;
    }
    const packed = chunkStream(out);
    return packed.length < raw.length ? packed : raw;
}

function copyScene(ark: Ark, rndPath: string): void {
    const p = normalizePath(rndPath);
    if (written.has(p) || !copy(ark, p)) {
        return;
    }
    const loadDir = p.slice(0, p.lastIndexOf('/'));
    const stripped = stripRnd(ark.read(p), loadDir);
    strippedStats.before += ark.read(p).length;
    strippedStats.after += stripped.length;
    write(p, stripped);
    const m = new Manager();
    m.readAmp(slice(decodeRnd(ark.read(p))), loadDir);
    for (const o of m.order) {
        if (o.className === 'Tex' && o.bitmap !== '') {
            copyMedia(ark, bitmapPath(loadDir, o.bitmap));
        } else if (o.className === 'Movie' && o.file !== '') {
            copyMedia(ark, `${loadDir}/${o.file}`);
        }
    }
}

function stringsOf(o: unknown, out: Set<string>): void {
    if (typeof o === 'string') {
        out.add(o);
    } else if (Array.isArray(o)) {
        o.forEach((x) => stringsOf(x, out));
    } else if (o !== null && typeof o === 'object' && !ArrayBuffer.isView(o)) {
        Object.values(o).forEach((x) => stringsOf(x, out));
    }
}

/**
 * Collects the bitmaps and movies a scene draws after loading the files in order. Shadowed objects
 * and unreferenced textures do not add media.
 *
 * @param files Scene files in load order, each with the objects that replace earlier
 * definitions. Files not written are skipped.
 * @param out Receives the media paths.
 */
function mediaUsed(files: { path: string; forceMerge: string[] }[], out: Set<string>): void {
    const m = new Manager();
    for (const f of files) {
        if (written.has(f.path)) {
            m.readAmp(
                slice(decodeRnd(readFileSync(join(outRoot, f.path)))),
                f.path.slice(0, f.path.lastIndexOf('/')),
                new Set(f.forceMerge),
            );
        }
    }
    const refs = new Set<string>();
    for (const o of m.objects.values()) {
        if (o.className !== 'Tex') {
            stringsOf(o, refs);
        }
    }
    for (const o of m.objects.values()) {
        const dir = m.loadDirs.get(o.name) ?? '';
        if (o.className === 'Tex' && o.bitmap !== '' && refs.has(o.name)) {
            out.add(bitmapPath(dir, o.bitmap));
        } else if (o.className === 'Movie' && o.file !== '') {
            out.add(normalizePath(`${dir}/${o.file}`));
        }
    }
}

function midiTrackName(chunk: Uint8Array): string {
    for (let i = 8; i + 3 < chunk.length && i < 64; i++) {
        if (chunk[i] === 0xff && chunk[i + 1] === 0x03) {
            return String.fromCharCode(...chunk.subarray(i + 3, i + 3 + chunk[i + 2]));
        }
    }
    return '';
}

const keptMidiTrack = /^T\d+ (CATCH|PITCH|AXE_CONTOUR|SCRATCH1):/;
const pitchTrack = /^T\d+ PITCH:/;
const remixPatternFile = 'remix_pattern_1';

function hasPitchTrack(data: Uint8Array): boolean {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let pos = 8 + view.getUint32(4, false);
    while (pos + 8 <= data.length) {
        const len = view.getUint32(pos + 4, false);
        if (pitchTrack.test(midiTrackName(data.subarray(pos, pos + 8 + len)).toUpperCase())) {
            return true;
        }
        pos += 8 + len;
    }
    return false;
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
        const name = midiTrackName(chunk).toUpperCase();
        if (index === 0 || keptMidiTrack.test(name) || name === 'WORLD') {
            chunks.push(chunk);
        }
        pos += 8 + len;
        index++;
    }
    const header = data.slice(0, headerLen);
    new DataView(header.buffer).setUint16(10, chunks.length, false);
    return Buffer.concat([header, ...chunks]);
}

function strings(a: DataArray | null): string[] {
    return (a ?? []).slice(1).filter((x): x is string => typeof x === 'string');
}

const freqsDir = 'freqmaker/';
const partRightArm = 1;
const partTorso = 3;
const partInstrument = 7;

function copyFreqs(ark: Ark, config: DataArray): object {
    const avatar = findPath(config, 'db', 'avatar')!;
    const metagame = findArray(config, 'metagame')!;
    const messages = parseDataArray(slice(ark.read('gen/english_messages.txt.bin')));
    copyScene(ark, findSymbol(avatar, 'base_rnd')!);
    const parts = findArray(avatar, 'parts')!;
    const part = (n: number) => parts.find((p) => Array.isArray(p) && p[0] === n) as DataArray;
    copyScene(ark, findSymbol(part(partInstrument), 'rnd_dir')!);
    const prefabs: object[] = [];
    for (const [group, locked] of [
        ['prefabs', false],
        ['locked_prefabs', true],
    ] as const) {
        for (const p of (findArray(metagame, group) ?? []).slice(1)) {
            if (!Array.isArray(p) || typeof p[0] !== 'string') {
                continue;
            }
            const settings = p.slice(1) as DataArray;
            for (const s of settings) {
                if (
                    !Array.isArray(s) ||
                    typeof s[0] !== 'number' ||
                    s[0] === partRightArm ||
                    s[0] === partInstrument
                ) {
                    continue;
                }
                const pc = part(s[0]);
                const dir = findSymbol(pc, 'rnd_dir')!;
                const type = findArray(findArray(pc, 'types')!, findSymbol(s, 'type')!)!;
                for (const f of [type[1], type[2]]) {
                    if (typeof f === 'string' && f !== '') {
                        copyScene(ark, `${dir}/${f}.rnd`);
                    }
                }
                const emblem = findSymbol(s, 'emblem');
                if (s[0] === partTorso && emblem !== null) {
                    const ec = findArray(pc, 'emblem')!;
                    const emblemFile = findSymbol(findArray(ec, 'types')!, emblem);
                    copyScene(ark, `${findSymbol(ec, 'rnd_dir')}/${emblemFile}.rnd`);
                }
            }
            prefabs.push({ key: p[0], name: findSymbol(messages, p[0]) ?? p[0], locked, settings });
        }
    }
    return { avatar, prefabs };
}

const extraSongs = ['POD_DEMO'];
const extraSongTable = 'gen/pod_english_songs.txt.bin';
const localeTables = [
    'gen/english_screens.txt.bin',
    'gen/english_messages.txt.bin',
    'gen/english_songs.txt.bin',
];
const metaTokens = [
    'default_ACTION',
    'skill_easy',
    'skill_norm',
    'skill_exp',
    'skill_insane',
    'mode_game',
    'mode_remix',
    'mode_duel',
    'mode_tutorial',
    'locked_label',
    'unlocked_label',
    'beat_label',
    'program_label',
    'programs_label',
    'info_label',
    'locked_boss_bio',
    'locked_bonus_bio',
    'GENRE_BPM',
    'training_select_TITLE',
];
const songTextSuffixes = ['ARTIST', 'ARTIST_SHORT', 'BIO', 'GENRE', 'WWW'];

function metaSongs(config: DataArray): {
    name: string;
    songs: { key: string; type: number; skill: number; game: boolean; bpm: number }[];
}[] {
    return (findPath(config, 'db', 'songs') ?? [])
        .slice(1)
        .filter(Array.isArray)
        .map((arena) => ({
            name: arena[0] as string,
            songs: (arena as DataArray)
                .slice(1)
                .filter(Array.isArray)
                .map((s) => ({
                    key: s[0] as string,
                    type: findNumber(s as DataArray, 'type') ?? 0,
                    skill: findNumber(s as DataArray, 'skill') ?? 0,
                    game: (findNumber(s as DataArray, 'not_game') ?? 0) === 0,
                    bpm: findNumber(s as DataArray, 'bpm') ?? 0,
                })),
        }));
}

function copyMeta(ark: Ark, config: DataArray, extraText: DataArray): object {
    const metagame = findArray(config, 'metagame')!;
    const prefix = findSymbol(metagame, 'arena_prefix')!;
    const triggerFile = normalizePath(findSymbol(metagame, 'trigger_file')!);
    const triggerDirEnd = triggerFile.lastIndexOf('/') + 1;
    const triggerBase = triggerFile.slice(triggerDirEnd);
    const triggers = `${triggerFile.slice(0, triggerDirEnd)}gen/${triggerBase}.bin`;
    copy(ark, triggers);
    const uiConfig = findArray(config, 'ui')!;
    const ui = parseDataArray(slice(ark.read('metagame/gen/meta.ui.bin'))).filter(
        Array.isArray,
    ) as DataArray[];
    const typed = (kind: string) =>
        ui.filter(
            (e) => typeof e[0] === 'string' && e[0].includes(kind) && typeof e[1] === 'string',
        );
    const screens = typed('screen').filter((e) => metaPathScreens.includes(e[1] as string));
    const panelNames = new Set(screens.flatMap((s) => strings(findArray(s, 'panels'))));
    const panels = typed('panel').filter((e) => panelNames.has(e[1] as string));
    const styles = typed('style');
    const files = [
        ...strings(findArray(uiConfig, 'shared_rnd_files')).map(normalizePath),
        normalizePath(`metagame/arena/${prefix}.rnd`),
        ...[...panelNames].map((p) => normalizePath(`metagame/${p}.rnd`)),
    ];
    for (const f of files) {
        copyScene(ark, f);
    }
    const texts: { [panel: string]: string[] } = {};
    for (const p of panelNames) {
        const m = new Manager();
        m.readAmp(slice(decodeRnd(ark.read(`metagame/${p}.rnd`))), 'metagame');
        texts[p] = m.order.filter((o) => o.className === 'Text').map((o) => o.name);
    }

    const arenas = metaSongs(config);
    const songKeys = arenas.flatMap((a) => a.songs.map((s) => s.key));
    const prefixes = [...panelNames, ...screens.map((s) => s[1] as string)].map((n) => `${n}_`);
    const wanted = (k: string) =>
        metaTokens.includes(k) ||
        arenas.some((a) => a.name === k) ||
        prefixes.some((p) => k.startsWith(p)) ||
        songKeys.some((s) => songTextSuffixes.some((x) => k === `${s}_${x}`));
    const text: { [token: string]: string } = {};
    for (const table of [...localeTables.map((t) => ark.readData(t)), extraText]) {
        for (const e of table) {
            if (
                Array.isArray(e) &&
                typeof e[0] === 'string' &&
                typeof e[1] === 'string' &&
                wanted(e[0])
            ) {
                text[e[0]] = e[1];
            }
        }
    }

    const bands: { [song: string]: string } = {};
    for (const song of arenas.flatMap((a) => a.songs)) {
        const dir = song.key.toLowerCase();
        const path = `songs/${dir}/gen/${dir}_band.bmp.gz`;
        if (copy(ark, path)) {
            bands[song.key] = path;
        }
    }

    return {
        prefix,
        triggers,
        files,
        ui: {
            styles,
            screens,
            panels,
            texts,
            text,
            arenas,
            bands,
            enterExit: findArray(uiConfig, 'panel_enter_exit'),
            freqScreen: findArray(metagame, 'freq_screen'),
            freqPanel: findArray(metagame, 'freq_panel'),
            helpFonts: findArray(metagame, 'help_fonts'),
            helpOffset: findNumber(metagame, 'help_offset') ?? 0,
            arenaScores: findPath(config, 'db', 'arena_scores'),
        },
    };
}

const hudTokens = [
    'MULTIPLIER_FORMAT',
    'ENERGY_BONUS',
    'STAGE_COMPLETED',
    'DRUM_LABEL',
    'BASS_LABEL',
    'SYNTH_LABEL',
    'GUITAR_LABEL',
    'VOCAL_LABEL',
    'FX_LABEL',
    'AUTOCATCHER_LABEL',
    'MULTIPLIER_LABEL',
    'SLOWDOWN_LABEL',
    'FREESTYLE_LABEL',
    'BUMPER_LABEL',
    'CRIPPLER_LABEL',
    'AUTOCATCHER',
    'MULTIPLIER',
    'SLOWDOWN',
    'FREESTYLE_START',
];

function hudInfo(ark: Ark, config: DataArray): object {
    const text: { [token: string]: string } = {};
    for (const table of localeTables.map((t) => ark.readData(t))) {
        for (const e of table) {
            if (
                Array.isArray(e) &&
                typeof e[0] === 'string' &&
                typeof e[1] === 'string' &&
                hudTokens.includes(e[0])
            ) {
                text[e[0]] = e[1];
            }
        }
    }
    return { game: findArray(config, 'game'), text };
}

function leadingScriptFlag(song: DataArray, command: string): boolean {
    let on = false;
    for (const step of (findArray(song, 'script') ?? []).slice(1)) {
        if (!Array.isArray(step) || typeof step[0] !== 'string' || step[0].startsWith('wait_')) {
            break;
        }
        if (step[0] === command) {
            on = step[1] !== 0;
        }
    }
    return on;
}

function memcardInfo(ark: Ark, config: DataArray): object {
    const mc = findPath(config, 'metagame', 'mc')!;
    const icon = `mc/${findSymbol(mc, 'icon_file')!}`.toLowerCase();
    write(icon, ark.read(icon));
    const rows = (key: string) =>
        (findArray(mc, key) ?? []).slice(1).map((r) => (r as DataArray).slice());
    return {
        icon,
        transparency: findNumber(mc, 'icon_bg_transparency') ?? 0,
        bgColors: rows('icon_bg_colors'),
        lightDirs: rows('icon_lit_dirs'),
        lightColors: rows('icon_lit_colors'),
        ambient: findNumbers(mc, 'icon_ambient'),
    };
}

function main(): void {
    const [arkPath, extraArkPath, extraConfigPath] = process.argv.slice(2);
    if (arkPath === undefined) {
        throw new Error(
            'usage: build:Amplitude <GEN/MAIN.ARK> ' +
                '[<P.O.D. demo GEN/MAIN.ARK> <Space Edition gen/freq2_config.dta>]',
        );
    }
    const ark = new Ark(arkPath);
    rmSync(outRoot, { recursive: true, force: true });
    const config = ark.readData('gen/freq2_config.txt.bin');
    let extraText: DataArray = [];
    if (extraArkPath !== undefined && extraConfigPath !== undefined) {
        ark.fallback = new Ark(extraArkPath, true);
        const src = readFileSync(extraConfigPath, 'utf8');
        for (const key of extraSongs) {
            addExtraSong(config, src, key);
        }
        extraText = ark.fallback
            .readData(extraSongTable)
            .filter(
                (e) => Array.isArray(e) && extraSongs.some((k) => String(e[0]).startsWith(`${k}_`)),
            );
    }
    const gfx = findArray(config, 'gfx')!;
    const db = findPath(config, 'db', 'songs')!;
    const englishSongs = [
        ...(ark.has('gen/english_songs.txt.bin') ? ark.readData('gen/english_songs.txt.bin') : []),
        ...extraText,
    ];

    const load = findArray(gfx, 'load')!;
    const common: { path: string; mergeAll: boolean; forceMerge: string[] }[] = [];
    for (const e of load.slice(1)) {
        if (!Array.isArray(e) || typeof e[0] !== 'string' || !e[0].toLowerCase().endsWith('.rnd')) {
            continue;
        }
        const path = normalizePath(e[0]);
        const sub = e.slice(1) as DataArray;
        if (findArray(sub, 'rule_set') !== null || findArray(sub, 'comm') !== null) {
            continue;
        }
        common.push({
            path,
            mergeAll: findArray(sub, 'merge_all') !== null,
            forceMerge: strings(findArray(sub, 'force_merge')),
        });
        copyScene(ark, path);
    }
    const arenaForceMerge = strings(findPath(load, 'arena', 'force_merge'));
    copy(ark, 'tunnel/gen/triggers.txt.bin');

    const arenaPaths: {
        name: string;
        rnd: string;
        triggers: string;
        length: number;
        pathLength: number;
        path: number;
    }[] = [];
    for (const e of (findArray(gfx, 'arena_paths') ?? []).slice(1)) {
        if (!Array.isArray(e) || typeof e[0] !== 'string') {
            continue;
        }
        const rnd = typeof e[1] === 'string' ? normalizePath(e[1]) : '';
        let triggers = typeof e[2] === 'string' ? normalizePath(e[2]) : '';
        if (rnd !== '') {
            copyScene(ark, rnd);
        }
        if (triggers !== '') {
            const dir = triggers.slice(0, triggers.lastIndexOf('/') + 1);
            const base = triggers.slice(triggers.lastIndexOf('/') + 1);
            triggers = `${dir}gen/${base}.bin`;
            if (!copy(ark, triggers)) {
                triggers = '';
            }
        }
        arenaPaths.push({
            name: e[0],
            rnd,
            triggers,
            length: findNumber(e as DataArray, 'length') ?? 0,
            pathLength: findNumber(e as DataArray, 'path_length') ?? 0,
            path: findNumber(e as DataArray, 'path') ?? 0,
        });
    }

    const songs: object[] = [];
    const visit = (a: DataArray) => {
        for (const e of a.slice(1)) {
            if (!Array.isArray(e) || typeof e[0] !== 'string') {
                continue;
            }
            const midi = findSymbol(e as DataArray, 'midi_file');
            if (midi === null) {
                visit(e as DataArray);
                continue;
            }
            const key = e[0];
            const dir = key.toLowerCase();
            const songDir = ark.has(`songs/${dir}/${midi}`)
                ? `songs/${dir}`
                : `songs/${midi.replace(/_g\.mid$/i, '').toLowerCase()}`;
            if (!ark.has(`${songDir}/${midi}`)) {
                missing.add(`${songDir}/${midi}`);
                continue;
            }
            const midiPath = `${songDir}/${midi}`.toLowerCase();
            write(midiPath, stripMidi(ark.read(midiPath)));
            const remix =
                hasPitchTrack(ark.read(midiPath)) && copy(ark, `${songDir}/${remixPatternFile}`);
            const bars = (k: string) => (remix ? `remix_${k}` : k);
            if (ark.has(`${songDir}/movie.rnd`)) {
                copyScene(ark, `${songDir}/movie.rnd`);
            }
            const text = (suffix: string) => findSymbol(englishSongs, `${key}_${suffix}`);
            songs.push({
                key,
                dir: songDir,
                midi: midiPath,
                title: text('TITLE') ?? key,
                artist: text('ARTIST_SHORT') ?? text('ARTIST') ?? '',
                arenaPath: findSymbol(e as DataArray, 'arena_path') ?? '',
                bpm: findNumber(e as DataArray, 'bpm') ?? 120,
                songBars: findNumber(e as DataArray, bars('song_bars')) ?? 0,
                introBars: findNumber(e as DataArray, 'intro_bars') ?? 0,
                tunnelScale: findNumber(e as DataArray, 'tunnel_scale') ?? 1,
                sectionStartBars: findNumbers(e as DataArray, bars('section_start_bars')),
                enableOrder: (findArray(e as DataArray, 'enable_order') ?? [])
                    .slice(1)
                    .filter(Array.isArray),
                type: findNumber(e as DataArray, 'type') ?? 0,
                remixPattern: remix ? `${songDir}/${remixPatternFile}` : '',
                noSeeker: leadingScriptFlag(e as DataArray, 'set_no_seeker'),
            });
        }
    };
    visit(db);
    const freqs = copyFreqs(ark, config);
    const meta = copyMeta(ark, config, extraText);
    const hud = hudInfo(ark, config);
    const memcard = memcardInfo(ark, config);
    for (const v of (findArray(gfx, 'vortices') ?? []).slice(1)) {
        if (Array.isArray(v) && ark.has(normalizePath(findSymbol(v as DataArray, 'rnd') ?? ''))) {
            copyScene(ark, findSymbol(v as DataArray, 'rnd')!);
        }
    }

    const used = new Set<string>();
    const commonFiles = common.map((c) => ({ path: c.path, forceMerge: c.forceMerge }));
    const songMovies = (songs as { dir: string }[])
        .map((s) => `${s.dir}/movie.rnd`)
        .filter((p) => written.has(p));
    for (const a of arenaPaths) {
        for (const movie of songMovies.length > 0 ? songMovies : ['']) {
            mediaUsed(
                [
                    ...commonFiles,
                    { path: movie, forceMerge: [] },
                    { path: a.rnd, forceMerge: arenaForceMerge },
                ],
                used,
            );
        }
    }
    for (const c of commonFiles) {
        mediaUsed([c], used);
    }
    mediaUsed(
        (meta as { files: string[] }).files.map((path) => ({ path, forceMerge: [] })),
        used,
    );
    for (const v of (findArray(gfx, 'vortices') ?? []).slice(1)) {
        if (Array.isArray(v)) {
            mediaUsed(
                [{ path: normalizePath(findSymbol(v as DataArray, 'rnd') ?? ''), forceMerge: [] }],
                used,
            );
        }
    }
    for (const p of Object.values(
        (meta as { ui: { bands: { [song: string]: string } } }).ui.bands,
    )) {
        used.add(p);
    }
    let removed = 0;
    for (const p of media) {
        if (p.startsWith(freqsDir) || used.has(p)) {
            continue;
        }
        removed += statSync(join(outRoot, p)).size;
        rmSync(join(outRoot, p));
        written.delete(p);
    }
    console.log(`unused bitmaps and movies removed: ${removed} bytes`);
    const files = [...written].sort();
    write(
        'manifest.json',
        JSON.stringify(
            { arenaForceMerge, arenaPaths, common, files, freqs, gfx, hud, memcard, meta, songs },
            null,
            1,
        ) + '\n',
    );
    console.log(
        `songs ${songs.length}, arena paths ${arenaPaths.length}, ` +
            `files ${files.length}, missing ${missing.size}`,
    );
    console.log(
        `rnd ${strippedStats.before} -> ${strippedStats.after} bytes; dropped`,
        Object.fromEntries(strippedStats.dropped),
    );
    for (const m of [...missing].sort()) {
        console.log(`  missing ${m}`);
    }
    const oldRoot = `${finalRoot}.old`;
    rmSync(oldRoot, { recursive: true, force: true });
    if (existsSync(finalRoot)) {
        renameSync(finalRoot, oldRoot);
    }
    renameSync(outRoot, finalRoot);
    rmSync(oldRoot, { recursive: true, force: true });
}

main();
