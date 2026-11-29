import type { Rpk } from './rpk.js';
import type { MonopolyMesh } from './render3d.js';
import { mat4, vec3 } from 'gl-matrix';
import { nameHash } from './namehash.js';

/**
 * A spot on the board (a tile, corner or property marker) read from a placement asset.
 * The three axes are the X and Z parts of the transform's basis rows. Y is omitted.
 */
export interface BoardPlacement {
    /** World-space translation. */
    position: [number, number, number];
    /** First basis row (XZ), running along the board edge. Its length is the spot's width. */
    across: [number, number];
    /** Second basis row (XZ), pointing toward the board center. Its length is the spot's depth. */
    inward: [number, number];
    /** Third basis row (XZ). Its length is the tile's depth. */
    depth: [number, number];
    /** The full three basis rows (XYZ) of the transform, in the game's row-vector order. */
    basis: [[number, number, number], [number, number, number], [number, number, number]];
    /** Text line height. Set only if the asset has the field and it is between 0 and 10. */
    textLineHeight?: number;
    /** Packed 32-bit text color. Set only if the asset has the field. */
    textColor?: number;
}

/** The randomly generated state of one property, from {@link placeBoardProperties}. */
export interface PropertyState {
    /** Property number, 0 to 27, from the `PropertyNN.` placement prefix. */
    index: number;
    /** Color group (for example `Brown` or `Red`), or `Station` or `Utility`. */
    group: string;
    /** `_A` placement, where houses and hotels go. */
    inner: BoardPlacement;
    /** `_C` placement, whose axes orient the ownership tag. */
    outer: BoardPlacement;
    /** `_Tile` or `_Site_Utility` placement for the property's square on the board. */
    tile: BoardPlacement;
    /** Player who bought the property, 1 to 4, or `null` if no player has bought it. */
    owner: number | null;
    /** Whether the property is mortgaged. */
    mortgaged: boolean;
    /** Whether one player has the whole color group. Never set for stations or utilities. */
    monopoly: boolean;
}

/**
 * Read every placement asset (magic `0x66600001`) in a pack.
 *
 * Assets shorter than 0x60 bytes or with another magic are skipped. The text line
 * height and text color are read only when their tagged fields are present.
 *
 * @param rpk Parsed pack to scan.
 * @returns Placements keyed by their NUL-terminated name. If two share a name, the
 *     last one wins.
 * @throws {Error} If a placement has a bad or unterminated name, or a non-finite
 *     transform value.
 */
export function parseBoardPlacements(rpk: Rpk): Map<string, BoardPlacement> {
    const places = new Map<string, BoardPlacement>();
    for (const asset of rpk.assets) {
        const raw = rpk.buf.subarray(asset.offset, asset.offset + asset.size);
        if (raw.length < 0x60) {
            continue;
        }
        const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        if (dv.getUint32(0, false) !== 0x66600001) {
            continue;
        }
        const nameOffset = dv.getUint32(0x18, false);
        if (nameOffset < 0x60 || nameOffset >= raw.length) {
            throw new Error(`Monopoly2008: invalid placement name offset ${nameOffset}`);
        }
        let end = nameOffset;
        while (end < raw.length && raw[end] !== 0) {
            end++;
        }
        if (end === raw.length) {
            throw new Error(`Monopoly2008: unterminated placement name at ${nameOffset}`);
        }
        const name = String.fromCharCode(...raw.subarray(nameOffset, end));
        const position: BoardPlacement['position'] = [0, 1, 2].map((i) =>
            dv.getFloat32(0x50 + i * 4, false),
        ) as BoardPlacement['position'];
        const across: BoardPlacement['across'] = [
            dv.getFloat32(0x20, false),
            dv.getFloat32(0x28, false),
        ];
        const inward: BoardPlacement['inward'] = [
            dv.getFloat32(0x30, false),
            dv.getFloat32(0x38, false),
        ];
        const depth: BoardPlacement['depth'] = [
            dv.getFloat32(0x40, false),
            dv.getFloat32(0x48, false),
        ];
        const basis = [0x20, 0x30, 0x40].map((row) =>
            [0, 4, 8].map((k) => dv.getFloat32(row + k, false)),
        ) as BoardPlacement['basis'];
        if (
            ![...position, ...across, ...inward, ...depth, ...basis.flat()].every(Number.isFinite)
        ) {
            throw new Error(`Monopoly2008: nonfinite placement ${name}`);
        }
        const lineHeight =
            raw.length >= 0x98 && dv.getUint32(0x8c, false) === 0x0beccdb4
                ? dv.getFloat32(0x94, false)
                : undefined;
        const textColor =
            raw.length >= 0xb0 && dv.getUint32(0xa4, false) === 0x0aa50092
                ? dv.getUint32(0xac, false)
                : undefined;
        places.set(name, {
            position,
            across,
            inward,
            depth,
            basis,
            textLineHeight:
                lineHeight && Number.isFinite(lineHeight) && lineHeight > 0 && lineHeight < 10
                    ? lineHeight
                    : undefined,
            textColor,
        });
    }
    return places;
}

