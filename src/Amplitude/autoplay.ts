import { AmpGem, AmpSong, ampTicksPerBar } from './midi.js';

/** A capture of a strand of bars on one track. */
export interface Capture {
    /** Track index. */
    track: number;
    /** First captured bar. */
    startBar: number;
    /** Bar after the last captured bar. */
    endBar: number;
    /** Song tick of the capture. */
    tick: number;
    /** Whether an autocatcher made the capture. */
    auto?: boolean;
    /** Whether a freestyle opened the bars. */
    freestyle?: boolean;
}

/** A change of the player's track. */
export interface Move {
    /** Song tick the move starts. */
    tick: number;
    /** Track the player departs. */
    from: number;
    /** Track the player moves to. */
    to: number;
    /** Tick the player arrives, at the end of the move curve. */
    endTick: number;
    /** Tick the camera arrives. */
    camEndTick: number;
}

/** A run of bars the player sets out to capture, shown from the tick the player picks it. */
export interface Run {
    /** Track index. */
    track: number;
    /** First bar of the run. */
    startBar: number;
    /** Bar after the last bar of the run. */
    endBar: number;
    /** Song tick the player picks the run. */
    tick: number;
}

/** A gem the player hits. */
export interface Hit {
    /** Track index. */
    track: number;
    /** Gem hit. */
    gem: AmpGem;
}

/** The section layout of a song, from its 1-based section start bars. */
export class Sections {
    /** Zero-based end bar of each section, ascending, with the song length last. */
    public ends: number[] = [];

    constructor(
        startBars: number[],
        /** Song length in bars. */
        public numBars: number,
    ) {
        for (const s of startBars) {
            const bar = s - 1;
            if (bar >= numBars) {
                break;
            }
            if (bar !== 0) {
                this.ends.push(bar);
            }
        }
        this.ends.push(numBars);
    }

    /**
     * Finds the section of a bar.
     *
     * @param bar Zero-based bar index.
     * @returns Section index, or the section count for a bar past the song end.
     */
    public sectionAt(bar: number): number {
        let i = 0;
        while (i < this.ends.length && this.ends[i] <= bar) {
            i++;
        }
        return i;
    }

    /**
     * Finds where a section begins.
     *
     * @param section Section index.
     * @returns First bar of the section.
     */
    public start(section: number): number {
        return section === 0 ? 0 : this.ends[section - 1];
    }

    /**
     * Finds where a section ends.
     *
     * @param section Section index; indices past the last section are clamped to it.
     * @returns Bar after the last bar of the section.
     */
    public end(section: number): number {
        return this.ends[Math.min(section, this.ends.length - 1)];
    }

    /**
     * Lists the section dividers.
     *
     * @returns Divider ticks for the song start, each later section start, and the song end.
     */
    public dividerTicks(): number[] {
        return [0, ...this.ends.slice(0, -1), this.numBars].map((b) => b * ampTicksPerBar);
    }
}

/** Tuning of the deterministic solo autoplay. */
export interface AutoplayConfig {
    /** Groups of 1-based track numbers, enabled one group per capture. */
    enableOrder: number[][];
    /** Bars at the start of each later section that never enable. */
    checkpointBars: number;
    /** Bars a capture clears beyond its bar. */
    strandBars: number;
    /** Most bars one run plays before a capture. */
    captureThreshold: number;
    /** Ticks for a one-track move, before the per-track scale. */
    moveLengthTicks: number;
    /** Camera speed in move units per tick. */
    camMoveSpeed: number;
    /** Song tick play starts. */
    startTick: number;
}

/** The power-ups a bar can award, in the game's order. */
export const enum Powerup {
    /** No power-up. */
    None = 0,
    /** Captures the current track at the next bar. */
    Autocatcher = 1,
    /** Raises the score multiplier for a few bars. */
    Multiplier = 2,
    /** Slows the song for a few bars. */
    Slowdown = 3,
    /** Opens every track to a freestyle for a few bars. */
    Freestyle = 4,
    /** Multiplayer attack. */
    Bumper = 5,
    /** Multiplayer attack. */
    Crippler = 6,
    /** Number of kinds. */
    Count = 7,
}

