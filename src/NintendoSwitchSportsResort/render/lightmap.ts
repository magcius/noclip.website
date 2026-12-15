import {
    HalfFloatType,
    LinearFilter,
    LinearMipmapLinearFilter,
    RGBFormat,
    RGB_BPTC_UNSIGNED_Format,
    Texture,
    Vector2,
} from './gfx/model.js';

export async function loadHalfIrradiance(texture: Texture, buffer: ArrayBuffer) {
    const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
    const decoded = await new Response(stream).arrayBuffer();
    const [width, height, levels] = new Uint32Array(decoded, 0, 3);
    texture.format = RGBFormat;
    texture.type = HalfFloatType;
    texture.internalFormat = 'RGB16F';
    let offset = 12;
    for (let i = 0; i < levels; i++) {
        const w = Math.max(1, width >> i),
            h = Math.max(1, height >> i);
        const data = new Uint16Array(decoded, offset, w * h * 3);
        offset += data.byteLength;
        texture.mipmaps.push({ width: w, height: h, data });
    }
    if (offset !== decoded.byteLength) throw Error('Invalid floating-point irradiance atlas size');
    texture.image = texture.mipmaps[0];
    texture.magFilter = LinearFilter;
    texture.minFilter = levels > 1 ? LinearMipmapLinearFilter : LinearFilter;
    texture.needsUpdate = true;
}

export function loadIrradiance(texture: Texture, buffer: ArrayBuffer) {
    const [width, height, levels] = new Uint32Array(buffer, 0, 3);
    const paddedW = Math.ceil(width / 4) * 4,
        paddedH = Math.ceil(height / 4) * 4;
    texture.format = RGB_BPTC_UNSIGNED_Format;
    texture.image = { width: paddedW, height: paddedH };
    texture.userData.uvScale = new Vector2(width / paddedW, height / paddedH);
    texture.mipmaps = [];
    let offset = 12;
    for (let level = 0; level < levels; level++) {
        const w = Math.max(1, width >> level),
            h = Math.max(1, height >> level);
        const gpuW = Math.max(1, paddedW >> level),
            gpuH = Math.max(1, paddedH >> level);
        const cols = Math.ceil(w / 4),
            rows = Math.ceil(h / 4),
            pitch = Math.ceil(gpuW / 4),
            lines = Math.ceil(gpuH / 4);
        const source = new Uint8Array(buffer, offset, cols * rows * 16);
        offset += source.byteLength;
        let data = source;
        if (cols !== pitch || rows !== lines) {
            data = new Uint8Array(pitch * lines * 16);
            for (let y = 0; y < lines; y++) {
                const start = Math.min(y, rows - 1) * cols * 16;
                const row = source.subarray(start, start + cols * 16);
                data.set(row, y * pitch * 16);
                if (cols < pitch) data.set(row.subarray(-16), (y * pitch + cols) * 16);
            }
        }
        texture.mipmaps.push({ width: gpuW, height: gpuH, data });
    }
    if (offset !== buffer.byteLength) throw Error('Invalid irradiance atlas size');
    texture.magFilter = LinearFilter;
    texture.minFilter = levels > 1 ? LinearMipmapLinearFilter : LinearFilter;
    texture.needsUpdate = true;
}
