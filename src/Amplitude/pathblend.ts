import { Matrix43 } from '../Frequency/rnd.js';
import { TransAnimNode } from '../Frequency/scene.js';
import { TnlPath, interpBasis, lerp } from './tunnel.js';

interface Segment {
    path: TnlPath;
    loop: boolean;
    useTime: boolean;
    offset: number;
    loopStart: number;
    loopEnd: number;
}

const blendDone = 1;

function segment(
    anim: TransAnimNode | null,
    loop = false,
    useTime = false,
    offset = 0,
    loopStart = 0,
    loopEnd = 0,
): Segment {
    return { path: new TnlPath(anim), loop, useTime, offset, loopStart, loopEnd };
}

function segmentXfm(s: Segment, tick: number, time: number): Matrix43 {
    let frame = (s.useTime ? time : tick) + s.offset;
    if (s.loop && s.loopStart < frame) {
        const span = s.loopEnd - s.loopStart;
        let inLoop = (frame - s.loopStart) % span;
        if (inLoop < 0) {
            inLoop += span;
        }
        frame = s.loopStart + inLoop;
    }
    return s.path.xfm(frame);
}

/** A tunnel path that can blend from the animation it follows onto another. */
export class BlendedPath extends TnlPath {
    private from: Segment = segment(null);
    private to: Segment;
    private blendStart = 0;
    private blendEnd = 0;
    private blending = false;

    constructor(
        anim: TransAnimNode | null,
        /** Milliseconds per tick, for segments driven by time. */
        public msPerTick: number,
    ) {
        super(anim);
        this.to = segment(anim);
    }

    /**
     * Follows an animation from frame 0 at once, with no blend.
     *
     * @param anim Path animation to follow, or null for an identity path.
     */
    public set(anim: TransAnimNode | null): void {
        this.from = segment(null);
        this.to = segment(anim);
        this.blending = false;
    }

    /**
     * Blends from the current path onto another animation.
     *
     * @param anim Path animation to blend onto.
     * @param loop True to loop `anim` between `loopStart` and `loopEnd`.
     * @param useTime True to drive `anim` and the blend in milliseconds rather than ticks.
     * @param length Blend duration in ticks, or milliseconds when `useTime`.
     * @param start Tick, or millisecond when `useTime`, at which the blend starts.
     * @param frame Frame of `anim` at `start`.
     * @param loopStart Frame at which the loop starts.
     * @param loopEnd Frame at which the loop wraps back to `loopStart`.
     */
    public blendTo(
        anim: TransAnimNode,
        loop: boolean,
        useTime: boolean,
        length: number,
        start: number,
        frame: number,
        loopStart: number,
        loopEnd: number,
    ): void {
        this.from = this.to;
        this.to = segment(anim, loop, useTime, frame - start, loopStart, loopEnd);
        this.blendStart = start;
        this.blendEnd = start + length;
        this.blending = true;
    }

    private blend(x: number): number {
        if (!this.blending || x >= this.blendEnd) {
            return blendDone;
        }
        if (x <= this.blendStart) {
            return 0;
        }
        return (x - this.blendStart) / (this.blendEnd - this.blendStart);
    }

    /**
     * Gives the path frame.
     *
     * @param tick Song tick.
     * @returns Path transform, blended while a blend runs.
     */
    public override xfm(tick: number): Matrix43 {
        const time = tick * this.msPerTick;
        const blend = this.blend(this.to.useTime ? time : tick);
        const m = segmentXfm(this.to, tick, time);
        if (!(blend < blendDone)) {
            return m;
        }
        const from = segmentXfm(this.from, tick, time);
        for (let c = 9; c < 12; c++) {
            m[c] = lerp(from[c], m[c], blend);
        }
        interpBasis(from, m, m, blend);
        return m;
    }
}
