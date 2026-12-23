import { Box3, Color, Euler, MathUtils, Matrix4, Quaternion, Ray, Sphere, Vector2, Vector3, mat4 } from './math.js';
import { DataTexture, FloatType, MeshBasicMaterial, RGBAFormat, ShaderMaterial } from './surfaces.js';
import type { Material, RenderTarget, Texture } from './surfaces.js';
import type { Params } from '../types.js';
import type { ResortRenderer } from './device.js';
import { BufferGeometry, InstancedBufferAttribute, PlaneGeometry } from './geometry.js';

export * from './math.js';
export * from './geometry.js';
export * from './surfaces.js';

let serial = 0;

class Layers {
    mask = 1;
    set(n: number) {
        this.mask = 1 << n;
    }
    enable(n: number) {
        this.mask |= 1 << n;
    }
}

const lookMatrix = new Matrix4(),
    scale = new Vector3(),
    position = new Vector3();

export class Object3D {
    release?: () => void;
    castShadow = false;
    receiveShadow = false;
    isMesh?: boolean;
    isCamera?: boolean;
    isGroup?: boolean;
    isBone?: boolean;
    isScene?: boolean;
    isDirectionalLight?: boolean;
    isHemisphereLight?: boolean;

    static DEFAULT_UP = new Vector3(0, 1, 0);
    id = ++serial;
    visible = true;
    name = '';
    userData: Params = {};
    layers = new Layers();
    renderOrder = 0;
    frustumCulled = true;
    matrixAutoUpdate = true;
    matrixWorldAutoUpdate = true;
    matrixWorldNeedsUpdate = true;
    matrix = new Matrix4();
    matrixWorld = new Matrix4();
    position = new Vector3();
    scale = new Vector3(1, 1, 1);
    quaternion = new Quaternion();
    rotation = new Euler();
    up = new Vector3(0, 1, 0);
    parent: Object3D | null = null;
    children: Object3D[] = [];
    constructor() {
        this.rotation.change = () => this.quaternion.setFromEuler(this.rotation);
    }
    clone(): Object3D {
        const copy =
            this instanceof Mesh
                ? new Mesh(this.geometry, this.material)
                : new (this.constructor as new () => Object3D)();
        copy.name = this.name;
        copy.visible = this.visible;
        copy.matrixAutoUpdate = this.matrixAutoUpdate;
        copy.matrixWorldAutoUpdate = this.matrixWorldAutoUpdate;
        copy.renderOrder = this.renderOrder;
        copy.castShadow = this.castShadow;
        copy.receiveShadow = this.receiveShadow;
        copy.frustumCulled = this.frustumCulled;
        copy.layers.mask = this.layers.mask;
        copy.matrix.copy(this.matrix);
        copy.matrixWorld.copy(this.matrixWorld);
        copy.position.copy(this.position);
        copy.scale.copy(this.scale);
        copy.quaternion.copy(this.quaternion);
        for (const child of this.children) copy.add(child.clone());
        return copy;
    }
    add(...nodes: Object3D[]) {
        for (const node of nodes) {
            if (node.parent === this) continue;
            node.removeFromParent();
            node.parent = this;
            this.children.push(node);
        }
        return this;
    }
    remove(...nodes: Object3D[]) {
        for (const node of nodes) {
            const i = this.children.indexOf(node);
            if (i < 0) continue;
            this.children.splice(i, 1);
            node.parent = null;
        }
        return this;
    }
    removeFromParent() {
        this.parent?.remove(this);
        return this;
    }
    traverse(fn: (node: Object3D) => void) {
        fn(this);
        for (const n of this.children) n.traverse(fn);
    }
    getObjectByName(name: string): Object3D | undefined {
        if (name === this.name) return this;
        for (const n of this.children) {
            const found = n.getObjectByName(name);
            if (found) return found;
        }
        return undefined;
    }
    lookAt(x: Vector3 | number, y = 0, z = 0) {
        const p = typeof x === 'number' ? [x, y, z] : x;
        if (this instanceof Camera) lookMatrix.lookAt(this.position, p, this.up);
        else lookMatrix.lookAt(p, this.position, this.up);
        lookMatrix.decompose(position, this.quaternion, scale);
    }
    applyMatrix4(m: Matrix4) {
        if (this.matrixAutoUpdate) this.updateMatrix();
        this.matrix.premultiply(m).decompose(this.position, this.quaternion, this.scale);
    }
    updateMatrix() {
        this.matrix.compose(this.position, this.quaternion, this.scale);
        this.matrixWorldNeedsUpdate = true;
    }
    syncWorld() {
        if (this.parent) this.matrixWorld.multiplyMatrices(this.parent.matrixWorld, this.matrix);
        else this.matrixWorld.copy(this.matrix);
        if (this instanceof Camera) this.matrixWorldInverse.copy(this.matrixWorld).invert();
        if (this instanceof SkinnedMesh)
            this.bindMatrixInverse
                .copy(this.bindMode === DetachedBindMode ? this.bindMatrix : this.matrixWorld)
                .invert();
        this.matrixWorldNeedsUpdate = false;
    }
    updateMatrixWorld(force = false, visibleOnly = false) {
        if (this.matrixAutoUpdate) this.updateMatrix();
        if (this.matrixWorldNeedsUpdate || force) {
            if (this.matrixWorldAutoUpdate) this.syncWorld();
            force = true;
        }
        for (const child of this.children) {
            if (visibleOnly && !child.visible) {
                if (force) child.matrixWorldNeedsUpdate = true;
            } else child.updateMatrixWorld(force, visibleOnly);
        }
    }
    updateWorldMatrix(parents: boolean, children: boolean) {
        if (parents) this.parent?.updateWorldMatrix(true, false);
        if (this.matrixAutoUpdate) this.updateMatrix();
        if (this.matrixWorldAutoUpdate) this.syncWorld();
        if (children) for (const child of this.children) child.updateWorldMatrix(false, true);
    }
    getWorldPosition(out: Vector3) {
        this.updateWorldMatrix(true, false);
        return out.setFromMatrixPosition(this.matrixWorld);
    }
    getWorldDirection(out: Vector3) {
        this.updateWorldMatrix(true, false);
        return out
            .setFromMatrixColumn(this.matrixWorld, 2)
            .normalize()
            .multiplyScalar(this instanceof Camera ? -1 : 1);
    }
    worldToLocal(p: Vector3) {
        this.updateWorldMatrix(true, false);
        return p.applyMatrix4(lookMatrix.copy(this.matrixWorld).invert());
    }
    dispose() {
        this.release?.();
    }
}

