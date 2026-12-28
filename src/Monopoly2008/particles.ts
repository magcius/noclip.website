import { mat4, vec3 } from 'gl-matrix';

/** The Xbox 360 particle emitter's 32-bit random state. */
export class ParticleRandom {
    /** @param state Initial 32-bit state; it is truncated to an unsigned 32-bit integer. */
    constructor(public state: number) {
        this.state >>>= 0;
    }

    /**
     * Step the generator (`state = state × 0x10dcd + 0x29`, modulo 2³²).
     *
     * @returns The new state.
     */
    public advance(): number {
        this.state = (Math.imul(this.state, 0x10dcd) + 0x29) >>> 0;
        return this.state;
    }

    private next(): number {
        return (this.advance() & 0x7fffff) / 0x800000;
    }

    /**
     * Sample a scalar base and variance with one Xbox 360 random draw.
     *
     * @param base Base value.
     * @param variance Variance, scaled by a uniform draw in [0, 1).
     * @returns `base + draw × variance`, in single precision.
     */
    public scalar(base: number, variance: number): number {
        return Math.fround(base + this.next() * variance);
    }

    /**
     * Milliseconds between births, using the emitter's sampled rate.
     *
     * @param rate Births per second, base value.
     * @param variance Rate variance.
     * @returns `1000 / max(sampled rate, 0.1)`.
     */
    public emissionInterval(rate: number, variance: number): number {
        return Math.fround(1000 / Math.max(this.scalar(rate, variance), Math.fround(0.1)));
    }

    /**
     * Sample the three base/variance components in the source's Z, Y, X draw order.
     *
     * @param base Base vector.
     * @param variance Per-axis variance.
     * @returns The sampled vector.
     */
    public vector(
        base: readonly [number, number, number],
        variance: readonly [number, number, number],
    ): [number, number, number] {
        const z = this.next();
        const y = this.next();
        const x = this.next();
        return [
            Math.fround(base[0] + x * variance[0]),
            Math.fround(base[1] + y * variance[1]),
            Math.fround(base[2] + z * variance[2]),
        ];
    }
}

/**
 * Age and sampled motion clock for one particle evaluation.
 *
 * @param nowTick Current tick (3000 Hz).
 * @param birthTick Tick the particle was spawned.
 * @param descriptor The particle's life, time scale (base and variance) and flags. Flag 0x08
 *     runs the motion clock backwards from the end of life.
 * @param random The particle's random state.
 * @returns The sampled life, age and motion clock (seconds) and the clock normalized to the
 *     life, or `null` if the particle is not yet spawned or has expired.
 * @throws {Error} If the descriptor uses the unsupported lifetime mode (flag 0x10000).
 */
export function particleAge(
    nowTick: number,
    birthTick: number,
    descriptor: {
        life: number;
        lifeVariance: number;
        timeScale: number;
        timeScaleVariance: number;
        flags: number;
    },
    random: ParticleRandom,
): { life: number; age: number; motionTime: number; normalizedMotionTime: number } | null {
    const life = random.scalar(descriptor.life, descriptor.lifeVariance);
    const age = Math.fround(Math.fround(nowTick - birthTick) * Math.fround(1 / 3000));
    if (descriptor.flags & 0x10000) {
        throw new Error('Monopoly2008: unsupported particle lifetime mode');
    }
    if (age < 0 || life < age) {
        return null;
    }
    const timeScale = random.scalar(descriptor.timeScale, descriptor.timeScaleVariance);
    let motionTime = Math.fround(timeScale * age);
    if (descriptor.flags & 0x08) {
        motionTime = Math.fround(life - motionTime);
    }
    return {
        life,
        age,
        motionTime,
        normalizedMotionTime: Math.fround(Math.fround(1 / life) * motionTime),
    };
}

function particleVectorMotion(
    base: readonly [number, number, number],
    baseVariance: readonly [number, number, number],
    velocityBase: readonly [number, number, number],
    velocityVariance: readonly [number, number, number],
    accelerationBase: readonly [number, number, number],
    accelerationVariance: readonly [number, number, number],
    motionTime: number,
    random: ParticleRandom,
): [number, number, number] {
    const position = random.vector(base, baseVariance);
    const velocity = random.vector(velocityBase, velocityVariance);
    const acceleration = random.vector(accelerationBase, accelerationVariance);
    const motionTimeSquared = Math.fround(motionTime * motionTime);
    return [0, 1, 2].map((axis) =>
        Math.fround(
            Math.fround(position[axis] + Math.fround(velocity[axis] * motionTime)) +
                Math.fround(acceleration[axis] * motionTimeSquared),
        ),
    ) as [number, number, number];
}

