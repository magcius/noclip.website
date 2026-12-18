import { Matrix43 } from '../Frequency/rnd.js';
import { DrawContext, Node, ParticleSysNode, TransAnimNode, World } from '../Frequency/scene.js';
import { DataArray, findArray, findNumbers } from './dta.js';
import { FreestyleType } from './midi.js';
import { GfxConfig, compose, identity, interpBasis, lerp, orthonormal } from './tunnel.js';

const defaults = {
    enterDelay: 480,
    center: [0, 0, 2],
    camOffset: [0, -4, 3],
    camLookOffset: [0, 0, 1],
    camWinOffset: [0, 0, 1],
    camWinLookOffset: [0, 0, 0],
};
const scratchFrame = 10000;
const neutralPose = 0.5;
const poseFrames = 1000;
const sampleRest = 500;
const flashLength = 500;
const up = [0, 0, 1];

function clamp01(x: number): number {
    return Math.min(Math.max(x, 0), 1);
}

/**
 * The freestyle of the solo player with the stick at rest. A won song's victory freestyle flies the
 * ship off along its win animation with the camera watching it go; any other freestyle turns the
 * ship into the freestylus ahead on the path, with the camera behind it.
 */
export class Freestyle {
    /** Whether the freestyle runs. */
    public active = false;
    /** Whether the freestyle rewards a won song. */
    public victory = false;
    private startTick = 0;
    private enterDelay: number;
    private center: number[];
    private camOffset: number[];
    private camLookOffset: number[];
    private camWinOffset: number[];
    private camWinLookOffset: number[];
    private freestylerScale: number;
    private flyOff: TransAnimNode | null;
    private view: Node | null;
    private tempo: Node | null;
    private flash: Node | null;
    private button: ParticleSysNode | null;
    private flashMs: number | null = null;

    constructor(
        world: World,
        cfg: GfxConfig,
        type: FreestyleType,
        private scrollScale: number,
    ) {
        const section = cfg.array('freestyle') ?? [];
        const sub = findArray(section, type === FreestyleType.Scratch ? 'scratch' : 'axe');
        const get = (k: string, fallback: number[]): number[] => {
            const v =
                sub !== null && findArray(sub, k) !== null
                    ? findNumbers(sub, k)
                    : findNumbers(section as DataArray, k);
            return fallback.map((x, i) => v[i] ?? x);
        };
        this.enterDelay = get('enter_delay', [defaults.enterDelay])[0];
        this.center = get('center', defaults.center).map((x) => x * scrollScale);
        this.camOffset = get('cam_offset', defaults.camOffset);
        this.camLookOffset = get('cam_look_offset', defaults.camLookOffset);
        this.camWinOffset = get('cam_win_offset', defaults.camWinOffset);
        this.camWinLookOffset = get('cam_win_look_offset', defaults.camWinLookOffset);
        this.freestylerScale = get('freestyler_scale', [1])[0];
        this.flyOff = world.find<TransAnimNode>('ship win fly-off.tnm');
        if (this.flyOff !== null) {
            this.flyOff.target = null;
        }
        this.view = world.find('freestylus.view');
        this.tempo = world.find('freestylus tempo.view');
        this.flash = world.find('freestylus flash.view');
        this.button = world.find<ParticleSysNode>('freestylus button 0.part');
        world
            .find('freestylus axe to scratch.mnm')
            ?.setFrame(type === FreestyleType.Scratch ? scratchFrame : 0);
        world.find('freestylus pitch.view')?.setFrame(neutralPose * poseFrames);
        world.find('freestylus color.mnm')?.setFrame(neutralPose * poseFrames);
        world.find('freestylus sample.tnm')?.setFrame(sampleRest);
        world.find('freestylus beamgrow.mnm')?.setFrame(0);
        const beams = world.find('freestylus beams.view');
        if (beams !== null) {
            beams.showing = false;
        }
    }

