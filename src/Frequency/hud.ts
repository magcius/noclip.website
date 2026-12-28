import { TransNode } from './anim.js';
import { PlayMap } from './gems.js';
import { Instrument, ticksPerBar } from './midi.js';
import * as Rnd from './rnd.js';
import {
    CamNode,
    Geometry,
    MatAnimNode,
    MeshAnimNode,
    MeshNode,
    Node,
    TextNode,
    World,
} from './scene.js';
import { Powerup, SoloEvents, TrackKind } from './solo.js';

const layoutName = 'HUD1';
const keptDraws = new Set(['hud.cam', 'hud.env']);
const shownParts = [
    'score0.mesh',
    'track0.mesh',
    'pup0.mesh',
    'energy.mesh',
    'pos.view',
    'freq0.mesh',
    'countdown0.blur',
    'pts_exit0.view',
    'pts0.txt',
    'ptsmult0.txt',
].map((n) => `${layoutName} ${n}`);
const playerColor = 'green';
const playerHudColor = [0, 1, 0, 1];

const assemblyTo = 100;
const rampMs = 480;
const labelSwapFrame = 100;
const scoreRedrawMs = 600;
const energyFramesPerLevel = 100;
const emptyLevel = 0.01;
const lowLevel = 0.2;
const blinkPeriod = 240;
const blinkShown = 120;
const freqIconFrames = 500;
const pulseLead = 80;
const pulseLoop = 480;
const pulseJuice = 0.85;
const countdownLead = 100;
const largestCount = 9;
const messageFade = 250;
const resultScale = 2;
const resultHold = 3000;
const messageScale = 1;
const messageHold = 1500;
const powerupNames: { [k: number]: string } = {
    [Powerup.Autocatcher]: 'AUTOCATCHER',
    [Powerup.Multiplier]: 'MULTIPLIER',
};
const powerupViews: { [k: number]: string } = {
    [Powerup.Autocatcher]: 'HUD pup auto0.view',
    [Powerup.Multiplier]: 'HUD pup mult0.view',
};
const winText = 'YOU WIN';
const freestyleText = 'FREESTYLE\n\nPress the START button to exit';
const exitRestFrame = 100;
const exitFrom = 0;
const exitTo = 100;
const bankFrom = 200;
const bankTo = 300;
const flashDecay = 0.2;
const pulseDecay = 0.05;
const pulseLift = 0.25;
const half = 0.5;
const positionWidth = 450;
const blockMargin = 21;
const widthVertex = 7;
const otherScale = 1.1;
const currentScale = 1.85;
const translationIndex = 9;

const instrumentNames: { [k: number]: string } = {
    [Instrument.Drums]: 'DRUMS',
    [Instrument.Bass]: 'BASS',
    [Instrument.Synth]: 'SYNTH',
    [Instrument.Guitar]: 'GUITAR',
    [Instrument.Vocal]: 'VOCAL',
    [Instrument.Fx]: 'FX',
};
const kindNames: { [k: string]: string } = { axe: 'AXE', scratch: 'SCRATCH', vocal: 'VOCAL' };

function unfilter(node: Node, frame: number): number {
    const f = node.filters[0]?.filter;
    return f !== undefined && f.type === Rnd.FilterType.ScaleOffset && f.params[0] !== 0
        ? (frame - f.params[1]) / f.params[0]
        : frame;
}

class AnimRun {
    private start: number | null = null;
    private from = 0;
    private to = 0;
    private idle = true;

    constructor(private anim: Node | null) {}

    public play(from: number, to: number): void {
        if (this.anim === null) {
            return;
        }
        this.from = unfilter(this.anim, from);
        this.to = unfilter(this.anim, to);
        this.start = null;
        this.idle = false;
    }

    public update(time: number): boolean {
        if (this.idle || this.anim === null) {
            return false;
        }
        this.start ??= time;
        const frame = this.from + (time - this.start);
        if (this.to <= frame) {
            this.idle = true;
            this.anim.setFrame(this.to);
            return false;
        }
        this.anim.setFrame(frame);
        return true;
    }
}

interface Block {
    mesh: MeshNode;
    frame: number;
}

/**
 * FreQuency solo in-game HUD built from the game's HUD scene and driven by autoplay events. The HUD
 * shows the score, the phrase points and multiplier (with the points flying off on a capture), the
 * energy meter, the song position, the track label, the FreQ badge, and the countdown to the song
 * end.
 */
