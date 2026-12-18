import { mat4 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { CameraController } from '../Camera.js';
import { createBufferFromData } from '../gfx/helpers/BufferHelpers.js';
import {
    fullscreenMegaState,
    makeMegaState,
    setAttachmentStateSimple,
} from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import {
    makeBackbufferDescSimple,
    makeAttachmentClearDescriptor,
} from '../gfx/helpers/RenderGraphHelpers.js';
import { reverseDepthForCompareMode } from '../gfx/helpers/ReversedDepthHelpers.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import {
    fillMatrix4x3,
    fillMatrix4x4,
    fillVec4,
    fillVec4v,
} from '../gfx/helpers/UniformBufferHelpers.js';
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxBuffer,
    GfxBufferFrequencyHint,
    GfxBufferUsage,
    GfxCompareMode,
    GfxCullMode,
    GfxDevice,
    GfxFormat,
    GfxInputLayout,
    GfxMipFilterMode,
    GfxProgram,
    GfxSampler,
    GfxTexFilterMode,
    GfxTexture,
    GfxVertexBufferFrequency,
    GfxWrapMode,
    makeTextureDescriptor2D,
} from '../gfx/platform/GfxPlatform.js';
import { GfxrAttachmentSlot } from '../gfx/render/GfxRenderGraph.js';
import { GfxRenderHelper } from '../gfx/render/GfxRenderHelper.js';
import { GfxRenderInstList } from '../gfx/render/GfxRenderInstManager.js';
import { DeviceProgram } from '../Program.js';
import { SceneGfx, ViewerRenderInput } from '../viewer.js';

/** The background and lighting an `icon.sys` gives a memory card icon. */
export interface IconSys {
    /**
     * The background colours of the top left, top right, bottom left, and bottom right corners,
     * each component from 0 to 128.
     */
    bgColors: number[][];
    /** The opacity of the background, from 0 to 128. */
    transparency: number;
    /** The directions of the three lights, in the icon's space. */
    lightDirs: number[][];
    /** The colours of the three lights. */
    lightColors: number[][];
    /** The ambient light colour. */
    ambient: number[];
}

interface IconKey {
    time: number;
    value: number;
}

/** A parsed PS2 memory card icon. */
export interface Ps2Icon {
    /** The number of animation shapes. */
    shapeCount: number;
    /** The number of vertices, three per triangle. */
    vertexCount: number;
    /** Each shape's vertex positions, three per vertex. */
    shapes: Float32Array[];
    /** The vertex normals, three per vertex. */
    normals: Float32Array;
    /** The texture coordinates, two per vertex. */
    uvs: Float32Array;
    /** The vertex colours, four per vertex, 1 at full intensity. */
    colors: Float32Array;
    /** The length of the animation loop in frames. */
    frameLength: number;
    /** The animation speed multiplier. */
    animSpeed: number;
    /** The frame the animation starts at. */
    playOffset: number;
    /** The weight keys of each shape. */
    frames: {
        /** The shape the keys weight, counted from 1. */
        shape: number;
        /** The weight keys in frame order. */
        keys: IconKey[];
    }[];
    /** The 128 by 128 texture as RGBA8. */
    texture: Uint8Array;
}

const iconMagic = 0x010000;
const animMagic = 1;
const fixedOne = 4096;
const colorOne = 128;
const textureSize = 128;
const compressedTextureFlag = 8;
const rleLiteralFlag = 0x8000;
const u16Range = 0x10000;

function decodeRgb5a1(c: number, out: Uint8Array, o: number): void {
    const five = 31;
    out[o] = (((c & five) * 255) / five) | 0;
    out[o + 1] = ((((c >> 5) & five) * 255) / five) | 0;
    out[o + 2] = ((((c >> 10) & five) * 255) / five) | 0;
    out[o + 3] = 255;
}

/**
 * Parses a PS2 memory card icon file.
 *
 * @param buffer Contents of the icon file.
 * @returns Shapes, vertex attributes, animation, and texture of the icon.
 */
