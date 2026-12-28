import { TransNode, identity43 } from '../Frequency/anim.js';
import * as Rnd from '../Frequency/rnd.js';
import { Matrix43 } from '../Frequency/rnd.js';
import { Node, ParticleSysNode, TransAnimNode, World } from '../Frequency/scene.js';
import { DataArray, findArray, findNumber, findNumbers, findSymbol } from './dta.js';
import { compose } from './tunnel.js';

const degToRad = Math.PI / 180;
const spriteMode = 2;
const defaultTicksAhead = 500;
const defaultDrawParent = 'particle arms draw.view';
const defaultMaxParticles = 10;

class Linear {
    constructor(
        public y0: number,
        public y1: number,
        public x0: number,
        public x1: number,
    ) {}

    public eval(x: number): number {
        if (x <= this.x0) {
            return this.y0;
        }
        if (x >= this.x1) {
            return this.y1;
        }
        return this.y0 + ((this.y1 - this.y0) * (x - this.x0)) / (this.x1 - this.x0);
    }
}

function range(a: DataArray, key: string, count: number, fallback: number[]): Float32Array {
    const v = findNumbers(a, key);
    return Float32Array.from(fallback.map((x, i) => (i < count ? (v[i] ?? x) : x)));
}

function corners(a: DataArray, key: string): [Float32Array, Float32Array] {
    const rows = (findArray(a, key) ?? []).slice(1).filter(Array.isArray) as DataArray[];
    const row = (i: number) =>
        Float32Array.from([0, 1, 2, 3].map((c) => Number(rows[i]?.[c] ?? 0)));
    return [row(0), row(1)];
}

function particleData(name: string, sys: DataArray): Rnd.ParticleSys {
    const zero2 = [0, 0];
    const [startLow, startHigh] = corners(sys, 'start_color');
    const [endLow, endHigh] = corners(sys, 'end_color');
    const [posLow, posHigh] = corners(sys, 'pos');
    const bubble = findArray(sys, 'bubble');
    return {
        className: 'ParticleSys',
        name,
        anim: null,
        trans: null,
        draw: null,
        life: range(sys, 'life', 2, zero2),
        posLow: posLow.subarray(0, 3),
        posHigh: posHigh.subarray(0, 3),
        speed: range(sys, 'speed', 2, zero2),
        pitch: range(sys, 'pitch', 2, zero2).map((x) => x * degToRad),
        yaw: range(sys, 'yaw', 2, zero2).map((x) => x * degToRad),
        emitRate: new Float32Array(2),
        size: range(sys, 'size', 2, zero2),
        startColorLow: startLow,
        startColorHigh: startHigh,
        endColorLow: endLow,
        endColorHigh: endHigh,
        force: range(sys, 'force', 3, [0, 0, 0]),
        mat: findSymbol(sys, 'mat') ?? '',
        mode: spriteMode,
        maxParticles: defaultMaxParticles,
        bubblePeriod: bubble !== null ? range(bubble, 'period', 2, zero2) : new Float32Array(2),
        bubbleSize: bubble !== null ? range(bubble, 'size', 2, zero2) : new Float32Array(2),
        bubble: bubble !== null,
    };
}

class Assembly {
    public node: ParticleSysNode;
    private path: TransAnimNode | null;
    private ticksAhead = new Linear(defaultTicksAhead, defaultTicksAhead, 0, 1);
    private numArms: number;
    private rotationSpeed: number;
    private armLength: number;
    private firstAngle: number;
    private tick = 0;
    private angle: number;

