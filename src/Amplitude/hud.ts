import {
    CamNode,
    DrawContext,
    Node,
    RtMat,
    TextNode,
    ViewNode,
    World,
} from '../Frequency/scene.js';
import { Autoplay, Powerup, Sections } from './autoplay.js';
import { DataArray, findArray, findNumber, findNumbers } from './dta.js';
import { NextPhrase } from './gems.js';
import { AmpGem, AmpSong, ampTicksPerBar } from './midi.js';
import { GfxConfig } from './tunnel.js';

/** The game rules and localised strings the in-game HUD reads, as the extractor records them. */
export interface HudInfo {
    /** The game section of the configuration. */
    game: DataArray;
    /** The localised strings, by token. */
    text: {
        /** The localised string of a token. */
        [token: string]: string;
    };
}

/** The song, autoplay, and kind of game the HUD shows. */
export interface HudPlay {
    /** The parsed song. */
    song: AmpSong;
    /** The song's sections. */
    sections: Sections;
    /** The autoplay of the song. */
    play: Autoplay;
    /** The skill level. */
    skill: number;
    /** The song's length in ticks. */
    songTicks: number;
    /** Milliseconds per tick. */
    msPerTick: number;
    /** Whether the song is the training. */
    tutorial: boolean;
    /** Whether the song is the victory lap. */
    victoryLap: boolean;
}

const shownFrame = 240;
const slideMsPerFrame = 2;
const showPartsTick = -3840;
const trackLabelTick = 0;
const scoreDelayMs = 600;
const exitRestFrame = 100;
const exitLength = 100;
const exitMsPerFrame = 10;
const pollMs = 1000 / 60;
const glowStep = 0.2;
const swellStep = 0.1;
const swellPart = 0.25;
const restPart = 0.75;
const flashSwell = 0.5;
const glowBase = 0.5;
const meterFullGems = 20;
const firstShownMultiplier = 2;
const framesPerUnit = 1000;
const framesPerZone = 500;
const highZone = 2 / 3;
const lowZone = 1 / 3;
const zoneHigh = 2;
const zoneMiddle = 1;
const zoneLow = 0;
const minJuiceAfterCapture = 1;
const juiceDrainPerBar = 1;
const minEnergyBonus = 1;
const insaneSkill = 3;
const flyTimeMs = 350;
const energyBonusMs = 3200;
const energyBonusScale = 1.2;
const stageTextMs = 2600;
const stageTextScale = 1.15;
const stageTextDelayTicks = 1920;
const noPhrase = -1;
const instrumentKeys = ['drum', 'bass', 'synth', 'guitar', 'vocal', 'fx'];
const instrumentTokens = [
    'DRUM_LABEL',
    'BASS_LABEL',
    'SYNTH_LABEL',
    'GUITAR_LABEL',
    'VOCAL_LABEL',
    'FX_LABEL',
];
const defaultStartPos = [0, -90, 0];
const defaultEndPos = [0, 149, 0];
const defaultHudZ = [0, 0.02];
const defaultBlink = [0, 0.15];
const defaultBlinkFrequency = [1, 1];
const perSecondToPerMs = 0.002;
const translationIndex = 9;
const basisXIndex = 0;
const basisYIndex = 4;
const basisZIndex = 8;
const powerupHiddenFrame = 480;
const powerupTextMs = 1600;
const deployTokens = ['', 'AUTOCATCHER', 'MULTIPLIER', 'SLOWDOWN', 'FREESTYLE_START'];
const powerupIcons = ['auto', 'mult', 'slow', 'free', 'bump', 'crip'];
const powerupTokens = [
    'AUTOCATCHER_LABEL',
    'MULTIPLIER_LABEL',
    'SLOWDOWN_LABEL',
    'FREESTYLE_LABEL',
    'BUMPER_LABEL',
    'CRIPPLER_LABEL',
];
const hudDraws = new Set([
    'hud.cam',
    'hud.env',
    'HUD1 pup0.mesh',
    'HUD energy.view',
    'HUD track label.view',
    'HUD1 pts0.txt',
    'HUD1 ptsmult0.txt',
    'HUD1 pts_exit0.view',
    'HUD1 score0.mesh',
]);

interface Run {
    track: number;
    hits: AmpGem[];
    startTick: number;
    captureTick: number;
    multiplier: number;
    pending: number;
    score: number;
}

