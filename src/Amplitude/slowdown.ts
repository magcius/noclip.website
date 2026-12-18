import { DrawContext, MeshNode, Node, TransAnimNode, World } from '../Frequency/scene.js';
import { Deploy } from './autoplay.js';

const overscan = 1.05;
const meshX = 0.5;
const meshZPerAspect = -0.5;
const animFrames = 1000;
const defaultAspect = 4 / 3;

/**
 * How a slow-mo changes the song's speed. Speed ramps down over the start ticks and back up over
 * the stop ticks after the slow-mo ends.
 */
export interface SlowdownRules {
    /** The song speed while slowed, as a multiple of full speed. */
    speed: number;
    /** Ticks to ramp from full speed down to the slowed speed. */
    startTicks: number;
    /** Ticks to ramp back to full speed after the slow-mo ends. */
    stopTicks: number;
}

/**
 * Gives the song's speed under the slow-mos deployed.
 *
 * @param deploys Slow-mo deploys in tick order; the last one active wins.
 * @param rules Slowed speed and ramp lengths.
 * @param tick Song tick.
 * @returns Speed as a multiple of full speed, 1 when no slow-mo applies.
 */
export function slowdownSpeed(deploys: Deploy[], rules: SlowdownRules, tick: number): number {
    let speed = 1;
    for (const d of deploys) {
        if (tick < d.tick || tick >= d.endTick + rules.stopTicks) {
            continue;
        }
        if (tick < d.tick + rules.startTicks) {
            speed = 1 + ((rules.speed - 1) * (tick - d.tick)) / rules.startTicks;
        } else if (tick < d.endTick) {
            speed = rules.speed;
        } else {
            speed = rules.speed + ((1 - rules.speed) * (tick - d.endTick)) / rules.stopTicks;
        }
    }
    return speed;
}

/** The screen overlay of a slow-mo, played from the deploy to the end of the slow-down. */
export class SlowdownOverlay {
    private mesh: MeshNode | null;
    private view: Node | null;
    private anim: Node | null;
    private transAnim: TransAnimNode | null;

    constructor(world: World, aspect = defaultAspect) {
        this.mesh = world.find<MeshNode>('slowdown overlay.mesh');
        this.view = world.find('slowdown temp.view');
        this.anim = world.find('slowdown overlay.mnm');
        this.transAnim = world.find<TransAnimNode>('slowdown overlay.tnm');
        const scale = Math.sqrt(aspect * aspect + 1) * overscan;
        const key = (this.transAnim?.keys.amp?.scaleKeys ?? [])[0];
        if (key !== undefined) {
            key.value.set([scale, scale, scale]);
        }
        this.translation = [meshX, 0, aspect * meshZPerAspect];
    }

    private translation: number[];

    /**
     * Draws the overlay of the last slow-mo deployed by a tick. The overlay lasts until the song is
     * back to full speed.
     *
     * @param ctx Draw list for the frame.
     * @param deploys Slow-mo deploys in tick order.
     * @param stopTicks Ticks to ramp back to full speed after a slow-mo ends.
     * @param tick Song tick.
     */
    public draw(ctx: DrawContext, deploys: Deploy[], stopTicks: number, tick: number): void {
        let last: Deploy | null = null;
        for (const d of deploys) {
            if (d.tick <= tick) {
                last = d;
            }
        }
        if (last === null || this.mesh === null) {
            return;
        }
        const stop = last.endTick + stopTicks;
        if (tick < stop) {
            this.anim?.setFrame((animFrames * (tick - last.tick)) / (stop - last.tick));
            this.transAnim?.setFrame(tick);
            const local = this.mesh.trans?.local;
            if (local !== undefined && (this.transAnim?.keys.amp?.transKeys.length ?? 0) === 0) {
                local.set(this.translation, 9);
            }
            this.mesh.updateWorld(null);
        }
        this.mesh.showing = true;
        const cam = ctx.cam;
        if (this.view !== null) {
            this.view.draw(ctx);
        } else {
            this.mesh.draw(ctx);
        }
        ctx.cam = cam;
    }
}