/**
 * The per-board offsets a `HybridMPBoard` entity sets, in tile-local units.
 */
export interface BoardOffsets {
    /** Offset ("Mono Rim Offset") that moves the monopoly frame (board matrix +0x90). */
    monoRim: vec3;
    /** Offset ("Tag Offset") that moves the ownership tags (board matrix +0xd0). */
    tag: vec3;
    /** Offset ("House / Hotel Offset") that moves the buildings (board matrix +0x110). */
    house: vec3;
    /** Offset ("Mortgage Offset") that moves the mortgage sash (board matrix +0x150). */
    mortgage: vec3;
}

/**
 * Read the board's HybridMPBoard offsets.
 *
 * The game zeroes them, a region entity may override any of them, and each becomes a
 * translation matrix put in front of the tile's matrix.
 *
 * @param rpk The board's default-language pack.
 * @returns The offsets, zero where the pack does not set them.
 * @throws {Error} If an offset has a non-finite value.
 */
export function parseBoardOffsets(rpk: Rpk): BoardOffsets {
    const fields = {
        monoRim: nameHash('Mono Rim Offset'),
        tag: nameHash('Tag Offset'),
        house: nameHash('House / Hotel Offset'),
        mortgage: nameHash('Mortgage Offset'),
    };
    const offsets: BoardOffsets = {
        monoRim: vec3.create(),
        tag: vec3.create(),
        house: vec3.create(),
        mortgage: vec3.create(),
    };
    for (const asset of rpk.assets) {
        const raw = rpk.buf.subarray(asset.offset, asset.offset + asset.size);
        if (raw.length < 0x60) {
            continue;
        }
        const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        if (dv.getUint32(0, false) !== 0x66600001) {
            continue;
        }
        for (let offset = 0x60; offset + 0x18 <= raw.length; offset += 4) {
            if (dv.getUint32(offset + 4, false) !== 0x10) {
                continue;
            }
            const hash = dv.getUint32(offset, false);
            for (const key of Object.keys(fields) as (keyof BoardOffsets)[]) {
                if (hash !== fields[key]) {
                    continue;
                }
                const value = vec3.fromValues(
                    dv.getFloat32(offset + 8, false),
                    dv.getFloat32(offset + 12, false),
                    dv.getFloat32(offset + 16, false),
                );
                if (!value.every(Number.isFinite)) {
                    throw new Error(`Monopoly2008: invalid ${key} offset in ${asset.name}`);
                }
                offsets[key] = value;
            }
        }
    }
    return offsets;
}

/**
 * Build a placement matrix the way the Xbox 360 board overlay does. The matrix combines the
 * tile's basis orthonormalized (z = row 2 normalized, y = row 1 with its z part removed and
 * normalized, x = y × z), the given translation, and a tile-local offset in front (offset ×
 * tile in row-vector order).
 */
