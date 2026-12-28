import ArrayBufferSlice from '../ArrayBufferSlice.js';

const tagMovs = 0x53564f4d;
const tagMovt = 0x54564f4d;
const tagPall = 0x4c4c4150;
const tagFram = 0x4d415246;
const tagBlak = 0x4b414c42;
const tagLoop = 0x504f4f4c;
const chunkHeaderSize = 16;
const frameHeaderSize = 12 + 0x18;

const frameTimeOffset = 7680;

interface Chunk {
    tag: number;
    track: number;
    ticks: number;
    offset: number;
    size: number;
}

/** A movie track's 8-bit image and palette. */
export class MovieTrack {
    /** Palette indices, top row first. */
    public indices: Uint8Array;
    /** 256 RGBA8 palette entries. */
    public palette = new Uint8Array(256 * 4);
    /** The resolved RGBA8 image. */
    public rgba: Uint8Array;
    /** Whether the image changed since it was last uploaded. */
    public dirty = true;

    constructor(
        /** Width in pixels. */
        public width: number,
        /** Height in pixels. */
        public height: number,
    ) {
        this.indices = new Uint8Array(width * height);
        this.rgba = new Uint8Array(width * height * 4);
    }

    /** Resolves the palette indices into `rgba`. */
    public resolve(): void {
        for (let i = 0; i < this.indices.length; i++) {
            this.rgba.set(
                this.palette.subarray(this.indices[i] * 4, this.indices[i] * 4 + 4),
                i * 4,
            );
        }
    }

    /**
     * Resolves the palette indices into the RGBA8 image.
     *
     * @returns RGBA8 image in a buffer the track reuses on later calls.
     */
    public pixels(): Uint8Array {
        this.resolve();
        return this.rgba;
    }
}

/** Plays an MMV movie's chunk stream into its tracks. */
export class MoviePlayer {
    /** Tracks by track number. */
    public tracks = new Map<number, MovieTrack>();
    private chunks: Chunk[] = [];
    private dataStart = 0;
    private read = 0;
    private loopTicks = 0;
    private lastTick = -Infinity;
    private startPending = true;
    private bytes: Uint8Array;
    private view: DataView;

    constructor(buffer: ArrayBufferSlice) {
        this.bytes = buffer.createTypedArray(Uint8Array);
        this.view = buffer.createDataView();
        let pos = 0;
        while (pos + chunkHeaderSize <= this.bytes.length) {
            const tag = this.view.getUint32(pos, true);
            const track = this.view.getInt32(pos + 4, true);
            const size = this.view.getInt32(pos + 8, true);
            const ticks = this.view.getInt32(pos + 12, true);
            const c: Chunk = { tag, track, ticks, offset: pos + chunkHeaderSize, size };
            if (tag === tagMovt) {
                const w = this.view.getInt16(c.offset + 4, true);
                const h = this.view.getInt16(c.offset + 6, true);
                this.tracks.set(track, new MovieTrack(w, h));
            } else if (tag !== tagMovs) {
                this.chunks.push(c);
            }
            pos = c.offset + size;
        }
    }

    /**
     * Advances playback, rewinding when the frame goes backwards.
     *
     * @param frame Animation frame to play up to.
     */
    public setFrame(frame: number): void {
        const tick = Math.trunc(((frame + frameTimeOffset) * 1000) / 960);
        if (this.startPending) {
            this.loopTicks = tick;
            this.startPending = false;
        }
        if (tick < this.lastTick) {
            this.read = this.dataStart;
            this.loopTicks = 0;
        }
        this.lastTick = tick;

        let videoDispatched = false;
        while (this.read < this.chunks.length) {
            const c = this.chunks[this.read];
            if (tick < this.loopTicks + c.ticks) {
                return;
            }
            if (c.tag === tagPall || c.tag === tagFram || c.tag === tagBlak) {
                if (videoDispatched) {
                    return;
                }
                videoDispatched = true;
                this.dispatch(c);
            } else if (c.tag === tagLoop) {
                this.loopTicks += c.ticks;
            }
            this.read = c.tag === tagLoop ? this.dataStart : this.read + 1;
        }
    }

    private dispatch(c: Chunk): void {
        const t = this.tracks.get(c.track);
        if (t === undefined) {
            return;
        }
        if (c.tag === tagPall) {
            const count = this.view.getInt32(c.offset, true);
            for (let i = 0; i < count && i < 256; i++) {
                const o = c.offset + 8 + i * 4;
                t.palette.set(this.bytes.subarray(o, o + 4), i * 4);
            }
        } else if (c.tag === tagFram) {
            const x = this.view.getInt16(c.offset, true);
            const y = this.view.getInt16(c.offset + 2, true);
            const bm = c.offset + 12;
            const w = this.view.getInt16(bm + 6, true);
            const h = this.view.getInt16(bm + 8, true);
            const format = this.view.getUint8(bm + 5) & 0x0f;
            const bytesPerRow = this.view.getInt16(bm + 10, true);
            this.drawFrame(t, c.offset + frameHeaderSize, format, x, y, w, h, bytesPerRow);
        } else {
            const color = this.view.getUint32(c.offset, true);
            let index = 0;
            for (let i = 0; i < 256; i++) {
                if (new DataView(t.palette.buffer).getUint32(i * 4, true) === color) {
                    index = i;
                    break;
                }
            }
            t.indices.fill(index);
        }
        t.dirty = true;
    }

    private drawFrame(
        t: MovieTrack,
        pos: number,
        format: number,
        x: number,
        y: number,
        w: number,
        h: number,
        bytesPerRow: number,
    ): void {
        const put = (row: number, col: number, v: number) => {
            const tx = x + col;
            const ty = y + row;
            if (tx >= 0 && ty >= 0 && tx < t.width && ty < t.height) {
                t.indices[ty * t.width + tx] = v;
            }
        };
        if (format === 5) {
            const d = this.bytes;
            for (let row = 0; row < h && d[pos] !== 0; row++) {
                let col = 0;
                while (col < w) {
                    const ctl = d[pos++];
                    const n = ctl & 0x7f;
                    if (ctl & 0x80) {
                        for (let k = 0; k < n; k++) {
                            put(row, col + k, d[pos++]);
                        }
                    } else {
                        const v = d[pos++];
                        for (let k = 0; k < n; k++) {
                            put(row, col + k, v);
                        }
                    }
                    col += n;
                }
            }
        } else {
            for (let row = 0; row < h; row++) {
                for (let col = 0; col < w; col++) {
                    put(row, col, this.bytes[pos + row * bytesPerRow + col]);
                }
            }
        }
    }
}