export function parsePs2Icon(buffer: ArrayBufferSlice): Ps2Icon {
    const view = buffer.createDataView();
    let p = 0;
    const u32 = () => {
        const v = view.getUint32(p, true);
        p += 4;
        return v;
    };
    const f32 = () => {
        const v = view.getFloat32(p, true);
        p += 4;
        return v;
    };
    const s16 = () => {
        const v = view.getInt16(p, true);
        p += 2;
        return v;
    };
    if (u32() !== iconMagic) {
        throw new Error('not a PS2 icon');
    }
    const shapeCount = u32();
    const textureType = u32();
    p += 4;
    const vertexCount = u32();
    const shapes = Array.from({ length: shapeCount }, () => new Float32Array(vertexCount * 3));
    const normals = new Float32Array(vertexCount * 3);
    const uvs = new Float32Array(vertexCount * 2);
    const colors = new Float32Array(vertexCount * 4);
    for (let v = 0; v < vertexCount; v++) {
        for (const shape of shapes) {
            for (let k = 0; k < 3; k++) {
                shape[v * 3 + k] = s16() / fixedOne;
            }
            p += 2;
        }
        for (let k = 0; k < 3; k++) {
            normals[v * 3 + k] = s16() / fixedOne;
        }
        p += 2;
        uvs[v * 2] = s16() / fixedOne;
        uvs[v * 2 + 1] = s16() / fixedOne;
        for (let k = 0; k < 4; k++) {
            colors[v * 4 + k] = view.getUint8(p++) / colorOne;
        }
    }
    if (u32() !== animMagic) {
        throw new Error('bad PS2 icon animation header');
    }
    const frameLength = u32();
    const animSpeed = f32();
    const playOffset = u32();
    const frameCount = u32();
    const frames: Ps2Icon['frames'] = [];
    for (let i = 0; i < frameCount; i++) {
        const shape = u32();
        const keyCount = u32();
        const keys: IconKey[] = [];
        for (let k = 0; k < keyCount; k++) {
            keys.push({ time: f32(), value: f32() });
        }
        frames.push({ shape, keys });
    }
    const pixels = new Uint16Array(textureSize * textureSize);
    if (textureType & compressedTextureFlag) {
        const end = p + 4 + u32();
        let o = 0;
        while (p < end && o < pixels.length) {
            const code = view.getUint16(p, true);
            p += 2;
            if (code & rleLiteralFlag) {
                for (let n = u16Range - code; n > 0; n--, p += 2) {
                    pixels[o++] = view.getUint16(p, true);
                }
            } else {
                const c = view.getUint16(p, true);
                p += 2;
                pixels.fill(c, o, o + code);
                o += code;
            }
        }
    } else {
        for (let i = 0; i < pixels.length; i++, p += 2) {
            pixels[i] = view.getUint16(p, true);
        }
    }
    const texture = new Uint8Array(pixels.length * 4);
    for (let i = 0; i < pixels.length; i++) {
        decodeRgb5a1(pixels[i], texture, i * 4);
    }
    return {
        shapeCount,
        vertexCount,
        shapes,
        normals,
        uvs,
        colors,
        frameLength,
        animSpeed,
        playOffset,
        frames,
        texture,
    };
}

function keyValue(keys: IconKey[], t: number): number {
    if (keys.length === 0) {
        return 0;
    }
    if (t <= keys[0].time) {
        return keys[0].value;
    }
    for (let i = 1; i < keys.length; i++) {
        const a = keys[i - 1];
        const b = keys[i];
        if (t <= b.time) {
            return b.time > a.time
                ? a.value + ((b.value - a.value) * (t - a.time)) / (b.time - a.time)
                : b.value;
        }
    }
    return keys[keys.length - 1].value;
}

/**
 * Blends the shapes by their animation weights at a frame.
 *
 * @param icon Icon to blend.
 * @param frame Animation frame.
 * @param out Receives three position components per vertex.
 */
export function morphIcon(icon: Ps2Icon, frame: number, out: Float32Array): void {
    const weights = new Float32Array(icon.shapeCount);
    for (const f of icon.frames) {
        const s = Math.min(Math.max(f.shape - 1, 0), icon.shapeCount - 1);
        weights[s] += keyValue(f.keys, frame);
    }
    let total = weights.reduce((a, b) => a + b, 0);
    if (total <= 0) {
        weights.fill(0);
        weights[0] = total = 1;
    }
    out.fill(0);
    for (let s = 0; s < icon.shapeCount; s++) {
        const w = weights[s] / total;
        if (w === 0) {
            continue;
        }
        const shape = icon.shapes[s];
        for (let i = 0; i < out.length; i++) {
            out[i] += shape[i] * w;
        }
    }
}

