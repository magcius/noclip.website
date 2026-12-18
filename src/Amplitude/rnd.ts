import ArrayBufferSlice from '../ArrayBufferSlice.js';
import * as F from '../Frequency/rnd.js';

const magicGzipBlocks = 0xccbedeaf;
const magicPlainBlocks = 0xcabedeaf;
const recordMarker = 0xdeaddead;
const firstLengthStringVersion = 7;

async function gunzip(data: Uint8Array): Promise<Uint8Array> {
    const stream = new Blob([data.slice()]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Decodes a compressed Amplitude Rnd file into its plain stream.
 *
 * @param buffer File bytes, block compressed or not.
 * @returns Plain stream, or `buffer` itself when it is not block compressed.
 */
export async function decodeChunkStream(buffer: ArrayBufferSlice): Promise<ArrayBufferSlice> {
    const view = buffer.createDataView();
    const magic = view.getUint32(0, true);
    if (magic !== magicGzipBlocks && magic !== magicPlainBlocks) {
        return buffer;
    }
    const headerSize = view.getInt32(4, true);
    const blockCount = view.getInt32(8, true);
    const bytes = buffer.createTypedArray(Uint8Array);
    const blocks: Uint8Array[] = [];
    let pos = headerSize;
    for (let i = 0; i < blockCount; i++) {
        const size = view.getInt32(16 + i * 4, true);
        const block = bytes.subarray(pos, pos + size);
        blocks.push(magic === magicGzipBlocks ? await gunzip(block) : block);
        pos += size;
    }
    const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
    let o = 0;
    for (const b of blocks) {
        out.set(b, o);
        o += b.length;
    }
    return new ArrayBufferSlice(out.buffer);
}

/**
 * Decompresses a gzipped file.
 *
 * @param buffer Gzip bytes.
 * @returns Decompressed bytes in a new buffer.
 */
export async function decodeGzip(buffer: ArrayBufferSlice): Promise<ArrayBufferSlice> {
    const out = await gunzip(buffer.createTypedArray(Uint8Array));
    return new ArrayBufferSlice(out.buffer as ArrayBuffer);
}

class Stream {
    private view: DataView;
    public pos = 0;

    constructor(
        private buffer: ArrayBufferSlice,
        public textStrings: boolean,
    ) {
        this.view = buffer.createDataView();
    }

    public i32(): number {
        const v = this.view.getInt32(this.pos, true);
        this.pos += 4;
        return v;
    }
    public i16(): number {
        const v = this.view.getInt16(this.pos, true);
        this.pos += 2;
        return v;
    }
    public u16(): number {
        const v = this.view.getUint16(this.pos, true);
        this.pos += 2;
        return v;
    }
    public u8(): number {
        return this.view.getUint8(this.pos++);
    }
    public bool(): boolean {
        return this.u8() !== 0;
    }
    public f32(): number {
        const v = this.view.getFloat32(this.pos, true);
        this.pos += 4;
        return v;
    }

    public floats(n: number): Float32Array<ArrayBuffer> {
        const out = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            out[i] = this.f32();
        }
        return out;
    }

    public str(): string {
        let s = '';
        if (this.textStrings) {
            for (let c = this.u8(); c !== 0; c = this.u8()) {
                s += String.fromCharCode(c);
            }
            return s;
        }
        const n = this.i32();
        for (let i = 0; i < n; i++) {
            s += String.fromCharCode(this.u8());
        }
        return s;
    }

    public strList(): string[] {
        const out: string[] = [];
        const n = this.i32();
        for (let i = 0; i < n; i++) {
            out.push(this.str());
        }
        return out;
    }

    public skip(n: number): void {
        this.pos += n;
    }

    public get length(): number {
        return this.view.byteLength;
    }

    public markerAfter(from: number): number {
        for (let p = Math.max(from, this.pos); p + 4 <= this.view.byteLength; p++) {
            if (this.view.getUint32(p, true) === recordMarker) {
                return p + 4;
            }
        }
        return this.view.byteLength;
    }
}

const legacyBillboard = [0, 1, 2, 4, 8, 16];

function readTransformable(s: Stream): F.Transformable {
    const rev = s.i32();
    const local = s.floats(12);
    const world = s.floats(12);
    const children = s.strList();
    let billboard = 0;
    let origin = new Float32Array(3);
    if (rev > 0) {
        const b = s.i32();
        billboard = rev < 3 ? (legacyBillboard[b] ?? 0) : b;
        origin = s.floats(3);
    }
    if (rev >= 2 && rev <= 4) {
        s.u8();
    }
    return { local, world, children, billboard, origin };
}

function readDrawable(s: Stream): F.Drawable {
    s.i32();
    return { showing: s.bool(), draws: s.strList() };
}

function readCollideable(s: Stream): void {
    s.i32();
    s.strList();
}

function readAnimatable(s: Stream): F.Animatable {
    s.i32();
    const filters: F.AnimFilter[] = [];
    const n = s.i32();
    for (let i = 0; i < n; i++) {
        const type = s.i32() as F.FilterType;
        if (type === F.FilterType.MinMaxLoop) {
            const params = [s.f32(), s.f32()];
            filters.push({ type, params, loop: s.bool() });
        } else {
            const params =
                type === F.FilterType.SecondOrder
                    ? [s.f32(), s.f32(), s.f32()]
                    : [s.f32(), s.f32()];
            filters.push({ type, params, loop: false });
        }
    }
    return { filters, anims: s.strList() };
}

function readKeys(s: Stream, n: number): F.Key<Float32Array>[] {
    const out: F.Key<Float32Array>[] = [];
    const c = s.i32();
    for (let i = 0; i < c; i++) {
        const value = s.floats(n);
        out.push({ value, frame: s.f32() });
    }
    return out;
}

function readMesh(s: Stream, name: string): F.Mesh {
    const rev = s.i32();
    const trans = readTransformable(s);
    const draw = readDrawable(s);
    readCollideable(s);
    const zMode = s.i32() as F.ZMode;
    const zFunc = s.i32();
    if (rev < 3) {
        trans.billboard = legacyBillboard[s.i32()] ?? 0;
    }
    const mat = s.str();
    const geomOwner = s.str();
    if (rev < 13) {
        s.str();
    }
    const transOwner = s.str();
    if (rev < 14) {
        s.str();
        s.str();
    }
    if (rev < 3) {
        trans.origin = s.floats(3);
    }
    const sphere = s.floats(4);
    if (rev >= 5 && rev <= 7) {
        s.u8();
    }
    let next = '';
    let minScreen = 0;
    if (rev >= 6) {
        next = s.str();
        minScreen = s.f32();
    }
    if (rev >= 12) {
        s.u8();
    }
    if (rev === 7) {
        s.u8();
    }
    if (rev >= 9 && rev <= 10) {
        s.i32();
    }
    const vertCount = s.i32();
    const verts = new Float32Array(vertCount * F.meshVertexFloats);
    const hasWeights = rev !== 10;
    const weights = hasWeights ? new Float32Array(vertCount * 2) : undefined;
    for (let i = 0; i < vertCount; i++) {
        const o = i * F.meshVertexFloats;
        verts[o] = s.f32();
        verts[o + 1] = s.f32();
        verts[o + 2] = s.f32();
        if (weights !== undefined) {
            weights[i * 2] = s.f32();
            weights[i * 2 + 1] = s.f32();
        }
        for (let j = 3; j < 12; j++) {
            verts[o + j] = s.f32();
        }
        if (rev < 11) {
            s.skip(8);
        }
    }
    const faceCount = s.i32();
    const faces = new Uint16Array(faceCount * 3);
    for (let i = 0; i < faces.length; i++) {
        faces[i] = s.u16();
        if (rev <= 0 && i % 3 === 2) {
            s.skip(12);
        }
    }
    let edges = new Uint16Array(0);
    if (rev >= 5) {
        edges = new Uint16Array(s.i32() * 2);
        for (let i = 0; i < edges.length; i++) {
            edges[i] = s.u16();
        }
    }
    let bones: F.Mesh['bones'];
    if (rev >= 14) {
        const bone0 = s.str();
        if (bone0 !== '') {
            bones = { bone0, bone1: s.str(), bind0: s.floats(12), bind1: s.floats(12) };
        }
    }
    return {
        className: 'Mesh',
        name,
        trans,
        draw,
        zMode,
        zFunc,
        mat,
        vertsOwner: geomOwner,
        facesOwner: geomOwner,
        transOwner,
        sphere,
        next,
        minScreen,
        verts,
        vertCount,
        faces,
        edges,
        weights,
        bones,
    };
}

const matRevSeparateAlphas = 6;
const matRevEdgeAlpha = 8;
const matRevBaseAmbient = 9;

function readMat(s: Stream, name: string): F.Mat {
    const rev = s.i32();
    const stages: F.MatStage[] = [];
    const n = s.i32();
    for (let i = 0; i < n; i++) {
        const blend = s.i32() as F.Blend;
        if (rev < 3) {
            s.i32();
        }
        const coordIndex = s.i32();
        const genMode = s.i32() as F.TexGen;
        const xfm = s.floats(12);
        const useXfm = s.bool();
        const wrap = s.i32() as F.TexWrap;
        if (rev <= 0) {
            s.str();
        }
        stages.push({ blend, coordIndex, genMode, xfm, useXfm, wrap, tex: s.str() });
    }
    const blend = s.i32() as F.Blend;
    if (rev < 3) {
        s.i32();
    }
    const base = s.floats(4);
    const light = s.floats(4);
    const edge = s.floats(4);
    let oldBase: Float32Array | null = null;
    if (rev < matRevBaseAmbient) {
        oldBase = s.floats(4);
        base[3] = oldBase[3];
    }
    if (rev < matRevEdgeAlpha) {
        base[3] = light[3];
        edge[3] = 1;
    }
    if (rev < matRevSeparateAlphas) {
        edge[3] = s.f32();
        base[3] = s.f32();
    }
    const enable = s.bool();
    let vertBase = s.bool();
    const vertLight = s.bool();
    s.u8();
    let oldVertBase = false;
    let oldVertEmissive = false;
    if (rev < matRevBaseAmbient) {
        oldVertBase = s.bool();
        oldVertEmissive = s.bool();
    }
    const cull = s.i32() as F.Cull;
    let multiPass = 0;
    if (rev >= 7) {
        multiPass = s.i32();
    } else if (rev >= 2) {
        multiPass = s.u8();
    }
    if (rev >= 4) {
        s.u8();
    }
    if (rev >= 5) {
        s.u8();
    }
    let baseAmbient = true;
    if (rev >= matRevBaseAmbient) {
        baseAmbient = s.bool();
    } else {
        if (
            oldBase !== null &&
            (oldBase[0] !== 0 || oldBase[1] !== 0 || oldBase[2] !== 0 || oldVertBase)
        ) {
            base.set(oldBase.subarray(0, 3));
            vertBase = oldVertBase;
            baseAmbient = false;
        }
        vertBase = vertBase || oldVertEmissive;
    }
    return {
        className: 'Mat',
        name,
        stages,
        blend,
        ambient: new Float32Array(4),
        diffuse: base,
        specular: edge,
        emissive: new Float32Array(4),
        enable,
        vertAmbient: false,
        vertDiffuse: vertBase,
        vertSpecular: false,
        vertEmissive: false,
        vertAlpha: vertBase,
        cull,
        multiPass,
        amp: { base, light, edge, vertBase, vertLight, baseAmbient },
    };
}

function readTex(s: Stream, name: string): F.Tex {
    const rev = s.i32();
    let width: number;
    let height: number;
    if (rev === 1) {
        width = s.i16();
        height = s.i16();
    } else {
        width = s.i32();
        height = s.i32();
    }
    const bpp = s.i32();
    const bitmap = s.str();
    const flags = rev < 5 ? s.i32() : 0;
    if (rev >= 1 && rev <= 2) {
        s.u8();
    }
    const mipSelect = rev >= 4 ? s.i32() : -128;
    const rendered = rev >= 5 ? s.bool() : false;
    return { className: 'Tex', name, width, height, bpp, bitmap, flags, mipSelect, rendered };
}

function readEnviron(s: Stream, name: string): F.Environ {
    s.i32();
    readDrawable(s);
    const lights = s.strList();
    const ambient = s.floats(4);
    const fogStart = s.f32();
    const fogEnd = s.f32();
    s.f32();
    const fogColor = s.floats(4);
    return {
        className: 'Environ',
        name,
        lights,
        ambient,
        fogStart,
        fogEnd,
        fogColor,
        fogMode: s.i32(),
    };
}

function readLight(s: Stream, name: string): F.Light {
    const rev = s.i32();
    const trans = readTransformable(s);
    const color = s.floats(4);
    if (rev < 2) {
        s.skip(32);
    }
    s.skip(8);
    const range = s.f32();
    s.skip(12);
    const type = s.i32() as F.LightType;
    return {
        className: 'Light',
        name,
        trans,
        diffuse: color,
        ambient: new Float32Array(4),
        specular: new Float32Array(4),
        range,
        type,
    };
}

function readCam(s: Stream, name: string): F.Cam {
    const rev = s.i32();
    const trans = readTransformable(s);
    const draw = readDrawable(s);
    if (rev >= 8) {
        readCollideable(s);
    }
    const near = s.f32();
    const far = s.f32();
    const fov = s.f32();
    if (rev < 2) {
        s.i32();
    }
    const screenRect = s.floats(4);
    if (rev >= 1 && rev <= 2) {
        s.i32();
    }
    const zRange = rev >= 4 ? s.floats(2) : Float32Array.of(0, 1);
    const targetTex = rev >= 5 ? s.str() : '';
    if (rev === 6) {
        s.i32();
    }
    return { className: 'Cam', name, trans, draw, near, far, fov, screenRect, zRange, targetTex };
}

function readView(s: Stream, name: string): F.View {
    const rev = s.i32();
    const anim = readAnimatable(s);
    const trans = readTransformable(s);
    const draw = readDrawable(s);
    readCollideable(s);
    if (rev < 3) {
        s.str();
    }
    let visibleRange: Float32Array | undefined;
    let childrenOwner = '';
    if (rev >= 4) {
        childrenOwner = s.str();
        visibleRange = s.floats(2);
    }
    return { className: 'View', name, anim, trans, draw, visibleRange, childrenOwner };
}

function readMultiMesh(s: Stream, name: string): F.MultiMesh {
    s.i32();
    const draw = readDrawable(s);
    const mesh = s.str();
    const xfms: F.Matrix43[] = [];
    const n = s.i32();
    for (let i = 0; i < n; i++) {
        xfms.push(s.floats(12));
    }
    return { className: 'MultiMesh', name, draw, mesh, xfms };
}

function readMovie(s: Stream, name: string): F.Movie {
    const rev = s.i32();
    const anim = readAnimatable(s);
    const file = s.str();
    const tex = rev >= 4 ? s.str() : '';
    return {
        className: 'Movie',
        name,
        anim,
        file,
        tracks: tex !== '' ? [{ track: 0, tex }] : [],
        ipu: true,
    };
}

function readTransAnim(s: Stream, name: string): F.TransAnim {
    const rev = s.i32();
    const anim = readAnimatable(s);
    const draw = readDrawable(s);
    const trans = s.str();
    let rotKeys: F.Key<Float32Array>[] = [];
    let transKeys: F.Key<Float32Array>[] = [];
    let scaleKeys: F.Key<Float32Array>[] = [];
    if (rev !== 2) {
        rotKeys = readKeys(s, 4);
        transKeys = readKeys(s, 3);
    }
    const framesOwner = s.str();
    if (rev < 3) {
        for (const per of [3 + 9 + 1, 4 + 11 + 1]) {
            s.skip(s.i32() * per * 4);
        }
        s.i32();
    }
    const transInterp = s.i32() as F.Interp;
    const repeatTrans = s.bool();
    let scaleInterp = F.Interp.Linear;
    if (rev >= 1) {
        if (rev !== 2) {
            scaleKeys = readKeys(s, 3);
        }
        if (rev < 3) {
            s.skip(s.i32() * 13 * 4);
        }
        scaleInterp = s.i32() as F.Interp;
    }
    const followPath = rev >= 2 ? s.bool() : false;
    return {
        className: 'TransAnim',
        name,
        anim,
        draw,
        trans,
        framesOwner,
        transKeys: [],
        rotKeys: [],
        rotInterp: F.Interp.Linear,
        transInterp,
        repeatTrans,
        scaleKeys: [],
        scaleInterp,
        followPath,
        amp: { transKeys, rotKeys, scaleKeys },
    };
}

function readMatAnim(s: Stream, name: string): F.MatAnim {
    const rev = s.i32();
    const anim = readAnimatable(s);
    const mat = s.str();
    const stages: F.MatAnimStage[] = [];
    const n = s.i32();
    for (let i = 0; i < n; i++) {
        const st: F.MatAnimStage = { trans: [], scale: [], rot: [], tex: [] };
        if (rev < 2) {
            s.strList();
        }
        if (rev >= 1) {
            st.trans = readKeys(s, 3);
            st.scale = readKeys(s, 3);
            st.rot = readKeys(s, 3);
        }
        if (rev >= 2) {
            const c = s.i32();
            for (let k = 0; k < c; k++) {
                const value = s.str();
                st.tex.push({ value, frame: s.f32() });
            }
        }
        stages.push(st);
    }
    const keysOwner = s.str();
    let light: F.Key<Float32Array>[] = [];
    let base: F.Key<Float32Array>[] = [];
    let edge: F.Key<Float32Array>[] = [];
    let alpha: F.Key<number>[] = [];
    if (rev >= 2) {
        light = readKeys(s, 4);
        if (rev < 3) {
            readKeys(s, 4);
        }
        base = readKeys(s, 4);
        edge = readKeys(s, 4);
        alpha = readKeys(s, 1).map((k) => ({ value: k.value[0], frame: k.frame }));
    }
    return {
        className: 'MatAnim',
        name,
        anim,
        mat,
        stages,
        keysOwner,
        diffuse: base,
        ambient: light,
        emissive: [],
        specular: edge,
        alpha,
    };
}

function readMeshAnim(s: Stream, name: string): F.MeshAnim {
    s.i32();
    const anim = readAnimatable(s);
    const mesh = s.str();
    const arr = (c: number) => {
        const out: F.Key<Float32Array>[] = [];
        const n = s.i32();
        for (let i = 0; i < n; i++) {
            const value = s.floats(s.i32() * c);
            out.push({ value, frame: s.f32() });
        }
        return out;
    };
    const positions = arr(3);
    const uvs = arr(2);
    const colors = arr(4);
    return { className: 'MeshAnim', name, anim, mesh, positions, uvs, colors, keysOwner: s.str() };
}

function readLightAnim(s: Stream, name: string): F.LightAnim {
    const rev = s.i32();
    const anim = readAnimatable(s);
    const light = s.str();
    if (rev < 1) {
        readKeys(s, 4);
    }
    const diffuse = readKeys(s, 4);
    if (rev < 1) {
        readKeys(s, 4);
    }
    return {
        className: 'LightAnim',
        name,
        anim,
        light,
        ambient: [],
        diffuse,
        specular: [],
        keysOwner: s.str(),
    };
}

function readGenerator(s: Stream, name: string): F.Generator {
    const rev = s.i32();
    let anim: F.Animatable | null = null;
    let trans: F.Transformable | null = null;
    let draw: F.Drawable | null = null;
    if (rev >= 2) {
        trans = readTransformable(s);
        draw = readDrawable(s);
        anim = readAnimatable(s);
    }
    const mesh = s.str();
    const path = s.str();
    if (rev < 7) {
        s.u8();
    }
    if (rev < 1) {
        s.skip(8);
    }
    const birthFrontOnly = s.bool();
    let birthSquareDist = s.f32();
    if (rev < 3) {
        birthSquareDist *= birthSquareDist;
    }
    const birthCam = s.str();
    let rateGenLow = 0;
    let rateGenHigh = 0;
    let scaleGenLow = 1;
    let scaleGenHigh = 1;
    let pathVarMax = new Float32Array(3);
    if (rev >= 1) {
        rateGenLow = s.f32();
        rateGenHigh = s.f32();
        scaleGenLow = s.f32();
        scaleGenHigh = s.f32();
        pathVarMax = s.floats(3);
    }
    if (rev === 3) {
        s.str();
        s.i32();
    }
    const view = rev >= 4 ? s.str() : '';
    const animateFromStart = rev >= 5 ? s.bool() : false;
    let pathEndFrame = 0;
    let pathStartFrame = 0;
    if (rev >= 6) {
        pathEndFrame = s.f32();
        pathStartFrame = s.f32();
    }
    let multiMesh = '';
    let particleSys = '';
    if (rev >= 7) {
        multiMesh = s.str();
        particleSys = s.str();
    }
    return {
        className: 'Generator',
        name,
        anim,
        trans,
        draw,
        mesh,
        path,
        birthFrontOnly,
        birthSquareDist,
        birthCam,
        rateGenLow,
        rateGenHigh,
        scaleGenLow,
        scaleGenHigh,
        pathVarMax,
        view,
        animateFromStart,
        pathEndFrame,
        pathStartFrame,
        multiMesh,
        particleSys,
    };
}

function readParticleSys(s: Stream, name: string): F.ParticleSys {
    const rev = s.i32();
    let anim: F.Animatable | null = null;
    let trans: F.Transformable | null = null;
    let draw: F.Drawable | null = null;
    if (rev > 0) {
        anim = readAnimatable(s);
        trans = readTransformable(s);
        draw = readDrawable(s);
    }
    const life = s.floats(2);
    const posLow = s.floats(3);
    const posHigh = s.floats(3);
    const speed = s.floats(2);
    const pitch = s.floats(2);
    const yaw = s.floats(2);
    const emitRate = s.floats(2);
    const size = s.floats(2);
    const startColorLow = s.floats(4);
    const startColorHigh = s.floats(4);
    const endColorLow = s.floats(4);
    const endColorHigh = s.floats(4);
    if (rev < 2) {
        s.skip(s.i32() * 24);
    } else {
        s.u8();
        s.skip(24);
    }
    const force = s.floats(3);
    const mat = s.str();
    const mode = s.i32();
    const maxParticles = s.i32();
    if (rev >= 3) {
        s.skip(4);
    }
    let bubblePeriod = new Float32Array(2);
    let bubbleSize = new Float32Array(2);
    let bubble = false;
    if (rev >= 4) {
        bubblePeriod = s.floats(2);
        bubbleSize = s.floats(2);
        bubble = s.bool();
    }
    if (rev >= 5) {
        s.u8();
    }
    const particlesOwner = rev >= 6 ? s.str() : '';
    if (rev === 8) {
        s.u8();
    }
    return {
        className: 'ParticleSys',
        name,
        anim,
        trans,
        draw,
        life,
        posLow,
        posHigh,
        speed,
        pitch,
        yaw,
        emitRate,
        size,
        startColorLow,
        startColorHigh,
        endColorLow,
        endColorHigh,
        force,
        mat,
        mode,
        maxParticles,
        bubblePeriod,
        bubbleSize,
        bubble,
        particlesOwner,
    };
}

function readParticleSysAnim(s: Stream, name: string): F.ParticleSysAnim {
    const rev = s.i32();
    const anim = readAnimatable(s);
    const particleSys = s.str();
    const startColorKeys = readKeys(s, 4);
    const endColorKeys = readKeys(s, 4);
    const emitRateKeys = readKeys(s, 1).map((k) => ({ value: k.value[0], frame: k.frame }));
    const framesOwner = s.str();
    const emitRateRatio = rev >= 1 ? s.f32() : 0;
    return {
        className: 'ParticleSysAnim',
        name,
        anim,
        particleSys,
        startColorKeys,
        endColorKeys,
        emitRateKeys,
        framesOwner,
        emitRateRatio,
    };
}

const firstFontGridRev = 1;
const firstFontFloatGridRev = 2;
const firstFontCharsRev = 2;
const firstFontTrimmedRev = 3;

function readFont(s: Stream, name: string): F.Font {
    const rev = s.i32();
    if (rev < firstFontTrimmedRev) {
        s.skip(12);
        s.u8();
        s.i32();
        s.str();
    }
    let mat = '';
    let rows = 1;
    let cols = 1;
    let size = 0;
    let space = 0;
    if (rev < firstFontGridRev) {
        const n = s.i32();
        for (let i = 0; i < n; i++) {
            s.u8();
            s.str();
            s.skip(8);
        }
    } else {
        mat = s.str();
        if (rev < firstFontFloatGridRev) {
            rows = s.i32();
            cols = s.i32();
        } else {
            rows = s.f32();
            cols = s.f32();
        }
        size = s.f32();
        space = s.f32();
    }
    const chars = rev >= firstFontCharsRev ? s.str() : F.defaultFontChars;
    return {
        className: 'Font',
        name,
        type: F.FontType.Material,
        mat,
        rows,
        cols,
        size,
        space,
        chars,
    };
}

const legacyTextAlign = [0x11, 0x12, 0x14, 0x41, 0x42, 0x44];
const legacyTextDepthScale = 0.75;
const defaultTextWrapWidth = 100;
const maxLegacyTextWrapWidth = 1000;
const firstTextColorRev = 1;
const firstTextTransRev = 2;
const firstTextAlignBitsRev = 3;
const firstTextWrapRev = 4;
const firstTextDepthRev = 5;

function readText(s: Stream, name: string): F.Text {
    const rev = s.i32();
    const draw = readDrawable(s);
    readCollideable(s);
    const trans: F.Transformable =
        rev >= firstTextTransRev
            ? readTransformable(s)
            : {
                  local: Float32Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0),
                  world: Float32Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0),
                  children: [],
                  billboard: 0,
                  origin: new Float32Array(3),
              };
    const font = s.str();
    const align = rev < firstTextAlignBitsRev ? legacyTextAlign[s.i32()] : s.i32();
    if (rev < firstTextTransRev) {
        trans.local[9] = s.f32();
        trans.local[10] = 0;
        trans.local[11] = -s.f32() * legacyTextDepthScale;
    }
    const text = s.str();
    const color = rev >= firstTextColorRev ? s.floats(4) : Float32Array.of(1, 1, 1, 1);
    let wordWrap = false;
    let wrapWidth = defaultTextWrapWidth;
    if (rev >= firstTextWrapRev) {
        wordWrap = s.bool();
        wrapWidth = s.f32();
        if (rev < firstTextDepthRev) {
            wrapWidth =
                wrapWidth < 0 ? defaultTextWrapWidth : Math.min(wrapWidth, maxLegacyTextWrapWidth);
        }
    }
    if (rev === firstTextDepthRev) {
        s.str();
    }
    const zTest = rev >= firstTextDepthRev ? s.bool() : false;
    return {
        className: 'Text',
        name,
        draw,
        trans,
        font,
        align,
        text,
        color,
        wordWrap,
        wrapWidth,
        zTest,
    };
}

