import { r5g5b5a1 } from '../Common/N64/Image.js';

/** Simulates a strip of fire and converts its intensity field into two textures. */
export class HeatStyle {
    private centers = new Int16Array(8);
    private intensity = new Uint8Array(32 * 49);
    /** Row-major RGBA8 color output, 32 pixels wide by 48 high. */
    public readonly color = new Uint8Array(32 * 48 * 4);
    /** Row-major 32 × 48 single-channel detail mask, expanded to eight bits per texel. */
    public readonly detail = new Uint8Array(32 * 48);

    /**
     * Initializes the heat field and seeds its eight moving heat sources.
     * @param art Texture resource containing a quad, a big-endian RGBA5551 palette, and detail
     *     values.
     * @param random Callback returning an integer from zero up to the supplied exclusive limit.
     * @param palette Palette index identifying this style, defaulting to zero.
     * @param colors Optional view of the 49 palette entries, defaulting to the palette in the
     *     resource.
     */
    constructor(
        private art: DataView,
        random: (limit: number) => number,
        /** Palette index identifying this style, defaulting to zero. */
        public readonly palette = 0,
        private colors = new DataView(art.buffer, art.byteOffset + 64, 98),
    ) {
        this.reset(random);
    }

    /**
     * Clears both images, restores opaque alpha, and reseeds the heat sources.
     * @param random Bounded random-integer source for initial source positions.
     */
    public reset(random: (limit: number) => number): void {
        this.intensity.fill(0);
        this.color.fill(0);
        this.detail.fill(0);
        random(64);
        for (let i = 0; i < 8; i++) {
            this.centers[i] = random(32);
        }
        for (let i = 3; i < this.color.length; i += 4) {
            this.color[i] = 255;
        }
    }

    /**
     * Propagates heat one row upward and updates the hidden source row for the next tick.
     * @param random Bounded random-integer source for lateral source motion.
     */
    public advance(random: (limit: number) => number): void {
        const bottom = 32 * 48;
        this.intensity.fill(0, bottom);
        this.centers[0] = 16;
        for (let i = 0; i < 8; i++) {
            const center = this.centers[i];
            const radius = i === 0 ? 15 : 6;
            for (let x = Math.max(0, center - radius); x < Math.min(32, center + radius); x++) {
                this.intensity[bottom + x] = Math.min(
                    48,
                    this.intensity[bottom + x] + radius - Math.abs(x - center),
                );
            }
            let next = center + (random(96) >>> 5) - 1;
            if (next < radius) {
                next += 32 - radius * 2;
            }
            if (next >= 32 - radius) {
                next -= 32 - radius * 2;
            }
            this.centers[i] = next;
        }
        for (let i = 0; i < bottom; i++) {
            this.intensity[i] = Math.max(0, this.intensity[i + 32] - 1);
        }
    }

    /**
     * Writes the current intensity field into the color and detail buffers for upload.
     * @param xg1 Selects XG1's palette indexing and treatment of cooled texels. Defaults to XG2.
     */
    public convert(xg1 = false): void {
        for (let y = 1; y < 48; y += 2) {
            for (let x = 0; x < 32; x += 4) {
                const at = y * 32 + x;
                if (
                    !xg1 &&
                    !(
                        this.intensity[at] |
                        this.intensity[at + 1] |
                        this.intensity[at + 2] |
                        this.intensity[at + 3]
                    )
                ) {
                    this.detail.fill(0, at - 32, at - 28);
                    this.detail.fill(0, at, at + 4);
                    continue;
                }
                for (let j = 0; j < 4; j++) {
                    const n = this.intensity[at + j];
                    for (let row = 0; row < 2; row++) {
                        const pixel = at + j - 32 + row * 32;
                        const index = xg1 ? Math.max(0, n + row - 1) : n + row;
                        r5g5b5a1(this.color, pixel * 4, this.colors.getUint16(2 * index));
                        this.detail[pixel] = this.art.getUint8(64 + 98 + index) * 17;
                    }
                }
            }
        }
    }
}
