import { Color, Matrix3, Vector2, Vector4 } from './math.js';
import type { Params, Shader } from '../types.js';
import type { ResortRenderer } from './device.js';

export const FrontSide = 0,
    BackSide = 1,
    DoubleSide = 2;
export const NoBlending = 0,
    NormalBlending = 1,
    AdditiveBlending = 2,
    CustomBlending = 3;
export const ZeroFactor = 0,
    OneFactor = 1,
    SrcAlphaFactor = 2,
    OneMinusSrcAlphaFactor = 3,
    SrcColorFactor = 4;
export const AddEquation = 0,
    SubtractEquation = 1,
    ReverseSubtractEquation = 2;
export const AlwaysDepth = 'always',
    NeverDepth = 'never',
    LessEqualDepth = 'lequal';
export const RepeatWrapping = 'repeat',
    MirroredRepeatWrapping = 'mirror',
    ClampToEdgeWrapping = 'clamp';
export const LinearFilter = 'linear',
    NearestFilter = 'nearest',
    LinearMipmapLinearFilter = 'linear-linear',
    LinearMipmapNearestFilter = 'linear-nearest',
    NearestMipmapLinearFilter = 'nearest-linear',
    NearestMipmapNearestFilter = 'nearest-nearest';
export const NoColorSpace = 'linear',
    SRGBColorSpace = 'srgb';
export const RedFormat = 'R',
    RedIntegerFormat = 'R_UINT',
    RGFormat = 'RG',
    RGBFormat = 'RGB',
    RGBAFormat = 'RGBA',
    RGBA_BPTC_Format = 'BC7',
    RGB_BPTC_UNSIGNED_Format = 'BC6',
    RGBA_S3TC_DXT1_Format = 'BC1',
    RGBA_S3TC_DXT5_Format = 'BC3';
export const UnsignedByteType = 'U8',
    UnsignedShortType = 'U16',
    UnsignedIntType = 'U32',
    HalfFloatType = 'F16',
    FloatType = 'F32';
export const EquirectangularReflectionMapping = 'panorama',
    RGBADepthPacking = 'rgba';

export class Source {
    data: any;

    constructor(data: any = null) {
        this.data = data;
    }
}

export class Texture {
    source: Source;
    release?: () => void;
    isDataTexture?: boolean;
    isData3DTexture?: boolean;
    isDepthTexture?: boolean;
    isCompressedTexture?: boolean;
    isVideoTexture?: boolean;
    isCubeTexture?: boolean;
    isDataArrayTexture?: boolean;
    isRenderTargetTexture?: boolean;
    mapping?: string;
    unpackAlignment?: number;
    internalFormat?: string;

    isTexture = true;
    userData: Params = {};
    version = 0;
    mipmaps: Params[] = [];
    wrapS = ClampToEdgeWrapping;
    wrapT = ClampToEdgeWrapping;
    wrapR = ClampToEdgeWrapping;
    magFilter = LinearFilter;
    minFilter = LinearMipmapLinearFilter;
    generateMipmaps = true;
    flipY = true;
    type = UnsignedByteType;
    format = RGBAFormat;
    colorSpace = NoColorSpace;
    anisotropy = 1;
    matrix = new Matrix3();
    offset = new Vector2();
    repeat = new Vector2(1, 1);
    channel = 0;
    constructor(image: any = null) {
        this.source = new Source(image);
    }
    get image() {
        return this.source.data;
    }
    set image(image: any) {
        this.source.data = image;
    }
    set needsUpdate(value: boolean) {
        if (value) this.version++;
    }
    clone() {
        const copy = Object.assign(new (this.constructor as new () => this)(), this);
        copy.userData = { ...this.userData };
        copy.release = undefined;
        copy.mipmaps = this.mipmaps.slice();
        copy.offset = this.offset.clone();
        copy.repeat = this.repeat.clone();
        copy.matrix = this.matrix.clone();
        return copy;
    }
    dispose() {
        this.release?.();
    }
}

export class DataTexture extends Texture {
    override isDataTexture = true;
    override flipY = false;
    override generateMipmaps = false;
    override magFilter = NearestFilter;
    override minFilter = NearestFilter;
    constructor(data: any = null, width = 1, height = 1, format: string = RGBAFormat, type: string = UnsignedByteType) {
        super({ data, width, height });
        Object.assign(this, { format, type });
    }
}

export class Data3DTexture extends DataTexture {
    override isData3DTexture = true;
    constructor(data: any, w: number, h: number, depth: number) {
        super(data, w, h);
        this.image.depth = depth;
    }
}

export class DepthTexture extends Texture {
    override isDepthTexture = true;
    override flipY = false;
    override generateMipmaps = false;
    override magFilter = NearestFilter;
    override minFilter = NearestFilter;
    constructor(width: number, height: number, type: string = UnsignedIntType) {
        super({ width, height });
        this.type = type;
    }
}

export class CompressedTexture extends Texture {
    override isCompressedTexture = true;
    override flipY = false;
    override generateMipmaps = false;
    constructor(mipmaps: Params[] = [], width = 1, height = 1, format?: string) {
        super({ width, height });
        Object.assign(this, { format, mipmaps });
    }
}

export class CubeTexture extends Texture {
    override isCubeTexture = true;
    override flipY = false;
}

