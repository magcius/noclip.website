import {
    FilterState,
    bracket,
    eulerToRows,
    evalAmpTransAnim,
    evalTransAnim,
    identity43,
    invertRigid43,
    lerpFloatKeys,
    lerpKeys,
    mul43,
    transformPoint43,
    TransNode,
} from './anim.js';
import * as Rnd from './rnd.js';
import { Matrix43 } from './rnd.js';
import { skinVerts } from '../Amplitude/skin.js';

let randomSeed = 1;

/** Restarts the shared random sequence particles and generators draw from. */
export function resetRandom(): void {
    randomSeed = 1;
}

function nextRandom(): number {
    randomSeed = Math.imul(randomSeed, 65539) & 0x7fffffff;
    return randomSeed;
}

/**
 * Draws the next value of the shared random sequence.
 *
 * @returns Value from 0 up to but excluding 1.
 */
export function randomUnit(): number {
    return nextRandom() / 2147483648;
}

function randRange(lo: number, hi: number): number {
    return (nextRandom() / 2147483648) * (lo - hi) + hi;
}

/** A material's live state, changed by animations. */
export class RtMat {
    /** The texture stages. */
    public stages: {
        /** The texture coordinate transform. */
        xfm: Matrix43;
        /** The texture name. */
        tex: string;
    }[];
    /** Diffuse colour (Amplitude base colour). */
    public diffuse: Float32Array;
    /** Ambient colour (Amplitude light colour). */
    public ambient: Float32Array;
    /** Emissive colour. */
    public emissive: Float32Array;
    /** Specular colour (Amplitude edge colour). */
    public specular: Float32Array;

    constructor(
        /** The material as loaded. */
        public data: Rnd.Mat,
    ) {
        this.stages = data.stages.map((s) => ({ xfm: s.xfm.slice(), tex: s.tex }));
        this.diffuse = data.diffuse.slice();
        this.ambient = data.ambient.slice();
        this.emissive = data.emissive.slice();
        this.specular = data.specular.slice();
        if (data.amp !== undefined) {
            this.diffuse = data.amp.base.slice();
            this.ambient = data.amp.light.slice();
            this.specular = data.amp.edge.slice();
        }
    }

    /**
     * Copies the current state for a draw that must not see later changes.
     *
     * @returns New material with copied stages and colours.
     */
    public snapshot(): RtMat {
        const m = new RtMat(this.data);
        m.stages = this.stages.map((st) => ({ xfm: st.xfm.slice(), tex: st.tex }));
        m.diffuse.set(this.diffuse);
        m.ambient.set(this.ambient);
        m.emissive.set(this.emissive);
        m.specular.set(this.specular);
        return m;
    }
}

/** Vertex and index data the renderer uploads. */
export class Geometry {
    /** Incremented whenever the vertices change, prompting a re-upload. */
    public version = 0;
    constructor(
        /** Interleaved vertices, `Rnd.meshVertexFloats` floats each. */
        public verts: Float32Array,
        /** Triangle indices per detail level, level 0 first. */
        public faces: Uint16Array[],
        /** Edge line indices, two per line. */
        public edges: Uint16Array = new Uint16Array(0),
    ) {}
}

/** A light as a draw sees it. */
export interface LightState {
    /** The light kind. */
    type: Rnd.LightType;
    /** The light's world transform. */
    world: Matrix43;
    /** Diffuse colour. */
    diffuse: Float32Array;
    /** Ambient colour. */
    ambient: Float32Array;
    /** Point light range. */
    range: number;
}

/** The lights and fog a draw uses. */
export interface EnvState {
    /** Lights in order. */
    lights: LightState[];
    /** Ambient colour. */
    ambient: Float32Array;
    /** Whether fog applies. */
    fog: boolean;
    /** Distance where fog begins. */
    fogStart: number;
    /** Distance where fog is complete. */
    fogEnd: number;
    /** Fog colour. */
    fogColor: Float32Array;
}

/** A camera as a draw sees it. */
export interface CamState {
    /** The camera's world transform. */
    world: Matrix43;
    /** Near plane distance. */
    near: number;
    /** Far plane distance. */
    far: number;
    /** Horizontal field of view in radians; 0 is orthographic. */
    fov: number;
    /** Viewport as a fraction of the target. */
    screenRect: Float32Array;
    /** The depth range draws map into. */
    zRange: Float32Array;
    /** Whether the camera retains its pose while the viewer flies freely. */
    fixedToScreen?: boolean;
    /** The texture the camera renders into. */
    target?: {
        /** The texture name. */
        tex: string;
        /** Width in pixels. */
        width: number;
        /** Height in pixels. */
        height: number;
    };
}

/** One mesh draw. */
export interface MeshDraw {
    /** Always `mesh`. */
    kind: 'mesh';
    /** The geometry. */
    geometry: Geometry;
    /** The detail level whose faces are drawn. */
    lod: number;
    /** The object-to-world transform. */
    xfm: Matrix43;
    /** The material, or null for the default. */
    mat: RtMat | null;
    /** How the draw uses the depth buffer. */
    zMode: Rnd.ZMode;
    /** The depth comparison. */
    zFunc: number;
    /** The bounding sphere in object space. */
    sphere: Float32Array;
    /** Whether the draw is a multi-mesh instance, drawn unfogged with ambient light only. */
    multiMesh: boolean;
    /** The camera. */
    cam: CamState;
    /** The lights and fog. */
    env: EnvState;
}

/** Particles drawn as camera-facing squares. */
export interface SpriteDraw {
    /** Always `sprites`. */
    kind: 'sprites';
    /** World positions, three floats per particle. */
    positions: Float32Array;
    /** Colours, four floats per particle. */
    colors: Float32Array;
    /** World sizes. */
    sizes: Float32Array;
    /** Particle count. */
    count: number;
    /** The material. */
    mat: RtMat | null;
    /** Whether particles are depth tested. */
    readZ: boolean;
    /** The camera. */
    cam: CamState;
}

/** A mesh or sprite draw. */
export type DrawCommand = MeshDraw | SpriteDraw;

/** The camera current at the start of a frame. */
export const defaultCam: CamState = {
    world: identity43(),
    near: 1,
    far: 1000,
    fov: Math.PI / 2,
    screenRect: Float32Array.of(0, 0, 1, 1),
    zRange: Float32Array.of(0, 1),
};

function defaultEnv(): EnvState {
    const world = identity43();
    return {
        lights: [
            {
                type: Rnd.LightType.Directional,
                world,
                diffuse: Float32Array.of(1, 1, 1, 1),
                ambient: Float32Array.of(0.1, 0.1, 0.1, 1),
                range: 1000,
            },
        ],
        ambient: Float32Array.of(0, 0, 0, 1),
        fog: false,
        fogStart: 0,
        fogEnd: 1,
        fogColor: Float32Array.of(0, 0, 0, 1),
    };
}

/** The state and draws collected while walking the draw tree. */
export class DrawContext {
    /** The current camera. */
    public cam: CamState = defaultCam;
    /** The current lights and fog. */
    public env: EnvState = defaultEnv();
    /** Draws to the screen, in order. */
    public mainCommands: DrawCommand[] = [];
    /** Draws into each render-target texture, in order. */
    public targets = new Map<string, DrawCommand[]>();
    /** The render-target texture being drawn into, or null for the screen. */
    public currentTarget: string | null = null;

    /** The draw list currently receiving draws. */
    public get commands(): DrawCommand[] {
        if (this.currentTarget === null) {
            return this.mainCommands;
        }
        let list = this.targets.get(this.currentTarget);
        if (list === undefined) {
            list = [];
            this.targets.set(this.currentTarget, list);
        }
        return list;
    }
}

/** A live object with its transform, animation, and drawing behaviour. */
export class Node {
    /** The live transform, for transformable objects. */
    public trans: TransNode | null = null;
    /** Whether the node and its children draw. */
    public showing = true;
    /** Nodes drawn after this one. */
    public draws: Node[] = [];
    /** Nodes that receive the filtered frame. */
    public anims: Node[] = [];
    /** Frame filters. */
    public filters: FilterState[] = [];
    /** The last frame set. */
    public frame = 0;
    /** The last frame after filtering. */
    public filteredFrame = 0;

    constructor(
        /** The world the node belongs to. */
        public world: World,
        /** The object as loaded. */
        public data: Rnd.AnyObject,
    ) {}

    /** The object name. */
    public get name(): string {
        return this.data.name;
    }

    /**
     * Filters a frame, animates this node, and passes the filtered frame to its anims.
     *
     * @param f Unfiltered frame.
     */
    public setFrame(f: number): void {
        this.frame = f;
        let filtered = f;
        for (const flt of this.filters) {
            filtered = flt.apply(filtered);
        }
        this.filteredFrame = filtered;
        if (this.setFrameSelf(filtered) === false) {
            return;
        }
        for (const a of this.anims) {
            a.setFrame(filtered);
        }
    }

    /**
     * Animates this node.
     *
     * @param _f Filtered frame; unused by the base node.
     * @returns False to stop the frame at this node.
     */
    public setFrameSelf(_f: number): boolean | void {}

    /** Restarts this node's animation and its anims'. */
    public startAnim(): void {
        for (const a of this.anims) {
            a.startAnim();
        }
    }

    /**
     * Draws this node and, unless it declines, its draws.
     *
     * @param ctx Draw context that receives the draws.
     */
    public draw(ctx: DrawContext): void {
        if (!this.showing) {
            return;
        }
        if (!this.drawShowing(ctx)) {
            return;
        }
        for (const d of this.draws) {
            d.draw(ctx);
        }
    }

    /**
     * Draws this node.
     *
     * @param _ctx Draw context; unused by the base node.
     * @returns False to skip the draws of this node.
     */
    public drawShowing(_ctx: DrawContext): boolean {
        return true;
    }

    /** Runs once every node exists and is linked. */
    public postLink(): void {}

    /**
     * Recomposes world transforms from this node down.
     *
     * @param parent Parent transform, or null at the root.
     */
    public updateWorld(parent: TransNode | null): void {
        this.trans?.updateWorld(parent);
    }
}

function cross(
    a: ArrayLike<number>,
    ao: number,
    b: ArrayLike<number>,
    bo: number,
    out: Float32Array,
    oo: number,
): void {
    const x = a[ao + 1] * b[bo + 2] - a[ao + 2] * b[bo + 1];
    const y = a[ao + 2] * b[bo] - a[ao] * b[bo + 2];
    const z = a[ao] * b[bo + 1] - a[ao + 1] * b[bo];
    out[oo] = x;
    out[oo + 1] = y;
    out[oo + 2] = z;
}

function norm(v: Float32Array, o: number): void {
    const l = Math.hypot(v[o], v[o + 1], v[o + 2]);
    if (l > 0) {
        v[o] /= l;
        v[o + 1] /= l;
        v[o + 2] /= l;
    }
}

/**
 * Computes the world transform a node draws with, turned toward the camera for billboards.
 *
 * @param t Transform with its billboard mode and origin.
 * @param cam Camera that billboards face.
 * @returns New transform.
 */