/** A power-up the player deploys, in effect until its end tick. */
export interface Deploy {
    /** Song tick of deployment. */
    tick: number;
    /** Power-up deployed. */
    kind: Powerup;
    /** Song tick the effect ends. Equal to `tick` for an autocatcher. */
    endTick: number;
}

/** How many bars each deployed power-up lasts. */
export interface PowerupRules {
    /** Multiplier length in bars. */
    multiplierBars: number;
    /** Slowdown length in bars. */
    slowdownBars: number;
    /** Freestyle length in bars. */
    freestyleBars: number;
}

/** A power-up the player takes as it completes a bar. */
export interface Pickup {
    /** Song tick of the last gem of the bar. */
    tick: number;
    /** Power-up taken. */
    kind: Powerup;
}

const randTableSize = 256;
const randWrap = 249;
const randLag = 103;
const randMultiplier = 0x41c64e6d;
const randIncrement = 12345;

class Rand {
    private table = new Int32Array(randTableSize);
    private index = 0;
    private lag = randLag;

    constructor(seed: number) {
        let v = seed >>> 0;
        for (let i = 0; i < randTableSize; i++) {
            v = (Math.imul(v, randMultiplier) + randIncrement) >>> 0;
            const high = v >>> 16;
            v = (Math.imul(v, randMultiplier) + randIncrement) >>> 0;
            this.table[i] = high | (v & 0x7fff0000);
        }
    }

    public int(low: number, high: number): number {
        const v = this.table[this.index] ^ this.table[this.lag];
        this.table[this.index] = v;
        if (++this.index >= randWrap) {
            this.index = 0;
        }
        if (++this.lag >= randWrap) {
            this.lag = 0;
        }
        return low + (v % (high - low));
    }
}

const f32 = Math.fround;

/** The mean rate of a bar's gems, in gems per bar, over the gaps after its first gem. */
class RateAverager {
    public sum = 0;
    private count = 0;
    private last = -1;

    public reset(): void {
        this.sum = 0;
        this.count = 0;
        this.last = -1;
    }

    public sample(tick: number): void {
        if (this.count > 0) {
            this.sum = f32(this.sum + f32(ampTicksPerBar / (tick - this.last)));
        }
        this.last = tick;
        this.count++;
    }

    public mean(): number {
        return f32(this.sum / this.count);
    }
}

const firstPowerupBar = 4;
const demoSeed = 0;

const runSearchBars = 6;
const moveLengthPerTrack = 0.1;
const moveLengthBase = 0.9;
const camScalePerTrack = 0.5;
const camScaleBase = 0.5;

/**
 * A perfect solo player. The player starts on the first enabled track, plays each run of active
 * bars to a capture, then moves to the enabled track with the next playable run.
 */
export class Autoplay {
    /** Captures in the order they happen. */
    public captures: Capture[] = [];
    /** Track changes in time order. */
    public moves: Move[] = [];
    /** Gems hit, sorted by tick. */
    public hits: Hit[] = [];
    /** Runs in the order the player picks them. */
    public runs: Run[] = [];
    /** Per track and bar, the power-up the bar awards. */
    public powerups: Uint8Array[];
    /** Power-ups the player takes, in order. */
    public pickups: Pickup[] = [];
    /** Power-ups the player deploys, in order. */
    public deploys: Deploy[] = [];
    private rules: PowerupRules | null = null;
    /** Per track, the tick the track was enabled and the first bar it enabled from, or null. */
    public enabled: ({ tick: number; bar: number } | null)[];
    /** Track the player starts on. */
    public startTrack: number;
    private barGems: AmpGem[][][];

