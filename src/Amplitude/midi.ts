import ArrayBufferSlice from '../ArrayBufferSlice.js';

/** The tick resolution every song is rescaled to, in ticks per beat. */
export const ampTicksPerBeat = 480;
/** Ticks in one 4/4 bar. */
export const ampTicksPerBar = 1920;

/** Instrument indices, in the order of the panel and gem resources. */
export const enum Instrument {
    /** Drums. */
    Drum = 0,
    /** Bass. */
    Bass = 1,
    /** Synth. */
    Synth = 2,
    /** Guitar. */
    Guitar = 3,
    /** Vocals. */
    Vocal = 4,
    /** Sound effects. */
    Fx = 5,
}

const instrumentLetters: { [k: string]: Instrument } = {
    D: Instrument.Drum,
    B: Instrument.Bass,
    S: Instrument.Synth,
    G: Instrument.Guitar,
    V: Instrument.Vocal,
    F: Instrument.Fx,
};

/** One gem of a catch track. */
export interface AmpGem {
    /** Song tick, with the intro removed. */
    tick: number;
    /** Lane 0..2, left to right. */
    lane: number;
}

/** A gameplay track of the song. */
export interface CatchTrack {
    /** Instrument from the track title letter. */
    instrument: Instrument;
    /** Track title text after its last colon. */
    label: string;
    /** Gems sorted by tick, at most one per tick. */
    gems: AmpGem[];
}

/** A note of the WORLD track. Each note fires an arena beat event. */
export interface WorldBeat {
    /** Song tick, with the intro removed. */
    tick: number;
    /** Note letter, `A` to `G`. */
    letter: string;
}

/** A lyric of a catch track. */
export interface SongLyric {
    /** Song tick, with the intro removed. */
    tick: number;
    /** Text shown on the lyric panels. */
    text: string;
}

/** The kind of a song's freestyle track. */
export const enum FreestyleType {
    /** Guitar contour freestyle. */
    Axe = 1,
    /** DJ scratch freestyle. */
    Scratch = 3,
}

/** The parts of a song MIDI the visuals use. */
export interface AmpSong {
    /** Catch tracks, or a remix's pitch tracks, in file order. */
    tracks: CatchTrack[];
    /** WORLD track notes in file order. */
    world: WorldBeat[];
    /** The freestyle track's kind, or null for a song without one. */
    freestyle: FreestyleType | null;
    /** The freestyle track's instrument. */
    freestyleInstrument: Instrument;
    /** Whether the tracks are a remix's pitch tracks. */
    remix: boolean;
    /** Catch track lyrics sorted by tick, at most one per tick. */
    lyrics: SongLyric[];
}

const firstGemNote = 96;
const notesPerLane = 2;
const notesPerSkill = 6;
const skillCount = 4;
const textMeta = 1;
const trackNameMeta = 3;
const lyricMeta = 5;
const endOfTrackMeta = 0x2f;
const noteOn = 0x90;
const noteOff = 0x80;
const statusMask = 0xf0;
const trackChunk = 0x4d54726b;
const headerDivisionOffset = 12;
const worldLetters: { [k: number]: string } = {
    96: 'C',
    98: 'D',
    100: 'E',
    101: 'F',
    103: 'G',
    105: 'A',
    107: 'B',
};
const catchName = /^T\d+ CATCH:([DBSGVF]):(.*)$/;
const pitchName = /^T\d+ PITCH:([DBSGVF]):(.*)$/;
const axeName = /^T\d+ AXE_CONTOUR:/;
const scratchName = /^T\d+ SCRATCH1:/;
const freestyleLetter = /:([DBSGVF])/;
const patternGemBytes = 5;

function readPatternGems(pattern: DataView, p: { pos: number }, lengthTicks: number): AmpGem[] {
    const gems: AmpGem[] = [];
    const count = pattern.getInt32(p.pos, true);
    p.pos += 4;
    for (let i = 0; i < count; i++, p.pos += patternGemBytes) {
        const tick = pattern.getInt32(p.pos, true);
        if (tick < lengthTicks) {
            gems.push({ tick, lane: pattern.getInt8(p.pos + 4) });
        }
    }
    return gems;
}

interface RawEvent {
    tick: number;
    status: number;
    note: number;
}

function readVarLen(d: Uint8Array, p: { pos: number }): number {
    let v = 0;
    for (;;) {
        const b = d[p.pos++];
        v = v * 128 + (b & 0x7f);
        if (!(b & 0x80)) {
            return v;
        }
    }
}

