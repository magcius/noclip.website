import { mat4 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { ImageSize } from '../Common/N64/Image.js';
import { DeviceProgram } from '../Program.js';
import { FakeTextureHolder, TextureMapping } from '../TextureHolder.js';
import { setAttachmentStateSimple } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxCompareMode,
    GfxDevice,
    GfxFormat,
    GfxMipFilterMode,
    GfxProgram,
    GfxSampler,
    GfxTexture,
    GfxTexFilterMode,
    GfxWrapMode,
    makeTextureDescriptor2D,
} from '../gfx/platform/GfxPlatform.js';
import { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import { GfxRenderInstManager } from '../gfx/render/GfxRenderInstManager.js';
import { assert } from '../util.js';
import { decodeIndexed, readTLUT } from './Level.js';
import { LEVEL_SCALE, n64Bilerp } from './Render.js';

/**
 * Writes the default frontend camera transform.
 * @param dst Destination matrix updated in place.
 * @param eyeY Vertical coordinate of the menu camera eye.
 */
export function setMenuCameraMatrix(dst: mat4, eyeY = 120): void {
    mat4.targetTo(
        dst,
        [160 * LEVEL_SCALE, eyeY * LEVEL_SCALE, -406 * LEVEL_SCALE],
        [160 * LEVEL_SCALE, 120 * LEVEL_SCALE, 0],
        [0, -1, 0],
    );
}

/** GPU program for textured menu quads. */
export class MenuQuadProgram extends DeviceProgram {
    /** GLSL declarations shared by the vertex and fragment stages for textured menu quads. */
    public override both = `
layout(std140) uniform ub_Title {
    vec4 u_Rect;
    vec4 u_Texels;
    vec4 u_Shade;
    vec4 u_View;
#ifdef PRIZE_CODE
    mat4 u_ClipFromLabel;
#endif
};
`;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for textured menu
     * quads.
     */
    public override vert = `
out vec2 v_Texel;
out vec3 v_Shade;
void main() {
    vec2 c = vec2[6](vec2(0,0), vec2(1,0), vec2(1,1), vec2(0,0), vec2(1,1), vec2(0,1))[gl_VertexID];
#ifdef PRIZE_CODE
    c.y = 1.0 - c.y;
#endif
    vec2 screen = u_Rect.xy + c * u_Rect.zw;
#ifdef PRIZE_CODE
    gl_Position = u_ClipFromLabel * vec4(0.0, -screen.y, -screen.x, 1.0);
    v_Shade = u_Shade.x * mix(vec3(192, 224, 255) / 255.0, vec3(64.0 / 255.0), c.y);
#else
    if (u_View.z > 0.0) {
        screen *= vec2(409.0 * 160.0, 546.0 * 120.0) / 65536.0;
        screen = vec2(floor(screen.x * 4.0), u_View.w > 0.0 ? ceil(screen.y * 4.0) : floor(screen.y
            * 4.0)) * 0.25;
    }
    vec2 p = screen / vec2(160.0, 120.0) - 1.0;
    gl_Position = vec4(p.x * u_View.x, -p.y, u_View.y, 1);
#if !GFX_CLIPSPACE_NEAR_ZERO()
    gl_Position.z = gl_Position.z * 2.0 - 1.0;
#endif
#ifdef MENU_RECTANGLE
    v_Shade = u_Shade.xyw;
#else
    v_Shade = vec3(mix(u_Shade.x, u_Shade.y, c.y));
#endif
#endif
    v_Texel = u_Texels.xy + c * u_Texels.zw;
}
`;
    /** Fragment shader that computes pixel output for textured menu quads. */
    public override frag = `
uniform sampler2D u_Texture;
in vec2 v_Texel;
in vec3 v_Shade;
${n64Bilerp}
void main() {
    vec2 uv = v_Texel / vec2(textureSize(SAMPLER_2D(u_Texture), 0));
    vec4 color = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), uv);
    gl_FragColor = color * vec4(v_Shade, u_Shade.z);
}
`;
}

/** Uploaded glyph image and its layout metrics. */
export interface Glyph {
    /** Texture binding for the glyph. */
    mapping: TextureMapping;
    /** Logical character width used for layout. */
    width: number;
    /** Logical character height. */
    height: number;
    /** Uploaded image width in pixels. */
    bitmapWidth: number;
    /** Uploaded image height in pixels. */
    bitmapHeight: number;
    /** Vertical alignment relative to the text baseline. */
    baseline: number;
}

/** One textured tile of a frontend sprite. */
export interface MenuTile {
    /** GPU texture and sampler for the tile. */
    mapping: TextureMapping;
    /** Horizontal placement within the sprite. */
    x: number;
    /** Vertical placement within the sprite. */
    y: number;
    /** Visible tile width in pixels. */
    width: number;
    /** Visible tile height in pixels. */
    height: number;
}

/** Shared texture loading, font decoding and quad submission for frontend scenes. */
export class MenuGraphics {
    /** Uploaded glyphs indexed by font size and character. */
    protected glyphs = new Map<string, Glyph>();
    /** GPU program for menu quads. */
    protected program: GfxProgram;
    private sampler: GfxSampler;
    private textures: GfxTexture[] = [];

    /**
     * Initializes the menu shader and texture cache.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param program Shader program used to submit the draw.
     */
    constructor(
        private cache: GfxRenderCache,
        private holder: FakeTextureHolder,
        program: DeviceProgram = new MenuQuadProgram(),
    ) {
        this.program = cache.createProgram(program);
        this.sampler = cache.createSampler({
            wrapS: GfxWrapMode.Clamp,
            wrapT: GfxWrapMode.Clamp,
            minFilter: GfxTexFilterMode.Point,
            magFilter: GfxTexFilterMode.Point,
            mipFilter: GfxMipFilterMode.Nearest,
        });
    }

    private upload(
        name: string,
        width: number,
        height: number,
        pixels: Uint8Array,
    ): TextureMapping {
        const mapping = new TextureMapping();
        const texture = this.cache.device.createTexture(
            makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, width, height, 1),
        );
        this.cache.device.uploadTextureData(texture, 0, [pixels]);
        this.cache.device.setResourceName(texture, name);
        this.holder.viewerTextures.push({ gfxTexture: texture });
        mapping.gfxTexture = texture;
        mapping.gfxSampler = this.sampler;
        this.textures.push(texture);
        return mapping;
    }

    /**
     * Uploads all tiles belonging to a sprite frame.
     * @param file Source resource containing the encoded data.
     * @param frame Frame index within the current animation.
     * @param name Display name used to identify the asset.
     * @returns Tiles and offsets for drawing the frame.
     * @throws If the sprite uses a bit depth other than four or eight.
     */
    protected loadSprite(file: ArrayBufferSlice, frame: number, name: string): MenuTile[] {
        const view = file.createDataView();
        const p = frame * 24;
        const bits = view.getUint16(p + 10);
        assert(bits === 4 || bits === 8);
        const size = bits === 4 ? ImageSize.G_IM_SIZ_4b : ImageSize.G_IM_SIZ_8b;
        const count = view.getUint16(p + 8);
        const palette = readTLUT(file, view.getUint32(p + 12) + 8, size, false);
        let tile = view.getUint32(p + 16);
        const tiles: MenuTile[] = [];
        for (let i = 0; i < count; i++) {
            const width = view.getUint16(tile);
            const height = view.getUint16(tile + 2);
            const pixels = decodeIndexed(file, tile + 8, width, height, size, palette);
            const mapping = this.upload(
                count === 1 ? name : `${name} / Tile ${i + 1}`,
                width,
                height,
                pixels,
            );
            tiles.push({
                mapping,
                width,
                height,
                x: view.getInt16(tile + 4),
                y: view.getInt16(tile + 6),
            });
            tile += 8 + Math.ceil((width * bits) / 8) * height;
        }
        return tiles;
    }

    /**
     * Uploads glyphs used by a string at the selected strike size.
     * @param font Bitmap font resource used to load the required glyphs.
     * @param size Font strike size used to decode and scale the glyphs.
     * @param text Text whose glyph metrics or images are required.
     * @throws If the font has no matching strike or contains an invalid glyph index.
     */
    protected loadStrike(font: ArrayBufferSlice, size: number, text: string): void {
        const db = font.createDataView();
        const range = db.getUint32(4);
        const first = db.getUint16(range);
        const count = db.getUint16(range + 2);
        const strikes = db.getUint32(range + 8);
        const white = new Uint8Array(16 * 4).fill(255);
        for (let i = 0; i < 16; i++) {
            white[4 * i + 3] = i * 17;
        }
        let best = -1;
        let cost = Infinity;
        for (let i = 0; i < db.getUint16(range + 4); i++) {
            const strike = strikes + 8 * i;
            const height = db.getUint8(strike + 1);
            const score = height < size ? (size - height) * 2 : height - size;
            if (db.getUint8(strike) === 0 && score < cost) {
                best = strike;
                cost = score;
            }
        }
        assert(best >= 0);
        const scale = Math.trunc((size * 65536) / db.getUint8(best + 1));
        for (const ch of new Set(text.replace(/\s/g, ''))) {
            const id = ch.charCodeAt(0) - first;
            assert(id >= 0 && id < count);
            const p = db.getUint32(best + 4) + id * 8;
            const width = db.getUint8(p);
            const height = db.getUint8(p + 1);
            const stride = (width + 15) & ~15;
            const pixels = decodeIndexed(
                font,
                db.getUint32(p + 4),
                stride,
                height,
                ImageSize.G_IM_SIZ_4b,
                white,
            );
            const mapping = this.upload(`Menu font / ${size} / ${ch}`, stride, height, pixels);
            this.glyphs.set(size + ch, {
                mapping,
                width: (width * scale) >>> 16,
                height: (height * scale) >>> 16,
                baseline: (db.getUint8(p + 2) * scale) >>> 16,
                bitmapWidth: width,
                bitmapHeight: height,
            });
        }
    }

    /**
     * Submits a textured quad with the supplied shader uniforms and ordering.
     * @param manager Destination render instruction manager.
     * @param mapping Texture and sampler binding for the draw.
     * @param sortKey Render sort key controlling draw order.
     * @param uniforms Packed values copied to the quad's uniform block.
     * @param depthCompare Depth comparison used for the draw.
     * @param program Shader program used to submit the draw.
     * @param matrix Optional transform used by the quad shader.
     */
    protected submitQuad(
        manager: GfxRenderInstManager,
        mapping: TextureMapping,
        sortKey: number,
        uniforms: number[],
        depthCompare = GfxCompareMode.Always,
        program = this.program,
        matrix?: mat4,
    ): void {
        const inst = manager.newRenderInst();
        inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 1 }]);
        inst.setGfxProgram(program);
        inst.setSamplerBindingsFromTextureMappings([mapping]);
        inst.setMegaStateFlags(
            setAttachmentStateSimple(
                { depthWrite: false, depthCompare },
                {
                    blendMode: GfxBlendMode.Add,
                    blendSrcFactor: GfxBlendFactor.SrcAlpha,
                    blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
                },
            ),
        );
        const u = inst.allocateUniformBufferF32(0, matrix ? 32 : 16);
        u.set(uniforms);
        if (matrix) {
            u.set(matrix, 16);
        }
        inst.sortKey = sortKey;
        inst.setDrawCount(6);
        manager.submitRenderInst(inst);
    }

    /**
     * Releases the GPU resources owned by this menu graphics instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        for (const texture of this.textures) {
            device.destroyTexture(texture);
        }
    }
}

/** Text aligned to a point on the frontend canvas. */
export interface MenuLabel {
    /** String to draw. */
    text: string;
    /** Horizontal text anchor in menu coordinates. */
    x: number;
    /** Vertical position of the text baseline. */
    baseline: number;
    /** Packed RGB text color. */
    rgb: number;
    /** Aligns the right edge to the anchor when true. */
    right?: boolean;
}

