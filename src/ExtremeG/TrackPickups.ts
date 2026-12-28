import { mat4, vec3 } from 'gl-matrix';
import type ArrayBufferSlice from '../ArrayBufferSlice.js';
import { decodeTex_I4, ImageSize } from '../Common/N64/Image.js';
import { translateRenderMode } from '../Common/N64/RDP.js';
import { DeviceProgram } from '../Program.js';
import { type FakeTextureHolder, TextureMapping } from '../TextureHolder.js';
import {
    GfxCullMode,
    type GfxDevice,
    GfxFormat,
    GfxMipFilterMode,
    type GfxProgram,
    GfxTexFilterMode,
    GfxWrapMode,
    makeTextureDescriptor2D,
} from '../gfx/platform/GfxPlatform.js';
import type { GfxRenderCache } from '../gfx/render/GfxRenderCache.js';
import {
    GfxRendererLayer,
    type GfxRenderInstManager,
    makeSortKey,
} from '../gfx/render/GfxRenderInstManager.js';
import type { ViewerRenderInput } from '../viewer.js';
import { sins } from './Emitter.js';
import type { FogSample, PathFog } from './Fog.js';
import { decodeIndexed, readTLUT } from './Level.js';
import { LEVEL_SCALE, type LevelRenderer, n64Bilerp } from './Render.js';
import type { TrackEffectDraw } from './SceneParticles.js';
import type { TrackCollision } from './TrackCollision.js';
import type { PickupPlacement } from './TrackObjects.js';

const iconMode = translateRenderMode(0xc8113078);
const fadingIcon = translateRenderMode(0xc8104b50);
const glowMode = translateRenderMode(0xc81049d8);
/** GPU program for track pickup icons, rings and halos. */
class PickupProgram extends DeviceProgram {
    /**
     * GLSL declarations shared by the vertex and fragment stages for track pickup icons, rings and
     * halos.
     */
    public override both = `
layout(std140) uniform ub_Pickup {
    mat4 u_Clip;
    vec4 u_Points[4];
    vec4 u_Color;
    vec4 u_Params;
    vec4 u_Fog;
    vec4 u_Scroll;
};`;
    /**
     * Vertex shader that positions geometry and prepares interpolated inputs for track pickup
     * icons, rings and halos.
     */
    public override vert = `
out vec2 v_UV;
out vec2 v_Shade;
void main() {
    int i = int[6](0,1,2,0,2,3)[gl_VertexID];
    vec4 p = u_Points[i];
    gl_Position = u_Clip * vec4(p.xyz, 1.0);
    float w = gl_Position.w;
    if (w > 0.0) {
        vec2 viewport = vec2(u_Params.y, -120.0);
        gl_Position.xy = floor(gl_Position.xy / w * viewport * 4.0) / (viewport * 4.0) * w;
    }
    v_UV = vec2[4](vec2(2,2),vec2(2,62),vec2(62,62),vec2(62,2))[i];
    if (u_Params.x == 1.0) {
        v_UV.y = 64.0 - v_UV.y;
    }
    if (u_Params.x >= 2.0) {
        v_UV.x = 64.0 - v_UV.x;
    }
    v_Shade = vec2(p.w, clamp(trunc(u_Fog.w + u_Params.z / max(w,0.001)),0.0,255.0)) * w;
}`;
    /** Fragment shader that computes pixel output for track pickup icons, rings and halos. */
    public override frag = `
uniform sampler2D u_Texture;
uniform sampler2D u_Detail;
in vec2 v_UV;
in vec2 v_Shade;
${n64Bilerp}
void main() {
    vec2 st = v_UV - 0.5 * dFdx(v_UV);
#if GFX_VIEWPORT_ORIGIN_TL()
    st -= 0.5 * dFdy(v_UV);
#else
    st += 0.5 * dFdy(v_UV);
#endif
    vec2 uv = (floor(st * 32.0) / 32.0 + 0.5) / 64.0;
    vec4 tex = Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Texture),uv);
    vec2 shade = floor(v_Shade * gl_FragCoord.w);
    vec3 color = u_Color.rgb;
    float alpha = tex.a * u_Color.a;
    if (u_Params.x == 0.0) {
        color = tex.rgb * (shade.x / 255.0);
        if (u_Params.w > 0.0) {
            if (alpha < 0.125) {
                discard;
            }
            alpha = 1.0;
        }
    } else if (u_Params.x < 3.0) {
        color *= Texture2D_N64_Bilerp(PP_SAMPLER_2D(u_Detail),uv - u_Scroll.xy).r;
    }
    if (alpha <= 0.0) {
        discard;
    }
    gl_FragColor = vec4(mix(color, u_Fog.rgb, floor(shade.y / 8.0) / 32.0), alpha);
}`;
}