    constructor(world: World, entry: DataArray) {
        const name = String(entry[0]);
        const sys = findArray(entry, 'particle_sys') ?? [];
        const data = particleData(name, sys);
        this.node = new ParticleSysNode(world, data);
        const owner = findSymbol(sys, 'particles_owner');
        const maxParticles = findNumber(sys, 'max_particles');
        if (owner !== null) {
            this.node.setParticlesOwner(world.find<ParticleSysNode>(owner));
        } else if (maxParticles !== null) {
            this.node.setNumParticles(maxParticles);
        }
        this.node.trans = new TransNode(name, {
            local: identity43(),
            world: identity43(),
            children: [],
            billboard: 0,
            origin: new Float32Array(3),
        });
        this.node.mat = world.mat(data.mat);
        this.node.emitRate.set([0, 0]);
        this.numArms = findNumber(entry, 'num_arms') ?? 1;
        this.firstAngle = findNumber(entry, 'first_arm_angle') ?? 0;
        this.angle = this.firstAngle;
        this.armLength = findNumber(entry, 'arm_length') ?? 1;
        this.rotationSpeed = (findNumber(entry, 'rotation_speed') ?? 0) * degToRad;
        const path = findSymbol(entry, 'path');
        this.path = path !== null ? world.find<TransAnimNode>(path) : null;
        world
            .find<Node>(findSymbol(entry, 'draw_parent') ?? defaultDrawParent)
            ?.draws.push(this.node);
    }

    public reset(tick: number): void {
        this.node.live = [];
        this.node.emitRate.set([0, 0]);
        this.ticksAhead = new Linear(defaultTicksAhead, defaultTicksAhead, 0, 1);
        this.angle = this.firstAngle;
        this.tick = tick;
        this.node.setFrame(tick);
    }

    public move(from: number, to: number, ticks: number): void {
        this.ticksAhead = new Linear(from, to, this.tick, this.tick + ticks);
    }

    public poll(tick: number, pathXfm: (tick: number) => Matrix43): void {
        const node = this.node;
        if (node.live.length === 0 && node.emitRate[0] === 0 && node.emitRate[1] === 0) {
            this.tick = tick;
            node.setFrame(tick);
            return;
        }
        let delta = tick - this.tick;
        this.angle += delta * this.rotationSpeed;
        const ahead = this.ticksAhead.eval(tick);
        const base = this.path !== null ? this.path.evalFrame(ahead) : pathXfm(tick + ahead);
        delta /= this.numArms;
        for (let i = 0; i < this.numArms; i++) {
            const a = this.angle + (i * 2 * Math.PI) / this.numArms;
            const c = Math.cos(a);
            const s = Math.sin(a);
            const l = this.armLength;
            const arm = Float32Array.of(-c, -0, s, -0, -1, -0, s, 0, c, s * l, 0, c * l);
            node.trans!.world.set(compose(arm, base));
            this.tick += delta;
            node.setFrame(this.tick);
        }
    }
}

/** The tunnel's particle arms, spraying particles while turning about a point ahead on the path. */
export class ParticleArms {
    private assemblies = new Map<string, Assembly>();

    /**
     * Builds each assembly of a config section and adds it to the world for its view to draw.
     *
     * @param world World that receives each assembly's node under the assembly's name.
     * @param section Config section of named assembly entries; other entries are skipped.
     */
    constructor(world: World, section: DataArray) {
        for (const e of section.slice(1)) {
            if (!Array.isArray(e) || typeof e[0] !== 'string') {
                continue;
            }
            const a = new Assembly(world, e);
            this.assemblies.set(e[0], a);
            world.nodes.set(e[0], a.node);
        }
    }

    /**
     * Clears every particle and puts every assembly back as configured.
     *
     * @param tick Song tick to restart from.
     */
    public reset(tick: number): void {
        for (const a of this.assemblies.values()) {
            a.reset(tick);
        }
    }

    /**
     * Moves the point an assembly's arms turn about along the path.
     *
     * @param name Assembly to move; an unknown one is ignored.
     * @param from Starting distance ahead in ticks.
     * @param to Final distance ahead in ticks.
     * @param ticks Duration of the move in ticks.
     */
    public move(name: string, from: number, to: number, ticks: number): void {
        this.assemblies.get(name)?.move(from, to, ticks);
    }

    /**
     * Turns the arms and emits their particles.
     *
     * @param tick Song tick to advance to.
     * @param pathXfm Gives the path transform at a song tick.
     */
    public poll(tick: number, pathXfm: (tick: number) => Matrix43): void {
        for (const a of this.assemblies.values()) {
            a.poll(tick, pathXfm);
        }
    }
}