interface Message {
    tick: number;
    text: string;
    durationMs: number;
    scale: number;
}

function slideFrame(sinceMs: number): number {
    return Math.min(Math.max(sinceMs / slideMsPerFrame, 0), shownFrame);
}

function format(fmt: string, n: number): string {
    return fmt.replace(/%[di]/, String(n));
}

function setScale(t: Node | null, scale: number): void {
    const m = t?.trans?.local;
    if (m === undefined) {
        return;
    }
    m.fill(0, 0, translationIndex);
    m[basisXIndex] = scale;
    m[basisYIndex] = 1;
    m[basisZIndex] = scale;
}

/**
 * Amplitude's solo in-game HUD, driven by the autoplay. The HUD shows the score, the pending points
 * and streak multiplier, the energy meter, the song position, the track label, the FreQ avatar box,
 * and the text messages.
 */
export class AmpHud {
    private hudView: ViewNode | null;
    private cam: CamNode | null;
    private scoreMesh: Node | null;
    private scoreText: TextNode | null;
    private scoreAnim: Node | null;
    private freqView: Node | null;
    private freqAnim: Node | null;
    private energyView: Node | null;
    private energyAnim: Node | null;
    private energyBar: Node | null;
    private energyColor: Node | null;
    private ghost: Node | null;
    private ghostAnim: Node | null;
    private ghostFade: Node | null;
    private warning: Node | null;
    private songPosView: Node | null;
    private songPosAnim: Node | null;
    private future: Node | null;
    private futureAnim: Node | null;
    private checkpoint: Node | null;
    private ship: Node | null;
    private labelView: Node | null;
    private labelAnim: Node | null;
    private labelText: TextNode | null;
    private labelMat: RtMat | null;
    private pointsText: TextNode | null;
    private multText: TextNode | null;
    private exitView: Node | null;
    private exitText: TextNode | null;
    private pointsMat: RtMat | null;
    private multMat: RtMat | null;
    private coldMat: RtMat | null;
    private messageText: TextNode | null;
    private smallText: TextNode | null;
    private messageBlurs: Node[];
    private flight: Node | null;
    private matAlways: Node | null;
    private startPos: number[];
    private endPos: number[];
    private pointsScale: number;
    private blinkRange: number[];
    private blinkRate: number[];
    private blinkLeft = 0;
    private barShowing = true;
    private multiplierFormat: string;
    private runs: Run[] = [];
    private juiceSteps: { tick: number; level: number }[] = [];
    private messages: Message[] = [];
    private checkpoints: number[] = [];
    private hudPlay: HudPlay | null = null;
    /** Where each capture points the player next, for the streak arrows. */
    public nextPhrases: NextPhrase[] = [];
    private powerupMesh: Node | null;
    private powerupView: Node | null;
    private powerupSlide: Node | null;
    private powerupName: TextNode | null;
    private powerupIcons: (Node | null)[];