export class FreqHud implements SoloEvents {
    private hudView: Node | null;
    private layout: Node | null;
    private assembly: Node | null;
    private labelSwap: Node | null;
    private scoreText: TextNode | null;
    private trackText: TextNode | null;
    private energyBar: Node | null;
    private energyAnim: Node | null;
    private freqAnim: Node | null;
    private freqPulse: MatAnimNode | null;
    private countdownBlur: Node | null;
    private countdownText: TextNode | null;
    private countdownAnim: Node | null;
    private pointsText: TextNode | null;
    private multText: TextNode | null;
    private exitView: Node | null;
    private exitText: TextNode | null;
    private exit: AnimRun;
    private blocks: Block[] = [];
    private posView: Node | null;
    private trackNames: string[];
    private showingHud = true;

    private start: number | null = null;
    private scoreValue = 0;
    private scoreChanged: number | null = null;
    private scoreChangedPending = false;
    private level = 0;
    private pulsing = false;
    private loop = -1;
    private shownCount = -1;
    private countChanged = 0;
    private flash = 0;
    private pulse = 0;
    private pulseRest = 0;
    private points = 0;
    private pointsShowing = false;
    private hot = false;
    private bar = Number.NEGATIVE_INFINITY;
    private textKeys = new Map<TextNode, string>();
    private messageText: TextNode | null;
    private messageAnim: Node | null;
    private messageBlur: Node | null;
    private messageFontSize = 0;
    private messageStart: number | null = null;
    private messageHold = 0;
    private messageActive = false;
    private genText: TextNode | null;
    private pupView: Node | null;

    constructor(
        private world: World,
        private playMap: PlayMap,
        instruments: Instrument[],
        kinds: TrackKind[],
        private endBar: number,
    ) {
        const w = world;
        const find = (n: string) => w.find(`${layoutName} ${n}`);
        this.hudView = w.find('hud.view');
        this.layout = w.find('hud1.view');
        const cam = w.find<CamNode>('hud.cam');
        if (cam !== null) {
            cam.fixedToScreen = true;
        }
        if (this.layout !== null) {
            this.layout.anims = this.layout.anims.filter(
                (a) => a.name !== `${layoutName} test.anim`,
            );
            for (const d of this.layout.draws) {
                d.showing = keptDraws.has(d.name) || shownParts.includes(d.name);
            }
        }
        this.pupView = find('pup0.view');
        const stick = find('analog_stick.mesh');
        if (stick !== null) {
            stick.showing = false;
        }
        this.assembly = find('assembly.view');
        this.labelSwap = find('label swap.tnm');
        this.scoreText = w.find<TextNode>(`${layoutName} score0.txt`);
        const scoreFont = this.scoreText?.font;
        if (scoreFont) {
            scoreFont.mat = `HUD score font ${playerColor}.mat`;
        }
        this.trackText = w.find<TextNode>(`${layoutName} track0.txt`);
        this.energyBar = find('energy bar.mesh');
        this.energyAnim = find('energy bar.msnm');
        this.freqAnim = find('freq0.tnm');
        const freqMat = w.mat('HUD freq0.mat');
        if (freqMat !== null) {
            freqMat.emissive.set(playerHudColor);
        }
        const freqMesh = w.find<MeshNode>(`${layoutName} freq0.mesh`);
        if (freqMesh !== null && freqMat !== null) {
            freqMesh.mat = freqMat;
        }
        this.freqPulse = w.find<MatAnimNode>('HUD freq pulse.mnm');
        this.countdownBlur = find('countdown0.blur');
        this.countdownText = w.find<TextNode>(`${layoutName} countdown0.txt`);
        this.countdownAnim = find('countdown0.tnm');
        this.pointsText = w.find<TextNode>(`${layoutName} pts0.txt`);
        this.multText = w.find<TextNode>(`${layoutName} ptsmult0.txt`);
        this.exitView = find('pts_exit0.view');
        this.exitText = w.find<TextNode>(`${layoutName} pts_exit0.txt`);
        this.exit = new AnimRun(this.exitView);
        this.posView = find('pos.view');
        this.messageText = w.find<TextNode>(`${layoutName} textmsg0.txt`);
        this.messageAnim = find('textmsg0.tnm');
        this.messageBlur = find('textmsg0.blur');
        this.messageFontSize = this.messageText?.font?.size ?? 0;
        this.genText = w.find<TextNode>('HUD genmsg.txt');
        this.trackNames = kinds.map(
            (k, i) => kindNames[k] ?? instrumentNames[instruments[i]] ?? '',
        );
        this.buildPosition();
        this.reset();
    }

