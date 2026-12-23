import { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import { ViewerRenderInput } from '../viewer.js';
import { identity43 } from '../Frequency/anim.js';
import { FrequencyScene } from '../Frequency/render.js';
import { CamState, DrawContext, Node, World, resetRandom } from '../Frequency/scene.js';
import { Manager } from './rnd.js';

/** The ship colour codes, for the solo ship and then one per player of a multiplayer game. */
export const shipColors = ['s', 'g', 'p', 'r', 'y'];

const spacing = 1.1;
const ticksPerMs = 0.96;
const cameraFov = (50 * Math.PI) / 180;
const cameraNear = 0.05;
const cameraFar = 100;
const cameraBack = 4.6;
const cameraHeight = 2.6;
const galleryCameraSpeedMult = 1 / 600;

/** Every ship the game has, side by side, with their idle animations running. */
export class ShipsScene implements FrequencyScene {
    /** The scene's objects. */
    public world: World;
    /** The free camera's speed relative to the viewer default, scaled to the ships. */
    public cameraSpeedMult = galleryCameraSpeedMult;
    private ships: Node[] = [];
    private env: Node | null;
    private all: Node | null;
    private cam: CamState;
    private time = 0;
    private lastTime: number | null = null;

    constructor(manager: Manager) {
        resetRandom();
        this.world = new World(manager);
        const w = this.world;
        this.env = w.find('ship.env');
        this.all = w.find('ship all.anim');
        shipColors.forEach((c, i) => {
            const view = w.find(`ship_${c}.view`);
            if (view?.trans == null) {
                return;
            }
            const local = identity43();
            local[9] = (i - (shipColors.length - 1) / 2) * spacing;
            view.trans.local.set(local);
            view.trans.parent = null;
            const hidden = new Set([
                `ship bumper_${c}.blur`,
                `ship bumper_${c}.ps`,
                `scratch ribbon_${c}.line`,
            ]);
            view.draws = view.draws.filter((d) => !hidden.has(d.name));
            w.find(`ship fx_${c}.view`)?.trans?.local.set(identity43());
            this.ships.push(view);
        });
        const pitch = Math.atan2(cameraHeight, cameraBack);
        const c = Math.cos(pitch);
        const sn = Math.sin(pitch);
        this.cam = {
            world: Float32Array.of(1, 0, 0, 0, c, -sn, 0, sn, c, 0, -cameraBack, cameraHeight),
            near: cameraNear,
            far: cameraFar,
            fov: cameraFov,
            screenRect: Float32Array.of(0, 0, 1, 1),
            zRange: Float32Array.of(0, 1),
        };
    }

    /**
     * Advances the idle animations.
     *
     * @param viewerInput Viewer frame input with the clock in milliseconds.
     * @returns Draws for the frame.
     */
    public update(viewerInput: ViewerRenderInput): DrawContext {
        if (this.lastTime !== null) {
            this.time += viewerInput.time - this.lastTime;
        }
        this.lastTime = viewerInput.time;
        this.all?.setFrame(this.time * ticksPerMs);
        const ctx = new DrawContext();
        ctx.cam = this.cam;
        this.env?.draw(ctx);
        for (const view of this.ships) {
            view.setFrame(this.time);
            view.updateWorld(null);
            view.draw(ctx);
        }
        return ctx;
    }

    /**
     * Gives the clear colour.
     *
     * @returns Opaque black as RGBA from 0 to 1.
     */
    public clearColor(): Float32Array {
        return Float32Array.of(0, 0, 0, 1);
    }

    /**
     * Gives the gallery camera.
     *
     * @returns Fixed gallery camera, never null.
     */
    public followCamera(): CamState | null {
        return this.cam;
    }

    /**
     * Releases the scene's resources.
     *
     * @param _device Device the scene drew with; unused.
     */
    public destroy(_device: GfxDevice): void {}
}