/**
 * Sample the descriptor's position, velocity, and acceleration in Xbox 360 draw order.
 *
 * @param descriptor Position, velocity and acceleration, each with per-axis variance.
 * @param motionTime The particle's motion clock in seconds.
 * @param random The particle's random state.
 * @returns `position + velocity·t + acceleration·t²` in the emitter's space.
 */
export function particleLocalPosition(
    descriptor: {
        position: [number, number, number];
        positionVariance: [number, number, number];
        velocity: [number, number, number];
        velocityVariance: [number, number, number];
        acceleration: [number, number, number];
        accelerationVariance: [number, number, number];
    },
    motionTime: number,
    random: ParticleRandom,
): [number, number, number] {
    return particleVectorMotion(
        descriptor.position,
        descriptor.positionVariance,
        descriptor.velocity,
        descriptor.velocityVariance,
        descriptor.acceleration,
        descriptor.accelerationVariance,
        motionTime,
        random,
    );
}

function particleOffsetPosition(
    descriptor: Parameters<typeof particleLocalPosition>[0] & {
        offsetRotation: [number, number, number];
        offsetRotationVariance: [number, number, number];
        offsetRotationVelocity: [number, number, number];
        offsetRotationVelocityVariance: [number, number, number];
        offsetRotationAcceleration: [number, number, number];
        offsetRotationAccelerationVariance: [number, number, number];
        flags: number;
    },
    motionTime: number,
    random: ParticleRandom,
): [number, number, number] {
    const position = particleLocalPosition(descriptor, motionTime, random);
    if (!(descriptor.flags & 0x20)) {
        return position;
    }
    const angles = particleVectorMotion(
        descriptor.offsetRotation,
        descriptor.offsetRotationVariance,
        descriptor.offsetRotationVelocity,
        descriptor.offsetRotationVelocityVariance,
        descriptor.offsetRotationAcceleration,
        descriptor.offsetRotationAccelerationVariance,
        motionTime,
        random,
    );
    const matrix = mat4.create();
    mat4.rotateZ(matrix, matrix, -angles[2]);
    mat4.rotateY(matrix, matrix, -angles[1]);
    mat4.rotateX(matrix, matrix, -angles[0]);
    return vec3.transformMat4(vec3.create(), position, matrix) as [number, number, number];
}

/**
 * Evaluate one-axis or three-axis authored particle rotation.
 *
 * @param descriptor Rotation, rotation velocity and acceleration with variance, and flags
 *     (1 rotates about Z only, 0x40 about all three axes).
 * @param motionTime The particle's motion clock in seconds.
 * @param random The particle's random state.
 * @returns Rotation angles in radians (zero if neither flag is set).
 */
export function particleRotation(
    descriptor: {
        rotation: [number, number, number];
        rotationVariance: [number, number, number];
        rotationVelocity: [number, number, number];
        rotationVelocityVariance: [number, number, number];
        rotationAcceleration: [number, number, number];
        rotationAccelerationVariance: [number, number, number];
        flags: number;
    },
    motionTime: number,
    random: ParticleRandom,
): [number, number, number] {
    if (descriptor.flags & 1) {
        const base = random.scalar(descriptor.rotation[2], descriptor.rotationVariance[2]);
        const velocity = random.scalar(
            descriptor.rotationVelocity[2],
            descriptor.rotationVelocityVariance[2],
        );
        const acceleration = random.scalar(
            descriptor.rotationAcceleration[2],
            descriptor.rotationAccelerationVariance[2],
        );
        const squared = Math.fround(motionTime * motionTime);
        return [
            0,
            0,
            Math.fround(
                Math.fround(base + Math.fround(velocity * motionTime)) +
                    Math.fround(acceleration * squared),
            ),
        ];
    }
    if (descriptor.flags & 0x40) {
        return particleVectorMotion(
            descriptor.rotation,
            descriptor.rotationVariance,
            descriptor.rotationVelocity,
            descriptor.rotationVelocityVariance,
            descriptor.rotationAcceleration,
            descriptor.rotationAccelerationVariance,
            motionTime,
            random,
        );
    }
    return [0, 0, 0];
}

