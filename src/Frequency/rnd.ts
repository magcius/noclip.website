import ArrayBufferSlice from '../ArrayBufferSlice.js';

/**
 * An affine transform as 12 floats: the X, Y, and Z basis rows, then the translation row. Points
 * transform as row vectors.
 */
export type Matrix43 = Float32Array;

/** A little-endian reader over a FreQuency Rnd file, with NUL-terminated strings. */
export class Stream {
    private view: DataView;
    /** The read position in bytes. */
    public pos = 0;

    constructor(
        /** The data being read. */
        public buffer: ArrayBufferSlice,
        pos = 0,
    ) {
        this.view = buffer.createDataView();
        this.pos = pos;
    }

    /** The length of the data in bytes. */
    public get length(): number {
        return this.view.byteLength;
    }

    /**
     * Reads a little-endian signed 32-bit integer and advances 4 bytes.
     *
     * @returns The integer.
     */
    public i32(): number {
        const v = this.view.getInt32(this.pos, true);
        this.pos += 4;
        return v;
    }

    /**
     * Reads a little-endian unsigned 32-bit integer and advances 4 bytes.
     *
     * @returns The integer.
     */
    public u32(): number {
        const v = this.view.getUint32(this.pos, true);
        this.pos += 4;
        return v;
    }

    /**
     * Reads a little-endian signed 16-bit integer and advances 2 bytes.
     *
     * @returns The integer.
     */
    public i16(): number {
        const v = this.view.getInt16(this.pos, true);
        this.pos += 2;
        return v;
    }

    /**
     * Reads a little-endian unsigned 16-bit integer and advances 2 bytes.
     *
     * @returns The integer.
     */
    public u16(): number {
        const v = this.view.getUint16(this.pos, true);
        this.pos += 2;
        return v;
    }

    /**
     * Reads one byte and advances past it.
     *
     * @returns The byte, from 0 to 255.
     */
    public u8(): number {
        return this.view.getUint8(this.pos++);
    }

    /**
     * Reads one byte as a boolean.
     *
     * @returns `true` when the byte is non-zero.
     */
    public bool(): boolean {
        return this.u8() !== 0;
    }

    /**
     * Reads a little-endian 32-bit float and advances 4 bytes.
     *
     * @returns The float.
     */
    public f32(): number {
        const v = this.view.getFloat32(this.pos, true);
        this.pos += 4;
        return v;
    }

    /**
     * Reads consecutive 32-bit floats.
     *
     * @param n Number of floats to read.
     * @returns A new array of `n` floats.
     */
    public floats(n: number): Float32Array<ArrayBuffer> {
        const out = new Float32Array(n);
        for (let i = 0; i < n; i++) {
            out[i] = this.f32();
        }
        return out;
    }

    /**
     * Reads a NUL-terminated string, one character per byte.
     *
     * @returns The string without its terminator.
     */
    public str(): string {
        let s = '';
        for (;;) {
            const c = this.u8();
            if (c === 0) {
                return s;
            }
            s += String.fromCharCode(c);
        }
    }

    /**
     * Reads a 32-bit count followed by that many NUL-terminated strings.
     *
     * @returns The strings in file order.
     */
    public strList(): string[] {
        const n = this.i32();
        const out: string[] = [];
        for (let i = 0; i < n; i++) {
            out.push(this.str());
        }
        return out;
    }

    /**
     * Reads a 32-bit element count and skips that many elements.
     *
     * @param elementSize Size of one element in bytes.
     */
    public skipArray(elementSize: number): void {
        const n = this.i32();
        this.pos += n * elementSize;
    }

    /**
     * Reads a 4x3 transform as 12 floats.
     *
     * @returns A new 12-element matrix.
     */
    public matrix43(): Matrix43 {
        return this.floats(12);
    }
}

/** The kinds of frame filter an animatable applies before animating. */
export const enum FilterType {
    /** Multiplies the frame by a scale and adds an offset. */
    ScaleOffset = 0,
    /** Clamps the frame to a range, or wraps it into the range when looping. */
    MinMaxLoop = 1,
    /** Moves a stored level toward the frame by at most a fixed step per update. */
    ZeroOrder = 2,
    /** Moves a stored level toward the frame by a fixed ratio of the gap per update. */
    FirstOrder = 3,
    /** Drives a stored level toward the frame with a damped spring. */
    SecondOrder = 4,
}

/** One frame filter and its parameters. */
export interface AnimFilter {
    /** The filter kind. */
    type: FilterType;
    /**
     * The filter's parameters in stored order (scale and offset, min and max, level and step or
     * ratio, or level, spring and damper).
     */
    params: number[];
    /** Whether a min/max filter wraps rather than clamps. */
    loop: boolean;
}

/**
 * The animation part of an object: its frame filters and the animatables it passes the filtered
 * frame to.
 */
export interface Animatable {
    /** Filters applied to the frame, in order. */
    filters: AnimFilter[];
    /** Names of the animatables that receive the filtered frame. */
    anims: string[];
}

function readAnimatable(s: Stream): Animatable {
    s.i32();
    const filters: AnimFilter[] = [];
    const n = s.i32();
    for (let i = 0; i < n; i++) {
        const type = s.i32() as FilterType;
        let params: number[];
        let loop = false;
        if (type === FilterType.MinMaxLoop) {
            params = [s.f32(), s.f32()];
            loop = s.bool();
        } else if (type === FilterType.SecondOrder) {
            params = [s.f32(), s.f32(), s.f32()];
        } else {
            params = [s.f32(), s.f32()];
        }
        filters.push({ type, params, loop });
    }
    return { filters, anims: s.strList() };
}

/** The drawing part of an object. */
export interface Drawable {
    /** Whether the object and its children draw. */
    showing: boolean;
    /** Names of the drawables drawn after this object, in order. */
    draws: string[];
}

function readDrawable(s: Stream): Drawable {
    s.i32();
    return { showing: s.bool(), draws: s.strList() };
}

function readCollideable(s: Stream): string[] {
    s.i32();
    return s.strList();
}

/**
 * How a transformable turns to face the current camera when drawn. Combine a mode with 0x80 to
 * retain the world scale.
 */
export const enum Billboard {
    /** No billboarding. */
    None = 0,
    /** Turns about its X axis toward the camera. */
    X = 1,
    /** Turns about its Y axis toward the camera. */
    Y = 2,
    /** Turns about its Z axis toward the camera. */
    Z = 4,
    /** Points its Y axis at the camera, with Z as up. */
    XZ = 8,
    /** Points its Y axis at the camera, taking up from the camera. */
    XYZ = 16,
    /** Copies the camera's orientation. */
    SimpleXYZ = 32,
    /** Takes only the translation from its parent, not the rotation. */
    LocalRotate = 64,
}
const legacyBillboard = [
    Billboard.None,
    Billboard.X,
    Billboard.Y,
    Billboard.Z,
    Billboard.XZ,
    Billboard.XYZ,
];

/** The transform part of an object. */
export interface Transformable {
    /** The transform relative to the parent. */
    local: Matrix43;
    /** The stored world transform. */
    world: Matrix43;
    /** Names of the transformables parented to this one. */
    children: string[];
    /** The billboard mode. */
    billboard: number;
    /** The pivot subtracted in local space when composing the world transform. */
    origin: Float32Array;
}

function readTransformable(s: Stream): Transformable {
    const rev = s.i32();
    const local = s.matrix43();
    const world = s.matrix43();
    const children = s.strList();
    let billboard = Billboard.None;
    let origin = new Float32Array(3);
    if (rev >= 1) {
        const b = s.i32();
        billboard = rev < 3 ? (legacyBillboard[b] ?? Billboard.None) : b;
        origin = s.floats(3);
    }
    if (rev >= 2 && rev <= 4) {
        s.u8();
    }
    return { local, world, children, billboard, origin };
}

/** Fields every Rnd object has. */
export interface RndObject {
    /** The object's class. */
    className: string;
    /** The object's unique name. */
    name: string;
}

/** How a mesh uses the depth buffer. */
export const enum ZMode {
    /** No depth test or write. */
    None = 0,
    /** Depth test without writes. */
    ZRead = 1,
    /** Depth test and writes. */
    ZReadWrite = 2,
    /** Depth test without writes (W buffer). */
    WRead = 3,
    /** Depth test and writes (W buffer). */
    WReadWrite = 4,
}