    constructor(
        private world: World,
        private cfg: GfxConfig,
        private info: HudInfo,
    ) {
        const w = world;
        this.hudView = w.find<ViewNode>('_hud1.view');
        if (this.hudView !== null) {
            this.hudView.draws = this.hudView.draws.filter((d) => hudDraws.has(d.name));
            this.hudView.anims = [];
        }
        this.cam = w.find<CamNode>('hud.cam');
        if (this.cam !== null) {
            this.cam.data = {
                ...this.cam.data,
                zRange: Float32Array.from(this.numbers('hud_z', defaultHudZ)),
            };
        }
        this.scoreMesh = w.find('HUD1 score0.mesh');
        this.scoreText = w.find<TextNode>('HUD1 score0.txt');
        this.scoreAnim = w.find('HUD1 score0.tnm');
        this.freqView = w.find('HUD1 freq 0.view');
        this.freqAnim = w.find('HUD1 freq 0.tnm');
        this.energyView = w.find('HUD energy.view');
        this.energyAnim = w.find('HUD1 energy.tnm');
        this.energyBar = w.find('HUD energy bar draw.view');
        this.energyColor = w.find('HUD energy.mnm');
        this.ghost = w.find('HUD energy ghost.mesh');
        this.ghostAnim = w.find('HUD energy ghost.msnm');
        this.ghostFade = w.find('HUD energy ghost fade.mnm');
        this.warning = w.find('HUD ! bg.mesh');
        this.songPosView = w.find('HUD1 songpos.view');
        this.songPosAnim = w.find('HUD1 songpos.tnm');
        this.future = w.find('HUD1 songpos future.mesh');
        this.futureAnim = w.find('HUD1 songpos future.msnm');
        this.checkpoint = w.find('HUD1 songpos chpt.mesh');
        this.ship = w.find('HUD1 songpos ship.mesh');
        if (this.checkpoint !== null) {
            this.checkpoint.draws = this.checkpoint.draws.filter((d) => !(d instanceof TextNode));
        }
        if (this.songPosView !== null) {
            this.songPosView.draws = this.songPosView.draws.filter(
                (d) => d !== this.checkpoint && d !== this.ship,
            );
        }
        this.labelView = w.find('HUD track label.view');
        this.labelAnim = w.find('HUD track label.tnm');
        this.labelText = w.find<TextNode>('HUD track label.txt');
        this.labelMat = w.mat('HUD track label.mat');
        this.pointsText = w.find<TextNode>('HUD1 pts0.txt');
        this.multText = w.find<TextNode>('HUD1 ptsmult0.txt');
        this.exitView = w.find('HUD1 pts_exit0.view');
        this.exitText = w.find<TextNode>('HUD1 pts_exit0.txt');
        this.pointsMat = this.fontMat(this.pointsText);
        this.multMat = this.fontMat(this.multText);
        this.coldMat = w.mat('HUD ptstmp.mat');
        this.messageText = w.find<TextNode>('HUD textmsg.txt');
        this.smallText = w.find<TextNode>('HUD sm textmsg.txt');
        this.messageBlurs = ['HUD textmsg.blur', 'HUD sm textmsg.blur']
            .map((n) => w.find(n))
            .filter((n): n is Node => n !== null);
        this.flight = w.find('HUD1 textmsg.tnm');
        this.matAlways = w.find('mat_2d_always.anim');
        this.startPos = this.numbers('song_pos_start_pos', defaultStartPos);
        this.endPos = this.numbers('song_pos_end_pos', defaultEndPos);
        this.pointsScale = cfg.number('hud_points_scale', 1);
        this.blinkRange = this.numbers('juice_blink_range', defaultBlink);
        this.blinkRate = this.numbers('juice_blink_frequency', defaultBlinkFrequency).map(
            (f) => f * perSecondToPerMs,
        );
        this.multiplierFormat = info.text['MULTIPLIER_FORMAT'] ?? '';
        this.smallText?.setText('');
        this.powerupMesh = w.find('HUD1 pup0.mesh');
        this.powerupView = w.find('HUD1 pup0.view');
        this.powerupSlide = w.find('HUD1 pup0 hide.tnm');
        this.powerupName = w.find<TextNode>('HUD1 pup0 name.txt');
        this.powerupIcons = powerupIcons.map((k) => w.find(`HUD1 pup ${k}0.view`));
        for (const n of [
            this.warning,
            this.ghost,
            this.pointsText,
            this.multText,
            this.exitView,
            this.messageText,
            this.smallText,
        ]) {
            if (n !== null) {
                n.showing = false;
            }
        }
    }

    private numbers(key: string, fallback: number[]): number[] {
        const v = this.cfg.numbers(key);
        return v.length >= fallback.length ? v : fallback;
    }

    private fontMat(text: TextNode | null): RtMat | null {
        const font = text?.font ?? null;
        return font !== null ? this.world.mat(font.mat) : null;
    }

    private rule(key: string): number[] {
        return findNumbers(this.info.game, key);
    }

    private gemPoints(tick: number): number {
        for (const e of (findArray(findArray(this.info.game, 'points') ?? [], 'gem') ?? []).slice(
            1,
        )) {
            if (
                Array.isArray(e) &&
                typeof e[0] === 'number' &&
                typeof e[1] === 'number' &&
                tick % e[0] === 0
            ) {
                return e[1];
            }
        }
        return 0;
    }

    private hasPhrase(p: HudPlay, track: number, bar: number, tick: number): boolean {
        return p.play.isEnabledBar(track, bar, tick) && p.play.captureAt(track, bar, tick) === null;
    }

