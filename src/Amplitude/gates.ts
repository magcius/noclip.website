import { Node, World } from '../Frequency/scene.js';
import { childrenEndFrame } from './view.js';

const gateCount = 3;
const openStartFrame = 184320;
const wingDelayMs = 4680;
const holdOpenMs = 2000;

interface Gate {
    group: Node;
    fx: Node | null;
    length: number;
}

/** Opens a world's three end gates one after another and loops, as each path's unlock does. */
export class GateLoop {
    private gates: Gate[] = [];
    private sharedFx: Node | null;
    private wings: Node[];
    private cycle = 0;

    constructor(world: World) {
        this.sharedFx = world.find('Song_UnlockFX.view');
        this.wings = [
            world.find('song01_wingL_inside.mesh'),
            world.find('song01_wingR_inside.mesh'),
        ].filter((n): n is Node => n !== null);
        for (let i = 1; i <= gateCount; i++) {
            const group = world.find(`Group_song${i}.view`);
            if (group === null) {
                continue;
            }
            const id = String(i).padStart(2, '0');
            const length = Math.max(0, childrenEndFrame(group) - openStartFrame);
            this.gates.push({ group, fx: world.find(`Song${id}_UnlockFXinstance.view`), length });
        }
        this.cycle = this.gates.reduce((sum, g) => sum + g.length, 0) + holdOpenMs;
    }

    /** Whether the world has gates to open. */
    public get active(): boolean {
        return this.gates.length > 0 && this.cycle > holdOpenMs;
    }

    /**
     * Poses every gate.
     *
     * @param ms Time in milliseconds, wrapped to the open cycle.
     */
    public update(ms: number): void {
        if (!this.active) {
            return;
        }
        const t = ((ms % this.cycle) + this.cycle) % this.cycle;
        let start = 0;
        let anyOpen = false;
        let wingsOut = false;
        for (const g of this.gates) {
            const elapsed = t - start;
            const opening = elapsed >= 0;
            anyOpen ||= opening;
            g.group.showing = true;
            g.group.setFrame(openStartFrame + Math.min(Math.max(elapsed, 0), g.length));
            if (g.fx !== null) {
                g.fx.showing = opening;
                if (opening) {
                    g.fx.setFrame(elapsed);
                }
            }
            wingsOut ||= elapsed >= wingDelayMs;
            start += g.length;
        }
        for (const w of this.wings) {
            w.showing = wingsOut;
        }
        if (this.sharedFx !== null) {
            this.sharedFx.showing = anyOpen;
        }
    }
}
