import { mat4 } from 'gl-matrix';
import type { Rpk } from './rpk.js';
import { nameHash } from './namehash.js';
import { particleRenderState, type ParticleRenderState } from './particles.js';

/** Fields shared by every {@link AmbientEffect}. */
interface EffectPlacement {
    /** Name of the entity asset that places the effect. */
    name: string;
    /** The `EL_*` effect resource that the entity's `LefName` field points to. */
    resource: Uint8Array;
    /** World transform, built from the entity's 4x3 matrix at 0x20 (translation from row 3). */
    transform: mat4;
    /** The entity's `StartOn` field. `true` if the field is missing. */
    startOn: boolean;
}

/** A particle system or post-process effect placed in the room. */
export type AmbientEffect = EffectPlacement &
    (
        | {
              /** Particle system. */
              kind: 'particles';
              /** Emitter descriptors, in file order. */
              emitters: {
                  /** `SHAPE` enum from the emitter record at 0x2c. */
                  shape: number;
                  /** Emitter name. */
                  name: string;
                  /** Name of the particle texture. */
                  texture: string;
                  pauseTime: number;
                  pauseTimeVariance: number;
                  repeatTime: number;
                  repeatTimeVariance: number;
                  emitterLife: number;
                  emitterLifeVariance: number;
                  emitterLifeInfinite: boolean;
                  emitterFlags: number;
                  renderGroup: number;
                  /** The raw 0x590-byte emitter descriptor. */
                  record: Uint8Array;
                  /** Fields in the linked particle descriptor. */
                  descriptor: {
                      position: [number, number, number];
                      positionVariance: [number, number, number];
                      velocity: [number, number, number];
                      velocityVariance: [number, number, number];
                      acceleration: [number, number, number];
                      accelerationVariance: [number, number, number];
                      offsetRotation: [number, number, number];
                      offsetRotationVariance: [number, number, number];
                      offsetRotationVelocity: [number, number, number];
                      offsetRotationVelocityVariance: [number, number, number];
                      offsetRotationAcceleration: [number, number, number];
                      offsetRotationAccelerationVariance: [number, number, number];
                      rotation: [number, number, number];
                      rotationVariance: [number, number, number];
                      rotationVelocity: [number, number, number];
                      rotationVelocityVariance: [number, number, number];
                      rotationAcceleration: [number, number, number];
                      rotationAccelerationVariance: [number, number, number];
                      pivot: [number, number, number];
                      endOnAlphaFade: number;
                      endOnScale: number;
                      endOnStartAngle: number;
                      endOnEndAngle: number;
                      size: [number, number, number];
                      sizeVariance: [number, number, number];
                      sizeVelocity: [number, number, number];
                      sizeVelocityVariance: [number, number, number];
                      sizeAcceleration: [number, number, number];
                      sizeAccelerationVariance: [number, number, number];
                      colors: [number, number, number, number];
                      colorTimes: [number, number, number, number];
                      rgbaMode: number;
                      rgbaBase: number;
                      rgbaAdd: number;
                      rgbaMultiply: number;
                      rgbaVariance: [number, number, number, number];
                      alphaFadeIn: number;
                      alphaFadeOut: number;
                      emissionRate: number;
                      emissionRateVariance: number;
                      emissionCountClamp: number;
                      emissionClampVariance: number;
                      life: number;
                      lifeVariance: number;
                      scale: number;
                      timeScale: number;
                      timeScaleVariance: number;
                      flags: number;
                  };
                  material: {
                      flags: number;
                      blendMode: number;
                      alphaTestMode: number;
                      alphaTestValue: number;
                      zTestMode: number;
                      framesX: number;
                      framesY: number;
                      fps: number;
                      frameStart: number;
                      frameRange: number;
                      frameCount: number;
                      flipU: number;
                      flipV: number;
                  };
                  renderState: ParticleRenderState;
              }[];
          }
        | {
              /** Lion PostPro effect. */
              kind: 'postProcess';
              /** The effect's two BLOOM descriptors, in resource order. */
              descriptors: PostProDescriptor[];
          }
    );