export class Group extends Object3D {
    override isGroup = true;
}

export class Scene extends Object3D {
    background: Texture | null = null;

    override isScene = true;
    fog: Fog | null = null;
    overrideMaterial: Material | null = null;
}

export class Bone extends Object3D {
    override isBone = true;
}

export class Camera extends Object3D {
    near: number;
    far: number;
    isOrthographicCamera?: boolean;
    isPerspectiveCamera?: boolean;

    override isCamera = true;
    projectionMatrix = new Matrix4();
    projectionMatrixInverse = new Matrix4();
    matrixWorldInverse = new Matrix4();
}

export class PerspectiveCamera extends Camera {
    fov: number;
    aspect: number;

    override isPerspectiveCamera = true;
    constructor(fov = 50, aspect = 1, near = 0.1, far = 2000) {
        super();
        Object.assign(this, { fov, aspect, near, far });
        this.updateProjectionMatrix();
    }
    updateProjectionMatrix() {
        mat4.perspective(
            this.projectionMatrix.elements,
            MathUtils.degToRad(this.fov),
            this.aspect,
            this.near,
            this.far
        );
        this.projectionMatrixInverse.copy(this.projectionMatrix).invert();
    }
}

export class OrthographicCamera extends Camera {
    left: number;
    right: number;
    top: number;
    bottom: number;

    override isOrthographicCamera = true;
    constructor(left = -1, right = 1, top = 1, bottom = -1, near = 0.1, far = 2000) {
        super();
        Object.assign(this, { left, right, top, bottom, near, far });
        this.updateProjectionMatrix();
    }
    updateProjectionMatrix() {
        this.projectionMatrix.makeOrthographic(this.left, this.right, this.top, this.bottom, this.near, this.far);
        this.projectionMatrixInverse.copy(this.projectionMatrix).invert();
    }
}

export class Fog {
    density?: number;
    color: Color;
    near: number;
    far: number;

    constructor(color: number | string | Color, near = 1, far = 1000) {
        this.color = new Color(color);
        this.near = near;
        this.far = far;
    }
}

export class FogExp2 extends Fog {
    override density: number;

    constructor(color: number | string | Color, density = 0.00025) {
        super(color);
        this.density = density;
    }
}

const clipToUV = new Matrix4().makeScale(0.5, 0.5, 0.5).setPosition(0.5, 0.5, 0.5);

