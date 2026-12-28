import { quat } from 'gl-matrix';
import { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import InputManager from '../InputManager.js';
import { SceneContext, SceneDesc } from '../SceneBase.js';
import { SceneGfx, ViewerRenderInput } from '../viewer.js';
import {
    BitmapResolver,
    FrequencyRenderer,
    FrequencyScene,
    MovieTexture,
} from '../Frequency/render.js';
import { CamNode, CamState, DrawContext, Node, World, resetRandom } from '../Frequency/scene.js';
import { DataArray } from './dta.js';
import { FreqAvatar, FreqAvatars } from './freqs.js';
import { metaAvatarCamera, metaAvatarFar, metaAvatarNear, metaTicksPerMs } from './meta.js';
import { Gizmo } from './metaui.js';
import { Manager, decodeHmxBitmap } from './rnd.js';
import { BracketRepeat, FreqSwitcher, bindMovies, fileCache, loadRnds } from './scenes.js';

const gizmoFile = 'metagame/gizmo.rnd';
const translationIndex = 9;
const forwardAxis = 1;
const framingDistance = 420;
const projectorCameraSpeedMult = 1 / 4;

/** The front end's projector alone, showing the player's FreQ live as in the city. */
export class ProjectorScene implements FrequencyScene {
    /** The scene's objects. */
    public world: World;
    /** The free camera's speed relative to the viewer default, scaled to the projector. */
    public cameraSpeedMult = projectorCameraSpeedMult;
    private gizmo: Gizmo;
    private env: Node | null;
    private cam: CamNode | null;
    private time = 0;
    private lastTime: number | null = null;

    constructor(manager: Manager, freqScreen: DataArray) {
        resetRandom();
        this.world = new World(manager);
        this.gizmo = new Gizmo(this.world, freqScreen);
        this.gizmo.setTo(new Float32Array(3), quat.create());
        this.env = this.world.find('gizmo.env');
        this.cam = this.world.find<CamNode>('f2mg.cam');
        this.gizmo.poll(0, 0);
    }

    /**
     * Makes a FreQ the one the projector shows.
     *
     * @param avatar FreQ to show, or null for none.
     */
    public setFreq(avatar: FreqAvatar | null): void {
        avatar?.snapCamera(metaAvatarCamera, metaAvatarNear, metaAvatarFar);
        this.gizmo.setAvatar(avatar);
    }

    /**
     * Advances the projector and its FreQ on the front-end clock.
     *
     * @param viewerInput Viewer frame input with the clock in milliseconds.
     * @returns Draws for the frame.
     */
    public update(viewerInput: ViewerRenderInput): DrawContext {
        if (this.lastTime !== null) {
            this.time += viewerInput.time - this.lastTime;
        }
        this.lastTime = viewerInput.time;
        this.gizmo.poll(this.time, this.time * metaTicksPerMs);
        const ctx = new DrawContext();
        this.cam?.draw(ctx);
        this.env?.draw(ctx);
        this.gizmo.draw(ctx);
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
     * Gives the projector's camera.
     *
     * @returns Camera state, or null when the world has no camera.
     */
    public followCamera(): CamState | null {
        return this.cam?.state() ?? null;
    }

    /**
     * Gives the projector's camera, moved in to frame the projector.
     *
     * @returns Camera state, or null when the world has no camera.
     */
    public startCamera(): CamState | null {
        const cam = this.followCamera();
        if (cam === null) {
            return null;
        }
        cam.world[translationIndex + forwardAxis] = -framingDistance;
        return cam;
    }

    /**
     * Releases the scene's resources.
     *
     * @param _device Device the scene drew with; unused.
     */
    public destroy(_device: GfxDevice): void {}
}

class ProjectorRenderer extends FrequencyRenderer {
    private freqs: FreqSwitcher;
    private repeat: BracketRepeat;

    constructor(
        device: GfxDevice,
        scene: ProjectorScene,
        manager: Manager,
        bitmaps: BitmapResolver,
        movies: Map<string, MovieTexture>,
        avatars: FreqAvatars,
        freqIndex: number,
        private input: InputManager,
    ) {
        super(device, scene, manager, bitmaps, movies);
        this.freqs = new FreqSwitcher(avatars, freqIndex, (_name, avatar) => scene.setFreq(avatar));
        this.repeat = new BracketRepeat(input);
        this.sharedOptions.push({ get: () => this.freqs.index, set: (v) => this.freqs.select(v) });
    }

    /**
     * Switches FreQs on `{` and `}`, then draws the frame.
     *
     * @param device Device to render with.
     * @param viewerInput Viewer frame input with the clock in milliseconds.
     */
    public override render(device: GfxDevice, viewerInput: ViewerRenderInput): void {
        const step = this.repeat.poll(viewerInput.time);
        if (step !== null && step.shift && this.freqs.step(step.forward)) {
            this.onstatechanged?.();
        }
        super.render(device, viewerInput);
    }
}

class ProjectorSceneDesc implements SceneDesc {
    constructor(
        public id: string,
        public name: string,
    ) {}

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const cache = await fileCache(context);
        const manifest = cache.manifest!;
        const loaded = await loadRnds(cache, [{ path: gizmoFile, forceMerge: [] }]);
        const freqs = manifest.freqs;
        const avatars = new FreqAvatars(cache, freqs.avatar, freqs.prefabs, loaded.manager);
        const resolver: BitmapResolver = (tex) => {
            const data = avatars.bitmaps.get(tex.name);
            return data !== undefined ? decodeHmxBitmap(data) : loaded.resolver(tex);
        };
        const scene = new ProjectorScene(loaded.manager, manifest.meta.ui.freqScreen);
        const freqIndex = Math.max(
            0,
            freqs.prefabs.findIndex((p) => !p.locked),
        );
        const r = new ProjectorRenderer(
            device,
            scene,
            loaded.manager,
            resolver,
            bindMovies(scene.world, loaded.movies),
            avatars,
            freqIndex,
            context.inputManager,
        );
        scene.world.getBitmap = (n) => r.textures.bitmap(n);
        return r;
    }
}

/** The FreQ projector. */
export const projectorSceneDesc = new ProjectorSceneDesc('Projector', 'Projector');
