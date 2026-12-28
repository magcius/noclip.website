import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { readChunks } from './MSN.js';
import { vec3 } from 'gl-matrix';

/** One polygon of a GEO model with material and shading data. */
export interface GeoFace {
    /** Vertex indices in polygon winding order. */
    fv: number[];
    /** Face normal in model coordinates. */
    normal: vec3;
    /** Normal index for each polygon corner in the same order as `fv`. */
    normalIndices: number[];
    /** Face color as three RGB bytes. */
    rgb: [number, number, number];
    /** Texture basename with the MAP extension removed. */
    tex: string;
    /** Whether the face uses color-key transparency. */
    colorKey: boolean;
    /** Whether the face uses reduced opacity when casting a vehicle shadow. */
    shadowBlend: boolean;
    /** Texture coordinates for each polygon corner in the same order as `fv`. */
    uvs: [number, number][];
}

/** Geometry of a single model part before placement. */
export interface Geo {
    /** Positions in part coordinates. */
    verts: vec3[];
    /** Surface normals indexed by the faces. */
    normals: vec3[];
    /** Polygons in source order. */
    faces: GeoFace[];
}

function maskName(u8: Uint8Array, off: number, len: number): string {
    let s = '';
    for (let i = 0; i < len; i++) {
        const c = u8[off + i] & 0x7f;
        if (c === 0) {
            break;
        }
        s += String.fromCharCode(c);
    }
    return s.trim();
}

/**
 * Reads geometry from a GEO model.
 * @param buf Model file bytes.
 * @returns Vertices, normals and faces, or `undefined` for an unrecognized signature.
 */
export function parseGEO(buf: ArrayBufferSlice): Geo | undefined {
    const view = buf.createDataView();
    if (
        view.getUint8(0) !== 0x4f ||
        view.getUint8(1) !== 0x45 ||
        view.getUint8(2) !== 0x47 ||
        view.getUint8(3) !== 0x2e
    ) {
        return undefined;
    }
    const vtx = view.getInt32(6 * 4, true);
    const fac = view.getInt32(7 * 4, true);
    const verts: vec3[] = [],
        normals: vec3[] = [];
    for (let i = 0; i < vtx; i++) {
        const o = 9 * 4 + i * 12;
        const n = o + vtx * 12;
        verts.push(
            vec3.fromValues(
                view.getFloat32(o, true),
                view.getFloat32(o + 4, true),
                view.getFloat32(o + 8, true),
            ),
        );
        normals.push(
            vec3.fromValues(
                view.getFloat32(n, true),
                view.getFloat32(n + 4, true),
                view.getFloat32(n + 8, true),
            ),
        );
    }
    let p = (9 + vtx * 6) * 4;
    const u8 = buf.createTypedArray(Uint8Array);
    const faces: GeoFace[] = [];
    for (let f = 0; f < fac; f++) {
        const nv = view.getInt32(p + 4, true);
        const rgb: [number, number, number] = [u8[p + 8], u8[p + 9], u8[p + 10]];
        const tex = maskName(u8, p + 0x22, 0x2f - 0x22).replace(/\.[Mm][Aa][Pp]$/, '');
        const fv: number[] = [],
            normalIndices: number[] = [];
        const uvs: [number, number][] = [];
        for (let k = 0; k < nv; k++) {
            const o = p + 0x37 + k * 0x10;
            fv.push(view.getInt32(o, true));
            normalIndices.push(view.getInt32(o + 4, true));
            uvs.push([view.getFloat32(o + 8, true), view.getFloat32(o + 12, true)]);
        }
        const colorKey = (u8[p + 0x20] & 4) !== 0;
        const normal = vec3.fromValues(
            view.getFloat32(p + 11, true),
            view.getFloat32(p + 15, true),
            view.getFloat32(p + 19, true),
        );
        faces.push({
            fv,
            normal,
            normalIndices,
            rgb,
            tex,
            uvs,
            colorKey,
            shadowBlend: u8[p + 0x21] !== 0,
        });
        p = p + 0x37 + nv * 0x10;
    }
    return { verts, normals, faces };
}