class Shadow {
    map?: RenderTarget | null;
    bias: number;
    normalBias: number;
    radius: number;

    camera = new OrthographicCamera();
    matrix = new Matrix4();
    mapSize = new Vector2(512, 512);
    autoUpdate = true;
    needsUpdate = true;
    updateMatrices(light: DirectionalLight) {
        const view = this.camera;
        view.position.copy(light.position);
        view.lookAt(light.target.position);
        view.updateMatrixWorld();
        this.matrix.multiplyMatrices(clipToUV, view.projectionMatrix).multiply(view.matrixWorldInverse);
    }
    dispose() {
        this.map?.dispose();
    }
}

export class DirectionalLight extends Object3D {
    color: Color;
    intensity: number;

    override isDirectionalLight = true;
    target = new Object3D();
    shadow = new Shadow();
    constructor(color: number | string | Color = 0xffffff, intensity = 1) {
        super();
        this.color = new Color(color);
        this.intensity = intensity;
    }
    override dispose() {
        this.shadow.dispose();
    }
}

export class HemisphereLight extends Object3D {
    color: Color;
    intensity: number;
    groundColor: Color;

    override isHemisphereLight = true;
    constructor(color: number | string | Color = 0xffffff, ground: number | string | Color = 0xffffff, intensity = 1) {
        super();
        this.color = new Color(color);
        this.groundColor = new Color(ground);
        this.intensity = intensity;
        this.position.set(0, 1, 0);
    }
}

export class Mesh extends Object3D {
    geometry: BufferGeometry;
    material: Material;
    isInstancedMesh?: boolean;
    isSkinnedMesh?: boolean;

    override isMesh = true;

    constructor(geometry = new BufferGeometry(), material: Material = new MeshBasicMaterial()) {
        super();
        this.geometry = geometry;
        this.material = material;
    }
}

const bound = new Sphere(),
    transform = new Matrix4();

export class InstancedMesh extends Mesh {
    count: number;
    instanceMatrix: InstancedBufferAttribute;

    override isInstancedMesh = true;
    boundingSphere: Sphere | null = null;
    instanceColor: InstancedBufferAttribute | null = null;
    constructor(geometry: BufferGeometry, material: Material, count: number) {
        super(geometry, material);
        this.count = count;
        this.instanceMatrix = new InstancedBufferAttribute(new Float32Array(count * 16), 16);
        const identity = new Matrix4();
        for (let i = 0; i < count; i++) this.setMatrixAt(i, identity);
    }
    setMatrixAt(i: number, m: Matrix4) {
        m.toArray(this.instanceMatrix.array, 16 * i);
    }
    getMatrixAt(i: number, m: Matrix4) {
        m.fromArray(this.instanceMatrix.array, 16 * i);
    }
    setColorAt(i: number, c: Color) {
        this.instanceColor ??= new InstancedBufferAttribute(new Float32Array(this.instanceMatrix.count * 3), 3);
        c.toArray(this.instanceColor.array, 3 * i);
    }
    computeBoundingSphere() {
        const g = this.geometry;
        if (!g.boundingSphere) g.computeBoundingSphere();
        this.boundingSphere ??= new Sphere();
        this.boundingSphere.makeEmpty();
        for (let i = 0; i < this.count; i++) {
            this.getMatrixAt(i, transform);
            this.boundingSphere.union(bound.copy(g.boundingSphere!).applyMatrix4(transform));
        }
    }
}

export const DetachedBindMode = 'detached';

export class Skeleton {
    bones: Bone[];
    boneInverses: Matrix4[];
    boneMatrices: Float32Array;
    boneTexture?: DataTexture;

    constructor(bones: Bone[]) {
        this.bones = bones;
        this.boneInverses = bones.map(b => b.matrixWorld.clone().invert());
        this.boneMatrices = new Float32Array(16 * bones.length);
    }
    computeBoneTexture() {
        this.boneTexture = new DataTexture(this.boneMatrices, 4, this.bones.length, RGBAFormat, FloatType);
    }
    update() {
        for (let i = 0; i < this.bones.length; i++)
            transform
                .multiplyMatrices(this.bones[i].matrixWorld, this.boneInverses[i])
                .toArray(this.boneMatrices, 16 * i);
        if (this.boneTexture) this.boneTexture.needsUpdate = true;
    }
    dispose() {
        this.boneTexture?.dispose();
    }
}

