import { Matrix43, meshVertexFloats } from '../Frequency/rnd.js';

const normalOffset = 3;

function point(m: Matrix43, x: number, y: number, z: number, c: number): number {
    return m[c] * x + m[3 + c] * y + m[6 + c] * z + m[9 + c];
}

function vector(m: Matrix43, x: number, y: number, z: number, c: number): number {
    return m[c] * x + m[3 + c] * y + m[6 + c] * z;
}

/**
 * Skins mesh vertices into world space. Normals take the rotation of the dominant transform
 * without renormalising.
 *
 * @param src Mesh vertices in model space, positions followed by normals.
 * @param weights Two weights per vertex, w1 and w2.
 * @param world Mesh world transform, weighted 1 - w1 - w2.
 * @param first Bone 0 world times bind 0, weighted w1.
 * @param second Bone 1 world times bind 1, weighted w2, or null for one bone.
 * @param out Receives world positions and normals in the layout of `src`.
 */
export function skinVerts(
    src: Float32Array,
    weights: Float32Array,
    world: Matrix43,
    first: Matrix43,
    second: Matrix43 | null,
    out: Float32Array,
): void {
    const count = src.length / meshVertexFloats;
    for (let i = 0; i < count; i++) {
        const o = i * meshVertexFloats;
        const n = o + normalOffset;
        const x = src[o];
        const y = src[o + 1];
        const z = src[o + 2];
        const nx = src[n];
        const ny = src[n + 1];
        const nz = src[n + 2];
        const w1 = weights[i * 2];
        let w0: number;
        let w2: number;
        let rot: Matrix43;
        if (second !== null) {
            w2 = weights[i * 2 + 1];
            w0 = 1 - w1 - w2;
            if (w1 >= w2) {
                rot = w1 < w0 ? world : first;
            } else {
                rot = w2 < w0 ? world : second;
            }
        } else {
            w2 = 0;
            w0 = 1 - w1;
            rot = w1 < 0.5 ? world : first;
        }
        for (let c = 0; c < 3; c++) {
            let p = w0 * point(world, x, y, z, c) + w1 * point(first, x, y, z, c);
            if (second !== null) {
                p += w2 * point(second, x, y, z, c);
            }
            out[o + c] = p;
            out[n + c] = vector(rot, nx, ny, nz, c);
        }
    }
}