function readBlur(s: Stream, name: string): F.Blur {
    const rev = s.i32();
    const draw = readDrawable(s);
    const mesh = s.str();
    const length = s.i32();
    const rate = s.i32();
    const falloff = rev >= 1 ? s.f32() : 1;
    const text = rev >= 2 ? s.str() : '';
    return { className: 'Blur', name, draw, mesh, length, rate, falloff, text };
}

const defaultLineFoldAngle = 1.57079637;

function readLine(s: Stream, name: string): F.Line {
    const rev = s.i32();
    const draw = readDrawable(s);
    readCollideable(s);
    const trans = readTransformable(s);
    const mat = s.str();
    const points: F.LinePoint[] = [];
    const n = s.i32();
    for (let i = 0; i < n; i++) {
        points.push({ pos: s.floats(3), color: s.floats(4) });
    }
    const width = s.f32();
    let foldAngle = defaultLineFoldAngle;
    let hasCaps = true;
    let linePairs = false;
    if (rev >= 1) {
        foldAngle = s.f32();
        hasCaps = s.bool();
    }
    if (rev >= 2) {
        linePairs = s.bool();
    }
    return {
        className: 'Line',
        name,
        draw,
        trans,
        mat,
        points,
        width,
        foldAngle,
        hasCaps,
        linePairs,
    };
}