export function getDrawXfm(
    t: Pick<TransNode, 'world' | 'billboard' | 'origin'>,
    cam: CamState,
): Matrix43 {
    const D = t.world.slice();
    const bb = t.billboard;
    if (bb === Rnd.Billboard.None) {
        return D;
    }
    const keepScale = (bb & 0x80) !== 0;
    const scale = [1, 1, 1];
    if (keepScale) {
        for (let r = 0; r < 3; r++) {
            scale[r] = Math.hypot(t.world[r * 3], t.world[r * 3 + 1], t.world[r * 3 + 2]);
            if (scale[r] !== 0) {
                for (let c = 0; c < 3; c++) {
                    D[r * 3 + c] /= scale[r];
                }
            }
        }
    }
    const C = cam.world;
    const toObj = Float32Array.of(D[9] - C[9], D[10] - C[10], D[11] - C[11]);
    const tmp = new Float32Array(3);
    switch (bb & ~0x80) {
        case Rnd.Billboard.SimpleXYZ:
            D.set(C.subarray(0, 9));
            break;
        case Rnd.Billboard.XYZ:
            D.set(toObj, 3);
            D.set(C.subarray(6, 9), 6);
            norm(D, 3);
            cross(D, 3, D, 6, D, 0);
            norm(D, 0);
            cross(D, 0, D, 3, D, 6);
            break;
        case Rnd.Billboard.Z:
            D.set(toObj, 3);
            cross(D, 3, D, 6, tmp, 0);
            norm(tmp, 0);
            D.set(tmp, 0);
            cross(D, 6, D, 0, D, 3);
            break;
        case Rnd.Billboard.X:
            D.set(toObj, 3);
            cross(D, 0, D, 3, tmp, 0);
            norm(tmp, 0);
            D.set(tmp, 6);
            cross(D, 6, D, 0, D, 3);
            break;
        case Rnd.Billboard.Y:
            cross(C, 0, toObj, 0, D, 6);
            cross(D, 3, D, 6, tmp, 0);
            norm(tmp, 0);
            D.set(tmp, 0);
            cross(D, 0, D, 3, D, 6);
            break;
        case Rnd.Billboard.XZ:
            D.set(toObj, 3);
            norm(D, 3);
            cross(D, 3, D, 6, tmp, 0);
            norm(tmp, 0);
            D.set(tmp, 0);
            cross(D, 0, D, 3, D, 6);
            break;
        default:
            break;
    }
    if (keepScale) {
        for (let r = 0; r < 3; r++) {
            for (let c = 0; c < 3; c++) {
                D[r * 3 + c] *= scale[r];
            }
        }
    }
    const o = t.origin;
    for (let c = 0; c < 3; c++) {
        D[9 + c] += -o[0] * D[c] - o[1] * D[3 + c] - o[2] * D[6 + c];
    }
    return D;
}

const frustumPlaneCount = 6;
const planeFloats = 4;
const televisionYRatio = 0.75;
const nearPlaneMinRatio = 1000;
const orthoLocalProjectX = 2;

/**
 * Computes the near plane distance of a camera.
 *
 * @param cam Camera state.
 * @returns Near distance in world units, at least a thousandth of the far distance.
 */
export function camNear(cam: CamState): number {
    return Math.max(cam.near, cam.far / nearPlaneMinRatio);
}

function cullBasis(cam: CamState, amplitude: boolean): Matrix43 {
    const w = cam.world;
    if (!amplitude) {
        return w;
    }
    const o = w.slice();
    norm(o, 3);
    cross(o, 3, w, 6, o, 0);
    norm(o, 0);
    cross(o, 0, o, 3, o, 6);
    return o;
}

const frustumCache = new WeakMap<CamState, Float32Array>();
const freeViewCams = new WeakMap<CamState, CamState>();
let freeCameraWorld: Matrix43 | null = null;
let screenRatio = televisionYRatio;

/**
 * Sets the screen's aspect. Screen cameras widen past 4:3 to fill a wider screen.
 *
 * @param ratio Height over width.
 */
export function setScreenRatio(ratio: number): void {
    screenRatio = ratio;
}

/**
 * Sets the world transform of the viewer's free camera.
 *
 * @param world Free camera world transform, or null to follow the game camera.
 */
export function setFreeCameraWorld(world: Matrix43 | null): void {
    freeCameraWorld = world;
}

function viewedCam(cam: CamState): CamState {
    if (freeCameraWorld === null || cam.fixedToScreen || cam.target !== undefined) {
        return cam;
    }
    let v = freeViewCams.get(cam);
    if (v === undefined) {
        v = { ...cam, world: freeCameraWorld };
        freeViewCams.set(cam, v);
    }
    return v;
}

function camFrustum(cam: CamState, amplitude: boolean): Float32Array {
    let planes = frustumCache.get(cam);
    if (planes !== undefined) {
        return planes;
    }
    const near = camNear(cam);
    const far = cam.far;
    const half = cam.fov * 0.5;
    const yRatio =
        cam.target !== undefined ? cam.target.height / cam.target.width : televisionYRatio;
    const aspect = (cam.screenRect[3] / cam.screenRect[2]) * yRatio;
    const cos = Math.cos(half);
    const sin = Math.sin(half);
    const rise = sin * aspect;
    const slant = Math.hypot(rise, cos);
    const widen =
        cam.target === undefined && cam.fov !== 0
            ? aspect / ((screenRatio * cam.screenRect[3]) / cam.screenRect[2])
            : 1;
    const side = Math.atan(Math.tan(half) * widen);
    const sideCos = Math.cos(side);
    const sideSin = Math.sin(side);
    const local = [
        [0, 1, 0, -near],
        [0, -1, 0, far],
        [sideCos, sideSin, 0, cos],
        [-sideCos, sideSin, 0, cos],
        [0, rise / slant, -cos / slant, (aspect * cos) / slant],
        [0, rise / slant, cos / slant, (aspect * cos) / slant],
    ];
    if (cam.fov !== 0) {
        for (let i = 2; i < frustumPlaneCount; i++) {
            local[i][3] = 0;
        }
    }
    const w = cullBasis(cam, amplitude);
    planes = new Float32Array(frustumPlaneCount * planeFloats);
    local.forEach(([a, b, c, d], i) => {
        const o = i * planeFloats;
        for (let k = 0; k < 3; k++) {
            planes[o + k] = w[k] * a + w[3 + k] * b + w[6 + k] * c;
        }
        planes[o + 3] = d - (w[9] * planes[o] + w[10] * planes[o + 1] + w[11] * planes[o + 2]);
    });
    frustumCache.set(cam, planes);
    return planes;
}

/**
 * Tests a sphere against a camera's frustum.
 *
 * @param cam Camera whose frustum applies; its planes are cached per state object.
 * @param amplitude True to orthonormalise the camera basis as Amplitude does.
 * @param center Sphere centre in world space.
 * @param radius Sphere radius in world units.
 * @returns True when the sphere lies wholly outside the frustum.
 */
export function sphereOutsideFrustum(
    cam: CamState,
    amplitude: boolean,
    center: ArrayLike<number>,
    radius: number,
): boolean {
    const p = camFrustum(cam, amplitude);
    let outside = false;
    for (let o = 0; o < p.length; o += planeFloats) {
        if (
            p[o] * center[0] + p[o + 1] * center[1] + p[o + 2] * center[2] + p[o + 3] + radius <
            0
        ) {
            outside = true;
        }
    }
    return outside;
}

/** A mesh, drawn with its material and level of detail chain. */
export class MeshNode extends Node {
    /** The mesh as loaded. */
    declare public data: Rnd.Mesh;
    /** The geometry built from the mesh's data, or null when it has none. */
    public geometry: Geometry | null = null;
    /** The live material. */
    public mat: RtMat | null = null;
    /** The mesh whose vertices are drawn. */
    public vertsOwner: MeshNode = this;
    /** The mesh whose faces are drawn. */
    public facesOwner: MeshNode = this;
    /** The mesh whose transform is used. */
    public transOwner: MeshNode = this;
    /** The next, coarser level of detail. */
    public next: MeshNode | null = null;
    /** How the mesh currently uses the depth buffer. */
    public zMode: Rnd.ZMode = this.data.zMode;
    /** The current depth comparison. */
    public zFunc: number = this.data.zFunc;
    private skinned: Geometry | null = null;

    private hasGeometry(): boolean {
        const g = this.facesOwner.geometry;
        return g !== null && (g.faces[0].length > 0 || g.edges.length > 0);
    }

    private checkLod(ctx: DrawContext, amplitude: boolean): boolean {
        const sph = this.data.sphere;
        if (sph[3] === 0) {
            return true;
        }
        const c = new Float32Array(3);
        transformPoint43(this.transOwner.trans!.world, sph[0], sph[1], sph[2], c);
        const cam = viewedCam(ctx.cam);
        if (sphereOutsideFrustum(cam, amplitude, c, sph[3])) {
            return false;
        }
        if (this.data.minScreen === 0) {
            return true;
        }
        const cw = cullBasis(cam, amplitude);
        const depth = (c[0] - cw[9]) * cw[3] + (c[1] - cw[10]) * cw[4] + (c[2] - cw[11]) * cw[5];
        const project = cam.fov !== 0 ? 1 / Math.tan(cam.fov / 2) : orthoLocalProjectX;
        const size = ((sph[3] * project) / Math.abs(depth)) * cam.screenRect[2];
        if (this.data.minScreen <= size) {
            return true;
        }
        let lvl: MeshNode | null = this.next;
        while (lvl !== null && size < lvl.data.minScreen) {
            lvl = lvl.next;
        }
        lvl?.draw(ctx);
        return false;
    }

    /**
     * Draws the mesh, or a coarser level when it is small on screen. Skinned meshes draw in world
     * space.
     *
     * @param ctx Draw context that receives the draws.
     * @returns False when the mesh is outside the frustum or swapped for a coarser level. A
     * FreQuency mesh with neither faces nor edges always yields true.
     */
    public override drawShowing(ctx: DrawContext): boolean {
        const amplitude = this.world.manager.engine === 'amplitude';
        const hasGeometry = this.hasGeometry();
        if (!amplitude && !hasGeometry) {
            return true;
        }
        if (!this.checkLod(ctx, amplitude)) {
            return false;
        }
        if (!hasGeometry) {
            return true;
        }
        const geom = this.facesOwner.geometry!;
        if (this.data.bones !== undefined && this.drawSkinned(ctx, geom)) {
            return true;
        }
        const xfm = getDrawXfm(this.transOwner.trans!, ctx.cam);
        this.pushDraw(ctx, xfm, false);
        return true;
    }

    private drawSkinned(ctx: DrawContext, faces: Geometry): boolean {
        const b = this.data.bones!;
        const src = this.vertsOwner.data;
        const bone0 = this.world.find(b.bone0)?.trans;
        const bone1 = this.world.find(b.bone1)?.trans ?? null;
        if (!bone0 || src.weights === undefined) {
            return false;
        }
        const first = identity43();
        const second = bone1 !== null ? identity43() : null;
        mul43(first, b.bind0, bone0.world);
        if (second !== null) {
            mul43(second, b.bind1, bone1!.world);
        }
        this.skinned ??= new Geometry(src.verts.slice(), faces.faces, faces.edges);
        skinVerts(
            src.verts,
            src.weights,
            this.transOwner.trans!.world,
            first,
            second,
            this.skinned.verts,
        );
        this.skinned.version++;
        this.pushDraw(ctx, identity43(), false, this.skinned);
        return true;
    }

