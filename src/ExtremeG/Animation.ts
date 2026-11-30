import { mat4, quat, vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { getPointBezier } from '../Spline.js';
import { lerp } from '../MathHelpers.js';
import { assert } from '../util.js';
import { GameRandom } from './Emitter.js';

const next = vec3.create();
const axis = vec3.create();
const rotation = quat.create();
const currentPosition = vec3.create();
const previousPosition = vec3.create();
const effectRotation = mat4.create();
const origin = vec3.create();
const eye = vec3.create();
const shakenPosition = vec3.create();
const shakenForward = vec3.create();
const shakenUp = vec3.create();
const upAxes = [vec3.fromValues(0, 0, 1), vec3.fromValues(1, 0, 0), vec3.fromValues(0, 1, 0)];

/** One authored cinematic channel with sampled position, facing, color and visibility. */
export class AnimationSlot {
    /** Interpolated position in native scene coordinates. */
    public readonly position = vec3.create();
    /** Unit direction in which the actor or camera faces. */
    public readonly forward = vec3.fromValues(0, -1, 0);
    /** Unit up vector after applying roll. */
    public readonly up = vec3.create();
    /** RGB bytes used by light and effect slots. */
    public readonly color: vec3;
    /** Cartridge slot type identifying the camera, target, light or actor. */
    public readonly kind: number;
    /** Type-specific resource or effect selector. */
    public readonly parameter: number;
    /** Whether the slot contains a flame attachment. */
    public readonly hasExhaustFlame: boolean;
    /** Visibility at the most recent orientation sample. */
    public visible = false;
    /** Rider animation changes keyed to the scene timeline. */
    public readonly riderCues: {
        /** Scene tick when the rider switches clip. */
        tick: number;
        /** Resource reference for the rider animation. */
        reference: number;
    }[] = [];
    /** Interpolated uniform model scale. */
    public scale = 1;
    /** Roll about the facing direction in degrees. */
    public roll = 0;
    private readonly scalars: number;
    private readonly motion: number;
    private readonly frames: number;
    /** Number of random shake samples stored per frame. */
    public readonly shakeWidth: number;
    private readonly shakeSamples: Int8Array;
    private shakeIndex = 0;

    private facingTime = -1;

    /**
     * Reads the slot header, transform keys and rider cues.
     * @param view Binary view containing the animation records.
     * @param at Byte offset of the record in the source view.
     * @param frameCount Number of frames in the source clip.
     * @param le Whether multibyte fields use little-endian order.
     * @param xg1 Selects the original Extreme-G resource format and animation conventions.
     * @throws If the transform tables or frame keys point outside the animation.
     */
    constructor(
        private view: DataView,
        at: number,
        private frameCount: number,
        private le: boolean,
        xg1: boolean,
    ) {
        this.kind = view.getUint16(at, le);
        const count = view.getUint16(at + 2, le);
        this.scalars = view.getUint32(at + 4, le);
        this.motion = view.getUint32(at + 8, le);
        this.frames = count > 1 ? view.getUint32(at + 12, le) : 0;
        this.color = vec3.fromValues(
            view.getUint8(at + 16),
            view.getUint8(at + 17),
            view.getUint8(at + 18),
        );
        this.parameter = view.getUint8(at + 19);
        assert(count > 0 && this.scalars + count * 12 <= view.byteLength);
        this.shakeWidth = xg1
            ? 0
            : this.kind === 37
              ? 6
              : this.kind === 36 || this.kind === 39
                ? 3
                : 0;
        if (!xg1 && this.kind === 1) {
            for (let i = 0; i < count; i++) {
                if (view.getUint16(this.scalars + i * 12 + 6, le) === 3) {
                    this.shakeWidth = 3;
                    break;
                }
            }
        }
        this.hasExhaustFlame = false;
        if (!xg1 && this.kind === 42) {
            for (let i = 0; i < count; i++) {
                if (view.getInt16(this.scalars + i * 12 + 10, le) !== 0) {
                    this.hasExhaustFlame = true;
                    break;
                }
            }
        }
        assert(this.motion + (count > 1 ? (count - 1) * 96 : 24) <= view.byteLength);
        if (count > 1) {
            assert(this.frames > 0 && this.frames + frameCount * 8 <= view.byteLength);
            for (let i = 0; i < frameCount; i++) {
                assert(view.getUint16(this.frames + i * 8, le) < count - 1);
            }
        }
        if (!xg1 && this.kind >= 24 && this.kind <= 34) {
            this.riderCues.push({ tick: 0, reference: 0 });
            for (let frame = 0; frame < frameCount; frame++) {
                const key = this.frames ? view.getUint16(this.frames + frame * 8, le) : 0;
                const reference = view.getUint16(this.scalars + key * 12 + 6, le);
                if (
                    reference !== this.riderCues[this.riderCues.length - 1].reference &&
                    frameCount > 1
                ) {
                    this.riderCues.push({ tick: Math.max(1, frame * 2), reference });
                }
            }
        }
        this.shakeSamples = new Int8Array(this.shakeWidth * frameCount);
    }

    private frameKey(frame: number): number {
        return this.frames ? this.frames + 8 * frame : 0;
    }

    private scalarKey(frame: number): number {
        return (
            this.scalars +
            (this.frames ? this.view.getUint16(this.frameKey(frame), this.le) * 12 : 0)
        );
    }

    /**
     * Tests the visibility bit for an integer keyframe.
     * @param frame Frame index within the current animation.
     * @returns True when the slot is enabled at that frame.
     */
    public visibleAt(frame: number): boolean {
        return !!(this.view.getUint16(this.scalarKey(frame) + 2, this.le) & 1);
    }

    /**
     * Identifies actor kinds that can drive an exhaust effect.
     * @returns True for vehicle slots that supply exhaust.
     */
    public get suppliesExhaust(): boolean {
        return (this.kind >= 13 && this.kind <= 23) || this.kind === 36 || this.kind === 39;
    }

    /**
     * Samples the visibility, scale and throttle channels for exhaust.
     * @param frame Frame index within the current animation.
     * @param t Fraction of the interval after the supplied frame.
     * @returns Whether the flame should be drawn.
     */
    public exhaustAt(frame: number, t: number): boolean {
        const end = Math.min(frame + 1, this.frameCount - 1);
        return (
            this.visibleAt(frame) &&
            this.interpolateScalar(frame, end, t, 4) > 1.001 &&
            this.interpolateScalar(frame, end, t, 10) > 0
        );
    }

    /**
     * Caches the random offsets for one frame in cartridge draw order.
     * @param frame Frame index within the current animation.
     * @param random Random source used for the game's deterministic simulation.
     */
    public sampleShake(frame: number, random: GameRandom): void {
        const key = this.scalarKey(frame);
        if (
            !(this.view.getUint16(key + 2, this.le) & 1) ||
            (this.kind === 1 && this.view.getUint16(key + 6, this.le) !== 3)
        ) {
            return;
        }
        for (let i = 0; i < this.shakeWidth; i++) {
            this.shakeSamples[frame * this.shakeWidth + i] = random.next(256) - 128;
        }
    }

    private shake(dst: vec3, src: vec3, strength: number, offset = 0): vec3 {
        for (let i = 0; i < 3; i++) {
            dst[i] =
                src[i] + Math.fround(this.shakeSamples[this.shakeIndex + offset + i] * strength);
        }
        return dst;
    }

    private sampleVector(dst: vec3, frame: number, direction: boolean): void {
        const key = this.frameKey(frame);
        if (key) {
            const i = this.view.getUint16(key, this.le);
            const t = this.view.getUint16(key + (direction ? 6 : 4), this.le) / 65536;
            const start = this.motion + i * 96 + (direction ? 48 : 0);
            for (let a = 0; a < 3; a++) {
                const p = start + a * 4;
                dst[a] =
                    getPointBezier(
                        this.view.getInt32(p, this.le),
                        this.view.getInt32(p + 12, this.le),
                        this.view.getInt32(p + 24, this.le),
                        this.view.getInt32(p + 36, this.le),
                        t,
                    ) / 256;
            }
        } else {
            const p = this.motion + (direction ? 12 : 0);
            for (let a = 0; a < 3; a++) {
                dst[a] = this.view.getInt32(p + a * 4, this.le) / 256;
            }
        }
    }

    /**
     * Derives the initial facing from the travel keys.
     * @returns Initial displacement vector.
     */
    public initialForward(): vec3 {
        const displacement = vec3.create();
        if (this.frames) {
            this.sampleVector(displacement, Math.min(1, this.frameCount - 1), false);
            for (let k = 0; k < 3; k++) {
                const start = Math.fround(this.view.getInt32(this.motion + k * 4, this.le) / 256);
                displacement[k] = start - Math.fround(2 * start - displacement[k]);
            }
        }
        if (vec3.squaredLength(displacement) <= 0.001) {
            vec3.set(displacement, 0, -1, 0);
        }
        return displacement;
    }

    private sampleScalar(frame: number, field: number): number {
        const key = this.frameKey(frame);
        const p = this.scalarKey(frame) + field;
        if (field === 4) {
            const a = this.view.getUint16(p, this.le);
            return (
                (key
                    ? lerp(
                          a,
                          this.view.getUint16(p + 12, this.le),
                          this.view.getUint16(key + 2, this.le) / 65536,
                      )
                    : a) / 4096
            );
        }
        let a = this.view.getInt16(p, this.le) / 64;
        if (!key) {
            return a;
        }
        let b = this.view.getInt16(p + 12, this.le) / 64;
        while (a - b > 180) {
            a -= 360;
        }
        while (b - a > 180) {
            b -= 360;
        }
        return lerp(a, b, this.view.getUint16(key + 2, this.le) / 65536);
    }

    private interpolate(
        dst: vec3,
        frame: number,
        end: number,
        t: number,
        direction: boolean,
    ): void {
        this.sampleVector(dst, frame, direction);
        this.sampleVector(next, end, direction);
        vec3.lerp(dst, dst, next, t);
    }

    private interpolateScalar(frame: number, end: number, t: number, field: number): number {
        return lerp(this.sampleScalar(frame, field), this.sampleScalar(end, field), t);
    }

    /**
     * Updates the position by interpolating two frame samples.
     * @param frame Frame index within the current animation.
     * @param end Index of the second interpolation frame.
     * @param t Fractional interpolation weight between adjacent samples.
     */
    public positionAt(frame: number, end: number, t: number): void {
        this.interpolate(this.position, frame, end, t, false);
    }

    private travelDirection(time: number, step: number, target?: AnimationSlot): void {
        if (time === this.facingTime) {
            return;
        }
        vec3.copy(currentPosition, this.position);
        while (time > 0 && (this.frames || target)) {
            time = Math.max(0, time - step);
            const frame = Math.floor(time);
            const end = Math.min(frame + 1, this.frameCount - 1);
            const fraction = time - frame;
            this.interpolate(previousPosition, frame, end, fraction, false);
            vec3.sub(axis, currentPosition, previousPosition);
            if (vec3.squaredLength(axis) > 0.001) {
                return;
            }
            if (time === this.facingTime) {
                return;
            }
            if (target) {
                target.interpolate(axis, frame, end, fraction, false);
                vec3.sub(axis, axis, previousPosition);
            } else {
                this.interpolate(axis, frame, end, fraction, true);
            }
            if (vec3.squaredLength(axis) > 0.001) {
                return;
            }
            vec3.copy(currentPosition, previousPosition);
        }
        if (this.frames) {
            vec3.copy(axis, this.initialForward());
        } else {
            vec3.set(axis, 0, -1, 0);
        }
    }

    /**
     * Updates visibility, scale, roll and the orthonormal facing basis.
     * @param frame Frame index within the current animation.
     * @param end Index of the second interpolation frame.
     * @param t Fractional interpolation weight between adjacent samples.
     * @param step Frame interval to search backward when reconstructing facing.
     * @param target Optional slot toward which the actor faces.
     */
    public orient(
        frame: number,
        end: number,
        t: number,
        step: number,
        target?: AnimationSlot,
    ): void {
        this.shakeIndex = frame * this.shakeWidth;
        this.visible = this.visibleAt(frame);
        if (!this.visible) {
            return;
        }
        this.scale = this.interpolateScalar(frame, end, t, 4);
        this.roll = this.interpolateScalar(frame, end, t, 10);
        if (target) {
            vec3.sub(axis, target.position, this.position);
        } else {
            this.interpolate(axis, frame, end, t, true);
        }
        if (vec3.squaredLength(axis) <= 0.001) {
            this.travelDirection(frame + t, step, target);
        }
        if (vec3.squaredLength(axis) > 0.001) {
            vec3.normalize(this.forward, axis);
        }
        this.facingTime = frame + t;
        for (const pole of upAxes) {
            vec3.cross(axis, pole, this.forward);
            if (vec3.squaredLength(axis) >= 0.001) {
                break;
            }
        }
        vec3.cross(this.up, this.forward, axis);
        vec3.normalize(this.up, this.up);
        quat.setAxisAngle(rotation, this.forward, (-this.roll * Math.PI) / 180);
        vec3.transformQuat(this.up, this.up, rotation);
    }

    /**
     * Writes the camera world transform using the sampled eye, target direction and up vector.
     * @param dst Destination matrix updated in place.
     * @param worldScale Multiplier from native scene units to viewer coordinates.
     */
    public cameraMatrix(dst: mat4, worldScale: number): void {
        vec3.add(next, this.position, this.forward);
        vec3.copy(eye, this.position);
        if (this.shakeWidth) {
            const strength = Math.fround(1 / 192);
            this.shake(eye, eye, strength);
            this.shake(next, next, strength);
        }
        vec3.set(eye, -eye[0], eye[1], -eye[2]);
        vec3.set(next, -next[0], next[1], -next[2]);
        vec3.set(axis, this.up[0], -this.up[1], this.up[2]);
        mat4.targetTo(dst, eye, next, axis);
        dst[12] *= worldScale;
        dst[13] *= worldScale;
        dst[14] *= worldScale;
    }

    /**
     * Writes the animated end-sequence effect transform including its local adjustment.
     * @param dst Destination matrix updated in place.
     * @param frame Frame index within the current animation.
     * @param worldScale Multiplier from native scene units to viewer coordinates.
     */
    public endingEffectMatrix(dst: mat4, frame: number, worldScale: number): void {
        const rate = this.parameter < 128 ? this.parameter : this.parameter - 255;
        const degrees = (frame * rate) / 16;
        const local = effectRotation;
        if (this.kind === 61) {
            const angle = (degrees * Math.PI) / 180;
            mat4.fromZRotation(local, angle / 16);
            mat4.rotateY(local, local, -angle / 8);
            mat4.rotateX(local, local, angle);
        } else {
            const angle = Math.fround(degrees * Math.fround(0.017453294));
            const sin = Math.fround(Math.sin(angle));
            const cos = Math.fround(Math.cos(angle));
            vec3.set(next, sin * 0.5 - (this.scale - 1), cos * 0.5, 1);
            mat4.targetTo(local, origin, next, upAxes[2]);
            local[12] = 2048 * sin;
            local[13] = 2048 * cos;
        }
        for (let i = 0; i < 16; i++) {
            local[i] = Math.trunc(local[i] * 65536) / 65536;
        }
        local[12] *= worldScale;
        local[13] *= worldScale;
        this.modelMatrix(dst, worldScale, this.kind === 62 ? 0.035 : this.scale);
        mat4.mul(dst, dst, local);
    }

    /**
     * Builds the actor transform from its sampled orientation, scale and shake.
     * @param dst Destination matrix updated in place.
     * @param worldScale Multiplier from native scene units to viewer coordinates.
     * @param scale Size multiplier applied to the geometry.
     * @param shake Includes the slot's sampled shake offsets when enabled.
     */
    public modelMatrix(dst: mat4, worldScale: number, scale = this.scale, shake = true): void {
        let { position, forward, up } = this;
        if (shake && this.shakeWidth && this.kind !== 1 && this.scale !== 1) {
            const strength = Math.fround(Math.abs(this.scale - 1) * Math.fround(0.01));
            if (this.kind === 37) {
                forward = this.shake(shakenForward, forward, strength);
                up = this.shake(shakenUp, up, strength, 3);
            } else {
                position = this.shake(shakenPosition, position, strength);
            }
        }
        vec3.cross(axis, forward, up);
        vec3.normalize(axis, axis);
        const [x, y, z] = position;
        mat4.set(
            dst,
            axis[0] * scale,
            -axis[1] * scale,
            axis[2] * scale,
            0,
            up[0] * scale,
            -up[1] * scale,
            up[2] * scale,
            0,
            forward[0] * scale,
            -forward[1] * scale,
            forward[2] * scale,
            0,
            -x * worldScale,
            y * worldScale,
            -z * worldScale,
            1,
        );
    }
}

/** A cinematic clip with synchronized actor, camera and lighting channels. */
export class SceneAnimation {
    /** Integer keyframe selected by the last seek. */
    public frame = 0;
    /** Number of authored frames in the clip. */
    public readonly frameCount: number;
    /** Shader uniform data containing eight colors followed by seven light directions. */
    public readonly lights = new Float32Array(60);
    /** Channels in the order stored in the clip. */
    public readonly slots: AnimationSlot[];
    /** Authored camera channel when the clip contains one. */
    public readonly camera: AnimationSlot | undefined;
    private readonly target: AnimationSlot | undefined;

    /**
     * Decodes the clip header and slots and precomputes deterministic shake.
     * @param file Source resource containing the encoded data.
     * @param xg1 Selects the original Extreme-G resource format and animation conventions.
     * @param deferredPrize Enables deferred drawing for prize artwork.
     * @throws If the clip signature, slot count or frame table is invalid.
     */
    constructor(
        file: ArrayBufferSlice,
        /** Selects the original Extreme-G resource format and animation conventions. */
        public readonly xg1 = false,
        /** Enables deferred drawing for prize artwork. */
        public readonly deferredPrize = false,
    ) {
        const view = file.createDataView();
        const le = view.getUint32(0) === 0x77616873;
        assert(view.getUint32(0, le) === 0x73686177);
        this.frameCount = view.getUint32(12, le);
        const count = view.getUint32(8, le);
        assert(count <= 24 && this.frameCount > 0 && 16 + count * 20 <= file.byteLength);
        this.slots = Array.from(
            { length: count },
            (_, i) => new AnimationSlot(view, 16 + i * 20, this.frameCount, le, xg1),
        );
        this.camera = this.slots.find((slot) => slot.kind === 1);
        this.target = this.slots.find((slot) => slot.kind === 2);
        const shaken = this.slots.filter((slot) => slot.shakeWidth).sort((a, b) => a.kind - b.kind);
        if (shaken.length) {
            const random = new GameRandom();
            for (let frame = 0; frame < this.frameCount; frame++) {
                for (const slot of shaken) {
                    slot.sampleShake(frame, random);
                }
            }
        }
    }

    /**
     * Samples every channel and rebuilds lighting at a fractional frame.
     * @param time Position on the animation timeline in native frame units.
     * @param world Uses track-space lighting and orientation conventions.
     * @param mirrored Whether the track or actor is reflected across X.
     */
    public seek(time: number, world = false, mirrored = false): void {
        const f = Math.max(0, Math.min(time, this.frameCount - 1));
        this.frame = Math.floor(f);
        const frame = this.frame;
        const end = Math.min(frame + 1, this.frameCount - 1);
        for (const slot of this.slots) {
            slot.positionAt(frame, end, f - frame);
        }
        this.lights.fill(0);
        this.lights.fill(1, 0, 3);
        for (const slot of this.slots) {
            slot.orient(
                frame,
                end,
                f - frame,
                world && !this.xg1 ? 0.25 : 0.5,
                slot.kind === 1 ? this.target : undefined,
            );
            if (slot.kind < 3 || slot.kind > 10 || !slot.visible) {
                continue;
            }
            const light = slot.kind - 3;
            const phase = (slot.roll * Math.PI) / 45;
            let intensity = 1;
            if (!this.xg1 && slot.scale > 1.001) {
                intensity = Math.sin((frame * slot.scale) / 16 + phase) > 0 ? 1 : 0;
            } else if (!this.xg1 && slot.scale < 0.999) {
                intensity = (Math.sin(frame / (slot.scale * 16) + phase) + 1) * 0.5;
            }
            for (let i = 0; i < 3; i++) {
                this.lights[light * 4 + i] = Math.trunc(slot.color[i] * intensity) / 255 || 0;
                if (light !== 0) {
                    const axis = world && i !== 0 ? 3 - i : i;
                    const direction = Math.max(
                        this.xg1 ? -128 : -127,
                        Math.min(127, Math.trunc(slot.forward[axis] * 128)),
                    );
                    const inverted = !this.xg1 && (axis === 1 || (world && mirrored && axis === 0));
                    this.lights[28 + light * 4 + i] = (inverted ? -direction : direction) / 127;
                }
            }
        }
    }
}
