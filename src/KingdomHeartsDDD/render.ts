import { createBufferFromData } from "../gfx/helpers/BufferHelpers";
import { GfxBufferFrequencyHint, GfxBufferUsage, GfxFormat, GfxSampler, GfxVertexBufferFrequency } from "../gfx/platform/GfxPlatform";
import { GfxRenderCache } from "../gfx/render/GfxRenderCache";
import { DreamDropPMO, DreamDropPMP } from "./bin";
import { DreamDropRoomConfig } from "./config/room";
import { DreamDropShader } from "./shader";
import { computeLuxShiftMatrix, LuxMaterialInstance, LuxModel, LuxModelInfo, LuxModelRenderer, LuxOLOInstance, LuxPMP, LuxPVD, LuxRoomObjects, LuxRoomRenderer, LuxShape, LuxShapeAttribute, LuxShapeRenderer, LuxSkeletalAnimation, LuxTexture, LuxTXA } from "./lux";
import { DREAMDROP_HIDDEN_ROOM_PARTS, DREAMDROP_SKYBOX_CENTER } from "./config/data";
import { mat4, vec3 } from "gl-matrix";
import { AABB } from "../Geometry";

export class DreamDropRoomRenderer extends LuxRoomRenderer {
    constructor(cache: GfxRenderCache, pmp: DreamDropPMP, textures: LuxTexture[], objects: LuxRoomObjects, txas: LuxTXA[], pvd: LuxPVD, config: DreamDropRoomConfig | undefined) {
        super(cache, pmp, textures, objects, txas, pvd);
        if (config && config.defaultSets) {
            for (const set of config.defaultSets) {
                this.onSetChanged(set, true);
            }
        } else {
            this.onSetChanged(0, true);
        }
    }

    protected setRoomPart(cache: GfxRenderCache, pmp: LuxPMP, info: LuxModelInfo, i: number, textures: LuxTexture[], gfxSampler: GfxSampler): void {
        const model = info.pmo as DreamDropPMO;
        const materials = this.createMaterials(model, textures, gfxSampler);
        this.parts[i] = new ModelRenderer(cache, model.name, model, materials);
        const pos = DREAMDROP_SKYBOX_CENTER.includes(model.name) ? vec3.fromValues(0, 0, 0) : info.position;
        const shiftMatrix = computeLuxShiftMatrix(info.scale, info.rotation, pos);
        const bbox = this.parts[i].bbox.clone();
        bbox.transform(bbox, shiftMatrix);
        this.parts[i].instances = [{ shiftMatrix, setId: -1, bbox, mirrored: mat4.determinant(shiftMatrix) < 0 }];
    }

    protected setRoomObject(cache: GfxRenderCache, model: LuxModel, setId: number, instance: LuxOLOInstance, textures: LuxTexture[], gfxSampler: GfxSampler, animation?: LuxSkeletalAnimation): void {
        const index = this.objects.findIndex(r => r.name === instance.name);
        const modelInstance = { shiftMatrix: computeLuxShiftMatrix([1, 1, 1], instance.rotation, instance.position), setId, bbox: new AABB() };
        if (index > -1) {
            modelInstance.bbox.transform(this.objects[index].bbox, modelInstance.shiftMatrix);
            this.objects[index].instances.push(modelInstance);
        } else {
            const materials = this.createMaterials(model, textures, gfxSampler);
            const renderer = new ModelRenderer(cache, instance.name, model, materials, animation);
            if (instance.name.toLowerCase().startsWith("p_")) {
                // hide player spawn locations by default to sync with ui panel
                renderer.visible = false;
            }
            modelInstance.bbox.transform(renderer.bbox, modelInstance.shiftMatrix);
            renderer.instances = [modelInstance];
            this.objects.push(renderer);
        }
    }
}

class ModelRenderer extends LuxModelRenderer {
    constructor(cache: GfxRenderCache, name: string, model: LuxModel, materials: LuxMaterialInstance[], animation?: LuxSkeletalAnimation) {
        super(cache, name, model, materials, animation);
        this.setVisible(!DREAMDROP_HIDDEN_ROOM_PARTS.includes(this.name));
    }

    protected getShapeRenderer(cache: GfxRenderCache, model: LuxModel, shape: LuxShape, materials: LuxMaterialInstance[]): LuxShapeRenderer {
        return new ShapeRenderer(cache, shape, model.scale, materials[shape.textureIndex], this.isSkybox, this.isBackground, this.animation ? model.skeleton!.bones.length : 0);
    }
}