/** Placement of a named part within a model hierarchy. */
export interface Part {
    /** Part identifier used for geometry and hierarchy lookup. */
    name: string;
    /** Nine rotation coefficients relative to the parent. */
    rot: number[];
    /** Translation relative to the parent. */
    pos: vec3;
    /** Part center in local coordinates for lighting and shadow projection. */
    center: vec3;
    /** Parent part identifier. A self-reference identifies a root. */
    parent: string;
}

/**
 * Reads a variant of a model part table.
 * @param buf Model definition bytes.
 * @param tag Four-character part table tag.
 * @param stride Bytes per part record.
 * @param variant Zero-based table variant.
 * @returns Parts in file order, or an empty array for a missing or incomplete table.
 */
export function parseParts(
    buf: ArrayBufferSlice,
    tag: string,
    stride: number,
    variant = 0,
): Part[] {
    const view = buf.createDataView();
    const chunk = readChunks(view, 0, buf.byteLength).find((c) => c.tag === tag);
    if (!chunk || chunk.length < 4) {
        return [];
    }
    const count = view.getUint32(chunk.offs, true);
    if (4 + (variant + 1) * count * stride > chunk.length) {
        return [];
    }
    const u8 = buf.createTypedArray(Uint8Array);
    let p = chunk.offs + 4 + variant * count * stride;
    const parts: Part[] = [];
    for (let i = 0; i < count; i++) {
        const rot: number[] = [];
        for (let j = 0; j < 9; j++) {
            rot.push(view.getFloat32(p + 8 + j * 4, true));
        }
        parts.push({
            name: maskName(u8, p, 8),
            rot,
            pos: vec3.fromValues(
                view.getFloat32(p + 44, true),
                view.getFloat32(p + 48, true),
                view.getFloat32(p + 52, true),
            ),
            center: vec3.fromValues(
                view.getFloat32(p + 64, true),
                view.getFloat32(p + 68, true),
                view.getFloat32(p + 72, true),
            ),
            parent: maskName(u8, p + 56, 8),
        });
        p += stride;
    }
    return parts;
}

/**
 * Multiplies two row-major 3 by 3 matrices.
 * @param a Left matrix.
 * @param b Right matrix.
 * @returns Product in row-major order.
 */
export function mul3(a: number[], b: number[]): number[] {
    const r = new Array<number>(9).fill(0);
    for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
            r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
        }
    }
    return r;
}

/**
 * Rotates and translates a point.
 * @param rot Row-major rotation matrix.
 * @param pos Translation after rotation.
 * @param v Point in local coordinates.
 * @returns Point in the destination coordinate system.
 */
export function xform(rot: number[], pos: vec3, v: vec3): vec3 {
    return vec3.fromValues(
        v[0] * rot[0] + v[1] * rot[3] + v[2] * rot[6] + pos[0],
        v[0] * rot[1] + v[1] * rot[4] + v[2] * rot[7] + pos[1],
        v[0] * rot[2] + v[1] * rot[5] + v[2] * rot[8] + pos[2],
    );
}

/**
 * Composes part transforms through the parent hierarchy.
 * @param name Part to transform.
 * @param n2p Parts indexed by name.
 * @param cache Previously computed transforms for the same hierarchy. The function adds entries
 * during traversal.
 * @returns Rotation and translation in model coordinates.
 */
export function worldXform(
    name: string,
    n2p: Map<string, Part>,
    cache: Map<string, { rot: number[]; pos: vec3 }>,
): { rot: number[]; pos: vec3 } {
    const hit = cache.get(name);
    if (hit !== undefined) {
        return hit;
    }
    const part = n2p.get(name)!;
    let result: { rot: number[]; pos: vec3 };
    if (part.parent !== name && n2p.has(part.parent)) {
        const pw = worldXform(part.parent, n2p, cache);
        result = { rot: mul3(pw.rot, part.rot), pos: xform(pw.rot, pw.pos, part.pos) };
    } else {
        result = { rot: part.rot, pos: part.pos };
    }
    cache.set(name, result);
    return result;
}