    constructor(
        /** Song to play. */
        public song: AmpSong,
        /** Section layout of the song. */
        public sections: Sections,
        /** Autoplay tuning. */
        public cfg: AutoplayConfig,
    ) {
        const n = song.tracks.length;
        const bars = sections.numBars;
        this.enabled = song.tracks.map(() => null);
        this.powerups = song.tracks.map(() => new Uint8Array(bars));
        this.barGems = song.tracks.map((t) => {
            const out: AmpGem[][] = [];
            for (let b = 0; b < bars; b++) {
                out.push([]);
            }
            for (const g of t.gems) {
                const b = Math.floor(g.tick / ampTicksPerBar);
                if (b >= 0 && b < bars) {
                    out[b].push(g);
                }
            }
            return out;
        });
        this.simulate();
    }

    private simulate(): void {
        const song = this.song;
        const sections = this.sections;
        const cfg = this.cfg;
        const rules = this.rules;
        const n = song.tracks.length;
        const bars = sections.numBars;
        this.enabled = song.tracks.map(() => null);
        this.captures = [];
        this.moves = [];
        this.hits = [];
        this.runs = [];
        this.pickups = [];
        this.deploys = [];
        const order = cfg.enableOrder.map((s) =>
            s.map((x) => x - 1).filter((x) => x >= 0 && x < n),
        );
        this.startTrack = order[0]?.[0] ?? 0;
        let step = 0;
        const enableNext = (tick: number, bar: number) => {
            if (step >= order.length) {
                return;
            }
            for (const t of order[step]) {
                this.enabled[t] = { tick, bar };
            }
            step++;
        };
        enableNext(cfg.startTick, 0);
        let tick = cfg.startTick;
        let track = this.startTrack;
        let held = Powerup.None;
        let deployBar = 0;
        const strandEnd = (bar: number) => {
            let end = bar + cfg.strandBars + 1;
            if (bar < bars && end >= sections.end(sections.sectionAt(bar))) {
                end += cfg.checkpointBars;
            }
            return Math.min(end, bars);
        };
        const deployTimed = (at: number, kind: Powerup, lengthBars: number) => {
            this.deploys.push({ tick: at, kind, endTick: at + lengthBars * ampTicksPerBar });
        };
        const freestyle = (bar: number): number => {
            const at = bar * ampTicksPerBar;
            const length = rules?.freestyleBars ?? 0;
            deployTimed(at, Powerup.Freestyle, length);
            for (let q = 0; q < n; q++) {
                this.captures.push({
                    track: q,
                    startBar: bar,
                    endBar: Math.min(bar + length + 2, bars),
                    tick: at,
                    freestyle: true,
                });
            }
            return at + length * ampTicksPerBar;
        };
        for (;;) {
            let best: {
                track: number;
                start: number;
                end: number;
                first: number;
                arrive: number;
            } | null = null;
            for (let q = 0; q < n; q++) {
                const arrive = q === track ? tick : tick + this.moveLength(track, q);
                const run = this.findRun(q, arrive, tick);
                if (run === null) {
                    continue;
                }
                const better =
                    best === null ||
                    run.first < best.first ||
                    (run.first === best.first &&
                        Math.abs(q - track) < Math.abs(best.track - track));
                if (better) {
                    best = { track: q, ...run, arrive };
                }
            }
            if (best === null) {
                break;
            }
            if (
                held !== Powerup.None &&
                held !== Powerup.Autocatcher &&
                deployBar * ampTicksPerBar < best.first
            ) {
                const kind = held;
                held = Powerup.None;
                if (kind === Powerup.Freestyle) {
                    tick = freestyle(deployBar);
                    continue;
                }
                deployTimed(
                    deployBar * ampTicksPerBar,
                    kind,
                    kind === Powerup.Multiplier
                        ? (rules?.multiplierBars ?? 0)
                        : (rules?.slowdownBars ?? 0),
                );
            }
            if (best.track !== track) {
                const camTicks =
                    (Math.abs(best.track - track) * camScalePerTrack + camScaleBase) /
                    cfg.camMoveSpeed;
                this.moves.push({
                    tick,
                    from: track,
                    to: best.track,
                    endTick: best.arrive,
                    camEndTick: tick + camTicks,
                });
                track = best.track;
            }
            this.runs.push({ track, startBar: best.start, endBar: best.end, tick });
            let last = best.first;
            let stopTick: number | null = null;
            for (let b = best.start; b < best.end && stopTick === null; b++) {
                if (held !== Powerup.None && b >= deployBar) {
                    const kind = held;
                    const at = b * ampTicksPerBar;
                    held = Powerup.None;
                    if (kind === Powerup.Autocatcher) {
                        deployTimed(at, kind, 0);
                        this.captures.push({
                            track,
                            startBar: b,
                            endBar: strandEnd(b),
                            tick: at,
                            auto: true,
                        });
                        enableNext(at, b + 1);
                        stopTick = at;
                        break;
                    }
                    if (kind === Powerup.Freestyle) {
                        stopTick = freestyle(b);
                        break;
                    }
                    deployTimed(
                        at,
                        kind,
                        kind === Powerup.Multiplier
                            ? (rules?.multiplierBars ?? 0)
                            : (rules?.slowdownBars ?? 0),
                    );
                }
                const gems = this.barGems[track][b];
                for (const g of gems) {
                    this.hits.push({ track, gem: g });
                    last = Math.max(last, g.tick);
                }
                const kind = this.powerups[track][b];
                if (kind !== Powerup.None && gems.length > 0) {
                    const at = gems[gems.length - 1].tick;
                    this.pickups.push({ tick: at, kind });
                    held = kind;
                    deployBar = Math.floor(at / ampTicksPerBar) + 1;
                }
            }
            if (stopTick !== null) {
                tick = stopTick;
                continue;
            }
            const capBar = Math.floor(last / ampTicksPerBar);
            this.captures.push({ track, startBar: capBar, endBar: strandEnd(capBar), tick: last });
            enableNext(last, Math.max(capBar + 1, 0));
            tick = last;
        }
        this.hits.sort((a, b) => a.gem.tick - b.gem.tick);
    }