/** A triangle mesh. */
export interface Mesh extends RndObject {
    /** Always `Mesh`. */
    className: 'Mesh';
    /** The mesh's transform. */
    trans: Transformable;
    /** The mesh's drawable state. */
    draw: Drawable;
    /** How the mesh uses the depth buffer. */
    zMode: ZMode;
    /**
     * The depth comparison: 0 never, 1 less, 2 equal, 3 less or equal, 4 greater, 5 not equal, 6
     * greater or equal, 7 always.
     */
    zFunc: number;
    /** The material name. */
    mat: string;
    /** The mesh whose vertices are drawn. */
    vertsOwner: string;
    /** The mesh whose faces are drawn. */
    facesOwner: string;
    /** The transformable whose transform the mesh is drawn with. */
    transOwner: string;
    /** The bounding sphere: centre X, Y, Z and radius (a radius of 0 disables culling). */
    sphere: Float32Array;
    /** The next, coarser level of detail. */
    next: string;
    /** The smallest projected size at which this level draws. */
    minScreen: number;
    /** Interleaved vertices of `meshVertexFloats` floats each. */
    verts: Float32Array;
    /** The number of vertices. */
    vertCount: number;
    /** Triangle vertex indices, three per face. */
    faces: Uint16Array;
    /** Edge line vertex indices, two per edge. */
    edges: Uint16Array;
    /** Amplitude skinning weights, two per vertex. */
    weights?: Float32Array;
    /** Amplitude skinning bones and their bind transforms. */
    bones?: {
        /** The first bone's transformable. */
        bone0: string;
        /** The second bone's transformable, or empty when only one bone applies. */
        bone1: string;
        /** The transform applied before the first bone's world transform. */
        bind0: Matrix43;
        /** The transform applied before the second bone's world transform. */
        bind1: Matrix43;
    };
}

/**
 * Floats per interleaved vertex: position (3), normal (3), colour (4), and two texture coordinate
 * pairs.
 */
export const meshVertexFloats = 14;