    /**
     * Adds a draw of the mesh with a transform and, optionally, other geometry.
     *
     * @param ctx Draw context that receives the draw.
     * @param xfm World transform of the draw.
     * @param multiMesh True when the draw is one instance of a multi-mesh.
     * @param geometry Geometry to draw; defaults to this mesh's vertices with its faces.
     */
    public pushDraw(
        ctx: DrawContext,
        xfm: Matrix43,
        multiMesh: boolean,
        geometry = this.vertsOwner === this.facesOwner
            ? this.facesOwner.geometry!
            : this.world.sharedGeometry(this.vertsOwner, this.facesOwner),
    ): void {
        ctx.commands.push({
            kind: 'mesh',
            geometry,
            lod: 0,
            xfm,
            mat: this.mat,
            zMode: this.zMode,
            zFunc: this.zFunc,
            sphere: this.data.sphere,
            multiMesh,
            cam: ctx.cam,
            env: ctx.env,
        });
    }
}

/** A camera; drawing it makes it current for later draws. */
export class CamNode extends Node {
    /** The camera as loaded. */
    declare public data: Rnd.Cam;

    /**
     * Captures the camera's current state.
     *
     * @returns New state with a copy of the world transform.
     */
    public state(): CamState {
        return {
            world: this.trans!.world.slice(),
            near: this.data.near,
            far: this.data.far,
            fov: this.fovOverride ?? this.data.fov,
            screenRect: this.data.screenRect,
            zRange: this.data.zRange,
            fixedToScreen: this.fixedToScreen,
        };
    }

    /** A field of view used instead of the stored one. */
    public fovOverride: number | null = null;
    /** Whether the camera retains its pose while the viewer flies freely. */
    public fixedToScreen = false;

    /**
     * Makes the camera current, routing later draws into its target texture if it has one.
     *
     * @param ctx Draw context whose camera changes.
     * @returns Always true.
     */
    public override drawShowing(ctx: DrawContext): boolean {
        const cam = this.state();
        if (this.data.targetTex !== '') {
            const tex = this.world.manager.find<Rnd.Tex>(this.data.targetTex, 'Tex');
            if (tex === null) {
                return true;
            }
            cam.target = { tex: tex.name, width: tex.width, height: tex.height };
            cam.fixedToScreen = true;
            ctx.currentTarget = tex.name;
        } else {
            ctx.currentTarget = null;
        }
        ctx.cam = cam;
        return true;
    }
}

/** A light with its live colours. */
export class LightNode extends Node {
    /** The light as loaded. */
    declare public data: Rnd.Light;
    /** Diffuse colour. */
    public diffuse: Float32Array;
    /** Ambient colour. */
    public ambient: Float32Array;

    constructor(world: World, data: Rnd.Light) {
        super(world, data);
        this.diffuse = data.diffuse.slice();
        this.ambient = data.ambient.slice();
    }

    /**
     * Captures the light's current state.
     *
     * @returns New state with copies of the transform and colours.
     */
    public state(): LightState {
        return {
            type: this.data.type,
            world: this.trans!.world.slice(),
            diffuse: this.diffuse.slice(),
            ambient: this.ambient.slice(),
            range: this.data.range,
        };
    }
}

/** Lights and fog; drawing it makes them current for later draws. */
export class EnvironNode extends Node {
    /** The environment as loaded. */
    declare public data: Rnd.Environ;
    /** The lights. */
    public lights: LightNode[] = [];

    /**
     * Makes the lights and fog current.
     *
     * @param ctx Draw context whose environment changes.
     * @returns Always true.
     */
    public override drawShowing(ctx: DrawContext): boolean {
        const d = this.data;
        ctx.env = {
            lights: this.lights.map((l) => l.state()),
            ambient: d.ambient,
            fog: d.fogMode !== 0,
            fogStart: d.fogStart,
            fogEnd: d.fogEnd,
            fogColor: d.fogColor,
        };
        return true;
    }
}

/** A transform animation. */
export class TransAnimNode extends Node {
    /** The animation as loaded. */
    declare public data: Rnd.TransAnim;
    /** The animated node, or null when detached. */
    public target: Node | null = null;
    /** The animation whose keys are used. */
    public keys: Rnd.TransAnim = this.data;

    /**
     * Sets the target's local transform for a frame.
     *
     * @param f Filtered frame.
     */
    public override setFrameSelf(f: number): void {
        if (this.target === null || this.target.trans === null) {
            return;
        }
        this.eval(f, this.target.trans.local);
    }

    private eval(f: number, m: Matrix43): void {
        if (this.keys.amp !== undefined) {
            evalAmpTransAnim(this.data, this.keys, f, m);
        } else {
            evalTransAnim(this.data, this.keys, f, m);
        }
    }

    /**
     * Evaluates the animation without changing the target.
     *
     * @param f Frame to evaluate.
     * @returns New transform, starting from the identity.
     */
    public evalFrame(f: number): Matrix43 {
        const m = identity43();
        this.eval(f, m);
        return m;
    }
}

/** A material animation. */
export class MatAnimNode extends Node {
    /** The animation as loaded. */
    declare public data: Rnd.MatAnim;
    /** The animated material. */
    public mat: RtMat | null = null;
    /** The animation whose keys are used. */
    public keys: Rnd.MatAnim = this.data;

    /**
     * Sets the material's stage transforms, textures, and colours for a frame.
     *
     * @param f Filtered frame.
     */
    public override setFrameSelf(f: number): void {
        const mat = this.mat;
        if (mat === null) {
            return;
        }
        const v3 = new Float32Array(3);
        const n = Math.min(this.keys.stages.length, mat.stages.length);
        for (let i = 0; i < n; i++) {
            const sk = this.keys.stages[i];
            const st = mat.stages[i];
            if (lerpKeys(sk.trans, f, v3)) {
                st.xfm.set(v3, 9);
            }
            if (lerpKeys(sk.rot, f, v3)) {
                eulerToRows(v3, st.xfm);
            }
            if (lerpKeys(sk.scale, f, v3)) {
                for (let r = 0; r < 3; r++) {
                    for (let c = 0; c < 3; c++) {
                        st.xfm[r * 3 + c] *= v3[r];
                    }
                }
            }
            if (sk.tex.length > 0) {
                const b = bracket(sk.tex, f)!;
                st.tex = b.t >= 1 ? b.next.value : b.prev.value;
            }
        }
        const c4 = new Float32Array(4);
        const amp = mat.data.amp !== undefined;
        if (lerpKeys(this.keys.diffuse, f, c4)) {
            mat.diffuse.set(amp ? c4.subarray(0, 3) : c4);
        }
        if (lerpKeys(this.keys.ambient, f, c4)) {
            mat.ambient.set(c4);
        }
        if (lerpKeys(this.keys.emissive, f, c4)) {
            mat.emissive.set(c4);
        }
        if (lerpKeys(this.keys.specular, f, c4)) {
            mat.specular.set(amp ? c4 : c4.subarray(0, 3));
        }
        const a = lerpFloatKeys(this.keys.alpha, f);
        if (a !== null) {
            mat.diffuse[3] = a;
        }
    }
}

/** A vertex animation. */
export class MeshAnimNode extends Node {
    /** The animation as loaded. */
    declare public data: Rnd.MeshAnim;
    /** The animated mesh. */
    public mesh: MeshNode | null = null;
    /** The animation whose keys are used. */
    public keys: Rnd.MeshAnim = this.data;

    /**
     * Blends vertex positions, texture coordinates, and colours for a frame.
     *
     * @param f Filtered frame.
     */
    public override setFrameSelf(f: number): void {
        const owner = this.mesh?.vertsOwner;
        const geom = owner?.geometry;
        if (geom === undefined || geom === null) {
            return;
        }
        const v = geom.verts;
        const count = v.length / Rnd.meshVertexFloats;
        const blendInto = (keys: Rnd.Key<Float32Array>[], comps: number, offset: number) => {
            const b = bracket(keys, f);
            if (b === null) {
                return;
            }
            const n = Math.min(count, b.prev.value.length / comps, b.next.value.length / comps);
            for (let i = 0; i < n; i++) {
                for (let c = 0; c < comps; c++) {
                    v[i * Rnd.meshVertexFloats + offset + c] =
                        b.next.value[i * comps + c] * b.t + b.prev.value[i * comps + c] * (1 - b.t);
                }
            }
            geom.version++;
        };
        blendInto(this.keys.positions, 3, 0);
        blendInto(this.keys.uvs, 2, 10);
        blendInto(this.keys.colors, 4, 6);
    }
}

/** A light colour animation. */
export class LightAnimNode extends Node {
    /** The animation as loaded. */
    declare public data: Rnd.LightAnim;
    /** The animated light. */
    public light: LightNode | null = null;
    /** The animation whose keys are used. */
    public keys: Rnd.LightAnim = this.data;

    /**
     * Sets the light's colours for a frame.
     *
     * @param f Filtered frame.
     */
    public override setFrameSelf(f: number): void {
        if (this.light === null) {
            return;
        }
        lerpKeys(this.keys.ambient, f, this.light.ambient);
        lerpKeys(this.keys.diffuse, f, this.light.diffuse);
    }
}

/** Plays a movie at a frame. */
export interface MoviePlayback {
    /**
     * Shows the movie at a frame.
     *
     * @param frame Animation frame.
     */
    setFrame(frame: number): void;
}

/** A movie playing into textures. */
export class MovieNode extends Node {
    /** The movie as loaded. */
    declare public data: Rnd.Movie;
    /** The playback, once the movie file loads. */
    public player: MoviePlayback | null = null;

    /**
     * Advances playback to a frame.
     *
     * @param f Filtered frame.
     */
    public override setFrameSelf(f: number): void {
        this.player?.setFrame(f);
    }
}

/** A looping sequence of views. */
export class ArenaNode extends Node {
    /** The arena as loaded. */
    declare public data: Rnd.Arena;
    /** The arena's sections. */
    public sections: {
        /** The section as loaded. */
        data: Rnd.ArenaSection;
        /** The section's view, or null when the view is missing. */
        view: Node | null;
        /** How many times the arena has looped past the section. */
        loop: number;
    }[] = [];
    private drawOrder: Node[] = [];

    /**
     * Shows, animates, and loops the sections for the current frame.
     *
     * @param _f Filtered frame; unused, the arena reads its stored filtered frame.
     */
    public override setFrameSelf(_f: number): void {
        const loopFrames = this.data.loopFrames;
        const f = this.filteredFrame;
        const keyed: { view: Node; key: number }[] = [];
        for (const s of this.sections) {
            if (s.view === null) {
                continue;
            }
            const loop = Math.trunc(Math.floor((f - s.data.frame) / loopFrames) + 1);
            if (loop !== s.loop) {
                if (s.data.teleport && s.view.trans !== null) {
                    for (let c = 0; c < 3; c++) {
                        s.view.trans.local[9 + c] += this.data.loopDist[c] * (loop - s.loop);
                    }
                }
                s.loop = loop;
            }
            const local = f - s.loop * loopFrames;
            if (s.data.frame - s.data.delta <= local && local < s.data.frame) {
                s.view.setFrame(local);
                s.view.showing = true;
            } else if (s.view.showing) {
                s.view.showing = false;
                s.view.startAnim();
            }
            keyed.push({
                view: s.view,
                key: s.data.frame + s.loop * loopFrames - (s.data.sortStart ? s.data.delta : 0),
            });
        }
        keyed.sort((a, b) => b.key - a.key);
        this.drawOrder = keyed.map((k) => k.view);
    }

