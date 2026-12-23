import ArrayBufferSlice from '../ArrayBufferSlice.js';

/** True-color pixels decoded from a TGA image. */
export interface DecodedImage {
    /** Number of pixels in a row. */
    width: number;
    /** Number of pixel rows. */
    height: number;
    /** Four bytes per pixel in RGBA order, starting with the top row. */
    rgba: Uint8Array;
}

/**
 * Decodes uncompressed or run-length encoded 24-bit and 32-bit TGA images.
 * @param buf TGA file bytes.
 * @returns Top-down RGBA image, or `undefined` for unsupported image data.
 */
export function decodeTGA(buf: ArrayBufferSlice): DecodedImage | undefined {
    const u8 = buf.createTypedArray(Uint8Array);
    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const idLength = u8[0];
    const colorMapType = u8[1];
    const imageType = u8[2];
    const width = view.getUint16(12, true);
    const height = view.getUint16(14, true);
    const bpp = u8[16];
    const descriptor = u8[17];

    if (colorMapType !== 0 || (imageType !== 2 && imageType !== 10) || (bpp !== 24 && bpp !== 32)) {
        return undefined;
    }
    const bytesPerPixel = bpp >>> 3;
    const pixelCount = width * height;
    let o = 18 + idLength;

    const src = new Uint8Array(pixelCount * bytesPerPixel);
    if (imageType === 2) {
        src.set(u8.subarray(o, o + src.length));
    } else {
        let dst = 0;
        while (dst < src.length && o < u8.length) {
            const packet = u8[o++];
            const count = (packet & 0x7f) + 1;
            if (packet & 0x80) {
                for (let i = 0; i < count; i++) {
                    for (let b = 0; b < bytesPerPixel; b++) {
                        src[dst++] = u8[o + b];
                    }
                }
                o += bytesPerPixel;
            } else {
                const n = count * bytesPerPixel;
                src.set(u8.subarray(o, o + n), dst);
                dst += n;
                o += n;
            }
        }
    }

    const rgba = new Uint8Array(pixelCount * 4);
    const flip = (descriptor & 0x20) === 0;
    for (let y = 0; y < height; y++) {
        const srcRow = y;
        const dstRow = flip ? height - 1 - y : y;
        for (let x = 0; x < width; x++) {
            const s = (srcRow * width + x) * bytesPerPixel;
            const d = (dstRow * width + x) * 4;
            rgba[d + 0] = src[s + 2];
            rgba[d + 1] = src[s + 1];
            rgba[d + 2] = src[s + 0];
            rgba[d + 3] = bytesPerPixel === 4 ? src[s + 3] : 255;
        }
    }
    return { width, height, rgba };
}