/** One BLOOM descriptor of a Lion PostPro effect. */
export interface PostProDescriptor {
    /**
     * The four downsample stages, largest first. Each has the source UV rectangle (u0 to u1,
     * v0 to v1) that the stage samples and its packed vertex color (red in the low byte, alpha
     * doubled on use).
     */
    corners: { u0: number; u1: number; v0: number; v1: number; rgba: number }[];
    /** Luminance threshold from 0 to 1. Brightness below it is masked out before blurring. */
    luminance: number;
}

function parsePostPro(resource: Uint8Array): PostProDescriptor[] {
    if (resource.length < 0x44) {
        throw new Error('Monopoly2008: truncated PostPro effect');
    }
    const data = new DataView(resource.buffer, resource.byteOffset, resource.byteLength);
    const root = 0x30;
    const objectOffset = data.getUint32(root + 0x10, false);
    if (!objectOffset) {
        throw new Error('Monopoly2008: missing PostPro effect object');
    }
    const object = root + objectOffset;
    if (object + 0x38 > resource.length) {
        throw new Error('Monopoly2008: invalid PostPro effect object');
    }
    return [0x30, 0x34].map((offset) => {
        const descriptorOffset = data.getUint32(object + offset, false);
        if (!descriptorOffset) {
            throw new Error('Monopoly2008: missing PostPro descriptor');
        }
        const at = object + descriptorOffset;
        if (at + 0x60 > resource.length) {
            throw new Error('Monopoly2008: invalid PostPro descriptor');
        }
        const corners = Array.from({ length: 4 }, (_, i) => {
            const field = at + 4 + i * 0x14;
            return {
                u0: data.getFloat32(field, false),
                u1: data.getFloat32(field + 4, false),
                v0: data.getFloat32(field + 8, false),
                v1: data.getFloat32(field + 12, false),
                rgba: data.getUint32(field + 16, false),
            };
        });
        const luminance = data.getFloat32(at + 0x54, false);
        if (
            !Number.isFinite(luminance) ||
            corners.some(
                (corner) => ![corner.u0, corner.u1, corner.v0, corner.v1].every(Number.isFinite),
            )
        ) {
            throw new Error('Monopoly2008: nonfinite PostPro descriptor');
        }
        return { corners, luminance };
    });
}

