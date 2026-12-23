import { vec3 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { XG1, findStartLineNode, readTrackRegion, type Dialect } from './Level.js';

import type { GridStart } from './StartingGrid.js';

/** Camera clipping, fog color and background layers sampled at a track position. */
export interface FogSample {
    /** Near clipping distance in game units. */
    near: number;
    /** Far clipping distance in game units. */
    far: number;
    /** Terrain fog start in the game's normalized fog range. */
    start: number;
    /** Separate fog start used by racers and track effects when present. */
    objectStart?: number;
    /** Optional whitening factor applied by the track environment. */
    whiteness?: number;
    /** Red fog color channel in byte units. */
    red: number;
    /** Green fog color channel in byte units. */
    green: number;
    /** Blue fog color channel in byte units. */
    blue: number;
    /** Secondary grid texture slot when the path selects one. */
    gridSlot?: number;
    /** Opacity of the selected grid in byte units. */
    gridOpacity?: number;
    /** Sky texture slot when the path selects one. */
    skySlot?: number;
    /** Opacity of the selected sky in byte units. */
    skyOpacity?: number;
}

const defaultFog: FogSample = { near: 160, far: 20000, start: 950, red: 0, green: 0, blue: 30 };

/** Samples XG1 fog between successive planes around the circuit. */
export class TrackFog {
    private plane = 1;
    private planes: DataView | null = null;
    private last = 0;
    private sample = { ...defaultFog };

    /**
     * Locates the plane table in the XG1 track region.
     * @param rom XG1 track bytes containing the level header.
     * @param base Byte offset of the level header.
     */
    constructor(rom: ArrayBufferSlice, base: number) {
        const region = readTrackRegion(rom, base, XG1);
        if (region === null) {
            return;
        }
        const header = rom.createDataView();
        const root = header.getUint32(base + 0x30) - header.getUint32(base + 0x1c);
        const data = region.createDataView();
        const table = data.getUint32(root + 0x28) & 0xffffff;
        this.last = data.getInt16(root + 0x2c);
        if (table !== 0 && this.last > 0) {
            this.planes = region.createDataView(table, (this.last + 1) * 32);
        }
    }

    /**
     * Interpolates fog across the two planes bracketing a point.
     * @param x X coordinate in native track units.
     * @param y Y coordinate in native track units.
     * @param z Z coordinate in native track units.
     * @returns Current fog sample, or the default environment for tracks without planes.
     */
    public at(x: number, y: number, z: number): FogSample {
        const data = this.planes;
        if (data === null) {
            return defaultFog;
        }
        const distance = (i: number) => {
            const p = i * 32;
            return (
                (x - data.getInt32(p)) * data.getFloat32(p + 12) +
                (y - data.getInt32(p + 4)) * data.getFloat32(p + 16) +
                (z - data.getInt32(p + 8)) * data.getFloat32(p + 20)
            );
        };
        let i = this.plane;
        let j = i;
        let a = distance(i);
        let b = a;
        for (let step = 0; step < this.last; step++) {
            if (a < 0) {
                j = i;
                b = a;
                i = i === 1 ? this.last : i - 1;
                a = distance(i);
            } else {
                j = i === this.last ? 1 : i + 1;
                b = distance(j);
                if (b >= 0) {
                    i = j;
                    a = b;
                    continue;
                }
            }
            if (a >= 0 && b < 0) {
                break;
            }
        }
        this.plane = i;
        const t = a === b ? 0 : Math.max(0, Math.min(1, a / (a - b)));
        const lerp = (u: number, v: number) => Math.trunc(u + (v - u) * t);
        i *= 32;
        j *= 32;
        this.sample.far = lerp(data.getInt16(i + 24), data.getInt16(j + 24));
        this.sample.start = lerp(data.getInt16(i + 26), data.getInt16(j + 26));
        this.sample.red = lerp(data.getUint8(i + 28), data.getUint8(j + 28));
        this.sample.green = lerp(data.getUint8(i + 29), data.getUint8(j + 29));
        this.sample.blue = lerp(data.getUint8(i + 30), data.getUint8(j + 30));
        return this.sample;
    }
}

/** One racing-line node with road orientation and environment data. */
interface PathNode {
    /** Node center in track coordinates. */
    pos: vec3;
    /** Authored road normal at the node. */
    up: vec3;
    /** Road width used for lateral placement. */
    width: number;
    /** Route and branch flags. */
    flags: number;
    /** Encoded index linking this node to another part of the racing line. */
    link: number;
    /** Environment settings at this node. */
    fog: FogSample;
}

/** A pair of connected racing-line nodes with their fog and facing data. */
interface PathSegment {
    /** Index of the preceding node. */
    previousIndex: number;
    /** Index of the following node. */
    nextIndex: number;
    /** Initial node of the sampled segment. */
    first: PathNode;
    /** Terminal node of the sampled segment. */
    next: PathNode;
    /** Environment at the following fog sample. */
    nextFog: FogSample;
    /** Forward normal of the initial sampling plane. */
    forward: vec3;
    /** Forward normal of the following sampling plane. */
    nextForward: vec3;
}

function forwardPlane(first: PathNode, next: PathNode): vec3 {
    const forward = vec3.sub(vec3.create(), next.pos, first.pos);
    vec3.cross(forward, first.up, forward);
    vec3.cross(forward, forward, first.up);
    return vec3.normalize(forward, forward);
}

function planeDistance(x: number, y: number, z: number, origin: vec3, forward: vec3): number {
    return (
        (x - origin[0]) * forward[0] + (y - origin[1]) * forward[1] + (z - origin[2]) * forward[2]
    );
}

/** Samples the route geometry for object placement, start grids and XG2 fog. */
export class PathFog {
    private startLine?: { first: PathNode; next: PathNode };
    private candidates = [
        new Map<number, PathNode>(),
        new Map<number, PathNode>(),
        new Map<number, PathNode>(),
    ];
    private routes = [
        new Map<number, PathSegment>(),
        new Map<number, PathSegment>(),
        new Map<number, PathSegment>(),
    ];
    private connectingSegments = [
        new Map<number, PathSegment>(),
        new Map<number, PathSegment>(),
        new Map<number, PathSegment>(),
    ];
    private sample: FogSample = { near: 40, far: 6000, start: 990, red: 0, green: 0, blue: 0 };

    /**
     * Decodes path candidates and the start-line segment for the track.
     * @param file Source resource containing the encoded data.
     * @param dialect Level format describing the source game's data layout.
     * @param trackIndex Native track index used by the resource tables.
     * @param region Decompressed track region containing the entity stream.
     */
    constructor(
        file: ArrayBufferSlice,
        dialect: Dialect,
        private trackIndex: number,
        region = readTrackRegion(file, 0, dialect),
    ) {
        if (!region) {
            return;
        }
        const header = file.createDataView();
        const little = dialect.littleEndian;
        const xg1 = dialect === XG1;
        const root =
            dialect.regionStructField === null
                ? 0
                : header.getUint32(dialect.regionStructField * 4, little) -
                  header.getUint32(dialect.regionFields[0] * 4, little);
        const data = region.createDataView();
        const table = data.getUint32(root + 0x38, little) & 0xffffff;
        if (!table) {
            return;
        }
        const nodes = new Map<number, PathNode>();
        function node(i: number): PathNode {
            let n = nodes.get(i);
            if (!n) {
                const at = table + (xg1 ? 28 : 56) * i;
                n = {
                    pos: vec3.fromValues(
                        data.getInt32(at, little),
                        data.getInt32(at + 4, little),
                        data.getInt32(at + 8, little),
                    ),
                    up: vec3.fromValues(
                        data.getInt16(at + 12, little),
                        data.getInt16(at + 14, little),
                        data.getInt16(at + 16, little),
                    ),
                    width: xg1 ? (data.getUint8(at + 26) + data.getUint8(at + 27)) * 16 : 0,
                    flags: xg1 ? 0 : data.getUint16(at + 22, little),
                    link: data.getUint16(at + 24, little),
                    fog: xg1
                        ? defaultFog
                        : {
                              near: 40,
                              far: data.getUint16(at + 34, little),
                              start: data.getUint8(at + 36) * 10,
                              red: data.getUint8(at + 28),
                              green: data.getUint8(at + 29),
                              blue: data.getUint8(at + 30),
                              gridSlot: data.getUint8(at + 42) & 3,
                              gridOpacity: data.getUint8(at + 42) & 0xfc,
                              skySlot: data.getUint8(at + 43) & 3,
                              skyOpacity: data.getUint8(at + 43) & 0xfc,
                          },
                };
                nodes.set(i, n);
            }
            return n;
        }

        let firstGameCandidates: Set<number> | undefined;
        if (xg1) {
            firstGameCandidates = new Set();
            for (let i = 1; !(node(i).link & 0x8000); i++) {
                for (let j = i; !firstGameCandidates.has(j); j = node(j).link) {
                    firstGameCandidates.add(j);
                }
            }
        }
        const line = xg1 ? null : findStartLineNode(data, table, little);
        if (line !== null) {
            this.startLine = { first: node(line), next: node(line + 1) };
        }
        const visited = new Set<number>();
        const pending = [1];
        while (pending.length) {
            const i = pending.pop()!;
            if (visited.has(i)) {
                continue;
            }
            visited.add(i);
            const link = node(i).link;
            if (link === 0x8000) {
                continue;
            }
            if (!(link & 0x8000)) {
                pending.push(i + 1);
            }
            pending.push(link & 0x7fff);
        }

        for (let route = 0; route < (xg1 ? 1 : 3); route++) {
            const mask = 4 << route;
            const nextIndex = (i: number) => {
                const link = node(i + 1).link;
                if (xg1) {
                    if (node(i).link === 0x8000) {
                        return -1;
                    }
                    return link > 0x8000 ? link & 0x7fff : i + 1;
                }
                if (link === 0x8000) {
                    const other = node(i).link;
                    return other !== i && !(node(other).flags & mask) ? other + 1 : -1;
                }
                if (!(node(i + 1).flags & mask) && link !== i + 1) {
                    return link;
                }
                return link & 0x8000 ? link & 0x7fff : i + 1;
            };
            const previousIndex = (i: number) => {
                const link = node(i - 1).link;
                if (xg1) {
                    if (link === 0x8000) {
                        return -1;
                    }
                    return link & 0x8000 ? link & 0x7fff : i - 1;
                }
                if (link === 0x8000) {
                    const other = node(i).link;
                    return other !== i && !(node(other).flags & mask) ? other - 1 : -1;
                }
                if (!(node(i - 1).flags & mask) && link !== i - 1) {
                    return link;
                }
                return link & 0x8000 ? link & 0x7fff : i - 1;
            };
            for (const i of visited) {
                const first = node(i);
                if (first.link & 0x8000) {
                    continue;
                }
                const active = xg1 || !!(first.flags & mask);
                if (active && !xg1) {
                    this.candidates[route].set(i, first);
                }
                const next = nextIndex(i);
                if (next < 0) {
                    continue;
                }
                const following = nextIndex(next);
                if (following < 0) {
                    continue;
                }
                (active ? this.routes : this.connectingSegments)[route].set(i, {
                    previousIndex: previousIndex(i),
                    nextIndex: next,
                    first,
                    next: node(next),
                    nextFog: node(i + 1).fog,
                    forward: forwardPlane(first, node(next)),
                    nextForward: forwardPlane(node(next), node(following)),
                });
            }
            if (firstGameCandidates) {
                for (const i of firstGameCandidates) {
                    if (this.routes[route].has(i)) {
                        this.candidates[route].set(i, node(i));
                    }
                }
            }
        }
    }

    private nearestNode(position: vec3, route: number): number {
        let start = -1;
        let nearest = Infinity;
        for (const [index, node] of this.candidates[route]) {
            const distance = vec3.squaredDistance(position, node.pos);
            if (distance < nearest) {
                nearest = distance;
                start = index;
            }
        }
        return start;
    }

    private placementSample(
        position: vec3,
        route: number,
        start = this.nearestNode(position, route),
    ) {
        const segments = this.routes[route];
        let alternate = -1;
        const project = (index: number, findBranch: boolean) => {
            for (let step = 0; step < segments.size; step++) {
                const segment = segments.get(index) ?? this.connectingSegments[route].get(index);
                const node = segment?.first ?? this.candidates[route].get(index);
                if (
                    node &&
                    findBranch &&
                    alternate < 0 &&
                    node.link !== index &&
                    this.candidates[route].has(node.link)
                ) {
                    alternate = node.link;
                }
                if (!segment) {
                    break;
                }
                const { first, next, forward, nextForward } = segment;
                const from = planeDistance(
                    position[0],
                    position[1],
                    position[2],
                    first.pos,
                    forward,
                );
                const to = planeDistance(
                    position[0],
                    position[1],
                    position[2],
                    next.pos,
                    nextForward,
                );
                if (from < 0) {
                    index = segment.previousIndex;
                } else if (to > 0) {
                    index = segment.nextIndex;
                } else {
                    const t = from === to ? 0 : from / (from - to);
                    return {
                        ...segment,
                        t,
                        center: vec3.lerp(vec3.create(), first.pos, next.pos, t),
                    };
                }
            }
            return null;
        };
        let sample = project(start, true);
        const other = alternate >= 0 ? project(alternate, false) : null;
        if (
            other &&
            (!sample ||
                vec3.squaredDistance(position, other.center) <
                    vec3.squaredDistance(position, sample.center))
        ) {
            sample = other;
        }
        return sample;
    }

    /**
     * Places racers in staggered rows behind the line.
     * @param route Route index used for path and surface selection.
     * @returns Ordered grid slots, or an empty list when the track has no start line.
     */
    public startingGrid(route: number): GridStart[] {
        if (!this.startLine) {
            return [];
        }
        const { first, next } = this.startLine;
        const direction = vec3.sub(vec3.create(), next.pos, first.pos);
        vec3.normalize(direction, direction);
        const probe = vec3.scaleAndAdd(vec3.create(), first.pos, direction, -3900);
        const sample = this.placementSample(probe, route);
        if (sample) {
            vec3.normalize(direction, vec3.sub(direction, first.pos, sample.center));
        }
        const up = vec3.negate(vec3.create(), first.up);
        const side = vec3.cross(vec3.create(), direction, up);
        vec3.normalize(side, side);
        vec3.normalize(up, vec3.cross(up, side, direction));
        return Array.from({ length: 8 }, (_, slot) => {
            const distance = 1300 + Math.floor(slot / 2) * 978 + (slot % 2) * 485;
            const position = vec3.scaleAndAdd(vec3.create(), first.pos, direction, -distance);
            vec3.scaleAndAdd(position, position, side, slot % 2 ? 240 : -240);
            vec3.scaleAndAdd(position, position, up, 48);
            return { slot, position, direction, up };
        });
    }

    /**
     * Projects a pickup onto the local road cross section.
     * @param position Point in native track coordinates.
     * @param route Route index used for path and surface selection.
     * @returns Laterally adjusted center and road up vector, or null when no segment is available.
     */
    public pickupFrame(
        position: vec3,
        route: number,
    ): {
        /** Road position including the pickup’s lateral offset. */
        center: vec3;
        /** Interpolated local road normal. */
        up: vec3;
    } | null {
        const sample = this.placementSample(position, route);
        if (!sample) {
            return null;
        }
        const { first, next, t, center, forward, nextForward } = sample;
        const sideAt = (node: PathNode, direction: vec3) => {
            const side = vec3.cross(vec3.create(), node.up, direction);
            return vec3.normalize(side, side);
        };
        const a = sideAt(first, forward);
        const b = sideAt(next, nextForward);
        const lateral = vec3.lerp(vec3.create(), a, b, t);
        vec3.normalize(lateral, lateral);
        const along = vec3.lerp(vec3.create(), forward, nextForward, t);
        const up = vec3.cross(vec3.create(), lateral, along);
        vec3.normalize(up, up);
        const downAxis = vec3.lerp(
            vec3.create(),
            vec3.cross(a, a, forward),
            vec3.cross(b, b, nextForward),
            t,
        );
        const offsetAxis = vec3.cross(
            vec3.create(),
            vec3.sub(along, next.pos, first.pos),
            downAxis,
        );
        vec3.normalize(offsetAxis, offsetAxis);
        const offset = vec3.dot(offsetAxis, vec3.sub(along, position, first.pos));
        return { center: vec3.scaleAndAdd(center, center, lateral, offset), up };
    }

    /**
     * Builds the local frame for a portal endpoint.
     * @param position Point in native track coordinates.
     * @returns Road-aligned position, direction, normal and width of the portal frame.
     * @throws If the endpoint cannot be associated with a track path.
     */
    public portalFrame(position: vec3): {
        /** Road center at the endpoint. */
        position: vec3;
        /** Normalized road direction. */
        direction: vec3;
        /** Negated interpolated road normal. */
        up: vec3;
        /** Road width scaled to the portal mesh. */
        width: number;
    } {
        const sample = this.placementSample(position, 0);
        if (!sample) {
            throw new Error('Missing track path at portal');
        }
        const { first, next, forward, nextForward, t, center } = sample;
        const direction = vec3.lerp(vec3.create(), forward, nextForward, t);
        const up = vec3.lerp(vec3.create(), first.up, next.up, t);
        return {
            position: center,
            direction: vec3.normalize(direction, direction),
            up: vec3.negate(up, up),
            width: Math.fround((first.width + (next.width - first.width) * t) * 0.005),
        };
    }

    /**
     * Finds the road direction for an object.
     * @param position Point in native track coordinates.
     * @returns Normalized direction along the road, defaulting to positive Z.
     */
    public placementDirection(position: vec3): vec3 {
        const sample = this.placementSample(position, 0);
        if (!sample) {
            return vec3.fromValues(0, 0, 1);
        }
        const direction = vec3.lerp(vec3.create(), sample.forward, sample.nextForward, sample.t);
        return vec3.negate(direction, vec3.normalize(direction, direction));
    }

    /**
     * Finds the road normal used to orient a placed effect.
     * @param position Point in native track coordinates.
     * @param route Route index used for path and surface selection.
     * @returns Scaled local up vector, with a vertical fallback outside the path.
     */
    public placementUp(position: vec3, route: number): vec3 {
        const sample = this.placementSample(position, route);
        if (!sample) {
            return vec3.fromValues(0, 0.4, 0);
        }
        const { first, next, t, center } = sample;
        const up = vec3.lerp(vec3.create(), first.up, next.up, t);
        if (!vec3.squaredLength(up)) {
            vec3.lerp(up, first.up, next.up, t - 0.01);
        }
        const mode = (first.flags >> 5) & 3;
        if (mode === 1 || mode === 2) {
            const radial = vec3.sub(vec3.create(), position, center);
            if (vec3.squaredLength(radial)) {
                vec3.scale(
                    up,
                    vec3.normalize(radial, radial),
                    vec3.length(up) * (mode === 1 ? 1 : -1),
                );
            }
        }
        return vec3.scale(up, up, -1 / 4096);
    }

    /**
     * Interpolates fog and background settings on the selected route.
     * @param x X coordinate in native track units.
     * @param y Y coordinate in native track units.
     * @param z Z coordinate in native track units.
     * @param variant Route index, including mirrored variants where supported.
     * @returns Environment sampled at the supplied track coordinates.
     */
    public at(x: number, y: number, z: number, variant: number): FogSample {
        const segments = this.routes[variant % 3];
        const out = this.sample;
        if (segments.size === 0) {
            out.start = 990;
            out.gridSlot = 0;
            out.gridOpacity = 255;
            if (this.trackIndex === 13) {
                const t = Math.max(0, Math.min(1, (y - 1000) / 500));
                out.red = Math.trunc(t * 100);
                out.green = out.blue = Math.trunc(t * 120);
            } else if (this.trackIndex === 17) {
                out.red = 50;
                out.green = 35;
                out.blue = 20;
            } else if (this.trackIndex === 18) {
                out.red = out.green = out.blue = 32;
            }
        } else {
            if (variant >= 3) {
                x = -x;
            }
            const position = vec3.fromValues(x, y, z);
            const route = variant % 3;
            const start = this.nearestNode(position, route);
            const probe = this.placementSample(position, route, start);
            const from = (probe?.first ?? this.candidates[route].get(start)!).fog;
            const to = probe?.nextFog ?? from;
            const t = Math.fround(probe?.t ?? 0);
            const interpolate = (a: number, b: number) =>
                Math.trunc(Math.fround(a + Math.fround((b - a) * t)));
            out.gridSlot = from.gridSlot;
            out.gridOpacity = interpolate(from.gridOpacity!, to.gridOpacity!);
            out.skySlot = from.skySlot;
            out.skyOpacity = interpolate(from.skyOpacity!, to.skyOpacity!);
            out.red = interpolate(from.red, to.red);
            out.green = interpolate(from.green, to.green);
            out.blue = interpolate(from.blue, to.blue);
            out.far = interpolate(from.far, to.far);
            out.start = interpolate(from.start, to.start);
        }
        out.objectStart = 995 - Math.trunc((995 - out.start) / 16);
        out.start = out.start >= 991 ? 1000 : out.objectStart;
        return out;
    }
}