class ShapeRenderer extends LuxShapeRenderer {
    constructor(cache: GfxRenderCache, shape: LuxShape, scale: number, material: LuxMaterialInstance, isSkybox: boolean = false, isBackground: boolean = false, boneCount: number = 0) {
        super(cache, shape, scale, material, isSkybox, isBackground, boneCount);
    }

    protected setMegaStateFlags(shape: LuxShape): void {
        this.megaStateFlags.polygonOffset = (shape.attribute & (LuxShapeAttribute.DECAL | LuxShapeAttribute.BLEND_SEMITRANSPARENT | LuxShapeAttribute.BLEND_ADDITIVE)) !== 0;
    }

    protected setVertexBuffers(cache: GfxRenderCache, shape: LuxShape, scale: number): void {
        const inVertexAttributeDescriptors = [
            { location: DreamDropShader.a_Position, bufferIndex: DreamDropShader.a_Position, format: GfxFormat.F32_RGB, bufferByteOffset: 0 },
            { location: DreamDropShader.a_Color, bufferIndex: DreamDropShader.a_Color, format: GfxFormat.F32_RGBA, bufferByteOffset: 0 },
            { location: DreamDropShader.a_UV, bufferIndex: DreamDropShader.a_UV, format: GfxFormat.F32_RG, bufferByteOffset: 0 },
        ];
        const inVertexBufferDescriptors = [
            { byteStride: 12, frequency: GfxVertexBufferFrequency.PerVertex },
            { byteStride: 16, frequency: GfxVertexBufferFrequency.PerVertex },
            { byteStride: 8, frequency: GfxVertexBufferFrequency.PerVertex }
        ];
        this.vertexBufferDescriptors = [
            { buffer: createBufferFromData(cache.device, GfxBufferUsage.Vertex, GfxBufferFrequencyHint.Static, shape.vertices.map(v => v * scale).buffer), byteOffset: 0 },
            { buffer: createBufferFromData(cache.device, GfxBufferUsage.Vertex, GfxBufferFrequencyHint.Static, shape.colors.map(c => c / 255).buffer), byteOffset: 0 },
            { buffer: createBufferFromData(cache.device, GfxBufferUsage.Vertex, GfxBufferFrequencyHint.Static, shape.uvs.buffer), byteOffset: 0 }
        ];

        if (shape.weights.length > 0 && shape.joints.length > 0) {
            // a weight count of 4 is assumed (any less will just be zeroes and cancel out)
            inVertexAttributeDescriptors.push({ location: DreamDropShader.a_Weight, bufferIndex: DreamDropShader.a_Weight, format: GfxFormat.F32_RGBA, bufferByteOffset: 0 });
            inVertexAttributeDescriptors.push({ location: DreamDropShader.a_Joint, bufferIndex: DreamDropShader.a_Joint, format: GfxFormat.U8_RGBA, bufferByteOffset: 0 });
            inVertexBufferDescriptors.push({ byteStride: 16, frequency: GfxVertexBufferFrequency.PerVertex });
            inVertexBufferDescriptors.push({ byteStride: 4, frequency: GfxVertexBufferFrequency.PerVertex });
            this.vertexBufferDescriptors.push({ buffer: createBufferFromData(cache.device, GfxBufferUsage.Vertex, GfxBufferFrequencyHint.Static, shape.weights.buffer), byteOffset: 0 });
            this.vertexBufferDescriptors.push({ buffer: createBufferFromData(cache.device, GfxBufferUsage.Vertex, GfxBufferFrequencyHint.Static, new Uint8Array(shape.joints.map(j => shape.boneIndices[j])).buffer), byteOffset: 0 });
        }

        this.gfxInputLayout = cache.createInputLayout({
            vertexAttributeDescriptors: inVertexAttributeDescriptors,
            vertexBufferDescriptors: inVertexBufferDescriptors,
            indexBufferFormat: GfxFormat.U32_R
        });
    }

    protected setShader(cache: GfxRenderCache, boneCount: number, weightCount: number, doRigidSkinning: boolean): void {
        this.gfxProgram = cache.createProgram(new DreamDropShader(this.vertexBufferDescriptors.length, boneCount, this.isSkybox || this.isBackground, 4, doRigidSkinning, this.doBlendTXA));
    }
}