/** Draws pixel-aligned textured rectangles and bitmap text. */
export class MenuRectangleGraphics extends MenuGraphics {
    /**
     * Initializes the rectangle shader for the menu coordinate system.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     */
    constructor(cache: GfxRenderCache, holder: FakeTextureHolder) {
        const program = new MenuQuadProgram();
        program.setDefineBool('MENU_RECTANGLE', true);
        super(cache, holder, program);
    }

    /**
     * Measures a string using the loaded glyph metrics.
     * @param text Text whose glyph metrics or images are required.
     * @param size Font strike size used to look up glyph metrics.
     * @returns Total horizontal advance in menu pixels.
     */
    protected textWidth(text: string, size: number): number {
        let width = 0;
        for (const ch of text) {
            width += (this.glyphs.get(size + ch)?.width ?? 6 + (size >> 2)) - 2;
        }
        return text.length ? width + 2 : 0;
    }

    /**
     * Submits one tinted and optionally translucent menu rectangle.
     * @param manager Destination render instruction manager.
     * @param aspect Viewport width divided by its height.
     * @param layer Render layer controlling menu draw order.
     * @param mapping Texture and sampler binding for the draw.
     * @param x Left edge in menu pixels.
     * @param y Top edge in menu pixels.
     * @param w Rectangle width in menu pixels.
     * @param h Rectangle height in menu pixels.
     * @param s Initial horizontal texture coordinate.
     * @param rgb Packed RGB tint.
     * @param alpha Opacity applied to the draw.
     * @param t Initial vertical texture coordinate.
     * @param texelStep Texture coordinate step per displayed pixel.
     */
    protected rectangle(
        manager: GfxRenderInstManager,
        aspect: number,
        layer: number,
        mapping: TextureMapping,
        x: number,
        y: number,
        w: number,
        h: number,
        s: number,
        rgb: number,
        alpha: number,
        t = 0,
        texelStep = 1,
    ): void {
        this.submitQuad(manager, mapping, layer, [
            x,
            y,
            w,
            h,
            s,
            t,
            w * texelStep,
            h * texelStep,
            ((rgb >> 16) & 255) / 255,
            ((rgb >> 8) & 255) / 255,
            alpha,
            (rgb & 255) / 255,
            4 / (3 * aspect),
            0,
            0,
            1,
        ]);
    }