    /**
     * Sets up the HUD's score, energy, and messages.
     *
     * @param p Autoplay of the song the HUD follows.
     */
    public setSong(p: HudPlay): void {
        this.hudPlay = p;
        this.blinkLeft = 0;
        this.barShowing = true;
        this.buildRuns(p);
        this.buildJuice(p);
        this.buildMessages(p);
        const starts = p.sections.ends.slice(0, -1).map((b) => (b * ampTicksPerBar) / p.songTicks);
        this.checkpoints = [0, ...starts, ...(p.tutorial ? [] : [1])];
    }

    private buildRuns(p: HudPlay): void {
        const points = findArray(this.info.game, 'points') ?? [];
        const phraseScale = findNumber(points, 'phrase_scale') ?? 1;
        const maxStreak = findNumber(this.info.game, 'streak_multiplier_max_solo') ?? 1;
        const tracks = p.song.tracks.length;
        const bars = p.sections.numBars;
        const multiplierValue = findNumber(this.info.game, 'multiplier_value') ?? 1;
        const autocatcherPoints = Number(findArray(points, 'autocatcher')?.[p.skill + 1] ?? 0);
        const streaksEnabled =
            (findNumber(this.info.game, 'streaks_enabled') ?? 1) !== 0 &&
            !p.tutorial &&
            !p.victoryLap &&
            !p.song.remix;
        this.runs = [];
        this.nextPhrases = [];
        let streak = 0;
        let nextPhraseBar = noPhrase;
        let score = 0;
        let last = -Infinity;
        for (const c of p.play.captures) {
            const hits = p.play.hits
                .filter((h) => h.track === c.track && h.gem.tick > last && h.gem.tick <= c.tick)
                .map((h) => h.gem);
            last = c.tick;
            if (hits.length === 0) {
                continue;
            }
            const startTick = hits[0].tick;
            const runBar = Math.floor(startTick / ampTicksPerBar);
            streak = nextPhraseBar < runBar ? 0 : streak + 1;
            const runEnd = Math.floor(c.tick / ampTicksPerBar) + 1;
            nextPhraseBar = noPhrase;
            for (let b = runEnd; b < bars && nextPhraseBar === noPhrase; b++) {
                for (let q = 0; q < tracks; q++) {
                    if (q !== c.track && this.hasPhrase(p, q, b, startTick)) {
                        nextPhraseBar = b;
                        break;
                    }
                }
            }
            if (nextPhraseBar !== noPhrase && streaksEnabled) {
                const next = Math.min(streak + 2, maxStreak);
                const text =
                    next >= firstShownMultiplier ? format(this.multiplierFormat, next) : '';
                for (let q = 0; q < tracks; q++) {
                    if (q === c.track || !this.hasPhrase(p, q, nextPhraseBar, startTick)) {
                        continue;
                    }
                    const gem = p.song.tracks[q].gems.find(
                        (g) => g.tick >= nextPhraseBar * ampTicksPerBar,
                    );
                    if (gem !== undefined) {
                        this.nextPhrases.push({
                            tick: c.tick,
                            track: q,
                            gemTick: gem.tick,
                            slot: gem.lane,
                            text,
                        });
                    }
                }
            }
            const multiplier = Math.min(streak + 1, maxStreak);
            const pending =
                c.auto === true
                    ? 0
                    : Math.ceil(
                          hits.reduce((sum, g) => sum + this.gemPoints(g.tick), 0) / phraseScale,
                      );
            const boost =
                p.play.deployedAt(c.tick, Powerup.Multiplier) !== null ? multiplierValue : 1;
            score += pending * multiplier * boost + (c.auto === true ? autocatcherPoints : 0);
            this.runs.push({
                track: c.track,
                hits,
                startTick,
                captureTick: c.tick,
                multiplier,
                pending,
                score,
            });
        }
    }

