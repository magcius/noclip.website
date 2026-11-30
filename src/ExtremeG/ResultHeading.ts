import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import { DeviceProgram } from '../Program.js';
import type { FakeTextureHolder } from '../TextureHolder.js';
import type { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import {
    GfxRendererLayer,
    makeSortKey,
    type GfxRenderInstManager,
} from '../gfx/render/GfxRenderInstManager.js';
import { MenuGraphics, type Glyph } from './MenuGraphics.js';
import { n64Bilerp } from './Render.js';

/** GPU program for the results heading glyphs. */
class ResultHeadingProgram extends DeviceProgram {
    /**
     * GLSL declarations shared by the vertex and fragment stages for the results heading glyphs.
     */
    public override both = `
layout(std140) uniform ub_Heading {
    vec4 u_Rect;
    vec4 u_Model;
    vec4 u_Art;
    vec4 u_View;
};
`;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the results
     * heading glyphs.
     */
    public override vert = `
out vec2 v_Texel;
out vec4 v_Shade;
vec2 project(vec2 local) {
    vec2 pos = local * u_Model.z + u_Model.xy;
    vec2 center = vec2(160.0, 120.0);
    vec2 focal = floor(vec2(0.75, 1.0) / tan(radians(16.5)) * 65536.0) / 65536.0;
    return floor((center + (pos - center) * focal * center / 406.0) * 4.0) * 0.25;
}
void main() {
    vec2 corner = vec2[6](vec2(0,0), vec2(1,0), vec2(1,1), vec2(0,0), vec2(1,1), vec2(0,
        1))[gl_VertexID];
    vec2 start = project(u_Rect.xy);
    vec2 size = project(u_Rect.xy + u_Rect.zw) - start;
    vec2 clip = (start + corner * size) / vec2(160,120) - 1.0;
    gl_Position = vec4(clip.x * u_View.x, -clip.y, 0.0, 1.0);
    corner -= 0.5 / size;
    v_Texel = corner * floor(u_Art.xy * 32.0 * (65535.0 / 65536.0)) / 32.0;
    if (u_Art.z == 2.0) {
        v_Shade = vec4(vec3(1.0 - corner.x), (1.0 - corner.x) * u_View.y);
    }
    else if (u_Art.z == 1.0) {
        v_Shade = vec4(0.0, 0.0, 0.0, u_View.y * (128.0 / 255.0));
    }
    else {
        v_Shade = vec4(mix(vec3(144,176,176), vec3(16,32,80), corner.y) / 255.0, u_View.y);
    }
}
`;
    /** Fragment shader that computes pixel output for the results heading glyphs. */
    public override frag = `
uniform sampler2D u_Texture;
in vec2 v_Texel;
in vec4 v_Shade;
${n64Bilerp}
void main() {
    gl_FragColor = v_Shade;
    if (u_Art.z != 2.0) {
        vec2 texel = floor(v_Texel * 32.0) / 32.0;
        vec2 uv = (texel + 0.5) / vec2(textureSize(SAMPLER_2D(u_Texture), 0));
        gl_FragColor.a *= Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), uv).a;
    }
}
`;
}

/** Bitmap title drawn over the XG1 results scene. */
export class ResultHeading extends MenuGraphics {
    private positions = new Map<Glyph, number[]>();
    private width = 32;

    /**
     * Loads the font strike used by the results heading.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param font Bitmap font resource used to load the required glyphs.
     */
    constructor(cache: GfxRenderCache, holder: FakeTextureHolder, font: ArrayBufferSlice) {
        super(cache, holder, new ResultHeadingProgram());
        const text = 'RESULTS';
        this.loadStrike(font, 16, text);
        let x = 0;
        for (const ch of text) {
            const glyph = this.glyphs.get('16' + ch)!;
            if (!this.positions.has(glyph)) {
                this.positions.set(glyph, []);
            }
            this.positions.get(glyph)!.unshift(x);
            x += glyph.width - 2;
        }
        this.width += x + 2;
    }

    /**
     * Draws the heading with the current pulse and fade.
     * @param manager Destination render instruction manager.
     * @param aspect Viewport width divided by its height.
     * @param tick Current simulation time in native ticks.
     * @param fade Fade factor for the results page.
     */
    public draw(manager: GfxRenderInstManager, aspect: number, tick: number, fade: number): void {
        const alpha = Math.trunc(Math.max(0, 255 - 2 * fade));
        if (alpha === 0) {
            return;
        }
        const headingFade = Math.min(255, 4 * tick);
        const zoom = Math.trunc((1 + ((255 - headingFade) / 128) ** 4) * 65536) / 65536;
        const opacity = Math.trunc((headingFade * alpha) / 255) / 255;
        const key = makeSortKey(GfxRendererLayer.TRANSLUCENT + 1);
        for (const [g, positions] of this.positions) {
            for (const x of positions) {
                for (const shadow of [1, 0]) {
                    this.submitQuad(manager, g.mapping, key, [
                        x + shadow * 2,
                        -g.baseline + shadow * 2,
                        g.width,
                        g.height,
                        32,
                        30,
                        zoom,
                        0,
                        g.bitmapWidth,
                        g.bitmapHeight,
                        shadow,
                        0,
                        4 / (3 * aspect),
                        opacity,
                        0,
                        0,
                    ]);
                }
            }
        }
        this.submitQuad(manager, this.glyphs.get('16S')!.mapping, key, [
            1,
            36,
            this.width,
            3,
            0,
            0,
            1,
            0,
            0,
            0,
            2,
            0,
            4 / (3 * aspect),
            (alpha >> 1) / 255,
            0,
            0,
        ]);
    }
}