    /**
     * Positions and submits the glyphs for each label.
     * @param manager Destination render instruction manager.
     * @param aspect Viewport width divided by its height.
     * @param layer Render layer controlling menu draw order.
     * @param size Font strike size used to look up glyph metrics.
     * @param opacity Opacity applied to the effect or menu element.
     * @param labels Labels to lay out in display order.
     * @param texelStep Texture coordinate step per displayed pixel.
     */
    protected drawLabels(
        manager: GfxRenderInstManager,
        aspect: number,
        layer: number,
        size: number,
        opacity: number,
        labels: MenuLabel[],
        texelStep = 1,
    ): void {
        const groups = new Map<Glyph, { x: number; y: number; rgb: number }[]>();
        const alpha = ((opacity >>> 4) + 2) / 17;
        const shadow = Math.max(1, Math.min(3, size >> 3));
        for (const label of labels) {
            let baseline = label.baseline;
            for (const line of label.text.split('\n')) {
                let x = label.x - (label.right ? this.textWidth(line, size) : 0);
                for (const ch of line) {
                    const g = this.glyphs.get(size + ch);
                    if (g) {
                        if (!groups.has(g)) {
                            groups.set(g, []);
                        }
                        groups.get(g)!.push({ x, y: baseline - g.baseline, rgb: label.rgb });
                    }
                    x += (g?.width ?? 6 + (size >> 2)) - 2;
                }
                baseline += size + (size >> 1);
            }
        }
        for (const [g, positions] of groups) {
            const w = g.width - 1;
            const h = g.height - 1;
            for (const { x, y, rgb } of positions.reverse()) {
                for (const inset of [shadow, 0]) {
                    const left = Math.max(0, x + inset);
                    const top = Math.max(0, y + inset);
                    this.rectangle(
                        manager,
                        aspect,
                        layer,
                        g.mapping,
                        left,
                        top,
                        Math.max(0, x + w) - left,
                        Math.max(0, y + h) - top,
                        0.25 + left - (x + inset),
                        inset ? 0 : rgb,
                        alpha * (inset ? 128 / 255 : 1),
                        top - (y + inset),
                        texelStep,
                    );
                }
            }
        }
    }
}
