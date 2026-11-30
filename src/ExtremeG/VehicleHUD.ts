import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { decompress } from '../Common/Compression/LZSS.js';
import { FakeTextureHolder } from '../TextureHolder.js';
import type { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import {
    GfxRendererLayer,
    GfxRenderInstManager,
    makeSortKey,
    setSortKeyBias,
} from '../gfx/render/GfxRenderInstManager.js';
import { MenuRectangleGraphics, type MenuTile } from './MenuGraphics.js';

/** Localized bike descriptions, statistics and controller hints for vehicle selection. */
export interface VehicleMenuData {
    /** Bike entries in selection order. */
    bikes: {
        /** Bike name shown in the preview. */
        name: string;
        /** Vehicle class displayed alongside the bike name. */
        classification: string;
        /** Stat values used to draw the comparison bars. */
        statistics: number[];
    }[];
    /** Sprite frame indices for statistic labels. */
    labelFrames: number[];
    /** Controller hint displayed by the vehicle menu. */
    hint: string;
}

const statsLayer = setSortKeyBias(makeSortKey(GfxRendererLayer.TRANSLUCENT + 1), 1);
const hintLayer = makeSortKey(GfxRendererLayer.TRANSLUCENT + 3);

/** Draws the original vehicle selection labels, hints and statistic bars. */
export class VehicleHUD extends MenuRectangleGraphics {
    private frames: MenuTile[][];
    private initialStats = [0, 0, 0, 0, 0];
    private player = 'Player1';

    /**
     * Loads the labels, sprites and font used by the bike preview.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param data Bike descriptions, stat values and localized hints.
     * @param font Bitmap font resource used to load the required glyphs.
     * @param sprites Sprite bank for the vehicle statistics display.
     */
    constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        private data: VehicleMenuData,
        font: ArrayBufferSlice,
        sprites: ArrayBufferSlice,
    ) {
        super(cache, holder);
        const artwork = decompress(
            sprites.createDataView(4),
            sprites.createDataView().getUint32(0),
        );
        this.frames = Array.from({ length: 15 }, (_, i) =>
            this.loadSprite(artwork, i, 'Vehicle statistics / Frame ' + i),
        );
        this.loadStrike(
            font,
            5,
            data.hint + this.player + data.bikes.map((b) => b.classification).join(''),
        );
        this.loadStrike(font, 16, data.bikes.map((b) => b.name).join(''));
    }

    private statistics(index: number, elapsed: number): number[] {
        let ticks = Math.max(0, elapsed);
        return this.data.bikes[index].statistics.map((target, i) => {
            const delta = target * 2 - this.initialStats[i];
            const step = Math.min(Math.abs(delta), ticks);
            ticks -= step;
            return this.initialStats[i] + Math.sign(delta) * step;
        });
    }

    /**
     * Captures the outgoing selection for the next statistics transition.
     * @param previous Index of the outgoing vehicle selection.
     * @param elapsed Time since the most recent selection change in menu ticks.
     */
    public selectionChanged(previous: number, elapsed: number): void {
        this.initialStats = this.statistics(previous, elapsed);
    }

    /**
     * Draws the selected bike's animated text and statistics.
     * @param manager Destination render instruction manager.
     * @param aspect Viewport width divided by its height.
     * @param index Zero-based index of the selected entry.
     * @param tick Current simulation time in native ticks.
     * @param elapsed Time since the most recent selection change in menu ticks.
     */
    public draw(
        manager: GfxRenderInstManager,
        aspect: number,
        index: number,
        tick: number,
        elapsed: number,
    ): void {
        const panelOpacity = Math.min(255, tick * 8);
        const statsOpacity = Math.min(255, tick * 10);
        if (statsOpacity > 0) {
            const opacity = Math.trunc((panelOpacity * statsOpacity) / 255);
            const bike = this.data.bikes[index];
            this.drawLabels(manager, aspect, statsLayer, 5, opacity, [
                { text: bike.classification, x: 296, baseline: 184, right: true, rgb: 0xc0c0c0 },
            ]);
            this.drawLabels(manager, aspect, statsLayer, 16, opacity, [
                { text: bike.name, x: 34, baseline: 208, rgb: 0xc0c0c0 },
            ]);
            const sprite = (frame: number, x: number) => {
                for (const tile of this.frames[frame]) {
                    this.rectangle(
                        manager,
                        aspect,
                        statsLayer,
                        tile.mapping,
                        x + tile.x,
                        190 + tile.y,
                        tile.width,
                        tile.height,
                        0,
                        0xffffff,
                        opacity / 255,
                    );
                }
            };
            for (const [i, value] of this.statistics(index, elapsed).entries()) {
                const x = 168 + 27 * i;
                sprite(5 + (value >> 1), x - 3);
                sprite(this.data.labelFrames[i], x);
            }
            if (statsOpacity > 64) {
                this.drawLabels(
                    manager,
                    aspect,
                    statsLayer,
                    5,
                    Math.trunc((panelOpacity * (Math.trunc((statsOpacity * 4) / 3) - 85)) / 255),
                    [{ text: this.player, x: 28, baseline: 24, rgb: 0xffffff }],
                );
            }
        }
        const age = tick + 1;
        const hintOpacity = 12 * Math.min(16, age - 30, 54000 - age);
        if (hintOpacity > 0) {
            this.drawLabels(manager, aspect, hintLayer, 5, hintOpacity, [
                { text: this.data.hint, x: 288, baseline: 28, right: true, rgb: 0xffffff },
            ]);
        }
    }
}
