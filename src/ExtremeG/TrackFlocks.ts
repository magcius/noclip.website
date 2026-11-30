import { vec3 } from 'gl-matrix';
import type { GameRandom } from './Emitter.js';
import type { PathFog } from './Fog.js';

const f = Math.fround;
const chord = vec3.create();
const middle = vec3.create();
const bend = vec3.create();

/**
 * Evaluates the game's single-precision sine or cosine approximation.
 * @param angle Angle in radians.
 * @param cosine Selects cosine when true. The default is sine.
 * @returns Approximated trigonometric value, or zero for arguments outside the reduction range.
 */
export function wave(angle: number, cosine = false): number {
    if (Math.abs(angle) >= 0x10000000) {
        return 0;
    }
    let x = cosine ? Math.abs(angle) : angle;
    let sign = 1;
    if (cosine || Math.abs(x) >= 1.5) {
        const turns = x * (1 / Math.PI) + (cosine ? 0.5 : 0);
        const nearest = Math.trunc(turns + (turns < 0 ? -0.5 : 0.5));
        const halfTurns = nearest - (cosine ? 0.5 : 0);
        x = x - halfTurns * 3.1415926218032837 - halfTurns * 3.178650954705639e-8;
        if (nearest & 1) {
            sign = -1;
        }
    }
    const z = x * x;
    const poly =
        ((0.000002605780637968037 * z - 0.0001980960290193795) * z + 0.008333066246082155) * z -
        0.16666659550427756;
    return f(sign * (x + x * z * poly));
}

function normalize(v: vec3): number {
    const length = f(Math.sqrt(f(f(f(v[0] * v[0]) + f(v[1] * v[1])) + f(v[2] * v[2]))));
    if (length >= 0.001) {
        for (let k = 0; k < 3; k++) {
            v[k] /= length;
        }
    }
    return length;
}

/** Authored origin and species for a group of animated track sprites. */
export interface TrackFlockPlacement {
    /** Flock origin in track coordinates before mirroring. */
    position: vec3;
    /** Bit mask selecting the three course layouts. */
    routes: number;
    /** Species index selecting the artwork, size, motion and frame cadence. */
    kind: number;
}

/** Simulates the twelve sprites belonging to an XG2 flock placement. */
export class TrackFlock {
    /**
     * Per-sprite state containing flight age, oscillation phase, animation counter, position,
     * velocity and the two flight endpoints.
     */
    public readonly particles = Array.from({ length: 12 }, () => ({
        /** Elapsed particle lifetime in simulation ticks. */
        age: 0,
        /** Oscillation phase used for flight speed and animation. */
        phase: 0,
        /** Animation counter used to choose the sprite frame. */
        counter: 0,
        /** Current particle position in native coordinates. */
        position: vec3.create(),
        /** Current displacement per simulation tick. */
        velocity: vec3.create(),
        /** Start of the current flock flight segment. */
        start: vec3.create(),
        /** Target of the current flock flight segment. */
        end: vec3.create(),
    }));
    /**
     * Last simulation tick at which the flock was visible. Updates stop after six ticks offscreen.
     */
    public lastVisible = -65536;
    /** Current camera distance used to sort the flock, initially infinity. */
    public distance = Infinity;
    /** Species-dependent size multiplier for the sprite quads. */
    public readonly scale: number;

    /**
     * Initializes twelve stationary sprites at the flock origin.
     * @param position Origin in track coordinates, with any layout mirroring already applied.
     * @param up Normalized local course up vector.
     * @param kind Species index used to select size and animation behavior.
     */
    constructor(
        /** Origin in track coordinates, with any layout mirroring already applied. */
        public position: vec3,
        /** Normalized local course up vector. */
        public up: vec3,
        /** Species index used to select size and animation behavior. */
        public kind: number,
    ) {
        this.scale = kind === 2 ? 2 : 1.25;
        for (const p of this.particles) {
            vec3.copy(p.position, position);
        }
    }

