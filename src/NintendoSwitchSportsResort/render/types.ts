import type { Material, Object3D, Texture } from './gfx/model.js';

import type { Params, Placement } from '../data.js';

export type { Params, Placement, Course } from '../data.js';
export type Progress = (progress: number) => void;
export type FetchAsset = (path: string, optional?: boolean) => Promise<ArrayBuffer>;

export interface Disposable {
    dispose(): void;
}

export type Own = <T extends Disposable>(resource: T) => T;
export type Release = (resource: Disposable) => void;
export type ReadAsset = (path: string, type?: 'json' | 'arrayBuffer' | 'gzipJson') => Promise<any>;
export type ModelBatch = [string, Placement[], Object3D, Params?];
export type Period = 'day' | 'evening' | 'night';

export interface Shader {
    uniforms: Record<string, { value: any }>;
    vertexShader: string;
    fragmentShader: string;
    defines?: Params;
}

export type TextureLookup = (name: string, slot?: string) => Texture;
export type MarkTextures = (names: string[], distance: number, projectedPixels?: number, focus?: number) => void;
export type LightActor = (material: Material, binding: Params) => void;
export type AddModel = (batch: ModelBatch, packed?: Params) => Promise<void>;