    private buildPosition(): void {
        const view = this.posView;
        const template = this.world.find<MeshNode>('HUD pos_norm.mesh');
        const anim = this.world.find<MeshAnimNode>('HUD pos.msnm');
        if (
            view === null ||
            view.trans === null ||
            template === null ||
            template.geometry === null ||
            anim === null
        ) {
            return;
        }
        view.trans.origin = new Float32Array(3);
        for (const c of view.trans.children) {
            c.parent = null;
        }
        view.trans.children = [];
        view.draws = [];
        const sections = this.playMap.pattern.length;
        const frame = Math.trunc(positionWidth / sections) - blockMargin;
        let x = 0;
        for (let i = 0; i < sections; i++) {
            const mesh = new MeshNode(this.world, template.data);
            const g = template.geometry;
            mesh.geometry = new Geometry(g.verts.slice(), g.faces, g.edges);
            mesh.mat = template.mat;
            mesh.trans = new TransNode(`${template.name} ${i}`, template.data.trans);
            anim.mesh = mesh;
            anim.setFrame(frame);
            const width = mesh.geometry.verts[widthVertex * Rnd.meshVertexFloats + 1];
            mesh.trans.local.set([0, x, 0], translationIndex);
            mesh.trans.parent = view.trans;
            view.trans.children.push(mesh.trans);
            view.draws.push(mesh);
            this.blocks.push({ mesh, frame });
            x += width;
        }
        anim.mesh = template;
    }

    private updatePosition(bar: number): void {
        const current = bar >= 0 ? this.playMap.patternIndex(bar) : -1;
        this.blocks.forEach((b, i) => {
            const m = b.mesh.trans!.local;
            const scale = i === current ? currentScale : otherScale;
            m.set([scale, 0, 0, 0, 1, 0, 0, 0, 1], 0);
            const mat =
                i < current ? 'pos_past.mat' : i === current ? 'pos_current.mat' : 'pos_norm.mat';
            b.mesh.mat = this.world.mat(mat);
        });
    }

    /**
     * Shows or hides the whole HUD.
     *
     * @param showing Whether the HUD shows.
     */
    public setShowing(showing: boolean): void {
        this.showingHud = showing;
        if (this.hudView !== null) {
            this.hudView.draws = showing && this.layout !== null ? [this.layout] : [];
        }
    }

    /** Starts the HUD over for a song played from its intro. */
    public reset(): void {
        this.start = null;
        this.scoreValue = 0;
        this.scoreChanged = null;
        this.scoreChangedPending = false;
        this.setText(this.scoreText, '0');
        this.level = 0;
        this.pulsing = false;
        this.loop = -1;
        this.shownCount = -1;
        this.flash = this.pulse = this.pulseRest = 0;
        this.pointsShowing = false;
        this.hot = false;
        this.bar = Number.NEGATIVE_INFINITY;
        this.exit.play(exitRestFrame, exitRestFrame);
        for (const n of [
            this.pointsText,
            this.multText,
            this.countdownBlur,
            this.messageText,
            this.genText,
        ]) {
            if (n !== null) {
                n.showing = false;
            }
        }
        if (this.messageBlur !== null) {
            this.messageBlur.showing = true;
        }
        this.messageStart = null;
        this.messageActive = false;
        this.showPowerup(Powerup.None);
        this.setShowing(this.showingHud);
    }

    private setText(t: TextNode | null, text: string): void {
        if (t !== null && this.textKeys.get(t) !== text) {
            this.textKeys.set(t, text);
            t.setText(text);
        }
    }

    private setColor(t: TextNode | null, color: ArrayLike<number>): void {
        if (t === null) {
            return;
        }
        const c = t.data.color;
        if ([0, 1, 2, 3].every((i) => c[i] === color[i])) {
            return;
        }
        t.data = { ...t.data, color: Float32Array.from(color) };
        t.setText(t.text);
    }

