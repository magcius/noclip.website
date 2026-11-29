import { vec3 } from 'gl-matrix';
import type { Rpk } from './rpk.js';
import { nameHash } from './namehash.js';

/** One World light slot as the Xbox 360 light constant packer uploads it. */
export interface LightSlot {
    /** Unit direction toward the light, in world space (pixel `LightDirection` lanes). */
    direction: vec3;
    /** Pixel `LightColor` RGB, equal to the slot color multiplied by the packer's 0.5. */
    color: vec3;
}

/** A room's lights, before the per-object category filter. */
export interface RoomLighting {
    /** Directional (Type 2) light records, before the per-object filter. */
    directional: LightRecord[];
    /** Ambient (Type 1) light records, before the per-object filter. */
    ambient: LightRecord[];
}

/** The constants one render object's draws receive. */
export interface LightSet {
    /** Pixel `Ambient` RGB, equal to the summed ambient color multiplied by the packer's 0.5. */
    ambient: vec3;
    /** At most four slots, strongest first. Missing slots upload as zero. */
    slots: LightSlot[];
}

interface LightRecord {
    direction: vec3;
    color: vec3;
    /** LightAll (1), LightPeople (2), LightCreature (4) and LightProp (8). */
    mask: number;
    /** `|color|`, the sort key the game stores at descriptor +0x20. */
    priority: number;
}

const f = Math.fround;
const pluginLightHash = nameHash('cPluginLight');
const property = (name: string) => nameHash(name);
const typeHash = property('Type');
const colorHash = property('Colour');
const intensityHash = property('Intensity');
const lightAllHash = property('LightAll');
const lightPeopleHash = property('LightPeople');
const lightCreatureHash = property('LightCreature');
const lightPropHash = property('LightProp');

// Single-precision steps as the game rounds them. gl-matrix computes them in double precision.
function normalize(v: vec3): vec3 {
    const length = f(Math.sqrt(f(f(f(v[0] * v[0]) + f(v[1] * v[1])) + f(v[2] * v[2]))));
    if (length === 0) {
        return v;
    }
    const inverse = f(1 / length);
    return vec3.fromValues(f(v[0] * inverse), f(v[1] * inverse), f(v[2] * inverse));
}

const dot = (a: vec3, b: vec3) => f(f(f(a[0] * b[0]) + f(a[1] * b[1])) + f(a[2] * b[2]));

/**
 * Read a room's `cPluginLight` entities.
 *
 * Follows the Xbox 360 per-draw path. Absent properties take the plugin defaults (Type 2,
 * color 0xffffffff, Intensity 2, LightAll 1). Each channel is quantized to
 * `trunc(channel/255 · Intensity·127.5)` and the direction comes from the entity's third
 * matrix row. The record color is the quantized bytes /128 and the direction is negated.
 * {@link lightSetFor} applies the per-object filter.
 *
 * @param rpk The room's environment pack.
 * @returns The room's directional and ambient records.
 * @throws {Error} If a light entity is malformed or uses a light type other than
 *     ambient (1) or directional (2).
 */
export function parseRoomLighting(rpk: Rpk): RoomLighting {
    const directional: LightRecord[] = [],
        ambient: LightRecord[] = [];
    for (const asset of rpk.assets) {
        const raw = rpk.buf.subarray(asset.offset, asset.offset + asset.size);
        if (raw.length < 0x74) {
            continue;
        }
        const data = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        if (data.getUint32(0, false) !== 0x66600001) {
            continue;
        }
        const nameOffset = data.getUint32(0x18, false);
        if (nameOffset > raw.length) {
            throw new Error(`Monopoly2008: invalid light entity ${asset.name}`);
        }
        let light = false;
        let type = 2,
            packedColor = 0xffffffff,
            intensity = 2,
            mask = 1;
        for (let offset = 0x60; offset + 12 <= nameOffset; offset += 4) {
            const hash = data.getUint32(offset, false);
            if (hash === pluginLightHash) {
                light = true;
            }
            if (!light || data.getUint32(offset + 4, false) !== 4) {
                continue;
            }
            const value = data.getUint32(offset + 8, false);
            if (hash === typeHash) {
                type = value;
            } else if (hash === colorHash) {
                packedColor = value;
            } else if (hash === intensityHash) {
                intensity = data.getFloat32(offset + 8, false);
            } else if (hash === lightAllHash) {
                mask = value ? mask | 1 : mask & ~1;
            } else if (hash === lightPeopleHash) {
                mask = value ? mask | 2 : mask & ~2;
            } else if (hash === lightCreatureHash) {
                mask = value ? mask | 4 : mask & ~4;
            } else if (hash === lightPropHash) {
                mask = value ? mask | 8 : mask & ~8;
            }
        }
        if (!light) {
            continue;
        }
        if (type !== 1 && type !== 2) {
            throw new Error(`Monopoly2008: unsupported light type ${type} in ${asset.name}`);
        }
        if (!Number.isFinite(intensity)) {
            throw new Error(`Monopoly2008: invalid light intensity in ${asset.name}`);
        }
        const scale = f(f(intensity) * 127.5);
        const byte = (shift: number) =>
            Math.trunc(f(f(((packedColor >>> shift) & 0xff) * f(1 / 255)) * scale)) & 0xff;
        const color = vec3.fromValues(byte(16) / 128, byte(8) / 128, byte(0) / 128);
        const row = normalize(
            vec3.fromValues(
                data.getFloat32(0x40, false),
                data.getFloat32(0x44, false),
                data.getFloat32(0x48, false),
            ),
        );
        if (!row.every(Number.isFinite)) {
            throw new Error(`Monopoly2008: invalid light direction in ${asset.name}`);
        }
        (type === 1 ? ambient : directional).push({
            direction: vec3.negate(vec3.create(), row),
            color,
            mask,
            priority: f(Math.sqrt(dot(color, color))),
        });
    }
    return { directional, ambient };
}