    /** Recomposes the showing section views under the arena. */
    public afterWorldUpdate(): void {
        for (const s of this.sections) {
            if (s.view !== null && s.view.showing) {
                s.view.updateWorld(this.trans);
            }
        }
    }

    /**
     * Draws the showing sections in depth order.
     *
     * @param ctx Draw context that receives the draws.
     * @returns Always true.
     */
    public override drawShowing(ctx: DrawContext): boolean {
        for (const v of this.drawOrder) {
            v.draw(ctx);
        }
        return true;
    }
}

/** A mesh drawn once per instance transform. */
export class MultiMeshNode extends Node {
    /** The multi-mesh as loaded. */
    declare public data: Rnd.MultiMesh;
    /** The mesh. */
    public mesh: MeshNode | null = null;
    /** Instance transforms. */
    public xfms: Matrix43[] = this.data.xfms;

    /**
     * Draws every instance.
     *
     * @param ctx Draw context that receives the draws.
     * @returns Always true.
     */
    public override drawShowing(ctx: DrawContext): boolean {
        if (this.mesh === null) {
            return true;
        }
        for (const x of this.xfms) {
            this.mesh.pushDraw(ctx, x, true);
        }
        return true;
    }
}

/** One live particle. */
export interface Particle {
    /** The filtered frame the particle was emitted at. */
    birth: number;
    /** The filtered frame the particle expires at. */
    death: number;
    /** The world position. */
    pos: Float32Array;
    /** The world position before the last step. */
    prevPos: Float32Array;
    /** The velocity in world units per frame. */
    vel: Float32Array;
    /** The RGBA colour. */
    col: Float32Array;
    /** The RGBA colour change per frame, reaching the end colour at death. */
    colVel: Float32Array;
    /** The world size. */
    size: number;
    /** The wobble angular frequency in radians per frame. */
    bubbleFreq: number;
    /** The wobble phase in radians at frame 0. */
    bubblePhase: number;
    /** The wobble amplitude on each axis. */
    bubbleSize: Float32Array;
}

/** A simulated particle emitter. */
export class ParticleSysNode extends Node {
    /** The emitter as loaded. */
    declare public data: Rnd.ParticleSys;
    /** The particle material. */
    public mat: RtMat | null = null;
    /** Live particles, newest first. */
    public live: Particle[] = [];
    /** The current low end of the start colour range. */
    public startColorLow = this.data.startColorLow.slice();
    /** The current high end of the start colour range. */
    public startColorHigh = this.data.startColorHigh.slice();
    /** The current low end of the end colour range. */
    public endColorLow = this.data.endColorLow.slice();
    /** The current high end of the end colour range. */
    public endColorHigh = this.data.endColorHigh.slice();
    /** The current emission range in particles per frame. */
    public emitRate = this.data.emitRate.slice();
    private last: number | null = null;
    private acc = 0;
    private owner: ParticleSysNode | null = null;
    private sharers = new Set<ParticleSysNode>();

    /** The system whose particle pool this system uses (the configured owner, or itself). */
    public get particlesOwner(): ParticleSysNode {
        if (this.owner === null) {
            const name = this.data.particlesOwner;
            const found =
                name !== undefined && name !== '' && name !== this.name
                    ? this.world.find(name)
                    : null;
            this.setParticlesOwner(found instanceof ParticleSysNode ? found : null);
        }
        return this.owner!;
    }

    /**
     * Sets the system whose pool this system uses and frees every live particle.
     *
     * @param owner System that owns the pool, or null for this system's own pool.
     */
    public setParticlesOwner(owner: ParticleSysNode | null): void {
        this.owner?.sharers.delete(this);
        this.live = [];
        this.owner = owner ?? this;
        if (this.owner !== this) {
            this.owner.sharers.add(this);
        }
    }

    /**
     * Sets this system's pool size, then frees every particle drawn from its owner's pool.
     *
     * @param count Maximum particle count.
     */
    public setNumParticles(count: number): void {
        const owner = this.particlesOwner;
        this.data.maxParticles = count;
        owner.live = [];
        for (const s of owner.sharers) {
            s.live = [];
        }
    }

    /** Removes every particle. */
    public override startAnim(): void {
        this.live = [];
        super.startAnim();
    }

    /**
     * Steps the simulation by the frames since the last update and emits new particles.
     *
     * @param f Filtered frame.
     */
    public override setFrameSelf(f: number): void {
        if (this.last !== null) {
            this.update(f - this.last);
            this.spawn(f - this.last);
        }
        this.last = f;
    }

    private update(dt: number): void {
        if (dt === 0) {
            return;
        }
        const d = this.data;
        const f = this.filteredFrame;
        this.live = this.live.filter((p) => !(p.death <= f || f < p.birth));
        for (const p of this.live) {
            p.prevPos.set(p.pos);
            for (let c = 0; c < 3; c++) {
                p.pos[c] += p.vel[c] * dt;
            }
            if (d.bubble) {
                for (let c = 0; c < 3; c++) {
                    p.pos[c] +=
                        p.bubbleSize[c] *
                        (Math.cos(f * p.bubbleFreq + p.bubblePhase) * p.bubbleFreq * dt);
                }
            }
            for (let c = 0; c < 3; c++) {
                p.vel[c] += d.force[c] * dt;
            }
            for (let c = 0; c < 4; c++) {
                p.col[c] += p.colVel[c] * dt;
            }
        }
    }

    /**
     * Takes a particle from the owner's pool.
     *
     * @returns New live particle, or null when the owner and every system sharing the pool have
     * filled it.
     */
    public allocate(): Particle | null {
        const owner = this.particlesOwner;
        let used = owner.live.length;
        for (const s of owner.sharers) {
            used += s.live.length;
        }
        if (used >= owner.data.maxParticles) {
            return null;
        }
        const p: Particle = {
            birth: 0,
            death: 0,
            pos: new Float32Array(3),
            prevPos: new Float32Array(3),
            vel: new Float32Array(3),
            col: new Float32Array(4),
            colVel: new Float32Array(4),
            size: 0,
            bubbleFreq: 0,
            bubblePhase: 0,
            bubbleSize: new Float32Array(3),
        };
        this.live.unshift(p);
        return p;
    }

    /**
     * Gives a particle a random start colour and size.
     *
     * @param p Particle to change.
     */
    public randomizeColorAndSize(p: Particle): void {
        const d = this.data;
        for (let c = 0; c < 4; c++) {
            p.col[c] = randRange(this.startColorLow[c], this.startColorHigh[c]);
        }
        p.size = randRange(d.size[0], d.size[1]);
    }

    private spawn(dt: number): void {
        if (dt <= 0) {
            return;
        }
        const d = this.data;
        const f = this.filteredFrame;
        const w = this.trans!.world;
        this.acc += randRange(this.emitRate[0], this.emitRate[1]) * dt;
        while (this.acc >= 1) {
            const p = this.allocate();
            if (p === null) {
                this.acc = 0;
                return;
            }
            p.birth = f;
            p.death = p.birth + randRange(d.life[0], d.life[1]);
            const spd = randRange(d.speed[0], d.speed[1]);
            const pit = randRange(d.pitch[0], d.pitch[1]);
            const yaw = randRange(d.yaw[0], d.yaw[1]);
            const lv = [
                -Math.cos(pit) * Math.sin(yaw) * spd,
                Math.cos(pit) * Math.cos(yaw) * spd,
                Math.sin(pit) * spd,
            ];
            for (let c = 0; c < 3; c++) {
                p.vel[c] = lv[0] * w[c] + lv[1] * w[3 + c] + lv[2] * w[6 + c];
            }
            const lp = [0, 1, 2].map((c) => randRange(d.posLow[c], d.posHigh[c]));
            transformPoint43(w, lp[0], lp[1], lp[2], p.pos);
            if (d.bubble) {
                p.bubbleFreq = (2 * Math.PI) / randRange(d.bubblePeriod[0], d.bubblePeriod[1]);
                const phase0 = randRange(0, 2 * Math.PI);
                const a = randRange(0, 2 * Math.PI);
                const bs = randRange(d.bubbleSize[0], d.bubbleSize[1]);
                p.bubbleSize.set([Math.sin(a) * bs, 0, Math.cos(a) * bs]);
                for (let c = 0; c < 3; c++) {
                    p.pos[c] += p.bubbleSize[c] * Math.sin(phase0);
                }
                p.bubblePhase = phase0 - f * p.bubbleFreq;
            }
            this.randomizeColorAndSize(p);
            const life = p.death - p.birth;
            for (let c = 0; c < 4; c++) {
                p.colVel[c] =
                    (randRange(this.endColorLow[c], this.endColorHigh[c]) - p.col[c]) / life;
            }
            this.acc -= 1;
        }
    }

    /**
     * Draws the particles as sprites.
     *
     * @param ctx Draw context that receives the draws.
     * @returns Always true.
     */
    public override drawShowing(ctx: DrawContext): boolean {
        const spriteMode = 2;
        if (this.data.mode !== spriteMode || this.live.length === 0) {
            return true;
        }
        this.pushSprites(
            ctx,
            this.live.map((p) => p.pos),
        );
        return true;
    }

    /**
     * Adds a sprite draw of the live particles.
     *
     * @param ctx Draw context that receives the draw.
     * @param positions Position of each live particle, in the order of the live list.
     */
    public pushSprites(ctx: DrawContext, positions: Float32Array[]): void {
        const n = positions.length;
        const pos = new Float32Array(n * 3);
        const col = new Float32Array(n * 4);
        const size = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            pos.set(positions[i], i * 3);
            const p = this.live[i];
            if (p !== undefined) {
                col.set(p.col, i * 4);
                size[i] = p.size;
            }
        }
        ctx.commands.push({
            kind: 'sprites',
            positions: pos,
            colors: col,
            sizes: size,
            count: n,
            mat: this.mat,
            readZ: false,
            cam: ctx.cam,
        });
    }
}

interface GenInstance {
    frameOrg: number;
    scale: number;
    xfmMod: Matrix43;
}

/** Spawns copies that travel along a path. */
export class GeneratorNode extends Node {
    /** The generator as loaded. */
    declare public data: Rnd.Generator;
    /** The mesh spawned. */
    public mesh: MeshNode | null = null;
    /** The path copies follow. */
    public path: TransAnimNode | null = null;
    /** The view spawned. */
    public view: Node | null = null;
    /** The multi-mesh copies are drawn with. */
    public multiMesh: MultiMeshNode | null = null;
    /** The particle system copies are drawn with. */
    public particleSys: ParticleSysNode | null = null;
    /** The camera spawn culling uses. */
    public birthCam: CamNode | null = null;
    private instances: GenInstance[] = [];
    private nextSpawn: number | null = null;

