import {
    CamNode,
    MeshNode,
    Node,
    ParticleSysNode,
    TextNode,
    TransAnimNode,
    World,
} from '../Frequency/scene.js';
import { DataArray, DataNode, findArray } from './dta.js';

/** The two clocks trigger delays run on. */
export const enum TriggerClock {
    /** Song time in ticks. */
    Game = 0,
    /** Wall time in milliseconds. */
    Real = 1,
}

/** The engine state triggers read and write outside the scene graph. */
export interface TriggerHost {
    /**
     * Reads the current clear colour.
     *
     * @returns The live RGBA clear colour, written in place by the host.
     */
    getClearColor(): Float32Array;
    /**
     * Sets the clear colour.
     *
     * @param c RGBA components from 0 to 1; components past the fourth are ignored.
     */
    setClearColor(c: ArrayLike<number>): void;
    /**
     * Plays the arena beat for a note.
     *
     * @param note WORLD note letter of the beat.
     */
    handleBeat(note: string): void;
    /**
     * Moves the front end to another screen.
     *
     * @param screen Symbol of the destination screen.
     */
    changeScreen?(screen: string): void;
    /**
     * Blends the tunnel path onto an animation.
     *
     * @param anim Path animation to blend onto.
     * @param loop Whether the new path loops between `loopStart` and `loopEnd`.
     * @param useTime Whether the blend and the new path run on milliseconds instead of ticks.
     * @param length Blend length in ticks, or milliseconds when `useTime`.
     * @param start Clock value at which the blend begins.
     * @param frame Animation frame shown when the blend begins.
     * @param loopStart First frame of the loop.
     * @param loopEnd Frame at which the loop wraps back to `loopStart`.
     */
    blendToPath?(
        anim: TransAnimNode,
        loop: boolean,
        useTime: boolean,
        length: number,
        start: number,
        frame: number,
        loopStart: number,
        loopEnd: number,
    ): void;
    /**
     * Sets the arena end sequence length.
     *
     * @param ms Sequence length in milliseconds.
     * @param command Sequence the length applies to (`unlock`, `boss`, or `all`).
     */
    arenaDoneIn?(ms: number, command: string): void;
    /**
     * Moves the pivot of a particle arm assembly along the tunnel.
     *
     * @param name Node title of the arm assembly.
     * @param from Starting pivot distance in ticks ahead of the current tick.
     * @param to Final pivot distance in ticks ahead of the current tick.
     * @param ticks Duration of the move in ticks.
     */
    moveParticleArms?(name: string, from: number, to: number, ticks: number): void;
    /**
     * Shows a pose on a FreQ.
     *
     * @param player Index of the player whose FreQ poses.
     * @param pose Pose symbol.
     */
    avatarInstrument?(player: number, pose: string): void;
    /**
     * Plays a body clip on a FreQ.
     *
     * @param player Index of the player whose FreQ animates.
     * @param clip Clip symbol.
     * @param oneShot Whether the clip plays once instead of looping.
     */
    avatarBodyAnimate?(player: number, clip: string, oneShot: boolean): void;
    /**
     * Passes a gem catch to a FreQ.
     *
     * @param player Index of the player whose FreQ reacts.
     * @param lane Lane of the caught gem.
     * @param restartPose Whether the FreQ restarts its current pose.
     */
    avatarGemCatch?(player: number, lane: number, restartPose: boolean): void;
}

interface Action {
    delay: number;
    clock: TriggerClock;
    exec(mgr: TriggerMgr): void;
    poll?(mgr: TriggerMgr): boolean;
}

interface Condition {
    negate: boolean;
    test(mgr: TriggerMgr): boolean;
}

interface Handler {
    conditions: Condition[][];
    actions: Action[];
}

const degToRad = Math.PI / 180;
const ruleSetDuel = 3;
const blendLoopArgs = 5;
const arenaDoneInArgs = 3;
const avatarArgsWithOption = 3;
const eventLane = 5;
const lcgMul = 1103515245;
const lcgAdd = 12345;
const lcgMod = 0x80000000;

function num(a: DataArray, i: number, fallback = 0): number {
    const v = a[i];
    return typeof v === 'number' ? v : fallback;
}

function sym(a: DataArray, i: number): string {
    const v = a[i];
    return typeof v === 'string' ? v : '';
}