    private buildJuice(p: HudPlay): void {
        const skill = p.skill;
        const initial = this.rule('initial_juice')[skill] ?? 0;
        const max = (findNumber(this.info.game, 'juice_meter_max') ?? 1) * initial;
        const capture = this.rule('capture_juice')[skill] ?? 0;
        const barsPerCapture = this.rule('bars_per_capture')[skill] ?? 1;
        const checkpointBars = findNumber(this.info.game, 'checkpoint_bars') ?? 0;
        const tracks = p.song.tracks.length;
        const bars = p.sections.numBars;
        const ends = p.sections.ends;
        const events: { tick: number; order: number; run: () => void }[] = [];
        let juice = initial;
        let pending = 0;
        let catching = false;
        const steps: { tick: number; level: number }[] = [
            { tick: -Infinity, level: max > 0 ? juice / max : 0 },
        ];
        const set = (tick: number, v: number) => {
            juice = Math.min(v, max);
            steps.push({ tick, level: max > 0 ? juice / max : 0 });
        };
        const commit = (tick: number) => {
            if (pending === 0) {
                return;
            }
            set(tick, juice + pending);
            pending = 0;
        };
        ends.slice(0, -1).forEach((end, i) => {
            if (skill === insaneSkill) {
                return;
            }
            const bonus = Math.max(
                minEnergyBonus,
                (ends[i + 1] - end - checkpointBars) * (1 - capture / barsPerCapture),
            );
            events.push({
                tick: end * ampTicksPerBar,
                order: 0,
                run: () => {
                    pending += bonus;
                    commit(end * ampTicksPerBar);
                },
            });
        });
        for (let b = 0; b < bars; b++) {
            const tick = b * ampTicksPerBar;
            events.push({
                tick,
                order: 1,
                run: () => {
                    if (!catching) {
                        commit(tick);
                    }
                    for (let q = 0; q < tracks; q++) {
                        if (this.hasPhrase(p, q, b, tick)) {
                            pending -= juiceDrainPerBar;
                            break;
                        }
                    }
                },
            });
        }
        for (const r of this.runs) {
            events.push({
                tick: r.startTick,
                order: 2,
                run: () => {
                    catching = true;
                },
            });
            events.push({
                tick: r.captureTick,
                order: 3,
                run: () => {
                    catching = false;
                    pending += capture;
                    commit(r.captureTick);
                    if (juice < minJuiceAfterCapture) {
                        set(r.captureTick, minJuiceAfterCapture);
                    }
                },
            });
        }
        events.sort((a, b) => a.tick - b.tick || a.order - b.order);
        for (const e of events) {
            e.run();
        }
        this.juiceSteps = steps;
    }

    private buildMessages(p: HudPlay): void {
        this.messages = [];
        if (p.tutorial || p.victoryLap) {
            return;
        }
        const text = this.info.text;
        p.sections.ends.slice(0, -1).forEach((end, i) => {
            const tick = end * ampTicksPerBar;
            if (p.skill !== insaneSkill) {
                this.messages.push({
                    tick,
                    text: text['ENERGY_BONUS'] ?? '',
                    durationMs: energyBonusMs,
                    scale: energyBonusScale,
                });
            }
            this.messages.push({
                tick: tick + stageTextDelayTicks,
                text: format(text['STAGE_COMPLETED'] ?? '', i + 2),
                durationMs: stageTextMs,
                scale: stageTextScale,
            });
        });
        for (const d of p.play.deploys) {
            this.messages.push({
                tick: d.tick,
                text: text[deployTokens[d.kind]] ?? '',
                durationMs: powerupTextMs,
                scale: 1,
            });
        }
        this.messages.sort((a, b) => a.tick - b.tick);
    }

    private shownScore(tick: number, ms: number): number {
        const p = this.hudPlay!;
        let shown = 0;
        this.runs.forEach((r, i) => {
            const at = r.captureTick * p.msPerTick;
            const next = this.runs[i + 1];
            if (
                at + scoreDelayMs < ms &&
                (next === undefined || at + scoreDelayMs < next.captureTick * p.msPerTick) &&
                r.captureTick <= tick
            ) {
                shown = r.score;
            }
        });
        return shown;
    }

    private juiceAt(tick: number): { level: number; previous: number; since: number } {
        let i = 0;
        while (i + 1 < this.juiceSteps.length && this.juiceSteps[i + 1].tick <= tick) {
            i++;
        }
        const s = this.juiceSteps[i];
        const prev = this.juiceSteps[i - 1];
        return { level: s.level, previous: prev?.level ?? s.level, since: s.tick };
    }

    private pollPanel(anim: Node | null, frame: number): boolean {
        anim?.setFrame(frame);
        return frame !== 0;
    }