    /**
     * Replays a won song. Every track is enabled and captured for the whole song from the start,
     * and the player sits on the last track while the freestyle has the camera.
     */
    public victoryLap(): void {
        const n = this.song.tracks.length;
        const start = this.cfg.startTick;
        this.enabled = this.song.tracks.map(() => ({ tick: start, bar: 0 }));
        this.captures = this.song.tracks.map((_, track) => ({
            track,
            startBar: 0,
            endBar: this.sections.numBars,
            tick: start,
        }));
        this.moves = [];
        this.hits = [];
        this.runs = [];
        this.startTrack = Math.max(n - 1, 0);
    }

    /**
     * Plays a remix with every track enabled from the start, without captures, on one track.
     *
     * @param track Track the player stays on.
     */
    public remix(track: number): void {
        const start = this.cfg.startTick;
        this.enabled = this.song.tracks.map(() => ({ tick: start, bar: 0 }));
        this.captures = [];
        this.moves = [];
        this.hits = [];
        this.runs = [];
        this.startTrack = Math.min(track, Math.max(this.song.tracks.length - 1, 0));
    }

    /**
     * Places power-ups as a solo demo does, from a fixed seed, then plays the song again. In each
     * section the busiest bars of every track draw each kind by its weight for the section, never
     * on two neighbouring bars of a track. The player takes a power-up at the last gem of each bar
     * played and deploys it at the next bar, an autocatcher on the next bar of a phrase.
     *
     * @param density Share of rated bars that receive a power-up.
     * @param weights Per power-up kind, its weight in every section but the last three, the third
     * last, the second last, and the last.
     * @param rules How long each deployed power-up lasts.
     */
    public placePowerups(density: number, weights: number[][], rules: PowerupRules): void {
        const tracks = this.song.tracks;
        const sections = this.sections;
        const bars = sections.numBars;
        const rand = new Rand(demoSeed);
        rand.int(0, tracks.length);
        const rates: number[] = [];
        for (const t of tracks) {
            const rate = new RateAverager();
            let lastBar = -1;
            for (const g of t.gems) {
                const bar = Math.floor(g.tick / ampTicksPerBar);
                if (bar !== lastBar) {
                    if (rate.sum !== 0) {
                        rates.push(rate.mean());
                    }
                    rate.reset();
                }
                rate.sample(g.tick);
                lastBar = bar;
            }
        }
        rates.sort((a, b) => a - b);
        const half = rates.length >> 1;
        const threshold =
            rates.length % 2 !== 0
                ? rates[half]
                : f32((rates[half] + (rates[half + 1] ?? rates[half])) * 0.5);

        const numSections = sections.ends.length;
        for (let section = 0; section < numSections; section++) {
            const endBar = sections.end(section);
            const startBar =
                section === 0 ? firstPowerupBar : sections.start(section) + this.cfg.checkpointBars;
            const candidates: [number, number][] = [];
            let rated = 0;
            tracks.forEach((t, track) => {
                const rate = new RateAverager();
                let lastBar = -1;
                for (const g of t.gems) {
                    const bar = Math.floor(g.tick / ampTicksPerBar);
                    if (bar < startBar) {
                        continue;
                    }
                    if (bar >= endBar) {
                        break;
                    }
                    if (bar !== lastBar) {
                        if (rate.sum !== 0) {
                            rated++;
                            if (threshold <= rate.mean()) {
                                candidates.push([track, lastBar]);
                            }
                        }
                        rate.reset();
                    }
                    rate.sample(g.tick);
                    lastBar = bar;
                }
            });
            const left = numSections - section;
            const column = left <= 3 ? 4 - left : 0;
            const kindWeights = weights.map((w, kind) =>
                kind === Powerup.None ? 0 : f32(w?.[column] ?? 0),
            );
            const scale = f32(1 / kindWeights.reduce((a, b) => f32(a + b), 0));
            for (
                let kind = Powerup.Autocatcher;
                kind < Powerup.Count && candidates.length > 0;
                kind++
            ) {
                const count = Math.trunc(
                    f32(f32(f32(kindWeights[kind] * scale) * rated) * density),
                );
                for (let i = 0; i < count && candidates.length > 0; i++) {
                    let at = rand.int(0, candidates.length);
                    const [track, bar] = candidates[at];
                    if (bar >= 0 && bar < bars) {
                        this.powerups[track][bar] = kind;
                    }
                    const next = candidates[at + 1];
                    if (next !== undefined && next[0] === track && next[1] === bar + 1) {
                        candidates.splice(at + 1, 1);
                    }
                    const prev = candidates[at - 1];
                    if (prev !== undefined && prev[0] === track && prev[1] === bar - 1) {
                        candidates.splice(--at, 1);
                    }
                    candidates.splice(at, 1);
                }
            }
        }

        this.rules = rules;
        this.simulate();
    }

