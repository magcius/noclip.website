import { vec3 } from 'gl-matrix';
import type { GameRandom } from './Emitter.js';
import { wave } from './TrackFlocks.js';

const f = Math.fround;
const delta = vec3.create();
const lengthSquared = (v: vec3) => f(f(f(v[0] * v[0]) + f(v[1] * v[1])) + f(v[2] * v[2]));

/**
 * Normalizes a mutable direction using the game's single-precision arithmetic.
 * @param v Vector to normalize in place.
 */
export function normalizeMotionVector(v: vec3): void {
    const length = f(Math.sqrt(lengthSquared(v)));
    if (length >= 0.001) {
        for (let k = 0; k < 3; k++) {
            v[k] /= length;
        }
    } else {
        vec3.zero(v);
    }
}

/** Simulates steering and height changes for the winged creatures on Farron 1. */
export class WanderingMotion {
    /** Current creature center in the placement's track coordinate system. */
    public position = vec3.create();
    /** Current flight direction used to orient the creature model. */
    public heading = vec3.create();
    private target = vec3.create();
    private planePosition = vec3.create();
    private height = 0;
    private targetHeight = 0;

    /**
     * Initializes a wandering creature in its authored movement volume.
     * @param centre Origin of the volume in track coordinates.
     * @param basis Oriented axes of the movement volume.
     * @param extents Movement extents along those axes.
     */
    constructor(
        private centre: vec3,
        private basis: vec3[],
        private extents: vec3,
    ) {
        this.reset();
    }

    /**
     * Restores the initial position, target, heading and height state for a replay or route change.
     */
    public reset(): void {
        vec3.copy(this.target, this.centre);
        vec3.copy(this.planePosition, this.centre);
        vec3.copy(this.position, this.centre);
        vec3.copy(this.heading, this.basis[0]);
        this.height = this.targetHeight = 0;
    }

    /**
     * Updates the flight target, steering and height for one game update.
     * @param tick Current simulation tick used for periodic movement.
     * @param steps Number of simulation ticks represented by this update.
     * @param rng Game random stream for target and altitude changes.
     */
    public advance(tick: number, steps: number, rng: GameRandom): void {
        if (rng.next(256) < 3) {
            const x = f(this.extents[0] * rng.next(256)) / 256;
            const y = f(this.extents[1] * rng.next(256)) / 256;
            for (let k = 0; k < 3; k++) {
                this.target[k] =
                    f(this.centre[k] + f(this.basis[0][k] * x)) + f(this.basis[1][k] * y);
            }
        }
        vec3.subtract(delta, this.target, this.planePosition);
        if (lengthSquared(delta) > 800) {
            normalizeMotionVector(delta);
            const turn = f(steps * f(0.05));
            for (let k = 0; k < 3; k++) {
                this.heading[k] = f(this.heading[k] * f(1 - turn)) + f(delta[k] * turn);
            }
            normalizeMotionVector(this.heading);
            for (let k = 0; k < 3; k++) {
                this.planePosition[k] += f(this.heading[k] * (steps * 20));
            }
        }
        if (rng.next(256) < 15) {
            this.targetHeight = f(this.extents[2] * (rng.next(256) / 512 + 0.25));
        }
        if (Math.abs(this.height - this.targetHeight) > 8) {
            this.height += this.height < this.targetHeight ? 8 : -8;
        }
        const bob = f(this.height + f(wave(f(tick * f(1 / 96))) * this.extents[2]) * 0.25);
        for (let k = 0; k < 3; k++) {
            this.position[k] = this.planePosition[k] + f(this.basis[2][k] * bob);
        }
    }
}
