import ArrayBufferSlice from '../ArrayBufferSlice.js';

/** MIDI ticks per quarter note. */
export const ticksPerBeat = 480;
/** MIDI ticks per 4/4 bar. */
export const ticksPerBar = 1920;

/** FreQuency difficulty levels. */
export const enum Difficulty {
    /** Easy. */
    Easy = 0,
    /** Normal. */
    Normal = 1,
    /** Expert. */
    Expert = 2,
}
/** The number of difficulty levels. */
export const difficultyCount = 3;

/** The instrument of a gem track. */
export const enum Instrument {
    /** Drums. */
    Drums = 0,
    /** Bass. */
    Bass = 1,
    /** Synth. */
    Synth = 2,
    /** Guitar. */
    Guitar = 3,
    /** Vocals. */
    Vocal = 4,
    /** Effects. */
    Fx = 5,
}

const instrumentLetters: { [k: string]: Instrument } = {
    d: Instrument.Drums,
    b: Instrument.Bass,
    s: Instrument.Synth,
    g: Instrument.Guitar,
    v: Instrument.Vocal,
    f: Instrument.Fx,
};

const notesPerOctave = 12;
const firstGemOctave = 5;
const gemForPitchClass: { [k: number]: number } = { 0: 0, 4: 1, 7: 2 };
const defaultMicrosecondsPerBeat = 500000;

/** One gem. */
export interface Gem {
    /** The MIDI tick. */
    tick: number;
    /** The position across the track, 0 to 2. */
    gem: number;
    /** The length of the phrase the gem plays, in ticks. */
    length: number;
}

/** The gems of one score track. */
export interface GemTrack {
    /** The score track number, counted from 0. */
    scoreTrack: number;
    /** The instrument. */
    instrument: Instrument;
    /** The track's display name. */
    displayName: string;
    /** The gems of each difficulty, indexed by `Difficulty`. */
    spans: Gem[][];
}

/** A song's note data. */
export interface Song {
    /** The tempo in microseconds per quarter note, 500000 when the file sets none. */
    microsecondsPerBeat: number;
    /** Gem tracks. */
    tracks: GemTrack[];
}

interface MidiTrack {
    name: string;
    notes: { tick: number; note: number; length: number }[];
    tempo: number | null;
}

function readVarLen(d: Uint8Array, p: { pos: number }): number {
    let v = 0;
    for (;;) {
        const b = d[p.pos++];
        v = (v << 7) | (b & 0x7f);
        if (!(b & 0x80)) {
            return v;
        }
    }
}

function parseTrack(d: Uint8Array, start: number, end: number): MidiTrack {
    const p = { pos: start };
    const track: MidiTrack = { name: '', notes: [], tempo: null };
    const open = new Map<number, number>();
    let tick = 0;
    let status = 0;
    while (p.pos < end) {
        tick += readVarLen(d, p);
        let b = d[p.pos];
        if (b & 0x80) {
            status = b;
            p.pos++;
        } else {
            b = status;
        }
        if (status === 0xff) {
            const type = d[p.pos++];
            const len = readVarLen(d, p);
            if (type === 0x03 && track.name === '') {
                track.name = String.fromCharCode(...d.subarray(p.pos, p.pos + len));
            } else if (type === 0x51) {
                track.tempo = (d[p.pos] << 16) | (d[p.pos + 1] << 8) | d[p.pos + 2];
            }
            p.pos += len;
            if (type === 0x2f) {
                break;
            }
        } else if (status === 0xf0 || status === 0xf7) {
            p.pos += readVarLen(d, p);
        } else {
            const kind = status & 0xf0;
            const a = d[p.pos++];
            const twoBytes = kind !== 0xc0 && kind !== 0xd0;
            const v = twoBytes ? d[p.pos++] : 0;
            const key = ((status & 0x0f) << 8) | a;
            if (kind === 0x90 && v > 0) {
                open.set(key, tick);
            } else if (kind === 0x80 || (kind === 0x90 && v === 0)) {
                const on = open.get(key);
                if (on !== undefined) {
                    track.notes.push({ tick: on, note: a, length: tick - on });
                    open.delete(key);
                }
            }
        }
    }
    track.notes.sort((x, y) => x.tick - y.tick);
    return track;
}

/**
 * Reads a FreQuency song MIDI file.
 *
 * @param buffer Contents of the standard MIDI file.
 * @returns Gem tracks and tempo of the song.
 */
export function parseSong(buffer: ArrayBufferSlice): Song {
    const d = buffer.createTypedArray(Uint8Array);
    const view = buffer.createDataView();
    let pos = 8 + view.getUint32(4, false);
    const tracks: MidiTrack[] = [];
    while (pos + 8 <= d.length) {
        const len = view.getUint32(pos + 4, false);
        if (view.getUint32(pos, false) === 0x4d54726b) {
            tracks.push(parseTrack(d, pos + 8, pos + 8 + len));
        }
        pos += 8 + len;
    }

    const microsecondsPerBeat =
        tracks.length > 0 && tracks[0].tempo !== null
            ? tracks[0].tempo
            : defaultMicrosecondsPerBeat;

    const gemTracks: GemTrack[] = [];
    for (let i = 1; i < tracks.length; i++) {
        const name = tracks[i].name;
        const lower = name.toLowerCase();
        if (lower[0] !== 't' || lower[4] !== ':') {
            continue;
        }
        const instrument = instrumentLetters[lower[3]];
        const scoreTrack = parseInt(lower.slice(1), 10) - 1;
        if (instrument === undefined || !(scoreTrack >= 0)) {
            continue;
        }
        const spans: Gem[][] = [[], [], []];
        for (const n of tracks[i].notes) {
            const difficulty = Math.floor(n.note / notesPerOctave) - firstGemOctave;
            const gem = gemForPitchClass[n.note % notesPerOctave];
            if (difficulty < 0 || difficulty >= difficultyCount || gem === undefined) {
                continue;
            }
            const list = spans[difficulty];
            if (list.length > 0 && !(list[list.length - 1].tick < n.tick)) {
                continue;
            }
            list.push({ tick: n.tick, gem, length: n.length });
        }
        gemTracks.push({ scoreTrack, instrument, displayName: name.slice(4 + 1).trim(), spans });
    }
    return { microsecondsPerBeat, tracks: gemTracks };
}

/**
 * Converts song time to MIDI ticks at the song tempo.
 *
 * @param song Song whose tempo applies.
 * @param seconds Song time in seconds.
 * @returns Fractional tick count.
 */
export function secondsToTick(song: Song, seconds: number): number {
    return ((seconds * 1e6) / song.microsecondsPerBeat) * ticksPerBeat;
}
