import { mat4, quat, vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';

/**
 * Subtracts the model translation and projects a point onto the model axes.
 * @param dst Vector to overwrite with local coordinates.
 * @param point World-space point.
 * @param model Model-to-world transform.
 */
export function worldToPartSpace(dst: vec3, point: vec3, model: mat4): void {
    const x = Math.fround(point[0] - model[12]),
        y = Math.fround(point[1] - model[13]),
        z = Math.fround(point[2] - model[14]);
    vec3.set(
        dst,
        x * model[0] + y * model[1] + z * model[2],
        x * model[4] + y * model[5] + z * model[6],
        x * model[8] + y * model[9] + z * model[10],
    );
}

/** Surface appearance of a SIX mesh. */
export interface SixMaterial {
    /** Lowercase surface texture filename. */
    texture: string;
    /** Material flags for lighting, transparency and reflections. */
    flags: number;
    /** Diffuse RGB coefficients, also used as lamp color for light-emitting parts. */
    diffuse: vec3;
    /** Whether the material renders at full brightness. */
    unlit: boolean;
    /** Optional animation of texture coordinates. */
    anim?: SixMatAnim;
}

/** Geometry and placement of one node in a SIX part hierarchy. */
export interface SixPart {
    /** Part identifier from the model. */
    name: string;
    /** Parent part index, or -1 for a root. */
    parent: number;
    /** Optional local transform track for the selected clip. */
    animation?: PartAnimation;
    /** Next part with the same parent, or -1 at the end of the sibling list. */
    nextSibling: number;
    /** First child part index, or -1 for a leaf. */
    firstChild: number;
    /** Local 4 by 4 transform relative to the parent. */
    transform: Float32Array;
    /** XYZ normals in part coordinates, indexed by vertex. */
    normals: Float32Array;
    /** XYZ positions in part coordinates. */
    vertices: Float32Array;
    /** UV pairs in triangle corner order. */
    uvs: Float32Array;
    /** RGB bytes in triangle corner order, or an empty array without vertex colors. */
    colors: Uint8Array;
    /** Three position indices per triangle. */
    indices: Uint32Array;
    /** Material index for each triangle. */
    faceMaterial: Uint16Array;
}

/** Decoded SIX model with its part hierarchy and shared materials. */
export interface SixMesh {
    /** Format version from the model header. */
    version: number;
    /** Materials indexed by each part's face material table. */
    materials: SixMaterial[];
    /** Nodes in the order used by hierarchy indices. */
    parts: SixPart[];
}

/** Reads little-endian mesh fields in sequence. */
class Cursor {
    /** Byte position of the next field. */
    public p = 0;
    private view: DataView;
    /**
     * Starts reading at the first byte of a mesh.
     * @param u8 Source bytes.
     */
    constructor(private u8: Uint8Array) {
        this.view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    }
    /**
     * Reports the size of the input.
     * @returns Total byte count, independent of cursor position.
     */
    public get length(): number {
        return this.u8.length;
    }
    /**
     * Reads a little-endian unsigned integer and advances two bytes.
     * @returns Decoded 16-bit value.
     */
    public u16(): number {
        const v = this.view.getUint16(this.p, true);
        this.p += 2;
        return v;
    }
    /**
     * Reads a little-endian unsigned integer and advances four bytes.
     * @returns Decoded 32-bit value.
     */
    public u32(): number {
        const v = this.view.getUint32(this.p, true);
        this.p += 4;
        return v;
    }
    /**
     * Reads a little-endian floating-point number and advances four bytes.
     * @returns Decoded single-precision value.
     */
    public f32(): number {
        const v = this.view.getFloat32(this.p, true);
        this.p += 4;
        return v;
    }
    /**
     * Advances the cursor and returns a view into the source.
     * @param n Number of bytes to consume.
     * @returns View of the requested range, truncated at the end of the source.
     */
    public bytes(n: number): Uint8Array {
        const start = this.p;
        this.p += n;
        return this.u8.subarray(start, this.p);
    }
    /**
     * Advances without reading.
     * @param n Number of bytes to skip.
     */
    public skip(n: number): void {
        this.p += n;
    }
    /**
     * Reads a zero-terminated byte string and advances past the terminator.
     * @returns String without the terminator.
     */
    public cstr(): string {
        let s = '';
        while (this.p < this.u8.length && this.u8[this.p] !== 0) {
            s += String.fromCharCode(this.u8[this.p]);
            this.p++;
        }
        this.p++;
        return s;
    }
}

/** Texture coordinate transform at one instant of a material animation. */
export interface UVKeyframe {
    /** Playback time of the key in seconds. */
    time: number;
    /** Horizontal offset in texture coordinates. */
    uOff: number;
    /** Vertical offset in texture coordinates. */
    vOff: number;
    /** Multiplier for horizontal texture coordinates. */
    uScale: number;
    /** Multiplier for vertical texture coordinates. */
    vScale: number;
}
/** Keyframes for a looping material texture transform. */
export interface SixMatAnim {
    /** UV transforms in playback order, interpolated between adjacent keys. */
    keyframes: UVKeyframe[];
}

function parseMatAnim(c: Cursor): SixMatAnim {
    c.u32();
    c.f32();
    c.f32();
    const nkf = c.u16();
    const keyframes: UVKeyframe[] = [];
    for (let k = 0; k < nkf; k++) {
        const time = c.f32();
        keyframes.push({ time, uOff: c.f32(), vOff: c.f32(), uScale: c.f32(), vScale: c.f32() });
    }
    return { keyframes };
}

/** Local rotation, scale and translation tracks for one part. */
interface PartAnimation {
    /** Clip start time in seconds. */
    start: number;
    /** Clip end time in seconds. */
    end: number;
    /** Rotation keys, each with a time and four quaternion components. */
    rotation: Float32Array;
    /** Scale keys, each with a time and three axis multipliers. */
    scale: Float32Array;
    /** Translation keys, each with a time and three local position components. */
    translation: Float32Array;
}

function readPartAnimation(c: Cursor, keep: boolean): PartAnimation | undefined {
    const start = c.f32(),
        end = c.f32();
    const cA = c.u16(),
        cB = c.u16(),
        cC = c.u16();
    if (cA !== 0 && cB !== 0 && cC !== 0) {
        if (keep) {
            const read = (size: number): Float32Array =>
                Float32Array.from({ length: size }, () => c.f32());
            return {
                start,
                end,
                rotation: read(cA * 5),
                scale: read(cB * 4),
                translation: read(cC * 4),
            };
        }
        c.skip(cA * 20 + cB * 16 + cC * 16);
    }
    return undefined;
}

function skipSkin(c: Cursor, nSkin: number): void {
    for (let i = 0; i < nSkin; i++) {
        c.skip(4);
        const cnt = c.u16();
        c.skip(cnt * 2);
    }
}

/**
 * Decodes mesh geometry, materials and the part hierarchy.
 * @param buf SIX model bytes.
 * @param clip Optional zero-based animation clip index.
 * @returns Mesh and selected animation data, or `undefined` for an unsupported version.
 */
export function parseSixMesh(buf: ArrayBufferSlice, clip?: number): SixMesh | undefined {
    const c = new Cursor(buf.createTypedArray(Uint8Array));
    const version = c.u32();
    if (version < 3 || version > 9) {
        return undefined;
    }
    const materialCount = c.u32();
    const partCount = c.u32();
    if (version >= 5) {
        c.u32();
    }

    const materials: SixMaterial[] = [];
    for (let i = 0; i < materialCount; i++) {
        c.skip(12);
        const diffuse = vec3.fromValues(c.f32(), c.f32(), c.f32());
        c.skip(version < 6 ? 16 : 20);
        const texture = c.cstr().toLowerCase();
        const flags = c.u32();
        let anim: SixMatAnim | undefined;
        if (version >= 4) {
            const trackCount = c.u32();
            for (let e = 0; e < trackCount; e++) {
                const track = parseMatAnim(c);
                if (anim === undefined && track.keyframes.length >= 2) {
                    anim = track;
                }
            }
        }
        const unlit = (flags & 0x900) === 0x100 && texture !== 'vp_wndsh.tga';
        if (flags & 0x80000) {
            vec3.set(diffuse, 1, 1, 1);
        }
        materials.push({ texture, flags, diffuse, unlit, anim });
    }

    const parts: SixPart[] = [];
    for (let i = 0; i < partCount; i++) {
        const name = c.cstr();
        const parent = c.u16();
        const nextSiblingRaw = c.u16();
        const firstChildRaw = c.u16();
        const transform = new Float32Array(16);
        for (let m = 0; m < 16; m++) {
            transform[m] = c.f32();
        }
        const nVert = c.u16();
        const nNormal = c.u16();
        const nUv = c.u16();
        const nColor = version > 8 ? c.u16() : 0;
        const nFace = c.u16();
        const nSkin = version > 7 ? c.u16() : 0;
        const nMatIdx = c.u16();

        const vertices = new Float32Array(nVert * 3);
        for (let v = 0; v < nVert * 3; v++) {
            vertices[v] = c.f32();
        }
        const normals = new Float32Array(nNormal * 3);
        for (let n = 0; n < normals.length; n++) {
            normals[n] = c.f32();
        }
        const uvs = new Float32Array(nUv * 2);
        for (let u = 0; u < nUv * 2; u++) {
            uvs[u] = c.f32();
        }
        const colors = c.bytes(nColor * 3);
        const indices = new Uint32Array(nFace * 3);
        const faceMaterial = new Uint16Array(nFace);
        for (let f = 0; f < nFace; f++) {
            faceMaterial[f] = c.u16();
            indices[f * 3 + 0] = c.u16();
            indices[f * 3 + 1] = c.u16();
            indices[f * 3 + 2] = c.u16();
        }
        if (nSkin !== 0) {
            skipSkin(c, nSkin);
        }
        let animation: PartAnimation | undefined;
        for (let mi = 0; mi < nMatIdx; mi++) {
            const track = readPartAnimation(c, mi === clip);
            if (track !== undefined) {
                animation = track;
            }
        }

        const toIdx = (raw: number): number => (raw === 0xffff || raw >= partCount ? -1 : raw);
        parts.push({
            name,
            parent: toIdx(parent),
            animation,
            nextSibling: toIdx(nextSiblingRaw),
            firstChild: toIdx(firstChildRaw),
            transform,
            vertices,
            normals,
            uvs,
            colors,
            indices,
            faceMaterial,
        });
    }

    return { version, materials, parts };
}

/** Samples hierarchical part transforms for animated meshes. */
export class SixPose {
    /**
     * Model-space transforms indexed by part. Call `sample` to update the selected parts and their
     * ancestors.
     */
    public readonly matrices: mat4[];
    private order: number[] = [];
    private time = NaN;
    private duration = 0;
    private rotation = quat.create();
    private translation = vec3.create();
    private scale = vec3.create();

    /**
     * Selects geometry parts and their ancestors for pose sampling.
     * @param parts Model parts in hierarchy index order.
     * @param geometry Indices of parts with drawable geometry.
     */
    constructor(
        private parts: SixPart[],
        geometry: number[],
    ) {
        this.matrices = parts.map(() => mat4.create());
        const visited = new Set<number>();
        const include = (i: number): void => {
            if (i < 0 || visited.has(i)) {
                return;
            }
            visited.add(i);
            const part = parts[i];
            include(part.parent);
            this.order.push(i);
            if (part.animation) {
                this.duration = Math.max(this.duration, part.animation.end);
            }
        };
        geometry.forEach(include);
    }

    /**
     * Updates model-space matrices for the selected parts and their ancestors.
     * @param seconds Playback time in seconds. Animation repeats after the clip duration.
     */
    public sample(seconds: number): void {
        const time = this.duration > 0 ? seconds % this.duration : 0;
        if (time === this.time) {
            return;
        }
        this.time = time;
        for (const i of this.order) {
            const part = this.parts[i],
                track = part.animation,
                m = this.matrices[i];
            if (track !== undefined) {
                sampleJointKeys(this.rotation, track.rotation, time, 5);
                quat.conjugate(this.rotation, this.rotation);
                sampleJointKeys(this.translation, track.translation, time, 4);
                sampleJointKeys(this.scale, track.scale, time, 4);
                mat4.fromRotationTranslationScale(m, this.rotation, this.translation, this.scale);
            } else {
                mat4.copy(m, part.transform);
            }
            if (part.parent >= 0) {
                mat4.mul(m, this.matrices[part.parent], m);
            }
        }
    }
}

function sampleJointKeys(out: quat | vec3, keys: Float32Array, time: number, stride: number): void {
    let a = 0;
    while (a + stride < keys.length && keys[a + stride] <= time) {
        a += stride;
    }
    const first = keys.subarray(a + 1, a + stride);
    const b = a + stride;
    if (b === keys.length || time <= keys[a]) {
        for (let k = 0; k < stride - 1; k++) {
            out[k] = first[k];
        }
        return;
    }
    const fraction = (time - keys[a]) / (keys[b] - keys[a]);
    const next = keys.subarray(b + 1, b + stride);
    if (stride === 5) {
        quat.slerp(out as quat, first, next, fraction);
    } else {
        vec3.lerp(out as vec3, first, next, fraction);
    }
}

const NONE = 0xffff;
const NONVISUAL = ['H_COLL', 'H_BOX', 'H_POL', 'H_DEAD', 'H_DAMAGE', 'H_POV', 'H_SHAD'];

function isNonVisual(name: string): boolean {
    const u = name.toUpperCase();
    return NONVISUAL.some((p) => u.startsWith(p));
}

function siblingOf(p: SixPart): number {
    return p.nextSibling < 0 ? NONE : p.nextSibling;
}
function childOf(p: SixPart): number {
    return p.firstChild < 0 ? NONE : p.firstChild;
}

interface SelectedPart {
    idx: number;
    xform: Float32Array;
}

const IDENTITY4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function mul4(a: Float32Array, b: Float32Array): Float32Array {
    const r = new Float32Array(16);
    for (let i = 0; i < 4; i++) {
        for (let j = 0; j < 4; j++) {
            let s = 0;
            for (let k = 0; k < 4; k++) {
                s += a[i * 4 + k] * b[k * 4 + j];
            }
            r[i * 4 + j] = s;
        }
    }
    return r;
}

function subtreeGeometry(
    parts: SixPart[],
    root: number,
    parentXform: Float32Array,
    out: SelectedPart[],
): void {
    const walk = (i: number, parentX: Float32Array, followSiblings: boolean): void => {
        while (i !== NONE && i < parts.length) {
            const part = parts[i];
            if (!isNonVisual(part.name)) {
                const xform = mul4(part.transform, parentX);
                if (part.indices.length > 0) {
                    out.push({ idx: i, xform });
                }
                walk(childOf(part), xform, true);
            }
            i = followSiblings ? siblingOf(part) : NONE;
        }
    };
    walk(root, parentXform, false);
}

function selectGeometryParts(mesh: SixMesh): SelectedPart[] {
    const parts = mesh.parts;
    const byName = new Map<string, number>();
    for (let i = 0; i < parts.length; i++) {
        const k = parts[i].name.toUpperCase();
        if (!byName.has(k)) {
            byName.set(k, i);
        }
    }
    const out: SelectedPart[] = [];
    if (byName.has('H_LOD1')) {
        subtreeGeometry(parts, byName.get('H_LOD1')!, IDENTITY4, out);
    } else if (byName.has('H_LODS')) {
        const c = childOf(parts[byName.get('H_LODS')!]);
        if (c !== NONE) {
            subtreeGeometry(parts, c, IDENTITY4, out);
        }
    } else {
        subtreeGeometry(parts, 0, IDENTITY4, out);
    }
    if (out.length === 0) {
        for (let i = 0; i < parts.length; i++) {
            if (parts[i].indices.length > 0) {
                out.push({ idx: i, xform: parts[i].transform });
            }
        }
    }
    return out;
}

/**
 * Locates wheel attachment points in a chassis hierarchy.
 * @param mesh Parsed chassis mesh.
 * @returns Mount positions in chassis coordinates, or an empty array without mounts.
 */
export function extractWheelMounts(mesh: SixMesh): [number, number, number][] {
    const parts = mesh.parts;
    let hwheels = -1;
    for (let i = 0; i < parts.length; i++) {
        if (parts[i].name.toUpperCase() === 'H_WHEELS') {
            hwheels = i;
            break;
        }
    }
    if (hwheels < 0) {
        return [];
    }
    const out: [number, number, number][] = [];
    const visit = (i: number): void => {
        while (i !== -1 && i < parts.length) {
            const p = parts[i];
            const tx = p.transform[12],
                ty = p.transform[13],
                tz = p.transform[14];
            if (Math.abs(tx) + Math.abs(ty) + Math.abs(tz) > 1e-3) {
                out.push([tx, ty, tz]);
            }
            if (p.firstChild !== -1) {
                visit(p.firstChild);
            }
            i = p.nextSibling;
        }
    };
    visit(parts[hwheels].firstChild);
    return out;
}

/** Indexed triangles drawn together with one model material. */
export interface SixDrawRange {
    /** Whether the material samples a reflection map. */
    reflective: boolean;
    /** Number of rows in the lit window mask, or zero without a mask. */
    windowRows: number;
    /** Surface texture filename for the draw. */
    texture: string;
    /** First index in the mesh index buffer. */
    start: number;
    /** Number of indices in the draw. */
    count: number;
    /** Optional part index for sampling the animated pose. */
    part?: number;
    /** Optional static transform from part-local coordinates to model coordinates. */
    transform?: Float32Array;
    /** Optional UV animation for the draw. */
    anim?: SixMatAnim;
    /** Whether the material uses the transparent draw pass. */
    transparent: boolean;
}

function isTransparentMaterial(flags: number): boolean {
    return (flags & 0x800) === 0 && (flags & 0x204) !== 0;
}

/** Model geometry grouped into draws with attachment points and optional animation. */
export interface SixRenderMesh {
    /** Optional driver camera position in model coordinates. */
    playerEye?: vec3;
    /** Optional traffic signal head transforms in model coordinates. */
    trafficHeads?: mat4[];
    /** Optional sampler for animated part transforms. */
    pose?: SixPose;
    /**
     * Interleaved XYZ positions and UV pairs. Positions are local to the part for draws with a
     * part transform.
     */
    vertices: Float32Array;
    /** XYZ normals in the same coordinate space and vertex order as the positions. */
    normals: Float32Array<ArrayBuffer>;
    /** Optional RGBA bytes per vertex. Alpha marks vertices with supplied lighting colors. */
    colors?: Uint8Array<ArrayBuffer>;
    /** Vertex indices in draw order. */
    indices: Uint32Array;
    /** Material ranges in the index buffer. */
    draws: SixDrawRange[];
    /** Maximum distance from the model origin to a rendered vertex. */
    radius: number;
    /** Light sources attached to the model. */
    lamps: {
        /** Light origin in model coordinates. */
        position: vec3;
        /** Light radius in game units. */
        radius: number;
        /** Diffuse RGB coefficients of the light-emitting material. */
        color: vec3;
    }[];
}

/**
 * Builds draw ranges for visible geometry in a model hierarchy.
 * @param mesh Parsed mesh with materials and part hierarchy.
 * @param keepParts Whether to preserve part-local vertices and separate draws by part.
 * @returns Packed vertices, triangle indices and material draw ranges.
 */
export function buildRenderMesh(mesh: SixMesh, keepParts = false): SixRenderMesh {
    const selected = selectGeometryParts(mesh);
    const pose = mesh.parts.some((part) => part.animation)
        ? new SixPose(
              mesh.parts,
              selected.map((p) => p.idx),
          )
        : undefined;
    const hasColors =
        selected.some(({ idx }) => mesh.parts[idx].colors.length > 0) ||
        mesh.materials.some((mat) => mat.unlit);
    const buckets = new Map<
        string,
        {
            vertices: number[];
            normals: number[];
            colors: number[];
            part?: number;
            transform?: Float32Array;
            texture: string;
            anim?: SixMatAnim;
            transparent: boolean;
            reflective: boolean;
        }
    >();
    const lamps: SixRenderMesh['lamps'] = [];
    let radiusSq = 0;
    for (const sel of selected) {
        const part = mesh.parts[sel.idx];
        const m = sel.xform;
        if (/^h_lgt[cs]/i.test(part.name)) {
            const material = mesh.materials[part.faceMaterial[0]];
            for (let i = childOf(part); i !== NONE && material; i = siblingOf(mesh.parts[i])) {
                const child = mesh.parts[i];
                if (child.name.toLowerCase() === 'ldistance') {
                    const radius = vec3.distance(
                        part.transform.subarray(12, 15),
                        child.transform.subarray(12, 15),
                    );
                    lamps.push({
                        position: vec3.fromValues(m[12], m[13], m[14]),
                        radius,
                        color: material.diffuse,
                    });
                    break;
                }
            }
            continue;
        }
        const faceCount = part.indices.length / 3;
        for (let f = 0; f < faceCount; f++) {
            const matRef = part.faceMaterial[f];
            const mat = matRef < mesh.materials.length ? mesh.materials[matRef] : undefined;
            const texture = mat !== undefined ? mat.texture : '';
            const transparent = mat !== undefined && isTransparentMaterial(mat.flags);
            const materialKey =
                mat?.anim !== undefined ? `anim${matRef}` : `${transparent ? 'tr:' : ''}${texture}`;
            const reflective = ((mat?.flags ?? 0) & 0x800) !== 0;
            const localVertices = keepParts || reflective || pose !== undefined;
            const key =
                keepParts || reflective
                    ? `${sel.idx}/${matRef}`
                    : pose
                      ? `${sel.idx}/${materialKey}`
                      : materialKey;
            let bucket = buckets.get(key);
            if (bucket === undefined) {
                bucket = {
                    vertices: [],
                    normals: [],
                    colors: [],
                    part: pose ? sel.idx : undefined,
                    transform: localVertices && !pose ? m : undefined,
                    texture,
                    anim: mat?.anim,
                    transparent,
                    reflective,
                };
                buckets.set(key, bucket);
            }
            for (let k = 0; k < 3; k++) {
                const corner = f * 3 + k;
                const v = part.indices[corner];
                const lx = part.vertices[v * 3 + 0],
                    ly = part.vertices[v * 3 + 1],
                    lz = part.vertices[v * 3 + 2];
                const x = lx * m[0] + ly * m[4] + lz * m[8] + m[12];
                const y = lx * m[1] + ly * m[5] + lz * m[9] + m[13];
                const z = lx * m[2] + ly * m[6] + lz * m[10] + m[14];
                bucket.vertices.push(
                    localVertices ? lx : x,
                    localVertices ? ly : y,
                    localVertices ? lz : z,
                    part.uvs[corner * 2 + 0],
                    part.uvs[corner * 2 + 1],
                );
                const nx = part.normals[v * 3],
                    ny = part.normals[v * 3 + 1],
                    nz = part.normals[v * 3 + 2];
                if (localVertices) {
                    bucket.normals.push(nx, ny, nz);
                } else {
                    bucket.normals.push(
                        nx * m[0] + ny * m[4] + nz * m[8],
                        nx * m[1] + ny * m[5] + nz * m[9],
                        nx * m[2] + ny * m[6] + nz * m[10],
                    );
                }
                if (hasColors) {
                    const ci = corner * 3;
                    if (mat?.unlit) {
                        bucket.colors.push(255, 255, 255, 255);
                    } else if (ci + 2 < part.colors.length) {
                        bucket.colors.push(
                            part.colors[ci],
                            part.colors[ci + 1],
                            part.colors[ci + 2],
                            255,
                        );
                    } else {
                        bucket.colors.push(0, 0, 0, 0);
                    }
                }
                radiusSq = Math.max(radiusSq, x * x + y * y + z * z);
            }
        }
    }
    let totalVerts = 0;
    for (const b of buckets.values()) {
        totalVerts += b.vertices.length / 5;
    }
    const vertices = new Float32Array(totalVerts * 5);
    const normals = new Float32Array(totalVerts * 3);
    const colors = hasColors ? new Uint8Array(totalVerts * 4) : undefined;
    const indices = new Uint32Array(totalVerts);
    const draws: SixDrawRange[] = [];
    let vo = 0,
        io = 0;
    for (const b of buckets.values()) {
        const count = b.vertices.length / 5;
        vertices.set(b.vertices, vo * 5);
        normals.set(b.normals, vo * 3);
        colors?.set(b.colors, vo * 4);
        const start = io;
        for (let i = 0; i < count; i++) {
            indices[io] = vo + i;
            io++;
        }
        vo += count;
        const windows = /^lv_(?:lfac(?:1|3|4|7|12|13|16|19|21)|cfac(?:4|11|13))\.bmp$/.test(
            b.texture,
        );
        const windowRows = windows ? (b.texture === 'lv_cfac11.bmp' ? 2 : 1) : 0;
        const texture = windows ? b.texture.replace(/\.bmp$/, '.tga') : b.texture;
        draws.push({
            part: b.part,
            transform: b.transform,
            texture,
            windowRows,
            reflective: b.reflective,
            start,
            count,
            anim: b.anim,
            transparent: b.transparent,
        });
    }
    return { pose, vertices, normals, colors, indices, draws, radius: Math.sqrt(radiusSq), lamps };
}
