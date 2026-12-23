import type { ReadonlyVec3 } from 'gl-matrix';
import type { Npm7Mesh, Npm7Submesh } from './npm7.js';
import type { PropertyState } from './placements.js';

// Sash corners for sites and for stations and utilities, in the order the game emits them with
// UVs (0,0), (1,0), (1,1), (0,1).
const siteCorners = [
    [-0.52, 0.52, -0.53],
    [0.52, 0.52, -0.53],
    [0.52, 0.52, 0.45],
    [-0.52, 0.52, 0.45],
];
const otherCorners = [
    [-0.5, 0.52, -0.5],
    [0.5, 0.52, -0.5],
    [0.5, 0.52, 0.45],
    [-0.5, 0.52, 0.45],
];

/**
 * Build the sashes that mark mortgaged properties.
 *
 * Each sash is one quad in the tile's local space with x ±0.52, y 0.52, z −0.53 to 0.45 for
 * a site, or x ±0.5, z −0.5 to 0.45 for a station or utility (the property's +0x60 type is
 * nonzero). The quad is moved by the board's "Mortgage Offset" and then by the tile's full
 * matrix. Its vertex color is 0x80808080 with the alpha doubled. Sites use
 * `Mortgage_property_squares`, stations and utilities `mortgage_UtilStation_squares`. The
 * draw state blends source alpha over the scene and writes RGB only.
 *
 * @param states Property states from `placeBoardProperties`.
 * @param mortgageOffset The board's "Mortgage Offset", in tile-local units.
 * @returns A mesh with one submesh per mortgaged property. If none are mortgaged it
 *     does not have submeshes and has infinite bounds.
 */
export function buildBoardStateMesh(
    states: PropertyState[],
    mortgageOffset: ReadonlyVec3,
): Npm7Mesh {
    // Blend key 3 matches the source's key 2 with its RGB-only mask override. Both are
    // SrcAlpha/OneMinusSrcAlpha.
    const materials = ['Mortgage_property_squares', 'mortgage_UtilStation_squares'].map((name) => ({
        textures: [{ name, type: 0, slot: 0 }],
        renderMode: 2,
        blendMode: 3,
        shaderType: 1,
    }));
    const submeshes: Npm7Submesh[] = [];
    const bmin: [number, number, number] = [Infinity, Infinity, Infinity];
    const bmax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    for (const state of states) {
        if (!state.mortgaged) {
            continue;
        }
        const site = state.group !== 'Station' && state.group !== 'Utility';
        const positions: number[] = [];
        for (const corner of site ? siteCorners : otherCorners) {
            const local = corner.map((value, k) => value + mortgageOffset[k]);
            for (let axis = 0; axis < 3; axis++) {
                const value =
                    state.tile.position[axis] +
                    local[0] * state.tile.basis[0][axis] +
                    local[1] * state.tile.basis[1][axis] +
                    local[2] * state.tile.basis[2][axis];
                positions.push(value);
                bmin[axis] = Math.min(bmin[axis], value);
                bmax[axis] = Math.max(bmax[axis], value);
            }
        }
        submeshes.push({
            positions: Float32Array.from(positions),
            normals: Float32Array.from([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]),
            colors: Float32Array.from([
                0.5, 0.5, 0.5, 1, 0.5, 0.5, 0.5, 1, 0.5, 0.5, 0.5, 1, 0.5, 0.5, 0.5, 1,
            ]),
            uvs: Float32Array.from([0, 0, 1, 0, 1, 1, 0, 1]),
            indices: Uint32Array.from([0, 1, 2, 0, 2, 3]),
            materialIndex: site ? 0 : 1,
        });
    }
    return {
        format: 'board state',
        transform: [
            [1, 0, 0, 0],
            [0, 1, 0, 0],
            [0, 0, 1, 0],
        ],
        pivot: [0, 0, 0],
        bmin,
        bmax,
        materials,
        submeshes,
    };
}