function readMesh(s: Stream, name: string): Mesh {
    const v = s.i32();
    const trans = readTransformable(s);
    const draw = readDrawable(s);
    readCollideable(s);
    const zMode = s.i32() as ZMode;
    const zFunc = s.i32();
    if (v < 3) {
        const b = s.i32();
        trans.billboard = legacyBillboard[b] ?? Billboard.None;
    }
    const mat = s.str();
    const vertsOwner = s.str();
    const facesOwner = s.str();
    const transOwner = s.str();
    s.str();
    s.str();
    if (v < 3) {
        trans.origin = s.floats(3);
    }
    const sphere = s.floats(4);
    if (v >= 5 && v <= 7) {
        s.u8();
    }
    let next = '';
    let minScreen = 0;
    if (v >= 6) {
        next = s.str();
        minScreen = s.f32();
    }
    if (v === 7) {
        s.u8();
    }
    if (v >= 9) {
        s.i32();
    }
    const vertCount = s.i32();
    const verts = new Float32Array(vertCount * meshVertexFloats);
    for (let i = 0; i < vertCount; i++) {
        const o = i * meshVertexFloats;
        verts[o + 0] = s.f32();
        verts[o + 1] = s.f32();
        verts[o + 2] = s.f32();
        if (v < 10) {
            s.pos += 8;
        }
        for (let j = 3; j < meshVertexFloats; j++) {
            verts[o + j] = s.f32();
        }
    }
    const faceCount = s.i32();
    const faces = new Uint16Array(faceCount * 3);
    for (let i = 0; i < faceCount * 3; i++) {
        faces[i] = s.u16();
        if (v === 0 && i % 3 === 2) {
            s.pos += 12;
        }
    }
    let edges = new Uint16Array(0);
    if (v >= 5) {
        edges = new Uint16Array(s.i32() * 2);
        for (let i = 0; i < edges.length; i++) {
            edges[i] = s.u16();
        }
    }
    if (v >= 1 && v <= 3) {
        const n = s.i32();
        for (let i = 0; i < n; i++) {
            s.skipArray(2);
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
        vertsOwner,
        facesOwner,
        transOwner,
        sphere,
        next,
        minScreen,
        verts,
        vertCount,
        faces,
        edges,
    };
}

/** How a material or stage combines with what is already drawn. */
export const enum Blend {
    /** Draws only the destination. */
    Dest = 0,
    /** Replaces the destination. */
    Src = 1,
    /** Adds the source to the destination. */
    Add = 2,
    /** Replaces the destination; as a stage blend, modulates the texture by the colour. */
    Multiply = 3,
    /** As Multiply, with the colour doubled. */
    Multiply2 = 4,
    /** Blends by source alpha. */
    SrcAlpha = 5,
    /** Adds the source scaled by its alpha. */
    SrcAlphaAdd = 6,
    /** Replaces the destination. */
    SrcAdd = 7,
    /** Blends by one minus source alpha. */
    InvSrcAlpha = 8,
    /** Blends by destination alpha. */
    DestAlpha = 9,
    /** Blends by one minus destination alpha. */
    InvDestAlpha = 10,
    /** Writes the source scaled by its alpha. */
    SrcAlphaOpaque = 11,
    /** Blends by source alpha and discards fully transparent fragments. */
    SrcAlphaCutout = 12,
}

/** Stored face culling for a material. The PS2 renderer ignores it. */
export const enum Cull {
    /** Clockwise faces are culled. */
    CW = 0,
    /** Counter-clockwise faces are culled. */
    CCW = 1,
    /** No culling. */
    None = 2,
}
/** Texture coordinate generation for a material stage. */
export const enum TexGen {
    /** The mesh's texture coordinates. */
    Fixed = 0,
    /** Sphere mapping. */
    Sphere = 1,
    /** Planar projection. */
    Planar = 2,
    /** Orthographic cube mapping. */
    OrthoCube = 3,
    /** Local cube mapping. */
    LocalCube = 4,
}
/** Texture addressing outside the 0 to 1 range. */
export const enum TexWrap {
    /** Clamps to the edge. */
    Clamp = 0,
    /** Repeats. */
    Repeat = 1,
    /** Mirrors (drawn as Repeat on the PS2). */
    Mirror = 2,
}

/** One texture stage of a material. */
export interface MatStage {
    /** The stage blend. */
    blend: Blend;
    /** The texture coordinate set. */
    coordIndex: number;
    /** The texture coordinate generation. */
    genMode: TexGen;
    /** The texture coordinate transform. */
    xfm: Matrix43;
    /** Whether the texture coordinate transform applies. */
    useXfm: boolean;
    /** Texture addressing. */
    wrap: TexWrap;
    /** The texture name. */
    tex: string;
}

/** A material. */
export interface Mat extends RndObject {
    /** Always `Mat`. */
    className: 'Mat';
    /** Texture stages, each drawn as a pass. */
    stages: MatStage[];
    /** The material blend for the first pass. */
    blend: Blend;
    /** Ambient colour. */
    ambient: Float32Array;
    /** Diffuse colour; its alpha is the material alpha. */
    diffuse: Float32Array;
    /** Specular colour, used as the edge line colour. */
    specular: Float32Array;
    /** Emissive colour. */
    emissive: Float32Array;
    /** Whether lighting applies. */
    enable: boolean;
    /** Whether the vertex colour replaces the ambient colour. */
    vertAmbient: boolean;
    /** Whether the vertex colour replaces the diffuse colour. */
    vertDiffuse: boolean;
    /** Whether the vertex colour replaces the specular colour. */
    vertSpecular: boolean;
    /** Whether the vertex colour replaces the emissive colour. */
    vertEmissive: boolean;
    /** Whether the vertex alpha replaces the material alpha. */
    vertAlpha: boolean;
    /** Stored face culling. */
    cull: Cull;
    /** How passes after the first apply their texture (2 modulates; otherwise it replaces). */
    multiPass: number;
    /** Amplitude lighting colours and flags. */
    amp?: AmpMatLighting;
}

/** An Amplitude material's lighting colours and flags. */
export interface AmpMatLighting {
    /** The base colour. */
    base: Float32Array;
    /** The colour lights are multiplied by. */
    light: Float32Array;
    /** The edge line colour. */
    edge: Float32Array;
    /** Whether the vertex colour multiplies the base term. */
    vertBase: boolean;
    /** Whether the vertex colour multiplies the light term. */
    vertLight: boolean;
    /** Whether the environment ambient multiplies the base colour. */
    baseAmbient: boolean;
}

const legacyMatBlend: { [k: string]: Blend } = {
    '0,1': Blend.Dest,
    '1,0': Blend.Src,
    '1,1': Blend.Add,
    '2,1': Blend.SrcAdd,
    '4,1': Blend.SrcAlphaAdd,
    '6,0': Blend.Multiply,
    '6,2': Blend.Multiply2,
    '4,5': Blend.SrcAlpha,
    '5,4': Blend.InvSrcAlpha,
    '8,9': Blend.DestAlpha,
    '9,8': Blend.InvDestAlpha,
};
const legacyStageBlend = [
    Blend.Dest,
    Blend.Src,
    Blend.Multiply,
    Blend.Add,
    Blend.DestAlpha,
    Blend.SrcAlpha,
    Blend.InvDestAlpha,
];

function readMat(s: Stream, name: string): Mat {
    const v = s.i32();
    const stages: MatStage[] = [];
    const n = s.i32();
    for (let i = 0; i < n; i++) {
        let blend: Blend;
        if (v >= 3) {
            blend = s.i32();
        } else {
            blend = legacyStageBlend[s.i32()] ?? Blend.Multiply;
            s.i32();
        }
        const coordIndex = s.i32();
        const genMode = s.i32() as TexGen;
        const xfm = s.matrix43();
        const useXfm = s.bool();
        const wrap = s.i32() as TexWrap;
        if (v <= 0) {
            s.str();
        }
        stages.push({ blend, coordIndex, genMode, xfm, useXfm, wrap, tex: s.str() });
    }
    let blend: Blend;
    if (v >= 3) {
        blend = s.i32();
    } else {
        const src = s.i32();
        const dst = s.i32();
        blend = legacyMatBlend[`${src},${dst}`] ?? Blend.SrcAlpha;
    }
    const ambient = s.floats(4);
    const diffuse = s.floats(4);
    const specular = s.floats(4);
    const emissive = s.floats(4);
    if (v < 6) {
        specular[3] = s.f32();
        diffuse[3] = s.f32();
    }
    const enable = s.bool();
    const vertAmbient = s.bool();
    const vertDiffuse = s.bool();
    const vertSpecular = s.bool();
    const vertEmissive = s.bool();
    const vertAlpha = s.bool();
    const cull = s.i32() as Cull;
    let multiPass = 0;
    if (v >= 7) {
        multiPass = s.i32();
    } else if (v >= 2) {
        multiPass = s.u8();
    }
    if (v >= 4) {
        s.u8();
    }
    if (v >= 5) {
        s.u8();
    }
    return {
        className: 'Mat',
        name,
        stages,
        blend,
        ambient,
        diffuse,
        specular,
        emissive,
        enable,
        vertAmbient,
        vertDiffuse,
        vertSpecular,
        vertEmissive,
        vertAlpha,
        cull,
        multiPass,
    };
}

/** Texture load flags. */
export const enum TexFlags {
    /** The first white palette entry becomes transparent. */
    KeyWhite = 0x01,
    /** The first black palette entry becomes transparent. */
    KeyBlack = 0x02,
    /** Mip levels follow in files with `_m1`, `_m2`, and so on. */
    MipChain = 0x04,
    /** Palette alpha comes from each entry's red byte. */
    PaletteAlpha = 0x10,
    /** As PaletteAlpha, with the colour forced to white. */
    PaletteAlphaWhite = 0x20,
    /** The surface is a cube map arranged three faces wide by two high. */
    CubeMap = 0x40,
}

/** A texture. */
export interface Tex extends RndObject {
    /** Always `Tex`. */
    className: 'Tex';
    /** Whether the texture is an Amplitude render target with no file. */
    rendered?: boolean;
    /** Width in pixels. */
    width: number;
    /** Height in pixels. */
    height: number;
    /** Bits per pixel. */
    bpp: number;
    /**
     * The bitmap file, relative to the loading file's directory; empty for render targets and
     * movies.
     */
    bitmap: string;
    /** Load flags. */
    flags: number;
    /** Mip level bias in sixteenths. */
    mipSelect: number;
}

function readTex(s: Stream, name: string): Tex {
    const v = s.i32();
    let width: number;
    let height: number;
    if (v === 1) {
        width = s.i16();
        height = s.i16();
    } else {
        width = s.i32();
        height = s.i32();
    }
    const bpp = s.i32();
    const bitmap = s.str();
    const flags = s.i32();
    if (v >= 1 && v <= 2) {
        s.u8();
    }
    const mipSelect = v >= 4 ? s.i32() : -128;
    return { className: 'Tex', name, width, height, bpp, bitmap, flags, mipSelect };
}

/** One track of a movie and the texture it plays into. */
export interface MovieTrack {
    /** The track number in the movie file. */
    track: number;
    /** The texture name. */
    tex: string;
}

/** A movie played into textures. */
export interface Movie extends RndObject {
    /** Always `Movie`. */
    className: 'Movie';
    /** The movie's animatable state; its frame drives playback. */
    anim: Animatable;
    /** The movie file, relative to the loading file's directory. */
    file: string;
    /** Tracks and their textures. */
    tracks: MovieTrack[];
    /** Whether the file is an Amplitude IPU movie. */
    ipu?: boolean;
}

function readMovie(s: Stream, name: string): Movie {
    const v = s.i32();
    const anim = readAnimatable(s);
    const file = s.str();
    if (v < 2) {
        s.u8();
    }
    const tracks: MovieTrack[] = [];
    const n = s.i32();
    for (let i = 0; i < n; i++) {
        tracks.push({ track: s.i32(), tex: s.str() });
    }
    return { className: 'Movie', name, anim, file, tracks };
}

/** Key interpolation. */
export const enum Interp {
    /** Linear interpolation. */
    Linear = 0,
    /** Spline interpolation. */
    TCB = 1,
}

/** A key with spline tangents. */
export interface VecKey {
    /** The value (a vector or a quaternion). */
    value: Float32Array;
    /** The incoming tangent. */
    tangentIn: Float32Array;
    /** The outgoing tangent. */
    tangentOut: Float32Array;
    /** The frame of the key. */
    frame: number;
}

/** An animation of a transformable's local transform. */
export interface TransAnim extends RndObject {
    /** Always `TransAnim`. */
    className: 'TransAnim';
    /** The animatable state. */
    anim: Animatable;
    /** The drawable state. */
    draw: Drawable;
    /** The animated transformable. */
    trans: string;
    /** The animation whose keys are used. */
    framesOwner: string;
    /** Translation keys. */
    transKeys: VecKey[];
    /** Rotation keys (quaternions). */
    rotKeys: VecKey[];
    /** Rotation interpolation. */
    rotInterp: Interp;
    /** Translation interpolation. */
    transInterp: Interp;
    /** Whether translation repeats, advancing by the whole path each cycle. */
    repeatTrans: boolean;
    /** Scale keys. */
    scaleKeys: VecKey[];
    /** Scale interpolation. */
    scaleInterp: Interp;
    /** Whether the orientation follows the translation path. */
    followPath: boolean;
    /** Amplitude keys. They store values without tangents. */
    amp?: {
        /** Translation keys. */
        transKeys: Key<Float32Array>[];
        /** Rotation keys (quaternions). */
        rotKeys: Key<Float32Array>[];
        /** Scale keys. */
        scaleKeys: Key<Float32Array>[];
    };
}

function readVecKeys(s: Stream, components: number): VecKey[] {
    const n = s.i32();
    const keys: VecKey[] = [];
    for (let i = 0; i < n; i++) {
        const value = s.floats(components);
        s.pos += 12;
        const tangentIn = s.floats(components);
        const tangentOut = s.floats(components);
        keys.push({ value, tangentIn, tangentOut, frame: s.f32() });
    }
    return keys;
}

function readTransAnim(s: Stream, name: string): TransAnim {
    const v = s.i32();
    const anim = readAnimatable(s);
    const draw = readDrawable(s);
    const trans = s.str();
    if (v < 2) {
        s.skipArray(20);
        s.skipArray(16);
    }
    const framesOwner = s.str();
    const transKeys = readVecKeys(s, 3);
    const rotKeys = readVecKeys(s, 4);
    const rotInterp = s.i32() as Interp;
    const transInterp = s.i32() as Interp;
    const repeatTrans = s.bool();
    let scaleKeys: VecKey[] = [];
    let scaleInterp = Interp.Linear;
    if (v >= 1) {
        if (v < 2) {
            s.skipArray(16);
        }
        scaleKeys = readVecKeys(s, 3);
        scaleInterp = s.i32() as Interp;
    }
    const followPath = v >= 2 ? s.bool() : false;
    return {
        className: 'TransAnim',
        name,
        anim,
        draw,
        trans,
        framesOwner,
        transKeys,
        rotKeys,
        rotInterp,
        transInterp,
        repeatTrans,
        scaleKeys,
        scaleInterp,
        followPath,
    };
}

/** A value at a frame. */
export interface Key<T> {
    /** The value. */
    value: T;
    /** The frame. */
    frame: number;
}

function readKeys<T>(s: Stream, read: () => T): Key<T>[] {
    const n = s.i32();
    const out: Key<T>[] = [];
    for (let i = 0; i < n; i++) {
        const value = read();
        out.push({ value, frame: s.f32() });
    }
    return out;
}

/** Keys for one material stage. */
export interface MatAnimStage {
    /** Texture translation keys. */
    trans: Key<Float32Array>[];
    /** Texture scale keys. */
    scale: Key<Float32Array>[];
    /** Texture rotation keys (Euler angles in radians). */
    rot: Key<Float32Array>[];
    /** Texture swap keys. */
    tex: Key<string>[];
}

/** An animation of a material's stages and colours. */
export interface MatAnim extends RndObject {
    /** Always `MatAnim`. */
    className: 'MatAnim';
    /** The animatable state. */
    anim: Animatable;
    /** The animated material. */
    mat: string;
    /** Per-stage keys. */
    stages: MatAnimStage[];
    /** The animation whose keys are used. */
    keysOwner: string;
    /** Diffuse colour keys (Amplitude base colour). */
    diffuse: Key<Float32Array>[];
    /** Ambient colour keys (Amplitude light colour). */
    ambient: Key<Float32Array>[];
    /** Emissive colour keys. */
    emissive: Key<Float32Array>[];
    /** Specular colour keys (Amplitude edge colour). */
    specular: Key<Float32Array>[];
    /** Alpha keys. */
    alpha: Key<number>[];
}

function readMatAnim(s: Stream, name: string): MatAnim {
    const v = s.i32();
    const anim = readAnimatable(s);
    const mat = s.str();
    const stages: MatAnimStage[] = [];
    const n = s.i32();
    const v3 = () => s.floats(3);
    for (let i = 0; i < n; i++) {
        const stage: MatAnimStage = { trans: [], scale: [], rot: [], tex: [] };
        if (v < 2) {
            s.strList();
        }
        if (v >= 1) {
            stage.trans = readKeys(s, v3);
            stage.scale = readKeys(s, v3);
            stage.rot = readKeys(s, v3);
        }
        if (v >= 2) {
            stage.tex = readKeys(s, () => s.str());
        }
        stages.push(stage);
    }
    const keysOwner = s.str();
    const c4 = () => s.floats(4);
    let diffuse: Key<Float32Array>[] = [];
    let ambient: Key<Float32Array>[] = [];
    let emissive: Key<Float32Array>[] = [];
    let specular: Key<Float32Array>[] = [];
    let alpha: Key<number>[] = [];
    if (v >= 2) {
        diffuse = readKeys(s, c4);
        ambient = readKeys(s, c4);
        emissive = readKeys(s, c4);
        specular = readKeys(s, c4);
        alpha = readKeys(s, () => s.f32());
    }
    return {
        className: 'MatAnim',
        name,
        anim,
        mat,
        stages,
        keysOwner,
        diffuse,
        ambient,
        emissive,
        specular,
        alpha,
    };
}

/** An animation of a mesh's vertices. */
export interface MeshAnim extends RndObject {
    /** Always `MeshAnim`. */
    className: 'MeshAnim';
    /** The animatable state. */
    anim: Animatable;
    /** The animated mesh. */
    mesh: string;
    /** Vertex position keys, three floats per vertex. */
    positions: Key<Float32Array>[];
    /** Texture coordinate keys, two floats per vertex. */
    uvs: Key<Float32Array>[];
    /** Vertex colour keys, four floats per vertex. */
    colors: Key<Float32Array>[];
    /** The animation whose keys are used. */
    keysOwner: string;
}

function readMeshAnim(s: Stream, name: string): MeshAnim {
    s.i32();
    const anim = readAnimatable(s);
    const mesh = s.str();
    const arr = (c: number) => () => s.floats(s.i32() * c);
    const positions = readKeys(s, arr(3));
    const uvs = readKeys(s, arr(2));
    const colors = readKeys(s, arr(4));
    return { className: 'MeshAnim', name, anim, mesh, positions, uvs, colors, keysOwner: s.str() };
}

/** An animation of a light's colours. */
export interface LightAnim extends RndObject {
    /** Always `LightAnim`. */
    className: 'LightAnim';
    /** The animatable state. */
    anim: Animatable;
    /** The animated light. */
    light: string;
    /** Ambient colour keys. */
    ambient: Key<Float32Array>[];
    /** Diffuse colour keys. */
    diffuse: Key<Float32Array>[];
    /** Specular colour keys. */
    specular: Key<Float32Array>[];
    /** The animation whose keys are used. */
    keysOwner: string;
}

function readLightAnim(s: Stream, name: string): LightAnim {
    s.i32();
    const anim = readAnimatable(s);
    const light = s.str();
    const c4 = () => s.floats(4);
    const ambient = readKeys(s, c4);
    const diffuse = readKeys(s, c4);
    const specular = readKeys(s, c4);
    return {
        className: 'LightAnim',
        name,
        anim,
        light,
        ambient,
        diffuse,
        specular,
        keysOwner: s.str(),
    };
}

/** A camera. It looks along its local +Y axis with +Z up. */
export interface Cam extends RndObject {
    /** Always `Cam`. */
    className: 'Cam';
    /** The camera's transform. */
    trans: Transformable;
    /** The drawable state; its draws follow the camera's state change. */
    draw: Drawable;
    /** Near plane distance. */
    near: number;
    /** Far plane distance. */
    far: number;
    /** Horizontal field of view in radians; 0 is orthographic. */
    fov: number;
    /** Viewport as a fraction of the target: x, y, width, and height from the top left. */
    screenRect: Float32Array;
    /** The depth range the camera's draws map into. */
    zRange: Float32Array;
    /** The texture the camera renders into, or empty for the screen. */
    targetTex: string;
}

function readCam(s: Stream, name: string): Cam {
    const v = s.i32();
    const trans = readTransformable(s);
    const draw = readDrawable(s);
    if (v >= 8) {
        readCollideable(s);
    }
    const near = s.f32();
    const far = s.f32();
    const fov = s.f32();
    if (v < 2) {
        s.f32();
    }
    const screenRect = s.floats(4);
    if (v === 1 || v === 2) {
        s.f32();
    }
    const zRange = v >= 4 ? s.floats(2) : Float32Array.of(0, 1);
    const targetTex = v >= 5 ? s.str() : '';
    if (v === 6) {
        s.f32();
    }
    return { className: 'Cam', name, trans, draw, near, far, fov, screenRect, zRange, targetTex };
}

/** Light kinds. */
export const enum LightType {
    /** A point light. */
    Point = 0,
    /** A directional light shining along its local +Y axis. */
    Directional = 1,
    /** A spot light. */
    Spot = 2,
}

/** A light. */
export interface Light extends RndObject {
    /** Always `Light`. */
    className: 'Light';
    /** The light's transform. */
    trans: Transformable;
    /** Diffuse colour (the light colour in Amplitude). */
    diffuse: Float32Array;
    /** Ambient colour. */
    ambient: Float32Array;
    /** Specular colour. */
    specular: Float32Array;
    /** Point light range. */
    range: number;
    /** The light kind. */
    type: LightType;
}

function readLight(s: Stream, name: string): Light {
    const v = s.i32();
    const trans = readTransformable(s);
    const diffuse = s.floats(4);
    const ambient = s.floats(4);
    const specular = s.floats(4);
    s.f32();
    s.f32();
    const range = s.f32();
    s.pos += 12;
    const type = v >= 1 ? (s.i32() as LightType) : LightType.Point;
    return { className: 'Light', name, trans, diffuse, ambient, specular, range, type };
}

/** Lights and fog for the draws that follow it. */
export interface Environ extends RndObject {
    /** Always `Environ`. */
    className: 'Environ';
    /** Light names. */
    lights: string[];
    /** Ambient colour. */
    ambient: Float32Array;
    /** Distance where fog begins. */
    fogStart: number;
    /** Distance where fog is complete. */
    fogEnd: number;
    /** Fog colour; also the clear colour for arenas. */
    fogColor: Float32Array;
    /** Fog mode; 0 is off, any other value is linear fog. */
    fogMode: number;
}

function readEnviron(s: Stream, name: string): Environ {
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

/** A group node with animatable, transform, and drawable parts. */
export interface View extends RndObject {
    /** Always `View`. */
    className: 'View';
    /** The animatable state, if stored. */
    anim: Animatable | null;
    /** The transform, if stored. */
    trans: Transformable | null;
    /** The drawable state, if stored. */
    draw: Drawable | null;
    /** Amplitude frame range outside which the view hides; an empty range always shows. */
    visibleRange?: Float32Array;
    /** Amplitude view whose anims, transforms, and draws the view shows, or empty for itself. */
    childrenOwner?: string;
}

function readView(s: Stream, name: string): View {
    const v = s.i32();
    const anim = readAnimatable(s);
    const trans = readTransformable(s);
    const draw = readDrawable(s);
    readCollideable(s);
    if (v < 3) {
        s.str();
    }
    return { className: 'View', name, anim, trans, draw };
}

function readMixinView(s: Stream, name: string, mixin: string): View {
    const view: View = { className: 'View', name, anim: null, trans: null, draw: null };
    if (mixin === 'Animatable') {
        view.anim = readAnimatable(s);
    } else if (mixin === 'Transformable') {
        view.trans = readTransformable(s);
    } else if (mixin === 'Drawable') {
        view.draw = readDrawable(s);
    } else {
        readCollideable(s);
    }
    return view;
}

/** A view an arena shows for a range of frames. */
export interface ArenaSection {
    /** The view name. */
    view: string;
    /** The frame at which the section ends. */
    frame: number;
    /** The loop count the section starts on. */
    loop: number;
    /** How many frames before its end the section shows. */
    delta: number;
    /** Whether the view moves by the loop distance each loop. */
    teleport: boolean;
    /** Whether the draw order uses the section's start rather than its end. */
    sortStart: boolean;
}

/** A looping sequence of views along a path. */
export interface Arena extends RndObject {
    /** Always `Arena`. */
    className: 'Arena';
    /** The animatable state. */
    anim: Animatable | null;
    /** The drawable state. */
    draw: Drawable | null;
    /** The transform. */
    trans: Transformable | null;
    /** How far section views move each loop. */
    loopDist: Float32Array;
    /** Frames per loop. */
    loopFrames: number;
    /** The sections. */
    sections: ArenaSection[];
}

function readArena(s: Stream, name: string): Arena {
    const v = s.i32();
    const anim = v > 0 ? readAnimatable(s) : null;
    let draw: Drawable | null = null;
    let trans: Transformable | null = null;
    if (v >= 2) {
        readCollideable(s);
        draw = readDrawable(s);
        trans = readTransformable(s);
    }
    const loopDist = s.floats(3);
    const loopFrames = s.f32();
    const sections: ArenaSection[] = [];
    const n = s.i32();
    for (let i = 0; i < n; i++) {
        const view = s.str();
        const frame = s.f32();
        const loop = s.i32();
        const delta = v >= 1 ? s.f32() : 0;
        const teleport = v >= 3 ? s.bool() : false;
        const sortStart = v >= 4 ? s.bool() : false;
        sections.push({ view, frame, loop, delta, teleport, sortStart });
    }
    return { className: 'Arena', name, anim, draw, trans, loopDist, loopFrames, sections };
}

/** A mesh drawn once per stored transform. */
export interface MultiMesh extends RndObject {
    /** Always `MultiMesh`. */
    className: 'MultiMesh';
    /** The drawable state. */
    draw: Drawable;
    /** The mesh name. */
    mesh: string;
    /** Instance transforms. */
    xfms: Matrix43[];
}

function readMultiMesh(s: Stream, name: string): MultiMesh {
    s.i32();
    const draw = readDrawable(s);
    const mesh = s.str();
    const xfms: Matrix43[] = [];
    const n = s.i32();
    for (let i = 0; i < n; i++) {
        xfms.push(s.matrix43());
    }
    return { className: 'MultiMesh', name, draw, mesh, xfms };
}

/** Spawns copies of a mesh, view or particle that travel along a path. */
export interface Generator extends RndObject {
    /** Always `Generator`. */
    className: 'Generator';
    /** The animatable state. */
    anim: Animatable | null;
    /** The transform spawned copies start from. */
    trans: Transformable | null;
    /** The drawable state. */
    draw: Drawable | null;
    /** The mesh spawned. */
    mesh: string;
    /** The path animation copies follow. */
    path: string;
    /** Whether copies spawn only in front of the birth camera. */
    birthFrontOnly: boolean;
    /** Squared birth distance. */
    birthSquareDist: number;
    /** The camera spawn culling uses. */
    birthCam: string;
    /** Smallest frames between spawns (negative stops spawning). */
    rateGenLow: number;
    /** Largest frames between spawns. */
    rateGenHigh: number;
    /** Smallest copy scale. */
    scaleGenLow: number;
    /** Largest copy scale. */
    scaleGenHigh: number;
    /** Largest random rotation per axis in degrees. */
    pathVarMax: Float32Array;
    /** The view spawned. */
    view: string;
    /** Whether each spawned view animates from its spawn time. */
    animateFromStart: boolean;
    /** Path frame where copies end. */
    pathEndFrame: number;
    /** Path frame where copies start. */
    pathStartFrame: number;
    /** The multi-mesh copies are drawn with. */
    multiMesh: string;
    /** The particle system copies are drawn with. */
    particleSys: string;
}

function readGenerator(s: Stream, name: string): Generator {
    const v = s.i32();
    let anim: Animatable | null = null;
    let trans: Transformable | null = null;
    let draw: Drawable | null = null;
    if (v >= 2) {
        trans = readTransformable(s);
        draw = readDrawable(s);
        anim = readAnimatable(s);
    }
    const mesh = s.str();
    const path = s.str();
    if (v < 7) {
        s.u8();
    }
    let rateGenLow = 0;
    let rateGenHigh = 0;
    let scaleGenLow = 1;
    let scaleGenHigh = 1;
    if (v < 1) {
        rateGenHigh = s.f32();
        scaleGenHigh = s.f32();
    }
    const birthFrontOnly = s.bool();
    let birthSquareDist = s.f32();
    if (v < 3) {
        birthSquareDist *= birthSquareDist;
    }
    const birthCam = s.str();
    let pathVarMax = new Float32Array(3);
    if (v >= 1) {
        rateGenLow = s.f32();
        rateGenHigh = s.f32();
        scaleGenLow = s.f32();
        scaleGenHigh = s.f32();
        pathVarMax = s.floats(3);
    }
    if (v === 3) {
        s.str();
        s.i32();
    }
    const view = v >= 4 ? s.str() : '';
    const animateFromStart = v >= 5 ? s.bool() : false;
    let pathEndFrame = 0;
    let pathStartFrame = 0;
    if (v >= 6) {
        pathEndFrame = s.f32();
        pathStartFrame = s.f32();
    }
    let multiMesh = '';
    let particleSys = '';
    if (v >= 7) {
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

/** A particle emitter. */
export interface ParticleSys extends RndObject {
    /** Always `ParticleSys`. */
    className: 'ParticleSys';
    /** The animatable state; its frame advances the simulation. */
    anim: Animatable | null;
    /** The emitter transform. */
    trans: Transformable | null;
    /** The drawable state. */
    draw: Drawable | null;
    /** Particle lifetime range in frames. */
    life: Float32Array;
    /** Low corner of the spawn box. */
    posLow: Float32Array;
    /** High corner of the spawn box. */
    posHigh: Float32Array;
    /** Speed range. */
    speed: Float32Array;
    /** Emission pitch range in radians. */
    pitch: Float32Array;
    /** Emission yaw range in radians. */
    yaw: Float32Array;
    /** Particles per frame range. */
    emitRate: Float32Array;
    /** Particle size range. */
    size: Float32Array;
    /** Low start colour. */
    startColorLow: Float32Array;
    /** High start colour. */
    startColorHigh: Float32Array;
    /** Low end colour. */
    endColorLow: Float32Array;
    /** High end colour. */
    endColorHigh: Float32Array;
    /** Acceleration per frame. */
    force: Float32Array;
    /** The particle material. */
    mat: string;
    /** Particle primitive: 2 is sprites, the only mode drawn. */
    mode: number;
    /** Pool size. */
    maxParticles: number;
    /** Wobble period range. */
    bubblePeriod: Float32Array;
    /** Wobble size range. */
    bubbleSize: Float32Array;
    /** Whether particles wobble. */
    bubble: boolean;
    /** The particle system whose pool the system shares, or empty for a separate pool. */
    particlesOwner?: string;
}

function readParticleSys(s: Stream, name: string): ParticleSys {
    const v = s.i32();
    let anim: Animatable | null = null;
    let trans: Transformable | null = null;
    let draw: Drawable | null = null;
    if (v >= 1) {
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
    if (v < 2) {
        s.skipArray(24);
    } else {
        s.u8();
        s.pos += 24;
    }
    const force = s.floats(3);
    const mat = s.str();
    const mode = s.i32();
    const maxParticles = s.i32();
    if (v >= 3) {
        s.i32();
    }
    let bubblePeriod = new Float32Array(2);
    let bubbleSize = new Float32Array(2);
    let bubble = false;
    if (v >= 4) {
        bubblePeriod = s.floats(2);
        bubbleSize = s.floats(2);
        bubble = s.bool();
    }
    if (v >= 5) {
        s.u8();
    }
    const particlesOwner = v >= 6 ? s.str() : '';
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

/** An object the tunnel shows at a frame. */
export interface TunnelEvent {
    /** The drawable name. */
    object: string;
    /** The frame. */
    frame: number;
    /** The event identifier. */
    id: number;
    /** A user value. */
    user: number;
}

/** A camera slide that follows the tunnel toward a track. */
export interface TunnelSeeker {
    /** The transformable the seeker places. */
    trans: string;
    /** The track the seeker turns toward. */
    targetRing: number;
    /** The mesh placed on the path. */
    mesh: string;
    /** The current track position, in tracks. */
    lane: number;
    /** Frame offset for the mesh. */
    meshFrameOffset: number;
    /** Frame offset for the transformable. */
    transFrameOffset: number;
    /** Frame offset for the look target. */
    lookFrameOffset: number;
    /** First bar of the highlighted strip. */
    firstSlice: number;
    /** Bars in the highlighted strip. */
    sliceCount: number;
    /** Track of the highlighted strip. */
    ring: number;
    /** Strip material. */
    stripMat: string;
    /** Strip colour. */
    stripColor: Float32Array;
}

/** A material and vertex colour for one generated tunnel mesh. */
export interface TunnelMatRecord {
    /** The material name. */
    mat: string;
    /** The vertex colour. */
    color: Float32Array;
}

/** FreQuency's track tube, generated from these parameters along a path. */
export interface Tunnel extends RndObject {
    /** Always `Tunnel`. */
    className: 'Tunnel';
    /** The drawable state. */
    draw: Drawable;
    /** The animatable state; its frame is the song tick. */
    anim: Animatable;
    /** Radius of the tube. */
    ringRadius: number;
    /** Tracks around the tube. */
    ringCount: number;
    /** Bars of tube present at once. */
    sliceCount: number;
    /** Level of detail steps. */
    lodCount: number;
    /** How far each ridge floor is pulled toward the axis. */
    floorPull: number;
    /** Width of each ridge as a fraction of a track. */
    laneEdgeGap: number;
    /** How far the ridge walls lean toward the floor. */
    floorEdgeWeight: number;
    /** How much track panels shrink at bar ends, per detail step. */
    cellEdgeBlendPerStep: number;
    /** The path animation the tube follows. */
    path: string;
    /** Frames to move one track. */
    laneChangeFrames: number;
    /** Distance thresholds in frames for each detail level. */
    lodScreenSizes: Float32Array;
    /** Objects shown at frames. */
    events: TunnelEvent[];
    /** Camera slides. */
    seekers: TunnelSeeker[];
    /** First bar of the visible window. */
    windowStartSlice: number;
    /** Bars at the far end not drawn. */
    culledFarSlices: number;
    /** Material and colour per track panel mesh. */
    cellMats: TunnelMatRecord[];
    /** Material and colour per ridge mesh. */
    sliceMats: TunnelMatRecord[];
}

function readTunnel(s: Stream, name: string): Tunnel {
    const v = s.i32();
    if (v < 37) {
        throw new Error(`Tunnel ${name}: version ${v} not supported`);
    }
    const draw = readDrawable(s);
    const anim = readAnimatable(s);
    const ringRadius = s.f32();
    const ringCount = s.i32();
    const sliceCount = s.i32();
    const lodCount = s.i32();
    const floorPull = s.f32();
    const laneEdgeGap = s.f32();
    const floorEdgeWeight = s.f32();
    const cellEdgeBlendPerStep = s.f32();
    const path = s.str();
    const laneChangeFrames = s.f32();
    const lodScreenSizes = s.floats(s.i32());
    const events: TunnelEvent[] = [];
    const eventCount = s.i32();
    for (let i = 0; i < eventCount; i++) {
        events.push({ object: s.str(), frame: s.f32(), id: s.i32(), user: s.i32() });
    }
    const seekers: TunnelSeeker[] = [];
    const seekerCount = s.i32();
    for (let i = 0; i < seekerCount; i++) {
        const trans = s.str();
        const targetRing = s.i32();
        const mesh = s.str();
        s.u8();
        const lane = s.f32();
        const meshFrameOffset = s.f32();
        const transFrameOffset = s.f32();
        const lookFrameOffset = s.f32();
        const firstSlice = s.i32();
        const sliceCount = s.i32();
        const ring = s.i32();
        const stripMat = s.str();
        const stripColor = s.floats(4);
        seekers.push({
            trans,
            targetRing,
            mesh,
            lane,
            meshFrameOffset,
            transFrameOffset,
            lookFrameOffset,
            firstSlice,
            sliceCount,
            ring,
            stripMat,
            stripColor,
        });
    }
    const windowStartSlice = s.i32();
    const culledFarSlices = s.i32();
    const matRecords = (): TunnelMatRecord[] => {
        const out: TunnelMatRecord[] = [];
        const n = s.i32();
        for (let i = 0; i < n; i++) {
            out.push({ mat: s.str(), color: s.floats(4) });
        }
        return out;
    };
    const cellMats = matRecords();
    const sliceMats = matRecords();
    return {
        className: 'Tunnel',
        name,
        draw,
        anim,
        ringRadius,
        ringCount,
        sliceCount,
        lodCount,
        floorPull,
        laneEdgeGap,
        floorEdgeWeight,
        cellEdgeBlendPerStep,
        path,
        laneChangeFrames,
        lodScreenSizes,
        events,
        seekers,
        windowStartSlice,
        culledFarSlices,
        cellMats,
        sliceMats,
    };
}

/** Font kinds. */
export const enum FontType {
    /** The default font. */
    Default = 0,
    /** A built-in font. */
    Builtin = 1,
    /** A texture atlas font. */
    Material = 2,
}

/** The characters of an atlas font that does not list characters. */
export const defaultFontChars =
    ' !"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`' +
    'abcdefghijklmnopqrstuvwxyz{|}~';

/** A texture atlas font. */
export interface Font extends RndObject {
    /** Always `Font`. */
    className: 'Font';
    /** The font kind. */
    type: FontType;
    /** The material whose first stage has the atlas texture. */
    mat: string;
    /** Atlas rows. */
    rows: number;
    /** Atlas columns. */
    cols: number;
    /** Glyph height in world units. */
    size: number;
    /** Extra space after each glyph. */
    space: number;
    /** The characters in atlas order. */
    chars: string;
}

function readFont(s: Stream, name: string): Font {
    const v = s.i32();
    const type = s.i32() as FontType;
    s.i32();
    s.i32();
    s.u8();
    s.i32();
    s.str();
    let mat = '';
    let rows = 1;
    let cols = 1;
    let size = 0;
    let space = 0;
    if (v > 0) {
        mat = s.str();
        if (v < 2) {
            rows = s.i32();
            cols = s.i32();
        } else {
            rows = s.f32();
            cols = s.f32();
        }
        size = s.f32();
        space = s.f32();
    } else {
        const n = s.i32();
        for (let i = 0; i < n; i++) {
            s.u8();
            s.str();
            s.pos += 8;
        }
    }
    const chars = v >= 2 ? s.str() : defaultFontChars;
    return { className: 'Font', name, type, mat, rows, cols, size, space, chars };
}

/** Text alignment flags. */
export const enum TextAlign {
    /** Lines start at the origin. */
    Left = 0x01,
    /** Lines are centred on the origin. */
    Center = 0x02,
    /** Lines end at the origin. */
    Right = 0x04,
    /** The first line is at the origin. */
    Top = 0x10,
    /** The block is centred on the origin. */
    Middle = 0x20,
    /** The last line is at the origin. */
    Bottom = 0x40,
}
const legacyTextAlign = [
    TextAlign.Top | TextAlign.Left,
    TextAlign.Top | TextAlign.Center,
    TextAlign.Top | TextAlign.Right,
    TextAlign.Bottom | TextAlign.Left,
    TextAlign.Bottom | TextAlign.Center,
    TextAlign.Bottom | TextAlign.Right,
];
const legacyTextYScale = 0.75;
const defaultWrapWidth = 1000;

/** A text label drawn with an atlas font. */
export interface Text extends RndObject {
    /** Always `Text`. */
    className: 'Text';
    /** The drawable state. */
    draw: Drawable;
    /** The transform. */
    trans: Transformable;
    /** The font name. */
    font: string;
    /** Alignment flags. */
    align: number;
    /** The text, with newlines between lines. */
    text: string;
    /** Glyph colour. */
    color: Float32Array;
    /** Whether lines wrap. */
    wordWrap: boolean;
    /** Wrap width. */
    wrapWidth: number;
    /** Whether glyphs are depth tested. */
    zTest: boolean;
}

function readText(s: Stream, name: string): Text {
    const v = s.i32();
    const draw = readDrawable(s);
    readCollideable(s);
    const trans: Transformable =
        v >= 2
            ? readTransformable(s)
            : {
                  local: Float32Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0),
                  world: Float32Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0),
                  children: [],
                  billboard: Billboard.None,
                  origin: new Float32Array(3),
              };
    const font = s.str();
    const align = v < 3 ? (legacyTextAlign[s.i32()] ?? legacyTextAlign[0]) : s.i32();
    if (v < 2) {
        trans.local[9] = s.f32();
        trans.local[11] = -s.f32() * legacyTextYScale;
    }
    const text = s.str();
    const color = v > 0 ? s.floats(4) : Float32Array.of(1, 1, 1, 1);
    let wordWrap = false;
    let wrapWidth = defaultWrapWidth;
    if (v >= 4) {
        wordWrap = s.bool();
        wrapWidth = s.f32();
    }
    if (v === 5) {
        s.str();
    }
    const zTest = v >= 5 ? s.bool() : false;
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

/** An animation of a particle system's start and end colour ranges and emission rate. */
export interface ParticleSysAnim extends RndObject {
    /** Always `ParticleSysAnim`. */
    className: 'ParticleSysAnim';
    /** The animatable state. */
    anim: Animatable;
    /** The animated particle system. */
    particleSys: string;
    /** Keys for the low end of the start colour range; the range retains its width. */
    startColorKeys: Key<Float32Array>[];
    /** Keys for the low end of the end colour range; the range retains its width. */
    endColorKeys: Key<Float32Array>[];
    /** Keys for the low end of the emission rate, in particles per frame. */
    emitRateKeys: Key<number>[];
    /** The animation whose keys are used. */
    framesOwner: string;
    /** The ratio of the high to the low emission rate, used while the low rate is 0. */
    emitRateRatio: number;
}

/** A motion trail that redraws a mesh or text at its recent world transforms. */
export interface Blur extends RndObject {
    /** Always `Blur`. */
    className: 'Blur';
    /** The drawable state. */
    draw: Drawable;
    /** The mesh subject. */
    mesh: string;
    /** The most transforms recorded. */
    length: number;
    /** Draws between recorded transforms. */
    rate: number;
    /** The share of the material alpha the newest copy starts at. */
    falloff: number;
    /** The text subject, drawn in place of the mesh when set. */
    text: string;
}

/** One point of a ribbon line. */
export interface LinePoint {
    /** The position in the line's space. */
    pos: Float32Array;
    /** The colour. */
    color: Float32Array;
}

/** A camera-facing ribbon through points (FreQuency `String`, Amplitude `Line`). */
export interface Line extends RndObject {
    /** Always `Line`. */
    className: 'Line';
    /** The drawable state. */
    draw: Drawable;
    /** The transform. */
    trans: Transformable;
    /** The material name. */
    mat: string;
    /** The points. */
    points: LinePoint[];
    /** Half the ribbon width, in camera-space units. */
    width: number;
    /** The turn in radians beyond which the ribbon folds over. */
    foldAngle: number;
    /** Whether the ends have caps. */
    hasCaps: boolean;
    /** Whether the points form separate two-point segments. */
    linePairs: boolean;
}

const defaultLineFoldAngle = Math.PI / 2;

function readBlur(s: Stream, name: string): Blur {
    const v = s.i32();
    const draw = readDrawable(s);
    const mesh = s.str();
    const length = s.i32();
    const rate = s.i32();
    const falloff = v >= 1 ? s.f32() : 1;
    const text = v >= 2 ? s.str() : '';
    return { className: 'Blur', name, draw, mesh, length, rate, falloff, text };
}

function readString(s: Stream, name: string): Line {
    const v = s.i32();
    const draw = readDrawable(s);
    readCollideable(s);
    const trans = readTransformable(s);
    const mat = s.str();
    const points: LinePoint[] = [];
    const n = s.i32();
    for (let i = 0; i < n; i++) {
        points.push({ pos: s.floats(3), color: s.floats(4) });
    }
    const width = s.f32();
    let foldAngle = defaultLineFoldAngle;
    let hasCaps = true;
    let linePairs = false;
    if (v >= 1) {
        foldAngle = s.f32();
        hasCaps = s.bool();
    }
    if (v >= 2) {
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

/** Every object kind the renderer reads. */
export type AnyObject =
    | Mesh
    | Mat
    | Tex
    | Movie
    | TransAnim
    | MatAnim
    | MeshAnim
    | LightAnim
    | Cam
    | Light
    | Environ
    | View
    | Arena
    | MultiMesh
    | Generator
    | ParticleSys
    | Tunnel
    | Font
    | Text
    | ParticleSysAnim
    | Blur
    | Line;

type Reader = (s: Stream, name: string) => AnyObject;

const readers: { [className: string]: Reader } = {
    Mesh: readMesh,
    Mat: readMat,
    Tex: readTex,
    Movie: readMovie,
    TransAnim: readTransAnim,
    MatAnim: readMatAnim,
    MeshAnim: readMeshAnim,
    LightAnim: readLightAnim,
    Cam: readCam,
    Light: readLight,
    Environ: readEnviron,
    View: readView,
    Arena: readArena,
    MultiMesh: readMultiMesh,
    Generator: readGenerator,
    ParticleSys: readParticleSys,
    Tunnel: readTunnel,
    Font: readFont,
    Text: readText,
    Blur: readBlur,
    String: readString,
};

const mixinClasses = new Set(['Animatable', 'Drawable', 'Collideable', 'Transformable']);

const legacyClassNames: { [k: string]: [number, string] } = {
    AnimObject: [3, 'Animatable'],
    DrawObject: [3, 'Drawable'],
    CollideObject: [3, 'Collideable'],
    TransObject: [3, 'Transformable'],
    DrawRect: [4, 'Sprite'],
    TexMovie: [5, 'Movie'],
    MeshGenerator: [6, 'Generator'],
};

const recordMarker = 0xdeaddead;

/** The game a scene comes from. */
export type Engine = 'frequency' | 'amplitude';

/**
 * The registry of loaded objects. Names are shared across every file loaded into it, in load order.
 */
export class Manager {
    /** The game whose rules the loaded objects follow. */
    public readonly engine: Engine = 'frequency';
    /** Objects by name. */
    public objects = new Map<string, AnyObject>();
    /**
     * The directory each object's file was loaded from; bitmap and movie paths are relative to it.
     */
    public loadDirs = new Map<string, string>();
    private mergeFlags = new Map<string, boolean>();
    /** Objects in load order. */
    public order: AnyObject[] = [];
    /** Records a reader did not end exactly at the record marker. */
    public inexact: string[] = [];

    /**
     * Finds a loaded object by name and class.
     *
     * @template T Object type the class identifies.
     * @param name Object name.
     * @param className Class the object must have.
     * @returns The object, or `null` when the name is absent or its class differs.
     */
    public find<T extends AnyObject>(name: string, className: T['className']): T | null {
        const o = this.objects.get(name);
        return o !== undefined && o.className === className ? (o as T) : null;
    }

    /**
     * Reads a FreQuency Rnd file, applying the merge rules for names already loaded.
     *
     * @param buffer Contents of the Rnd file.
     * @param loadDir Directory the file came from, recorded for each object read.
     * @returns The objects this file loaded, in file order.
     */
    public read(buffer: ArrayBufferSlice, loadDir = ''): AnyObject[] {
        const s = new Stream(buffer);
        const version = s.i32();
        const count = s.i32();
        const entries: { className: string; name: string; merge: boolean }[] = [];
        for (let i = 0; i < count; i++) {
            let className = s.str();
            const name = s.str();
            const legacy = legacyClassNames[className];
            if (legacy !== undefined && version < legacy[0]) {
                className = legacy[1];
            }
            const merge = version >= 1 ? s.bool() : true;
            entries.push({ className, name, merge });
        }
        const loaded: AnyObject[] = [];
        for (const e of entries) {
            const start = s.pos;
            const existing = this.objects.get(e.name);
            const reader = readers[e.className];
            const merge = existing === undefined || (this.mergeFlags.get(e.name) ?? true);
            let read = false;
            if (merge) {
                this.mergeFlags.set(e.name, e.merge);
                let obj: AnyObject | null = null;
                if (
                    existing !== undefined &&
                    existing.className === 'View' &&
                    mixinClasses.has(e.className)
                ) {
                    const part = readMixinView(s, e.name, e.className);
                    obj = {
                        ...existing,
                        anim: part.anim ?? existing.anim,
                        trans: part.trans ?? existing.trans,
                        draw: part.draw ?? existing.draw,
                    };
                } else if (reader !== undefined) {
                    obj = reader(s, e.name);
                } else if (mixinClasses.has(e.className)) {
                    obj = readMixinView(s, e.name, e.className);
                }
                read = obj !== null;
                if (obj !== null) {
                    this.objects.set(e.name, obj);
                    this.loadDirs.set(e.name, loadDir);
                    this.order.push(obj);
                    loaded.push(obj);
                }
            }
            if (version >= 2) {
                const end = skipPastRecordMarker(s, start);
                if (read && end - 4 !== s.pos) {
                    this.inexact.push(`${e.className} ${e.name}`);
                }
                s.pos = end;
            }
        }
        return loaded;
    }
}

function skipPastRecordMarker(s: Stream, from: number): number {
    const view = s.buffer.createDataView();
    for (let p = Math.max(from, s.pos); p + 4 <= view.byteLength; p++) {
        if (view.getUint32(p, true) === recordMarker) {
            return p + 4;
        }
    }
    return view.byteLength;
}

/**
 * Maps a source path to its generated file. That is, `dir/name.ext` becomes
 * `dir/gen/name_ext.<ext>` in lower case.
 *
 * @param path Source path, with forward or back slashes.
 * @param ext Extension of the generated file, without a dot.
 * @returns The lower-case generated path with forward slashes.
 */
export function generatedName(path: string, ext: string): string {
    const norm = path.replace(/\\/g, '/').toLowerCase();
    const slash = norm.lastIndexOf('/');
    const dir = slash >= 0 ? norm.slice(0, slash + 1) : '';
    const base = norm.slice(slash + 1);
    const dot = base.lastIndexOf('.');
    const stem = dot >= 0 ? `${base.slice(0, dot)}_${base.slice(dot + 1)}` : base;
    return `${dir}gen/${stem}.${ext}`;
}

/** Decoded pixels. */
export interface Bitmap {
    /** Width in pixels. */
    width: number;
    /** Height in pixels. */
    height: number;
    /** RGBA8 pixels, top row first. */
    rgba: Uint8Array;
}

/** ABitmap pixel formats. */
export const enum AbmFormat {
    /** 4-bit palette indices. */
    Indexed4 = 0,
    /** 8-bit palette indices. */
    Indexed8 = 1,
    /** 16-bit colour. */
    Rgb16 = 2,
    /** 24-bit colour. */
    Rgb24 = 3,
    /** 32-bit colour with alpha. */
    Rgba32 = 4,
    /** Run-length encoded 8-bit palette indices. */
    Rle8 = 5,
}

function unpackRle8(data: Uint8Array, pos: number, width: number, height: number): Uint8Array {
    const out = new Uint8Array(width * height);
    let o = 0;
    while (data[pos] !== 0 && o < out.length) {
        let cols = width;
        while (cols > 0) {
            const ctl = data[pos++];
            const n = ctl & 0x7f;
            cols -= n;
            if (ctl & 0x80) {
                out.set(data.subarray(pos, pos + n), o);
                pos += n;
            } else {
                out.fill(data[pos++], o, o + n);
            }
            o += n;
        }
    }
    return out;
}

function processPalette(palette: Uint8Array, flags: number): void {
    if (flags & (TexFlags.PaletteAlpha | TexFlags.PaletteAlphaWhite)) {
        for (let i = 0; i < 256; i++) {
            palette[i * 4 + 3] = palette[i * 4 + 0];
            if (flags & TexFlags.PaletteAlphaWhite) {
                palette.fill(255, i * 4, i * 4 + 3);
            }
        }
    }
    if (flags & (TexFlags.KeyWhite | TexFlags.KeyBlack)) {
        const key = flags & TexFlags.KeyWhite ? 255 : 0;
        let keyed = -1;
        for (let i = 0; i < 256; i++) {
            const o = i * 4;
            if (
                keyed < 0 &&
                palette[o] === key &&
                palette[o + 1] === key &&
                palette[o + 2] === key
            ) {
                keyed = i;
            }
            palette[o + 3] = 0xff;
        }
        if (keyed >= 0) {
            palette[keyed * 4 + 3] = 0;
        }
    }
}

/**
 * Decodes an ABitmap file.
 *
 * @param buffer Contents of the ABitmap file.
 * @param flags Texture load flags that adjust palette alpha and colour keying.
 * @returns RGBA pixels with alpha from 0 to 255.
 */
export function decodeAbm(buffer: ArrayBufferSlice, flags = 0): Bitmap {
    const data = buffer.createTypedArray(Uint8Array);
    const view = buffer.createDataView();
    const format = view.getUint8(5) & 0x0f;
    const width = view.getInt16(6, true);
    const height = view.getInt16(8, true);
    const bytesPerRow = view.getInt16(10, true);
    let pos = 0x18;
    const rgba = new Uint8Array(width * height * 4);
    if (
        format === AbmFormat.Indexed4 ||
        format === AbmFormat.Indexed8 ||
        format === AbmFormat.Rle8
    ) {
        const palette = data.slice(pos, pos + 1024);
        pos += 0x408;
        processPalette(palette, flags);
        let indices: Uint8Array;
        if (format === AbmFormat.Rle8) {
            indices = unpackRle8(data, pos, width, height);
        } else {
            indices = new Uint8Array(width * height);
            for (let y = 0; y < height; y++) {
                for (let x = 0; x < width; x++) {
                    if (format === AbmFormat.Indexed8) {
                        indices[y * width + x] = data[pos + y * bytesPerRow + x];
                    } else {
                        const b = data[pos + y * bytesPerRow + (x >> 1)];
                        indices[y * width + x] = x & 1 ? b >> 4 : b & 0x0f;
                    }
                }
            }
        }
        for (let i = 0; i < indices.length; i++) {
            rgba.set(palette.subarray(indices[i] * 4, indices[i] * 4 + 4), i * 4);
        }
    } else if (format === AbmFormat.Rgba32) {
        for (let y = 0; y < height; y++) {
            rgba.set(
                data.subarray(pos + y * bytesPerRow, pos + y * bytesPerRow + width * 4),
                y * width * 4,
            );
        }
    } else if (format === AbmFormat.Rgb24) {
        for (let i = 0; i < width * height; i++) {
            const y = Math.floor(i / width);
            const x = i % width;
            const o = pos + y * bytesPerRow + x * 3;
            rgba[i * 4 + 0] = data[o];
            rgba[i * 4 + 1] = data[o + 1];
            rgba[i * 4 + 2] = data[o + 2];
            rgba[i * 4 + 3] = 255;
        }
    } else {
        throw new Error(`ABitmap format ${format} not supported`);
    }
    return { width, height, rgba };
}