    /**
     * Starts the freestyle at a tick, assembling over the enter delay. A freestyle already running
     * with the same `victory` continues unchanged.
     *
     * @param tick Song tick of the start.
     * @param victory True for the victory fly-off, false for a freestyle with the freestylus.
     * @param ms Song time of the start in milliseconds, for the entry flash.
     */
    public start(tick: number, victory: boolean, ms: number): void {
        if (this.active && this.victory === victory) {
            return;
        }
        this.active = true;
        this.victory = victory;
        this.startTick = tick;
        this.flashMs = victory ? null : ms;
    }

    /** Ends the freestyle at once. */
    public stop(): void {
        this.active = false;
    }

    /**
     * Measures how far the ship and the camera have gone over to the freestyle.
     *
     * @param tick Song tick.
     * @returns Progress from 0 to 1, 0 when no freestyle runs.
     */
    public blend(tick: number): number {
        return this.active ? clamp01((tick - this.startTick) / this.enterDelay) : 0;
    }

    /** Whether the ship still shows. */
    public get showShip(): boolean {
        return !this.active || this.victory;
    }

    /**
     * Places the ship on the path for the freestyle.
     *
     * @param tick Song tick, for the victory fly-off.
     * @param path Path frame at `tick`.
     * @returns Ship transform before its scale.
     */
    public shipXfm(tick: number, path: Matrix43): Matrix43 {
        const m = identity();
        if (this.victory && this.flyOff !== null) {
            m.set(this.flyOff.evalFrame(tick - this.startTick));
        }
        for (let c = 0; c < 3; c++) {
            m[9 + c] = m[9 + c] * this.scrollScale + (this.victory ? 0 : this.center[c]);
        }
        return compose(m, path);
    }

    /**
     * Places the camera on the path for the freestyle.
     *
     * @param path Path frame of the current tick.
     * @returns Camera transform.
     */
    public camXfm(path: Matrix43): Matrix43 {
        const m = identity();
        const dir = this.victory
            ? this.camWinLookOffset
            : [this.camLookOffset[0], this.camLookOffset[1] + 1, this.camLookOffset[2]];
        orthonormal(m, dir, up);
        const offset = this.victory ? this.camWinOffset : this.camOffset;
        for (let c = 0; c < 3; c++) {
            m[9 + c] = offset[c] * this.scrollScale + (this.victory ? 0 : this.center[c]);
        }
        return compose(m, path);
    }

    /**
     * Draws the freestylus on the ship's frame, for a freestyle that is not a victory.
     *
     * @param ctx Draw list for the frame.
     * @param ship Ship node to attach to; nothing draws without its transform.
     * @param tick Song tick.
     * @param ms Song time in milliseconds.
     */
    public draw(ctx: DrawContext, ship: Node | null, tick: number, ms: number): void {
        if (!this.active || this.victory || ship?.trans == null || this.view?.trans == null) {
            return;
        }
        const s = this.blend(tick) * this.freestylerScale;
        this.view.trans.local.set(Float32Array.of(s, 0, 0, 0, s, 0, 0, 0, s, 0, 0, 0));
        this.view.setFrame(ms);
        this.tempo?.setFrame(tick);
        this.button?.emitRate.set([0, 0]);
        this.view.updateWorld(ship.trans);
        this.view.draw(ctx);
        if (this.flashMs === null || this.flash?.trans == null) {
            return;
        }
        const since = ms - this.flashMs;
        if (since >= flashLength) {
            this.flashMs = null;
            return;
        }
        const f = this.scrollScale;
        this.flash.trans.local.set(Float32Array.of(f, 0, 0, 0, f, 0, 0, 0, f, 0, 0, 0));
        this.flash.setFrame(since);
        this.flash.updateWorld(ship.trans);
        this.flash.draw(ctx);
    }
}

/**
 * Blends a transform's position and basis towards another.
 *
 * @param from Transform at 0.
 * @param to Transform at 1.
 * @param t Blend from 0 to 1.
 * @returns New transform; a copy of `from` when `t` is 0.
 */
export function blendXfm(from: Matrix43, to: Matrix43, t: number): Matrix43 {
    const m = from.slice();
    if (t === 0) {
        return m;
    }
    for (let c = 9; c < 12; c++) {
        m[c] = lerp(from[c], to[c], t);
    }
    interpBasis(from, to, m, t);
    return m;
}
