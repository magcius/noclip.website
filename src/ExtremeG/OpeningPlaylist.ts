import { mat4 } from 'gl-matrix';
import ArrayBufferSlice from '../ArrayBufferSlice.js';
import { Camera } from '../Camera.js';
import { DeviceProgram } from '../Program.js';
import { setAttachmentStateSimple } from '../gfx/helpers/GfxMegaStateDescriptorHelpers.js';
import { GfxShaderLibrary } from '../gfx/helpers/GfxShaderLibrary.js';
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxCompareMode,
    GfxProgram,
} from '../gfx/platform/GfxPlatform.js';
import { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import { GfxRenderInstList, GfxRenderInstManager } from '../gfx/render/GfxRenderInstManager.js';
import { assert } from '../util.js';
import { SceneAnimation } from './Animation.js';
import { LEVEL_SCALE } from './Render.js';

/** GPU program for the opening playlist transition. */
class WipeProgram extends DeviceProgram {
    /**
     * GLSL declarations shared by the vertex and fragment stages for the opening playlist
     * transition.
     */
    public override both = `
layout(std140) uniform ub_Wipe {
    vec4 u_Control;
    vec4 u_Background;
    vec4 u_TileOrder[25];
};
`;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for the opening
     * playlist transition.
     */
    public override vert = GfxShaderLibrary.fullscreenVS;
    /** Fragment shader that computes pixel output for the opening playlist transition. */
    public override frag = `
precision highp float;
in vec2 v_TexCoord;
vec2 projectCorner(vec2 p) {
    vec2 quarter = p * (vec2(409.0 * 160.0, 546.0 * 120.0) * (4.0 / 65536.0));
    return vec2(floor(quarter.x), ceil(quarter.y)) * 0.25;
}
bool corner(vec2 p, float t, bool lower) {
    vec2 size = vec2(320, 240);
    vec2 edge = floor(size * t);
    vec2 top = lower ? projectCorner(vec2(size.x, size.y - edge.y)) : projectCorner(vec2(edge.x,
        0));
    vec2 bottom = lower ? projectCorner(vec2(size.x - edge.x, size.y)) : projectCorner(vec2(0,
        edge.y));
    float dy = bottom.y - top.y;
    if (dy <= 0.0 || p.y < top.y || p.y >= bottom.y) {
        return false;
    }
    float dx = floor((bottom.x - top.x) * floor(65536.0 / dy) / 8.0) / 8192.0;
    float x = top.x + (p.y - top.y) * dx;
    return lower ? p.x >= x : p.x < x;
}
void main() {
    vec2 p = v_TexCoord * vec2(320, 240);
#if !GFX_VIEWPORT_ORIGIN_TL()
    p.y = 240.0 - p.y;
#endif
    float t = u_Control.x;
    int pattern = int(u_Control.y);
    bool outgoing;
    if (pattern == 0) {
        outgoing = p.x >= floor(320.0 * t);
    }
    else if (pattern == 1) {
        outgoing = p.x < floor(320.0 * (1.0 - t));
    }
    else if (pattern == 2) {
        outgoing = p.y >= floor(240.0 * t);
    }
    else if (pattern == 3) {
        outgoing = p.y < floor(240.0 * (1.0 - t));
    }
    else if (pattern == 4) {
        float w = floor(40.0 * t);
        float x = p.x - floor((40.0 - w) * 0.5);
        if (x < 0.0 || (mod(x, 40.0) >= w - 1.0 && mod(x, 40.0) < w)) {
            discard;
        }
        outgoing = mod(x, 40.0) >= w;
    } else if (pattern == 5) {
        ivec2 tile = ivec2(p / vec2(32, 30));
        int index = tile.x * 10 + tile.y;
        float order = u_TileOrder[index / 4][index % 4];
        float limit = floor(80.0 * t);
        if (order == limit) {
            discard;
        }
        outgoing = order > limit;
    } else {
        p = floor(p);
        bool upper = corner(p, 1.0, false);
        if (pattern == 6) {
            outgoing = corner(p, 1.0 - t, false) || corner(p, 1.0 - t, true);
        }
        else if (pattern == 7) {
            outgoing = upper ? corner(p, min(2.0 * (1.0 - t), 1.0), false) : !corner(p,
                min(2.0 * t, 1.0), true);
        }
        else {
            outgoing = upper ? !corner(p, min(2.0 * t, 1.0), false) : corner(p,
                min(2.0 * (1.0 - t), 1.0), true);
        }
    }
    gl_FragDepth = outgoing ? 0.0 : 1.0;
    gl_FragColor = vec4(u_Background.rgb, outgoing ? u_Control.z : 0.0);
}
`;
}

/** Coordinates clip playback, free cameras and wipes for the XG1 opening. */
export class OpeningPlaylist {
    /** Camera for the outgoing scene during a wipe. */
    public readonly camera = new Camera();
    /** Foreground draws for the current clip. */
    public readonly overlayList = new GfxRenderInstList();
    /** Geometry draws for the preceding clip during a transition. */
    public readonly outgoingList = new GfxRenderInstList();
    /** Foreground draws for the preceding clip during a transition. */
    public readonly outgoingOverlayList = new GfxRenderInstList();
    /** Start time of each clip on the playlist timeline. */
    public readonly starts: number[] = [];
    /** Duration of the opening in playlist frames. */
    public readonly length: number;
    /** Index of the active clip. */
    public index = 0;
    /** Local frame of the active clip. */
    public frame = 0;
    /** Local frame used to render the preceding clip. */
    public outgoingFrame = 0;
    /** Normalized progress through the active transition. */
    public progress = 1;
    private readonly sequence: DataView;
    private readonly tileOrder: Uint8Array;
    private readonly program: GfxProgram;
    private readonly freeViews: { matrix: mat4; inverse: mat4; halfHeight: number }[] = [];
    private freeIndex: number | null = null;
    private freeZoomScale = 1;

    /**
     * Decodes the transition timings and associates the opening clips and overlay.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param data Packed opening playlist transition records.
     * @param clips Clips that supply animations for this scene.
     * @param overlay Foreground clip composited over the opening.
     * @throws If the playlist size or a transition step is invalid.
     */
    constructor(
        cache: GfxRenderCache,
        data: ArrayBufferSlice,
        clips: SceneAnimation[],
        /** Foreground clip composited over the opening. */
        public readonly overlay: SceneAnimation,
    ) {
        this.sequence = data.createDataView();
        assert(data.byteLength === clips.length * 16 + 98);
        this.tileOrder = data.createTypedArray(Uint8Array, clips.length * 16);
        this.program = cache.createProgram(new WipeProgram());
        let end = 0;
        for (const [i, clip] of clips.entries()) {
            this.starts.push(end);
            const step = this.sequence.getInt32(16 * i + 8);
            assert(step > 0);
            const duration = clip.frameCount - 1 - Math.floor(32768 / step);
            const resource = this.sequence.getUint32(16 * i);
            const frame =
                i === 0
                    ? 0
                    : resource === 14
                      ? duration
                      : Math.ceil(32768 / this.sequence.getInt32(16 * (i - 1) + 8));
            clip.seek(frame);
            const matrix = mat4.create();
            const view = clip.camera!;
            view.cameraMatrix(matrix, LEVEL_SCALE);
            const fov = i === 0 ? Camera.DefaultFovY : (view.scale * 33 * Math.PI) / 180;
            this.freeViews.push({
                matrix,
                inverse: mat4.invert(mat4.create(), matrix),
                halfHeight: Math.tan(fov / 2),
            });
            clip.seek(0);
            end += duration;
        }
        this.length = end;
    }

    /**
     * Writes the initial camera transform for the opening.
     * @param dst Destination matrix updated in place.
     */
    public defaultCamera(dst: mat4): void {
        mat4.copy(dst, this.freeViews[0].matrix);
        this.freeIndex = 0;
    }

    private transferView(dst: Camera, src: Camera, from: number, to: number): void {
        const a = this.freeViews[from];
        const b = this.freeViews[to];
        mat4.mul(dst.worldMatrix, a.inverse, src.worldMatrix);
        mat4.mul(dst.worldMatrix, b.matrix, dst.worldMatrix);
        if (src.isOrthographic) {
            dst.setOrthographic(src.top, src.aspect, src.near, src.far);
        } else {
            dst.setPerspective(
                2 * Math.atan((Math.tan(src.fovY / 2) * b.halfHeight) / a.halfHeight),
                src.aspect,
                src.near,
                src.far,
            );
        }
        dst.worldMatrixUpdated();
    }

    /**
     * Updates the navigable camera when following the opening's authored view.
     * @param camera Camera used to project the scene.
     * @param follow Whether to follow the authored camera movement.
     */
    public updateFreeCamera(camera: Camera, follow: boolean): void {
        if (follow) {
            this.freeZoomScale = 1;
        } else if (this.freeIndex !== null && this.freeIndex !== this.index) {
            if (!camera.isOrthographic) {
                this.freeZoomScale *=
                    this.freeViews[this.index].halfHeight /
                    this.freeViews[this.freeIndex].halfHeight;
            }
            this.transferView(camera, camera, this.freeIndex, this.index);
        }
        this.freeIndex = this.index;
    }

    /**
     * Restores the viewer projection after a cinematic zoom change.
     * @param camera Camera used to project the scene.
     */
    public restoreViewerZoom(camera: Camera): void {
        if (this.freeZoomScale !== 1) {
            camera.fovY = 2 * Math.atan(Math.tan(camera.fovY / 2) / this.freeZoomScale);
        }
    }

    /**
     * Transfers the navigable camera transform into the outgoing clip.
     * @param src Viewer camera supplying the free-flight transform.
     */
    public outgoingFreeCamera(src: Camera): void {
        this.transferView(this.camera, src, this.index, this.index - 1);
    }

    /**
     * Selects the current and outgoing frames for a playlist time.
     * @param time Position on the animation timeline in native frame units.
     */
    public seek(time: number): void {
        const frame = time % this.length;
        this.index = this.starts.length - 1;
        while (this.starts[this.index] > frame) {
            this.index--;
        }
        this.frame = frame - this.starts[this.index];
        this.progress = 1;
        if (this.index > 0) {
            const step = this.sequence.getInt32((this.index - 1) * 16 + 8);
            this.progress = Math.min(1, (this.frame * 2 * step) / 65536);
            this.outgoingFrame = frame - this.starts[this.index - 1];
        }
        this.overlay.seek(frame % (this.overlay.frameCount - 1));
    }

    /**
     * Finds the frame at which to occlude the outgoing flare.
     * @returns Occlusion frame used during the wipe.
     */
    public get outgoingFlareOcclusionFrame(): number {
        const previous = this.index - 1;
        return (
            this.starts[this.index] -
            this.starts[previous] +
            16384 / this.sequence.getInt32(16 * previous + 8)
        );
    }

    /**
     * Checks whether a clip includes the foreground overlay.
     * @param index Zero-based index of the selected entry.
     * @returns True when the overlay belongs to the indexed clip.
     */
    public hasOverlay(index: number): boolean {
        return this.sequence.getInt32(16 * index + 12) !== 0;
    }

    /**
     * Submits the transition wipe in color or depth mode.
     * @param manager Destination render instruction manager.
     * @param color Color components in source order.
     * @param depthOnly Writes the transition to depth without drawing its color.
     */
    public drawWipe(
        manager: GfxRenderInstManager,
        color: ArrayLike<number>,
        depthOnly: boolean,
    ): void {
        const inst = manager.newRenderInst();
        inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 0 }]);
        inst.setGfxProgram(this.program);
        inst.setMegaStateFlags(
            setAttachmentStateSimple(
                { depthWrite: true, depthCompare: GfxCompareMode.Always },
                {
                    blendMode: GfxBlendMode.Add,
                    blendSrcFactor: GfxBlendFactor.SrcAlpha,
                    blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha,
                },
            ),
        );
        inst.sortKey = 0;
        const u = inst.allocateUniformBufferF32(0, 108);
        u.set([
            this.progress,
            this.sequence.getInt32(16 * (this.index - 1) + 4),
            depthOnly ? 0 : 1,
            0,
            (color[0] >>> 3) / 31,
            (color[1] >>> 3) / 31,
            (color[2] >>> 3) / 31,
            0,
        ]);
        u.set(this.tileOrder, 8);
        inst.setDrawCount(3);
        manager.submitRenderInst(inst);
    }
}