    /**
     * Retires finished copies and spawns new ones up to the frame.
     *
     * @param f Filtered frame.
     */
    public override setFrameSelf(f: number): void {
        const d = this.data;
        if (this.nextSpawn === null) {
            this.nextSpawn = f;
            return;
        }
        const span = d.pathEndFrame - d.pathStartFrame;
        const dir = span > 0 ? 1 : -1;
        this.instances = this.instances.filter((inst) => {
            const age = f - inst.frameOrg;
            if (dir * span < age || age < 0) {
                if (age < 0) {
                    this.nextSpawn = inst.frameOrg;
                }
                this.particleSys?.live.pop();
                return false;
            }
            return true;
        });
        if (this.view !== null && !d.animateFromStart) {
            this.view.setFrame(this.filteredFrame);
        }
        if (d.rateGenLow < 0) {
            return;
        }
        this.nextSpawn = Math.max(this.nextSpawn, f - Math.abs(span));
        this.nextSpawn = Math.min(this.nextSpawn, f + d.rateGenHigh);
        const w = this.trans!.world;
        while (this.nextSpawn <= f) {
            if (this.birthCam !== null && d.birthFrontOnly) {
                const cw = this.birthCam.trans!.world;
                const dot =
                    (w[9] - cw[9]) * cw[3] + (w[10] - cw[10]) * cw[4] + (w[11] - cw[11]) * cw[5];
                if (dot < 0) {
                    return;
                }
            }
            const ang = [0, 1, 2].map((i) =>
                d.pathVarMax[i] > 0
                    ? (randRange(-d.pathVarMax[i], d.pathVarMax[i]) * Math.PI) / 180
                    : 0,
            );
            const rot = identity43();
            eulerToRows(ang, rot);
            const xfmMod = identity43();
            mul43(xfmMod, rot, w);
            const scale =
                d.scaleGenLow < d.scaleGenHigh
                    ? randRange(d.scaleGenLow, d.scaleGenHigh)
                    : d.scaleGenLow;
            this.instances.unshift({ frameOrg: this.nextSpawn, scale, xfmMod });
            if (this.particleSys !== null) {
                const p = this.particleSys.allocate();
                if (p !== null) {
                    this.particleSys.randomizeColorAndSize(p);
                }
            }
            this.nextSpawn += randRange(d.rateGenLow, d.rateGenHigh);
        }
    }

    /**
     * Draws every copy at its place on the path.
     *
     * @param ctx Draw context that receives the draws.
     * @returns Always true.
     */
    public override drawShowing(ctx: DrawContext): boolean {
        const d = this.data;
        if (this.path === null || !(this.mesh || this.view || this.multiMesh || this.particleSys)) {
            return true;
        }
        const span = d.pathEndFrame - d.pathStartFrame;
        const dir = span > 0 ? 1 : -1;
        const xfms: Matrix43[] = [];
        for (const inst of this.instances) {
            const age = this.filteredFrame - inst.frameOrg;
            const x = this.path.evalFrame(age * dir + d.pathStartFrame);
            for (let i = 0; i < 9; i++) {
                x[i] *= inst.scale;
            }
            mul43(x, x, inst.xfmMod);
            if (this.view !== null && this.view.trans !== null) {
                this.view.trans.local.set(x);
                if (d.animateFromStart) {
                    this.view.setFrame(age);
                }
                this.view.updateWorld(null);
                this.view.draw(ctx);
            } else if (this.mesh !== null && this.mesh.trans !== null) {
                this.mesh.trans.local.set(x);
                this.mesh.updateWorld(null);
                this.mesh.draw(ctx);
            } else {
                xfms.push(x);
            }
        }
        if (this.multiMesh !== null) {
            this.multiMesh.xfms = xfms;
            this.multiMesh.draw(ctx);
        } else if (this.particleSys !== null) {
            this.particleSys.pushSprites(
                ctx,
                xfms.map((x) => x.slice(9, 12)),
            );
        }
        return true;
    }
}

interface CharInfo {
    advance: number;
    u0: number;
    v0: number;
    u1: number;
    v1: number;
}

const blankCellDivisor = 4;
const noGlyph: CharInfo = { advance: 0, u0: 0, v0: 0, u1: 0, v1: 0 };

function buildCharMap(
    font: Rnd.Font,
    hasTex: boolean,
    atlas: Rnd.Bitmap | null,
    amplitude: boolean,
): Map<string, CharInfo> {
    const map = new Map<string, CharInfo>();
    let row = 0;
    let col = 0;
    for (const ch of font.chars) {
        if (amplitude && row >= Math.trunc(font.rows)) {
            break;
        }
        if (!hasTex) {
            map.set(ch, noGlyph);
        } else {
            let cellLeft = 0;
            let cellRight = 1;
            let inkFirst = 0;
            let inkLast = 1;
            if (atlas !== null) {
                cellLeft = Math.trunc((col * atlas.width) / font.cols);
                cellRight = Math.trunc(((col + 1) * atlas.width) / font.cols);
                const top = Math.trunc((row * atlas.height) / font.rows);
                const bottom = Math.trunc(((row + 1) * atlas.height) / font.rows);
                const inked = (x: number) => {
                    if (x < 0 || x >= atlas.width) {
                        return false;
                    }
                    for (let y = top; y < Math.min(bottom, atlas.height); y++) {
                        if (atlas.rgba[(y * atlas.width + x) * 4 + 3] !== 0) {
                            return true;
                        }
                    }
                    return false;
                };
                inkFirst = cellLeft;
                while (inkFirst !== cellRight && !inked(inkFirst)) {
                    inkFirst++;
                }
                let x = cellRight - 1;
                while (x !== cellLeft - 1 && !inked(x)) {
                    x--;
                }
                inkLast = x + 1;
            }
            const span = cellRight - cellLeft;
            if (inkFirst >= inkLast) {
                inkFirst = cellLeft;
                inkLast = cellLeft + Math.trunc(span / blankCellDivisor);
            }
            const inkSpan = inkLast - inkFirst;
            const u0 = (col + (inkFirst - cellLeft) / span) / font.cols;
            const v0 = row / font.rows;
            map.set(ch, {
                advance: (font.size * inkSpan) / span,
                u0,
                v0,
                u1: u0 + inkSpan / span / font.cols,
                v1: v0 + 1 / font.rows,
            });
        }
        if (++col >= Math.trunc(font.cols)) {
            col = 0;
            row++;
        }
    }
    return map;
}

const tabSpaces = '   ';
const maxTextLength = 800;

/** A text label, drawn as one glyph quad per character. */
export class TextNode extends Node {
    /** The text as loaded. */
    declare public data: Rnd.Text;
    /** The text before wrapping, with newlines between lines. */
    public text = this.data.text;
    /** The font material the glyphs draw with. */
    public mat: RtMat | null = null;
    private geometry: Geometry | null = null;
    private chars: Map<string, CharInfo> | null = null;
    private fontData: Rnd.Font | null = null;

    /**
     * Replaces the text and rebuilds the glyphs on the next draw.
     *
     * @param text New label text.
     */
    public setText(text: string): void {
        this.text = text;
        this.geometry = null;
    }

    private advance(c: string): number {
        return (this.chars!.get(c) ?? noGlyph).advance;
    }

    private measureRun(t: string, from: number, count: number): number {
        let w = 0;
        for (let i = 0; i < count; i++) {
            w += t[from + i] !== undefined ? this.advance(t[from + i]) : 0;
        }
        return Math.trunc(w);
    }

    private howManyFit(t: string, from: number): number {
        const wrap = this.data.wrapWidth;
        if (t[from] === '\n') {
            return 0;
        }
        let nl = t.indexOf('\n', from);
        if (nl < 0) {
            nl = t.length;
        }
        let sp = t.indexOf(' ', from);
        if (sp < 0) {
            sp = t.length;
        }
        let n = nl - from + 1;
        if (this.measureRun(t, from, n - 1) <= wrap) {
            return n - 1;
        }
        n = sp - from + 1;
        if (wrap < this.measureRun(t, from, n - 1)) {
            while (n > 0) {
                --n;
                if (this.measureRun(t, from, n - 1) <= wrap) {
                    return n;
                }
            }
            return n;
        }
        let fit = n;
        let word = sp;
        for (;;) {
            if (word + 1 >= t.length || t[word + 1] === '\n') {
                return fit;
            }
            const next = word + 1;
            sp = t.indexOf(' ', next);
            if (sp < 0) {
                const rest = t.length - next - 1;
                return wrap < this.measureRun(t, from, fit + rest) ? fit : fit + rest + 1;
            }
            const len = sp - next + 1;
            if (wrap < this.measureRun(t, from, fit + len - 1)) {
                return fit;
            }
            fit += len;
            word = sp;
        }
    }

    private wrapFrequency(text: string): string {
        if (this.howManyFit(text, 0) === text.length || text.length === 0) {
            return text;
        }
        let line = text;
        let pos = 0;
        do {
            let fit = this.howManyFit(line, pos);
            if (fit !== 0) {
                const brk = pos + fit;
                if (brk < line.length && line[brk] !== '\n') {
                    line = `${line.slice(0, brk)}\n${line.slice(brk)}`;
                } else {
                    fit++;
                }
            } else if (line[pos] === '\n') {
                pos++;
            }
            pos += fit;
        } while (pos < line.length);
        return line;
    }

    private wrapAmplitude(text: string): string {
        const out: string[] = [];
        let space = -1;
        let spaceOut = -1;
        let width = 0;
        let o = 0;
        for (let p = 0; p < text.length; p++, o++) {
            out[o] = text[p];
            if (text[p] === '\n') {
                width = 0;
                space = spaceOut = -1;
            } else if (text[p] === ' ') {
                space = p;
                spaceOut = o;
            }
            width += this.advance(text[p]);
            if (this.data.wrapWidth < width) {
                if (space !== -1) {
                    p = space;
                    o = spaceOut;
                }
                ++o;
                width = 0;
                out[o] = '\n';
                space = spaceOut = -1;
            }
        }
        return out.slice(0, o).join('');
    }

