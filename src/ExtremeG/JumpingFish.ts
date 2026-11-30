import { vec3 } from 'gl-matrix';
import { GameRandom, TrackEmitterVolume } from './Emitter.js';

const f = Math.fround;
const aim = vec3.create();
const previous = vec3.create();

function cubic(t: number, a: number, b: number, c: number, d: number): number {
    const u = f(1 - t);
    const mix = (x: number, y: number) => f(f(u * x) + f(t * y));
    const ab = mix(a, b);
    const bc = mix(b, c);
    const cd = mix(c, d);
    return mix(mix(ab, bc), mix(bc, cd));
}

/** Updates the four jumping fish belonging to an XG2 emission volume. */
export class JumpingFish extends TrackEmitterVolume {
    /**
     * Four fish states. Each stores position, velocity, seven control points for the paired cubic
     * arcs, normalized phase (negative when idle), and phase increment per tick.
     */
    public readonly particles = Array.from({ length: 4 }, () => ({
        /** Current particle position in native coordinates. */
        position: vec3.create(),
        /** Current displacement per simulation tick. */
        velocity: vec3.create(),
        /** Seven control points defining the jumping arc. */
        curve: Array.from({ length: 7 }, () => vec3.create()),
        /** Progress along the jumping arc, negative while waiting to spawn. */
        phase: -1,
        /** Fraction of the jumping arc traversed per tick. */
        rate: 0,
    }));

    /** Marks every fish idle so that subsequent updates can spawn a new jump. */
    public reset(): void {
        for (const p of this.particles) {
            p.phase = -1;
        }
    }

    /**
     * Spawns eligible fish and advances their cubic jump paths relative to the eye.
     * @param steps Elapsed game ticks.
     * @param rng Bounded game random stream for spawn decisions and path parameters.
     * @param eye Eye position in the same track coordinates as the emission volume.
     */
    public advance(steps: number, rng: GameRandom, eye: vec3): void {
        for (const p of this.particles) {
            let iterations = 1;
            if (p.phase < 0) {
                if (rng.next(256) >= steps * 4) {
                    continue;
                }
                const bend = rng.next(256) < 128 ? -0.75 : 0.5;
                const [start, first, second, middle, third, fourth, end] = p.curve;
                const distance = (axis: number) => f(this.extents[axis] * rng.next(256)) / 256;
                let across = distance(0);
                let along = distance(1);
                const point = (out: vec3) => {
                    for (let k = 0; k < 3; k++) {
                        out[k] =
                            f(this.centre[k] + f(this.basis[0][k] * across)) +
                            f(this.basis[1][k] * along);
                    }
                };
                point(start);
                vec3.subtract(aim, start, eye);
                const length = f(
                    Math.sqrt(f(f(f(aim[0] * aim[0]) + f(aim[1] * aim[1])) + f(aim[2] * aim[2]))),
                );
                vec3.scale(aim, aim, length === 0 ? 0 : f(1 / length));
                const jitter = (range: number) => (0.5 - rng.next(256) / 256) * range;
                const dot = (v: vec3) =>
                    f(f(f(aim[0] * v[0]) + f(aim[1] * v[1])) + f(aim[2] * v[2]));
                across = f(across + jitter(80));
                along = f(along + jitter(80));
                across = Math.min(
                    this.extents[0],
                    Math.max(0, f(across + f(dot(this.basis[0]) * jitter(512)))),
                );
                along = Math.min(
                    this.extents[1],
                    Math.max(0, f(along + f(dot(this.basis[1]) * jitter(512)))),
                );
                point(end);
                const lift = f(this.extents[2] * (rng.next(256) / 512 + 0.5));
                const raise = f(this.basis[2][0] * this.extents[2]) * 0.25;
                for (let k = 0; k < 3; k++) {
                    middle[k] = f(start[k] + end[k]) * 0.5 + f(this.basis[2][k] * lift);
                    first[k] = start[k] + raise;
                    fourth[k] = end[k] + raise;
                    const offset = f(f(end[k] - start[k]) * bend);
                    second[k] = middle[k] - offset;
                    third[k] = middle[k] + offset;
                }
                vec3.copy(p.position, start);
                p.rate = f(f(rng.next(256) * f(2.9296874e-5)) + f(0.01));
                p.phase = 0;
                iterations = 2;
            }
            for (let i = 0; i < iterations; i++) {
                p.phase = f(p.phase + f(p.rate * steps));
                if (p.phase > 1) {
                    p.phase = -1;
                    break;
                }
                vec3.copy(previous, p.position);
                const reverse = p.phase >= 0.5;
                const t = reverse ? f(2 - p.phase * 2) : p.phase * 2;
                const start = reverse ? 6 : 0;
                const dir = reverse ? -1 : 1;
                for (let k = 0; k < 3; k++) {
                    p.position[k] = cubic(
                        t,
                        p.curve[start][k],
                        p.curve[start + dir][k],
                        p.curve[start + 2 * dir][k],
                        p.curve[3][k],
                    );
                }
                vec3.subtract(p.velocity, p.position, previous);
            }
        }
    }
}
