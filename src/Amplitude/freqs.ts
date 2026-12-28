import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { DataFetcher } from '../DataFetcher.js';
import { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import { SceneContext, SceneDesc } from '../SceneBase.js';
import * as UI from '../ui.js';
import { SceneGfx, ViewerRenderInput } from '../viewer.js';
import {
    TransNode,
    bracket,
    eulerToRows,
    evalAmpTransAnim,
    identity43,
    lerpKeys,
    mul43,
    quatSlerp,
    quatToRows,
    transformPoint43,
} from '../Frequency/anim.js';
import {
    BitmapResolver,
    FrequencyRenderer,
    FrequencyScene,
    MovieTexture,
    createFittedSelect,
} from '../Frequency/render.js';
import * as F from '../Frequency/rnd.js';
import {
    CamNode,
    CamState,
    DrawContext,
    EnvironNode,
    Geometry,
    MeshNode,
    RtMat,
    World,
} from '../Frequency/scene.js';
import { DataArray, findArray, findNumbers, findSymbol } from './dta.js';
import { Manager, decodeChunkStream, decodeGzip, decodeHmxBitmap } from './rnd.js';

const pathBase = 'Amplitude';

/** A preset FreQ of the manifest. */
export interface Prefab {
    /** The preset's key. */
    key: string;
    /** The FreQ's name. */
    name: string;
    /** Whether the preset starts locked. */
    locked: boolean;
    /** The part types, colours, and emblem. */
    settings: DataArray;
}

/** The files a FreQ loads from. */
export interface FreqFiles {
    /**
     * Fetches and decodes a file.
     *
     * @param path File path relative to the data root.
     * @returns Decoded file bytes.
     */
    fetch(path: string): Promise<ArrayBufferSlice>;
    /**
     * Checks whether a file exists.
     *
     * @param path File path relative to the data root.
     * @returns True when the file exists.
     */
    has(path: string): boolean;
}

interface Manifest {
    files: string[];
    freqs: { avatar: DataArray; prefabs: Prefab[] };
}

const enum Part {
    LeftArm,
    RightArm,
    Head,
    Torso,
    LowerBody,
    HeadGear,
    FaceGear,
    Instrument,
    Count,
}

const parentPart: (Part | null)[] = [
    Part.Torso,
    Part.Torso,
    Part.Torso,
    Part.LowerBody,
    null,
    Part.Head,
    Part.Head,
    Part.Torso,
];
const bodyParts = [
    Part.Head,
    Part.Torso,
    Part.LowerBody,
    Part.HeadGear,
    Part.FaceGear,
    Part.Instrument,
];
const jointUpdateOrder = [Part.Torso, Part.Instrument, Part.Head, Part.FaceGear, Part.HeadGear];
const drawOrder = [
    Part.LowerBody,
    Part.Torso,
    Part.LeftArm,
    Part.RightArm,
    Part.Head,
    Part.FaceGear,
    Part.HeadGear,
    Part.Instrument,
];

const bodyKey = 5;
const poseKey = 4;
const loopType = 3;
const noneSymbol = 'fm_none';
const idleAnim = 'idle';
const never = 1e7;
const halfway = 0.5;
const farCam = 'game_far';
const defaultAnimBlend = 200;
const defaultTimeToIdle = 3840;
const defaultCamBlend = 480;
const defaultColor = 0.5;
const gemLanes = 3;

const ticksPerBeat = 480;
const galleryBpm = 120;
const msPerTick = 60000 / galleryBpm / ticksPerBeat;

class Files implements FreqFiles {
    private cache = new Map<string, Promise<ArrayBufferSlice>>();
    public present: Set<string>;

    constructor(
        private dataFetcher: DataFetcher,
        public manifest: Manifest,
    ) {
        this.present = new Set(manifest.files);
    }

    public has(path: string): boolean {
        return this.present.has(path);
    }

    public fetch(path: string): Promise<ArrayBufferSlice> {
        let p = this.cache.get(path);
        if (p === undefined) {
            p = this.dataFetcher.fetchData(`${pathBase}/${encodeURI(path)}`).then((d) => {
                const slice = d as ArrayBufferSlice;
                return path.endsWith('.rnd')
                    ? decodeChunkStream(slice)
                    : path.endsWith('.gz')
                      ? decodeGzip(slice)
                      : slice;
            });
            this.cache.set(path, p);
        }
        return p;
    }
}

function normalizePath(path: string): string {
    const out: string[] = [];
    for (const c of path.replace(/\\/g, '/').toLowerCase().split('/')) {
        if (c === '..') {
            out.pop();
        } else if (c !== '.' && c !== '') {
            out.push(c);
        }
    }
    return out.join('/');
}

function bitmapPath(loadDir: string, file: string): string {
    const p = normalizePath(`${loadDir}/${file}`);
    const slash = p.lastIndexOf('/');
    return `${p.slice(0, slash + 1)}gen/${p.slice(slash + 1)}.gz`;
}

function dirOf(path: string): string {
    return path.slice(0, path.lastIndexOf('/'));
}

function invert43(m: F.Matrix43): F.Matrix43 {
    const [a, b, c, d, e, f, g, h, i] = m;
    const A = e * i - f * h;
    const B = f * g - d * i;
    const C = d * h - e * g;
    const inv = 1 / (a * A + b * B + c * C);
    const r = Float32Array.of(
        A * inv,
        (c * h - b * i) * inv,
        (b * f - c * e) * inv,
        B * inv,
        (a * i - c * g) * inv,
        (c * d - a * f) * inv,
        C * inv,
        (b * g - a * h) * inv,
        (a * e - b * d) * inv,
        0,
        0,
        0,
    );
    for (let k = 0; k < 3; k++) {
        r[9 + k] = -(m[9] * r[k] + m[10] * r[3 + k] + m[11] * r[6 + k]);
    }
    return r;
}

type Vec3 = [number, number, number];

const blendFrom = new Float32Array(4);
const blendTo = new Float32Array(4);
const blendRot = new Float32Array(4);
const transFrom = new Float32Array(3);
const transTo = new Float32Array(3);

function blendTrans(
    keys: F.Key<Float32Array>[],
    from: number,
    to: number,
    blend: number,
    out: Float32Array,
): void {
    if (blend >= 1) {
        lerpKeys(keys, to, out);
        return;
    }
    if (!lerpKeys(keys, from, transFrom) || !lerpKeys(keys, to, transTo)) {
        return;
    }
    for (let c = 0; c < 3; c++) {
        out[c] = transFrom[c] + (transTo[c] - transFrom[c]) * blend;
    }
}

function eulerQuat(a: ArrayLike<number>): Float32Array {
    const sx = Math.sin(a[0] * halfway);
    const cx = Math.cos(a[0] * halfway);
    const sy = Math.sin(a[1] * halfway);
    const cy = Math.cos(a[1] * halfway);
    const sz = Math.sin(a[2] * halfway);
    const cz = Math.cos(a[2] * halfway);
    const x = sx * cy;
    const y = cx * sy;
    const z = sx * sy;
    const w = cx * cy;
    return Float32Array.of(cz * x - sz * y, cz * y + sz * x, cz * z + sz * w, cz * w - sz * z);
}

function rotationAt(keys: F.Key<Float32Array>[], frame: number, out: Float32Array): void {
    const b = bracket(keys, frame);
    if (b !== null) {
        quatSlerp(b.prev.value, b.next.value, out, b.t);
    }
}

function evalBone(bone: Bone, from: number, to: number, blend: number, m: F.Matrix43): void {
    if (blend >= 1) {
        evalAmpTransAnim(bone.anim, bone.keys, to, m);
        return;
    }
    const keys = bone.keys.amp!;
    if (keys.transKeys.length > 0) {
        blendTrans(keys.transKeys, from, to, blend, m.subarray(9, 12));
    }
    if (keys.rotKeys.length === 0) {
        return;
    }
    rotationAt(keys.rotKeys, from, blendFrom);
    rotationAt(keys.rotKeys, to, blendTo);
    quatSlerp(blendFrom, blendTo, blendRot, blend);
    quatToRows(blendRot, m);
}

function cross(a: Vec3, b: Vec3): Vec3 {
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function normalize(v: Vec3): Vec3 {
    const s = 1 / Math.hypot(v[0], v[1], v[2]);
    return [v[0] * s, v[1] * s, v[2] * s];
}

class Anim {
    public loop = false;
    public start = 0;
    public end = 0;
    private offset = 0;

    constructor(
        anims: DataArray,
        public name: string,
        key: number,
        t: number,
    ) {
        const a = findArray(anims, name)!;
        const ranges = a.slice(1) as DataArray[];
        const r = ranges.find((x) => x[0] === key) ?? ranges[0];
        this.loop = r[0] === loopType;
        this.start = r[1] as number;
        this.end = this.start + (r[2] as number);
        this.offset = this.start - (this.loop ? 0 : t);
    }

    public frame(t: number): number {
        if (this.loop) {
            const length = this.end - this.start;
            let phase = (t + this.offset - this.start) % length;
            if (phase < 0) {
                phase += length;
            }
            return this.start + phase;
        }
        return Math.min(this.end, Math.max(this.start, t + this.offset));
    }

    public done(t: number): boolean {
        return !this.loop && this.end < t + this.offset;
    }
}

class AnimState {
    public clipNames: string[] = [];
    public time = 0;
    public body!: Anim;
    public poseAnim!: Anim;
    public pose = noneSymbol;
    public bodyBlend = 1;
    public poseBlend = 1;
    public instrument = noneSymbol;
    public instrumentAlpha = 1;
    public currentCam = '';
    public previousCam = '';
    public camBlendStart = never;
    private prevBody!: Anim;
    private prevPoseAnim!: Anim;
    private prevPose = noneSymbol;
    private bodyBlendStart = never;
    private poseBlendStart = never;
    private poseChangeTime = never;
    private oneShot = false;
    private activeTime = 0;

    constructor(
        private anims: DataArray,
        public instruments: Set<string>,
        private animBlend: number,
        private timeToIdle: number,
    ) {
        this.reset();
    }

    public get prevBodyFrame(): number {
        return this.prevBody.frame(this.time);
    }

    public get prevPoseFrame(): number {
        return this.prevPoseAnim.frame(this.time);
    }

    private anim(name: string, key: number): Anim {
        return new Anim(this.anims, name, key, this.time);
    }

    public reset(): void {
        this.oneShot = false;
        this.prevPose = noneSymbol;
        this.poseChangeTime = never;
        this.activeTime = this.time;
        this.pose = noneSymbol;
        this.bodyBlendStart = never;
        this.poseBlendStart = never;
        this.prevBody =
            this.body =
            this.prevPoseAnim =
            this.poseAnim =
                this.anim(idleAnim, bodyKey);
    }

    public setPose(pose: string, immediate: boolean): void {
        const old = this.pose;
        if (pose === old) {
            return;
        }
        if (immediate) {
            this.poseChangeTime = never;
            this.poseBlendStart = never;
        } else if (this.oneShot) {
            this.prevPose = pose;
            this.prevPoseAnim = this.anim(pose, poseKey);
            return;
        } else {
            this.poseChangeTime = this.time;
            this.poseBlendStart = this.time;
        }
        this.pose = pose;
        this.prevPose = old;
        this.prevPoseAnim = this.poseAnim;
        this.poseAnim = pose === noneSymbol ? this.body : this.anim(pose, poseKey);
    }

    public setBaseAnim(name: string, oneShot: boolean, immediate: boolean): void {
        if (name === this.body.name) {
            return;
        }
        if (oneShot) {
            if (!this.oneShot) {
                this.prevBody = this.body;
                this.prevPoseAnim = this.poseAnim;
                this.prevPose = this.pose;
                this.setCamera(farCam);
                const start = immediate ? never : this.time;
                this.bodyBlendStart = this.poseChangeTime = this.poseBlendStart = start;
            }
            this.body = this.poseAnim = this.anim(name, bodyKey);
            this.oneShot = true;
            this.pose = noneSymbol;
            return;
        }
        if (immediate) {
            this.prevBody = this.body;
            this.body = this.anim(name, bodyKey);
            this.bodyBlendStart = never;
            if (this.pose === noneSymbol) {
                this.prevPoseAnim = this.poseAnim;
                this.poseAnim = this.body;
                this.poseBlendStart = never;
            }
            return;
        }
        if (this.oneShot || this.body.name === idleAnim) {
            this.prevBody = this.anim(name, bodyKey);
            if (!this.oneShot && this.pose === noneSymbol) {
                this.prevPoseAnim = this.poseAnim;
                this.poseAnim = this.prevBody;
                this.poseBlendStart = this.bodyBlendStart;
            }
            return;
        }
        this.prevBody = this.body;
        this.body = this.anim(name, bodyKey);
        this.bodyBlendStart = this.time;
        if (this.pose === noneSymbol) {
            this.prevPoseAnim = this.poseAnim;
            this.poseAnim = this.body;
            this.poseBlendStart = this.bodyBlendStart;
        }
    }

    public catchGem(key: number, restartPose: boolean): void {
        if (this.oneShot) {
            return;
        }
        if (restartPose && this.pose !== noneSymbol) {
            this.poseAnim = this.anim(this.poseAnim.name, key);
        }
        if (this.body.name === idleAnim && this.prevBody.loop) {
            [this.body, this.prevBody] = [this.prevBody, this.body];
            this.bodyBlendStart = this.time;
        }
        this.activeTime = this.time;
    }

    public setCamera(name: string): void {
        if (name === this.currentCam) {
            return;
        }
        this.previousCam = this.currentCam;
        this.currentCam = name;
        this.camBlendStart = this.time;
    }

    public update(t: number): void {
        this.time = t;
        if (t < this.activeTime) {
            this.activeTime = t;
        }
        if (this.oneShot && this.body.done(t)) {
            [this.body, this.prevBody] = [this.prevBody, this.body];
            [this.poseAnim, this.prevPoseAnim] = [this.prevPoseAnim, this.poseAnim];
            [this.pose, this.prevPose] = [this.prevPose, this.pose];
            this.bodyBlendStart = this.poseChangeTime = this.poseBlendStart = t;
            this.setCamera(this.previousCam);
            this.oneShot = false;
            this.activeTime = t;
        }
        if (!this.oneShot && this.body.name !== idleAnim && this.activeTime + this.timeToIdle < t) {
            this.prevBody = this.body;
            this.body = this.anim(idleAnim, bodyKey);
            this.bodyBlendStart = t;
        }
        this.updateInstrument();
        [this.bodyBlend, this.bodyBlendStart] = this.blend(this.bodyBlendStart);
        [this.poseBlend, this.poseBlendStart] = this.blend(this.poseBlendStart);
    }

    private updateInstrument(): void {
        if (this.poseChangeTime === never) {
            this.instrument = this.pose;
            this.instrumentAlpha = 1;
            return;
        }
        const blend = Math.abs(this.time - this.poseChangeTime) / this.animBlend;
        if (blend < halfway) {
            this.instrument = this.prevPose;
            this.instrumentAlpha = Math.max(1 - blend * 2, 0);
            return;
        }
        this.instrument = this.pose;
        this.instrumentAlpha = (blend - halfway) * 2;
        if (this.instrumentAlpha >= 1) {
            this.poseChangeTime = never;
            this.instrumentAlpha = 1;
        }
    }

    private blend(start: number): [number, number] {
        if (start === never) {
            return [1, never];
        }
        const blend = Math.abs(this.time - start) / this.animBlend;
        return blend > 1 ? [1, never] : [blend, start];
    }
}

interface Bone {
    node: MeshNode;
    anim: F.TransAnim;
    keys: F.TransAnim;
}

interface PartState {
    draw: MeshNode | null;
    root: MeshNode | null;
    joint: MeshNode | null;
    mat: RtMat | null;
    color: Float32Array;
    bones: Bone[];
}

interface ArmChain {
    fore: MeshNode;
    hand: MeshNode;
    upperLength: number;
    foreLength: number;
}

class ClipLibrary {
    private anims = new Map<string, { anim: F.TransAnim; keys: F.TransAnim }>();

    constructor(public manager: Manager) {}

    public get(bone: string): { anim: F.TransAnim; keys: F.TransAnim } | null {
        let e = this.anims.get(bone);
        if (e === undefined) {
            const keys = this.manager.find<F.TransAnim>(`fbase_${bone}.tnm`, 'TransAnim');
            if (keys === null || keys.amp === undefined) {
                return null;
            }
            keys.amp.scaleKeys = [];
            if (bone !== 'pelvis' && bone.slice(1, 5) !== 'arm_') {
                keys.amp.transKeys = [];
            }
            e = {
                anim: {
                    ...keys,
                    transInterp: F.Interp.Linear,
                    repeatTrans: false,
                    followPath: false,
                },
                keys,
            };
            this.anims.set(bone, e);
        }
        return e;
    }
}

class Freq {
    public world: World;
    public parts: PartState[] = [];
    private arms = new Map<Part, ArmChain>();
    private instrType = '';
    public place: TransNode;
    public links: [TransNode, TransNode][] = [];

    constructor(
        manager: Manager,
        loaded: F.AnyObject[][],
        private avatar: DataArray,
        private library: ClipLibrary,
        settings: DataArray,
        emblemTex: string | null,
        x: number,
        y: number,
        z: number,
    ) {
        this.world = new World(manager);
        const w = this.world;
        const xfm = identity43();
        xfm[9] = x;
        xfm[10] = y;
        xfm[11] = z;
        this.place = new TransNode('place', {
            local: xfm,
            world: xfm.slice(),
            children: [],
            billboard: 0,
            origin: new Float32Array(3),
        });

        for (let p = 0; p < Part.Count; p++) {
            const pc = partConfig(avatar, p);
            const s = settings.find((e) => Array.isArray(e) && e[0] === p) as DataArray | undefined;
            const rgb = s !== undefined ? findNumbers(s, 'color') : [];
            const color = Float32Array.from(
                [0, 1, 2],
                (c) => Math.trunc((rgb[c] ?? defaultColor) * 255) / 255,
            );
            const state: PartState = {
                draw: null,
                root: null,
                joint: null,
                mat: null,
                color,
                bones: [],
            };
            this.parts.push(state);
            if (parentPart[p] !== null) {
                state.joint = w.find<MeshNode>(`${findSymbol(pc, 'trans_root')}_joint.mesh`);
            }
            if (p === Part.Instrument) {
                continue;
            }
            state.draw = w.find<MeshNode>(`${findSymbol(pc, 'draw_root')}.mesh`);
            state.root = w.find<MeshNode>(`${findSymbol(pc, 'trans_root')}.mesh`);
            state.root?.trans?.local.set(identity43());
            const firstMat = loaded[p === Part.RightArm ? Part.LeftArm : p].find(
                (o) => o.className === 'Mat',
            );
            state.mat = firstMat !== undefined ? w.mat(firstMat.name) : null;
            if (state.mat !== null) {
                state.mat.ambient.set(color, 0);
            }
            if (state.draw !== null) {
                setMatTree(state.draw, state.mat);
            }
            for (const b of (findArray(pc, 'anims') ?? []).slice(1) as string[]) {
                const node = w.find<MeshNode>(`${b}.mesh`);
                const clip = library.get(b);
                if (node !== null && node.trans !== null && clip !== null) {
                    state.bones.push({ node, ...clip });
                }
            }
        }
        for (const side of [Part.LeftArm, Part.RightArm]) {
            const st = this.parts[side];
            const fore = st.bones[0]?.node;
            const hand = st.bones[1]?.node;
            if (
                st.root === null ||
                st.root.trans === null ||
                fore === undefined ||
                hand === undefined
            ) {
                continue;
            }
            st.root.trans.children = st.root.trans.children.filter((c) => c !== fore.trans);
            fore.trans!.children = fore.trans!.children.filter((c) => c !== hand.trans);
            const dist = (a: TransNode, b: TransNode) =>
                Math.hypot(
                    a.world[9] - b.world[9],
                    a.world[10] - b.world[10],
                    a.world[11] - b.world[11],
                );
            this.arms.set(side, {
                fore,
                hand,
                upperLength: dist(st.root.trans, fore.trans!),
                foreLength: dist(fore.trans!, hand.trans!),
            });
        }
        const torsoMat = this.parts[Part.Torso].mat;
        if (torsoMat !== null && torsoMat.stages.length >= 2) {
            const last = torsoMat.stages.length - 1;
            if (emblemTex !== null) {
                torsoMat.stages[last].tex = emblemTex;
                torsoMat.data.stages[last].blend = F.Blend.SrcAlpha;
            } else {
                torsoMat.data.stages[last].blend = F.Blend.Dest;
            }
        }
        this.setInstrument(noneSymbol);
        this.buildLinks();
    }

    public setInstrument(type: string): void {
        if (type === this.instrType) {
            return;
        }
        this.instrType = type;
        const pc = partConfig(this.avatar, Part.Instrument);
        const n = findArray(findArray(pc, 'types')!, type)?.[1] as number;
        const st = this.parts[Part.Instrument];
        const mesh = this.world.find<MeshNode>(`instr_${String(n).padStart(2, '0')}.mesh`);
        st.draw = st.root = mesh;
        mesh?.trans?.local.set(identity43());
        st.mat = mesh?.mat ?? null;
        st.mat?.ambient.set(st.color, 0);
        const clip = this.library.get('instr');
        st.bones = mesh !== null && clip !== null ? [{ node: mesh, ...clip }] : [];
    }

    private buildLinks(): void {
        const bones = new Set<TransNode>();
        for (let p = 0; p < Part.Count; p++) {
            const st = this.parts[p];
            for (const n of [st.root, st.joint, ...st.bones.map((b) => b.node)]) {
                if (n !== null && n.trans !== null) {
                    bones.add(n.trans);
                }
            }
        }
        for (const b of bones) {
            const st = this.parts.find((s) => s.root?.trans === b && s.joint?.trans);
            let parent: TransNode | null = st !== undefined ? st.joint!.trans : b.parent;
            while (parent !== null && !bones.has(parent)) {
                parent = parent.parent;
            }
            if (parent !== null) {
                this.links.push([b, parent]);
            }
        }
    }

    public pose(state: AnimState): void {
        const t = state.time;
        this.setInstrument(state.instrument);
        const instrMat = this.parts[Part.Instrument].mat;
        if (instrMat !== null) {
            instrMat.diffuse[3] = state.instrumentAlpha;
        }
        const body = state.body.frame(t);
        const prevBody = state.prevBodyFrame;
        for (const p of bodyParts) {
            for (const b of this.parts[p].bones) {
                evalBone(b, prevBody, body, state.bodyBlend, b.node.trans!.local);
            }
        }
        this.parts[Part.LowerBody].root?.updateWorld(this.place);
        for (const p of jointUpdateOrder) {
            const st = this.parts[p];
            if (st.root !== null && st.joint !== null) {
                st.root.updateWorld(st.joint.trans);
            }
        }
        const poseFrame = state.poseAnim.frame(t);
        const prevPose = state.prevPoseFrame;
        for (const side of [Part.LeftArm, Part.RightArm]) {
            this.solveArm(side, prevPose, poseFrame, state.poseBlend);
        }
    }

    private solveArm(side: Part, from: number, f: number, blend: number): void {
        const st = this.parts[side];
        const arm = this.arms.get(side);
        const instr = this.parts[Part.Instrument].root;
        if (arm === undefined || st.joint === null || instr === null || st.bones.length < 2) {
            return;
        }
        const joint = st.joint.trans!;
        const toJoint = identity43();
        mul43(toJoint, instr.trans!.world, invert43(joint.world));
        const handBone = st.bones[1];
        const foreBone = st.bones[0];
        const hand = identity43();
        evalBone(handBone, from, f, blend, hand);
        mul43(hand, hand, toJoint);
        const poleLocal = new Float32Array(3);
        const poleOut = new Float32Array(3);
        blendTrans(foreBone.keys.amp!.transKeys, from, f, blend, poleLocal);
        transformPoint43(toJoint, poleLocal[0], poleLocal[1], poleLocal[2], poleOut);
        const pole: Vec3 = [poleOut[0], poleOut[1], poleOut[2]];

        const wrist: Vec3 = [hand[9], hand[10], hand[11]];
        const reach = Math.hypot(...wrist);
        const toShoulder: Vec3 = [
            (wrist[0] * -1) / reach,
            (wrist[1] * -1) / reach,
            (wrist[2] * -1) / reach,
        ];
        const axis = normalize(
            cross([pole[0] - wrist[0], pole[1] - wrist[1], pole[2] - wrist[2]], toShoulder),
        );
        const bend = cross(toShoulder, axis);
        const lf2 = arm.foreLength * arm.foreLength;
        const along = Math.min(
            (lf2 - arm.upperLength * arm.upperLength + reach * reach) / (reach + reach),
            arm.foreLength,
        );
        const out = Math.sqrt(lf2 - along * along);
        const elbow: Vec3 = [0, 1, 2].map(
            (c) => toShoulder[c] * along + bend[c] * out + wrist[c],
        ) as Vec3;
        const sign = side === Part.LeftArm ? 1 : -1;
        const forearmY = normalize([wrist[0] - elbow[0], wrist[1] - elbow[1], wrist[2] - elbow[2]]);
        let forearmZ: Vec3 = [
            sign * axis[0] + hand[6],
            sign * axis[1] + hand[7],
            sign * axis[2] + hand[8],
        ];
        const forearmX = normalize(cross(forearmY, forearmZ));
        forearmZ = cross(forearmX, forearmY);
        const upperY = normalize(elbow);
        const upperZ: Vec3 = [sign * axis[0], sign * axis[1], sign * axis[2]];
        const upperX = cross(upperY, upperZ);

        const upper = st.root!.trans!;
        upper.local.set([...upperX, ...upperY, ...upperZ]);
        arm.fore.trans!.local.set([...forearmX, ...forearmY, ...forearmZ, ...elbow]);
        arm.hand.trans!.local.set(hand);
        upper.updateWorld(joint);
        arm.fore.trans!.updateWorld(joint);
        arm.hand.trans!.updateWorld(joint);
    }

    public draw(ctx: DrawContext): void {
        for (const p of drawOrder) {
            this.parts[p].draw?.draw(ctx);
        }
    }
}

function partConfig(avatar: DataArray, part: Part): DataArray {
    return findArray(avatar, 'parts')!.find((p) => Array.isArray(p) && p[0] === part) as DataArray;
}

function setMatTree(mesh: MeshNode, mat: RtMat | null): void {
    mesh.mat = mat;
    for (const d of mesh.draws) {
        if (d instanceof MeshNode) {
            setMatTree(d, mat);
        }
    }
}

const columns = 10;
const columnSpacing = 90;
const rowDepth = 150;
const rowRise = 70;
const cameraFov = (50 * Math.PI) / 180;
const cameraNear = 5;
const cameraFar = 5000;
const galleryCameraSpeedMult = 1 / 20;

function lookAt(eye: Vec3, target: Vec3): F.Matrix43 {
    const fwd = normalize([target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]]);
    const right = normalize(cross(fwd, [0, 0, 1]));
    const up = cross(right, fwd);
    return Float32Array.of(...right, ...fwd, ...up, ...eye);
}

class FreqsScene implements FrequencyScene {
    public cameraSpeedMult = galleryCameraSpeedMult;
    public tick = 0;
    public showSkins = true;
    public showBones = false;
    private lastTime: number | null = null;
    private lastBeat: number | null = null;
    private cam: CamState;
    private boneGeometry: Geometry | null = null;

    constructor(
        public freqs: Freq[],
        private env: EnvironNode | null,
        public state: AnimState,
    ) {
        const rows = Math.ceil(freqs.length / columns);
        const eye: Vec3 = [0, -rows * rowDepth * 1.3, rows * rowRise * 2.4];
        const target: Vec3 = [0, (rows - 1) * rowDepth * 0.5, (rows - 1) * rowRise * 0.4];
        this.cam = {
            world: lookAt(eye, target),
            near: cameraNear,
            far: cameraFar,
            fov: cameraFov,
            screenRect: Float32Array.of(0, 0, 1, 1),
            zRange: Float32Array.of(0, 1),
        };
    }

    public update(viewerInput: ViewerRenderInput): DrawContext {
        if (this.lastTime !== null) {
            this.tick += (viewerInput.time - this.lastTime) / msPerTick;
        }
        this.lastTime = viewerInput.time;
        const t = this.tick;
        this.state.update(t);
        const beat = Math.floor(t / ticksPerBeat);
        if (beat !== this.lastBeat) {
            this.lastBeat = beat;
            this.state.catchGem(((beat % gemLanes) + gemLanes) % gemLanes, true);
        }
        const ctx = new DrawContext();
        ctx.cam = this.cam;
        this.env?.draw(ctx);
        for (const f of this.freqs) {
            f.pose(this.state);
            if (this.showSkins) {
                f.draw(ctx);
            }
        }
        if (this.showBones) {
            this.drawBones(ctx);
        }
        return ctx;
    }

    public select(name: string): void {
        const s = this.state;
        s.time = this.tick;
        s.reset();
        if (s.instruments.has(name)) {
            s.setPose(name, true);
            s.setBaseAnim(name, false, true);
        } else {
            s.setBaseAnim(name, !name.startsWith(idleAnim), true);
        }
    }

    private drawBones(ctx: DrawContext): void {
        const links = this.freqs.flatMap((f) => f.links);
        if (this.boneGeometry === null) {
            const verts = new Float32Array(links.length * 2 * F.meshVertexFloats);
            const edges = Uint16Array.from({ length: links.length * 2 }, (_, i) => i);
            this.boneGeometry = new Geometry(verts, [Uint16Array.of(0, 0, 0)], edges);
        }
        const v = this.boneGeometry.verts;
        links.forEach(([a, b], i) => {
            v.set(a.world.subarray(9, 12), i * 2 * F.meshVertexFloats);
            v.set(b.world.subarray(9, 12), (i * 2 + 1) * F.meshVertexFloats);
        });
        this.boneGeometry.version++;
        ctx.commands.push({
            kind: 'mesh',
            geometry: this.boneGeometry,
            lod: 0,
            xfm: identity43(),
            mat: null,
            zMode: F.ZMode.None,
            zFunc: 0,
            sphere: new Float32Array(4),
            multiMesh: false,
            cam: ctx.cam,
            env: ctx.env,
        });
    }

    public clearColor(): Float32Array {
        return Float32Array.of(0.08, 0.08, 0.12, 1);
    }

    public followCamera(): CamState | null {
        return this.cam;
    }

    public destroy(_device: GfxDevice): void {}
}

class FreqsRenderer extends FrequencyRenderer {
    private clipSelect: UI.SingleSelect | null = null;
    private skins: UI.Checkbox | null = null;
    private bones: UI.Checkbox | null = null;

    constructor(
        device: GfxDevice,
        scene: FreqsScene,
        manager: Manager,
        bitmaps: BitmapResolver,
        movies: Map<string, MovieTexture>,
    ) {
        super(device, scene, manager, bitmaps, movies);
        const clips = scene.state.clipNames;
        this.clipIndex = clips.indexOf(idleAnim);
        this.sharedOptions.push(
            { get: () => this.clipIndex, set: (v) => this.selectClip(v) },
            {
                get: () => (scene.showSkins ? 1 : 0),
                set: (v) => {
                    scene.showSkins = v !== 0;
                    this.skins?.setChecked(scene.showSkins);
                },
            },
            {
                get: () => (scene.showBones ? 1 : 0),
                set: (v) => {
                    scene.showBones = v !== 0;
                    this.bones?.setChecked(scene.showBones);
                },
            },
        );
    }

    private clipIndex: number;

    private selectClip(index: number): void {
        const scene = this.scene as FreqsScene;
        if (index >= scene.state.clipNames.length) {
            return;
        }
        this.clipIndex = index;
        scene.select(scene.state.clipNames[index]);
        this.clipSelect?.setHighlighted(index);
    }

    public createPanels(): UI.Panel[] {
        const scene = this.scene as FreqsScene;
        const panel = new UI.Panel();
        panel.customHeaderBackgroundColor = UI.COOL_BLUE_COLOR;
        panel.setTitle(UI.TIME_OF_DAY_ICON, 'FreQs');
        const clipSelect = createFittedSelect();
        clipSelect.setStrings(scene.state.clipNames);
        clipSelect.onselectionchange = (i: number) => {
            this.selectClip(i);
            this.onstatechanged?.();
        };
        clipSelect.setHighlighted(this.clipIndex);
        this.clipSelect = clipSelect;
        panel.contents.appendChild(clipSelect.elem);

        const skins = new UI.Checkbox('Show skins', scene.showSkins);
        skins.onchanged = () => {
            scene.showSkins = skins.checked;
            this.onstatechanged?.();
        };
        this.skins = skins;
        panel.contents.appendChild(skins.elem);
        const bones = new UI.Checkbox('Show bones', scene.showBones);
        bones.onchanged = () => {
            scene.showBones = bones.checked;
            this.onstatechanged?.();
        };
        this.bones = bones;
        panel.contents.appendChild(bones.elem);
        return [panel];
    }
}

async function loadFreq(
    files: FreqFiles,
    avatar: DataArray,
    library: ClipLibrary,
    prefab: Prefab,
    x: number,
    y: number,
    z: number,
    texManager: Manager,
    bitmaps: Map<string, string>,
): Promise<Freq> {
    const manager = new Manager();
    const loaded: F.AnyObject[][] = [];
    const setting = (p: Part) =>
        prefab.settings.find((e) => Array.isArray(e) && e[0] === p) as DataArray | undefined;
    const paths: string[][] = [];
    for (let p = 0; p < Part.Count; p++) {
        const pc = partConfig(avatar, p);
        const dir = findSymbol(pc, 'rnd_dir')!;
        if (p === Part.Instrument) {
            paths.push([normalizePath(dir)]);
        } else if (p === Part.RightArm) {
            paths.push([]);
        } else {
            const type = findArray(
                findArray(pc, 'types')!,
                findSymbol(setting(p) ?? [], 'type') ?? noneSymbol,
            )!;
            paths.push(
                [type[1], type[2]]
                    .filter((f): f is string => typeof f === 'string' && f !== '')
                    .map((f) => normalizePath(`${dir}/${f}.rnd`)),
            );
        }
    }
    let emblemPath: string | null = null;
    const emblem = findSymbol(setting(Part.Torso) ?? [], 'emblem');
    if (emblem !== null && emblem !== noneSymbol) {
        const ec = findArray(partConfig(avatar, Part.Torso), 'emblem')!;
        emblemPath = normalizePath(
            `${findSymbol(ec, 'rnd_dir')}/${findSymbol(findArray(ec, 'types')!, emblem)}.rnd`,
        );
    }
    const buffers = await Promise.all(
        paths.map((ps) => Promise.all(ps.map((p) => files.fetch(p)))),
    );
    paths.forEach((ps, p) => {
        loaded.push(ps.flatMap((path, i) => manager.readAmp(buffers[p][i], dirOf(path))));
    });
    let emblemTex: string | null = null;
    if (emblemPath !== null) {
        const tex = manager
            .readAmp(await files.fetch(emblemPath), dirOf(emblemPath))
            .find((o) => o.className === 'Tex');
        emblemTex = tex?.name ?? null;
    }
    const freq = new Freq(manager, loaded, avatar, library, prefab.settings, emblemTex, x, y, z);

    for (const mat of freq.world.mats.values()) {
        for (const stage of mat.stages) {
            const tex = stage.tex !== '' ? manager.find<F.Tex>(stage.tex, 'Tex') : null;
            if (tex === null) {
                continue;
            }
            const path =
                tex.bitmap !== ''
                    ? bitmapPath(manager.loadDirs.get(tex.name) ?? '', tex.bitmap)
                    : '';
            const key = `${tex.name}|${path}`;
            if (!texManager.objects.has(key)) {
                texManager.objects.set(key, { ...tex, name: key });
                if (files.has(path)) {
                    bitmaps.set(key, path);
                }
            }
            stage.tex = key;
        }
    }
    return freq;
}

function avatarAnimState(avatar: DataArray): AnimState {
    const anims = findArray(avatar, 'anims')!;
    const instruments = new Set(
        ((findArray(partConfig(avatar, Part.Instrument), 'types') ?? []).slice(1) as DataArray[])
            .map((e) => e[0] as string)
            .filter((s) => s !== noneSymbol),
    );
    const animBlend = findNumbers(avatar, 'anim_blend')[0] ?? defaultAnimBlend;
    const timeToIdle = findNumbers(avatar, 'time_to_idle')[0] ?? defaultTimeToIdle;
    const state = new AnimState(anims, instruments, animBlend, timeToIdle);
    state.clipNames = (anims.slice(1) as DataArray[]).map((a) => a[0] as string);
    return state;
}

async function loadBase(
    files: FreqFiles,
    avatar: DataArray,
): Promise<{ manager: Manager; world: World }> {
    const basePath = normalizePath(findSymbol(avatar, 'base_rnd')!);
    const manager = new Manager();
    manager.readAmp(await files.fetch(basePath), dirOf(basePath));
    return { manager, world: new World(manager) };
}

const avatarCamName = 'base_freq.cam';
const degreesToRadians = Math.PI / 180;

/** The player's FreQ as the avatar camera renders it into its target texture. */
export class FreqAvatar {
    /** The texture the avatar camera renders into. */
    public readonly targetTex: string;
    private state: AnimState;
    private camBlend: number;

    constructor(
        private freq: Freq,
        private cam: CamNode,
        private cams: DataArray,
        avatar: DataArray,
    ) {
        this.targetTex = cam.data.targetTex;
        this.state = avatarAnimState(avatar);
        this.camBlend = findNumbers(avatar, 'cam_blend')[0] ?? defaultCamBlend;
    }

    /**
     * Moves the avatar camera to a configured camera and sets the depth range it draws into.
     *
     * @param name Configured camera; an unknown one is ignored.
     * @param near Near clip distance in world units.
     * @param far Far clip distance in world units.
     */
    public snapCamera(name: string, near: number, far: number): void {
        const config = findArray(this.cams, name);
        const trans = this.cam.trans;
        if (config === null || trans === null) {
            return;
        }
        const s = this.state;
        s.camBlendStart = never;
        s.previousCam = s.currentCam = name;
        const local = identity43();
        eulerToRows(
            findNumbers(config, 'rot').map((a) => a * degreesToRadians),
            local,
        );
        trans.local.set(local);
        trans.origin = Float32Array.from(findNumbers(config, 'origin'));
        trans.updateWorld(null);
        this.cam.data = { ...this.cam.data, zRange: Float32Array.of(near, far) };
    }

    private blendCamera(): void {
        const s = this.state;
        const from = findArray(this.cams, s.previousCam);
        const to = findArray(this.cams, s.currentCam);
        const trans = this.cam.trans;
        if (s.camBlendStart === never || from === null || to === null || trans === null) {
            return;
        }
        const rotation = (c: DataArray) =>
            eulerQuat(findNumbers(c, 'rot').map((a) => a * degreesToRadians));
        const fromOrigin = findNumbers(from, 'origin');
        const origin = findNumbers(to, 'origin');
        const q = rotation(to);
        const blend = Math.abs(s.time - s.camBlendStart) / this.camBlend;
        if (blend >= 1) {
            s.camBlendStart = never;
        } else {
            quatSlerp(rotation(from), q, q, blend);
            for (let c = 0; c < 3; c++) {
                origin[c] = origin[c] * blend + fromOrigin[c] * (1 - blend);
            }
        }
        quatToRows(q, trans.local);
        trans.origin = Float32Array.from(origin);
        trans.updateWorld(null);
    }

    /**
     * Stops the FreQ's animations. The FreQ idles with no pose.
     *
     * @param tick Song tick to stop at.
     */
    public reset(tick: number): void {
        this.state.time = tick;
        this.state.reset();
    }

    /**
     * Shows a pose.
     *
     * @param pose Configured instrument clip.
     * @param immediate True to switch at once rather than blend.
     */
    public setPose(pose: string, immediate: boolean): void {
        this.state.setPose(pose, immediate);
    }

    /**
     * Plays a configured clip.
     *
     * @param clip Configured clip.
     * @param oneShot True to play once rather than loop.
     * @param immediate True to switch at once rather than blend.
     */
    public setBaseAnim(clip: string, oneShot: boolean, immediate: boolean): void {
        this.state.setBaseAnim(clip, oneShot, immediate);
    }

    /**
     * Takes a gem catch in a lane.
     *
     * @param lane Gem lane from 0, left to right.
     * @param restartPose True to restart the pose on the lane.
     */
    public catchGem(lane: number, restartPose: boolean): void {
        this.state.catchGem(lane, restartPose);
    }

    /**
     * Poses the FreQ and draws it into the target texture, then restores the context's camera
     * and lights.
     *
     * @param ctx Draw list for the frame.
     * @param tick Song tick.
     */
    public render(ctx: DrawContext, tick: number): void {
        const cam = ctx.cam;
        const env = ctx.env;
        const target = ctx.currentTarget;
        this.state.time = tick;
        this.blendCamera();
        this.state.update(tick);
        this.freq.pose(this.state);
        this.cam.draw(ctx);
        this.freq.draw(ctx);
        ctx.cam = cam;
        ctx.env = env;
        ctx.currentTarget = target;
    }
}

/**
 * A player's FreQ as the game drives it. The pose and clip the triggers set persist across a
 * change of FreQ.
 */
export class PlayerFreq {
    /** The FreQ drawn, or null. */
    public avatar: FreqAvatar | null = null;
    private pose: string | null = null;
    private clip: string | null = null;
    private oneShot = false;

    /**
     * Draws another FreQ, giving it the pose and clip set so far.
     *
     * @param avatar FreQ to draw, or null for none.
     * @param tick Song tick at which the FreQ takes over.
     */
    public setAvatar(avatar: FreqAvatar | null, tick: number): void {
        this.avatar = avatar;
        if (avatar === null) {
            return;
        }
        avatar.reset(tick);
        if (this.pose !== null) {
            avatar.setPose(this.pose, true);
        }
        if (this.clip !== null) {
            avatar.setBaseAnim(this.clip, this.oneShot, true);
        }
    }

    /**
     * Shows a pose, blending to it.
     *
     * @param pose Configured instrument clip.
     */
    public setPose(pose: string): void {
        this.avatar?.setPose(pose, false);
        this.pose = pose;
    }

    /**
     * Plays a clip, blending to it.
     *
     * @param clip Configured clip.
     * @param oneShot True to play once rather than loop.
     */
    public setBaseAnim(clip: string, oneShot: boolean): void {
        this.avatar?.setBaseAnim(clip, oneShot, false);
        this.oneShot = oneShot;
        this.clip = clip;
    }

    /**
     * Takes a gem catch in a lane.
     *
     * @param lane Gem lane from 0, left to right.
     * @param restartPose True to restart the pose on the lane.
     */
    public catchGem(lane: number, restartPose: boolean): void {
        this.avatar?.catchGem(lane, restartPose);
    }

    /**
     * Stops the animations and forgets the pose and clip.
     *
     * @param tick Song tick to stop at.
     */
    public clear(tick: number): void {
        this.avatar?.reset(tick);
        this.pose = this.clip = null;
    }
}

/**
 * Loads a preset FreQ for the avatar camera.
 *
 * @param files Files to load from.
 * @param avatar Avatar config section with the cameras and animation settings.
 * @param prefab Preset to build.
 * @param texManager Manager that receives the FreQ's textures.
 * @param bitmaps Receives each texture's bitmap path by texture name.
 * @returns Loaded FreQ, or null when the avatar camera or its config is missing.
 */
export async function loadFreqAvatar(
    files: FreqFiles,
    avatar: DataArray,
    prefab: Prefab,
    texManager: Manager,
    bitmaps: Map<string, string>,
): Promise<FreqAvatar | null> {
    const base = await loadBase(files, avatar);
    const cam = base.world.find<CamNode>(avatarCamName);
    const cams = findArray(avatar, 'cams');
    if (cam === null || cams === null) {
        return null;
    }
    const freq = await loadFreq(
        files,
        avatar,
        new ClipLibrary(base.manager),
        prefab,
        0,
        0,
        0,
        texManager,
        bitmaps,
    );
    return new FreqAvatar(freq, cam, cams, avatar);
}

/**
 * The preset FreQs, loaded one at a time for the avatar camera, with their textures added to a
 * scene's manager.
 */
export class FreqAvatars {
    /** The bitmap data of the loaded FreQs' textures, by texture name. */
    public readonly bitmaps = new Map<string, ArrayBufferSlice>();
    private loads = new Map<number, Promise<FreqAvatar | null>>();

    constructor(
        private files: FreqFiles,
        private avatar: DataArray,
        /** The presets. */
        public readonly prefabs: Prefab[],
        private texManager: Manager,
    ) {}

    /**
     * Loads a preset with its bitmaps, once per preset.
     *
     * @param index Preset index from 0.
     * @returns Shared load of the FreQ, null when it cannot load.
     */
    public load(index: number): Promise<FreqAvatar | null> {
        let p = this.loads.get(index);
        if (p === undefined) {
            p = (async () => {
                const paths = new Map<string, string>();
                const avatar = await loadFreqAvatar(
                    this.files,
                    this.avatar,
                    this.prefabs[index],
                    this.texManager,
                    paths,
                );
                await Promise.all(
                    [...paths].map(async ([key, path]) =>
                        this.bitmaps.set(key, await this.files.fetch(path)),
                    ),
                );
                return avatar;
            })();
            this.loads.set(index, p);
        }
        return p;
    }
}

/** A scene showing every preset FreQ, skinned and animated by the shared clip library. */
export class FreqsSceneDesc implements SceneDesc {
    constructor(
        /** The scene's identifier in the viewer. */
        public id: string,
        /** The scene's label in the viewer. */
        public name: string,
    ) {}

    /**
     * Loads the manifest and every preset FreQ, then builds the scene.
     *
     * @param device Device to render with.
     * @param context Scene context to fetch data through.
     * @returns Renderer for the scene.
     */
    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const manifestData = await context.dataFetcher.fetchData(`${pathBase}/manifest.json`);
        const manifest = JSON.parse(
            new TextDecoder().decode(manifestData.createTypedArray(Uint8Array)),
        ) as Manifest;
        const files = new Files(context.dataFetcher, manifest);
        const avatar = manifest.freqs.avatar;
        const { manager: baseManager, world: baseWorld } = await loadBase(files, avatar);
        const library = new ClipLibrary(baseManager);

        const texManager = new Manager();
        const bitmapPaths = new Map<string, string>();
        const prefabs = manifest.freqs.prefabs;
        const freqs = await Promise.all(
            prefabs.map((prefab, i) => {
                const row = Math.floor(i / columns);
                const col = i % columns;
                return loadFreq(
                    files,
                    avatar,
                    library,
                    prefab,
                    (col - (columns - 1) / 2) * columnSpacing,
                    row * rowDepth,
                    row * rowRise,
                    texManager,
                    bitmapPaths,
                );
            }),
        );
        const bitmaps = new Map<string, ArrayBufferSlice>();
        await Promise.all(
            [...bitmapPaths].map(async ([key, path]) => bitmaps.set(key, await files.fetch(path))),
        );

        const state = avatarAnimState(avatar);
        const scene = new FreqsScene(freqs, baseWorld.find<EnvironNode>('base_freq.env'), state);
        return new FreqsRenderer(
            device,
            scene,
            texManager,
            (tex) => {
                const data = bitmaps.get(tex.name);
                return data !== undefined ? decodeHmxBitmap(data) : null;
            },
            new Map(),
        );
    }
}

/** The FreQs scene. */
export const freqsSceneDesc = new FreqsSceneDesc('FreQs', 'FreQs');