/** Runs the arena and tunnel trigger files against synthesised game events. */
export class TriggerMgr {
    /** Current time per clock, indexed by `TriggerClock`. */
    public time: number[] = [0, 0];
    /** Clock of the action being started or polled. */
    public clock = TriggerClock.Game;
    /** WORLD note letter of the current beat event. */
    public note = '';
    /** Lane of the current gem event, or -1. */
    public gemPos = -1;
    /** Player index of the current event. */
    public player = 0;
    /** Instrument of the current event, or -1. */
    public instrument = -1;
    /** Music mode tested by `music_mode` conditions. */
    public mode = 0;
    /** Game state tested by `game_state` conditions. */
    public gameState = 0;
    /** Rule set tested by `rule_set` conditions. Path blends do not run in a duel. */
    public ruleSet = 0;
    /** Distance down the tunnel tested by `distance` conditions. */
    public distance = 0;
    /** Pseudo-random value in [0, 1), redrawn on every `setTime`. */
    public random = 0;
    /** Current front end screen. */
    public screen = '';
    /** Front end screen before the last change. */
    public oldScreen = '';
    /** Current front end panel. */
    public panel = '';
    /** Current front end component. */
    public component = '';
    /** Text of the last lyric event, shown by `change_lyric` actions. */
    public lyric = '';
    private seed = 1;
    private events = new Map<string, Handler[]>();
    private scheduled: { action: Action; time: number }[][] = [[], []];
    private running: { action: Action; state: unknown }[] = [];

    constructor(
        private world: World,
        private host: TriggerHost,
        private paths: boolean[],
    ) {}

    /**
     * Adds every trigger of a compiled trigger file.
     *
     * @param file Parsed DTA root of the trigger file; entries that are not triggers are skipped.
     */
    public load(file: DataArray): void {
        for (const t of file) {
            if (!Array.isArray(t) || typeof t[0] !== 'string') {
                continue;
            }
            const handler: Handler = { conditions: [], actions: [] };
            for (const part of t.slice(1)) {
                if (Array.isArray(part) && part[0] === 'conditions') {
                    handler.conditions.push(this.parseConditions(part));
                }
            }
            const actions = findArray(t, 'actions');
            if (actions !== null) {
                handler.actions = this.parseActions(actions);
            }
            const list = this.events.get(t[0]) ?? [];
            list.push(handler);
            this.events.set(t[0], list);
        }
    }

    private parseConditions(a: DataArray): Condition[] {
        const out: Condition[] = [];
        let negate = false;
        for (const c of a.slice(1)) {
            if (!Array.isArray(c)) {
                negate = true;
                continue;
            }
            const test = this.condition(c);
            if (test !== null) {
                out.push({ negate, test });
            } else {
                out.push({ negate, test: () => false });
            }
            negate = false;
        }
        return out;
    }

    private condition(c: DataArray): ((m: TriggerMgr) => boolean) | null {
        const n1 = num(c, 1);
        const n2 = num(c, 2);
        switch (c[0]) {
            case 'note':
                return (m) => m.note === sym(c, 1)[0];
            case 'gem_pos':
                return (m) => m.gemPos === n1;
            case 'instrument':
                return (m) => m.instrument === n1;
            case 'music_mode':
                return (m) => m.mode === n1;
            case 'distance':
                return (m) => n1 <= m.distance && m.distance <= n2;
            case 'random':
                return (m) => n1 <= m.random && m.random < n2;
            case 'game_state':
                return (m) => m.gameState === n1;
            case 'rule_set':
                return (m) => m.ruleSet === n1;
            case 'path_already_unlocked':
                return () => n1 < this.paths.length && this.paths[n1];
            case 'path_exists':
                return () => n1 < this.paths.length;
            case 'screen':
                return (m) => m.screen === sym(c, 1);
            case 'old_screen':
                return (m) => m.oldScreen === sym(c, 1);
            case 'panel':
                return (m) => m.panel === sym(c, 1);
            case 'component':
                return (m) => m.component === sym(c, 1);
            case 'showing': {
                const node = this.world.find(sym(c, 1));
                return () => node?.showing ?? false;
            }
            default:
                return null;
        }
    }

    private parseActions(a: DataArray): Action[] {
        const out: Action[] = [];
        let delay = 0;
        let clock = TriggerClock.Game;
        for (const x of a.slice(1)) {
            if (typeof x === 'number') {
                delay = x;
            } else if (x === 'realtime') {
                clock = TriggerClock.Real;
            } else if (Array.isArray(x)) {
                const act = this.action(x);
                if (act !== null) {
                    out.push({ ...act, delay, clock });
                }
                delay = 0;
            }
        }
        return out;
    }

    private findNode(name: DataNode): Node | null {
        return typeof name === 'string' ? this.world.find(name) : null;
    }

