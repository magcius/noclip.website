import { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import { SceneContext, SceneDesc } from '../SceneBase.js';
import * as UI from '../ui.js';
import { SceneGfx, ViewerRenderInput } from '../viewer.js';
import { FrequencyRenderer, FrequencyScene } from '../Frequency/render.js';
import {
    CamNode,
    CamState,
    DrawContext,
    Node,
    ParticleSysNode,
    World,
    resetRandom,
} from '../Frequency/scene.js';
import { DataArray, findNumbers, findPath } from './dta.js';
import { Manager } from './rnd.js';
import { fileCache, loadRnds } from './scenes.js';

const tunnelFile = 'tunnel/tunnel_new.rnd';
const stylusFile = 'tunnel/freestyle/freestylus.rnd';
const ticksPerBeat = 480;
const galleryBpm = 120;
const msPerMinute = 60000;
const ticksPerMs = (ticksPerBeat * galleryBpm) / msPerMinute;
const poseFrames = 1000;
const neutralPose = 0.5;
const beamsPlaying = 120;
const poseSpeed = 1;
const sampleRest = 500;
const axeFrame = 0;
const defaultCamOffset = [0, -20.5, 0.2];
const defaultLookOffset = [0, 0, -0.2];
const stylusCameraSpeedMult = 1 / 150;

type Vec3 = [number, number, number];

/**
 * Builds camera rows with Z up, as the game builds them.
 *
 * @param dir Direction to look along; need not be unit length.
 * @returns Right, forward, and up rows, nine numbers in all.
 */
export function lookRows(dir: Vec3): number[] {
    const yl = Math.hypot(...dir);
    const y: Vec3 = [dir[0] / yl, dir[1] / yl, dir[2] / yl];
    const xr: Vec3 = [y[1], -y[0], 0];
    const xl = Math.hypot(...xr);
    const x: Vec3 = [xr[0] / xl, xr[1] / xl, 0];
    const z: Vec3 = [
        x[1] * y[2] - x[2] * y[1],
        x[2] * y[0] - x[0] * y[2],
        x[0] * y[1] - x[1] * y[0],
    ];
    return [...x, ...y, ...z];
}

/**
 * The freestyle stylus of a solo guitar freestyle, played with the stick at rest under the tunnel's
 * lights.
 */
export class FreestylusScene implements FrequencyScene {
    /** The scene's objects. */
    public world: World;
    /** The free camera's speed relative to the viewer default, scaled to the stylus. */
    public cameraSpeedMult = stylusCameraSpeedMult;
    private view: Node | null;
    private tempo: Node | null;
    private beamGrow: Node | null;
    private beams: Node | null;
    private button: ParticleSysNode | null;
    private buttonRate: Float32Array;
    /** Whether a note is sustained, growing the beams and streaming the button particles. */
    public playing = false;
    private env: Node | null;
    private cam: CamState;
    private grow = 0;
    private time = 0;
    private lastTime: number | null = null;

    constructor(manager: Manager, gfx: DataArray) {
        resetRandom();
        this.world = new World(manager);
        const w = this.world;
        this.view = w.find('freestylus.view');
        this.tempo = w.find('freestylus tempo.view');
        this.beamGrow = w.find('freestylus beamgrow.mnm');
        this.beams = w.find('freestylus beams.view');
        this.button = w.find<ParticleSysNode>('freestylus button 0.part');
        this.buttonRate = this.button?.emitRate.slice() ?? new Float32Array(2);
        this.env = w.find('tunnel solo.env');
        w.find('freestylus axe to scratch.mnm')?.setFrame(axeFrame);
        w.find('freestylus pitch.view')?.setFrame(neutralPose * poseFrames);
        w.find('freestylus color.mnm')?.setFrame(neutralPose * poseFrames);
        w.find('freestylus sample.tnm')?.setFrame(sampleRest);
        const freestyle = findPath(gfx, 'solo', 'freestyle');
        const offset = freestyle !== null ? findNumbers(freestyle, 'cam_offset') : [];
        const look = freestyle !== null ? findNumbers(freestyle, 'cam_look_offset') : [];
        const [ox, oy, oz] = offset.length === 3 ? offset : defaultCamOffset;
        const [, , lz] = look.length === 3 ? look : defaultLookOffset;
        const world = Float32Array.of(...lookRows([0, 1, lz]), ox, oy, oz);
        this.cam = { ...w.find<CamNode>('tnl cam1')!.state(), world };
    }

    /**
     * Runs the stylus on the song clock.
     *
     * @param viewerInput Viewer frame input with the clock in milliseconds.
     * @returns Draws for the frame.
     */
    public update(viewerInput: ViewerRenderInput): DrawContext {
        if (this.lastTime !== null) {
            const dt = viewerInput.time - this.lastTime;
            this.time += dt;
            const target = this.playing ? beamsPlaying : 0;
            this.grow =
                this.grow < target
                    ? Math.min(target, this.grow + dt * poseSpeed)
                    : Math.max(target, this.grow - dt * poseSpeed);
        }
        this.lastTime = viewerInput.time;
        this.beamGrow?.setFrame(this.grow);
        if (this.beams !== null) {
            this.beams.showing = this.grow !== 0;
        }
        this.view?.setFrame(this.time);
        this.tempo?.setFrame(this.time * ticksPerMs);
        this.view?.updateWorld(null);
        this.button?.emitRate.set(this.playing ? this.buttonRate : [0, 0]);
        this.button?.setFrame(this.time);
        const ctx = new DrawContext();
        ctx.cam = this.cam;
        this.env?.draw(ctx);
        this.view?.draw(ctx);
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
     * Gives the freestyle camera.
     *
     * @returns Freestyle camera, never null.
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

class FreestylusRenderer extends FrequencyRenderer {
    private playing: UI.Checkbox | null = null;

    constructor(
        device: GfxDevice,
        private stylus: FreestylusScene,
        manager: Manager,
        loaded: Awaited<ReturnType<typeof loadRnds>>,
    ) {
        super(device, stylus, manager, loaded.resolver, new Map());
        this.sharedOptions.push({
            get: () => (stylus.playing ? 1 : 0),
            set: (v) => this.setPlaying(v !== 0),
        });
    }

    private setPlaying(on: boolean): void {
        this.stylus.playing = on;
        this.playing?.setChecked(on);
    }

    public createPanels(): UI.Panel[] {
        const panel = new UI.Panel();
        panel.customHeaderBackgroundColor = UI.COOL_BLUE_COLOR;
        panel.setTitle(UI.LAYER_ICON, 'Freestyle');
        const playing = new UI.Checkbox('Playing a note', this.stylus.playing);
        playing.onchanged = () => {
            this.stylus.playing = playing.checked;
            this.onstatechanged?.();
        };
        this.playing = playing;
        panel.contents.appendChild(playing.elem);
        return [panel];
    }
}

class FreestylusSceneDesc implements SceneDesc {
    constructor(
        public id: string,
        public name: string,
    ) {}

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const cache = await fileCache(context);
        const files = cache.manifest!.common.filter(
            (c) => c.path === tunnelFile || c.path === stylusFile,
        );
        const loaded = await loadRnds(
            cache,
            files.map((c) => ({ path: c.path, forceMerge: c.forceMerge })),
        );
        const scene = new FreestylusScene(loaded.manager, cache.manifest!.gfx);
        const r = new FreestylusRenderer(device, scene, loaded.manager, loaded);
        scene.world.getBitmap = (n) => r.textures.bitmap(n);
        return r;
    }
}

/** The freestyle stylus. */
export const freestylusSceneDesc = new FreestylusSceneDesc('Freestylus', 'Freestylus');