/**
 * Evaluate the particle's authored dimensions at its motion clock.
 *
 * @param descriptor Size, size velocity and acceleration with variance, an overall scale, and
 *     flags (0x80 samples all three axes, otherwise one uniform size).
 * @param motionTime The particle's motion clock in seconds.
 * @param random The particle's random state.
 * @returns The size per axis.
 * @throws {Error} If the descriptor uses the unsupported size mode (flag 0x1000000).
 */
export function particleSize(
    descriptor: {
        size: readonly [number, number, number];
        sizeVariance: readonly [number, number, number];
        sizeVelocity: readonly [number, number, number];
        sizeVelocityVariance: readonly [number, number, number];
        sizeAcceleration: readonly [number, number, number];
        sizeAccelerationVariance: readonly [number, number, number];
        scale: number;
        flags: number;
    },
    motionTime: number,
    random: ParticleRandom,
): [number, number, number] {
    const squared = Math.fround(motionTime * motionTime);
    if (descriptor.flags & 0x80) {
        const size = random.vector(descriptor.size, descriptor.sizeVariance);
        const velocity = random.vector(descriptor.sizeVelocity, descriptor.sizeVelocityVariance);
        const acceleration = random.vector(
            descriptor.sizeAcceleration,
            descriptor.sizeAccelerationVariance,
        );
        return [0, 1, 2].map((axis) =>
            Math.fround(
                Math.fround(
                    Math.fround(size[axis] + Math.fround(velocity[axis] * motionTime)) +
                        Math.fround(acceleration[axis] * squared),
                ) * descriptor.scale,
            ),
        ) as [number, number, number];
    }
    if (descriptor.flags & 0x1000000) {
        throw new Error('Monopoly2008: unsupported particle size mode');
    }
    const size = random.scalar(descriptor.size[0], descriptor.sizeVariance[0]);
    const velocity = random.scalar(descriptor.sizeVelocity[0], descriptor.sizeVelocityVariance[0]);
    const acceleration = random.scalar(
        descriptor.sizeAcceleration[0],
        descriptor.sizeAccelerationVariance[0],
    );
    const value = Math.fround(
        Math.fround(
            Math.fround(size + Math.fround(velocity * motionTime)) +
                Math.fround(acceleration * squared),
        ) * descriptor.scale,
    );
    return [value, value, value];
}

/**
 * Sample the particle's color with the source RGBA variance modes.
 *
 * Mode 0 uses the base color; mode 1 scales the random state's bytes by the multiply color and
 * adds the add color; mode 2 adds one uniform draw times the per-channel variance.
 *
 * @param descriptor The RGBA mode, base, add and multiply colors and per-channel variance.
 * @param random The particle's random state.
 * @returns The color, packed ARGB.
 * @throws {Error} If the RGBA mode is unsupported.
 */
export function particleColor(
    descriptor: {
        rgbaMode: number;
        rgbaBase: number;
        rgbaAdd: number;
        rgbaMultiply: number;
        rgbaVariance: readonly [number, number, number, number];
    },
    random: ParticleRandom,
): number {
    if (descriptor.rgbaMode === 0) {
        return descriptor.rgbaBase >>> 0;
    }
    if (descriptor.rgbaMode !== 1 && descriptor.rgbaMode !== 2) {
        throw new Error(`Monopoly2008: unsupported particle RGBA mode ${descriptor.rgbaMode}`);
    }
    const sample = descriptor.rgbaMode === 2 ? random.scalar(0, 1) : 0;
    let color = 0;
    for (let channel = 0; channel < 4; channel++) {
        const shift = channel * 8;
        const base = (descriptor.rgbaBase >>> shift) & 0xff;
        const value =
            descriptor.rgbaMode === 2
                ? Math.trunc(Math.fround(base + descriptor.rgbaVariance[channel] * sample)) & 0xff
                : Math.min(
                      255,
                      ((((random.state >>> shift) & 0xff) *
                          ((descriptor.rgbaMultiply >>> shift) & 0xff)) >>>
                          8) +
                          ((descriptor.rgbaAdd >>> shift) & 0xff),
                  );
        color |= value << shift;
    }
    return color >>> 0;
}

/**
 * Apply the descriptor's alpha envelope to packed ARGB.
 *
 * @param color Packed ARGB color.
 * @param normalizedMotionTime The motion clock divided by the particle life.
 * @param fadeIn Normalized time at which the fade-in ends.
 * @param fadeOut Normalized time at which the fade-out begins.
 * @returns The color with its alpha faded.
 */