type Reader = (s: Stream, name: string) => F.AnyObject;

const readers: { [className: string]: Reader } = {
    Mesh: readMesh,
    Mat: readMat,
    Tex: readTex,
    Environ: readEnviron,
    Light: readLight,
    Cam: readCam,
    View: readView,
    MultiMesh: readMultiMesh,
    Movie: readMovie,
    TransAnim: readTransAnim,
    MatAnim: readMatAnim,
    MeshAnim: readMeshAnim,
    LightAnim: readLightAnim,
    Generator: readGenerator,
    ParticleSys: readParticleSys,
    ParticleSysAnim: readParticleSysAnim,
    Font: readFont,
    Text: readText,
    Blur: readBlur,
    Line: readLine,
};

const legacyClassNames: { [k: string]: [number, string] } = {
    AnimObject: [3, 'Animatable'],
    DrawObject: [3, 'Drawable'],
    CollideObject: [3, 'Collideable'],
    TransObject: [3, 'Transformable'],
    DrawRect: [4, 'Sprite'],
    TexMovie: [5, 'Movie'],
    MeshGenerator: [6, 'Generator'],
    String: [7, 'Line'],
};

const firstFlagVersion = 1;
const lastFlagVersion = 7;
const firstTexturePathVersion = 9;

/** The registry of loaded Amplitude objects. */
export class Manager extends F.Manager {
    /** Always `amplitude`. */
    public override readonly engine: F.Engine = 'amplitude';
    /** The class and name of each object whose reader did not end exactly at the record marker. */
    public inexactAmp: string[] = [];