    /**
     * Looks up the power-up a bar awards.
     *
     * @param track Track index.
     * @param bar Zero-based bar index.
     * @returns Awarded power-up, or `Powerup.None` for a bar without one.
     */
    public powerupAt(track: number, bar: number): Powerup {
        return this.powerups[track]?.[bar] ?? Powerup.None;
    }

    /**
     * Finds the power-up the player has picked up and not yet deployed.
     *
     * @param tick Song tick to test.
     * @returns Last pickup at or before the tick, or null when none or when it was deployed.
     */
    public heldAt(tick: number): Pickup | null {
        let held: Pickup | null = null;
        for (const p of this.pickups) {
            if (p.tick > tick) {
                break;
            }
            held = p;
        }
        if (held !== null && this.deploys.some((d) => d.tick >= held!.tick && d.tick <= tick)) {
            return null;
        }
        return held;
    }

    /**
     * Finds the active deployment of a power-up.
     *
     * @param tick Song tick to test.
     * @param kind Power-up kind.
     * @returns Deployment in effect at the tick, or null.
     */
    public deployedAt(tick: number, kind: Powerup): Deploy | null {
        for (const d of this.deploys) {
            if (d.kind === kind && d.tick <= tick && tick < d.endTick) {
                return d;
            }
        }
        return null;
    }

    private moveLength(from: number, to: number): number {
        return (
            (Math.abs(to - from) * moveLengthPerTrack + moveLengthBase) * this.cfg.moveLengthTicks
        );
    }

