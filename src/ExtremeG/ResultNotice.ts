import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import { DeviceProgram } from '../Program.js';
import type { FakeTextureHolder } from '../TextureHolder.js';
import { setAttachmentStateSimple } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxCompareMode,
    type GfxProgram,
} from '../gfx/platform/GfxPlatform.js';
import type { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import {
    GfxRendererLayer,
    makeSortKey,
    type GfxRenderInstManager,
} from '../gfx/render/GfxRenderInstManager.js';
import { MenuRectangleGraphics, type MenuLabel, type MenuTile } from './MenuGraphics.js';

const layer = makeSortKey(GfxRendererLayer.TRANSLUCENT + 4);
const buttons = new Map([
    ['%a', 1],
    ['%cl', 4],
    ['%cr', 5],
    ['%dl', 12],
    ['%dr', 13],
]);

/** GPU program for the controller-pak notice panel. */
class NoticePanelProgram extends DeviceProgram {
    /**
     * GLSL declarations shared by the vertex and fragment stages for the controller-pak notice
     * panel.
     */
    public override both = 'layout(std140) uniform ub_Panel { vec4 u_View; };';
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the controller-pak
     * notice panel.
     */
    public override vert = `
out vec4 v_Color;
void main() {
    vec2 c = vec2[6](vec2(0,0),vec2(1,0),vec2(1,1),vec2(0,0),vec2(1,1),vec2(0,1))[gl_VertexID % 6];
    int edge = gl_VertexID / 6 + int(c.x);
    vec2 p = vec2(32 + edge * 128, 212.0 + c.y * 14.0);
    p = floor(p * vec2(409.0 * 160.0, 546.0 * 120.0) / 65536.0 * 4.0) * 0.25;
    gl_Position = vec4((p.x / 160.0 - 1.0) * u_View.x, 1.0 - p.y / 120.0, 0.0, 1.0);
    v_Color = vec4(vec3[3](vec3(128,192,224),vec3(176,64,160),vec3(16,16,96))[edge],
                   floor(u_View.y * float(128 - edge * 32) / 255.0)) / 255.0;
}`;
    /** Fragment shader that computes pixel output for the controller-pak notice panel. */
    public override frag = 'in vec4 v_Color; void main() { gl_FragColor = v_Color; }';
}

/** Draws the post-race notice text and controller or memory pak artwork. */
export class ResultNotice extends MenuRectangleGraphics {
    private panel: GfxProgram;
    private pak: MenuTile[];
    private icons = new Map<number, MenuTile[]>();
    private lines: { glyphs: MenuLabel[]; icons: { frame: number; x: number }[] }[];

    /**
     * Loads notice sprites and strings for the race outcome.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param font Bitmap font resource used to load the required glyphs.
     * @param pak Memory pak sprite artwork.
     * @param controls Controller button artwork.
     * @param messages Localized notice strings.
     * @param outcome Race outcome selecting the results text and artwork.
     */
    constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        font: ArrayBufferSlice,
        pak: ArrayBufferSlice,
        controls: ArrayBufferSlice,
        messages: string[],
        private outcome: 'Win' | 'Loss' | 'Neutral',
    ) {
        super(cache, holder);
        this.panel = cache.createProgram(new NoticePanelProgram());
        this.pak = [0, 1].flatMap((i) => this.loadSprite(pak, i, 'Controller Pak / ' + (i + 1)));
        this.loadStrike(font, 12, messages.join('').replace(/%[cd][lr]|%a/g, ''));
        this.lines = messages.map((text) => {
            const glyphs = [];
            const icons = [];
            let x = 40;
            for (const token of text.match(/%[cd][lr]|%a|./g)!) {
                const frame = buttons.get(token);
                if (frame !== undefined) {
                    if (!this.icons.has(frame)) {
                        this.icons.set(
                            frame,
                            this.loadSprite(controls, frame, 'Result controls / ' + token),
                        );
                    }
                    icons.push({ frame, x: x + 10 });
                    x += 18;
                } else {
                    glyphs.push({ text: token, x, baseline: 222, rgb: 0xc0c0c0 });
                    x += (this.glyphs.get('12' + token)?.width ?? 9) - (token === ' ' ? 2 : 1);
                }
            }
            return { glyphs, icons };
        });
    }

    /**
     * Draws the active notice at the requested opacity.
     * @param manager Destination render instruction manager.
     * @param aspect Viewport width divided by its height.
     * @param tick Current simulation time in native ticks.
     * @param opacity Opacity applied to the effect or menu element.
     */
    public draw(
        manager: GfxRenderInstManager,
        aspect: number,
        tick: number,
        opacity: number,
    ): void {
        const helpTick = tick - (this.outcome === 'Neutral' ? 220 : 236);
        const saveAlpha = Math.min(255, (tick + 1) * 16) - Math.max(0, helpTick + 1) * 16;
        if (saveAlpha > 0) {
            this.drawTiles(manager, aspect, this.pak, 260, 176, 0xc0c0c0, saveAlpha);
        }

        const inst = manager.newRenderInst();
        inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 0 }]);
        inst.setGfxProgram(this.panel);
        inst.setMegaStateFlags(
            setAttachmentStateSimple(
                { depthWrite: false, depthCompare: GfxCompareMode.Always },
                {
                    blendMode: GfxBlendMode.Add,
                    blendSrcFactor: GfxBlendFactor.SrcAlpha,
                    blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
                },
            ),
        );
        inst.allocateUniformBufferF32(0, 4).set([4 / (3 * aspect), opacity, 0, 0]);
        inst.sortKey = layer;
        inst.setDrawCount(12);
        manager.submitRenderInst(inst);
        if (opacity < 24) {
            return;
        }

        this.drawLine(
            manager,
            aspect,
            0,
            opacity,
            Math.min(tick * 12, 255, 255 - Math.max(0, helpTick + 1) * 16),
        );
        if (helpTick < 0) {
            return;
        }
        const multi = this.outcome !== 'Loss';
        const phase = multi ? helpTick % 314 : helpTick;
        const line = multi ? 1 + (Math.floor(helpTick / 314) % 2) : 2;
        const alpha = Math.min(255, phase * 12, multi ? 255 - Math.max(0, phase - 298) * 16 : 255);
        this.drawLine(manager, aspect, line, opacity, alpha);
    }

    private drawTiles(
        manager: GfxRenderInstManager,
        aspect: number,
        tiles: MenuTile[],
        x: number,
        y: number,
        rgb: number,
        alpha: number,
    ): void {
        for (const t of tiles) {
            this.rectangle(
                manager,
                aspect,
                layer,
                t.mapping,
                x + t.x,
                y + t.y,
                t.width,
                t.height,
                0,
                rgb,
                alpha / 255,
            );
        }
    }

    private drawLine(
        manager: GfxRenderInstManager,
        aspect: number,
        line: number,
        opacity: number,
        alpha: number,
    ): void {
        if (alpha <= 0) {
            return;
        }
        alpha = Math.trunc((opacity * alpha) / 255);
        const { glyphs, icons } = this.lines[line];
        this.drawLabels(manager, aspect, layer, 12, alpha, glyphs, 0x555 / 1024);
        for (const icon of icons) {
            this.drawTiles(
                manager,
                aspect,
                this.icons.get(icon.frame)!,
                icon.x,
                219,
                0xffffff,
                Math.trunc((alpha * 128) / 255),
            );
        }
    }
}