    /**
     * Shows the track the player moved onto and banks the phrase points.
     *
     * @param track Track index.
     */
    public trackSelected(track: number): void {
        this.setText(this.trackText, this.trackNames[track] ?? '');
        this.bank();
    }

    private bank(): void {
        if (this.pointsShowing) {
            this.setText(this.exitText, `${this.points}`);
            this.exit.play(bankFrom, bankTo);
        }
        if (this.pointsText !== null) {
            this.pointsText.showing = false;
        }
        this.pointsShowing = false;
        this.pulseRest = 0;
    }

    /**
     * Shows the points the phrase is worth and its multiplier.
     *
     * @param points Points the phrase is worth; 0 shows nothing.
     * @param multiplier Current score multiplier.
     */
    public beginPhrase(points: number, multiplier: number): void {
        if (points === 0) {
            return;
        }
        this.points = points;
        this.setText(this.pointsText, `${points}`);
        if (this.pointsText !== null) {
            this.pointsText.showing = true;
        }
        this.flash = 0;
        this.pointsShowing = true;
        this.pulseRest = 0;
        this.multiplier(multiplier);
    }

    /**
     * Pulses the phrase points as the player catches through the phrase. The last gem does not
     * pulse.
     *
     * @param caught Gems caught in the phrase before this gem.
     * @param total Gems in the phrase.
     */
    public caught(caught: number, total: number): void {
        if (total !== 0 && caught + 1 < total) {
            this.pulseRest = caught / total;
            this.pulse = this.pulseRest + pulseLift;
            this.flash = 1;
        }
    }

    /**
     * Flies the captured phrase's points off.
     *
     * @param score Points the phrase earned; 0 shows nothing.
     */
    public captured(score: number): void {
        if (score === 0) {
            return;
        }
        if (this.pointsText !== null) {
            this.pointsText.showing = false;
        }
        this.pointsShowing = false;
        this.flash = 1;
        this.pulseRest = 0;
        this.setText(this.exitText, `${score}`);
        this.exit.play(exitFrom, exitTo);
    }

    /**
     * Shows the multiplier above one.
     *
     * @param multiplier Current score multiplier; 1 hides the text.
     */
    public multiplier(multiplier: number): void {
        this.setText(this.multText, `x${multiplier}`);
        if (this.multText !== null) {
            this.multText.showing = multiplier > 1;
        }
    }

    private showPowerup(kind: Powerup): void {
        const container = this.pupView;
        if (container === null) {
            return;
        }
        const view = kind !== Powerup.None ? this.world.find(powerupViews[kind]) : null;
        container.draws = view !== null ? [view] : [];
        container.anims = view !== null ? [view] : [];
        container.showing = view !== null;
        if (view !== null && view.trans !== null && container.trans !== null) {
            view.showing = true;
            view.trans.parent = container.trans;
            container.trans.children = [view.trans];
        }
    }

    /**
     * Shows the powerup the player took and announces it.
     *
     * @param kind Powerup taken.
     */
    public powerupCaught(kind: Powerup): void {
        this.showPowerup(kind);
        this.showMessage(`${powerupNames[kind]}\nCAPTURED`, messageScale, messageHold);
    }

    /**
     * Clears the powerup the player used and announces it.
     *
     * @param kind Powerup used.
     */
    public powerupDeployed(kind: Powerup): void {
        this.showPowerup(Powerup.None);
        this.showMessage(`${powerupNames[kind]}\nDEPLOYED`, messageScale, messageHold);
    }

    /** Shows the result over the track and the freestyle prompt. */
    public won(): void {
        this.showMessage(winText, resultScale, resultHold);
        this.messageActive = this.messageText !== null;
        if (this.genText !== null) {
            this.setText(this.genText, freestyleText);
            this.genText.showing = true;
        }
    }

    private showMessage(text: string, scale: number, hold: number): void {
        const t = this.messageText;
        if (t === null || this.messageActive) {
            return;
        }
        const font = t.font;
        if (font !== null) {
            font.size = this.messageFontSize * scale;
        }
        this.textKeys.delete(t);
        this.setText(t, text);
        t.showing = true;
        this.messageHold = hold;
        this.messageStart = Infinity;
        this.messageAnim?.setFrame(0);
    }