export function particleFadeColor(
    color: number,
    normalizedMotionTime: number,
    fadeIn: number,
    fadeOut: number,
): number {
    const alpha = color >>> 24;
    let faded = alpha;
    if (normalizedMotionTime < fadeIn) {
        faded = Math.trunc(Math.fround(Math.fround(normalizedMotionTime / fadeIn) * alpha));
    } else if (normalizedMotionTime > fadeOut) {
        const elapsed = Math.fround(normalizedMotionTime - fadeOut);
        const remaining = Math.fround(1 - fadeOut);
        faded = Math.trunc(Math.fround(Math.fround(1 - Math.fround(elapsed / remaining)) * alpha));
    }
    return (((faded & 0xff) << 24) | (color & 0xffffff)) >>> 0;
}

/**
 * Convert the evaluator's ABGR word to the Xenos vertex color the game writes.
 *
 * @param color Packed ABGR color from the evaluator.
 * @returns Packed ARGB vertex color with alpha doubled (clamped to 255).
 */
export function particleVertexColor(color: number): number {
    const alpha = Math.min((color >>> 24) * 2, 255);
    return (
        ((alpha << 24) | ((color & 0xff) << 16) | (color & 0xff00) | ((color >>> 16) & 0xff)) >>> 0
    );
}

/**
 * Sample the particle attributes evaluated from its birth tick on each Xbox 360 update.
 *
 * @param descriptor The particle descriptor with life and time scale, motion, rotation, size,
 *     color and alpha fade.
 * @param nowTick Current tick (3000 Hz).
 * @param birthTick Tick the particle was spawned.
 * @param slotFlag Whether the particle's slot sets bit 2 of the texture cell code.
 * @param shape Emitter shape; shape 3 also samples a look-ahead position.
 * @param random The particle's random state.
 * @param material The material's flags (1 animates texture frames) and frame range and rate.
 * @returns The particle's age, cell code, position, look-ahead position, rotation, size, color
 *     and texture frame, or `null` outside the particle's lifetime.
 */
export function particleSample(
    descriptor: Parameters<typeof particleAge>[2] &
        Parameters<typeof particleOffsetPosition>[0] &
        Parameters<typeof particleRotation>[0] &
        Parameters<typeof particleSize>[0] &
        Parameters<typeof particleColor>[0] & { alphaFadeIn: number; alphaFadeOut: number },
    nowTick: number,
    birthTick: number,
    slotFlag: boolean,
    shape: number,
    random: ParticleRandom,
    material: {
        flags: number;
        frameStart: number;
        frameRange: number;
        frameCount: number;
        fps: number;
    },
) {
    const age = particleAge(nowTick, birthTick, descriptor, random);
    if (age === null) {
        return null;
    }
    const bit0 = +!!(random.advance() & 0x8000);
    const bit1 = +!!(random.advance() & 0x8000);
    const cellCode = bit0 | (bit1 << 1) | (slotFlag ? 4 : 0);
    const lookAheadRandom = shape === 3 ? new ParticleRandom(random.state) : null;
    const position = particleOffsetPosition(descriptor, age.motionTime, random).map((value) =>
        Math.fround(value * descriptor.scale),
    ) as [number, number, number];
    const futurePosition = lookAheadRandom
        ? (particleOffsetPosition(
              descriptor,
              Math.fround(age.motionTime + Math.fround(0.05)),
              lookAheadRandom,
          ).map((value) => Math.fround(value * descriptor.scale)) as [number, number, number])
        : null;
    const rotation = particleRotation(descriptor, age.motionTime, random);
    const size = particleSize(descriptor, age.motionTime, random);
    const color = particleFadeColor(
        particleColor(descriptor, random),
        age.normalizedMotionTime,
        descriptor.alphaFadeIn,
        descriptor.alphaFadeOut,
    );
    let frame = 0;
    if (material.flags & 1) {
        const random16 = random.advance() & 0xffff;
        const initial =
            material.frameStart + Math.floor((material.frameRange * random16 + 0x8000) / 0x10000);
        const animated = Math.fround(initial + Math.fround(material.fps * age.motionTime));
        frame = Math.trunc(animated) % material.frameCount;
    }
    return { ...age, cellCode, position, futurePosition, rotation, size, color, frame };
}

/** Emitter lifetime gate evaluated before each birth update. Times are Xbox 360 3000 Hz ticks. */
export class ParticleEmitterGate {
    private cycleStartTick = 0;

