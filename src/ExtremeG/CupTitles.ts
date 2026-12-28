import { mat4 } from 'gl-matrix';
import type { Camera } from '../Camera.js';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { FakeTextureHolder, TextureMapping } from '../TextureHolder.js';
import { GfxCompareMode, GfxProgram } from '../gfx/platform/GfxPlatform.js';
import { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import {
    GfxRendererLayer,
    GfxRenderInstManager,
    makeSortKey,
    setSortKeyBias,
} from '../gfx/render/GfxRenderInstManager.js';
import { assert } from '../util.js';
import { SceneAnimation } from './Animation.js';
import { LEVEL_SCALE } from './Render.js';
import { MenuGraphics, MenuQuadProgram, type Glyph, type MenuTile } from './MenuGraphics.js';

const acclaimText = 'ENTERTAINMENT, INC.';
const probeText = 'ENTERTAINMENT';

/** Selectable prize codes and their accompanying frontend text. */
interface UnlockCodes {
    /** Display names offered in the code selector. */
    names: string[];
    /** Heading shown above the selected code. */
    label: string;
    /** Messages indexed alongside the code names. */
    messages: string[];
}

/** Clips and text used by the cup title compositor. */
interface TitleScenes {
    /** Acclaim logo animation when present. */
    acclaim?: SceneAnimation;
    /** Probe logo animation when present. */
    probe?: SceneAnimation;
    /** Clip supplying foreground title artwork. */
    overlay?: SceneAnimation;
    /** Text and selectable codes for the prize page. */
    prize?: {
        /** Prize page heading. */
        heading: string;
        /** Body lines in display order. */
        lines: string[];
        /** Code selector data when the prize offers a code. */
        codes?: UnlockCodes;
    };
}

/** Draws opening logos, cup titles and prize text. */
export class CupTitles extends MenuGraphics {
    private marks = new Map<SceneAnimation, MenuTile>();
    private codeProgram?: GfxProgram;
    private clipFromLabel = mat4.create();
    /** Currently selected entry in the prize code list. */
    public codeIndex = 0;

    /**
     * Looks up the prize's selectable code names.
     * @returns Display names in selection order, or undefined on pages without codes.
     */
    public get codeNames(): string[] | undefined {
        return this.scenes.prize?.codes?.names;
    }

    /**
     * Loads glyphs, logo artwork and overlays used by the supplied scenes.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param font Bitmap font resource used to load the required glyphs.
     * @param scenes Title clips and optional prize text to draw.
     * @param banner Optional banner artwork for the title.
     * @param overlaySprite Tiled overlay artwork for the title.
     * @throws If the overlay sprite spans more or fewer than one tile.
     */
    constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        font: ArrayBufferSlice | null,
        private scenes: TitleScenes,
        banner?: ArrayBufferSlice | null,
        overlaySprite?: ArrayBufferSlice,
    ) {
        super(cache, holder);
        const { acclaim, probe, overlay, prize } = scenes;
        const loadMark = (
            clip: SceneAnimation,
            banner: ArrayBufferSlice,
            name: string,
            x: number,
            y: number,
        ) => {
            const tiles = this.loadSprite(banner, 0, name);
            assert(tiles.length === 1);
            const tile = tiles[0];
            this.marks.set(clip, { ...tile, x: x + tile.x, y: y + tile.y });
        };
        if (banner && acclaim) {
            loadMark(acclaim, banner, 'Acclaim registration mark', acclaim.xg1 ? 288 : 256, 72);
        }
        if (overlay && overlaySprite) {
            loadMark(overlay, overlaySprite, 'Extreme-G title mark', 264, 48);
        }
        if (!font) {
            return;
        }
        if (prize) {
            let text = prize.heading + prize.lines.join('');
            if (prize.codes) {
                const code = new MenuQuadProgram();
                code.setDefineBool('PRIZE_CODE', true);
                this.codeProgram = cache.createProgram(code);
                text +=
                    prize.codes.label.replace('%1', '') +
                    prize.codes.names.join('') +
                    prize.codes.messages.join('');
            }
            this.loadStrike(font, 16, text);
        } else {
            this.loadStrike(font, 13, acclaim ? acclaimText : probeText);
        }
        if (probe) {
            this.loadStrike(font, 5, 'TM');
        }
    }

    /**
     * Composes the title artwork and text for the active clip.
     * @param manager Destination render instruction manager.
     * @param camera Camera through which to project the title geometry.
     * @param animation Clip supplying the actor slots, lights and current frame.
     * @param looped Whether playback has wrapped to the start of the clip.
     */
    public draw(
        manager: GfxRenderInstManager,
        camera: Camera,
        animation: SceneAnimation,
        looped = false,
    ): void {
        const { probe, overlay, prize } = this.scenes;
        const acclaim = animation === this.scenes.acclaim;
        const logo = animation === overlay;
        if (!prize && !acclaim && !logo && animation !== probe) {
            return;
        }
        const xg1 = animation.xg1;
        const elapsed = animation.frame - (acclaim ? (xg1 ? 138 : 250) : xg1 ? 90 : 100);
        if (!prize && !logo && elapsed <= 0) {
            return;
        }
        const sortKey =
            acclaim || xg1
                ? setSortKeyBias(makeSortKey(GfxRendererLayer.TRANSLUCENT + 1), prize ? 255 : 2)
                : makeSortKey(GfxRendererLayer.BACKGROUND, 2);
        let label = false;
        const depth = 1 - (acclaim || xg1 ? 0x3fff : 0x6fff) / 0x7fff;
        const quad = (
            mapping: TextureMapping,
            x: number,
            y: number,
            w: number,
            h: number,
            s: number,
            sw: number,
            th: number,
            top: number,
            bottom: number,
            alpha: number,
            projected = false,
        ) => {
            const key = label
                ? setSortKeyBias(makeSortKey(GfxRendererLayer.TRANSLUCENT + 1), 37)
                : sortKey;
            this.submitQuad(
                manager,
                mapping,
                key,
                [
                    x,
                    y,
                    w,
                    h,
                    s,
                    0,
                    sw,
                    th,
                    top / 255,
                    bottom / 255,
                    alpha,
                    0,
                    4 / (3 * camera.aspect),
                    depth,
                    +projected,
                    +xg1,
                ],
                prize ? GfxCompareMode.Always : GfxCompareMode.GreaterEqual,
                label ? this.codeProgram : this.program,
                label ? this.clipFromLabel : undefined,
            );
        };
        const glyphAlpha = (level: number) => ((Math.min(255, level) >>> 4) + 2) / 17;
        if (prize) {
            const { heading, codes } = prize;
            const frame = animation.frame;
            const lines = codes
                ? codes.messages[Math.min(this.codeIndex, 2)].split(/[\r\n]+/)
                : prize.lines;
            const grouped = new Map<Glyph, { x: number; y: number; alpha: number }[]>();
            const queueLine = (
                text: string,
                baseline: number,
                opacity: (index: number) => number,
                regionWidth = 320,
            ) => {
                const width = (ch: string) => this.glyphs.get('16' + ch)?.width ?? 10;
                let lineWidth = 0;
                for (const ch of text) {
                    lineWidth += width(ch) - 2;
                }
                let x = Math.trunc((regionWidth - lineWidth - 2) / 2);
                for (let i = 0; i < text.length; i++) {
                    const g = this.glyphs.get('16' + text[i]);
                    const level = opacity(i);
                    if (g && level > 0) {
                        if (!grouped.has(g)) {
                            grouped.set(g, []);
                        }
                        grouped
                            .get(g)!
                            .push({ x, y: baseline - g.baseline, alpha: glyphAlpha(level) });
                    }
                    x += width(text[i]) - 2;
                }
            };
            const flush = () => {
                for (const [g, positions] of grouped) {
                    for (const { x, y, alpha } of positions.reverse()) {
                        if (label) {
                            quad(
                                g.mapping,
                                x + 2,
                                y + 2,
                                g.width,
                                g.height,
                                0,
                                g.bitmapWidth,
                                g.bitmapHeight,
                                0,
                                0,
                                (alpha * 128) / 255,
                            );
                            quad(
                                g.mapping,
                                x,
                                y,
                                g.width,
                                g.height,
                                0,
                                g.bitmapWidth,
                                g.bitmapHeight,
                                255,
                                64,
                                alpha,
                            );
                        } else {
                            const w = g.width - 1;
                            const h = g.height - 1;
                            quad(
                                g.mapping,
                                x + 2,
                                y + 2,
                                w - 2,
                                h - 2,
                                0.25,
                                w - 2,
                                h - 2,
                                0,
                                0,
                                (alpha * 128) / 255,
                            );
                            quad(g.mapping, x, y, w, h, 0.25, w, h, 255, 255, alpha);
                        }
                    }
                }
                grouped.clear();
            };
            if (codes) {
                const slot = animation.slots.find((s) => s.kind === 11)!;
                if (slot.visible) {
                    slot.modelMatrix(this.clipFromLabel, LEVEL_SCALE);
                    const scale = LEVEL_SCALE * 1.2;
                    mat4.scale(this.clipFromLabel, this.clipFromLabel, [scale, scale, scale]);
                    mat4.mul(this.clipFromLabel, camera.clipFromWorldMatrix, this.clipFromLabel);
                    label = true;
                    for (const [i, line] of codes.label
                        .replace('%1', codes.names[this.codeIndex])
                        .split(/[\r\n]+/)
                        .entries()) {
                        queueLine(line, -24 + 24 * i, () => 255, 1);
                    }
                    flush();
                    label = false;
                }
            }
            const headingOpacity = 512 - Math.abs(frame - 75) * 16;
            if (headingOpacity > 0) {
                queueLine(heading, 120, () => headingOpacity);
            }
            if (looped || frame > 320) {
                let first = 0;
                for (const [i, line] of lines.entries()) {
                    queueLine(line, 96 + i * 22, (j) =>
                        looped ? 255 : (frame - 320 - first - j) * 16,
                    );
                    first += line.length;
                }
            }
            flush();
            return;
        }
        if (acclaim || logo) {
            const m = this.marks.get(animation)!;
            quad(
                m.mapping,
                m.x,
                m.y,
                m.width,
                m.height,
                0,
                m.width,
                m.height,
                255,
                255,
                logo ? 1 : Math.min(1, (elapsed * 8) / 255),
            );
            if (logo) {
                return;
            }
        } else {
            let x = xg1 ? 228 : 216;
            for (const ch of 'TM') {
                const g = this.glyphs.get('5' + ch)!;
                quad(
                    g.mapping,
                    x,
                    (xg1 ? 104 : 85) - g.baseline,
                    g.width - 1,
                    g.height - 1,
                    0.25,
                    g.width - 1,
                    g.height - 1,
                    128,
                    128,
                    glyphAlpha(elapsed * 12),
                );
                x += g.width - 2;
            }
        }
        const text = acclaim ? acclaimText : probeText;
        const spacing = acclaim ? 3 : xg1 ? 1 : 2;
        const width = (ch: string) => (ch === ' ' ? 9 : this.glyphs.get('13' + ch)!.width);
        let total = (text.length - 1) * spacing;
        for (const ch of text) {
            total += width(ch);
        }
        let x = Math.trunc((320 - total) / 2) - (xg1 ? 0 : acclaim ? 12 : 13);
        for (let i = 0; i < text.length; i++) {
            const age = elapsed - (xg1 && acclaim ? Math.trunc((i * 2) / 3) : i);
            if (age <= 0) {
                break;
            }
            const ch = text[i];
            const g = this.glyphs.get('13' + ch);
            if (g) {
                quad(
                    g.mapping,
                    x,
                    (acclaim ? 148 : xg1 ? 156 : 150) - g.baseline,
                    g.width,
                    g.height,
                    0,
                    g.bitmapWidth,
                    g.bitmapHeight,
                    128,
                    64,
                    glyphAlpha(age * (acclaim && !xg1 ? 12 : 16)),
                    true,
                );
            }
            x += width(ch) + spacing;
        }
    }
}