export class SkinnedMesh extends Mesh {
    boundingSphere: Sphere;
    skeleton: Skeleton;
    bindMode: string;

    override isSkinnedMesh = true;
    bindMatrix = new Matrix4();
    bindMatrixInverse = new Matrix4();
    bind(skeleton: Skeleton, m = new Matrix4()) {
        this.skeleton = skeleton;
        this.bindMatrix.copy(m);
        this.bindMatrixInverse.copy(m).invert();
    }
}

export class Raycaster {
    far = Infinity;

    ray = new Ray();
    intersectObjects(objects: Mesh[]) {
        const { origin } = this.ray;
        const a = new Vector3(),
            b = new Vector3(),
            c = new Vector3(),
            box = new Box3(),
            world = new Matrix4();
        let best = Infinity;
        for (const mesh of objects) {
            const g = mesh.geometry,
                p = g.attributes.position,
                indices = g.index!.array;
            if (!g.boundingBox) g.computeBoundingBox();
            for (let j = 0; j < (mesh instanceof InstancedMesh ? mesh.count : 1); j++) {
                if (mesh instanceof InstancedMesh) {
                    mesh.getMatrixAt(j, world);
                    world.premultiply(mesh.matrixWorld);
                } else world.copy(mesh.matrixWorld);
                if (!this.ray.intersectsBox(box.copy(g.boundingBox!).applyMatrix4(world))) continue;
                for (let k = 0; k < indices.length; k += 3) {
                    a.fromBufferAttribute(p, indices[k]).applyMatrix4(world);
                    b.fromBufferAttribute(p, indices[k + 1])
                        .applyMatrix4(world)
                        .sub(a);
                    c.fromBufferAttribute(p, indices[k + 2])
                        .applyMatrix4(world)
                        .sub(a);
                    const x = origin.x - a.x,
                        z = origin.z - a.z,
                        det = b.x * c.z - b.z * c.x;
                    if (!det) continue;
                    const u = (x * c.z - z * c.x) / det,
                        v = (b.x * z - b.z * x) / det;
                    if (u < 0 || v < 0 || u + v > 1) continue;
                    const d = origin.y - a.y - u * b.y - v * c.y;
                    if (d >= 0 && d <= this.far) best = Math.min(best, d);
                }
            }
        }
        return best < Infinity ? [{ distance: best }] : [];
    }
}

export class CubeCamera extends Object3D {
    target: RenderTarget;
    views: PerspectiveCamera[];
    sky?: Mesh;

    constructor(near: number, far: number, target: RenderTarget) {
        super();
        this.target = target;
        this.views = Array.from({ length: 6 }, () => new PerspectiveCamera(90, 1, near, far));
    }
    update(renderer: ResortRenderer, scene: Scene) {
        const prev = renderer.getRenderTarget();
        const axis = new Vector3();
        const panorama = scene.background;
        if (panorama) {
            this.sky ??= new Mesh(
                new PlaneGeometry(2, 2),
                new ShaderMaterial({
                    uniforms: { sky: { value: panorama } },
                    depthTest: false,
                    depthWrite: false,
                    vertexShader:
                        'varying vec3 dir; void main(){dir=transpose(mat3(viewMatrix))*vec3(position.xy,-1.);gl_Position=vec4(position.xy,0.,1.);}',
                    fragmentShader: `varying vec3 dir;uniform sampler2D sky;
                    void main(){vec3 n=normalize(dir);gl_FragColor=texture2D(sky,vec2(atan(n.z,n.x)*.15915494,asin(n.y)*.31830989)+.5);}`,
                })
            );
            this.sky.material.uniforms.sky.value = panorama;
            this.sky.frustumCulled = false;
            this.sky.renderOrder = -Infinity;
            scene.add(this.sky);
        }
        try {
            for (let i = 0; i < 6; i++) {
                const v = this.views[i];
                v.position.copy(this.position);
                if (i === 2 || i === 3) v.up.set(0, 0, i === 2 ? 1 : -1);
                else v.up.set(0, -1, 0);
                v.lookAt(
                    axis
                        .setScalar(0)
                        .setComponent(i >> 1, i % 2 ? -1 : 1)
                        .add(this.position)
                );
                renderer.setRenderTarget(this.target, i);
                renderer.render(scene, v);
            }
        } finally {
            if (panorama) this.sky?.removeFromParent();
            renderer.setRenderTarget(prev);
        }
    }
    override dispose() {
        this.sky?.geometry.dispose();
    }
}