    private updateMessage(time: number): void {
        if (this.messageStart === null) {
            return;
        }
        if (this.messageStart === Infinity) {
            this.messageStart = time;
        }
        const elapsed = time - this.messageStart;
        if (elapsed < messageFade) {
            this.messageAnim?.setFrame(elapsed);
        } else if (elapsed < this.messageHold) {
            this.messageAnim?.setFrame(messageFade);
        } else {
            this.messageAnim?.setFrame(elapsed - this.messageHold + messageFade);
        }
        if (elapsed - this.messageHold > messageFade) {
            this.messageActive = false;
            this.messageStart = null;
            if (this.messageText !== null) {
                this.messageText.showing = false;
            }
        }
    }

    /**
     * Redraws the score after the game's delay.
     *
     * @param score New total score.
     */
    public score(score: number): void {
        this.scoreValue = score;
        this.scoreChangedPending = true;
    }

    /**
     * Fills the energy meter and pulses the FreQ badge when it is nearly full.
     *
     * @param fraction Juice as a fraction of its ceiling, from 0 to 1.
     */
    public juice(fraction: number): void {
        this.level = fraction;
        this.pulsing = fraction > pulseJuice;
    }

    /**
     * Animates the HUD. A hidden HUD does not animate.
     *
     * @param tick Current song tick.
     * @param time Current song time in milliseconds.
     */
    public update(tick: number, time: number): void {
        if (!this.showingHud) {
            return;
        }
        this.start ??= time;
        this.layout?.setFrame(time);
        this.assembly?.setFrame(
            Math.min(Math.max((time - this.start) / rampMs, 0), 1) * assemblyTo,
        );
        this.labelSwap?.setFrame(labelSwapFrame);
        const bar = Math.floor(tick / ticksPerBar);
        if (bar !== this.bar) {
            this.bar = bar;
            this.updatePosition(bar);
        }
        if (this.scoreChangedPending) {
            this.scoreChanged = time;
            this.scoreChangedPending = false;
        }
        if (this.scoreChanged !== null && time - this.scoreChanged > scoreRedrawMs) {
            this.setText(this.scoreText, `${this.scoreValue}`);
            this.scoreChanged = null;
        }
        this.energyAnim?.setFrame(this.level * energyFramesPerLevel);
        if (this.energyBar !== null) {
            this.energyBar.showing =
                this.level >= emptyLevel &&
                (this.level >= lowLevel || Math.trunc(tick) % blinkPeriod < blinkShown);
        }
        this.freqAnim?.setFrame(Math.min(tick, freqIconFrames));
        const pulseFrame = tick + pulseLead;
        if (this.pulsing) {
            this.loop = Math.trunc(pulseFrame / pulseLoop);
        }
        if (this.freqPulse !== null) {
            this.freqPulse.mat = this.world.mat('HUD freq0.mat');
            this.freqPulse.setFrame(pulseFrame - this.loop * pulseLoop);
        }
        this.updateCountdown(tick);
        this.updatePoints(time);
        this.updateMessage(time);
        this.layout?.updateWorld(null);
    }

    private updateCountdown(tick: number): void {
        const count = this.endBar - Math.trunc((tick + countdownLead) / ticksPerBar);
        const showing = count >= 1 && count <= largestCount;
        if (this.countdownBlur !== null) {
            this.countdownBlur.showing = showing;
        }
        if (!showing) {
            return;
        }
        if (count !== this.shownCount) {
            this.shownCount = count;
            this.setText(this.countdownText, `${count}`);
            this.countChanged = tick;
        }
        this.countdownAnim?.setFrame(tick - this.countChanged);
    }

    private updatePoints(time: number): void {
        if (this.exitView !== null) {
            this.exitView.showing = this.exit.update(time);
        }
        const scale = this.pulse * half + half;
        this.pointsText?.trans?.local.set([scale, 0, 0, 0, 1, 0, 0, 0, scale], 0);
        const brightness = this.flash * half + half;
        this.setColor(this.pointsText, [brightness, brightness, brightness, 1]);
        const mat = this.world.mat(this.hot ? 'HUD ptstmphot.mat' : 'HUD ptstmp.mat');
        if (mat !== null) {
            this.setColor(this.multText, mat.emissive);
        }
        this.flash = Math.max(this.flash - flashDecay, 0);
        this.pulse = Math.max(this.pulse - pulseDecay, this.pulseRest);
    }
}