/**
 * Select and pack the lights one render object receives, as the game's per-draw light setup
 * does.
 *
 * When a mesh binds, the object's category comes from its header kind (2 or 3 → Prop 8,
 * 4 → People|Creature 6, otherwise the initial 1) and `object+0x144` from the header's
 * ambient bit. A light is retained when its mask shares a bit with `category | 1`, and
 * ambient records are stripped unless `object+0x144` is set. No shipped render entity sets
 * `LightType` 1, the only other writer of the flag.
 *
 * @param room The room's lights.
 * @param kind The mesh header kind, or undefined for generated meshes.
 * @param ambientLit Whether the mesh header enables ambient lights.
 * @returns The ambient constant and directional slots.
 * @throws {Error} If more than one ambient light applies to the object.
 */
export function lightSetFor(
    room: RoomLighting,
    kind: number | undefined,
    ambientLit: boolean,
): LightSet {
    const category = (kind === 2 || kind === 3 ? 8 : kind === 4 ? 6 : 1) | 1;
    const ambient = ambientLit ? room.ambient.filter((record) => record.mask & category) : [];
    if (ambient.length > 1) {
        throw new Error('Monopoly2008: multiple ambient lights are not supported');
    }
    return {
        ambient: ambient.length ? vec3.scale(vec3.create(), ambient[0].color, 0.5) : vec3.create(),
        slots: packLightSlots(room.directional.filter((record) => record.mask & category)),
    };
}

/**
 * Group light records into at most four slots, mix each slot and scale it as the game does.
 *
 * Records are sorted by priority (stable). Each in turn opens a new slot unless its direction
 * has a positive dot product with an existing slot's strongest light (the game's threshold is
 * zero and never written). While fewer than four slots exist, the deferred record that
 * differs most from the open slots opens the next one. Remaining records join the slot whose
 * strongest light points most nearly the same way.
 */
function packLightSlots(records: LightRecord[]): LightSlot[] {
    const pending = records
        .filter((record) => record.priority !== 0)
        .sort((a, b) => b.priority - a.priority);
    const slots: LightRecord[][] = [];
    const insert = (slot: LightRecord[], record: LightRecord) => {
        const at = slot.findIndex((other) => other.priority < record.priority);
        slot.splice(at < 0 ? slot.length : at, 0, record);
    };
    for (const record of [...pending]) {
        if (slots.length >= 4) {
            break;
        }
        const similar = slots.some((slot) => dot(slot[0].direction, record.direction) > 0);
        if (similar) {
            continue;
        }
        slots.push([record]);
        pending.splice(pending.indexOf(record), 1);
    }
    while (slots.length < 4 && pending.length) {
        let best = 0,
            bestScore = -Infinity;
        pending.forEach((record, i) => {
            const score = f(
                record.priority *
                    slots.reduce(
                        (sum, slot) =>
                            f(sum + f(0.5 - f(0.5 * dot(record.direction, slot[0].direction)))),
                        0,
                    ),
            );
            if (score > bestScore) {
                best = i;
                bestScore = score;
            }
        });
        slots.push([pending.splice(best, 1)[0]]);
    }
    for (const record of pending) {
        let best = 0,
            bestScore = -Infinity;
        slots.forEach((slot, i) => {
            const score = dot(slot[0].direction, record.direction);
            if (score > bestScore) {
                best = i;
                bestScore = score;
            }
        });
        insert(slots[best], record);
    }
    return slots.map((slot) => {
        const sum = vec3.create();
        for (const record of slot) {
            for (let k = 0; k < 3; k++) {
                sum[k] = f(sum[k] + f(record.direction[k] * record.priority));
            }
        }
        const direction = normalize(sum);
        const color = vec3.create();
        for (const record of slot) {
            const weight = dot(record.direction, direction);
            if (weight > 0) {
                for (let k = 0; k < 3; k++) {
                    color[k] = f(color[k] + f(record.color[k] * weight));
                }
            }
        }
        return { direction, color: vec3.scale(color, color, 0.5) };
    });
}
