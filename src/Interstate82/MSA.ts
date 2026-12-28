import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { vec3 } from 'gl-matrix';
import { parseObjects, parseTransform, I82Placement } from './Objects.js';

/** Entry in the mission's numbered surface table. */
export interface I82Surface {
    /** Surface identifier in the mission. */
    index: number;
    /** Surface label from the mission definition. */
    name: string;
}

/** Lane count, surface texture and centerline of a mission road. */
export interface I82Road {
    /** Lowercase road texture filename, or an empty string without a texture reference. */
    filename: string;
    /** Lane count used to calculate road width. */
    lanes: number;
    /**
     * X and Z control-point pairs in travel order. Straight segments use two pairs and curves use
     * four.
     */
    segments: number[][];
}

function parseRoads(text: string): I82Road[] {
    const roads: I82Road[] = [];
    const re = /\bRoad\s*\{/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
        let depth = 1,
            i = m.index + m[0].length;
        const start = i;
        for (; i < text.length && depth > 0; i++) {
            if (text[i] === '{') {
                depth++;
            } else if (text[i] === '}') {
                depth--;
            }
        }
        const body = text.slice(start, i - 1);
        const fn = /Filename:\s*(\S+)/.exec(body);
        const lanesM = /Lanes:\s*(\d+)/.exec(body);
        const lanes = lanesM !== null ? parseInt(lanesM[1], 10) : 2;
        const segRe = /(Curved|Straight)\s*\{\s*Position\s*\{([\s\S]*?)\}/g;
        const segments: number[][] = [];
        let s: RegExpExecArray | null;
        while ((s = segRe.exec(body)) !== null) {
            const nums = (s[2].match(/-?\d+\.?\d*/g) ?? []).map(Number);
            const count = s[1] === 'Curved' ? 4 : 2;
            if (nums.length >= count * 3) {
                segments.push(
                    nums
                        .slice(0, count * 3)
                        .filter((_, i) => i % 3 !== 1)
                        .map(Math.fround),
                );
            }
        }
        if (segments.length) {
            roads.push({ filename: fn?.[1].toLowerCase() ?? '', lanes, segments });
        }
    }
    return roads;
}

/** Lighting and fog settings for a surface or underground altitude. */
export interface I82Atmosphere {
    /** Camera height in world units at which this atmosphere applies in full. */
    altitude: number;
    /** Mission clipping distance in world units. */
    clipPlane: number;
    /** Ambient light coefficient. */
    lightAmbient: number;
    /** Directional diffuse light coefficient. */
    lightDiffuse: number;
    /** Illumination color as three RGB bytes. */
    lightColor: Uint8Array;
    /** View distance at which fog begins. */
    fogMin: number;
    /** View distance at which fog attains its configured intensity. */
    fogMax: number;
    /** Fog strength at maximum distance. */
    fogIntensity: number;
    /** Fog color as normalized RGB components. */
    fogColor: vec3;
}

/** Local lighting contribution around a point in world space. */
export interface I82PointLight {
    /** Whether the mission marks the light for precomputed lighting. */
    prelight: boolean;
    /** Center of the light in world coordinates. */
    position: vec3;
    /** Influence radius in game units. */
    radius: number;
    /** RGB intensities on a 0 to 255 scale. */
    color: Uint8Array | vec3;
}

/** Scene placements, environment and asset references for an Interstate '82 world. */
export interface I82World {
    /** Description from the mission definition. */
    missionDescription: string;
    /** World-space direction used for sunlight. */
    lightDir: vec3;
    /** Aboveground lighting and fog settings. */
    surface: I82Atmosphere;
    /** Point lights placed in the world. */
    lights: I82PointLight[];
    /** Optional underground lighting and fog settings. */
    underground?: I82Atmosphere;
    /** Filename for the sky dome texture. */
    skyTexture: string;
    /** Filename for the horizon panorama. */
    horizonTexture: string;
    /** Vertical span of the horizon band on a unit-radius ring. */
    horizonHeight: number;
    /** World-space height of the water surface. */
    waterLevel: number;
    /** Optional reflection texture filename for underground materials. */
    undergroundReflectionMap?: string;
    /** Reflection texture filename for aboveground materials. */
    reflectionMap: string;
    /** Mission surface definitions sorted by index. */
    surfaces: I82Surface[];
    /** Distinct lowercase bitmap and TGA filenames referenced by the mission. */
    textureRefs: string[];
    /** Placed scenery and vehicles. */
    objects: I82Placement[];
    /** Road definitions in mission order. */
    roads: I82Road[];
    /** Precipitation type, or `undefined` for dry weather. */
    weather: 'snow' | 'rain' | undefined;
}

function scalarMap(text: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
        if (m !== null) {
            out.set(m[1], m[2].replace(/"/g, '').trim());
        }
    }
    return out;
}

function num(map: Map<string, string>, key: string, dflt: number): number {
    const v = map.get(key);
    const n = v !== undefined ? parseFloat(v) : NaN;
    return Number.isFinite(n) ? n : dflt;
}

function readAtmosphere(map: Map<string, string>, prefix: string): I82Atmosphere {
    const field = (key: string, fallback: number) => num(map, prefix + key, fallback);
    return {
        altitude: field('Fog_Altitude', 0),
        clipPlane: field('Clipping_Plane', 300),
        lightAmbient: Math.fround(field('Light_Ambiant', 0.2)),
        lightDiffuse: Math.fround(field('Light_Diffuse', 0.6)),
        lightColor: Uint8Array.of(
            field('Light_Red', 255),
            field('Light_Green', 255),
            field('Light_Blue', 255),
        ),
        fogMin: field('Fog_Min', 65),
        fogMax: field('Fog_Max', 300),
        fogIntensity: field('Fog_Intensity', 1),
        fogColor: vec3.fromValues(
            field('Fog_Red', 163) / 255,
            field('Fog_Green', 182) / 255,
            field('Fog_Blue', 213) / 255,
        ),
    };
}

/**
 * Reads the world definition from an Interstate '82 mission.
 * @param buf MSA file bytes.
 * @returns Objects, roads, lights, atmosphere and surface definitions.
 */
export function parseMSA(buf: ArrayBufferSlice): I82World {
    const text = new TextDecoder('latin1').decode(buf.createTypedArray(Uint8Array));
    const worldData = /\bWorld_Data\s*\{([^}]*)\}/.exec(text)?.[1] ?? '';
    const m = scalarMap(worldData);
    const sky = scalarMap(/\bSky\s*\{([^}]*)\}/.exec(text)?.[1] ?? '');
    const lights: I82PointLight[] = [];
    for (const [, body] of text.matchAll(/\bLight_Object_Header\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)) {
        const transform = parseTransform(body);
        const fields = scalarMap(body);
        const radius = Math.fround(num(fields, 'Light_Radius', 0));
        if (transform && radius > 0) {
            lights.push({
                prelight: num(fields, 'Prelight', 0) !== 0,
                position: vec3.fromValues(transform[9], transform[10], transform[11]),
                radius,
                color: Uint8Array.of(
                    num(fields, 'Light_Red', 255),
                    num(fields, 'Light_Green', 255),
                    num(fields, 'Light_Blue', 255),
                ),
            });
        }
    }

    const surfaces: I82Surface[] = [];
    const surfBlock = /Surfaces\s*\{([\s\S]*?)\n\}/.exec(text);
    if (surfBlock !== null) {
        const re = /Name:\s*([^\n{]+?)\s*\{[\s\S]*?Index:\s*(\d+)/g;
        let s: RegExpExecArray | null;
        while ((s = re.exec(surfBlock[1])) !== null) {
            surfaces.push({ name: s[1].trim(), index: parseInt(s[2], 10) });
        }
        surfaces.sort((a, b) => a.index - b.index);
    }

    const textureRefs = [
        ...new Set((text.match(/[A-Za-z0-9_]+\.(?:bmp|tga)/gi) ?? []).map((s) => s.toLowerCase())),
    ];

    return {
        missionDescription: m.get('Mission_Description') ?? '',
        lightDir: vec3.fromValues(
            num(m, 'Light_X', 0.41),
            num(m, 'Light_Y', 0.82),
            num(m, 'Light_Z', 0.41),
        ),
        surface: readAtmosphere(m, ''),
        lights,
        underground: num(m, 'Underground', 0) ? readAtmosphere(m, 'Underground_') : undefined,
        skyTexture: (sky.get('Sky_Texture') ?? '').toLowerCase(),
        horizonTexture: (sky.get('Horizon_Texture') ?? '').toLowerCase(),
        horizonHeight: num(sky, 'Horizon_Height', 0.5),
        waterLevel: 0.5,
        undergroundReflectionMap: m.get('Underground_Reflection_Map')?.toLowerCase(),
        reflectionMap: (m.get('Reflection_Map') ?? '').toLowerCase(),
        surfaces,
        textureRefs,
        objects: parseObjects(text),
        roads: parseRoads(text),
        weather: /\bWeather_Snowing\b/.test(worldData)
            ? 'snow'
            : /\bWeather_(Thunderstorm|Raining)\b/.test(worldData)
              ? 'rain'
              : undefined,
    };
}