function orthonormalBasis(tile: BoardPlacement): [vec3, vec3, vec3] {
    const [, row1, row2] = tile.basis;
    const z = vec3.normalize(vec3.create(), row2);
    const y = vec3.scaleAndAdd(vec3.create(), row1, z, -vec3.dot(row1, z));
    vec3.normalize(y, y);
    return [vec3.cross(vec3.create(), y, z), y, z];
}

/**
 * The tile box's size as the lengths of its basis rows 1 and 2. The overlay reads the size at
 * tile +0x144 (height) and +0x148 (depth).
 */
function tileSize(tile: BoardPlacement): { height: number; depth: number } {
    return { height: Math.hypot(...tile.basis[1]), depth: Math.hypot(...tile.basis[2]) };
}

function tileMatrix(tile: BoardPlacement, translation: vec3, offset: vec3): mat4 {
    const [x, y, z] = orthonormalBasis(tile);
    // Each row-vector basis row becomes a column (gl-matrix is column-major).
    const model = mat4.fromValues(
        x[0],
        x[1],
        x[2],
        0,
        y[0],
        y[1],
        y[2],
        0,
        z[0],
        z[1],
        z[2],
        0,
        translation[0],
        translation[1],
        translation[2],
        1,
    );
    return mat4.translate(model, model, offset);
}

// Tile-local house slot points, and the slots each building count uses.
const buildingSlots = [
    vec3.fromValues(0.75, 0, 0.8),
    vec3.fromValues(0.25, 0, 0.8),
    vec3.fromValues(0, 0, 0.8),
    vec3.fromValues(-0.25, 0, 0.8),
    vec3.fromValues(-0.75, 0, 0.8),
];
const buildingSlotSets = [[2], [1, 3], [0, 1, 3], [0, 1, 3, 4], [0, 1, 2, 3, 4]];

/**
 * Find the height of the board's top surface at a point.
 *
 * Casts a vertical ray through every triangle of the `wm_board_<id>` mesh in its
 * local space and retains the highest hit.
 *
 * @param meshes Scene meshes that include the board.
 * @param id Board theme ID (the `wm_board_` suffix).
 * @param x X coordinate.
 * @param z Z coordinate.
 * @returns The highest Y on the board at (x, z).
 * @throws {Error} If the board mesh is missing or no triangle covers the point.
 */
export function boardSurfaceHeight(
    meshes: MonopolyMesh[],
    id: string,
    x: number,
    z: number,
): number {
    const board = meshes.find((m) => m.name === `wm_board_${id}`);
    if (!board) {
        throw new Error(`Monopoly2008: missing board for ${id}`);
    }
    let height = -Infinity;
    for (const part of board.mesh.submeshes) {
        for (let i = 0; i < part.indices.length; i += 3) {
            const a = part.indices[i] * 3,
                b = part.indices[i + 1] * 3,
                c = part.indices[i + 2] * 3;
            const p = part.positions;
            const det =
                (p[b + 2] - p[c + 2]) * (p[a] - p[c]) + (p[c] - p[b]) * (p[a + 2] - p[c + 2]);
            if (Math.abs(det) < 1e-6) {
                continue;
            }
            const u = ((p[b + 2] - p[c + 2]) * (x - p[c]) + (p[c] - p[b]) * (z - p[c + 2])) / det;
            const v = ((p[c + 2] - p[a + 2]) * (x - p[c]) + (p[a] - p[c]) * (z - p[c + 2])) / det;
            if (u < -1e-4 || v < -1e-4 || u + v > 1.0001) {
                continue;
            }
            height = Math.max(height, u * p[a + 1] + v * p[b + 1] + (1 - u - v) * p[c + 1]);
        }
    }
    if (!Number.isFinite(height)) {
        throw new Error(`Monopoly2008: no board surface at ${x}, ${z} on ${id}`);
    }
    return height;
}