    /**
     * Reads an Amplitude Rnd file. An object loaded earlier retains its first definition unless
     * `forceMerge` lists it.
     *
     * @param buffer Plain Rnd stream.
     * @param loadDir Directory of the file, for resolving texture paths.
     * @param forceMerge Object names whose new definition replaces an earlier one.
     * @returns Objects loaded from this file, in file order.
     */
    public readAmp(
        buffer: ArrayBufferSlice,
        loadDir: string,
        forceMerge: ReadonlySet<string> = new Set(),
    ): F.AnyObject[] {
        const header = new DataView(buffer.arrayBuffer, buffer.byteOffset, 4);
        const version = header.getInt32(0, true);
        const s = new Stream(buffer, version < firstLengthStringVersion);
        s.pos = 4;
        const count = s.i32();
        const entries: { className: string; name: string; load: boolean }[] = [];
        for (let i = 0; i < count; i++) {
            let className = s.str();
            const legacy = legacyClassNames[className];
            if (legacy !== undefined && version < legacy[0]) {
                className = legacy[1];
            }
            const name = s.str();
            if (version >= firstFlagVersion && version <= lastFlagVersion) {
                s.u8();
            }
            entries.push({
                className,
                name,
                load: !this.objects.has(name) || forceMerge.has(name),
            });
        }
        const resourceCount = s.i32();
        if (version >= firstTexturePathVersion) {
            for (let i = 0; i < resourceCount; i++) {
                s.str();
            }
        }
        const loaded: F.AnyObject[] = [];
        for (const e of entries) {
            const start = s.pos;
            const reader = readers[e.className];
            if (e.load && reader !== undefined) {
                const obj = reader(s, e.name);
                this.objects.set(e.name, obj);
                this.loadDirs.set(e.name, loadDir);
                this.order.push(obj);
                loaded.push(obj);
                const end = s.markerAfter(start);
                if (end - 4 !== s.pos) {
                    this.inexactAmp.push(`${e.className} ${e.name}`);
                }
                s.pos = end;
            } else {
                s.pos = s.markerAfter(start);
            }
        }
        return loaded;
    }
}

