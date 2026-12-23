import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { mat4, vec3 } from 'gl-matrix';

/** Placement of an object in an Interstate '76 mission. */
export interface MSNObject {
    /** Asset or marker identifier from the mission. */
    name: string;
    /** Placement flags, including the player vehicle flag. */
    flags: number;
    /** Mission object category used for shadow rendering. */
    objectType: number;
    /** Nine rotation coefficients for transforming model coordinates into world coordinates. */
    rotation: number[];
    /** Object origin in game world coordinates. */
    position: vec3;
}

/** Left and right boundaries at one point along a road. */
export interface RoadCrossSection {
    /** World X coordinate of the left edge. */
    lx: number;
    /** World Z coordinate of the left edge. */
    lz: number;
    /** World X coordinate of the right edge. */
    rx: number;
    /** World Z coordinate of the right edge. */
    rz: number;
}

/** Consecutive cross sections from a single mission road. */
export interface RoadSegment {
    /** Road surface material index. */
    material: number;
    /** Cross sections ordered along the road. */
    points: RoadCrossSection[];
    /** Whether the first cross section is the start of the source road. */
    startsRoad: boolean;
    /** Whether the last cross section is the end of the source road. */
    endsRoad: boolean;
}

/** Terrain layout, objects and roads for an Interstate '76 mission. */
export interface MSN {
    /** Number of terrain zones available to the zone map. */
    zoneCount: number;
    /** Terrain zone index at each grid position, with 255 for an empty position. */
    zmap: Uint8Array;
    /** Object and marker placements in mission order. */
    objects: MSNObject[];
    /** Road strips grouped by source segment and material. */
    roads: RoadSegment[];
    /** Asset references from the mission world definition. */
    worldRefs: string[];
    /** Mission time of day in hours on a 24-hour clock. */
    hour: number;
}

/** Number of zones along each axis of the mission grid. */
export const ZMAP_DIM = 80;

/** Payload of a tagged record within a mission or model definition. */
interface Chunk {
    /** Record identifier without trailing padding. */
    tag: string;
    /** First payload byte relative to the input view. */
    offs: number;
    /** Payload length in bytes, excluding the header. */
    length: number;
}

/**
 * Scans consecutive chunks until the first invalid length.
 * @param view Binary view of the enclosing record.
 * @param start First byte to scan in the view.
 * @param end Exclusive end of the scan in bytes.
 * @returns Complete chunks in file order.
 */
export function readChunks(view: DataView, start: number, end: number): Chunk[] {
    const out: Chunk[] = [];
    let p = start;
    while (p + 8 <= end) {
        const tag = String.fromCharCode(
            view.getUint8(p),
            view.getUint8(p + 1),
            view.getUint8(p + 2),
            view.getUint8(p + 3),
        )
            .replace(/\0+$/, '')
            .trimEnd();
        const size = view.getUint32(p + 4, true);
        if (size < 8 || p + size > end) {
            break;
        }
        out.push({ tag, offs: p + 8, length: size - 8 });
        p += size;
    }
    return out;
}

/**
 * Selects directional lighting for a three-hour interval.
 * @param hour Mission time in hours on a 24-hour clock.
 * @returns Horizontal and vertical direction components, strength and daylight flag.
 */
export function missionLight(hour: number) {
    const slot = Math.floor(((hour + 2) % 24) / 3);
    const angle = ([30, 70, 75, 55, 10, 45, 70, 75][slot] * Math.PI) / 180;
    return {
        x: Math.sin(angle),
        y: Math.cos(angle),
        strength: [0.09375, 0.03125, 0.625, 1, 1, 1, 1, 1][slot],
        daylight: slot >= 2,
    };
}

/**
 * Reads an Interstate '76 mission.
 * @param buffer MSN file bytes.
 * @returns Terrain zones, object placements, roads, time of day and asset references.
 */