    /**
     * @param emitter The emitter's pause, life and repeat timing (seconds, base and variance)
     *     and flags. Flag 4 makes the emitter repeat.
     * @param effectStartTick Tick at which the parent effect started.
     */
    constructor(
        private emitter: {
            pauseTime: number;
            pauseTimeVariance: number;
            emitterLife: number;
            emitterLifeVariance: number;
            emitterLifeInfinite: boolean;
            repeatTime: number;
            repeatTimeVariance: number;
            emitterFlags: number;
        },
        private effectStartTick: number,
    ) {}

    /**
     * Decide whether the emitter may spawn particles this update.
     *
     * Waits out the sampled pause, then stays on for the sampled life, forever if the life is
     * infinite, or once per sampled repeat period for repeating emitters.
     *
     * @param nowTick Current tick.
     * @param previousTick Tick of the previous update.
     * @param effectActive Whether the parent effect is running.
     * @param random Random state the pause, life and repeat samples are drawn from.
     * @returns Whether births are allowed.
     */
    public active(
        nowTick: number,
        previousTick: number,
        effectActive: boolean,
        random: ParticleRandom,
    ): boolean {
        if (!effectActive) {
            return false;
        }
        const pause = random.scalar(this.emitter.pauseTime, this.emitter.pauseTimeVariance);
        const life = random.scalar(this.emitter.emitterLife, this.emitter.emitterLifeVariance);
        const tickSeconds = Math.fround(1 / 3000);
        const elapsed = Math.fround(
            Math.fround(nowTick - this.effectStartTick) * tickSeconds - pause,
        );
        if (elapsed < 0) {
            return false;
        }
        if (this.emitter.emitterFlags & 4) {
            const repeat = random.scalar(this.emitter.repeatTime, this.emitter.repeatTimeVariance);
            if (!this.cycleStartTick) {
                this.cycleStartTick = Math.trunc(Math.fround(pause * 3000));
            }
            const cycleElapsed = Math.fround(
                Math.fround(nowTick - this.cycleStartTick) * tickSeconds,
            );
            if (cycleElapsed > repeat) {
                this.cycleStartTick = nowTick;
                return true;
            }
            const previousCycleElapsed = Math.fround(
                Math.fround(previousTick - this.cycleStartTick) * tickSeconds,
            );
            return previousCycleElapsed < life;
        }
        return this.emitter.emitterLifeInfinite || elapsed <= life;
    }
}

/** The emitter's birth clock and active particle count. Times are Xbox 360 3000 Hz ticks. */
export class ParticleBirthScheduler {
    /** Particles spawned and not yet reported expired. */
    public activeCount = 0;
    /** Time of the next scheduled birth, in milliseconds. */
    public nextBirthMs = 0;
    /** Random state passed to each spawned particle. */
    public readonly random: ParticleRandom;
    private previousTick = 0;
    private emitted = false;
    private readonly gate: ParticleEmitterGate;

    /**
     * @param emitter The emitter's timing and flags (as for {@link ParticleEmitterGate}) plus its
     *     descriptor's flags, emission rate, count clamp and particle life.
     * @param effectStartTick Tick at which the parent effect started.
     * @param seed Initial random state.
     */
    constructor(
        private emitter: ConstructorParameters<typeof ParticleEmitterGate>[0] & {
            descriptor: {
                flags: number;
                emissionRate: number;
                emissionRateVariance: number;
                emissionCountClamp: number;
                emissionClampVariance: number;
                life: number;
                lifeVariance: number;
            };
        },
        effectStartTick: number,
        seed: number,
    ) {
        this.gate = new ParticleEmitterGate(emitter, effectStartTick);
        this.random = new ParticleRandom(seed);
    }