    /**
     * Chooses the sprite's animation frame counter for the current tick.
     * @param index Zero-based sprite index within the flock.
     * @param tick Current simulation tick.
     * @returns Frame counter for the species atlas.
     */
    public frame(index: number, tick: number): number {
        return this.kind === 2
            ? Math.max(0, this.particles[index].counter >> 2)
            : (tick >> 1) + index;
    }

    /**
     * Advances each active sprite's flight and animation while the flock is recently visible.
     * @param tick Absolute game tick.
     * @param steps Elapsed game ticks.
     * @param random Game random stream for choosing the endpoints of new flights.
     */
    public advance(tick: number, steps: number, random: GameRandom): void {
        if (this.lastVisible < tick - 6) {
            return;
        }
        const counted = this.kind === 2;
        const heightRange = counted ? 3072 : 1024;
        const endpoint = (k: number, range: number, offset: number) =>
            f(f(f(this.position[k] + f(this.up[k] * 1024)) + random.next(range)) - offset);
        for (const [i, p] of this.particles.entries()) {
            if (p.age <= 0) {
                p.start[0] = endpoint(0, 4096, 2048);
                p.start[2] = endpoint(2, 4096, 2048);
                p.end[2] = endpoint(2, 4096, 2048);
                p.end[0] = endpoint(0, 4096, 2048);
                p.start[1] = endpoint(1, heightRange, 512);
                p.end[1] = endpoint(1, heightRange, 512);
                vec3.copy(p.position, this.position);
            }
            const angle = f(p.age * f(Math.PI)) / 128;
            const along = f(wave(angle, true) * 0.5 + 0.5);
            vec3.sub(chord, p.end, p.start);
            for (let k = 0; k < 3; k++) {
                middle[k] = p.start[k] + f(chord[k] * along);
            }
            const radius = normalize(chord);
            for (let k = 0; k < 3; k++) {
                const a = (k + 1) % 3;
                const b = (k + 2) % 3;
                bend[k] = f(chord[a] * this.up[b]) - f(chord[b] * this.up[a]);
            }
            if (!vec3.squaredLength(bend)) {
                bend[0] = 1;
            }
            if (normalize(bend) < 0.001) {
                vec3.zero(bend);
            }
            const rise = wave(angle) * 0.5;
            let travel = Math.min(1, f(p.age * f(1 / 140)));
            travel = travel < 0.5 ? f(2 * f(travel * travel)) : f(1 - 2 * f(f(1 - travel) ** 2));
            for (let k = 0; k < 3; k++) {
                middle[k] += f(f(bend[k] * radius) * rise);
                const previous = p.position[k];
                p.position[k] = f(this.position[k] * f(1 - travel)) + f(middle[k] * travel);
                p.velocity[k] = p.position[k] - previous;
            }
            p.age = f(p.age + f(f(wave(p.phase) * 0.5 + 0.5) * steps));
            const phaseStep = counted ? f(f(i * f(1 / 768)) + f(0.004)) : f(i / 256 + f(0.01));
            p.phase = f(p.phase + f(phaseStep * steps));
            if (!counted) {
                p.position[1] += wave(f(f(tick * f(1 / 30)) + i)) * 128;
            }
            p.counter += steps;
            if (p.counter >= 32) {
                p.counter = Math.trunc(f(f(wave(p.phase) + 1) * 12) - 24);
            }
        }
    }
}

/**
 * Instantiates the flock placements enabled on a course layout.
 * @param placements Flock records decoded from the object stream.
 * @param path Racing path used to orient each flock to the course surface.
 * @param variant Layout index from zero to five, including mirrored layouts.
 * @returns Active flocks with their positions and surface directions transformed for the layout.
 */
export function createTrackFlocks(
    placements: TrackFlockPlacement[],
    path: PathFog,
    variant: number,
): TrackFlock[] {
    return placements
        .filter((p) => p.routes & (1 << variant % 3))
        .map((p) => {
            const pos = vec3.clone(p.position);
            const up = path.placementUp(pos, variant % 3);
            normalize(up);
            if (variant >= 3) {
                pos[0] = -pos[0];
                up[0] = -up[0];
            }
            return new TrackFlock(pos, up, p.kind);
        });
}
