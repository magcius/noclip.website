import { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import { SceneContext, SceneDesc } from '../SceneBase.js';
import { SceneGfx, ViewerRenderInput } from '../viewer.js';
import { identity43 } from '../Frequency/anim.js';
import { FrequencyRenderer, FrequencyScene } from '../Frequency/render.js';
import { Matrix43 } from '../Frequency/rnd.js';
import {
    CamState,
    DrawContext,
    MultiMeshNode,
    Node,
    ParticleSysNode,
    World,
    resetRandom,
} from '../Frequency/scene.js';
import { DataArray, findNumber, findPath } from './dta.js';
import { CamJiggle, cripplerFlight } from './crippler.js';
import { lookRows } from './freestylus.js';
import { GfxConfig } from './tunnel.js';
import { Manager } from './rnd.js';
import { fileCache, loadRnds } from './scenes.js';

const powerupFiles = ['tunnel/tunnel_new.rnd', 'tunnel/pup/slowdown.rnd', 'tunnel/pup/crip.rnd'];
const gemNames = ['auto', 'mult', 'slow', 'free', 'crip', 'bump'];
const ticksPerBeat = 480;
const galleryBpm = 120;
const msPerMinute = 60000;
const ticksPerMs = (ticksPerBeat * galleryBpm) / msPerMinute;
const ticksPerBar = 4 * ticksPerBeat;
const rotationKeys = 9;
const fullTurn = 2 * Math.PI;
const defaults = {
    rotatePeriod: 2000,
    gemScale: 1,
    flyTime: 1000,
    fadeTime: 200,
    tickVel: 1,
    startHeight: 0,
    startHeightVel: 1e-4,
    heightAccel: -1e-4,
};
const scrollLengthTicks = 184320;
const scrollDivisor = 850;
const trackUnitsPerTick = scrollDivisor / scrollLengthTicks;
const slowdownDurationBars = 3;
const slowdownStopTicks = 960;
const slowdownFrames = 1000;
const cripplerSlot = 1.2;
const slowdownSlot = 1.6;
const gemSlot = 0.5;
const cameraFov = (50 * Math.PI) / 180;
const cameraNear = 0.05;
const cameraFar = 200;
const cameraBack = 6;
const cameraHeight = 2;
const cameraLookHeight = 0.4;
const powerupCameraSpeedMult = 1 / 800;

function translation(x: number, y: number, z: number): Matrix43 {
    const m = identity43();
    m[9] = x;
    m[10] = y;
    m[11] = z;
    return m;
}

/**
 * The crippler, the slowdown spiral, and the power-up gems side by side, animated as in a solo
 * game.
 */
export class PowerupsScene implements FrequencyScene {
    /** The scene's objects. */
    public world: World;
    /** The free camera's speed relative to the viewer default, scaled to the power-ups. */
    public cameraSpeedMult = powerupCameraSpeedMult;
    private env: Node | null;
    private gems: { mm: MultiMeshNode; x: number }[] = [];
    private gemScale: number;
    private rotatePeriod: number;
    private crippler: Node | null;
    private shadow: Node | null;
    private particles: ParticleSysNode | null;
    private emitRate: Float32Array;
    private cripplerX: number;
    private flyTime: number;
    private fadeTime: number;
    private tickVel: number;
    private startHeight: number;
    private startHeightVel: number;
    private heightAccel: number;
    private height = 0;
    private heightVel = 0;
    private flight = -1;
    private slowdownTicks = slowdownDurationBars * ticksPerBar + slowdownStopTicks;
    private slowdownMesh: Node | null;
    private slowdownTrans: Node | null;
    private slowdownMat: Node | null;
    private cam: CamState;
    private camBase: Float32Array;
    private jiggle: CamJiggle;
    private impactJiggle: number;
    private flying = false;
    private time = 0;
    private lastTime: number | null = null;

    constructor(manager: Manager, gfx: DataArray) {
        resetRandom();
        this.world = new World(manager);
        const w = this.world;
        const num = (key: string, fallback: number) => findNumber(gfx, key) ?? fallback;
        this.rotatePeriod = num('gem_rotate_period', defaults.rotatePeriod);
        this.gemScale =
            findNumber(findPath(gfx, 'solo') ?? [], 'mesh_gem_scale') ?? defaults.gemScale;
        this.flyTime = num('crippler_fly_time', defaults.flyTime);
        this.fadeTime = num('crippler_fade_time', defaults.fadeTime);
        this.tickVel = num('crippler_tick_vel', defaults.tickVel);
        this.startHeight = num('crippler_start_height', defaults.startHeight);
        this.startHeightVel = num('crippler_start_height_vel', defaults.startHeightVel);
        this.heightAccel = num('crippler_height_accel', defaults.heightAccel);
        this.env = w.find('tunnel solo.env');

        const width = cripplerSlot + slowdownSlot + gemNames.length * gemSlot;
        let x = -width / 2;
        this.cripplerX = x + cripplerSlot / 2;
        x += cripplerSlot;
        const slowdownX = x + slowdownSlot / 2;
        x += slowdownSlot;
        for (const g of gemNames) {
            const mm = w.find<MultiMeshNode>(`gem_${g}0.mm`);
            if (mm !== null) {
                this.gems.push({ mm, x: x + gemSlot / 2 });
            }
            x += gemSlot;
        }

        this.crippler = w.find('crippler.view');
        this.shadow = w.find('crippler shadow.view');
        this.particles = w.find<ParticleSysNode>('crippler.part');
        this.emitRate = this.particles?.emitRate.slice() ?? new Float32Array(2);
        for (const v of [this.crippler, this.shadow]) {
            if (v?.trans != null) {
                v.trans.parent = null;
            }
        }
        if (this.crippler !== null) {
            this.crippler.anims = this.crippler.anims.filter((a) => a !== this.particles);
        }

        this.slowdownMesh = w.find('slowdown overlay.mesh');
        this.slowdownTrans = w.find('slowdown overlay.tnm');
        this.slowdownMat = w.find('slowdown overlay.mnm');
        if (this.slowdownMesh?.trans != null) {
            this.slowdownMesh.showing = true;
            this.slowdownMesh.trans.parent = null;
            this.slowdownMesh.trans.local.set(translation(slowdownX, 0, 0));
        }

        const pitch = Math.atan2(cameraHeight - cameraLookHeight, cameraBack);
        this.cam = {
            world: Float32Array.of(
                ...lookRows([0, Math.cos(pitch), -Math.sin(pitch)]),
                0,
                -cameraBack,
                cameraHeight,
            ),
            near: cameraNear,
            far: cameraFar,
            fov: cameraFov,
            screenRect: Float32Array.of(0, 0, 1, 1),
            zRange: Float32Array.of(0, 1),
        };
        this.camBase = this.cam.world.slice();
        const cfg = new GfxConfig(gfx);
        this.jiggle = new CamJiggle(cfg, 1);
        this.impactJiggle = cripplerFlight(cfg).impactJiggle;
    }

    private shakeCamera(dt: number): void {
        const j = this.jiggle.update(dt);
        const w = this.cam.world;
        w.set(this.camBase);
        for (let c = 0; c < 3; c++) {
            w[9 + c] += j[0] * w[c] + j[1] * w[3 + c] + j[2] * w[6 + c];
        }
    }

    private gemXfm(x: number): Matrix43 {
        let f = this.time % this.rotatePeriod;
        if (f < 0) {
            f += this.rotatePeriod;
        }
        const k = Math.min(
            Math.floor((f / this.rotatePeriod) * (rotationKeys - 1)),
            rotationKeys - 2,
        );
        const t = (f / this.rotatePeriod) * (rotationKeys - 1) - k;
        const a0 = (fullTurn * k) / (rotationKeys - 1);
        const a1 = (fullTurn * (k + 1)) / (rotationKeys - 1);
        const c = (Math.cos(a0) * (1 - t) + Math.cos(a1) * t) * this.gemScale;
        const s = (Math.sin(a0) * (1 - t) + Math.sin(a1) * t) * this.gemScale;
        return Float32Array.of(c, s, 0, -s, c, 0, 0, 0, 1, x, 0, 0);
    }

    private drawCrippler(ctx: DrawContext, dt: number): void {
        const cycle = this.flyTime + this.fadeTime;
        const elapsed = this.time % cycle;
        const flight = Math.floor(this.time / cycle);
        if (flight !== this.flight) {
            this.flight = flight;
            this.height = this.startHeight;
            this.heightVel = this.startHeightVel;
        }
        const flying = elapsed < this.flyTime;
        if (this.flying && !flying) {
            this.jiggle.kick(this.impactJiggle);
        }
        this.flying = flying;
        if (flying) {
            const climb = this.heightVel * dt;
            this.heightVel += this.heightAccel * dt;
            this.height += climb;
        }
        this.particles?.emitRate.set(flying ? this.emitRate : [0, 0]);
        const aheadTicks = flying
            ? elapsed * this.tickVel
            : this.flyTime * this.tickVel - (elapsed - this.flyTime) * ticksPerMs;
        const y = aheadTicks * trackUnitsPerTick;
        if (flying && this.shadow?.trans != null) {
            this.shadow.trans.local.set(translation(this.cripplerX, y, 0));
            this.shadow.updateWorld(null);
            this.shadow.draw(ctx);
        }
        if (this.crippler?.trans != null) {
            this.crippler.setFrame(elapsed);
            this.crippler.trans.local.set(translation(this.cripplerX, y, this.height));
            this.crippler.updateWorld(null);
            this.crippler.draw(ctx);
        }
        this.particles?.setFrame(this.time);
    }

    private drawSlowdown(ctx: DrawContext): void {
        const tick = this.time * ticksPerMs;
        this.slowdownMat?.setFrame(
            ((tick % this.slowdownTicks) / this.slowdownTicks) * slowdownFrames,
        );
        this.slowdownTrans?.setFrame(tick);
        this.slowdownMesh?.updateWorld(null);
        this.slowdownMesh?.draw(ctx);
    }

    /**
     * Runs the power-ups on the real-time and song clocks.
     *
     * @param viewerInput Viewer frame input with the clock in milliseconds.
     * @returns Draws for the frame.
     */
    public update(viewerInput: ViewerRenderInput): DrawContext {
        const dt = this.lastTime !== null ? viewerInput.time - this.lastTime : 0;
        this.time += dt;
        this.lastTime = viewerInput.time;
        const ctx = new DrawContext();
        ctx.cam = this.cam;
        this.env?.draw(ctx);
        for (const g of this.gems) {
            g.mm.xfms = [this.gemXfm(g.x)];
            g.mm.draw(ctx);
        }
        this.drawCrippler(ctx, dt);
        this.shakeCamera(dt);
        this.drawSlowdown(ctx);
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
     * @returns Gallery camera, never null.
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

class PowerupsSceneDesc implements SceneDesc {
    constructor(
        public id: string,
        public name: string,
    ) {}

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const cache = await fileCache(context);
        const files = cache.manifest!.common.filter((c) => powerupFiles.includes(c.path));
        const loaded = await loadRnds(
            cache,
            files.map((c) => ({ path: c.path, forceMerge: c.forceMerge })),
        );
        const scene = new PowerupsScene(loaded.manager, cache.manifest!.gfx);
        const r = new FrequencyRenderer(device, scene, loaded.manager, loaded.resolver, new Map());
        scene.world.getBitmap = (n) => r.textures.bitmap(n);
        return r;
    }
}

/** The power-ups. */
export const powerupsSceneDesc = new PowerupsSceneDesc('Powerups', 'Power-ups');
