import { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import { ViewerRenderInput } from '../viewer.js';
import { FrequencyScene } from '../Frequency/render.js';
import { CamNode, CamState, DrawContext, Node, World, resetRandom } from '../Frequency/scene.js';
import { DataArray, findNumbers, findSymbol } from './dta.js';
import { Manager } from './rnd.js';

const enum Mode {
    In,
    Hold,
    Out,
}

const holdMs = 2000;

function firstCam(n: Node | null): CamNode | null {
    if (n === null || n instanceof CamNode) {
        return n;
    }
    for (const d of n.draws) {
        const c = firstCam(d);
        if (c !== null) {
            return c;
        }
    }
    return null;
}

/**
 * The launch vortex the play field flies through into a song. The run in, the wait while the song
 * loads, and the run out play in turn.
 */
export class VortexScene implements FrequencyScene {
    /** The scene's objects. */
    public world: World;
    private top: Node | null;
    private transition: Node | null;
    private ambient: Node | null;
    private wiggle: Node | null;
    private wiggleX: Node | null;
    private cam: CamNode | null = null;
    private inFrames: number[];
    private outFrames: number[];
    private mode = Mode.In;
    private modeStart = 0;
    private runStart = 0;
    private time = 0;
    private lastTime: number | null = null;

    constructor(manager: Manager, config: DataArray) {
        resetRandom();
        this.world = new World(manager);
        const view = (k: string) => this.world.find(findSymbol(config, k) ?? '');
        this.top = view('top_view');
        this.transition = view('transition_view');
        this.ambient = view('ambient_view');
        this.wiggle = view('wiggle');
        this.wiggleX = view('wiggle_x_anim');
        this.inFrames = findNumbers(config, 'start_frames');
        this.outFrames = findNumbers(config, 'end_frames');
        this.cam = firstCam(this.top);
    }

    private frame(): number {
        const elapsed = this.time - this.modeStart;
        const run = (frames: number[]) => {
            const length = Math.abs(frames[1] - frames[0]);
            return frames[0] + (frames[1] - frames[0]) * Math.min(elapsed / length, 1);
        };
        switch (this.mode) {
            case Mode.In:
                if (elapsed > Math.abs(this.inFrames[1] - this.inFrames[0])) {
                    this.start(Mode.Hold);
                }
                return run(this.inFrames);
            case Mode.Hold:
                if (elapsed > holdMs) {
                    this.start(Mode.Out);
                }
                return this.inFrames[1];
            case Mode.Out:
                if (elapsed > Math.abs(this.outFrames[1] - this.outFrames[0])) {
                    this.start(Mode.In);
                }
                return run(this.outFrames);
        }
    }

    private start(mode: Mode): void {
        this.mode = mode;
        this.modeStart = this.time;
        if (mode === Mode.In) {
            this.runStart = this.time;
        }
    }

    /**
     * Advances the run.
     *
     * @param viewerInput Viewer frame input with the clock in milliseconds.
     * @returns Draws for the frame.
     */
    public update(viewerInput: ViewerRenderInput): DrawContext {
        if (this.lastTime !== null) {
            this.time += viewerInput.time - this.lastTime;
        }
        this.lastTime = viewerInput.time;
        const frame = this.frame();
        if (this.mode !== Mode.Hold) {
            this.transition?.setFrame(frame);
        }
        this.ambient?.setFrame(this.time - this.runStart);
        this.wiggle?.trans?.local.set([1, 0, 0, 0, 1, 0, 0, 0, 1]);
        this.wiggleX?.setFrame(0);
        const ctx = new DrawContext();
        this.top?.updateWorld(null);
        this.top?.draw(ctx);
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
     * Gives the vortex camera.
     *
     * @returns Vortex camera state, or null when the world has no camera.
     */
    public followCamera(): CamState | null {
        return this.cam?.state() ?? null;
    }

    /**
     * Releases the scene's resources.
     *
     * @param _device Device the scene drew with; unused.
     */
    public destroy(_device: GfxDevice): void {}
}
