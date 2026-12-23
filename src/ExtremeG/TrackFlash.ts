import { mat4, vec3 } from 'gl-matrix';
import type { Entity } from './Objects.js';
import type { PathFog } from './Fog.js';

/** Route membership and local orientation of a track lightning source. */
export interface FlashPlacement {
    /** Lightning origin in track space. */
    position: vec3;
    /** Road up direction at the source. */
    up: vec3;
    /** Mask of routes that include this source. */
    routes: number;
}

/** State of one pulsing lightning effect. */
export class TrackFlash {
    /** Number of pulses remaining in the burst. */
    public pulses = 0;
    /** Last tick on which the camera could see this source. */
    public visibleTick = -65536;
    /** Tick of the most recent burst decision or completion. */
    public sequenceTick = -65536;
    /** Current flash intensity in byte units. */
    public opacity = 0;
    /** Amount of opacity lost per simulation tick. */
    public decay = 0;
    /** Whether to reverse the flash orientation. */
    public reverse = false;
    /** Whether to use the narrow flash geometry. */
    public halfWidth = false;
    /** Squared camera distance in track coordinates. */
    public distance = 0;
    /** Whether the source lies inside the visible range. */
    public visible = false;

    /**
     * Initializes the effect at its placed origin and road normal.
     * @param position Point in native track coordinates.
     * @param up Local up vector at the placement.
     */
    constructor(
        /** Point in native track coordinates. */
        public position: vec3,
        /** Local up vector at the placement. */
        public up: vec3,
    ) {}

    /**
     * Advances the pulse and decides whether to start a new burst.
     * @param tick Current simulation time in native ticks.
     * @param random Random source used for the game's deterministic simulation.
     * @param steps Number of simulation ticks to advance.
     * @param countdown Suppresses new flashes during the starting countdown.
     */
    public advance(
        tick: number,
        random: (limit: number) => number,
        steps = 1,
        countdown = false,
    ): void {
        if (this.pulses > 0) {
            this.opacity -= this.decay * steps;
            if (this.opacity > 0) {
                return;
            }
            if (--this.pulses === 0) {
                this.opacity = 0;
                this.sequenceTick = tick;
                return;
            }
        } else {
            if (this.visibleTick < tick - 3) {
                return;
            }
            const eligible = this.sequenceTick < tick - 300;
            this.sequenceTick = tick;
            if (!eligible) {
                return;
            }
            const choice = random(256);
            if (countdown) {
                return;
            }
            this.pulses =
                choice < 16 ? 1 : choice < 64 ? 2 : choice < 128 ? 3 : choice < 144 ? 4 : 0;
            if (!this.pulses) {
                return;
            }
        }
        this.opacity = 255;
        this.decay = 8 + random(32);
        this.reverse = !!random(2);
        this.halfWidth = !!random(2);
    }
}

/** Maintains the route's lightning sources and selects the one lighting the scene. */
export class TrackFlashes {
    /** Flash simulations for the selected route. */
    public objects: TrackFlash[] = [];
    /** Current route and mirror selection. */
    public variant = 0;
    private tick = 0;
    private selected?: TrackFlash;
    private whiteness = 0;

    /**
     * Finds XG1 lightning entities and samples their road normals.
     * @param entities Decoded track entity records to examine.
     * @param path Racing-line sampler providing placement and orientation.
     * @returns Flash manager initialized for the XG1 track.
     */
    public static fromXG1(entities: Entity[], path: PathFog): TrackFlashes {
        const placements = entities
            .filter((e) => e.type === 8)
            .map((e) => {
                const position = vec3.fromValues(e.x, e.y, e.z);
                return { position, up: path.placementUp(position, 0), routes: 7 };
            });
        return new TrackFlashes(placements);
    }

    /**
     * Initializes flash simulations for route zero.
     * @param placements Decoded placements that instantiate this effect.
     * @param xg2 Selects XG2 data layout and simulation rules.
     */
    constructor(
        private placements: FlashPlacement[],
        /** Selects XG2 data layout and simulation rules. */
        public readonly xg2 = false,
    ) {
        this.reset(0);
    }

    /**
     * Restarts the flash sequence and selects or mirrors placements for the route.
     * @param variant Route index, including mirrored variants where supported.
     */
    public reset(variant: number): void {
        this.selected = undefined;
        this.whiteness = 0;
        this.tick = 0;
        if (variant === this.variant && this.objects.length > 0) {
            for (const f of this.objects) {
                Object.assign(f, new TrackFlash(f.position, f.up));
            }
            return;
        }
        this.variant = variant;
        this.objects = this.placements
            .filter((p) => p.routes & (1 << variant % 3))
            .map((p) => {
                if (variant < 3) {
                    return new TrackFlash(p.position, p.up);
                }
                const position = vec3.clone(p.position);
                const up = vec3.clone(p.up);
                position[0] = 0 - position[0];
                up[0] = 0 - up[0];
                return new TrackFlash(position, up);
            });
    }

    /**
     * Advances pulses, updates visibility and selects the brightest visible source.
     * @param tick Current simulation time in native ticks.
     * @param camera Camera used to project the scene.
     * @param scale Multiplier from native track units to viewer world coordinates.
     * @param far Far clipping distance in native track units.
     * @param random Random source used for the game's deterministic simulation.
     * @param live Enables catch-up using the full elapsed update interval.
     * @returns Environment flash intensity for this frame.
     */
    public update(
        tick: number,
        camera: mat4,
        scale: number,
        far: number,
        random: (limit: number) => number,
        live = false,
    ): number {
        const minimum = this.xg2 ? 2 : 1;
        const advancing = tick - this.tick >= minimum;
        while (tick - this.tick >= minimum) {
            const activate = this.xg2 && this.tick === 0;
            const steps = this.xg2 && live ? tick - this.tick : minimum;
            this.tick += steps;
            if (!activate) {
                for (const f of this.objects) {
                    f.advance(this.tick, random, steps, this.xg2 && this.tick < 660);
                }
            }
        }
        if (advancing) {
            this.whiteness = this.selected?.opacity ?? 0;
        }
        let visibilityChanged = false;
        for (const f of this.objects) {
            const x = f.position[0] - camera[12] / scale;
            const y = f.position[1] - camera[13] / scale;
            const z = f.position[2] - camera[14] / scale;
            f.distance = x * x + y * y + z * z;
            const wasVisible = f.visible;
            f.visible =
                f.distance < far * far * 0.95 && x * camera[8] + y * camera[9] + z * camera[10] < 0;
            visibilityChanged ||= wasVisible !== f.visible;
            if (f.visible) {
                f.visibleTick = this.tick;
                if (f.opacity > (this.selected?.opacity ?? 0)) {
                    this.selected = f;
                }
            } else if (this.selected === f) {
                this.selected = undefined;
            }
        }
        if (!advancing && visibilityChanged) {
            this.whiteness = this.selected?.opacity ?? 0;
        }
        return this.whiteness;
    }
}