class IconProgram extends DeviceProgram {
    public static a_Position = 0;
    public static a_Normal = 1;
    public static a_Color = 2;
    public static a_TexCoord = 3;

    public override both = `
${GfxShaderLibrary.MatrixLibrary}
layout(std140) uniform ub_Params {
    Mat4x4 u_ClipFromWorld;
    Mat3x4 u_WorldFromIcon;
    Mat3x4 u_Turn;
    vec4 u_LightDir[3];
    vec4 u_LightColor[3];
    vec4 u_Ambient;
};
uniform sampler2D u_Texture;
varying vec4 v_Color;
varying vec2 v_TexCoord;
`;

    public override vert = `
layout(location = ${IconProgram.a_Position}) in vec3 a_Position;
layout(location = ${IconProgram.a_Normal}) in vec3 a_Normal;
layout(location = ${IconProgram.a_Color}) in vec4 a_Color;
layout(location = ${IconProgram.a_TexCoord}) in vec2 a_TexCoord;

void main() {
    vec3 p = UnpackMatrix(u_Turn) * vec4(a_Position, 1.0);
    vec3 n = normalize(UnpackMatrix(u_Turn) * vec4(a_Normal, 0.0));
    gl_Position = UnpackMatrix(u_ClipFromWorld)
        * vec4(UnpackMatrix(u_WorldFromIcon) * vec4(p, 1.0), 1.0);
    vec3 light = u_Ambient.rgb;
    for (int i = 0; i < 3; i++) {
        light += u_LightColor[i].rgb * max(dot(n, normalize(u_LightDir[i].xyz)), 0.0);
    }
    v_Color = vec4(a_Color.rgb * light, 1.0);
    v_TexCoord = a_TexCoord;
}
`;

    public override frag = `
void main() {
    vec3 lit = texture(SAMPLER_2D(u_Texture), v_TexCoord).rgb * v_Color.rgb;
    gl_FragColor = vec4(min(lit, vec3(1.0)), 1.0);
}
`;
}

class BackgroundProgram extends DeviceProgram {
    public override both = `
layout(std140) uniform ub_Params {
    vec4 u_Corner[4];
};
varying vec2 v_Screen;
`;

    public override vert = `
void main() {
    vec2 xy = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
    v_Screen = xy * 0.5 + 0.5;
    gl_Position = vec4(xy, 0.0, 1.0);
#if GFX_CLIPSPACE_NEAR_ZERO()
    gl_Position.z = 0.5;
#endif
}
`;

    public override frag = `
void main() {
    vec2 s = clamp(v_Screen, 0.0, 1.0);
    vec4 top = mix(u_Corner[0], u_Corner[1], s.x), bottom = mix(u_Corner[2], u_Corner[3], s.x);
    gl_FragColor = mix(bottom, top, s.y);
}
`;
}

const vertexFloats = 12;
const iconScale = 32;
const turnSecondsPerRevolution = 8;
const framesPerSecond = 60;
const cameraDistance = 300;
const cameraSpeedMult = 1 / 30;
const cameraRise = 0.7;

/**
 * Draws a PS2 memory card icon as the console browser shows it, turning over its background
 * gradient and lit by its three lights.
 */
export class IconRenderer implements SceneGfx {
    private renderHelper: GfxRenderHelper;
    private renderInstList = new GfxRenderInstList(null);
    private program: GfxProgram;
    private bgProgram: GfxProgram;
    private inputLayout: GfxInputLayout;
    private vertexBuffer: GfxBuffer;
    private vertices: Float32Array;
    private positions: Float32Array;
    private texture: GfxTexture;
    private sampler: GfxSampler;
    private worldFromIcon = mat4.create();
    private turn = mat4.create();
    private cameraPlaced = false;