    private build(): void {
        const amplitude = this.world.manager.engine === 'amplitude';
        const font = this.world.manager.find<Rnd.Font>(this.data.font, 'Font');
        this.fontData = font;
        if (
            font === null ||
            (amplitude ? this.text.length === 0 : font.type !== Rnd.FontType.Material)
        ) {
            return;
        }
        this.mat = this.world.mat(font.mat);
        const atlasTex = this.mat?.stages[0]?.tex ?? '';
        const hasTex =
            atlasTex !== '' && this.world.manager.find<Rnd.Tex>(atlasTex, 'Tex') !== null;
        this.chars = buildCharMap(
            font,
            hasTex,
            hasTex ? this.world.getBitmap(atlasTex) : null,
            amplitude,
        );
        let text = this.text;
        if (amplitude) {
            text = text.replace(/\t/g, tabSpaces).slice(0, maxTextLength);
            if (this.data.wordWrap) {
                text = this.wrapAmplitude(text);
            }
        } else if (this.data.wordWrap) {
            text = this.wrapFrequency(text);
        }
        const info = (c: string) => this.chars!.get(c) ?? noGlyph;
        const align = this.data.align;
        const lines = text.split('\n');
        const glyphs = lines.reduce((n, l) => n + l.length, 0);
        const verts = new Float32Array(glyphs * 4 * Rnd.meshVertexFloats);
        const faces = new Uint16Array(glyphs * 6);
        let lineY = 0;
        if (align & Rnd.TextAlign.Middle) {
            lineY = -lines.length * 0.5;
        } else if (align & Rnd.TextAlign.Bottom) {
            lineY = -lines.length;
        }
        let g = 0;
        for (const line of lines) {
            let width = 0;
            for (const c of line) {
                width += info(c).advance + font.space;
            }
            let x = 0;
            if (align & Rnd.TextAlign.Center) {
                x = -width * 0.5;
            } else if (align & Rnd.TextAlign.Right) {
                x = -width;
            }
            const z = -lineY * font.size;
            const bottom = z - font.size;
            for (const c of line) {
                const ci = info(c);
                const right = x + ci.advance;
                const corners = [
                    [x, z, ci.u0, ci.v0],
                    [x, bottom, ci.u0, ci.v1],
                    [right, bottom, ci.u1, ci.v1],
                    [right, z, ci.u1, ci.v0],
                ];
                corners.forEach(([px, pz, u, v], k) => {
                    const o = (g * 4 + k) * Rnd.meshVertexFloats;
                    verts[o] = px;
                    verts[o + 2] = pz;
                    verts.set(this.data.color, o + 6);
                    verts[o + 10] = u;
                    verts[o + 11] = v;
                });
                faces.set([g * 4, g * 4 + 1, g * 4 + 2, g * 4, g * 4 + 2, g * 4 + 3], g * 6);
                x += ci.advance + font.space;
                g++;
            }
            lineY += 1;
        }
        this.geometry = new Geometry(verts, [faces]);
    }

    /** The font, once the glyphs have been built. */
    public get font(): Rnd.Font | null {
        return this.fontData ?? this.world.manager.find<Rnd.Font>(this.data.font, 'Font');
    }

    /**
     * Draws the label, building its glyphs on first use.
     *
     * @param ctx Draw context that receives the draw.
     * @returns Always true.
     */
    public override drawShowing(ctx: DrawContext): boolean {
        if (this.geometry === null) {
            this.build();
        }
        if (this.geometry === null || this.trans === null) {
            return true;
        }
        const zMode = this.data.zTest ? Rnd.ZMode.ZRead : Rnd.ZMode.None;
        const zFuncLess = 1;
        const zFuncNever = 0;
        const t = this.trans;
        ctx.commands.push({
            kind: 'mesh',
            geometry: this.geometry,
            lod: 0,
            xfm: getDrawXfm(
                { world: t.world, billboard: t.billboard, origin: zeroOrigin },
                ctx.cam,
            ),
            mat: this.mat,
            zMode,
            zFunc: this.data.zTest ? zFuncLess : zFuncNever,
            sphere: new Float32Array(4),
            multiMesh: false,
            cam: ctx.cam,
            env: ctx.env,
        });
        return true;
    }
}

const zeroOrigin = new Float32Array(3);
const standInAlpha = 1 / 255;
const standInSearchDepth = 4;

/** A view. Amplitude views hide outside their visible range and can show another view's draws. */
export class ViewNode extends Node {
    /** The view as loaded. */
    declare public data: Rnd.View;
    /** Whether the last frame set was inside the visible range. */
    public inRange = true;
    /** The view whose anims, transforms, and draws this view shows, or null for its own. */
    public childrenOwner: Node | null = null;

    private standInCache: boolean | null = null;

    private standIn(): boolean {
        if (this.standInCache !== null) {
            return this.standInCache;
        }
        const r = this.data.visibleRange;
        let found = false;
        if (r !== undefined && r[0] < r[1]) {
            const visit = (n: Node, depth: number): void => {
                for (const a of n.anims) {
                    if (found) {
                        return;
                    }
                    if (a instanceof MatAnimNode) {
                        const keys = a.keys.alpha;
                        const last = keys[keys.length - 1];
                        if (
                            last !== undefined &&
                            last.value <= standInAlpha &&
                            last.frame <= r[1]
                        ) {
                            found = true;
                        }
                    } else if (depth < standInSearchDepth) {
                        visit(a, depth + 1);
                    }
                }
            };
            visit(this, 0);
        }
        this.standInCache = found;
        return found;
    }

    /**
     * Tracks the visible range, freezing the anims and transforms outside it.
     *
     * @param _f Filtered frame; unused, the range tests the unfiltered frame.
     * @returns True inside the visible range.
     */
    public override setFrameSelf(_f: number): boolean {
        const r = this.data.visibleRange;
        if (this.world.showAllViews && !this.standIn()) {
            this.inRange = true;
        } else if (r !== undefined && r[0] < r[1]) {
            this.inRange = r[0] <= this.frame && this.frame < r[1];
        }
        if (this.trans !== null) {
            this.trans.frozen = !this.inRange;
        }
        return this.inRange;
    }

    /**
     * Hides the view outside its visible range, or draws the children owner's draws.
     *
     * @param ctx Draw context that receives the draws.
     * @returns False outside the visible range.
     */
    public override drawShowing(ctx: DrawContext): boolean {
        if (!this.inRange) {
            return false;
        }
        const owner = this.childrenOwner;
        if (owner === null) {
            return true;
        }
        for (const a of owner.anims) {
            a.setFrame(this.filteredFrame);
        }
        if (owner.trans !== null) {
            for (const c of owner.trans.children) {
                c.updateWorld(this.trans);
            }
        }
        for (const d of owner.draws) {
            d.draw(ctx);
        }
        return true;
    }
}

/** An animation of a particle system's colour ranges and emission rate. */
export class ParticleSysAnimNode extends Node {
    /** The animation as loaded. */
    declare public data: Rnd.ParticleSysAnim;
    /** The animated particle system. */
    public particleSys: ParticleSysNode | null = null;
    /** The animation whose keys are used. */
    public keys: Rnd.ParticleSysAnim = this.data;
    /** The ratio of the high to the low emission rate. */
    public emitRateRatio = this.data.emitRateRatio;

    /**
     * Moves the colour ranges to the keyed low ends and sets the emission rate for a frame.
     *
     * @param f Filtered frame.
     */
    public override setFrameSelf(f: number): void {
        const ps = this.particleSys;
        if (ps === null) {
            return;
        }
        const c = new Float32Array(4);
        const move = (low: Float32Array, high: Float32Array) => {
            for (let i = 0; i < 4; i++) {
                high[i] = c[i] + high[i] - low[i];
                low[i] = c[i];
            }
        };
        if (lerpKeys(this.keys.startColorKeys, f, c)) {
            move(ps.startColorLow, ps.startColorHigh);
        }
        if (lerpKeys(this.keys.endColorKeys, f, c)) {
            move(ps.endColorLow, ps.endColorHigh);
        }
        const rate = lerpFloatKeys(this.keys.emitRateKeys, f);
        if (rate !== null) {
            if (ps.emitRate[0] !== 0) {
                this.emitRateRatio = ps.emitRate[1] / ps.emitRate[0];
            }
            ps.emitRate[0] = rate;
            ps.emitRate[1] = rate * this.emitRateRatio;
        }
    }
}

function sameXfm(a: Matrix43, b: Matrix43): boolean {
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            return false;
        }
    }
    return true;
}

/** A motion trail that redraws the subject at its recent world transforms with falling alpha. */
export class BlurNode extends Node {
    /** The blur as loaded. */
    declare public data: Rnd.Blur;
    /** The mesh subject. */
    public mesh: MeshNode | null = null;
    /** The text subject, drawn in place of the mesh. */
    public text: TextNode | null = null;
    private xfms: Matrix43[] = [];
    private countdown = 1;

    /**
     * Draws the subject, then its trail, and records its world transform every `rate` draws.
     *
     * @param ctx Draw context that receives the draws.
     * @returns Always true.
     */
    public override drawShowing(ctx: DrawContext): boolean {
        const d = this.data;
        const subject: MeshNode | TextNode | null = this.text ?? this.mesh;
        if (subject === null) {
            return true;
        }
        subject.draw(ctx);
        if (d.length === 0) {
            return true;
        }
        let mat: RtMat | null = null;
        if (this.text !== null) {
            const font = this.text.font;
            if (font === null) {
                return true;
            }
            mat = this.world.mat(font.mat);
            if (mat === null) {
                return true;
            }
        }
        if (this.mesh !== null) {
            mat = this.mesh.mat;
            if (mat === null) {
                return true;
            }
        }
        const faded = mat!;
        this.countdown--;
        const t = subject.trans!;
        const savedLocal = t.local.slice();
        const savedWorld = t.world.slice();
        const start = faded.diffuse[3] * d.falloff;
        const step = start / (d.length * d.rate);
        let alpha = start - step * (d.rate - this.countdown);
        const recordStep = step * d.rate;
        const amplitude = this.world.manager.engine === 'amplitude';
        const savedZMode = this.mesh?.zMode ?? Rnd.ZMode.None;
        const savedZFunc = this.mesh?.zFunc ?? 0;
        if (this.text === null && (!amplitude || savedZMode !== Rnd.ZMode.None)) {
            this.mesh!.zMode = Rnd.ZMode.ZRead;
        }
        const owner: { mat: RtMat | null } = this.mesh !== null ? this.mesh : this.text!;
        const ownerMat = owner.mat;
        let previous: Matrix43 = savedWorld;
        for (const x of this.xfms) {
            if (!sameXfm(x, previous)) {
                const copy = faded.snapshot();
                copy.diffuse[3] = alpha;
                if (ownerMat === faded) {
                    owner.mat = copy;
                }
                t.local.set(x);
                t.updateWorld(null);
                subject.draw(ctx);
                owner.mat = ownerMat;
            }
            alpha -= recordStep;
            previous = x;
        }
        t.local.set(savedWorld);
        t.updateWorld(null);
        t.local.set(savedLocal);
        if (this.text === null) {
            this.mesh!.zFunc = savedZFunc;
            this.mesh!.zMode = savedZMode;
        }
        if (this.countdown === 0) {
            if (this.xfms.length === d.length) {
                this.xfms.pop();
            }
            this.xfms.unshift(savedWorld);
            this.countdown = d.rate;
        }
        return true;
    }
}

interface RibbonPoint {
    cam: Float32Array;
    screen: Float32Array;
    dir: Float32Array;
    offset: Float32Array;
    clipped: boolean;
}

const nearMargin = 0.01;
const straightCos = 0.99985;
const capStartU = 0;
const bodyU = 0.5;
const capEndU = 1;
const edgeFarV = 1;
const edgeNearV = 0;
const vertsPerCappedPair = 8;
const facesPerCappedPair = 6;
const capVerts = 4;

/** A camera-facing ribbon through points, rebuilt in camera space every draw. */
export class LineNode extends Node {
    /** The line as loaded. */
    declare public data: Rnd.Line;
    /** The ribbon material. */
    public mat: RtMat | null = null;
    private points: RibbonPoint[];
    private geometry: Geometry;
    private foldCos: number;