/** Resolved XG2 pickup location and its authored placement. */
interface PlacedPickup {
    /** Original pickup record including lap, route and spawn behavior. */
    record: PickupPlacement;
    /** World position of the pickup model. */
    position: vec3;
    /** Index of the intersected track chunk, or -1 when no surface was hit. */
    contact: number;
}

const fadeIn = [0];
const fadeOut = [1];
for (let i = 1; i <= 16; i++) {
    const step = Math.fround(2 * Math.fround(1 / 30));
    fadeIn.push(Math.min(1, Math.fround(fadeIn[i - 1] + step)));
    fadeOut.push(Math.max(0, Math.fround(fadeOut[i - 1] - step)));
}

/**
 * Samples the pickup's spawn and fade cycle.
 * @param record Authored pickup placement and its spawn timing.
 * @param phase Phase offset in the native animation cycle.
 * @param arena Selects multiplayer arena placement and timing.
 * @returns Opacity, ring intensity and readiness, or null while an arena pickup is hidden.
 */
export function pickupAppearance(
    record: PickupPlacement,
    phase: number,
    arena: boolean,
): {
    /** Model opacity from zero to one. */
    fade: number;
    /** Ring intensity from zero through 255. */
    ring: number;
    /** Whether the pickup has completed its spawn delay. */
    ready: boolean;
} | null {
    let age = phase - 4;
    if (!arena) {
        return { fade: 1, ring: age < 0 ? 0 : Math.max(0, 255 - age * 8), ready: age >= 32 };
    }
    age = phase - Math.max(2, record.initialDelay) - 2;
    if (age < 0) {
        return null;
    }
    let hold = 32 + record.duration;
    const wait = Math.max(2, record.repeatDelay);
    const firstCycle = hold + 32 + wait + 2;
    if (age >= firstCycle) {
        hold -= wait - record.repeatDelay;
        age = (age - firstCycle) % (hold + 32 + wait + 2);
    }
    if (age >= hold + 32) {
        return null;
    }
    if (age >= hold) {
        return { fade: fadeOut[(age - hold) >> 1], ring: 255, ready: false };
    }
    return {
        fade: fadeIn[Math.min(16, age >> 1)],
        ring: Math.max(0, 255 - age * 8),
        ready: age >= 32,
    };
}

/** Loads and renders route- and lap-dependent XG2 pickups. */
export class TrackPickups {
    private program: GfxProgram;
    private textures = new Map<number, TextureMapping>();
    private layouts: PlacedPickup[][];
    private lapTicks = [0, 0, 0];
    private lastLap = 1;
    private lastTick = -1;
    private clip = mat4.create();
    private view = vec3.create();
    private position = vec3.create();
    private boundsCenter = vec3.create();
    private side = vec3.create();
    private up = vec3.create();