const orderRgba = 1;
const orderGsAlpha = 2;

/**
 * Decodes a decompressed HMX bitmap.
 *
 * @param buffer Decompressed bitmap bytes.
 * @returns Mip levels, level 0 first.
 */
export function decodeHmxBitmap(buffer: ArrayBufferSlice): F.Bitmap[] {
    const d = buffer.createTypedArray(Uint8Array);
    const view = buffer.createDataView();
    const bpp = d[1];
    const order = d[2];
    const numMips = d[3];
    let w = view.getUint16(4, true);
    let h = view.getUint16(6, true);
    let pos = 16;
    let palette: Uint8Array | null = null;
    if (bpp <= 8) {
        palette = d.subarray(pos, pos + (4 << bpp));
        pos += 4 << bpp;
    }
    const color = (src: Uint8Array, o: number, out: Uint8Array, oo: number) => {
        if (order & orderRgba) {
            out[oo] = src[o];
            out[oo + 1] = src[o + 1];
            out[oo + 2] = src[o + 2];
        } else {
            out[oo] = src[o + 2];
            out[oo + 1] = src[o + 1];
            out[oo + 2] = src[o];
        }
        const a = src[o + 3];
        out[oo + 3] = order & orderGsAlpha ? Math.min(255, (a * 255) >> 7) : a;
    };
    const levels: F.Bitmap[] = [];
    for (let level = 0; level <= numMips; level++) {
        const rowBytes = ((bpp === 4 && w & 1 ? w + 1 : w) * bpp) >> 3;
        const rgba = new Uint8Array(w * h * 4);
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const oo = (y * w + x) * 4;
                if (bpp === 32) {
                    color(d, pos + y * rowBytes + x * 4, rgba, oo);
                } else {
                    let index: number;
                    if (bpp === 8) {
                        index = d[pos + y * rowBytes + x];
                        if (order & orderGsAlpha) {
                            index = (index & ~0x18) | ((index & 0x08) << 1) | ((index & 0x10) >> 1);
                        }
                    } else {
                        const b = d[pos + y * rowBytes + (x >> 1)];
                        index = x & 1 ? b >> 4 : b & 0x0f;
                    }
                    color(palette!, index * 4, rgba, oo);
                }
            }
        }
        levels.push({ width: w, height: h, rgba });
        pos += rowBytes * h;
        w = Math.max(1, w >> 1);
        h = Math.max(1, h >> 1);
    }
    return levels;
}