export class VideoTexture extends Texture {
    override isVideoTexture = true;
    override generateMipmaps = false;
    override minFilter = LinearFilter;
}

export class CanvasTexture extends Texture {}

export class RenderTarget {
    width: number;
    height: number;
    depth: number;
    texture: Texture;
    viewport: Vector4;
    scissor: Vector4;
    depthBuffer: boolean;
    depthTexture?: DepthTexture;
    samples: number;
    release?: () => void;

    constructor(width: number, height: number, options: Params = {}, depth = 1) {
        this.width = width;
        this.height = height;
        this.depth = depth;
        this.texture = Object.assign(
            new Texture({ width, height, depth }),
            {
                flipY: false,
                isRenderTargetTexture: true,
                generateMipmaps: false,
                minFilter: LinearFilter,
            },
            options
        );
        this.viewport = new Vector4(0, 0, width, height);
        this.scissor = this.viewport.clone();
        this.depthBuffer = options.depthBuffer !== false;
        this.depthTexture = options.depthTexture;
        this.samples = options.samples ?? 0;
    }
    clone() {
        const target = new RenderTarget(this.width, this.height, { depthBuffer: this.depthBuffer });
        target.texture = this.texture.clone();
        target.texture.source = new Source({ ...this.texture.image });
        target.samples = this.samples;
        return target;
    }
    setSize(width: number, height: number, depth = this.depth) {
        if (width === this.width && height === this.height && depth === this.depth) return;
        this.dispose();
        Object.assign(this, { width, height, depth });
        this.texture.image = { width, height, depth };
        if (this.depthTexture) this.depthTexture.image = { width, height };
        this.viewport.set(0, 0, width, height);
        this.scissor.copy(this.viewport);
    }
    dispose() {
        this.release?.();
        this.texture.dispose();
        this.depthTexture?.dispose();
    }
}

export class ArrayTarget extends RenderTarget {
    constructor(w: number, h: number, depth: number, options: Params) {
        super(w, h, options, depth);
        this.texture.isDataArrayTexture = true;
    }
}

export class CubeTarget extends RenderTarget {
    constructor(size: number, options: Params) {
        super(size, size, options, 6);
        this.texture.isCubeTexture = true;
    }
}

let serial = 0;

export class Material {
    color: Color;
    emissive: Color;
    emissiveIntensity: number;
    normalScale: Vector2;
    roughness: number;
    metalness: number;
    forceSinglePass?: boolean;
    envMapIntensity?: number;
    flatShading?: boolean;
    blendEquation: number;
    blendEquationAlpha: number;
    blendSrc: number;
    blendDst: number;
    blendSrcAlpha: number;
    blendDstAlpha: number;
    premultipliedAlpha?: boolean;
    metalnessMap?: Texture | null;
    roughnessMap?: Texture | null;
    envMap?: Texture | null;
    release?: () => void;
    map?: Texture | null;
    normalMap?: Texture | null;
    alphaMap?: Texture | null;
    emissiveMap?: Texture | null;
    uniforms: Shader['uniforms'];
    vertexShader: string;
    fragmentShader: string;
    isMeshBasicMaterial?: boolean;
    isMeshStandardMaterial?: boolean;
    isMeshDepthMaterial?: boolean;
    isShaderMaterial?: boolean;
    vertexColors?: boolean;
    polygonOffset?: boolean;
    polygonOffsetFactor?: number;
    polygonOffsetUnits?: number;

    isMaterial = true;
    id = ++serial;
    visible = true;
    name = '';
    userData: Params = {};
    side = FrontSide;
    transparent = false;
    opacity = 1;
    alphaTest = 0;
    depthTest = true;
    depthWrite = true;
    depthFunc = LessEqualDepth;
    colorWrite = true;
    blending = NormalBlending;
    wireframe = false;
    fog = true;
    defines: Params = {};
    version = 0;
    set needsUpdate(value: boolean) {
        if (value) this.version++;
    }
    constructor(options: Params = {}) {
        Object.assign(this, options);
        this.color = new Color(options.color ?? 0xffffff);
        this.emissive = new Color(options.emissive ?? 0);
        this.emissiveIntensity ??= 1;
        this.normalScale ??= new Vector2(1, 1);
        this.roughness ??= 1;
        this.metalness ??= 0;
    }
    onBeforeCompile(_shader: Shader, _renderer?: ResortRenderer) {}
    customProgramCacheKey() {
        return '';
    }
    clone() {
        const m = Object.assign(new (this.constructor as new () => this)(), this);
        m.id = ++serial;
        m.userData = { ...this.userData };
        m.color = this.color.clone();
        m.emissive = this.emissive.clone();
        return m;
    }
    dispose() {
        this.release?.();
    }
}

export class MeshBasicMaterial extends Material {
    override isMeshBasicMaterial = true;
}

export class MeshStandardMaterial extends Material {
    override isMeshStandardMaterial = true;
}

export class MeshDepthMaterial extends Material {
    override isMeshDepthMaterial = true;
}

export class ShaderMaterial extends Material {
    override isShaderMaterial = true;
    defaultAttributeValues: Record<string, number[]> = {};
    constructor(options: Params) {
        super({ fog: false, uniforms: {}, ...options });
    }
}
