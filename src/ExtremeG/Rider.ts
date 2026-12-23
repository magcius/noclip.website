import type { mat4 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { assert } from '../util.js';

const fixed = (a: number, b: number) => Math.floor((a * b) / 4096);
const scaleNormal = (v: number) => Math.trunc(Math.fround(v * Math.fround(31.74603)));

function multiplyQuaternion(q: number[], x: number, y: number, z: number, w: number): void {
    const [a, b, c, d] = q;
    q[0] = (d * x + a * w + b * z - c * y) >> 12;
    q[1] = (d * y + b * w + c * x - a * z) >> 12;
    q[2] = (d * z + c * w + a * y - b * x) >> 12;
    q[3] = (d * w - a * x - b * y - c * z) >> 12;
}

function basis([x, y, z, w]: number[]): number[] {
    const xx = fixed(x, x);
    const yy = fixed(y, y);
    const zz = fixed(z, z);
    const xy = fixed(x, y);
    const xz = fixed(x, z);
    const yz = fixed(y, z);
    const wx = fixed(w, x);
    const wy = fixed(w, y);
    const wz = fixed(w, z);
    return [
        4096 - 2 * (yy + zz),
        2 * (xy - wz),
        2 * (xz + wy),
        0,
        2 * (xy + wz),
        4096 - 2 * (xx + zz),
        2 * (yz - wx),
        0,
        2 * (xz - wy),
        2 * (yz + wx),
        4096 - 2 * (xx + yy),
        0,
    ];
}

function translate(m: number[], x: number, y: number, z: number): void {
    for (let r = 0; r < 12; r += 4) {
        m[r + 3] += fixed(m[r], x) + fixed(m[r + 1], y) + fixed(m[r + 2], z);
    }
}

/** Bind-pose data and animation channel mapping for a rider joint. */
interface Bone {
    /** Index of the parent joint. */
    parent: number;
    /** Local rotation pivot of the bone. */
    pivot: number[];
    /** Authored rotation axes of the bone. */
    axes: number[];
    /** Indices of the animation channels driving the joint. */
    channels: number[];
}

/** Sampled rider pose in skeleton coordinates. */
interface Pose {
    /** Root displacement for the pose. */
    translation: number[];
    /** Sampled rotations for the animated joints. */
    rotations: number[][];
}

/** Rider skeletal animation with packed channel keys. */
export class RiderClip {
    /** View of the encoded key data. */
    public readonly view: DataView;
    /** Number of animation frames. */
    public readonly frames: number;
    private readonly keyCount: number;
    /** Byte offset at which encoded bone channels begin. */
    public readonly channels: number;

    /**
     * Decodes the clip header and locates its channel samples.
     * @param file Source resource containing the encoded data.
     * @throws If the signature is invalid or the clip has no frames or keys.
     */
    constructor(file: ArrayBufferSlice) {
        this.view = file.createDataView();
        assert(this.view.getUint32(0) >>> 8 === 0x424d43);
        this.frames = this.view.getUint16(16);
        this.keyCount = this.view.getUint16(18);
        assert(this.frames > 0 && this.keyCount > 0);
        this.channels = 24 + (this.keyCount === this.frames ? 0 : this.keyCount);
    }

    /**
     * Resolves neighboring keys and the fractional blend.
     * @param time Position on the animation timeline in native frame units.
     * @returns First key, second key and blend weight in 16.16 fixed point.
     * @throws If the key intervals do not cover the requested frame.
     */
    public keys(time: number): [number, number, number] {
        time %= this.frames;
        const f = Math.floor(time);
        if (this.keyCount === this.frames) {
            return [f, (f + 1) % this.frames, Math.trunc((time - f) * 65536)];
        }
        let start = 0;
        for (let i = 0; i < this.keyCount; i++) {
            const end = start + this.view.getUint8(24 + i);
            if (time < end) {
                return [i, i + 1, Math.trunc(((end - time) * 65536) / (end - start))];
            }
            start = end;
        }
        throw new Error('Rider clip timing does not cover its frames');
    }
}

/** Applies a sampled rider skeleton to the decoded vertex data. */
export class RiderSkin {
    private bones: Bone[] = [];
    private position: number;
    private normal: number;
    private groups: number;
    private clip?: RiderClip;
    private keys = new Map<number, Pose>();
    private time = -1;
    /** Version incremented when a new pose changes the vertex buffers. */
    public revision = 0;
    /** Transform placing the rider relative to its bike. */
    public placement?: mat4;
    /** Skinned positions in mesh vertex order. */
    public positions: Int16Array;
    /** Skinned normals in mesh vertex order. */
    public normals: Int8Array;

    /**
     * Reads the skeleton and skin bindings from a rider model.
     * @param model Binary view of the rider model and skeleton.
     * @param pointer Resolves a stored model pointer to a byte offset.
     * @param le Whether multibyte fields use little-endian order.
     * @throws If the skeleton hierarchy, channel codes or skin data are invalid.
     */
    constructor(
        private model: DataView,
        pointer: (at: number) => number,
        private le: boolean,
    ) {
        this.position = pointer(12);
        this.normal = pointer(20);
        this.groups = pointer(28);
        const skeleton = pointer(24);
        assert(
            model.getUint32(skeleton) >>> 8 === 0x425346 &&
                model.getUint32(this.groups) >>> 8 === 0x57454d,
        );
        const count = model.getUint16(skeleton + 4);
        assert(skeleton + (count + 1) * 80 <= model.byteLength);
        this.positions = new Int16Array(256 * 3);
        this.normals = new Int8Array(256 * 3);
        for (let i = 0; i <= count; i++) {
            const at = skeleton + i * 80;
            const axes = at + (i === 0 ? 16 : 8);
            const pivot = axes + 20;
            const codes = at + (i === 0 ? 9 : 4);
            const channels: number[] = [];
            for (let j = 0; j < model.getUint8(codes - 1); j++) {
                const code = model.getUint8(codes + j);
                if (code < 6) {
                    channels.push(code);
                } else {
                    assert(code >= 7 && code <= 10);
                    const base = code <= 8 ? 0 : 3;
                    channels.push(
                        ...(code % 2 ? [base, base + 1, base + 2] : [base + 2, base + 1, base]),
                    );
                }
            }
            const parent = i === 0 ? -1 : model.getInt16(at) + 1;
            assert(parent < i && (i === 0 || parent >= 0));
            this.bones.push({
                parent,
                channels,
                axes: Array.from({ length: 9 }, (_, j) => model.getInt16(axes + j * 2)),
                pivot: Array.from({ length: 3 }, (_, j) => model.getInt32(pivot + j * 4)),
            });
        }
    }

    private decode(clip: RiderClip, frame: number): Pose {
        const cached = this.keys.get(frame);
        if (cached) {
            return cached;
        }
        const v = clip.view;
        const translation = [0, 0, 0];
        const rotations = [];
        let p = clip.channels;
        for (const bone of this.bones) {
            const q = [0, 0, 0, 4096];
            for (const channel of bone.channels) {
                if (channel < 3) {
                    translation[channel] = v.getInt16(p + 2 + frame * 2) << 6;
                } else {
                    const angle =
                        ((v.getUint16(p + 2) +
                            ((v.getUint8(p + 6 + frame) * v.getUint16(p + 4)) >> 8)) &
                            0xffff) >>
                        4;
                    const radians = Math.fround(angle * Math.fround(0.0007669904));
                    const sin = Math.trunc(Math.fround(Math.sin(radians)) * 4096);
                    const axis = channel - 3;
                    multiplyQuaternion(
                        q,
                        fixed(bone.axes[axis], sin),
                        fixed(bone.axes[axis + 3], sin),
                        fixed(bone.axes[axis + 6], sin),
                        Math.trunc(Math.fround(Math.cos(radians)) * 4096),
                    );
                }
                p += v.getInt16(p);
            }
            rotations.push(q);
        }
        const pose = { translation, rotations };
        this.keys.set(frame, pose);
        return pose;
    }

    /**
     * Samples a clip and updates positions and normals for the new pose.
     * @param clip Animation clip to sample.
     * @param time Position on the animation timeline in native frame units.
     * @throws If a skin binding references a vertex outside the output buffer.
     */
    public sample(clip: RiderClip, time: number): void {
        time %= clip.frames;
        if (clip === this.clip && time === this.time) {
            return;
        }
        if (clip !== this.clip) {
            this.keys.clear();
        }
        this.clip = clip;
        this.time = time;
        const [a, b, weight] = clip.keys(time);
        const first = this.decode(clip, a);
        const second = weight ? this.decode(clip, b) : first;
        const blend = (x: number, y: number) => x + Math.floor(((y - x) * weight) / 65536);
        const root = [120, 0, 0, 0, 0, -120, 0, 0, 0, 0, -120, 0];
        const t = first.translation.map((x, i) => blend(x, second.translation[i]));
        translate(root, t[0], t[1], t[2]);
        const matrices: number[][] = [];
        for (const [i, bone] of this.bones.entries()) {
            const q = first.rotations[i];
            const next = second.rotations[i];
            const sign = q[3] < 0 !== next[3] < 0 ? -1 : 1;
            const rotation = weight ? q.map((x, j) => blend(x, sign * next[j])) : q;
            const parent = i === 0 ? root : matrices[bone.parent];
            if (i && rotation[3] === 4096) {
                matrices.push(parent);
                continue;
            }
            const m = parent.slice();
            const local = basis(rotation);
            const [x, y, z] = bone.pivot;
            translate(m, x, y, z);
            translate(local, -x, -y, -z);
            translate(m, local[3], local[7], local[11]);
            for (let row = 0; row < 12; row += 4) {
                for (let col = 0; col < 3; col++) {
                    m[row + col] =
                        (parent[row] * local[col] +
                            parent[row + 1] * local[4 + col] +
                            parent[row + 2] * local[8 + col]) >>
                        12;
                }
            }
            matrices.push(m);
        }

        const v = this.model;
        let p = this.groups + 8;
        for (let g = 0; g < v.getUint16(this.groups + 6); g++) {
            const count = v.getUint16(p);
            const blends = v.getUint16(p + 2);
            const m = matrices[v.getInt16(p + 4) + 1];
            const start = v.getUint16(p + 6);
            p += 8;
            for (let j = 0; j < count + blends; j++) {
                const blended = j >= count;
                const i = blended ? v.getUint16(p) : start + j;
                const at = this.position + i * 6;
                const n = this.normal + i * 3;
                assert(i * 3 < this.positions.length);
                const x = v.getInt16(at, this.le);
                const y = v.getInt16(at + 2, this.le);
                const z = v.getInt16(at + 4, this.le);
                const k = blended ? v.getUint16(p + 2) : 0;
                const nx = scaleNormal(v.getInt8(n));
                const ny = scaleNormal(-v.getInt8(n + 2));
                const nz = scaleNormal(v.getInt8(n + 1));
                for (let axis = 0; axis < 3; axis++) {
                    const r = axis * 4;
                    const dest = i * 3 + axis;
                    const pos =
                        ((((m[r] * x + m[r + 1] * y + m[r + 2] * z) >> 12) + (m[r + 3] >> 4)) <<
                            16) >>
                        16;
                    this.positions[dest] = blended
                        ? (pos * (65536 - k) + this.positions[dest] * k) >> 16
                        : pos;
                    if (!blended) {
                        this.normals[dest] = -((m[r] * nx + m[r + 1] * ny + m[r + 2] * nz) >> 12);
                    }
                }
                if (blended) {
                    p += 4;
                }
            }
        }
        this.revision++;
    }
}