    /**
     * Loads referenced models and places pickups against the track surface.
     * @param cache GPU cache used to create shared programs, samplers and input layouts.
     * @param holder Texture viewer registry for the uploaded images.
     * @param records Decoded pickup placements for the track.
     * @param path Racing-line sampler providing placement and orientation.
     * @param terrain Track geometry or collision surfaces used to settle placements.
     * @param arena Selects multiplayer arena placement and timing.
     * @param fetch Loads an extracted asset by its relative name.
     * @returns Initialized pickup renderer.
     */
    public static async load(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        records: PickupPlacement[],
        path: PathFog,
        terrain: (TrackCollision | undefined)[],
        arena: boolean,
        fetch: (name: string) => Promise<ArrayBufferSlice>,
    ): Promise<TrackPickups> {
        const art = await fetch('pickup-effects.bin');
        const scripts = art.createDataView(0, 150);
        const ids = new Set(records.map((r) => scripts.getUint8(r.script * 2)));
        const icons = await Promise.all(
            [...ids].map(async (id) => [id, await fetch(`pickup-${id}.bin`)] as const),
        );
        return new TrackPickups(cache, holder, records, path, terrain, arena, art, icons);
    }

    /**
     * Checks whether any pickup is restricted to a later lap.
     * @returns True if changing the lap can reveal additional pickups.
     */
    public get hasLaterLaps(): boolean {
        return this.records.some((r) => r.lap > 1);
    }

    private scripts: DataView;
    private constructor(
        cache: GfxRenderCache,
        holder: FakeTextureHolder,
        private records: PickupPlacement[],
        path: PathFog,
        terrain: (TrackCollision | undefined)[],
        private arena: boolean,
        art: ArrayBufferSlice,
        icons: (readonly [number, ArrayBufferSlice])[],
    ) {
        this.layouts = [0, 1, 2].map((route) => this.place(route, path, terrain));
        this.scripts = art.createDataView(0, 150);
        this.program = cache.createProgram(new PickupProgram());
        const sampler = cache.createSampler({
            wrapS: GfxWrapMode.Repeat,
            wrapT: GfxWrapMode.Repeat,
            magFilter: GfxTexFilterMode.Point,
            minFilter: GfxTexFilterMode.Point,
            mipFilter: GfxMipFilterMode.Nearest,
        });
        const upload = (id: number, name: string, pixels: Uint8Array) => {
            const mapping = new TextureMapping();
            mapping.gfxSampler = sampler;
            mapping.gfxTexture = cache.device.createTexture(
                makeTextureDescriptor2D(GfxFormat.U8_RGBA_NORM, 64, 64, 1),
            );
            cache.device.uploadTextureData(mapping.gfxTexture, 0, [pixels]);
            cache.device.setResourceName(mapping.gfxTexture, 'Pickup / ' + name);
            holder.viewerTextures.push({ gfxTexture: mapping.gfxTexture });
            this.textures.set(id, mapping);
        };
        for (const [i, name] of ['Glow', 'Glow detail', 'Ring'].entries()) {
            const pixels = new Uint8Array(64 * 64 * 4);
            decodeTex_I4(pixels, art.createDataView(), 150 + i * 2048, 64, 64);
            upload(40 + i, name, pixels);
        }
        for (const [id, file] of icons) {
            const size = ImageSize.G_IM_SIZ_4b;
            upload(
                id,
                `Icon ${id}`,
                decodeIndexed(file, 32, 64, 64, size, readTLUT(file, 0, size, false)),
            );
        }
    }

    private place(
        route: number,
        path: PathFog,
        terrain: (TrackCollision | undefined)[],
    ): PlacedPickup[] {
        const layout: PlacedPickup[] = [];
        for (const record of this.records) {
            if (!(record.routes & (1 << route))) {
                continue;
            }
            const frame = path.pickupFrame(record.position, route);
            if (!frame && !this.arena) {
                continue;
            }
            const up = frame?.up ?? vec3.fromValues(0, 1, 0);
            const down = vec3.negate(vec3.create(), up);
            const start = this.arena
                ? vec3.clone(record.position)
                : vec3.scaleAndAdd(vec3.create(), frame!.center, up, 200);
            const limit = this.arena ? 300 : 400;
            const end = vec3.clone(start);
            if (this.arena) {
                end[1] -= limit;
            } else {
                vec3.scaleAndAdd(end, start, down, limit);
            }
            if (!this.arena && vec3.distance(end, record.position) > 1024) {
                continue;
            }
            let contact = -1;
            for (const [index, model] of terrain.entries()) {
                if (model?.sweep(start, end, route)) {
                    contact = index;
                }
            }
            layout.push({ record, position: vec3.scaleAndAdd(end, end, up, 120), contact });
        }
        return layout;
    }

