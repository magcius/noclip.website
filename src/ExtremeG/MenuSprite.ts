import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { decodeTex_I4, ImageSize } from '../Common/N64/Image.js';
import { assert } from '../util.js';
import { decodeIndexed, readTLUT, type LevelMesh, type LevelTexture } from './Level.js';

/**
 * Decodes four native textured vertices from a quad resource.
 * @param quad Source resource containing the effect quad vertices.
 * @returns Vertices in source order with position, texture coordinates and shade.
 */
export function readQuadVertices(quad: ArrayBufferSlice): {
    /** Local X coordinate. */
    x: number;
    /** Local Y coordinate. */
    y: number;
    /** Local Z coordinate. */
    z: number;
    /** Horizontal texture coordinate in 10.5 fixed point. */
    s: number;
    /** Vertical texture coordinate in 10.5 fixed point. */
    t: number;
    /** Red shade byte initialized to 255. */
    r: number;
    /** Green shade byte initialized to 255. */
    g: number;
    /** Blue shade byte initialized to 255. */
    b: number;
}[] {
    const view = quad.createDataView();
    return Array.from({ length: 4 }, (_, i) => {
        const p = i * 16;
        return {
            x: view.getInt16(p),
            y: view.getInt16(p + 2),
            z: view.getInt16(p + 4),
            s: view.getInt16(p + 8),
            t: view.getInt16(p + 10),
            r: 255,
            g: 255,
            b: 255,
        };
    });
}

/**
 * Builds a quad that combines intensity and alpha textures.
 * @param quad Source resource containing the effect quad vertices.
 * @param images Intensity images used by the quad's texture bindings.
 * @param names Display names in the same order as the resources.
 * @param billboard Whether the decoded quad should face the camera.
 * @returns Mesh and decoded intensity textures.
 */
export function readIntensityQuad(
    quad: ArrayBufferSlice,
    images: DataView[],
    names: string[],
    billboard: boolean,
): {
    /** Indexed geometry for the decoded artwork. */
    meshes: LevelMesh[];
    /** Decoded images referenced by the returned meshes. */
    textures: LevelTexture[];
} {
    const vertices = readQuadVertices(quad);
    const textures = images.map((src, key) => {
        const pixels = new Uint8Array(32 * 32 * 4);
        decodeTex_I4(pixels, src, 0, 32, 32);
        return { key, name: names[key], pixels, width: 32, height: 32 };
    });
    return {
        meshes: [
            {
                vertices,
                indices: [0, 1, 2, 0, 2, 3],
                texture: 0,
                alphaTexture: 1,
                billboard,
                doubleSided: true,
                translucent: true,
            },
        ],
        textures,
    };
}

/**
 * Builds the dual-texture effect for one cinematic color variant.
 * @param quad Source resource containing the effect quad vertices.
 * @param mask Intensity mask artwork.
 * @param variant Artwork variant number used in the texture viewer label.
 * @returns Quad geometry and its selected masks.
 * @throws If the quad or its intensity mask has an invalid length.
 */
export function readCinematicVariant(
    quad: ArrayBufferSlice,
    mask: ArrayBufferSlice,
    variant: number,
): {
    /** Indexed geometry grouped by material. */
    meshes: LevelMesh[];
    /** Texture images referenced by the meshes. */
    textures: LevelTexture[];
} {
    assert(quad.byteLength === 64 + 512 && mask.byteLength === 512);
    return readIntensityQuad(
        quad,
        [mask.createDataView(), quad.createDataView(64)],
        [`Variant effect / Artwork ${variant}`, 'Variant effect / Highlight'],
        true,
    );
}

/**
 * Decodes a scrolling two-layer cinematic surface.
 * @param quad Source resource containing the effect quad vertices.
 * @param masks Packed intensity mask textures.
 * @returns Textured meshes and their decoded masks.
 * @throws If the quad has an invalid length or the two masks are incomplete.
 */
export function readScrollingMesh(
    quad: ArrayBufferSlice,
    masks: ArrayBufferSlice,
): {
    /** Indexed geometry grouped by material. */
    meshes: LevelMesh[];
    /** Texture images referenced by the meshes. */
    textures: LevelTexture[];
} {
    assert(quad.byteLength === 64 && masks.byteLength >= 1024);
    return readIntensityQuad(
        quad,
        [masks.createDataView(0, 512), masks.createDataView(512, 512)],
        ['Unlock beam / Base', 'Unlock beam / Detail'],
        false,
    );
}

/**
 * Decodes tiled prize artwork and its shadows.
 * @param file Source resource containing the encoded data.
 * @returns Foreground and shadow meshes with their textures.
 * @throws If the artwork does not use an eight-bit indexed texture.
 */