/**
 * Place the jail, dice and player pieces by setting their `instances`.
 *
 * The shared jail goes on the jail corner. Two dice sit near the board center (the mean of
 * the four corners), each at a random quarter turn. Players 1 to 4 each stand on a different
 * random `_Tile` placement, facing board travel.
 *
 * @param meshes Scene meshes. Their `instances` are changed in place.
 * @param places Placements from {@link parseBoardPlacements}.
 * @param id Board theme ID, used to find the `wm_*_<id>` meshes.
 * @throws {Error} If a corner, the jail, the dice or a player piece is missing, or
 *     there are fewer than four tiles.
 */
export function placeBoardActors(
    meshes: MonopolyMesh[],
    places: Map<string, BoardPlacement>,
    id: string,
): void {
    const go = places.get('Corner_Go.Corner_Go_Tile');
    const jail = places.get('Corner_Jail.Corner_Jail_Tile');
    const parking = places.get('Corner_Free_Parking.Corner_Free_Parking_Tile');
    const goToJail = places.get('Corner_GoTo_Jail.Corner_GoTo_Jail_Tile');
    if (!go || !jail || !parking || !goToJail) {
        throw new Error(`Monopoly2008: missing board corners for ${id}`);
    }
    const centerX =
        (go.position[0] + jail.position[0] + parking.position[0] + goToJail.position[0]) / 4;
    const centerZ =
        (go.position[2] + jail.position[2] + parking.position[2] + goToJail.position[2]) / 4;
    const jailMesh = meshes.find((m) => m.name === 'wm_jail_common');
    if (!jailMesh) {
        throw new Error('Monopoly2008: missing shared jail mesh');
    }
    jailMesh.instances = [
        mat4.fromTranslation(mat4.create(), [
            jail.position[0],
            jail.position[1] - jailMesh.mesh.bmin[1],
            jail.position[2],
        ]),
    ];
    const dice = meshes.find((m) => m.name === `wm_dice_${id}`);
    if (!dice) {
        throw new Error(`Monopoly2008: missing dice for ${id}`);
    }
    dice.instances = [-2, 2].map((offset) => {
        const x = centerX + offset;
        const z = centerZ - 8;
        const model = mat4.fromTranslation(mat4.create(), [
            x,
            boardSurfaceHeight(meshes, id, x, z) - dice.mesh.bmin[1],
            z,
        ]);
        mat4.rotateY(model, model, (Math.floor(Math.random() * 4) * Math.PI) / 2);
        return model;
    });

    const tiles = [...places.entries()].filter(([name]) => name.endsWith('_Tile'));
    if (tiles.length < 4) {
        throw new Error(`Monopoly2008: fewer than four board tiles for ${id}`);
    }
    for (let player = 1; player <= 4; player++) {
        const piece = meshes.find((m) => m.name === `wm_player_${player}_${id}`);
        if (!piece) {
            throw new Error(`Monopoly2008: missing player ${player} for ${id}`);
        }
        const pick = Math.floor(Math.random() * tiles.length);
        const [, tile] = tiles.splice(pick, 1)[0];
        const model = mat4.fromTranslation(mat4.create(), [
            tile.position[0],
            boardSurfaceHeight(meshes, id, tile.position[0], tile.position[2]) -
                piece.mesh.bmin[1] +
                0.03,
            tile.position[2],
        ]);
        mat4.rotateY(model, model, Math.atan2(-tile.across[0], -tile.across[1]));
        piece.instances = [model];
    }
}

