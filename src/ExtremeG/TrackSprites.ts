import { vec3 } from 'gl-matrix';
import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import { GameRandom } from './Emitter.js';
import type { PathFog } from './Fog.js';
import type { Entity } from './Objects.js';

/** Simulates the animated sprites spawned by one track entity. */
export class TrackSpriteEmitter {
    /** Twelve reusable particles with their position and animation state. */
    public readonly particles = Array.from({ length: 12 }, () => ({
        /** Elapsed particle lifetime in simulation ticks. */
        age: 0,
        /** Current particle position in native coordinates. */
        position: vec3.create(),
        /** Current displacement per simulation tick. */
        velocity: vec3.create(),
        /** Velocity toward which the particle accelerates. */
        target: vec3.create(),
    }));
    /** Last simulation tick when the emitter was visible. */
    public lastVisible = -65536;
    /** Cached distance used for visibility and sorting. */
    public distance = Infinity;

    /**
     * Initializes the emitter's local frame and emission behavior.
     * @param position Point in native track coordinates.
     * @param up Local up vector at the placement.
     * @param direction Direction of particle travel in track space.
     * @param directional Enables directional emission.
     */
    constructor(
        /** Point in native track coordinates. */
        public position: vec3,
        /** Local up vector at the placement. */
        public up: vec3,
        /** Direction of particle travel in track space. */
        public direction: vec3,
        /** Enables directional emission. */
        public directional: boolean,
    ) {
        for (const p of this.particles) {
            vec3.copy(p.position, position);
        }
    }

    /**
     * Advances or respawns particles for the current tick.
     * @param tick Current simulation time in native ticks.
     * @param random Random source used for the game's deterministic simulation.
     */
    public advance(tick: number, random: GameRandom): void {
        const jitter = (out: vec3, axis: vec3) => {
            for (let k = 0; k < 3; k++) {
                out[k] = Math.fround(axis[k] * 12) + (random.next(256) - 128) * 0.025;
            }
        };
        for (const p of this.particles) {
            if (!p.age) {
                continue;
            }
            vec3.add(p.position, p.position, p.velocity);
            for (let k = 0; k < 3; k++) {
                p.velocity[k] = p.velocity[k] * 0.8 + p.target[k] * 0.2;
            }
            if (!this.directional && random.next(256) < 16) {
                jitter(p.target, this.direction);
            }
            if (++p.age > 384) {
                p.age = 0;
            }
        }
        if (this.lastVisible < tick - 3) {
            return;
        }
        const p = this.particles[random.next(18)];
        if (p && !p.age) {
            p.age = 1;
            vec3.copy(p.position, this.position);
            jitter(p.velocity, this.up);
            jitter(p.target, this.directional ? this.direction : this.up);
        }
    }
}

/**
 * Decodes XG1 sprite emitters and samples their road alignment.
 * @param entities Decoded track entity records to examine.
 * @param region Decompressed track region containing the entity stream.
 * @param path Racing-line sampler providing placement and orientation.
 * @param bonus Selects the bonus track's special sprite behavior.
 * @returns Emitter simulations for the selected track.
 */
export function readTrackSprites(
    entities: Entity[],
    region: ArrayBufferSlice,
    path: PathFog,
    bonus: boolean,
): TrackSpriteEmitter[] {
    const data = region.createDataView();
    return entities
        .filter((e) => e.type === 10 || e.type === 14)
        .map((e) => {
            const position = vec3.fromValues(e.x, e.y, e.z);
            const axis = vec3.fromValues(
                data.getInt16(e.offset + 2),
                data.getInt16(e.offset + 4),
                data.getInt16(e.offset + 6),
            );
            const direction =
                e.type === 14 || bonus
                    ? vec3.normalize(axis, axis)
                    : path.placementDirection(position);
            return new TrackSpriteEmitter(
                position,
                path.placementUp(position, 0),
                direction,
                e.type === 14,
            );
        });
}