export function readUnlockArtwork(file: ArrayBufferSlice): {
    /** Indexed geometry for the decoded artwork. */
    meshes: LevelMesh[];
    /** Decoded images referenced by the returned meshes. */
    textures: LevelTexture[];
} {
    const view = file.createDataView();
    const size = ImageSize.G_IM_SIZ_8b;
    assert(view.getUint16(10) === 8);
    const palette = readTLUT(file, view.getUint32(12) + 8, size, false);
    const shadows: LevelMesh[] = [];
    const tiles: LevelMesh[] = [];
    const textures: LevelTexture[] = [];
    let p = view.getUint32(16);
    for (let i = 0; i < view.getUint16(8); i++) {
        const w = view.getUint16(p);
        const h = view.getUint16(p + 2);
        const left = Math.floor(view.getInt16(p + 4) * 1.75);
        const top = Math.floor(view.getInt16(p + 6) * 1.75);
        textures.push({
            key: i,
            name: 'Unlock artwork / Tile ' + (i + 1),
            width: w,
            height: h,
            pixels: decodeIndexed(file, p + 8, w, h, size, palette),
        });
        for (const shadow of [true, false]) {
            const vertices = [
                [0, 0],
                [w, 0],
                [w, h],
                [0, h],
            ].map(([u, v]) => ({
                x: 0,
                y: -(top + (shadow ? -21 : -24) + Math.floor(v * 1.75)),
                z: -(left + (shadow ? 4 : 0) + Math.floor(u * 1.75)),
                s: u * 64,
                t: v * 64,
                r: 255,
                g: 255,
                b: 255,
            }));
            (shadow ? shadows : tiles).push({
                vertices,
                indices: [3, 2, 1, 3, 1, 0],
                texture: shadow ? null : i,
                primitiveColor: shadow ? 0x000000c0 : 0xffffffff,
                doubleSided: true,
                translucent: true,
            });
        }
        p += 8 + w * h;
    }
    return { meshes: [...shadows, ...tiles], textures };
}

/**
 * Reads a textured strip used by cinematic effects.
 * @param file Source resource containing the encoded data.
 * @returns Strip mesh and decoded texture.
 */
export function readCinematicStrip(file: ArrayBufferSlice): {
    /** Indexed geometry for the decoded artwork. */
    meshes: LevelMesh[];
    /** Decoded images referenced by the returned meshes. */
    textures: LevelTexture[];
} {
    const width = 64;
    const height = 32;
    const size = ImageSize.G_IM_SIZ_8b;
    const palette = readTLUT(file, width * height, size, false);
    const pixels = decodeIndexed(file, 0, width, height, size, palette);
    const vertices = [
        [-4096, -36, 0, 0],
        [4096, -36, 32767, 0],
        [4096, 36, 32767, 4096],
        [-4096, 36, 0, 4096],
    ].map(([x, y, s, t]) => ({ x, y, z: 0, s, t, r: 0, g: 0, b: 0 }));
    return {
        meshes: [
            {
                vertices,
                indices: [3, 2, 1, 3, 1, 0],
                texture: 0,
                translucent: true,
                doubleSided: true,
            },
        ],
        textures: [{ key: 0, name: 'Opening strip', width, height, pixels }],
    };
}

/**
 * Builds the sprite geometry for a cinematic slot kind.
 * @param file Source resource containing the encoded data.
 * @param kind Native effect kind selecting artwork or simulation behavior.
 * @param name Display name used to identify the asset.
 * @returns Sprite meshes and textures named for the resource.
 * @throws If the selected sprite does not use an eight-bit indexed texture.
 */
export function readCinematicSprite(
    file: ArrayBufferSlice,
    kind: number,
    name: string,
): {
    /** Indexed geometry for the decoded artwork. */
    meshes: LevelMesh[];
    /** Decoded images referenced by the returned meshes. */
    textures: LevelTexture[];
} {
    const index = [56, 57, 58, 63, 64].indexOf(kind);
    const x = index < 0 ? 560 : [72, 424, 544, 676, 792][index];
    const y = index < 0 ? 400 : 336;
    const record = Math.max(0, index) * 24;
    const view = file.createDataView();
    assert(view.getUint16(record + 10, true) === 8);
    const tlut = readTLUT(file, view.getUint32(record + 12, true) + 8, ImageSize.G_IM_SIZ_8b, true);
    if (kind === 51) {
        tlut.fill(0, 0, 4);
    }
    const meshes: LevelMesh[] = [];
    const textures: LevelTexture[] = [];
    let tile = view.getUint32(record + 16, true);
    for (let i = 0; i < view.getUint16(record + 8, true); i++) {
        const width = view.getUint16(tile, true);
        const height = view.getUint16(tile + 2, true);
        const left = x / 4 + view.getInt16(tile + 4, true);
        const top = y / 4 + view.getInt16(tile + 6, true);
        const pixels = decodeIndexed(file, tile + 8, width, height, ImageSize.G_IM_SIZ_8b, tlut);
        textures.push({ key: i, name: `${name} / Tile ${i + 1}`, width, height, pixels });
        const vertices = [
            [0, 0],
            [width, 0],
            [width, height],
            [0, height],
        ].map(([u, v]) => ({
            x: left + u,
            y: top + v,
            z: 0,
            s: u * 64,
            t: v * 64,
            r: 255,
            g: 255,
            b: 255,
        }));
        meshes.push({
            texture: i,
            vertices,
            indices: [0, 1, 2, 0, 2, 3],
            translucent: true,
            doubleSided: true,
        });
        tile += 8 + width * height;
    }
    return { meshes, textures };
}