/**
 * Make up a random mid-game ownership state for all 28 properties and place the
 * matching board meshes.
 *
 * Player 1 gets the Brown group and player 2 gets the Red group. Another 14 to 19
 * properties, picked at random, go round-robin to players 1 to 4. Two to four assigned
 * properties outside a monopoly are mortgaged. The function sets `instances` on:
 * - the monopoly frame, one per tile in a monopoly;
 * - the ownership tags, one per assigned property (the monopoly variant if it is in
 *   one);
 * - the buildings (a hotel on each Brown property and 1 to 4 houses on each Red
 *   property), only where the property is in a monopoly and not mortgaged.
 *
 * @param meshes Scene meshes. Their `instances` are changed in place.
 * @param places Placements from {@link parseBoardPlacements}.
 * @param id Board theme ID. The `worldwide` board uses the `deco` tags and `worldwide`
 *     building variants.
 * @param offsets The board's HybridMPBoard offsets.
 * @returns The state of each property, in shuffled order.
 * @throws {Error} If a property's placements or group, the monopoly frame, a tag, or
 *     a building mesh is missing, or a placement has zero area.
 */
export function placeBoardProperties(
    meshes: MonopolyMesh[],
    places: Map<string, BoardPlacement>,
    id: string,
    offsets: BoardOffsets,
): PropertyState[] {
    const properties = Array.from({ length: 28 }, (_, i) => {
        const prefix = `Property${String(i).padStart(2, '0')}.`;
        const innerEntry = [...places.entries()].find(
            ([name]) => name.startsWith(prefix) && name.endsWith('_A'),
        );
        const inner = innerEntry?.[1];
        const outer = [...places.entries()].find(
            ([name]) => name.startsWith(prefix) && name.endsWith('_C'),
        )?.[1];
        const tile = [...places.entries()].find(
            ([name]) =>
                name.startsWith(prefix) &&
                (name.endsWith('_Tile') || name.endsWith('_Site_Utility')),
        )?.[1];
        if (!inner || !outer || !tile) {
            throw new Error(`Monopoly2008: missing property ${i} placements for ${id}`);
        }
        const group = innerEntry![0].match(/Property_([^.]*)_A$/)?.[1];
        if (!group) {
            throw new Error(`Monopoly2008: missing property group for ${i}`);
        }
        return {
            index: i,
            inner,
            outer,
            tile,
            group,
            buildable: group !== 'Station' && group !== 'Utility',
        };
    });
    for (let i = properties.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [properties[i], properties[j]] = [properties[j], properties[i]];
    }
    const ownedCount = 14 + Math.floor(Math.random() * 6);
    const mortgageCount = 2 + Math.floor(Math.random() * 3);
    const states: PropertyState[] = properties.map(({ index, group, inner, outer, tile }, i) => ({
        index,
        group,
        inner,
        outer,
        tile,
        owner: group === 'Brown' ? 1 : group === 'Red' ? 2 : i < ownedCount ? (i % 4) + 1 : null,
        mortgaged: false,
        monopoly: false,
    }));
    const groups = new Map<string, PropertyState[]>();
    for (const state of states) {
        if (state.group === 'Station' || state.group === 'Utility') {
            continue;
        }
        const members = groups.get(state.group) ?? [];
        members.push(state);
        groups.set(state.group, members);
    }
    for (const members of groups.values()) {
        if (members.every((state) => state.owner !== null && state.owner === members[0].owner)) {
            members.forEach((state) => (state.monopoly = true));
        }
    }
    states
        .filter((state) => state.owner !== null && !state.monopoly)
        .slice(0, mortgageCount)
        .forEach((state) => (state.mortgaged = true));
    const frame = meshes.find((m) => m.name === 'wm_property_frame_monopoly_02');
    if (!frame) {
        throw new Error('Monopoly2008: missing shared monopoly frame');
    }
    // The rest pose of the frame's drop-in is Mono Rim Offset × the orthonormalized tile matrix.
    // The matrix translation is the tile's, raised by half the tile height along its up axis
    // plus 0.01, then moved back by 0.02 × tile depth along its z axis.
    frame.instances = states
        .filter((state) => state.monopoly)
        .map((state) => {
            const { height, depth } = tileSize(state.tile);
            const [, y, z] = orthonormalBasis(state.tile);
            const t = vec3.scaleAndAdd(vec3.create(), state.tile.position, y, 0.5 * height);
            vec3.scaleAndAdd(t, t, z, -0.02 * depth);
            t[1] += 0.01;
            return tileMatrix(state.tile, t, offsets.monoRim);
        });

    const tagTheme = id === 'worldwide' ? 'deco' : id;
    const tags = Array.from({ length: 4 }, (_, i) =>
        meshes.find((m) => m.name === `wm_playertag_${tagTheme}_0${i + 1}`),
    );
    const monopolyTags = Array.from({ length: 4 }, (_, i) =>
        meshes.find((m) => m.name === `wm_playertag_${tagTheme}_0${i + 1}_monopoly`),
    );
    if (tags.some((tag) => !tag) || monopolyTags.some((tag) => !tag)) {
        throw new Error(`Monopoly2008: missing ownership tags for ${id}`);
    }
    for (const tag of [...tags, ...monopolyTags]) {
        tag!.instances = [];
    }
    const buildings = meshes.filter(
        (m) => m.name.startsWith('wm_house_') || m.name.startsWith('wm_hotel_'),
    );
    if (
        !buildings.some((m) => m.name.startsWith('wm_house_')) ||
        !buildings.some((m) => m.name.startsWith('wm_hotel_'))
    ) {
        throw new Error(`Monopoly2008: missing buildings for ${id}`);
    }
    for (const building of buildings) {
        building.instances = [];
    }

    const redHouses = 1 + Math.floor(Math.random() * 4);
    properties.forEach(({ outer, tile, buildable }, i) => {
        const state = states[i];
        if (state.owner === null) {
            return;
        }
        // The extended tag (the shown state the game's tag update moves toward) is Tag Offset ×
        // the orthonormalized tile, with its translation moved out half the tile depth along z,
        // down half the tile height along y, and up 0.1.
        const tag = (state.monopoly ? monopolyTags : tags)[state.owner - 1]!;
        const { height, depth } = tileSize(tile);
        const marker = tileMatrix(tile, tile.position, offsets.tag);
        for (let k = 0; k < 3; k++) {
            marker[12 + k] +=
                0.5 * depth * marker[8 + k] - 0.5 * height * marker[4 + k] + (k === 1 ? 0.1 : 0);
        }
        tag.instances!.push(marker);

        if (
            !buildable ||
            !state.monopoly ||
            state.mortgaged ||
            (state.group !== 'Brown' && state.group !== 'Red')
        ) {
            return;
        }
        const type = state.group === 'Brown' ? 'hotel' : 'house';
        const variant = id === 'worldwide' ? `${(i % 6) + 1}_worldwide` : id;
        const building = meshes.find((m) => m.name === `wm_${type}_${variant}`);
        if (!building) {
            throw new Error(`Monopoly2008: missing ${type} ${variant}`);
        }
        // Each building's slot point p goes through the raw tile basis as P, the
        // translation becomes (t.x - P.x/2, t.y + height/2 + P.y/2, t.z - P.z/2), and House /
        // Hotel Offset goes in front of the orthonormalized matrix.
        for (const slot of buildingSlotSets[(type === 'hotel' ? 1 : redHouses) - 1]) {
            const p = buildingSlots[slot];
            const P = vec3.scale(vec3.create(), tile.basis[0], p[0]);
            vec3.scaleAndAdd(P, P, tile.basis[1], p[1]);
            vec3.scaleAndAdd(P, P, tile.basis[2], p[2]);
            const t = vec3.fromValues(
                tile.position[0] - P[0] * 0.5,
                tile.position[1] + 0.5 * tileSize(tile).height + P[1] * 0.5,
                tile.position[2] - P[2] * 0.5,
            );
            building.instances!.push(tileMatrix(tile, t, offsets.house));
        }
    });
    return states;
}