function parseEmitters(
    resource: Uint8Array,
): Extract<AmbientEffect, { kind: 'particles' }>['emitters'] {
    const data = new DataView(resource.buffer, resource.byteOffset, resource.byteLength);
    const string = (offset: number): string => {
        if (offset < 0 || offset >= resource.length) {
            throw new Error('Monopoly2008: effect string outside resource');
        }
        const end = resource.indexOf(0, offset);
        if (end <= offset) {
            throw new Error('Monopoly2008: invalid effect string');
        }
        return String.fromCharCode(...resource.subarray(offset, end));
    };
    const emitters: Extract<AmbientEffect, { kind: 'particles' }>['emitters'] = [];
    for (let at = 0x40; at + 0x590 <= resource.length; ) {
        if (
            data.getUint32(at + 0x38, false) !== 0x60 ||
            data.getUint32(at + 0x40, false) !== 0x60000000 ||
            data.getUint32(at + 0x44, false) !== 0x4f0
        ) {
            throw new Error('Monopoly2008: invalid effect descriptor');
        }
        const descriptor = at + data.getUint32(at + 0x38, false);
        const float = (offset: number) => data.getFloat32(descriptor + offset, false);
        const vector = (offset: number): [number, number, number] => [
            float(offset),
            float(offset + 4),
            float(offset + 8),
        ];
        const fields = {
            position: vector(0x100),
            positionVariance: vector(0x110),
            velocity: vector(0x190),
            velocityVariance: vector(0x1a0),
            acceleration: vector(0),
            accelerationVariance: vector(0x10),
            offsetRotation: vector(0x30),
            offsetRotationVariance: vector(0x40),
            offsetRotationVelocity: vector(0x50),
            offsetRotationVelocityVariance: vector(0x60),
            offsetRotationAcceleration: vector(0x70),
            offsetRotationAccelerationVariance: vector(0x80),
            rotation: vector(0x90),
            rotationVariance: vector(0xa0),
            rotationVelocity: vector(0xb0),
            rotationVelocityVariance: vector(0xc0),
            rotationAcceleration: vector(0xd0),
            rotationAccelerationVariance: vector(0xe0),
            pivot: [float(0xf0), float(0xf4), float(0xf8)] as [number, number, number],
            endOnAlphaFade: float(0x468),
            endOnScale: float(0x46c),
            endOnStartAngle: float(0x470),
            endOnEndAngle: float(0x474),
            size: vector(0x130),
            sizeVariance: vector(0x140),
            sizeVelocity: vector(0x150),
            sizeVelocityVariance: vector(0x160),
            sizeAcceleration: vector(0x170),
            sizeAccelerationVariance: vector(0x180),
            colors: [0x220, 0x224, 0x228, 0x22c].map((offset) =>
                data.getUint32(descriptor + offset, false),
            ) as [number, number, number, number],
            colorTimes: [0x230, 0x234, 0x238, 0x23c].map(float) as [number, number, number, number],
            rgbaMode: data.getUint32(descriptor + 0x264, false),
            rgbaBase: data.getUint32(descriptor + 0x210, false),
            rgbaAdd: data.getUint32(descriptor + 0x218, false),
            rgbaMultiply: data.getUint32(descriptor + 0x21c, false),
            rgbaVariance: [0, 4, 8, 12].map((offset) =>
                data.getFloat32(descriptor + 0x1b0 + offset, true),
            ) as [number, number, number, number],
            alphaFadeIn: float(0x278),
            alphaFadeOut: float(0x27c),
            emissionRate: float(0x2a8),
            emissionRateVariance: float(0x2ac),
            emissionCountClamp: data.getUint32(descriptor + 0x2c0, false),
            emissionClampVariance: data.getUint32(descriptor + 0x464, false),
            life: float(0x2b0),
            lifeVariance: float(0x2b4),
            scale: float(0x2bc),
            timeScale: float(0x478),
            timeScaleVariance: float(0x47c),
            flags: data.getUint32(descriptor + 0x2c4, false),
        };
        if (
            !Object.values(fields).flat().every(Number.isFinite) ||
            fields.emissionRate < 0 ||
            fields.life < 0
        ) {
            throw new Error('Monopoly2008: invalid particle descriptor fields');
        }
        const materialAt = at + data.getUint32(at + 0x44, false);
        const material = {
            flags: data.getUint32(materialAt + 0x1c, false),
            blendMode: data.getUint8(materialAt + 0x33),
            alphaTestMode: data.getUint8(materialAt + 0x34),
            alphaTestValue: data.getUint8(materialAt + 0x35),
            zTestMode: data.getUint8(materialAt + 0x36),
            framesX: data.getUint8(materialAt + 0x30),
            framesY: data.getUint8(materialAt + 0x31),
            fps: data.getUint8(materialAt + 0x32),
            frameStart: data.getInt32(materialAt + 0x24, false),
            frameRange: data.getInt32(materialAt + 0x28, false),
            frameCount: data.getUint8(materialAt + 0x2c),
            flipU: data.getUint8(materialAt + 0x38),
            flipV: data.getUint8(materialAt + 0x39),
        };
        if (
            material.blendMode > 0x19 ||
            material.alphaTestMode > 7 ||
            material.zTestMode > 5 ||
            !material.framesX ||
            !material.framesY ||
            (material.flags & 1 &&
                (!material.frameCount ||
                    material.frameCount > material.framesX * material.framesY)) ||
            material.frameRange < 0 ||
            material.flipU > 2 ||
            material.flipV > 2
        ) {
            throw new Error('Monopoly2008: invalid particle material');
        }
        const timing = {
            pauseTime: data.getFloat32(at + 4, false),
            pauseTimeVariance: data.getFloat32(at + 8, false),
            repeatTime: data.getFloat32(at + 12, false),
            repeatTimeVariance: data.getFloat32(at + 16, false),
            emitterLife: data.getFloat32(at + 20, false),
            emitterLifeVariance: data.getFloat32(at + 24, false),
            emitterLifeInfinite: data.getUint32(at + 28, false) !== 0,
            emitterFlags: data.getUint32(at + 32, false),
            renderGroup: data.getUint32(at + 40, false),
        };
        if (
            ![
                timing.pauseTime,
                timing.pauseTimeVariance,
                timing.repeatTime,
                timing.repeatTimeVariance,
                timing.emitterLife,
                timing.emitterLifeVariance,
            ].every((value) => Number.isFinite(value) && value >= 0)
        ) {
            throw new Error('Monopoly2008: invalid particle emitter timing');
        }
        emitters.push({
            shape: data.getUint32(at + 0x2c, false),
            name: string(at + data.getUint32(at + 0x48, false)),
            texture: string(at + 0x4f0 + data.getUint32(at + 0x500, false)),
            ...timing,
            record: resource.subarray(at, at + 0x590),
            descriptor: fields,
            material,
            renderState: particleRenderState(material),
        });
        const next = data.getUint32(at + 0x58, false);
        if (!next) {
            return emitters;
        }
        if (next !== 0x590) {
            throw new Error('Monopoly2008: invalid effect descriptor link');
        }
        at += next;
    }
    throw new Error('Monopoly2008: missing effect descriptor');
}