    private action(a: DataArray): Omit<Action, 'delay' | 'clock'> | null {
        const target = this.findNode(a[1]);
        switch (a[0]) {
            case 'animate': {
                if (target === null) {
                    return null;
                }
                const duration = num(a, 2);
                const hasStart = a.length >= 4;
                const start0 = num(a, 3);
                let start = 0;
                let startTime = 0;
                return {
                    exec: (m) => {
                        start = hasStart ? start0 : target.frame;
                        if (duration === 0) {
                            target.setFrame(start);
                            return;
                        }
                        startTime = m.time[m.clock];
                        m.addRunning(this.current!);
                    },
                    poll: (m) => {
                        const elapsed = Math.min(m.time[m.clock] - startTime, duration);
                        target.setFrame(elapsed + start);
                        return elapsed === duration;
                    },
                };
            }
            case 'animate_to': {
                if (target === null) {
                    return null;
                }
                const to = num(a, 2);
                const duration = num(a, 3);
                const curve = num(a, 4);
                const loops = a.length >= 6;
                const loopLength = num(a, 5);
                const wrap = (f: number) => ((f % loopLength) + loopLength) % loopLength;
                let from = 0;
                let dest = 0;
                let t0 = 0;
                let t1 = 0;
                const interp = (x: number) => {
                    const u = t1 > t0 ? Math.min(Math.max((x - t0) / (t1 - t0), 0), 1) : 1;
                    const linear = 0;
                    const invExp = 1;
                    const w =
                        curve === linear
                            ? u
                            : curve === invExp
                              ? 1 - Math.pow(1 - u, 2)
                              : 0.5 + Math.atan((u * 2 - 1) * 10) / (2 * Math.atan(10));
                    return from + (dest - from) * w;
                };
                return {
                    exec: (m) => {
                        t0 = m.time[m.clock];
                        t1 = t0 + duration;
                        from = target.frame;
                        dest = to;
                        if (loops) {
                            from = wrap(from);
                            const w = wrap(to);
                            dest = w;
                            if (w < from && w + loopLength - from < from - w) {
                                dest = w + loopLength;
                            } else if (from < w && from + loopLength - w < w - from) {
                                dest = w - loopLength;
                            }
                        }
                        m.addRunning(this.current!);
                    },
                    poll: (m) => {
                        const now = Math.min(m.time[m.clock], t1);
                        let f = interp(now);
                        if (loops) {
                            f = wrap(f);
                        }
                        target.setFrame(f);
                        return now === t1;
                    },
                };
            }
            case 'change_lyric': {
                if (!(target instanceof TextNode)) {
                    return null;
                }
                return { exec: (m) => target.setText(m.lyric) };
            }
            case 'show':
            case 'hide': {
                if (target === null) {
                    return null;
                }
                const show = a[0] === 'show';
                return {
                    exec: () => {
                        target.showing = show;
                    },
                };
            }
            case 'set_mat': {
                const mat = typeof a[1] === 'string' ? this.world.mat(a[1]) : null;
                if (mat === null) {
                    return null;
                }
                const color = (k: string) => {
                    const c = findArray(a, k);
                    return c === null
                        ? null
                        : c.slice(1).filter((x): x is number => typeof x === 'number');
                };
                const base = color('base_color');
                const light = color('light_color');
                const edge = color('edge_color');
                const alpha = color('alpha');
                return {
                    exec: () => {
                        if (light !== null) {
                            mat.ambient.set(light.slice(0, 4));
                        }
                        if (edge !== null) {
                            mat.specular.set(edge.slice(0, Math.min(4, mat.specular.length)));
                        }
                        if (base !== null) {
                            mat.diffuse.set(base.slice(0, 4));
                        }
                        if (alpha !== null && alpha.length > 0) {
                            mat.diffuse[3] = alpha[0];
                        }
                    },
                };
            }
            case 'set_anim': {
                if (target === null || target.filters.length === 0) {
                    return null;
                }
                const get = (k: string) => {
                    const v = findArray(a, k)?.[1];
                    return typeof v === 'number' ? v : null;
                };
                const scale = get('scale');
                const offset = get('offset');
                const min = get('min');
                const max = get('max');
                return {
                    exec: () => {
                        const p = target.filters[0].filter.params;
                        if (scale !== null) {
                            if (offset === null) {
                                p[1] = target.frame * (p[0] - scale) + p[1];
                            }
                            p[0] = scale;
                        }
                        if (offset !== null) {
                            p[1] = offset;
                        }
                        if (min !== null) {
                            p[0] = min;
                        }
                        if (max !== null) {
                            p[1] = max;
                        }
                    },
                };
            }
            case 'set_mesh': {
                const matName = findArray(a, 'mat')?.[1];
                const mat = typeof matName === 'string' ? this.world.mat(matName) : null;
                if (!(target instanceof MeshNode) || mat === null) {
                    return null;
                }
                return {
                    exec: () => {
                        target.mat = mat;
                    },
                };
            }
            case 'background': {
                const color = [num(a, 1), num(a, 2), num(a, 3), 1];
                const duration = num(a, 4);
                let startTime = 0;
                let start = new Float32Array(4);
                return {
                    exec: (m) => {
                        startTime = m.time[m.clock];
                        start = this.host.getClearColor().slice();
                        m.addRunning(this.current!);
                    },
                    poll: (m) => {
                        const elapsed = m.time[m.clock] - startTime;
                        if (duration <= elapsed) {
                            this.host.setClearColor(color);
                            return true;
                        }
                        const t = elapsed / duration;
                        this.host.setClearColor(color.map((c, i) => c * t + start[i] * (1 - t)));
                        return false;
                    },
                };
            }
            case 'set_cam': {
                if (!(target instanceof CamNode)) {
                    return null;
                }
                const get = (k: string) => {
                    const v = findArray(a, k)?.[1];
                    return typeof v === 'number' ? v : null;
                };
                const near = get('near');
                const far = get('far');
                const fov = get('fov');
                return {
                    exec: () => {
                        if (near !== null) {
                            target.data.near = near;
                        }
                        if (far !== null) {
                            target.data.far = far;
                        }
                        if (fov !== null) {
                            target.data.fov = fov * degToRad;
                        }
                    },
                };
            }
            case 'add_anim':
            case 'remove_anim': {
                const parent = this.findNode(a[2]);
                if (target === null || parent === null) {
                    return null;
                }
                const add = a[0] === 'add_anim';
                return {
                    exec: () => {
                        parent.anims = parent.anims.filter((n) => n !== target);
                        if (add) {
                            parent.anims.push(target);
                        }
                    },
                };
            }
            case 'meta_change_screen': {
                const screen = sym(a, 1);
                return { exec: () => this.host.changeScreen?.(screen) };
            }
            case 'gfx_handle_beat':
                return { exec: (m) => this.host.handleBeat(m.note) };
            case 'blend_to_path': {
                const anim = this.findNode(a[2]);
                if (!(anim instanceof TransAnimNode)) {
                    return null;
                }
                const length = num(a, 1);
                const frame = num(a, 3);
                const loop = a.length >= blendLoopArgs;
                const loopStart = num(a, 4);
                const loopEnd = num(a, 5);
                return {
                    exec: (m) => {
                        if (m.ruleSet !== ruleSetDuel) {
                            this.host.blendToPath?.(
                                anim,
                                loop,
                                m.clock === TriggerClock.Real,
                                length,
                                m.time[m.clock],
                                frame,
                                loopStart,
                                loopEnd,
                            );
                        }
                    },
                };
            }
            case 'move_particle_arms': {
                const name = sym(a, 1);
                const from = num(a, 2);
                const to = num(a, 3);
                const ticks = num(a, 4);
                return { exec: () => this.host.moveParticleArms?.(name, from, to, ticks) };
            }
            case 'set_particles': {
                if (!(target instanceof ParticleSysNode)) {
                    return null;
                }
                const duration = num(a, 2);
                const pair = (k: string) => {
                    const v = findArray(a, k);
                    return v === null ? null : [num(v, 1), num(v, 2)];
                };
                const life = pair('life');
                const speed = pair('speed');
                const size = pair('size');
                const emitRate = pair('emit_rate');
                const maxParticles = findArray(a, 'max_particles');
                const matName = findArray(a, 'mat')?.[1];
                const mat = typeof matName === 'string' ? this.world.mat(matName) : null;
                const pos = findArray(a, 'pos');
                const corner = (i: number) => {
                    const c = pos?.[i];
                    return Array.isArray(c) ? [num(c, 0), num(c, 1), num(c, 2)] : null;
                };
                const posLow = corner(1);
                const posHigh = corner(2);
                const d = target.data;
                const moves: { to: number[]; at: Float32Array; from: number[] }[] = [];
                const pairs: [number[] | null, Float32Array][] = [
                    [life, d.life],
                    [speed, d.speed],
                    [size, d.size],
                    [emitRate, target.emitRate],
                    [posLow, d.posLow],
                    [posHigh, d.posHigh],
                ];
                for (const [to, at] of pairs) {
                    if (to !== null) {
                        moves.push({ to, at, from: [] });
                    }
                }
                let startTime = 0;
                return {
                    exec: (m) => {
                        startTime = m.time[m.clock];
                        for (const mv of moves) {
                            mv.from = Array.from(mv.at);
                        }
                        if (maxParticles !== null) {
                            target.setNumParticles(num(maxParticles, 1));
                        }
                        if (mat !== null) {
                            target.mat = mat;
                        }
                        m.addRunning(this.current!);
                    },
                    poll: (m) => {
                        const t =
                            duration !== 0
                                ? Math.min((m.time[m.clock] - startTime) / duration, 1)
                                : 1;
                        for (const mv of moves) {
                            mv.at.set(mv.to.map((x, i) => (x - mv.from[i]) * t + mv.from[i]));
                        }
                        return t === 1;
                    },
                };
            }
            case 'avatar_instrument': {
                const pose = sym(a, 1);
                return { exec: (m) => this.host.avatarInstrument?.(m.player, pose) };
            }
            case 'avatar_body_animate': {
                const clip = sym(a, 1);
                const oneShot = a.length >= avatarArgsWithOption && num(a, 2) !== 0;
                return { exec: (m) => this.host.avatarBodyAnimate?.(m.player, clip, oneShot) };
            }
            case 'avatar_gem_catch': {
                const restartPose = num(a, 1) !== 0;
                const lane = a.length >= avatarArgsWithOption ? num(a, 2) : eventLane;
                return {
                    exec: (m) =>
                        this.host.avatarGemCatch?.(
                            m.player,
                            lane === eventLane ? m.gemPos : lane,
                            restartPose,
                        ),
                };
            }
            case 'arena_done_in': {
                if (
                    a.length !== arenaDoneInArgs ||
                    typeof a[1] !== 'number' ||
                    typeof a[2] !== 'string'
                ) {
                    return null;
                }
                const ms = a[1];
                const command = a[2];
                return { exec: () => this.host.arenaDoneIn?.(ms, command) };
            }
            default:
                return null;
        }
    }

