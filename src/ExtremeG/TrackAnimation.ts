import { mat4, vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { assert } from '../util.js';
import { SceneAnimation, type AnimationSlot } from './Animation.js';

const raceBasis = mat4.fromValues(-1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1);

const xg2RaceBasis = mat4.fromValues(1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1);

/** Runs a course animation under its authored lap, distance, route and replay schedule. */
export class TrackAnimation {
    /** Whether the schedule has activated the clip. */
    public active: boolean;
    /** Whether its model should be drawn for the current tick, route and lap. */
    public visible = false;
    /**
     * Optional callback receiving the absolute simulation tick when the clip reaches its emission
     * frame.
     * @param tick Absolute simulation tick when the clip emits.
     */
    public onEmission?: (tick: number) => void;
    private delay: number;
    private lastVisible = -65536;
    private lastUpdate = -65536;
    private triggeredLap = -1;
    private variant = -1;
    private tick = 0;
    private frame = 0;
    private firstModel: AnimationSlot;

    /**
     * Initializes a scheduled clip at its first frame and selects its model slot.
     * @param animation Animation clip sampled in game world coordinates.
     * @param origin Schedule origin used to position the clip in the track.
     * @param mode Playback mode controlling activation, looping and completion.
     * @param laps Bit mask of eligible laps, with bit zero selecting lap one.
     * @param distanceScale Multiplier on the far distance for proximity activation.
     * @param initialDelay Ticks to wait before advancing an activated clip, defaulting to zero.
     * @param variantMask Bit mask selecting the three course layouts, defaulting to all layouts.
     * @param minimumCullDistance Authored lower bound for model culling distance, defaulting to
     *     zero.
     */
    constructor(
        /** Animation clip sampled in game world coordinates. */
        public readonly animation: SceneAnimation,
        /** Schedule origin used to position the clip in the track. */
        public readonly origin: vec3,
        private mode: number,

        /** Bit mask of eligible laps, with bit zero selecting lap one. */
        public readonly laps: number,
        private distanceScale: number,
        private initialDelay = 0,
        private variantMask = 7,
        /** Authored lower bound for model culling distance, defaulting to zero. */
        public readonly minimumCullDistance = 0,
    ) {
        this.delay = initialDelay;
        animation.seek(0, true);
        this.firstModel = animation.xg1
            ? animation.slots[0]
            : animation.slots.find((s) => s.kind >= 13)!;
        this.active = this.mode === 1;
    }

    /**
     * Advances the schedule and samples its pose, resetting on rewind or an XG2 route change.
     * @param tick Absolute simulation tick.
     * @param eye Camera world transform with the eye in its translation column.
     * @param far Current far distance used by the proximity trigger.
     * @param lap Current one-based race lap.
     * @param scale Conversion from track units to viewer world units.
     * @param variant Layout from zero to five, with the last three mirrored.
     */
    public update(
        tick: number,
        eye: mat4,
        far: number,
        lap: number,
        scale: number,
        variant: number,
    ): void {
        const xg1 = this.animation.xg1;
        const allowedLap = !!(this.laps & (1 << (lap - 1)));
        if (tick < this.tick || (!xg1 && variant !== this.variant)) {
            this.delay = this.initialDelay;
            this.variant = variant;
            this.frame = 0;
            this.tick = xg1 ? 0 : tick;
            this.triggeredLap = -1;
            this.lastVisible = this.lastUpdate = -65536;
            this.active = this.mode === 1;
        }
        if (!(this.variantMask & (1 << variant % 3))) {
            this.visible = false;
            return;
        }
        const slot = this.firstModel;
        while (this.tick < tick) {
            this.tick++;
            if (this.active) {
                if (this.delay > 0) {
                    this.delay--;
                } else if (xg1 || this.mode !== 1 || this.frame > 0 || allowedLap) {
                    this.frame = Math.min(
                        this.frame + (xg1 ? 0.5 : 0.25),
                        this.animation.frameCount - 1,
                    );
                    if (Math.floor(this.frame) === 5) {
                        this.onEmission?.(this.tick);
                    }
                    if (this.frame === this.animation.frameCount - 1 && this.mode < 2) {
                        this.active = this.mode === 1;
                        this.frame = 0;
                    }
                }
                this.lastUpdate = this.tick;
            } else if (this.lastVisible >= this.tick - (xg1 ? 3 : 4)) {
                if (this.lastUpdate < this.tick - 300) {
                    this.active = true;
                }
                this.lastUpdate = this.tick;
            }
        }
        this.animation.seek(this.frame, true, variant >= 3);
        const x =
            (variant >= 3 ? -eye[12] : eye[12]) / scale +
            this.origin[0] +
            (xg1 ? -slot.position[0] : slot.position[0]);
        const y = eye[13] / scale + this.origin[1] + slot.position[2];
        const z = eye[14] / scale + this.origin[2] + (xg1 ? -slot.position[1] : slot.position[1]);
        this.visible = this.active && (xg1 || this.mode !== 1 || this.frame > 0 || allowedLap);
        if (this.visible) {
            this.lastVisible = tick;
        } else if (
            !this.active &&
            allowedLap &&
            (xg1 || lap > this.triggeredLap) &&
            x * x + y * y + z * z < (far * this.distanceScale) ** 2
        ) {
            this.lastVisible = tick;
            this.triggeredLap = lap;
        }
    }

    /**
     * Writes the scheduled slot's world transform, including its authored origin and procedural
     * spin.
     * @param dst Destination model matrix.
     * @param slot Animated object slot to transform.
     * @param scale Conversion from model coordinates to viewer world units.
     */
    public modelMatrix(dst: mat4, slot: AnimationSlot, scale: number): void {
        slot.modelMatrix(dst, scale);
        mat4.mul(dst, this.animation.xg1 ? raceBasis : xg2RaceBasis, dst);
        for (let i = 0; i < 3; i++) {
            dst[12 + i] -= this.origin[i] * scale;
        }
        if (slot.kind === 22 && slot.scale !== 0) {
            const angle = (this.tick * Math.PI) / (180 * slot.scale);
            mat4.rotateZ(dst, dst, angle * 1.5);
            mat4.rotateY(dst, dst, angle * 0.9);
            mat4.rotateX(dst, dst, angle * 0.5);
        } else if (slot.kind === 28) {
            mat4.rotateZ(dst, dst, (-((this.tick * 16) % 360) * Math.PI) / 180);
        }
    }
}

/**
 * Reads XG1 scheduled clips following the model pointers in a scene bank.
 * @param bank Unpacked scene bank containing the model and schedule tables.
 * @param modelCount Number of model pointers preceding the schedule pointer.
 * @returns Playable track animation schedules in bank order.
 * @throws If an XG1 schedule contains too many embedded clips.
 */
export function readTrackAnimations(bank: ArrayBufferSlice, modelCount: number): TrackAnimation[] {
    const v = bank.createDataView();
    const root = v.getUint32(0) & 0xffffff;
    const clips: TrackAnimation[] = [];
    for (let at = v.getUint32(root + modelCount * 4) & 0xffffff; v.getUint32(at); at += 36) {
        if (v.getInt32(at + 4) >= 1) {
            assert(clips.length < 6);
            const clip = new SceneAnimation(bank.slice(v.getUint32(at) & 0xffffff), true);
            const origin = vec3.fromValues(
                v.getFloat32(at + 8),
                v.getFloat32(at + 12),
                v.getFloat32(at + 16),
            );
            clips.push(
                new TrackAnimation(
                    clip,
                    origin,
                    v.getInt32(at + 24),
                    v.getUint8(at + 28),
                    v.getFloat32(at + 20),
                    v.getInt32(at + 32),
                ),
            );
        }
    }
    return clips;
}

/**
 * Constructs XG2 schedules from the extracted table and its embedded clip payloads.
 * @param bank Track-specific schedule bank produced by the extractor.
 * @returns One animation controller per schedule record.
 */
export function readXG2TrackAnimations(bank: ArrayBufferSlice): TrackAnimation[] {
    const v = bank.createDataView();
    return Array.from({ length: v.getUint32(0) }, (_, i) => {
        const at = 4 + 20 * i;
        const animation = new SceneAnimation(bank.slice(v.getUint32(at)));
        const origin = vec3.create();
        const marker = animation.slots.find((slot) => slot.kind === 12);
        if (marker) {
            marker.positionAt(0, 0, 0);
            const [x, y, z] = marker.position;
            vec3.set(origin, x * 16, z * 16, y * 16);
        }
        return new TrackAnimation(
            animation,
            origin,
            v.getUint8(at + 11),
            v.getUint8(at + 10),
            v.getFloat32(at + 12),
            0,
            v.getUint8(at + 8),
            v.getFloat32(at + 16),
        );
    });
}
