import { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import { ViewerRenderInput } from '../viewer.js';
import { transformPoint43 } from './anim.js';
import { FrequencyScene } from './render.js';
import * as Rnd from './rnd.js';
import {
    BlurNode,
    CamNode,
    CamState,
    DrawContext,
    MeshNode,
    Node,
    TransAnimNode,
    World,
    resetRandom,
} from './scene.js';

/** A front-end panel shown on its own. */
export interface PanelModel {
    /** The panel's screen name, also the prefix of its entrance animation. */
    screen: string;
    /** The panel's file name without its extension. */
    container: string;
    /** The views the front end animates while the panel idles. */
    idleViews: string[];
    /** The environment that lights the panel. */
    environ: string;
}

const frameRate = 500;
const panelCameraSpeedMult = 1 / 500;
const firstFrame = 1;
const millisecondsPerSecond = 1000;
const enterAnimSuffix = '_EE.anim';
const viewSuffix = '.view';
const clearColor = Float32Array.of(0, 0, 0, 1);
const framingMargin = 1.2;
const forwardRow = 3;
const translationRow = 9;

function transAnimEnd(a: Rnd.TransAnim): number {
    const last = (keys: Rnd.VecKey[]) => (keys.length !== 0 ? keys[keys.length - 1].frame : 0);
    return Math.max(last(a.transKeys), last(a.rotKeys), last(a.scaleKeys));
}

function frameEnd(node: Node): number {
    let end = 0;
    for (const a of node.anims) {
        end = Math.max(end, a instanceof TransAnimNode ? transAnimEnd(a.keys) : frameEnd(a));
    }
    return end;
}

function collectMeshes(node: Node, out: MeshNode[]): void {
    if (node instanceof MeshNode && node.vertsOwner.geometry !== null) {
        out.push(node);
    } else if (node instanceof BlurNode && node.mesh !== null) {
        collectMeshes(node.mesh, out);
    }
    for (const d of node.draws) {
        collectMeshes(d, out);
    }
}

/** A front-end panel entering, then idling as the front end drives it, seen through its camera. */
export class PanelScene implements FrequencyScene {
    /** The scene's objects. */
    public world: World;
    /** The free camera's speed relative to noclip's default. */
    public cameraSpeedMult = panelCameraSpeedMult;
    private view: Node | null;
    private enterAnim: Node | null;
    private environ: Node | null;
    private idleViews: Node[];
    private cam: CamNode | null = null;
    private enterEnd: number;
    private enterStart = firstFrame;
    private entering = true;
    private frame = firstFrame;
    private lastTime: number | null = null;

    constructor(manager: Rnd.Manager, model: PanelModel) {
        resetRandom();
        this.world = new World(manager);
        const w = this.world;
        this.view = w.find(model.container + viewSuffix);
        this.enterAnim = w.find(model.screen + enterAnimSuffix);
        this.environ = w.find(model.environ);
        this.idleViews = model.idleViews.map((n) => w.find(n)).filter((n): n is Node => n !== null);
        for (const d of this.view?.draws ?? []) {
            if (d instanceof CamNode) {
                this.cam = d;
            }
        }
        this.enterEnd = this.enterAnim !== null ? frameEnd(this.enterAnim) : 0;
        this.enterAnim?.setFrame(this.enterEnd);
    }

    /**
     * Advances the front-end clock.
     *
     * @param viewerInput Viewer state whose time in milliseconds drives the clock.
     * @returns Draws for the frame.
     */
    public update(viewerInput: ViewerRenderInput): DrawContext {
        if (this.lastTime !== null) {
            this.frame += (frameRate * (viewerInput.time - this.lastTime)) / millisecondsPerSecond;
        }
        this.lastTime = viewerInput.time;
        if (this.entering) {
            this.enterAnim?.setFrame(this.enterStart + this.enterEnd - this.frame);
            if (this.enterStart + this.enterEnd < this.frame) {
                this.entering = false;
            }
        } else {
            for (const v of this.idleViews) {
                v.setFrame(this.frame);
            }
        }
        this.view?.updateWorld(null);
        const ctx = new DrawContext();
        this.environ?.draw(ctx);
        this.view?.draw(ctx);
        return ctx;
    }

    /**
     * Gets the clear colour.
     *
     * @returns RGBA clear colour; callers must not change it.
     */
    public clearColor(): Float32Array {
        return clearColor;
    }

    /**
     * Gets the panel's camera.
     *
     * @returns Camera state, or null when the panel has no camera.
     */
    public followCamera(): CamState | null {
        return this.cam?.state() ?? null;
    }

    /**
     * Gets the panel's camera, moved to frame the panel at rest.
     *
     * @returns Camera state, or null when the panel has no camera or view.
     */
    public startCamera(): CamState | null {
        if (this.cam === null || this.view === null) {
            return null;
        }
        const enterFrame = this.enterAnim?.frame ?? 0;
        this.enterAnim?.setFrame(0);
        this.view.updateWorld(null);
        const meshes: MeshNode[] = [];
        collectMeshes(this.view, meshes);
        const min = [Infinity, Infinity, Infinity];
        const max = [-Infinity, -Infinity, -Infinity];
        const c = new Float32Array(3);
        for (const m of meshes) {
            const v = m.vertsOwner.geometry!.verts;
            for (let k = 0; k < v.length; k += Rnd.meshVertexFloats) {
                transformPoint43(m.transOwner.trans!.world, v[k], v[k + 1], v[k + 2], c);
                for (let i = 0; i < 3; i++) {
                    min[i] = Math.min(min[i], c[i]);
                    max[i] = Math.max(max[i], c[i]);
                }
            }
        }
        const cam = this.cam.state();
        this.enterAnim?.setFrame(enterFrame);
        this.view.updateWorld(null);
        if (meshes.length === 0) {
            return cam;
        }
        const radius = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2;
        const distance = (framingMargin * radius) / Math.tan(cam.fov / 2);
        for (let i = 0; i < 3; i++) {
            cam.world[translationRow + i] =
                (min[i] + max[i]) / 2 - cam.world[forwardRow + i] * distance;
        }
        return cam;
    }

    /**
     * Releases the scene's resources.
     *
     * @param _device Device that created the resources; unused.
     */
    public destroy(_device: GfxDevice): void {}
}