    private current: Action | null = null;

    private start(action: Action): void {
        this.clock = action.clock;
        if (action.delay <= 0) {
            this.current = action;
            action.exec(this);
            return;
        }
        const time = action.delay + this.time[this.clock];
        const list = this.scheduled[this.clock];
        let i = 0;
        while (i < list.length && !(time < list[i].time)) {
            i++;
        }
        list.splice(i, 0, { action, time });
    }

    /** Drops every scheduled and running action. */
    public reset(): void {
        this.scheduled = [[], []];
        this.running = [];
    }

    /**
     * Polls an action every frame until the action reports completion.
     *
     * @param action Action to poll; adding it again restarts its state.
     */
    public addRunning(action: Action): void {
        this.running = this.running.filter((r) => r.action !== action);
        this.running.push({ action, state: null });
    }

    /**
     * Starts the actions of every handler of an event whose conditions pass.
     *
     * @param event Event symbol; an event without handlers does nothing.
     */
    public fire(event: string): void {
        for (const h of this.events.get(event) ?? []) {
            if (
                h.conditions.length > 0 &&
                !h.conditions.some((group) => group.every((c) => c.negate !== c.test(this)))
            ) {
                continue;
            }
            for (const a of h.actions) {
                this.start(a);
            }
        }
    }

