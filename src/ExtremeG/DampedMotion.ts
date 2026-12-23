import { vec3 } from 'gl-matrix';
import type { GameRandom } from './Emitter.js';
import { wave } from './TrackFlocks.js';
import { normalizeMotionVector } from './WanderingMotion.js';

const f = Math.fround;
const step = f(0.01);
const last = vec3.create();
const side = vec3.create();
const fixed = (v: number) => Math.trunc(f(v) * 65536) / 65536;

function ease(t: number): number {
    if (t < 0.5) {
        return f(t * t) * 2;
    }
    const u = f(1 - t);
    return f(1 - f(u * u) * 2);
}

/** Simulates the eased flyby, roll and fade of a Tart 2 aircraft. */
export class DampedMotion {
    /**
     * Fraction of the current flight path traversed. Reaching one starts a new flight on the next
     * update.
     */
    public phase = 1;
    /** Current aircraft center in track coordinates, including the route's mirror transform. */
    public position = vec3.create();
    /** Current direction of flight used to orient the aircraft and its exhaust outlets. */
    public heading = vec3.create();
    /** Rolled up vector for the current aircraft pose. */
    public up = vec3.create();
    private weights = vec3.create();
    private spin = 0;

    /**
     * Initializes a flyby at its placement center.
     * @param centre Origin of the flight volume in track coordinates.
     * @param basis Three placement axes defining local flight coordinates.
     * @param extents Extent of the flight volume along each placement axis.
     */
    constructor(
        private centre: vec3,
        private basis: vec3[],
        private extents: vec3,
    ) {
        this.reset(false);
    }

    /**
     * Restores the initial position and orientation and schedules a fresh flight.
     * @param mirror Reflects the starting X coordinate for a mirrored course.
     */
    public reset(mirror: boolean): void {
        this.phase = 1;
        vec3.copy(this.position, this.centre);
        if (mirror) {
            this.position[0] *= -1;
        }
        vec3.set(this.heading, 0, 0, 1);
        vec3.copy(this.up, this.heading);
    }

    private sample(mirror: boolean): void {
        const p = this.phase;
        const half = p < 0.5 ? 0 : 1;
        const t = ease((p - half * 0.5) * 2);
        const x = f(this.extents[0] * p);
        const y = f(
            this.extents[1] * f(f(this.weights[half + 1] * t) + f(this.weights[half] * f(1 - t))),
        );
        const z = f(this.extents[2] * ease(f(1 - Math.abs(f(0.5 - p)) * 2)));
        for (let k = 0; k < 3; k++) {
            this.position[k] =
                f(f(this.centre[k] + f(this.basis[0][k] * x)) + f(this.basis[1][k] * y)) +
                f(this.basis[2][k] * z);
        }
        if (mirror) {
            this.position[0] *= -1;
        }
    }

    /**
     * Advances along the flight curve, choosing new path weights and spin when the phase wraps.
     * @param steps Number of simulation ticks elapsed.
     * @param rng Game random stream for flight weights and roll rate.
     * @param mirror Reflects the resulting flight across the course's X axis.
     */
    public advance(steps: number, rng: GameRandom, mirror: boolean): void {
        this.phase = f(this.phase + f(steps * step));
        if (this.phase >= 1) {
            for (let k = 0; k < 3; k++) {
                this.weights[k] = rng.next(256) * f(1 / 255);
            }
            this.spin = f(f(f(rng.next(256) * f(1 / 255)) - 0.5) * 1080);
            this.phase = 0;
            this.sample(mirror);
            this.phase = step;
        }
        vec3.copy(last, this.position);
        this.sample(mirror);
        vec3.subtract(this.heading, this.position, last);
        normalizeMotionVector(this.heading);
        const d = this.heading;
        const up = this.up;
        vec3.set(side, -d[2], 0, d[0]);
        if (!vec3.squaredLength(side)) {
            side[0] = 1;
        }
        vec3.set(up, -f(side[2] * d[1]), f(side[2] * d[0]) - f(side[0] * d[2]), f(side[0] * d[1]));
        if (!vec3.squaredLength(up)) {
            up[0] = 1;
        }
        normalizeMotionVector(up);

        const angle = f(f(f(this.phase - 0.5) * this.spin) * f(3.1415926 / 180));
        const sin = wave(angle);
        const cos = wave(angle, true);
        const term = f(1 - cos);
        const inv = f(1 / f(Math.sqrt(f(f(f(d[0] * d[0]) + f(d[1] * d[1])) + f(d[2] * d[2])))));
        const x = f(d[0] * inv);
        const y = f(d[1] * inv);
        const z = f(d[2] * inv);
        const xy = f(f(x * y) * term);
        const yz = f(f(y * z) * term);
        const zx = f(f(z * x) * term);
        const diag = (v: number) => f(v * v) + f(cos * f(1 - f(v * v)));
        const [a, b, c] = up;
        const transform = (i: number, j: number, k: number) =>
            f(f(fixed(i) * a) + f(fixed(j) * b)) + f(fixed(k) * c);
        up[0] = transform(diag(x), xy - f(z * sin), zx + f(y * sin));
        up[1] = transform(xy + f(z * sin), diag(y), yz - f(x * sin));
        up[2] = transform(zx - f(y * sin), yz + f(x * sin), diag(z));
    }

    /**
     * Computes the body opacity over the fade-in, fully visible interval and fade-out.
     * @returns Integer opacity from 0 through 255. The two exhaust glows use half this value.
     */
    public get opacity(): number {
        return this.phase < f(0.2)
            ? Math.trunc(f(this.phase * 1275))
            : this.phase > f(0.8)
              ? Math.trunc(f(f(1 - this.phase) * 1275))
              : 255;
    }
}