    /**
     * Advance the birth clock to `nowTick` and spawn the particles due.
     *
     * Burst emitters (descriptor flag 0x200) spawn their clamped count once. Others spawn one
     * particle per sampled emission interval, up to the count clamp (256 when unclamped);
     * emitter flag 0x2000 pre-warms by one particle lifetime on the first update.
     *
     * @param nowTick Current tick.
     * @param effectActive Whether the parent effect is running.
     * @param spawn Called once per birth with the birth tick and the shared random state.
     */
    public update(
        nowTick: number,
        effectActive: boolean,
        spawn: (birthTick: number, random: ParticleRandom) => void,
    ): void {
        const sampled = new ParticleRandom(this.random.state);
        const descriptor = this.emitter.descriptor;
        const interval = sampled.emissionInterval(
            descriptor.emissionRate,
            descriptor.emissionRateVariance,
        );
        if (!this.gate.active(nowTick, this.previousTick, effectActive, sampled)) {
            this.nextBirthMs = Math.trunc(nowTick / 3);
            this.activeCount = 0;
            this.emitted = false;
            this.previousTick = nowTick;
            return;
        }
        const nowMs = Math.trunc(nowTick / 3);
        if (descriptor.flags & 0x200) {
            if (!this.emitted) {
                sampled.scalar(0, 0);
                const variance = Math.floor(
                    (descriptor.emissionClampVariance * (sampled.state & 0xffff) + 0x8000) /
                        0x10000,
                );
                for (
                    let remaining = descriptor.emissionCountClamp + variance - this.activeCount;
                    remaining > 0;
                    remaining--
                ) {
                    spawn(nowTick, this.random);
                    this.activeCount++;
                }
            }
            this.emitted = true;
            this.nextBirthMs = nowMs;
        } else {
            if (this.emitter.emitterFlags & 0x2000 && !this.emitted) {
                this.nextBirthMs =
                    nowMs -
                    Math.trunc(
                        Math.fround(Math.fround(descriptor.life + descriptor.lifeVariance) * 1000),
                    );
            }
            let limit = 256;
            if (descriptor.emissionCountClamp) {
                sampled.scalar(0, 0);
                const variance = Math.floor(
                    (descriptor.emissionClampVariance * (sampled.state & 0xffff) + 0x8000) /
                        0x10000,
                );
                limit = descriptor.emissionCountClamp + variance - this.activeCount;
            }
            if (limit > 0) {
                const startMs = this.nextBirthMs;
                let advancedMs = 0;
                while (nowMs > this.nextBirthMs && limit > 0) {
                    spawn(this.nextBirthMs * 3, this.random);
                    this.activeCount++;
                    advancedMs = Math.fround(advancedMs + interval);
                    this.nextBirthMs = startMs + Math.trunc(advancedMs);
                    limit--;
                }
                if (!limit) {
                    this.nextBirthMs = nowMs;
                }
                this.emitted = true;
            }
        }
        this.previousTick = nowTick;
    }

    /** Report that one spawned particle has expired. */
    public particleDied(): void {
        if (this.activeCount > 0) {
            this.activeCount--;
        }
    }
}

/** Xenos render state selected by a particle material. */
export interface ParticleRenderState {
    /** `RB_BLENDCONTROL` word, 0x07060706 (SrcAlpha/InvSrcAlpha) or 0x0706010a (additive color). */
    blendControl: number;
    /** Xenos depth compare function (0 never … 7 always). */
    depthCompare: number;
    /** Whether the draw writes depth. */
    depthWrite: boolean;
    /** Whether alpha testing is enabled. */
    alphaTest: boolean;
    /** Xenos alpha compare function (0 never … 7 always). */
    alphaCompare: number;
    /** Alpha reference value from 0 to 1. */
    alphaReference: number;
}

/**
 * Map a particle material to its Xenos render state, as the game's material binder does.
 *
 * Flag 0x10 uses the authored depth mode (otherwise less-equal), 0x20 writes depth and 0x04
 * enables the alpha test.
 *
 * @param material The material's flags, blend mode, depth mode and alpha-test mode and value.
 * @returns The render state.
 * @throws {Error} If the blend mode or a compare mode is unsupported.
 */
export function particleRenderState(material: {
    flags: number;
    blendMode: number;
    zTestMode: number;
    alphaTestMode: number;
    alphaTestValue: number;
}): ParticleRenderState {
    const blendControl =
        material.blendMode === 1 ? 0x07060706 : material.blendMode === 6 ? 0x0706010a : undefined;
    if (blendControl === undefined) {
        throw new Error(`Monopoly2008: unsupported particle blend mode ${material.blendMode}`);
    }
    const depthCompare = [0, 7, 3, 1, 6, 4][material.flags & 0x10 ? material.zTestMode : 1];
    const alphaCompare = [0, 7, 1, 3, 2, 6, 4, 5][material.alphaTestMode];
    if (depthCompare === undefined || alphaCompare === undefined) {
        throw new Error('Monopoly2008: invalid particle compare mode');
    }
    return {
        blendControl,
        depthCompare,
        depthWrite: !!(material.flags & 0x20),
        alphaTest: !!(material.flags & 0x04),
        alphaCompare,
        alphaReference: Math.fround(material.alphaTestValue * Math.fround(1 / 255)),
    };
}