export function parseMSN(buffer: ArrayBufferSlice): MSN {
    const view = buffer.createDataView();
    const top = readChunks(view, 0, buffer.byteLength);

    let hour = 15;
    let zoneCount = 0;
    let zmap = new Uint8Array(ZMAP_DIM * ZMAP_DIM).fill(0xff);
    const objects: MSNObject[] = [];
    const roads: RoadSegment[] = [];
    const worldRefs: string[] = [];

    for (const c of top) {
        if (c.tag === 'TDEF') {
            for (const t of readChunks(view, c.offs, c.offs + c.length)) {
                if (t.tag === 'ZMAP') {
                    zoneCount = view.getUint8(t.offs);
                    zmap = buffer
                        .subarray(t.offs + 1, ZMAP_DIM * ZMAP_DIM)
                        .createTypedArray(Uint8Array);
                }
            }
        } else if (c.tag === 'ODEF') {
            for (const o of readChunks(view, c.offs, c.offs + c.length)) {
                if (o.tag === 'OBJ') {
                    let name = '';
                    for (let i = 0; i < 8; i++) {
                        const ch = view.getUint8(o.offs + i) & 0x7f;
                        if (ch === 0) {
                            break;
                        }
                        name += String.fromCharCode(ch);
                    }
                    name = name.trim();
                    const rotation: number[] = [];
                    for (let i = 0; i < 9; i++) {
                        rotation.push(view.getFloat32(o.offs + 8 + i * 4, true));
                    }
                    const px = view.getFloat32(o.offs + 8 + 36 + 0, true);
                    const py = view.getFloat32(o.offs + 8 + 36 + 4, true);
                    const pz = view.getFloat32(o.offs + 8 + 36 + 8, true);
                    const flags = o.length >= 100 ? view.getUint32(o.offs + 96, true) : 0;
                    const objectType = o.length >= 96 ? view.getUint32(o.offs + 92, true) : 0;
                    objects.push({
                        name,
                        flags,
                        objectType,
                        rotation,
                        position: vec3.fromValues(px, py, pz),
                    });
                }
            }
        } else if (c.tag === 'RDEF') {
            for (const r of readChunks(view, c.offs, c.offs + c.length)) {
                if (r.tag === 'RSEG') {
                    const material = view.getInt32(r.offs + 0, true);
                    const count = view.getUint32(r.offs + 4, true);
                    const base = r.offs + 8;
                    const seg: RoadCrossSection[] = [];
                    for (let i = 0; i < count; i++) {
                        const o = base + i * 24;
                        seg.push({
                            lx: view.getFloat32(o + 0, true),
                            lz: view.getFloat32(o + 8, true),
                            rx: view.getFloat32(o + 12, true),
                            rz: view.getFloat32(o + 20, true),
                        });
                    }
                    let batch = count - 1;
                    while (batch > 24) {
                        batch = Math.ceil(batch / 2);
                    }
                    let start = 0;
                    while (count - 1 - start > batch + 4) {
                        roads.push({
                            material,
                            points: seg.slice(start, start + batch + 1),
                            startsRoad: start === 0,
                            endsRoad: false,
                        });
                        start += batch;
                    }
                    if (count - 1 - start > 1) {
                        roads.push({
                            material,
                            points: seg.slice(start),
                            startsRoad: start === 0,
                            endsRoad: true,
                        });
                    }
                }
            }
        } else if (c.tag === 'WDEF') {
            for (const w of readChunks(view, c.offs, c.offs + c.length)) {
                if (w.tag === 'WRLD') {
                    if (w.length >= 151) {
                        hour = view.getUint32(w.offs + 147, true) % 24;
                    }
                    let s = '';
                    for (let i = 0; i < w.length; i++) {
                        const ch = view.getUint8(w.offs + i);
                        if (ch >= 0x20 && ch < 0x7f) {
                            s += String.fromCharCode(ch);
                        } else {
                            if (s.length >= 5 && s.includes('.')) {
                                worldRefs.push(s);
                            }
                            s = '';
                        }
                    }
                }
            }
        }
    }

    return { zoneCount, zmap, objects, roads, worldRefs, hour };
}

/**
 * Writes a placed object's rotation and translation to a matrix.
 * @param dst Matrix to overwrite.
 * @param obj Mission object in world coordinates.
 */
export function objectWorldMatrix(dst: mat4, obj: MSNObject): void {
    const r = obj.rotation;
    mat4.set(
        dst,
        r[0],
        r[1],
        r[2],
        0,
        r[3],
        r[4],
        r[5],
        0,
        r[6],
        r[7],
        r[8],
        0,
        obj.position[0],
        obj.position[1],
        obj.position[2],
        1,
    );
}
