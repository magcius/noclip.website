/** Transform and asset reference for a mission object or player vehicle. */
export interface I82Placement {
    /** Nine orientation coefficients from the mission transform. */
    rot: number[];
    /** World X, Y and Z coordinates of the object origin. */
    pos: [number, number, number];
    /** Whether the placement represents the player vehicle. */
    player?: boolean;
    /** Filename of the scenery or vehicle definition. */
    file: string;
}

function stripComments(text: string): string {
    return text.replace(/\/\/.*$/gm, '');
}

/**
 * Reads the mesh reference from a scenery definition.
 * @param text Scenery definition text.
 * @returns Lowercase mesh basename, or `undefined` without a matching reference.
 */
export function parseStf(text: string): string | undefined {
    const gm = /Geometry_Files\s*\{([\s\S]*?)\}/.exec(stripComments(text));
    if (gm === null) {
        return undefined;
    }
    const six = /([A-Za-z0-9_]+)\.(?:six|sbx)\b/i.exec(gm[1]);
    return six !== null ? six[1].toLowerCase() : undefined;
}

/**
 * Reads the chassis reference from a vehicle definition.
 * @param text Vehicle definition text.
 * @returns Lowercase chassis filename with its CDF extension, or `undefined` without a reference.
 */
export function parseVdf(text: string): string | undefined {
    const m = /Chassis\s*=\s*(\S+)/i.exec(stripComments(text));
    if (m === null) {
        return undefined;
    }
    let cdf = m[1].toLowerCase();
    if (!cdf.endsWith('.cdf')) {
        cdf += '.cdf';
    }
    return cdf;
}

/**
 * Reads the first wheel mesh reference in a chassis definition.
 * @param cdfText Chassis definition text.
 * @returns Lowercase mesh basename, or `undefined` without a matching wheel.
 */
export function parseCdfWheel(cdfText: string): string | undefined {
    const wm = /Wheels\s*\{([\s\S]*?)\}/i.exec(stripComments(cdfText));
    if (wm === null) {
        return undefined;
    }
    const six = /([A-Za-z0-9_]+)\.six/i.exec(wm[1]);
    return six !== null ? six[1].toLowerCase() : undefined;
}

/**
 * Reads a placement transform.
 * @param body Object definition text with a Transform block.
 * @returns Rotation and translation components, or `undefined` with fewer than twelve numbers.
 */
export function parseTransform(body: string): number[] | undefined {
    const transform = /\bTransform\s*\{([^}]*)\}/.exec(body);
    const values = transform?.[1].match(/-?\d+\.?\d*(?:e[-+]?\d+)?/gi)?.map(Number);
    return values && values.length >= 12 ? values : undefined;
}

/**
 * Resolves scenery and player vehicle placements.
 * @param msaText Mission definition text.
 * @returns Placements with asset references and transforms.
 */
export function parseObjects(msaText: string): I82Placement[] {
    const out: I82Placement[] = [];
    const re = /\b(Object_Header|User_Header)\s*\{([\s\S]*?)\n\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(msaText)) !== null) {
        const body = m[2];
        const nums = parseTransform(body);
        const fm = /File:\s*([^\s]+)/.exec(body);
        if (!nums) {
            continue;
        }
        const player = m[1] === 'User_Header';
        const file = (fm?.[1] ?? '').toLowerCase();
        out.push({
            player,
            rot: [nums[0], nums[1], nums[2], nums[3], nums[4], nums[5], nums[6], nums[7], nums[8]],
            pos: [nums[9], nums[10], nums[11]],
            file: file === 'user.vdf' ? 'usercar.vdf' : file,
        });
    }
    return out;
}

/**
 * Builds colored box markers for mission objects and vehicles.
 * @param placements Mission placements to mark.
 * @returns Interleaved position and color vertices and triangle indices.
 */
export function buildObjectMarkers(placements: I82Placement[]): {
    vertices: Float32Array;
    indices: Uint32Array;
} {
    const HALF = 4;
    const corners: [number, number, number][] = [
        [-HALF, 0, -HALF],
        [HALF, 0, -HALF],
        [HALF, 0, HALF],
        [-HALF, 0, HALF],
        [-HALF, 2 * HALF, -HALF],
        [HALF, 2 * HALF, -HALF],
        [HALF, 2 * HALF, HALF],
        [-HALF, 2 * HALF, HALF],
    ];
    const faces = [
        [0, 1, 2],
        [0, 2, 3],
        [4, 6, 5],
        [4, 7, 6],
        [0, 4, 5],
        [0, 5, 1],
        [1, 5, 6],
        [1, 6, 2],
        [2, 6, 7],
        [2, 7, 3],
        [3, 7, 4],
        [3, 4, 0],
    ];
    const verts = new Float32Array(placements.length * 8 * 6);
    const indices = new Uint32Array(placements.length * faces.length * 3);
    let vo = 0,
        io = 0,
        vbase = 0;
    for (const p of placements) {
        const isVehicle = p.file.endsWith('.vdf');
        const r = isVehicle ? 0.85 : 0.6,
            g = isVehicle ? 0.2 : 0.55,
            b = isVehicle ? 0.2 : 0.7;
        for (const c of corners) {
            verts[vo++] = p.rot[0] * c[0] + p.rot[1] * c[1] + p.rot[2] * c[2] + p.pos[0];
            verts[vo++] = p.rot[3] * c[0] + p.rot[4] * c[1] + p.rot[5] * c[2] + p.pos[1];
            verts[vo++] = p.rot[6] * c[0] + p.rot[7] * c[1] + p.rot[8] * c[2] + p.pos[2];
            verts[vo++] = r;
            verts[vo++] = g;
            verts[vo++] = b;
        }
        for (const f of faces) {
            indices[io++] = vbase + f[0];
            indices[io++] = vbase + f[1];
            indices[io++] = vbase + f[2];
        }
        vbase += 8;
    }
    return { vertices: verts, indices };
}