    constructor(world: World, data: Rnd.Line) {
        super(world, data);
        const n = data.points.length;
        this.points = data.points.map(() => ({
            cam: new Float32Array(3),
            screen: new Float32Array(2),
            dir: new Float32Array(2),
            offset: new Float32Array(2),
            clipped: false,
        }));
        this.foldCos = Math.cos(data.foldAngle);
        let pairs = n;
        if (data.hasCaps) {
            pairs = data.linePairs ? (n >> 1) * capVerts : n + 2;
        }
        const nVerts = n > 0 ? pairs * 2 : 0;
        const verts = new Float32Array(nVerts * Rnd.meshVertexFloats);
        for (let i = 0; i < n; i++) {
            const { caps, base } = this.slot(i, nVerts);
            const color = data.points[i].color;
            let v = base;
            const put = (u: number, vv: number) => {
                const o = v++ * Rnd.meshVertexFloats;
                verts[o + 10] = u;
                verts[o + 11] = vv;
                verts.set(color, o + 6);
            };
            if (caps === 1) {
                put(capStartU, edgeFarV);
                put(capStartU, edgeNearV);
            }
            put(bodyU, edgeFarV);
            put(bodyU, edgeNearV);
            if (caps === 2) {
                put(capEndU, edgeFarV);
                put(capEndU, edgeNearV);
            }
        }
        let nFaces = (pairs - 1) * 2;
        if (data.linePairs) {
            nFaces = data.hasCaps ? (nVerts + pairs) >> 1 : pairs;
        }
        const faces = new Uint16Array(Math.max(0, n > 0 ? nFaces : 0) * 3);
        for (let f = nFaces - 2; n > 0 && f >= 0; f -= 2) {
            let v = f;
            if (data.linePairs) {
                v = data.hasCaps
                    ? Math.trunc(f / facesPerCappedPair) * vertsPerCappedPair +
                      (f % facesPerCappedPair)
                    : f * 2;
            }
            faces.set([v, v + 2, v + 1, v + 1, v + 2, v + 3], f * 3);
        }
        this.geometry = new Geometry(verts, [faces]);
    }

    private slot(i: number, nVerts: number): { caps: number; base: number } {
        const d = this.data;
        if (!d.hasCaps) {
            return { caps: 0, base: i * 2 };
        }
        if (d.linePairs) {
            return { caps: (i & 1) !== 0 ? 2 : 1, base: i * capVerts };
        }
        if (i === 0) {
            return { caps: 1, base: 0 };
        }
        if (i === d.points.length - 1) {
            return { caps: 2, base: nVerts - capVerts };
        }
        return { caps: 0, base: (i + 1) * 2 };
    }

    private setPos(v: number, x: number, y: number, z: number): void {
        const o = v * Rnd.meshVertexFloats;
        const verts = this.geometry.verts;
        verts[o] = x;
        verts[o + 1] = y;
        verts[o + 2] = z;
    }

    private setDirection(p: RibbonPoint, next: Float32Array): void {
        let dx = next[0] - p.screen[0];
        let dy = next[1] - p.screen[1];
        if (dx !== 0 || dy !== 0) {
            const s = 1 / Math.sqrt(dx * dx + dy * dy);
            dx *= s;
            dy *= s;
        }
        p.dir[0] = dx;
        p.dir[1] = dy;
        p.offset[0] = -dy * this.data.width;
        p.offset[1] = dx * this.data.width;
    }

    private emitPair(v: number, p: RibbonPoint, cap: ArrayLike<number> | null): number {
        const cx = cap !== null ? cap[0] : 0;
        const cz = cap !== null ? cap[1] : 0;
        this.setPos(v, p.cam[0] - p.offset[0] + cx, p.cam[1], p.cam[2] - p.offset[1] + cz);
        this.setPos(v + 1, p.cam[0] + p.offset[0] + cx, p.cam[1], p.cam[2] + p.offset[1] + cz);
        return v + 2;
    }

    private ribbon(first: number, last: number, amplitude: boolean): void {
        const pts = this.points;
        for (let i = first; i < last; i++) {
            this.setDirection(pts[i], pts[i + 1].screen);
        }
        if (last > first) {
            pts[last].dir.set(pts[last - 1].dir);
            pts[last].offset.set(pts[last - 1].offset);
        }
        let edgePoint = [
            pts[first].screen[0] + pts[first].offset[0],
            pts[first].screen[1] + pts[first].offset[1],
        ];
        let edgeDir = [pts[first].dir[0], pts[first].dir[1]];
        let flipped = false;
        for (let i = first + 1; i < last; i++) {
            const p = pts[i];
            const q = pts[i - 1];
            const cos = p.dir[0] * q.dir[0] + p.dir[1] * q.dir[1];
            if (cos < this.foldCos) {
                flipped = !flipped;
            }
            if (flipped) {
                p.offset[0] = -p.offset[0];
                p.offset[1] = -p.offset[1];
            }
            const prevPoint = edgePoint;
            const prevDir = edgeDir;
            edgePoint = [p.screen[0] + p.offset[0], p.screen[1] + p.offset[1]];
            edgeDir = [p.dir[0], p.dir[1]];
            if (cos < straightCos) {
                const den = prevDir[0] * edgeDir[1] - edgeDir[0] * prevDir[1];
                let cx = edgePoint[0];
                let cy = edgePoint[1];
                if (den !== 0) {
                    const t =
                        (edgeDir[1] * (edgePoint[0] - prevPoint[0]) +
                            edgeDir[0] * (prevPoint[1] - edgePoint[1])) /
                        den;
                    cx = prevPoint[0] + t * prevDir[0];
                    cy = prevPoint[1] + t * prevDir[1];
                }
                p.offset[0] = cx - p.screen[0];
                p.offset[1] = cy - p.screen[1];
            }
        }
        if (flipped) {
            pts[last].offset[0] = -pts[last].offset[0];
            pts[last].offset[1] = -pts[last].offset[1];
        }
        let begin = first;
        let end = last;
        if (amplitude && !this.data.linePairs) {
            if (first === 0) {
                for (let i = last + 1; i < pts.length; i++) {
                    pts[i].offset.set(pts[last].offset);
                    pts[i].cam.set(pts[last].cam);
                }
            } else {
                for (let i = 0; i < first; i++) {
                    pts[i].offset.set(pts[first].offset);
                    pts[i].cam.set(pts[first].cam);
                }
            }
            begin = 0;
            end = pts.length - 1;
        }
        const nVerts = this.geometry.verts.length / Rnd.meshVertexFloats;
        let v = this.slot(begin, nVerts).base;
        const b = pts[begin];
        const e = pts[end];
        if (this.data.hasCaps) {
            v = this.emitPair(v, b, [-b.offset[1], b.offset[0]]);
        }
        for (let i = begin; i <= end; i++) {
            v = this.emitPair(v, pts[i], null);
        }
        if (this.data.hasCaps) {
            this.emitPair(
                v,
                e,
                flipped ? [-e.offset[1], e.offset[0]] : [e.offset[1], -e.offset[0]],
            );
        }
    }

    private clipToNear(clipped: RibbonPoint, visible: RibbonPoint, ratio: number): void {
        if (ratio === 0) {
            return;
        }
        if (ratio === 1) {
            clipped.cam.set(visible.cam);
            return;
        }
        for (let c = 0; c < 3; c++) {
            clipped.cam[c] = visible.cam[c] * ratio + clipped.cam[c] * (1 - ratio);
        }
    }

    private collapse(i: number, from: RibbonPoint): void {
        const nVerts = this.geometry.verts.length / Rnd.meshVertexFloats;
        let v = this.slot(i, nVerts).base;
        const count =
            this.world.manager.engine === 'amplitude'
                ? this.data.hasCaps
                    ? vertsPerCappedPair
                    : capVerts
                : this.data.hasCaps
                  ? 6
                  : 2;
        for (let k = 0; k < count; k++) {
            this.setPos(v++, from.cam[0], from.cam[1], from.cam[2]);
        }
    }

    private project(p: RibbonPoint, amplitude: boolean): void {
        const depth = amplitude ? p.cam[1] : Math.abs(p.cam[1]);
        p.screen[0] = p.cam[0] / depth;
        p.screen[1] = p.cam[2] / depth;
    }

    private buildAmplitude(near: number): boolean {
        const pts = this.points;
        const n = pts.length;
        let firstBehind = -1;
        let lastBehind = -1;
        pts.forEach((p, i) => {
            if (p.cam[1] < near) {
                lastBehind = i;
                if (firstBehind === -1) {
                    firstBehind = i;
                }
            }
        });
        if (firstBehind === 0 && lastBehind === n - 1) {
            return false;
        }
        if (!this.data.linePairs) {
            let start = 0;
            let end = n - 1;
            if (lastBehind !== -1) {
                const after = lastBehind + 1;
                if (n - after < firstBehind) {
                    const clipped = pts[firstBehind];
                    const visible = pts[firstBehind - 1];
                    const ratio = (near - visible.cam[1]) / (clipped.cam[1] - visible.cam[1]);
                    if (ratio === 0) {
                        clipped.cam.set(visible.cam);
                    } else if (ratio !== 1) {
                        this.clipToNear(clipped, visible, 1 - ratio);
                    }
                    end = firstBehind;
                } else {
                    const clipped = pts[lastBehind];
                    const visible = pts[after];
                    this.clipToNear(
                        clipped,
                        visible,
                        (near - clipped.cam[1]) / (visible.cam[1] - clipped.cam[1]),
                    );
                    start = lastBehind;
                }
            }
            for (let i = start; i <= end; i++) {
                this.project(pts[i], true);
            }
            this.ribbon(start, end, true);
            return true;
        }
        for (let i = 0; i < n - 1; i += 2) {
            const a = pts[i];
            let b = pts[i + 1];
            if (a.cam[1] < near) {
                if (b.cam[1] < near) {
                    b = a;
                } else {
                    this.clipToNear(a, b, (near - a.cam[1]) / (b.cam[1] - a.cam[1]));
                }
            } else if (b.cam[1] < near) {
                this.clipToNear(b, a, (near - b.cam[1]) / (a.cam[1] - b.cam[1]));
            }
            if (a === b) {
                this.collapse(i, b);
                continue;
            }
            this.project(a, true);
            this.project(b, true);
            this.ribbon(i, i + 1, true);
        }
        return true;
    }

    private buildFrequency(near: number): boolean {
        const pts = this.points;
        const n = pts.length;
        let all = true;
        for (const p of pts) {
            p.clipped = p.cam[1] < near;
            all &&= p.clipped;
        }
        if (all) {
            return false;
        }
        for (let i = 0; i < n; i++) {
            const p = pts[i];
            if (!p.clipped) {
                continue;
            }
            let other: RibbonPoint;
            if (i !== n - 1 && !pts[i + 1].clipped) {
                other = pts[i + 1];
            } else if (i !== 0 && !pts[i - 1].clipped) {
                other = pts[i - 1];
            } else {
                continue;
            }
            const t = (near - p.cam[1]) / (other.cam[1] - p.cam[1]);
            const s = 1 - t;
            for (let c = 0; c < 3; c++) {
                p.cam[c] = other.cam[c] * t + p.cam[c] * s;
            }
            p.clipped = false;
        }
        for (const p of pts) {
            if (!p.clipped) {
                this.project(p, false);
            }
        }
        if (!this.data.linePairs) {
            this.ribbon(0, n - 1, false);
            return true;
        }
        for (let i = 0; i < n - 1; i += 2) {
            if (!pts[i].clipped && !pts[i + 1].clipped) {
                this.ribbon(i, i + 1, false);
            } else {
                this.collapse(i, pts[i]);
            }
        }
        return true;
    }