    /**
     * Stores a lyric and fires the lyric event.
     *
     * @param text Lyric text, empty to clear the lyric panels.
     */
    public lyricEvent(text: string): void {
        this.lyric = text;
        this.fire('lyric');
    }

    /**
     * Advances both clocks and fires the time event.
     *
     * @param tick Song time in ticks.
     * @param ms Wall time in milliseconds.
     * @param distance Song progress from 0 to 1, tested by `distance` conditions.
     */
    public setTime(tick: number, ms: number, distance: number): void {
        this.time[TriggerClock.Game] = tick;
        this.time[TriggerClock.Real] = ms;
        this.distance = distance;
        this.seed = (Math.imul(this.seed, lcgMul) + lcgAdd) % lcgMod;
        this.random = Math.abs(this.seed) / lcgMod;
        this.fire('time');
    }

    /** Runs due scheduled actions, then polls running ones. */
    public poll(): void {
        for (const clock of [TriggerClock.Game, TriggerClock.Real]) {
            this.clock = clock;
            const list = this.scheduled[clock];
            while (list.length > 0 && list[0].time <= this.time[clock]) {
                const { action } = list.shift()!;
                this.current = action;
                action.exec(this);
            }
        }
        this.running = this.running.filter((r) => {
            this.clock = r.action.clock;
            return !r.action.poll!(this);
        });
    }
}