    private pollPoints(tick: number, ms: number): void {
        const p = this.hudPlay!;
        const run = this.runs.find((r) => r.startTick <= tick && tick < r.captureTick) ?? null;
        const done = [...this.runs].reverse().find((r) => r.captureTick <= tick) ?? null;
        const swellOf = (r: Run, at: number, atMs: number) => {
            let n = 0;
            while (n < r.hits.length && r.hits[n].tick <= at) {
                n++;
            }
            const level = Math.min(n, meterFullGems) / meterFullGems;
            const frames = Math.floor(
                (atMs - r.hits[Math.max(n - 1, 0)].tick * p.msPerTick) / pollMs,
            );
            return {
                swell: Math.max(level + flashSwell - swellStep * frames, level),
                glow: Math.max(1 - glowStep * frames, 0),
            };
        };
        if (this.pointsText !== null) {
            this.pointsText.showing = run !== null;
        }
        if (this.multText !== null) {
            this.multText.showing =
                run !== null &&
                run.multiplier >= firstShownMultiplier &&
                this.multiplierFormat !== '';
        }
        if (run !== null) {
            const { swell, glow } = swellOf(run, tick, ms);
            this.pointsText?.setText(String(run.pending));
            this.multText?.setText(format(this.multiplierFormat, run.multiplier));
            setScale(this.pointsText, this.pointsScale * (swell * swellPart + restPart));
            const g = glow * glowBase + glowBase;
            this.multMat?.diffuse.set([g, g, g, 1]);
            if (this.coldMat !== null) {
                this.pointsMat?.diffuse.set(this.coldMat.diffuse);
            }
        }
        const exitFrame =
            done !== null ? (ms - done.captureTick * p.msPerTick) / exitMsPerFrame : exitRestFrame;
        const exiting = done !== null && exitFrame < exitLength;
        if (this.exitView !== null) {
            this.exitView.showing = exiting;
        }
        if (exiting && done !== null) {
            const { swell } = swellOf(done, done.captureTick, done.captureTick * p.msPerTick);
            this.exitText?.setText(String(done.pending * done.multiplier));
            setScale(this.exitText, this.pointsScale * (swell * swellPart + restPart));
            this.exitView!.setFrame(exitFrame);
        }
    }

    private pollEnergy(tick: number, ms: number, dtMs: number): void {
        const p = this.hudPlay!;
        const { level, previous, since } = this.juiceAt(tick);
        this.energyView?.setFrame(level * framesPerUnit);
        const zone = level >= highZone ? zoneHigh : level >= lowZone ? zoneMiddle : zoneLow;
        this.energyColor?.setFrame(zone * framesPerZone);
        const fadeMs = this.cfg.number('juice_ghost_fade_time', 0);
        const fading = level < previous && ms - since * p.msPerTick < fadeMs;
        if (this.ghost !== null) {
            this.ghost.showing = fading;
        }
        if (fading) {
            this.ghostAnim?.setFrame(previous * framesPerUnit);
            this.ghostFade?.setFrame(((ms - since * p.msPerTick) / fadeMs) * framesPerUnit);
        }
        const [lo, hi] = this.blinkRange;
        if (level <= hi) {
            const t = hi > lo ? (level - lo) / (hi - lo) : 0;
            this.blinkLeft -=
                dtMs * (this.blinkRate[0] + (this.blinkRate[1] - this.blinkRate[0]) * t);
            while (this.blinkLeft < 0) {
                this.blinkLeft += 1;
                this.barShowing = !this.barShowing;
            }
        } else {
            this.blinkLeft = 0;
            this.barShowing = true;
        }
        if (this.energyBar !== null) {
            this.energyBar.showing = this.barShowing;
        }
    }

    private pollLabel(tick: number): void {
        const p = this.hudPlay!;
        const instrument = p.song.tracks[p.play.trackAt(tick)]?.instrument ?? -1;
        this.labelText?.setText(this.info.text[instrumentTokens[instrument]] ?? '');
        const color = this.cfg.numbers(`inst_bg_color_${instrumentKeys[instrument]}`);
        if (color.length >= 4) {
            this.labelMat?.diffuse.set(color);
        }
    }

    private pollMessage(tick: number, ms: number): void {
        const p = this.hudPlay!;
        let m: Message | null = null;
        for (const x of this.messages) {
            if (x.tick <= tick) {
                m = x;
            }
        }
        const elapsed = m !== null ? ms - m.tick * p.msPerTick : Infinity;
        const showing = m !== null && elapsed - m.durationMs <= flyTimeMs;
        if (this.messageText !== null) {
            this.messageText.showing = showing;
        }
        if (!showing || m === null) {
            return;
        }
        this.messageText?.setText(m.text);
        setScale(this.messageText, m.scale);
        const frame =
            elapsed < flyTimeMs
                ? elapsed
                : elapsed < m.durationMs
                  ? flyTimeMs
                  : elapsed - m.durationMs + flyTimeMs;
        this.flight?.setFrame(frame);
    }