    /**
     * Rebuilds the ribbon facing the current camera and draws it with the line's material.
     *
     * @param ctx Draw context that receives the draw.
     * @returns Always true.
     */
    public override drawShowing(ctx: DrawContext): boolean {
        if (this.points.length < 2 || this.trans === null) {
            return true;
        }
        const amplitude = this.world.manager.engine === 'amplitude';
        const view = viewedCam(ctx.cam).world;
        const toCam = identity43();
        invertRigid43(toCam, view);
        mul43(toCam, this.trans.world, toCam);
        this.data.points.forEach((p, i) =>
            transformPoint43(toCam, p.pos[0], p.pos[1], p.pos[2], this.points[i].cam),
        );
        const near = camNear(ctx.cam) + nearMargin;
        if (!(amplitude ? this.buildAmplitude(near) : this.buildFrequency(near))) {
            return true;
        }
        this.geometry.version++;
        const lineZFunc = 1;
        ctx.commands.push({
            kind: 'mesh',
            geometry: this.geometry,
            lod: 0,
            xfm: view.slice(),
            mat: this.mat,
            zMode: Rnd.ZMode.ZRead,
            zFunc: lineZFunc,
            sphere: new Float32Array(4),
            multiMesh: false,
            cam: ctx.cam,
            env: ctx.env,
        });
        return true;
    }
}

/** Every live node of a scene, linked by name. */
export class World {
    /** Node constructors for classes implemented outside this module. */
    public static factories = new Map<string, (world: World, data: Rnd.AnyObject) => Node>();
    /** Nodes by name. */
    public nodes = new Map<string, Node>();
    /** Movie nodes. */
    public movies: MovieNode[] = [];
    /** Live materials by name. */
    public mats = new Map<string, RtMat>();
    /** Whether views draw outside their visible ranges, as when the viewer flies freely. */
    public showAllViews = false;
    private shared = new Map<string, Geometry>();
    /** The decoded pixels of a texture, for code that reads texels. */
    public getBitmap: (texName: string) => Rnd.Bitmap | null = () => null;

    constructor(
        /** The loaded objects. */
        public manager: Rnd.Manager,
    ) {
        for (const o of manager.objects.values()) {
            this.nodes.set(o.name, this.createNode(o));
        }
        for (const n of this.nodes.values()) {
            this.link(n);
        }
        this.linkTransforms();
        for (const n of this.nodes.values()) {
            n.postLink();
        }
    }

    /**
     * Looks up a node.
     *
     * @template T Expected node class; the lookup does not check it.
     * @param name Object name.
     * @returns Node, or null when no node has the name.
     */
    public find<T extends Node>(name: string): T | null {
        return (this.nodes.get(name) as T | undefined) ?? null;
    }

    /**
     * Looks up the live material, creating it on first use.
     *
     * @param name Material name.
     * @returns Shared live material, or null for an empty or unknown name.
     */
    public mat(name: string): RtMat | null {
        if (name === '') {
            return null;
        }
        let m = this.mats.get(name);
        if (m === undefined) {
            const data = this.manager.find<Rnd.Mat>(name, 'Mat');
            if (data === null) {
                return null;
            }
            m = new RtMat(data);
            this.mats.set(name, m);
        }
        return m;
    }

    /**
     * Gets geometry that draws one mesh's vertices with another mesh's faces.
     *
     * @param verts Mesh supplying the vertices.
     * @param faces Mesh supplying the faces and edges.
     * @returns Geometry cached per mesh pair.
     */
    public sharedGeometry(verts: MeshNode, faces: MeshNode): Geometry {
        const key = `${verts.name}\0${faces.name}`;
        let g = this.shared.get(key);
        if (g === undefined) {
            g = new Geometry(verts.geometry!.verts, faces.geometry!.faces, faces.geometry!.edges);
            this.shared.set(key, g);
        }
        return g;
    }

    private createNode(o: Rnd.AnyObject): Node {
        switch (o.className) {
            case 'Mesh':
                return new MeshNode(this, o);
            case 'Cam':
                return new CamNode(this, o);
            case 'Light':
                return new LightNode(this, o);
            case 'Environ':
                return new EnvironNode(this, o);
            case 'TransAnim':
                return new TransAnimNode(this, o);
            case 'MatAnim':
                return new MatAnimNode(this, o);
            case 'MeshAnim':
                return new MeshAnimNode(this, o);
            case 'LightAnim':
                return new LightAnimNode(this, o);
            case 'Movie':
                return new MovieNode(this, o);
            case 'Arena':
                return new ArenaNode(this, o);
            case 'MultiMesh':
                return new MultiMeshNode(this, o);
            case 'ParticleSys':
                return new ParticleSysNode(this, o);
            case 'Generator':
                return new GeneratorNode(this, o);
            case 'Text':
                return new TextNode(this, o);
            case 'ParticleSysAnim':
                return new ParticleSysAnimNode(this, o);
            case 'Blur':
                return new BlurNode(this, o);
            case 'Line':
                return new LineNode(this, o);
            case 'View':
                return new ViewNode(this, o);
            default: {
                const f = World.factories.get(o.className);
                return f !== undefined ? f(this, o) : new Node(this, o);
            }
        }
    }

    private nodeList(names: string[]): Node[] {
        const out: Node[] = [];
        for (const n of names) {
            const node = this.nodes.get(n);
            if (node !== undefined) {
                out.push(node);
            }
        }
        return out;
    }

    private link(n: Node): void {
        const o = n.data as Rnd.AnyObject & {
            trans?: Rnd.Transformable | null;
            draw?: Rnd.Drawable | null;
            anim?: Rnd.Animatable | null;
        };
        const t =
            o.className === 'Mesh' ||
            o.className === 'Cam' ||
            o.className === 'Light' ||
            o.className === 'View' ||
            o.className === 'Arena' ||
            o.className === 'Generator' ||
            o.className === 'ParticleSys' ||
            o.className === 'Text' ||
            o.className === 'Line'
                ? o.trans
                : null;
        if (t) {
            n.trans = new TransNode(n.name, t);
        }
        if (
            o.className === 'Mesh' ||
            o.className === 'View' ||
            o.className === 'Arena' ||
            o.className === 'Generator' ||
            o.className === 'ParticleSys' ||
            o.className === 'MultiMesh' ||
            o.className === 'Environ' ||
            o.className === 'Tunnel' ||
            o.className === 'Cam' ||
            o.className === 'TransAnim' ||
            o.className === 'Text' ||
            o.className === 'Blur' ||
            o.className === 'Line'
        ) {
            const d = (o as { draw: Rnd.Drawable | null }).draw;
            if (d) {
                n.showing = d.showing;
                n.draws = this.nodeList(d.draws);
            }
        }
        if ('anim' in o && o.anim) {
            n.filters = o.anim.filters.map((f) => new FilterState(f));
            n.anims = this.nodeList(o.anim.anims);
        }

        if (n instanceof MeshNode) {
            const m = n.data;
            if (m.vertCount > 0 || m.faces.length > 0) {
                n.geometry = new Geometry(m.verts, [m.faces], m.edges);
            }
            n.mat = this.mat(m.mat);
            n.next = this.find<MeshNode>(m.next);
            const resolve = (name: string) => {
                const x = this.nodes.get(name);
                return x instanceof MeshNode ? x : n;
            };
            n.vertsOwner = resolve(m.vertsOwner);
            n.facesOwner = resolve(m.facesOwner);
            n.transOwner = resolve(m.transOwner);
        } else if (n instanceof EnvironNode) {
            n.lights = this.nodeList(n.data.lights).filter(
                (l): l is LightNode => l instanceof LightNode,
            );
        } else if (n instanceof TransAnimNode) {
            n.target = this.find(n.data.trans);
            const owner = this.manager.find<Rnd.TransAnim>(n.data.framesOwner, 'TransAnim');
            n.keys = owner ?? n.data;
        } else if (n instanceof MatAnimNode) {
            n.mat = this.mat(n.data.mat);
            n.keys = this.manager.find<Rnd.MatAnim>(n.data.keysOwner, 'MatAnim') ?? n.data;
        } else if (n instanceof MeshAnimNode) {
            n.mesh = this.find<MeshNode>(n.data.mesh);
            n.keys = this.manager.find<Rnd.MeshAnim>(n.data.keysOwner, 'MeshAnim') ?? n.data;
        } else if (n instanceof LightAnimNode) {
            n.light = this.find<LightNode>(n.data.light);
            n.keys = this.manager.find<Rnd.LightAnim>(n.data.keysOwner, 'LightAnim') ?? n.data;
        } else if (n instanceof MovieNode) {
            this.movies.push(n);
        } else if (n instanceof ArenaNode) {
            n.sections = n.data.sections.map((s) => ({
                data: s,
                view: this.find(s.view),
                loop: s.loop,
            }));
        } else if (n instanceof MultiMeshNode) {
            n.mesh = this.find<MeshNode>(n.data.mesh);
        } else if (n instanceof ParticleSysNode) {
            n.mat = this.mat(n.data.mat);
        } else if (n instanceof ParticleSysAnimNode) {
            n.particleSys = this.find<ParticleSysNode>(n.data.particleSys);
            n.keys =
                this.manager.find<Rnd.ParticleSysAnim>(n.data.framesOwner, 'ParticleSysAnim') ??
                n.data;
        } else if (n instanceof BlurNode) {
            const mesh = this.find(n.data.mesh);
            const text = this.find(n.data.text);
            n.mesh = mesh instanceof MeshNode ? mesh : null;
            n.text = text instanceof TextNode ? text : null;
        } else if (n instanceof LineNode) {
            n.mat = this.mat(n.data.mat);
        } else if (n instanceof ViewNode) {
            const owner = n.data.childrenOwner;
            const node =
                owner !== undefined && owner !== '' && owner !== n.name ? this.find(owner) : null;
            n.childrenOwner = node instanceof ViewNode ? node : null;
        } else if (n instanceof GeneratorNode) {
            const d = n.data;
            n.mesh = this.find<MeshNode>(d.mesh);
            n.path = this.find<TransAnimNode>(d.path);
            n.view = this.find(d.view);
            n.multiMesh = this.find<MultiMeshNode>(d.multiMesh);
            n.particleSys = this.find<ParticleSysNode>(d.particleSys);
            n.birthCam = this.find<CamNode>(d.birthCam);
        }
    }

    private linkTransforms(): void {
        for (const n of this.nodes.values()) {
            if (n.trans === null) {
                continue;
            }
            const o = n.data as { trans: Rnd.Transformable };
            for (const c of o.trans.children) {
                const child = this.nodes.get(c);
                if (child?.trans) {
                    n.trans.children.push(child.trans);
                    child.trans.parent = n.trans;
                }
            }
            if (n instanceof ArenaNode) {
                const arena = n;
                n.trans.afterUpdate = () => arena.afterWorldUpdate();
            }
        }
    }
}
