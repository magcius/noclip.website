import { mat4, vec3 } from 'gl-matrix';
import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import type { GfxDevice } from '../gfx/platform/GfxPlatform.js';
import type { GfxRenderInstManager } from '../gfx/render/GfxRenderInstManager.js';
import type { ViewerRenderInput } from '../viewer.js';
import { assert } from '../util.js';
import type { AnimationSlot, SceneAnimation } from './Animation.js';
import type { FogSample } from './Fog.js';
import { LEVEL_SCALE } from './Render.js';
import type { SceneParticles } from './SceneParticles.js';

/** Sprite mounts and appearance for one cinematic model kind. */
interface ModelLights {
    /** XYZ offsets of the lights in model space. */
    points: number[][];
    /** Size multiplier applied to each glow. */
    scale: number;
    /** RGB glow color in byte units. */
    color: number[];
    /** Glow opacity in byte units. */
    alpha: number;
}

const lights = new Map<number, ModelLights>([
    [
        40,
        {
            points: [
                [221.67474, -520.67719, -299.20169],
                [-240.95352, -525.10376, -297.02484],
                [210.4997, -542.77649, 752.12775],
                [-214.46085, -538.35016, 743.2467],
            ],
            scale: 7,
            color: [0, 64, 255],
            alpha: 192,
        },
    ],
    [41, { points: [[5.0183229, 3.601078, 1650.21]], scale: 16, color: [255, 128, 0], alpha: 224 }],
    [
        52,
        {
            points: [
                [232.15376, -101.85913, 947.75562],
                [-238.86884, -101.85895, 942.16199],
            ],
            scale: 10,
            color: [0, 100, 200],
            alpha: 192,
        },
    ],
    [
        53,
        { points: [[8.8652458, -61.235947, 1757.8309]], scale: 32, color: [0, 0, 255], alpha: 192 },
    ],
]);
const model = mat4.create();
const point = vec3.create();
const forward = vec3.create();

/** Attaches lights, flames and heat effects to animated models. */
export class SceneAttachments {
    private readonly slots = new Map<SceneAnimation, AnimationSlot[]>();
    private readonly mounts: vec3[] = [];

    /**
     * Checks whether a slot kind needs attachment assets.
     * @param kind Native effect kind selecting artwork or simulation behavior.
     * @returns True for a supported light or exhaust effect.
     */
    public static uses(kind: number): boolean {
        return kind === 42 || lights.has(kind);
    }

    /**
     * Loads the paired exhaust mounts and indexes the attachment slots in each clip.
     * @param clips Clips that supply animations for this scene.
     * @param glows Renderer for the mounted light sprites.
     * @param heat Optional renderer for exhaust heat distortion.
     * @param mounts Packed left and right exhaust offsets for each bike.
     * @throws If the supplied mount table does not contain two outlets per bike.
     */
    constructor(
        clips: SceneAnimation[],
        private glows: SceneParticles,
        private heat: SceneParticles | undefined,
        mounts: ArrayBufferSlice | null,
    ) {
        if (mounts) {
            assert(mounts.byteLength === 10 * 24);
            const view = mounts.createDataView();
            for (let p = 0; p < view.byteLength; p += 12) {
                this.mounts.push(
                    vec3.fromValues(
                        view.getFloat32(p),
                        view.getFloat32(p + 4),
                        view.getFloat32(p + 8),
                    ),
                );
            }
        }
        for (const clip of clips) {
            const slots = clip.slots.filter((s) => s.suppliesExhaust || s.kind === 42);
            this.slots.set(
                clip,
                slots.sort((a, b) => a.kind - b.kind),
            );
        }
    }

    /**
     * Transforms each local light mount and draws its glow.
     * @param manager Destination render instruction manager.
     * @param input Viewer frame containing the camera, viewport and playback timing.
     * @param slot Sampled animation slot driving the effect.
     * @param transform Actor's model-to-world transform.
     * @param mirrored Whether the track or actor is reflected across X.
     * @param fog Camera environment used for clipping, color and distance fog.
     */
    public drawModelLights(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        slot: AnimationSlot,
        transform: mat4,
        mirrored: boolean,
        fog?: FogSample,
    ): void {
        const light = lights.get(slot.kind);
        if (!light) {
            return;
        }
        for (const [x, y, z] of light.points) {
            vec3.set(point, mirrored ? -x : x, y, z);
            vec3.scale(point, point, LEVEL_SCALE);
            vec3.transformMat4(point, point, transform);
            if (mirrored) {
                point[0] = -point[0];
            }
            this.glows.drawAttachment(
                manager,
                input,
                fog,
                slot,
                point,
                slot.scale * LEVEL_SCALE * light.scale,
                light.color,
                light.alpha,
            );
        }
    }

    /**
     * Finds the visible bike and submits its animated exhaust attachments.
     * @param manager Destination render instruction manager.
     * @param input Viewer frame containing the camera, viewport and playback timing.
     * @param clip Animation clip to sample.
     * @param fog Camera environment used for clipping, color and distance fog.
     */
    public draw(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        clip: SceneAnimation,
        fog?: FogSample,
    ): void {
        let bike: AnimationSlot | undefined;
        for (const slot of this.slots.get(clip)!) {
            if (!slot.visible) {
                continue;
            }
            if (slot.suppliesExhaust) {
                bike = slot;
                continue;
            }
            if (bike && slot.scale > 1.001) {
                const turned = bike.kind === 36;
                const index = bike.kind >= 14 && bike.kind <= 23 ? bike.kind - 14 : 0;
                const size = LEVEL_SCALE * (turned ? 7 : bike.kind === 39 ? 1 : bike.scale);
                bike.modelMatrix(model, LEVEL_SCALE, size, !turned);
                if (turned) {
                    mat4.scale(model, model, [-1, 1, -1]);
                }
                const left = this.mounts[2 * index];
                const right = this.mounts[2 * index + 1];
                if (slot.roll > 0) {
                    vec3.set(forward, model[8], model[9], model[10]);
                    for (const outlet of [right, left]) {
                        vec3.set(
                            point,
                            outlet[0],
                            outlet[1] - (turned ? 8 : 0),
                            outlet[2] - (turned ? 12 : 0),
                        );
                        vec3.transformMat4(point, point, model);
                        this.heat!.drawAttachment(
                            manager,
                            input,
                            fog,
                            slot,
                            point,
                            size / 8,
                            slot.color,
                            255,
                            { axis: forward, height: (size * slot.roll) / 16 },
                        );
                    }
                }
                const alpha = Math.min(255, Math.trunc((slot.scale - 1) * 255));
                for (const outlet of [left, right]) {
                    vec3.set(
                        point,
                        outlet[0],
                        right[1] - (turned ? 8 : 0),
                        right[2] - (turned ? 12 : 0),
                    );
                    vec3.transformMat4(point, point, model);
                    this.glows.drawAttachment(
                        manager,
                        input,
                        fog,
                        slot,
                        point,
                        size * 0.6,
                        slot.color,
                        alpha,
                    );
                }
            }
        }
    }

    /**
     * Releases the GPU resources owned by this scene attachments instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        this.glows.destroy(device);
    }
}