/**
 * Find every effect entity in a pack and resolve its effect resource.
 *
 * An effect entity is a `0x66600001` asset whose `LefName` field identifies an `EL_*`
 * asset. Entities without a `LefName` field, or whose resource is not in the pack, are
 * skipped.
 *
 * @param rpk Parsed pack to scan.
 * @returns The effects, in asset order.
 * @throws {Error} If a resource has a bad header or an unsupported type, a transform
 *     is not finite, or an emitter descriptor is invalid.
 */
export function parseAmbientEffects(rpk: Rpk): AmbientEffect[] {
    const resources = new Map(
        rpk.assets
            .filter((asset) => asset.name.startsWith('EL_'))
            .map((asset) => [
                asset.nameHash,
                rpk.buf.subarray(asset.offset, asset.offset + asset.size),
            ]),
    );
    const effects: AmbientEffect[] = [];
    for (const asset of rpk.assets) {
        const raw = rpk.buf.subarray(asset.offset, asset.offset + asset.size);
        if (raw.length < 0x80) {
            continue;
        }
        const data = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        if (data.getUint32(0, false) !== 0x66600001) {
            continue;
        }
        const fieldsEnd = data.getUint32(0x18, false);
        if (fieldsEnd < 0x60 || fieldsEnd > raw.length) {
            continue;
        }
        let resource: Uint8Array | undefined;
        let startOn = true;
        for (let offset = 0x60; offset + 12 <= fieldsEnd; offset += 4) {
            const field = data.getUint32(offset, false);
            if (field === nameHash('LefName') && data.getUint32(offset + 4, false) === 0x10) {
                resource = resources.get(data.getUint32(offset + 8, false));
            }
            if (field === nameHash('StartOn') && data.getUint32(offset + 4, false) === 4) {
                startOn = data.getUint32(offset + 8, false) !== 0;
            }
        }
        if (!resource) {
            continue;
        }
        if (
            resource.length < 0x3c ||
            new DataView(resource.buffer, resource.byteOffset, resource.byteLength).getUint32(
                0,
                false,
            ) !== 0x0001000f
        ) {
            throw new Error(`Monopoly2008: invalid effect resource for ${asset.name}`);
        }
        const f = (row: number, column: number) =>
            data.getFloat32(0x20 + row * 0x10 + column * 4, false);
        const transform = mat4.fromValues(
            f(0, 0),
            f(1, 0),
            f(2, 0),
            0,
            f(0, 1),
            f(1, 1),
            f(2, 1),
            0,
            f(0, 2),
            f(1, 2),
            f(2, 2),
            0,
            f(3, 0),
            f(3, 1),
            f(3, 2),
            1,
        );
        if (!Array.from(transform).every(Number.isFinite)) {
            throw new Error(`Monopoly2008: invalid effect transform ${asset.name}`);
        }
        const resourceData = new DataView(
            resource.buffer,
            resource.byteOffset,
            resource.byteLength,
        );
        const placement = { name: asset.name, resource, transform, startOn };
        if (
            resourceData.getUint32(0x34, false) === 0x10 &&
            resourceData.getUint32(0x38, false) === 0
        ) {
            effects.push({ ...placement, kind: 'particles', emitters: parseEmitters(resource) });
        } else if (
            resourceData.getUint32(0x34, false) === 0 &&
            resourceData.getUint32(0x38, false) === 1
        ) {
            effects.push({
                ...placement,
                kind: 'postProcess',
                descriptors: parsePostPro(resource),
            });
        } else {
            throw new Error(`Monopoly2008: unsupported effect resource for ${asset.name}`);
        }
    }
    return effects;
}