    /**
     * Poses the HUD. Does nothing before a song is set.
     *
     * @param tick Song position in ticks.
     * @param ms Song time in milliseconds.
     * @param dtMs Milliseconds since the last call.
     */
    public update(tick: number, ms: number, dtMs: number): void {
        const p = this.hudPlay;
        if (p === null) {
            return;
        }
        this.matAlways?.setFrame(ms);
        this.pollPoints(tick, ms);
        this.pollEnergy(tick, ms, dtMs);
        this.pollLabel(tick);
        this.pollMessage(tick, ms);
        this.futureAnim?.setFrame(Math.min(Math.max(tick / p.songTicks, 0), 1) * framesPerUnit);
        this.scoreText?.setText(String(this.shownScore(tick, ms)));
        this.pollPowerup(tick, ms);
    }

    private pollPowerup(tick: number, ms: number): void {
        const p = this.hudPlay!;
        const held = p.tutorial ? null : p.play.heldAt(tick);
        const icon = held !== null ? (this.powerupIcons[held.kind - 1] ?? null) : null;
        const sinceMs = held !== null ? ms - held.tick * p.msPerTick : Infinity;
        const slide =
            icon !== null ? Math.max(powerupHiddenFrame - sinceMs, 0) : powerupHiddenFrame;
        this.powerupSlide?.setFrame(slide);
        if (this.powerupMesh !== null) {
            this.powerupMesh.showing = slide !== powerupHiddenFrame;
        }
        if (this.powerupView !== null && icon !== null) {
            this.powerupView.draws = [icon];
            this.powerupView.anims = [icon];
            icon.showing = true;
            this.powerupView.setFrame(ms);
        }
        if (this.powerupName !== null) {
            this.powerupName.showing = icon !== null;
            if (held !== null) {
                this.powerupName.setText(this.info.text[powerupTokens[held.kind - 1]] ?? '');
            }
        }
    }

    /**
     * Draws the HUD after the scene.
     *
     * @param ctx Draw list for the frame.
     * @param tick Song position in ticks.
     * @param ms Song time in milliseconds.
     */
    public draw(ctx: DrawContext, tick: number, ms: number): void {
        const p = this.hudPlay;
        if (p === null || this.hudView === null) {
            return;
        }
        const parts =
            tick > showPartsTick && !p.tutorial ? slideFrame(ms - showPartsTick * p.msPerTick) : 0;
        const playParts = !p.song.remix ? parts : 0;
        const lap = p.victoryLap ? 0 : playParts;
        const label =
            !p.tutorial && !p.victoryLap && tick >= trackLabelTick
                ? slideFrame(ms - trackLabelTick * p.msPerTick)
                : 0;
        const show = (n: Node | null, on: boolean) => {
            if (n !== null) {
                n.showing = on;
            }
        };
        show(this.scoreMesh, this.pollPanel(this.scoreAnim, lap));
        show(this.energyView, this.pollPanel(this.energyAnim, lap));
        show(this.labelView, this.pollPanel(this.labelAnim, label));
        const songPos = this.pollPanel(this.songPosAnim, playParts);
        const avatar = this.pollPanel(this.freqAnim, parts);
        this.hudView.updateWorld(null);
        this.hudView.draw(ctx);
        if (songPos) {
            this.drawSongPos(ctx);
        }
        if (avatar) {
            this.freqView?.draw(ctx);
        }
        for (const b of this.messageBlurs) {
            b.draw(ctx);
        }
    }

    private drawSongPos(ctx: DrawContext): void {
        this.songPosView?.draw(ctx);
        const c = this.checkpoint;
        const parent = this.future?.trans ?? null;
        if (c?.trans != null) {
            for (const f of this.checkpoints) {
                for (let i = 0; i < 3; i++) {
                    c.trans.local[translationIndex + i] =
                        this.endPos[i] * f + this.startPos[i] * (1 - f);
                }
                c.updateWorld(parent);
                c.draw(ctx);
            }
        }
        this.ship?.draw(ctx);
    }
}