    /**
     * Submits the available pickup models and queues their translucent effects.
     * @param manager Destination render instruction manager.
     * @param input Viewer frame containing the camera, viewport and playback timing.
     * @param variant Route index, including mirrored variants where supported.
     * @param tick Native track simulation tick used to sample the pickup cycle.
     * @param lap Current race lap, starting at one.
     * @param chunks Loaded track sections used to draw pickup effects.
     * @param fog Camera environment used for clipping, color and distance fog.
     * @param draws Destination list for translucent effects awaiting sorting.
     */
    public draw(
        manager: GfxRenderInstManager,
        input: ViewerRenderInput,
        variant: number,
        tick: number,
        lap: number,
        chunks: LevelRenderer[],
        fog: FogSample | undefined,
        draws: TrackEffectDraw[],
    ): void {
        const cam = input.camera.worldMatrix;
        const phase = tick <= 0 ? 1 : (tick + 1) & ~1;
        const pulse = sins((phase - 1) * 256 + 16384);
        const brightness = Math.trunc(pulse * (127 / 32768) + 128);
        const sine = sins(phase * 200) * (200 / 32768);
        const cosine = sins(phase * 200 + 16384) * (200 / 32768);
        if (tick < this.lastTick) {
            this.lapTicks.fill(0);
        }
        for (let i = this.lastLap; i < lap; i++) {
            this.lapTicks[i] = phase;
        }
        this.lastLap = lap;
        this.lastTick = tick;
        for (const { record, position, contact } of this.layouts[variant % 3]) {
            if (lap < record.lap) {
                continue;
            }
            const state = pickupAppearance(
                record,
                phase - this.lapTicks[record.lap - 1],
                this.arena,
            );
            if (!state || !state.fade) {
                continue;
            }
            const { fade, ring, ready } = state;
            const pos = vec3.copy(this.position, position);
            if (variant >= 3) {
                pos[0] = -pos[0];
            }
            if (contact > 0) {
                mat4.identity(this.clip);
                chunks[contact].applyMotion(
                    this.clip,
                    Math.floor((input.time * 60) / 1000),
                    variant >= 3,
                );
                vec3.scale(pos, pos, LEVEL_SCALE);
                vec3.transformMat4(pos, pos, this.clip);
                vec3.scale(pos, pos, 1 / LEVEL_SCALE);
            }
            vec3.set(
                this.view,
                pos[0] - cam[12] / LEVEL_SCALE,
                pos[1] - cam[13] / LEVEL_SCALE,
                pos[2] - cam[14] / LEVEL_SCALE,
            );
            const distance = vec3.length(this.view);
            if (
                (fog && distance > fog.far) ||
                !input.camera.frustum.containsSphere(
                    vec3.scale(this.boundsCenter, pos, LEVEL_SCALE),
                    245 * LEVEL_SCALE,
                )
            ) {
                continue;
            }
            vec3.normalize(this.view, this.view);
            vec3.set(this.up, cam[4], cam[5], cam[6]);
            vec3.cross(this.side, this.up, this.view);
            if (!vec3.squaredLength(this.side)) {
                vec3.set(this.side, 1, 0, 0);
            }
            vec3.normalize(this.side, this.side);
            vec3.normalize(this.up, vec3.cross(this.up, this.view, this.side));
            mat4.copy(this.clip, input.camera.clipFromWorldMatrix);
            mat4.scale(this.clip, this.clip, [LEVEL_SCALE, LEVEL_SCALE, LEVEL_SCALE]);
            mat4.translate(this.clip, this.clip, pos);
            const d = Math.abs(distance - 40);
            const size = Math.max(0.5, d / (d + 40)) * 90;
            const far = Math.max(0.5, d / (d + 80));
            const script = record.script * 2;
            const icon = this.scripts.getUint8(script);
            const last =
                this.scripts.getUint8(script + 1) && phase - this.lapTicks[record.lap - 1] >= 4;
            for (let layer = 0; layer <= (ring ? 3 : 2); layer++) {
                const inst = manager.newRenderInst();
                inst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 2 }]);
                inst.setGfxProgram(this.program);
                inst.setMegaStateFlags({
                    ...(layer ? glowMode : ready ? iconMode : fadingIcon),
                    cullMode: GfxCullMode.None,
                });
                inst.setSamplerBindingsFromTextureMappings([
                    this.textures.get(layer === 0 ? icon : layer === 3 ? 42 : 40)!,
                    this.textures.get(41)!,
                ]);
                inst.sortKey = makeSortKey(
                    layer ? GfxRendererLayer.TRANSLUCENT + 1 : GfxRendererLayer.OPAQUE,
                );
                const u = inst.allocateUniformBufferF32(0, 48);
                u.set(this.clip);
                for (let i = 0; i < 4; i++) {
                    const back = layer === 1;
                    const scale = back ? 1 : far;
                    const sx =
                        layer === 0
                            ? i < 2
                                ? size
                                : -size
                            : [sine, cosine, -sine, -cosine][i] * scale;
                    const sy =
                        layer === 0
                            ? i === 0 || i === 3
                                ? size
                                : -size
                            : [cosine, -sine, -cosine, sine][i] * scale;
                    const z =
                        layer === 0 ? (i < 2 ? pulse : -pulse) * (40 / 32768) : back ? 40 : -40;
                    for (let k = 0; k < 3; k++) {
                        u[16 + i * 4 + k] = Math.trunc(
                            this.side[k] * sx + this.up[k] * sy + this.view[k] * z,
                        );
                    }
                    u[19 + i * 4] = i === 1 ? 255 - brightness : i === 3 ? brightness : 255;
                }
                const white = layer === 0 || layer === 3;
                u.set(
                    [
                        +(white || (!last && contact < 0)),
                        +(white || last || contact >= 0),
                        +(white || last),
                        Math.trunc(fade * [255, 64, 80, ring][layer]) / 255,
                    ],
                    32,
                );
                u.set([layer, input.camera.aspect * 120, 0, +ready], 36);
                u.fill(0, 40, 48);
                if (fog) {
                    const start = fog.objectStart ?? fog.start;
                    if (start < 1000) {
                        const m = Math.trunc(128000 / (1000 - start));
                        const n = fog.near;
                        const f = fog.far;
                        u[38] = (-m * 2 * f * n * LEVEL_SCALE) / (f - n);
                        u.set(
                            [
                                fog.red / 255,
                                fog.green / 255,
                                fog.blue / 255,
                                (m * (f + n)) / (f - n) +
                                    Math.trunc(((500 - start) * 256) / (1000 - start)),
                            ],
                            40,
                        );
                    }
                }
                if (layer === 1 || layer === 2) {
                    u.set([((phase * 2) & 4095) / 256, ((phase * 4) & 4095) / 256], 44);
                }
                inst.setDrawCount(6);
                if (layer) {
                    draws.push({ inst, distance: distance * distance });
                } else {
                    manager.submitRenderInst(inst);
                }
            }
        }
    }

    /**
     * Releases the GPU resources owned by this track pickups instance.
     * @param device Graphics device that allocated the resources.
     */
    public destroy(device: GfxDevice): void {
        for (const tex of this.textures.values()) {
            device.destroyTexture(tex.gfxTexture!);
        }
    }
}
