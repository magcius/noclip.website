import * as F from '../Frequency/rnd.js';
import { MatAnimNode, Node, TransAnimNode, ViewNode } from '../Frequency/scene.js';

function lastFrame(keys: { frame: number }[]): number {
    return keys.length > 0 ? keys[keys.length - 1].frame : 0;
}

/**
 * Maps a filtered frame back through a node's scale filters.
 *
 * @param n Node whose filters to undo, last first.
 * @param f Frame after the filters.
 * @returns Frame before the filters. Filters with a zero scale are skipped.
 */
export function unfilterFrame(n: Node, f: number): number {
    for (let i = n.filters.length - 1; i >= 0; i--) {
        const flt = n.filters[i].filter;
        if (flt.type === F.FilterType.ScaleOffset && flt.params[0] !== 0) {
            f = (f - flt.params[1]) / flt.params[0];
        }
    }
    return f;
}

/**
 * Finds the last key frame of an animation node, before its filters.
 *
 * @param n Material animation, transform animation, or view node.
 * @returns Last key frame, or 0 for other node types or no keys.
 */
export function endFrame(n: Node): number {
    if (n instanceof MatAnimNode) {
        const k = n.keys;
        let end = Math.max(
            lastFrame(k.diffuse),
            lastFrame(k.ambient),
            lastFrame(k.emissive),
            lastFrame(k.specular),
            lastFrame(k.alpha),
        );
        for (const s of k.stages) {
            end = Math.max(
                end,
                lastFrame(s.trans),
                lastFrame(s.scale),
                lastFrame(s.rot),
                lastFrame(s.tex),
            );
        }
        return end;
    }
    if (n instanceof TransAnimNode) {
        const k = n.keys.amp ?? n.keys;
        return Math.max(lastFrame(k.transKeys), lastFrame(k.rotKeys), lastFrame(k.scaleKeys));
    }
    if (n instanceof ViewNode) {
        return childrenEndFrame(n);
    }
    return 0;
}

/**
 * Finds the last frame of a node's anims.
 *
 * @param n Node whose anims to scan.
 * @returns Last frame in the node's frames, or 0 with no anims.
 */
export function childrenEndFrame(n: Node): number {
    let end = 0;
    for (const a of n.anims) {
        end = Math.max(end, unfilterFrame(a, endFrame(a)));
    }
    return end;
}

/**
 * Shows or hides a view directly, as its visible range would.
 *
 * @param view View to show or hide.
 * @param inRange True to show the view and unfreeze its transform.
 */
export function setInRange(view: ViewNode, inRange: boolean): void {
    view.inRange = inRange;
    if (view.trans !== null) {
        view.trans.frozen = !inRange;
    }
}