    /**
     * Tests whether a bar is playable, ignoring captures.
     *
     * @param track Track index.
     * @param bar Zero-based bar index.
     * @param tick Song tick at which the track must already be enabled.
     * @returns Whether the bar has gems and is enabled.
     */
    public isEnabledBar(track: number, bar: number, tick: number): boolean {
        const e = this.enabled[track];
        if (e === null || e === undefined || e.tick > tick || bar < e.bar) {
            return false;
        }
        return this.wouldEnableBar(track, bar);
    }

    /**
     * Tests whether a bar enables with its track.
     *
     * @param track Track index.
     * @param bar Zero-based bar index.
     * @returns Whether the bar has gems and lies outside a checkpoint.
     */
    public wouldEnableBar(track: number, bar: number): boolean {
        if (bar < 0 || bar >= this.sections.numBars || this.barGems[track] === undefined) {
            return false;
        }
        const start = this.sections.start(this.sections.sectionAt(bar));
        if (start > 0 && bar - start < this.cfg.checkpointBars) {
            return false;
        }
        return this.barGems[track][bar].length > 0;
    }

    /**
     * Finds the capture covering a bar.
     *
     * @param track Track index.
     * @param bar Zero-based bar index.
     * @param tick Song tick at which the capture must already have happened.
     * @returns Covering capture, or null.
     */
    public captureAt(track: number, bar: number, tick: number): Capture | null {
        for (const c of this.captures) {
            if (c.track === track && c.tick <= tick && bar >= c.startBar && bar < c.endBar) {
                return c;
            }
        }
        return null;
    }

    private isActive(track: number, bar: number, tick: number): boolean {
        return this.isEnabledBar(track, bar, tick) && this.captureAt(track, bar, tick) === null;
    }

    private findRun(
        track: number,
        arrive: number,
        now: number,
    ): { start: number; end: number; first: number } | null {
        const bars = this.sections.numBars;
        for (let b = Math.max(0, Math.floor(arrive / ampTicksPerBar)); b < bars; b++) {
            if (!this.isActive(track, b, now)) {
                continue;
            }
            const first = this.barGems[track][b][0].tick;
            if (first < arrive) {
                continue;
            }
            let end = b + 1;
            while (
                end < bars &&
                end - b < this.cfg.captureThreshold &&
                this.isActive(track, end, now)
            ) {
                end++;
            }
            if (end - b > runSearchBars) {
                end = b + runSearchBars;
            }
            return { start: b, end, first };
        }
        return null;
    }

    /**
     * Finds the latest track move.
     *
     * @param tick Song tick to test.
     * @returns Last move starting at or before the tick, or null before the first move.
     */
    public moveAt(tick: number): Move | null {
        let m: Move | null = null;
        for (const x of this.moves) {
            if (x.tick > tick) {
                break;
            }
            m = x;
        }
        return m;
    }

    /**
     * Finds the player's assigned track.
     *
     * @param tick Song tick to test.
     * @returns Track index the player is assigned to.
     */
    public trackAt(tick: number): number {
        return this.moveAt(tick)?.to ?? this.startTrack;
    }

    private curve(m: Move, end: number, tick: number): number {
        if (tick >= end) {
            return m.to;
        }
        const p = Math.pow(1 - (tick - m.tick) / (end - m.tick), 2);
        return (1 - p) * (m.to - m.from) + m.from;
    }

    /**
     * Places the player across the tracks.
     *
     * @param tick Song tick to test.
     * @returns Fractional track position of the player.
     */
    public position(tick: number): number {
        const m = this.moveAt(tick);
        return m === null ? this.startTrack : this.curve(m, m.endTick, tick);
    }

    /**
     * Places the camera across the tracks. The camera arrives sooner than the player.
     *
     * @param tick Song tick to test.
     * @returns Fractional track position of the camera.
     */
    public camPosition(tick: number): number {
        const m = this.moveAt(tick);
        return m === null ? this.startTrack : this.curve(m, m.camEndTick, tick);
    }
}
