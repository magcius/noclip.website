/** Indexed geometry for the sky dome or horizon band. */
export interface SkyMesh {
    /** Interleaved local XYZ positions and UV coordinates. */
    vertices: Float32Array;
    /** Vertex indices in triangle draw order. */
    indices: Uint32Array;
}

const DOME_ROWS = 8;
const DOME_COLS = 16;
const ELEVATION_STEP = 0.196349540875;
const AZIMUTH_STEP = 0.39269908175;

/**
 * Builds a unit hemisphere with repeating sky texture coordinates.
 * @returns Sky vertices and triangle indices.
 */
export function buildSkyDome(): SkyMesh {
    const rows = DOME_ROWS + 1,
        cols = DOME_COLS + 1;
    const vertices = new Float32Array(rows * cols * 5);
    let o = 0;
    for (let r = 0; r < rows; r++) {
        const elev = r * ELEVATION_STEP;
        const y = Math.fround(Math.sin(elev)),
            rr = Math.fround(Math.cos(elev));
        for (let c = 0; c < cols; c++) {
            const az = (c % DOME_COLS) * AZIMUTH_STEP;
            vertices[o++] = rr * Math.sin(az);
            vertices[o++] = y;
            vertices[o++] = rr * Math.cos(az);
            vertices[o++] = c * 0.25;
            vertices[o++] = 1.0 - y;
        }
    }
    const indices = new Uint32Array(DOME_ROWS * DOME_COLS * 6);
    let i = 0;
    for (let r = 0; r < DOME_ROWS; r++) {
        for (let c = 0; c < DOME_COLS; c++) {
            const a = r * cols + c,
                b = a + 1,
                d = a + cols,
                e = d + 1;
            indices[i++] = d;
            indices[i++] = e;
            indices[i++] = b;
            indices[i++] = d;
            indices[i++] = b;
            indices[i++] = a;
        }
    }
    return { vertices, indices };
}

/**
 * Builds a textured ring around the horizon.
 * @param horizonHeight Vertical span of the ring.
 * @returns Ring vertices and triangle indices.
 */
export function buildHorizonBand(horizonHeight: number): SkyMesh {
    const h = horizonHeight / 2;
    const vertices = new Float32Array(DOME_COLS * 4 * 5);
    const indices = new Uint32Array(DOME_COLS * 6);
    let o = 0,
        i = 0;
    for (let s = 0; s < DOME_COLS; s++) {
        const az0 = s * AZIMUTH_STEP,
            az1 = (s + 1) * AZIMUTH_STEP;
        const x0 = Math.sin(az0),
            z0 = Math.cos(az0),
            x1 = Math.sin(az1),
            z1 = Math.cos(az1);
        const us = (s % 2) * 0.5,
            ue = us + 0.5;
        const vs = ((s >> 1) & 1) * 0.5,
            ve = vs + 0.5;
        const base = s * 4;
        vertices[o++] = x0;
        vertices[o++] = h;
        vertices[o++] = z0;
        vertices[o++] = us;
        vertices[o++] = vs;
        vertices[o++] = x0;
        vertices[o++] = -h;
        vertices[o++] = z0;
        vertices[o++] = us;
        vertices[o++] = ve;
        vertices[o++] = x1;
        vertices[o++] = h;
        vertices[o++] = z1;
        vertices[o++] = ue;
        vertices[o++] = vs;
        vertices[o++] = x1;
        vertices[o++] = -h;
        vertices[o++] = z1;
        vertices[o++] = ue;
        vertices[o++] = ve;
        indices[i++] = base;
        indices[i++] = base + 2;
        indices[i++] = base + 3;
        indices[i++] = base;
        indices[i++] = base + 3;
        indices[i++] = base + 1;
    }
    return { vertices, indices };
}
