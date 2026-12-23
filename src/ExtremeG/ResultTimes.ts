import { mat4 } from 'gl-matrix';
import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import { DeviceProgram } from '../Program.js';
import type { FakeTextureHolder, TextureMapping } from '../TextureHolder.js';
import { setAttachmentStateSimple } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxBufferFrequencyHint,
    GfxBufferUsage,
    GfxCompareMode,
    GfxFormat,
    GfxVertexBufferFrequency,
    type GfxBuffer,
    type GfxDevice,
    type GfxInputLayout,
    type GfxProgram,
} from '../gfx/platform/GfxPlatform.js';
import type { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import {
    GfxRendererLayer,
    makeSortKey,
    type GfxRenderInstManager,
} from '../gfx/render/GfxRenderInstManager.js';
import type { ViewerRenderInput } from '../viewer.js';
import { MenuRectangleGraphics, type Glyph, type MenuLabel } from './MenuGraphics.js';
import { ResultPage, ResultPageTurn } from './ResultPageTurn.js';
import { LEVEL_SCALE, n64Bilerp } from './Render.js';

const layer = makeSortKey(GfxRendererLayer.BACKGROUND, 0);

/** Highlight mode used by a results table entry. */
const enum Pulse {
    /** Draws the entry without a pulse. */
    Off = 255,
    /** Highlights the computer racer. */
    Computer = -255,
    /** Highlights the player racer. */
    Player = -510,
    /** Highlights the points needed to advance. */
    PointsNeeded = -765,
}

/** GPU program for the timing and standings displays. */
class ResultTimesProgram extends DeviceProgram {
    /**
     * GLSL declarations shared by the vertex and fragment stages for the timing and standings
     * displays.
     */
    public override both = `layout(std140) uniform ub_Table {
    mat4 u_ClipFromPage;
    vec4 u_LightAndViewport;
    vec4 u_Effect;
};`;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the timing and
     * standings displays.
     */
    public override vert = `
layout(location=0) in vec2 a_Position;
layout(location=1) in vec2 a_Texel;
layout(location=2) in vec4 a_Shade;
out vec2 v_Texel;
out vec4 v_Shade;
void main() {
    gl_Position = u_ClipFromPage * vec4(a_Position, 0.0, 1.0);
    vec2 halfScreen = u_LightAndViewport.zw;
    vec2 pixel = (gl_Position.xy / gl_Position.w * vec2(1,-1) + 1.0) * halfScreen;
    pixel = floor(pixel * 4.0) * 0.25;
    gl_Position.xy = (pixel / halfScreen - 1.0) * vec2(1,-1) * gl_Position.w;
    gl_Position.z = min(gl_Position.z, gl_Position.w);
    v_Texel = a_Texel;
    v_Shade = a_Shade;
    if (a_Shade.a < 0.0) {
        vec3 alt = a_Shade.a == -3.0 ? vec3(255,64,64) : vec3(a_Shade.a == -2.0 ? 192.0 : 128.0);
        v_Shade = vec4(floor(mix(alt, a_Shade.rgb * 255.0, u_Effect.y)) / 255.0, 1.0);
    }
}`;
    /** Fragment shader that computes pixel output for the timing and standings displays. */
    public override frag = `
uniform sampler2D u_Texture;
in vec2 v_Texel;
in vec4 v_Shade;
${n64Bilerp}
void main() {
    vec2 dy = dFdy(v_Texel);
#if !GFX_VIEWPORT_ORIGIN_TL()
    dy = -dy;
#endif
    vec2 texel = v_Texel - u_LightAndViewport.y * (dFdx(v_Texel) + dy);
    vec2 uv = (floor(texel * 32.0) / 32.0 + 0.5) / vec2(textureSize(SAMPLER_2D(u_Texture), 0));
    vec4 art = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture), uv);
    gl_FragColor = vec4(mix(art.rgb * v_Shade.rgb * u_LightAndViewport.x, vec3(1), u_Effect.x),
        art.a * v_Shade.a);
}`;
}

const opponents: [string, number, number][] = [
    ['Blight', 82990, 0],
    ['Phaeton', 90651, 5],
    ['Lazar', 96170, 2],
    ['Mace', 100925, 3],
    ['Pylat', 116303, 6],
    ['Kaos', 126244, 1],
    ['Mazurk', 136590, 4],
];

function raceTime(ticks: number, gap = false): string {
    if (ticks < 0 || (gap && ticks === 0)) {
        return '---';
    }
    const seconds = String(Math.floor(ticks / 60) % 60);
    const clock =
        gap && ticks < 3600 ? seconds : `${Math.floor(ticks / 3600)}:${seconds.padStart(2, '0')}`;
    const hundredths = String(Math.floor(((ticks % 60) * 100) / 60)).padStart(2, '0');
    return `${gap ? '+' : ''}${clock}.${hundredths}`;
}

/** Draws the race timing and points pages. */
export class ResultTimes extends MenuRectangleGraphics {
    private layout: GfxInputLayout;
    /** State of the animated page turn between results tables. */
    public readonly turn = new ResultPageTurn();
    private buffer!: GfxBuffer;
    private capacity = 0;
    private builtPage = -1;
    private builtSize = -1;
    private builtBonus = -1;
    private build: (page: ResultPage, size: number, bonus: number) => void;
    private tableProgram: GfxProgram;
    private groups: { mapping: TextureMapping; start: number; count: number }[] = [];
    private columns: MenuLabel[][];
    private readonly bonusPoint: boolean;
    private clipFromPage = mat4.create();

    /**
     * Loads badges, headings and glyphs for the supplied race outcome.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param font Bitmap font resource used to load the required glyphs.
     * @param badges Sprite bank of results table badges.
     * @param labels Localized column headings and results labels.
     * @param outcome Race outcome selecting the results text and artwork.
     */
    constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        font: ArrayBufferSlice,
        badges: ArrayBufferSlice,
        labels: string[],
        outcome: 'Win' | 'Loss' | 'Neutral',
    ) {
        super(cache, holder);
        const field = opponents.slice();
        if (outcome === 'Neutral') {
            field[0] = ['Blight', 1070, 0];
        }
        const player = outcome === 'Loss' ? 7 : outcome === 'Neutral' ? 1 : 0;
        field.splice(player, 0, ['Player1', outcome === 'Loss' ? -1 : 1100, 0]);
        const password = 'N31GG76CG9DZ';
        this.bonusPoint = outcome !== 'Loss';
        const [
            time,
            gap,
            passwordLabel,
            lap = 'Best Lap',
            score = 'SCORE',
            pointsLabel = 'POINTS',
            pointsNeeded = 'Points Needed',
        ] = labels;
        this.loadStrike(
            font,
            16,
            passwordLabel +
                pointsNeeded +
                password +
                field.map((row) => row[0]).join('') +
                '0123456789:+-.',
        );
        this.loadStrike(font, 5, time + gap + lap + score + pointsLabel);
        const column = (text: string, x: number, right = true): MenuLabel => ({
            text,
            x,
            baseline: 46,
            rgb: 0x808080,
            right,
        });
        this.columns = [
            [column(time, 172), column(gap, 221)],
            [column(lap, 196)],
            [column(score, 181), column(pointsLabel, 189, false)],
        ];
        const badgeFrames = new Map<number, ReturnType<typeof this.loadSprite>>();
        this.build = (page, size, bonus) => {
            this.groups.length = 0;
            const vertices: number[] = [];
            const quad = (
                mapping: TextureMapping,
                x: number,
                y: number,
                w: number,
                h: number,
                sw: number,
                sh: number,
                rgb: number,
                leftAlpha: number,
                rightAlpha = leftAlpha,
            ) => {
                let group = this.groups.at(-1);
                if (group?.mapping !== mapping) {
                    group = { mapping, start: vertices.length / 8, count: 0 };
                    this.groups.push(group);
                }
                for (const [u, v] of [
                    [0, 1],
                    [1, 1],
                    [1, 0],
                    [0, 1],
                    [1, 0],
                    [0, 0],
                ]) {
                    vertices.push(
                        x + u * w,
                        y + v * h,
                        u * (sw - 1 / 32),
                        v * (sh - 1 / 32),
                        ((rgb >> 16) & 255) / 255,
                        ((rgb >> 8) & 255) / 255,
                        (rgb & 255) / 255,
                        (u ? rightAlpha : leftAlpha) / 255,
                    );
                }
                group.count += 6;
            };
            const glyphs = new Map<
                Glyph,
                {
                    x: number;
                    y: number;
                    w: number;
                    h: number;
                    shadow: number;
                    rgb: number;
                    pulse: number;
                }[]
            >();
            const text = (
                str: string,
                x: number,
                y: number,
                rgb: number,
                height = 16,
                right = false,
                pulse = Pulse.Off,
            ) => {
                const scale = height / 16;
                const shadow = Math.min(3, height >> 3);
                const width = (ch: string) =>
                    Math.floor((this.glyphs.get('16' + ch)?.width ?? 10) * scale);
                if (right) {
                    x += 1 - (Array.from(str).reduce((sum, ch) => sum + width(ch) - 2, 0) + 2);
                }
                for (const ch of str) {
                    const g = this.glyphs.get('16' + ch);
                    if (g) {
                        if (!glyphs.has(g)) {
                            glyphs.set(g, []);
                        }
                        glyphs.get(g)!.push({
                            x,
                            y: y - Math.floor(g.baseline * scale),
                            w: width(ch),
                            h: Math.floor(g.height * scale),
                            shadow,
                            rgb,
                            pulse,
                        });
                    }
                    x += width(ch) - 2;
                }
            };
            for (const [i, [name, ticks, badge]] of field.entries()) {
                const human = i === player;
                const top = (i - 4) * 22 + 11;
                const frame = badge + (human ? 0 : 13);
                const badgeX = page === ResultPage.Finish ? -28 : -8;
                if (!badgeFrames.has(frame)) {
                    badgeFrames.set(
                        frame,
                        this.loadSprite(badges, frame, 'Results bike / ' + name),
                    );
                }
                for (const t of badgeFrames.get(frame)!) {
                    quad(
                        t.mapping,
                        badgeX + Math.floor(t.x * 0.75),
                        top - 2 + Math.floor(t.y * 0.75),
                        Math.floor(t.width * 0.75),
                        Math.floor(t.height * 0.75),
                        t.width,
                        t.height,
                        0xffffff,
                        64,
                        192,
                    );
                }
                const color = (x: number, base: number) => {
                    const level = Math.min(
                        256,
                        256 + Math.trunc((x * 2) / 3) - Math.trunc((top * 4) / 3),
                    );
                    const v = Math.max(0, Math.trunc((base * level) / 256));
                    return v * (i === player && base === 255 ? 0x010100 : 0x010101);
                };
                if (page === ResultPage.Laps) {
                    text(name, -76, top, color(-100, 255));
                    const best = human
                        ? this.bonusPoint
                            ? 335
                            : -1
                        : outcome === 'Neutral' && i === 0
                          ? -1
                          : Math.min(35999, Math.floor(ticks / 3));
                    const fastest = i === (outcome === 'Loss' ? 0 : player);
                    text(
                        raceTime(best),
                        72,
                        top,
                        fastest ? (human ? 0xffff00 : 0xffffff) : color(80, 255),
                        fastest ? size : 16,
                        true,
                        fastest ? (human ? Pulse.Player : Pulse.Computer) : Pulse.Off,
                    );
                } else {
                    text(`${i + 1}:`, -100, top, color(-100, 128));
                    const nameX = page === ResultPage.Finish ? -80 : -72;
                    text(name, nameX, top, color(nameX, 255));
                    if (page === ResultPage.Finish) {
                        text(raceTime(ticks), 40, top, color(40, 255), 16, true);
                        text(
                            raceTime(ticks < 0 ? -1 : ticks - field[0][1], true),
                            100,
                            top,
                            color(100, 255),
                            16,
                            true,
                        );
                    } else {
                        const points = (i === 0 ? 8 : 7 - i) + (human ? bonus : 0);
                        text('+' + points, 52, top, color(52, 255), human ? size : 16, true);
                        text(String(points), 88, top, color(88, 255), 16, true);
                    }
                }
            }
            const points = page === ResultPage.Points;
            const prefix = (points ? pointsNeeded : passwordLabel) + ': ';
            const value = points ? '4' : password;
            const start = Math.trunc((1 - this.textWidth(prefix + value, 16)) / 2);
            const pulse = points && outcome === 'Loss' ? Pulse.PointsNeeded : Pulse.Off;
            text(prefix, start, 104, 0x808080, 16, false, pulse);
            text(
                value,
                start + this.textWidth(prefix, 16) - 2,
                104,
                points ? 0x808080 : 0xffffff,
                16,
                false,
                pulse,
            );
            for (const [g, occurrences] of glyphs) {
                for (const { x, y, w, h, shadow, rgb, pulse } of occurrences.reverse()) {
                    quad(
                        g.mapping,
                        x + shadow,
                        y + shadow,
                        w,
                        h,
                        g.bitmapWidth,
                        g.bitmapHeight,
                        0,
                        128,
                    );
                    quad(g.mapping, x, y, w, h, g.bitmapWidth, g.bitmapHeight, rgb, pulse);
                }
            }
            const data = new Float32Array(vertices);
            if (data.byteLength > this.capacity) {
                if (this.buffer) {
                    cache.device.destroyBuffer(this.buffer);
                }
                this.capacity = data.byteLength;
                this.buffer = cache.device.createBuffer(
                    this.capacity,
                    GfxBufferUsage.Vertex,
                    GfxBufferFrequencyHint.Dynamic,
                );
            }
            cache.device.uploadBufferData(this.buffer, 0, new Uint8Array(data.buffer));
            this.builtPage = page;
            this.builtSize = size;
            this.builtBonus = bonus;
        };
        this.build(ResultPage.Finish, 16, 0);
        this.tableProgram = cache.createProgram(new ResultTimesProgram());
        this.layout = cache.createInputLayout({
            indexBufferFormat: null,
            vertexAttributeDescriptors: [
                { location: 0, format: GfxFormat.F32_RG, bufferIndex: 0, bufferByteOffset: 0 },
                { location: 1, format: GfxFormat.F32_RG, bufferIndex: 0, bufferByteOffset: 8 },
                { location: 2, format: GfxFormat.F32_RGBA, bufferIndex: 0, bufferByteOffset: 16 },
            ],
            vertexBufferDescriptors: [
                { byteStride: 32, frequency: GfxVertexBufferFrequency.PerVertex },
            ],
        });
    }

    /**
     * Draws the current table and its page-turn transition.
     * @param manager Destination render instruction manager.
     * @param input Viewer frame containing the camera, viewport and playback timing.
     * @param fade Fade factor for the results page.
     * @param tick Current simulation time in native ticks.
     */
    public draw(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        fade: number,
        tick: number,
    ): void {
        const { page, angle, textFade, pointsAward, lapStart } = this.turn;
        const k = fade / 255;
        const capZ = -320 * k;
        const yaw = (angle * Math.PI) / 180;
        const cy = Math.cos(yaw);
        const sy = Math.sin(yaw);
        const eye = input.camera.worldMatrix;
        const cx = 140 + k * 20;
        const centerY = 122 - k * 2;
        if ((eye[12] - cx * LEVEL_SCALE) * sy + (eye[14] - capZ * LEVEL_SCALE) * cy < 0) {
            const lapGrow =
                page === ResultPage.Laps && Number.isFinite(lapStart)
                    ? Math.max(0, 30 - (tick - lapStart))
                    : 0;
            const pointAge = tick - pointsAward;
            const bonus = +(page === ResultPage.Points && this.bonusPoint && pointAge >= 0);
            const size =
                16 +
                Math.floor((lapGrow * 32) / 30) +
                (bonus ? Math.floor((Math.max(0, 30 - pointAge) * 16) / 30) : 0);
            if (page !== this.builtPage || size !== this.builtSize || bonus !== this.builtBonus) {
                this.build(page, size, bonus);
            }
            const a = -k * 2 * Math.PI;
            const pack = (v: number) => Math.trunc(v * 65536) / 65536;
            const unit = 2.15 / 256;
            const scale = pack(0.35) * 256 * LEVEL_SCALE;
            const c = Math.cos(a);
            const s = Math.sin(a);
            const m = this.clipFromPage;
            mat4.identity(m);
            m[0] = pack(cy * c * unit) * scale;
            m[1] = pack(s * unit) * scale;
            m[2] = pack(-sy * c * unit) * scale;
            m[4] = pack(-cy * s * unit) * scale;
            m[5] = pack(c * unit) * scale;
            m[6] = pack(sy * s * unit) * scale;
            m[12] = (pack(cx) - 512 * pack(sy * unit)) * LEVEL_SCALE;
            m[13] = pack(centerY) * LEVEL_SCALE;
            m[14] = (pack(capZ) - 512 * pack(cy * unit)) * LEVEL_SCALE;
            mat4.mul(m, input.camera.clipFromWorldMatrix, m);
            const distance = Math.hypot(48, 32, 128);
            const focus = (128 / distance - 0.85) / 0.15;
            const sunlight = 192 * Math.max(0, -0.995 * sy + 0.1 * cy);
            const spot = 255 * Math.max(0, (128 * cy - 48 * sy) / distance) * focus;
            const light = Math.max(0, 1 - 1.1 * k);
            const probe = Math.min(255, Math.floor(Math.min(255, sunlight + spot) * light) * 1.75);
            const shine = Math.floor(255 * Math.max(0, (cy - sy) * Math.SQRT1_2) ** 32 * light);
            const template = manager.pushTemplate();
            template.setGfxProgram(this.tableProgram);
            template.setVertexInput(this.layout, [{ buffer: this.buffer }], null);
            template.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 1 }]);
            template.setMegaStateFlags(
                setAttachmentStateSimple(
                    { depthWrite: false, depthCompare: GfxCompareMode.Always },
                    {
                        blendMode: GfxBlendMode.Add,
                        blendSrcFactor: GfxBlendFactor.SrcAlpha,
                        blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
                    },
                ),
            );
            const u = template.allocateUniformBufferF32(0, 24);
            u.set(m);
            u.set(
                [
                    Math.floor(probe) / 255,
                    input.backbufferHeight / 480,
                    120 * input.camera.aspect,
                    120,
                ],
                16,
            );
            u.set([Math.min(255, shine) / 256, (Math.sin((929 + tick) * 0.125) + 1) / 2, 0, 0], 20);
            template.sortKey = layer;
            for (const group of this.groups) {
                const inst = manager.newRenderInst();
                inst.setSamplerBindingsFromTextureMappings([group.mapping]);
                inst.setDrawCount(group.count, group.start);
                manager.submitRenderInst(inst);
            }
            manager.popTemplate();
        }
        const alpha = Math.trunc(
            Math.trunc(Math.trunc(255 - 3 * fade) * textFade) *
                Math.max(0, 1 - Math.abs(angle) / 90),
        );
        if (alpha >= 8) {
            this.drawLabels(
                manager,
                input.camera.aspect,
                makeSortKey(GfxRendererLayer.BACKGROUND, 4),
                5,
                alpha,
                this.columns[page],
            );
        }
    }

    /**
     * Releases the GPU resources owned by this result times instance.
     * @param device Graphics device that allocated the resources.
     */
    public override destroy(device: GfxDevice): void {
        device.destroyBuffer(this.buffer);
        super.destroy(device);
    }
}