    constructor(
        device: GfxDevice,
        private icon: Ps2Icon,
        private sys: IconSys,
    ) {
        this.renderHelper = new GfxRenderHelper(device);
        const cache = this.renderHelper.renderCache;
        this.program = cache.createProgram(new IconProgram());
        this.bgProgram = cache.createProgram(new BackgroundProgram());
        this.inputLayout = cache.createInputLayout({
            vertexAttributeDescriptors: [
                {
                    location: IconProgram.a_Position,
                    format: GfxFormat.F32_RGB,
                    bufferByteOffset: 0,
                    bufferIndex: 0,
                },
                {
                    location: IconProgram.a_Normal,
                    format: GfxFormat.F32_RGB,
                    bufferByteOffset: 12,
                    bufferIndex: 0,
                },
                {
                    location: IconProgram.a_Color,
                    format: GfxFormat.F32_RGBA,
                    bufferByteOffset: 24,
                    bufferIndex: 0,
                },
                {
                    location: IconProgram.a_TexCoord,
                    format: GfxFormat.F32_RG,
                    bufferByteOffset: 40,
                    bufferIndex: 0,
                },
            ],
            vertexBufferDescriptors: [
                { byteStride: vertexFloats * 4, frequency: GfxVertexBufferFrequency.PerVertex },
            ],
            indexBufferFormat: null,
        });
        this.positions = new Float32Array(icon.vertexCount * 3);
        this.vertices = new Float32Array(icon.vertexCount * vertexFloats);
        this.fillVertices(0);
        this.vertexBuffer = createBufferFromData(
            device,
            GfxBufferUsage.Vertex,
            icon.shapeCount > 1 ? GfxBufferFrequencyHint.Dynamic : GfxBufferFrequencyHint.Static,
            this.vertices.buffer as ArrayBuffer,
        );
        this.texture = device.createTexture(
            makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, 128, 128, 1),
        );
        device.uploadTextureData(this.texture, 0, [icon.texture]);
        this.sampler = cache.createSampler({
            wrapS: GfxWrapMode.Clamp,
            wrapT: GfxWrapMode.Clamp,
            minFilter: GfxTexFilterMode.Bilinear,
            magFilter: GfxTexFilterMode.Bilinear,
            mipFilter: GfxMipFilterMode.Nearest,
            minLOD: 0,
            maxLOD: 0,
        });
        mat4.fromXRotation(this.worldFromIcon, Math.PI);
        mat4.scale(this.worldFromIcon, this.worldFromIcon, [iconScale, iconScale, iconScale]);
        const center = this.center();
        mat4.translate(this.worldFromIcon, this.worldFromIcon, [
            -center[0],
            -center[1],
            -center[2],
        ]);
    }

    /**
     * Scales the free camera's speed to the size of the icon.
     *
     * @param c Camera controller to adjust.
     */
    public adjustCameraController(c: CameraController): void {
        c.setSceneMoveSpeedMult(cameraSpeedMult);
    }

    private center(): number[] {
        const shape = this.icon.shapes[0];
        const min = [Infinity, Infinity, Infinity];
        const max = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < shape.length; i++) {
            min[i % 3] = Math.min(min[i % 3], shape[i]);
            max[i % 3] = Math.max(max[i % 3], shape[i]);
        }
        return min.map((m, k) => (m + max[k]) / 2);
    }

    private fillVertices(frame: number): void {
        const icon = this.icon;
        morphIcon(icon, frame, this.positions);
        for (let v = 0; v < icon.vertexCount; v++) {
            const o = v * vertexFloats;
            this.vertices.set(this.positions.subarray(v * 3, v * 3 + 3), o);
            this.vertices.set(icon.normals.subarray(v * 3, v * 3 + 3), o + 3);
            this.vertices.set(icon.colors.subarray(v * 4, v * 4 + 4), o + 6);
            this.vertices.set(icon.uvs.subarray(v * 2, v * 2 + 2), o + 10);
        }
    }

    /**
     * Renders a frame.
     *
     * @param device Device to render with.
     * @param viewerInput Camera, time, and output target for the frame.
     */
    public render(device: GfxDevice, viewerInput: ViewerRenderInput): void {
        if (!this.cameraPlaced) {
            mat4.targetTo(
                viewerInput.camera.worldMatrix,
                [0, cameraDistance * cameraRise, -cameraDistance],
                [0, 0, 0],
                [0, 1, 0],
            );
            viewerInput.camera.worldMatrixUpdated();
            this.cameraPlaced = true;
        }
        const seconds = viewerInput.time / 1000;
        const icon = this.icon;
        if (icon.shapeCount > 1) {
            const frames = seconds * framesPerSecond * icon.animSpeed + icon.playOffset;
            this.fillVertices(icon.frameLength > 0 ? frames % icon.frameLength : 0);
            device.uploadBufferData(this.vertexBuffer, 0, new Uint8Array(this.vertices.buffer));
        }
        mat4.fromYRotation(this.turn, (seconds * 2 * Math.PI) / turnSecondsPerRevolution);

        const manager = this.renderHelper.renderInstManager;
        this.renderHelper.pushTemplateRenderInst();
        manager.setCurrentList(this.renderInstList);

        const bg = manager.newRenderInst();
        bg.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 0 }]);
        bg.setGfxProgram(this.bgProgram);
        bg.setMegaStateFlags(fullscreenMegaState);
        bg.setVertexInput(null, null, null);
        bg.setDrawCount(3);
        const opacity = this.sys.transparency / colorOne;
        const bd = bg.allocateUniformBufferF32(0, 16);
        let o = 0;
        for (const c of this.sys.bgColors) {
            o += fillVec4(
                bd,
                o,
                (c[0] / colorOne) * opacity,
                (c[1] / colorOne) * opacity,
                (c[2] / colorOne) * opacity,
                1,
            );
        }
        manager.submitRenderInst(bg);

        const inst = manager.newRenderInst();
        inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 1 }]);
        inst.setGfxProgram(this.program);
        const mega = makeMegaState({
            depthCompare: reverseDepthForCompareMode(GfxCompareMode.LessEqual),
            depthWrite: true,
            cullMode: GfxCullMode.None,
        });
        setAttachmentStateSimple(mega, {
            blendMode: GfxBlendMode.Add,
            blendSrcFactor: GfxBlendFactor.One,
            blendDstFactor: GfxBlendFactor.Zero,
        });
        inst.setMegaStateFlags(mega);
        inst.setVertexInput(this.inputLayout, [{ buffer: this.vertexBuffer, byteOffset: 0 }], null);
        inst.setDrawCount(icon.vertexCount);
        inst.setSamplerBindingsFromTextureMappings([
            { gfxTexture: this.texture, gfxSampler: this.sampler },
        ]);
        const d = inst.allocateUniformBufferF32(0, 16 + 12 + 12 + 4 * 7);
        o = fillMatrix4x4(d, 0, viewerInput.camera.clipFromWorldMatrix);
        o += fillMatrix4x3(d, o, this.worldFromIcon);
        o += fillMatrix4x3(d, o, this.turn);
        for (const l of this.sys.lightDirs) {
            o += fillVec4(d, o, l[0], l[1], l[2], 0);
        }
        for (const l of this.sys.lightColors) {
            o += fillVec4(d, o, l[0], l[1], l[2], 0);
        }
        o += fillVec4v(d, o, [this.sys.ambient[0], this.sys.ambient[1], this.sys.ambient[2], 0]);
        manager.submitRenderInst(inst);
        manager.popTemplate();
        this.renderHelper.prepareToRender();

        const builder = this.renderHelper.renderGraph.newGraphBuilder();
        const clear = makeAttachmentClearDescriptor({ r: 0, g: 0, b: 0, a: 1 });
        const colorId = builder.createRenderTargetID(
            makeBackbufferDescSimple(GfxrAttachmentSlot.Color0, viewerInput, clear),
            'Main Color',
        );
        const depthId = builder.createRenderTargetID(
            makeBackbufferDescSimple(GfxrAttachmentSlot.DepthStencil, viewerInput, clear),
            'Main Depth',
        );
        builder.pushPass((pass) => {
            pass.setDebugName('Main');
            pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, colorId);
            pass.attachRenderTargetID(GfxrAttachmentSlot.DepthStencil, depthId);
            pass.exec((passRenderer) =>
                this.renderInstList.drawOnPassRenderer(this.renderHelper.renderCache, passRenderer),
            );
        });
        this.renderHelper.antialiasingSupport.pushPasses(builder, viewerInput, colorId);
        builder.resolveRenderTargetToExternalTexture(colorId, viewerInput.onscreenTexture);
        builder.execute();
        this.renderInstList.reset();
    }

    /**
     * Releases all resources.
     *
     * @param device Device that created the resources.
     */
    public destroy(device: GfxDevice): void {
        device.destroyBuffer(this.vertexBuffer);
        device.destroyTexture(this.texture);
        this.renderHelper.destroy();
    }
}