function readTrack(
    d: Uint8Array,
    start: number,
    end: number,
    division: number,
): { name: string; events: RawEvent[]; texts: SongLyric[] } {
    const p = { pos: start };
    const events: RawEvent[] = [];
    const texts: SongLyric[] = [];
    let name: string | null = null;
    let raw = 0;
    let running = 0;
    while (p.pos < end) {
        raw += readVarLen(d, p);
        const tick = Math.trunc((raw * ampTicksPerBeat) / division);
        let status = d[p.pos];
        if (status & 0x80) {
            p.pos++;
            if ((status & statusMask) !== 0xf0) {
                running = status;
            }
        } else {
            status = running;
        }
        if (status === 0xff) {
            const type = d[p.pos++];
            const len = readVarLen(d, p);
            if (type === trackNameMeta && name === null) {
                name = String.fromCharCode(...d.subarray(p.pos, p.pos + len));
            } else if (type === textMeta || type === lyricMeta) {
                texts.push({ tick, text: String.fromCharCode(...d.subarray(p.pos, p.pos + len)) });
            }
            p.pos += len;
            if (type === endOfTrackMeta) {
                break;
            }
            continue;
        }
        if (status === 0xf0 || status === 0xf7) {
            p.pos += readVarLen(d, p);
            continue;
        }
        const kind = status & statusMask;
        const a = d[p.pos++];
        const v = kind !== 0xc0 && kind !== 0xd0 ? d[p.pos++] : 0;
        if (kind === noteOn || kind === noteOff) {
            events.push({ tick, status: kind === noteOn && v === 0 ? noteOff : kind, note: a });
        }
    }
    return { name: name ?? '', events, texts };
}

/**
 * Parses the gems of one skill level and the WORLD beats out of a song MIDI.
 *
 * @param buffer Song MIDI file.
 * @param introBars Length of the intro in bars.
 * @param songBars Length of the song in bars.
 * @param skill Skill level from 0 to 3.
 * @param pattern Remix pattern file that supplies the pitch track gems, or null.
 * @returns Parsed tracks, WORLD beats, and freestyle settings.
 */
export function parseAmpSong(
    buffer: ArrayBufferSlice,
    introBars: number,
    songBars: number,
    skill: number,
    pattern: ArrayBufferSlice | null = null,
): AmpSong {
    const d = buffer.createTypedArray(Uint8Array);
    const view = buffer.createDataView();
    const division = view.getUint16(headerDivisionOffset, false);
    const introTicks = introBars * ampTicksPerBar;
    const lengthTicks = songBars * ampTicksPerBar;
    const tracks: CatchTrack[] = [];
    const world: WorldBeat[] = [];
    const patternView = pattern?.createDataView() ?? null;
    const patternPos = { pos: 0 };
    let freestyle: FreestyleType | null = null;
    let freestyleInstrument = Instrument.Synth;
    let remix = false;
    const lyrics = new Map<number, string>();
    let pos = 8 + view.getUint32(4, false);
    while (pos + 8 <= d.length) {
        const len = view.getUint32(pos + 4, false);
        if (view.getUint32(pos, false) === trackChunk) {
            const t = readTrack(d, pos + 8, pos + 8 + len, division);
            const name = t.name.toUpperCase();
            const m = catchName.exec(name);
            if (m !== null) {
                const gems: AmpGem[] = [];
                for (const e of t.events) {
                    if (e.note < firstGemNote) {
                        continue;
                    }
                    const offset = e.note - firstGemNote;
                    if (
                        offset % notesPerLane !== 0 ||
                        Math.trunc(offset / notesPerSkill) >= skillCount
                    ) {
                        continue;
                    }
                    if (Math.trunc(offset / notesPerSkill) !== skill) {
                        continue;
                    }
                    if (gems.length > 0 && gems[gems.length - 1].tick === e.tick - introTicks) {
                        continue;
                    }
                    if (e.status !== noteOn) {
                        continue;
                    }
                    gems.push({
                        tick: e.tick - introTicks,
                        lane: (offset % notesPerSkill) / notesPerLane,
                    });
                }
                for (const l of t.texts) {
                    const tick = l.tick - introTicks;
                    if (tick < lengthTicks && !lyrics.has(tick)) {
                        lyrics.set(tick, l.text);
                    }
                }
                const kept = gems.filter((g) => g.tick < lengthTicks);
                kept.sort((x, y) => x.tick - y.tick || x.lane - y.lane);
                tracks.push({
                    instrument: instrumentLetters[m[1]],
                    label: t.name.slice(t.name.lastIndexOf(':') + 1),
                    gems: kept,
                });
            } else if (name === 'WORLD') {
                for (const e of t.events) {
                    if (e.status === noteOn && worldLetters[e.note] !== undefined) {
                        world.push({ tick: e.tick - introTicks, letter: worldLetters[e.note] });
                    }
                }
            } else if (axeName.test(name) || scratchName.test(name)) {
                freestyle = axeName.test(name) ? FreestyleType.Axe : FreestyleType.Scratch;
                freestyleInstrument =
                    instrumentLetters[freestyleLetter.exec(name)?.[1] ?? ''] ?? freestyleInstrument;
            } else {
                const p = pitchName.exec(name);
                if (p !== null) {
                    remix = true;
                    const gems =
                        patternView !== null && patternPos.pos < patternView.byteLength
                            ? readPatternGems(patternView, patternPos, lengthTicks)
                            : [];
                    tracks.push({
                        instrument: instrumentLetters[p[1]],
                        label: t.name.slice(t.name.lastIndexOf(':') + 1),
                        gems,
                    });
                }
            }
        }
        pos += 8 + len;
    }
    const songLyrics = Array.from(lyrics, ([tick, text]) => ({ tick, text }));
    songLyrics.sort((x, y) => x.tick - y.tick);
    return { tracks, world, freestyle, freestyleInstrument, remix, lyrics: songLyrics };
}
