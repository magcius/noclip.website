import type { Own, Params } from '../types.js';
import type { ResortRenderer } from '../gfx/device.js';
import {
    ArrayTarget,
    Box3,
    BufferAttribute,
    BufferGeometry,
    Camera,
    DoubleSide,
    InstancedMesh,
    InterleavedBuffer,
    InterleavedBufferAttribute,
    LinearFilter,
    LinearMipmapLinearFilter,
    MathUtils,
    Matrix4,
    Mesh,
    MeshBasicMaterial,
    OrthographicCamera,
    RenderTarget,
    RepeatWrapping,
    Scene,
    ShaderMaterial,
    Texture,
    Vector2,
    Vector3,
    Vector4,
} from '../gfx/model.js';

export function modelWindPower(speed: number, curve: Params) {
    if (speed <= curve[0]) return curve[1];
    for (let i = 2; i < curve.length; i += 2) {
        if (speed <= curve[i])
            return MathUtils.lerp(curve[i - 1], curve[i + 1], (speed - curve[i - 2]) / (curve[i] - curve[i - 2]));
    }
    return curve.at(-1);
}

export function turfBlades(renderer: ResortRenderer, buffer: ArrayBuffer) {
    const [count, indexCount] = new Uint32Array(buffer, 0, 2);
    const vertices = new InterleavedBuffer(new Float32Array(buffer, 8, count * 11), 11);
    const geometry = new BufferGeometry();
    for (const [name, size, offset] of [
        ['position', 3, 0],
        ['normal', 3, 3],
        ['blade', 3, 6],
    ] as const)
        geometry.setAttribute(name, new InterleavedBufferAttribute(vertices, size, offset));
    geometry.setIndex(new BufferAttribute(new Uint32Array(buffer, 8 + count * 44, indexCount), 1));
    const size = 256,
        slopes = 9,
        directions = 8;
    const target = new ArrayTarget(size, size, slopes * directions, { depthBuffer: true });
    target.texture.generateMipmaps = true;
    target.texture.wrapS = target.texture.wrapT = RepeatWrapping;
    target.texture.minFilter = LinearMipmapLinearFilter;
    target.texture.magFilter = LinearFilter;
    const shift = { value: new Vector2() },
        sun = { value: new Vector3() };
    const material = new ShaderMaterial({
        side: DoubleSide,
        uniforms: { shift, sun },
        depthTest: true,
        depthWrite: true,
        vertexShader: `attribute vec3 blade;uniform vec2 shift;
    varying vec3 direction;varying float seed;
    void main(){
      vec3 p=(instanceMatrix*vec4(position,1.)).xyz;
      gl_Position=vec4((p.xz-p.y*shift)*2.,.5-p.y,1.);
      direction=normal;seed=blade.z;
    }`,
        fragmentShader: `varying vec3 direction;varying float seed;uniform vec3 sun;
    void main(){gl_FragColor=vec4(.4+clamp(dot(normalize(direction),sun),0.,1.),seed,1.,1.);}`,
    });
    const scene = new Scene(),
        camera = new Camera(),
        patch = new InstancedMesh(geometry, material, 9);
    let i = 0;
    for (let z = -1; z <= 1; z++)
        for (let x = -1; x <= 1; x++) patch.setMatrixAt(i++, new Matrix4().makeTranslation(x, 0, z));
    patch.frustumCulled = false;
    scene.add(patch);
    return {
        texture: target.texture,
        update(sunDirection: Vector3) {
            if (sun.value.distanceToSquared(sunDirection) < 1e-8) return;
            sun.value.copy(sunDirection);
            const previous = renderer.getRenderTarget();
            target.texture.generateMipmaps = false;
            for (let a = 0; a < directions; a++) {
                const angle = (2 * Math.PI * a) / directions;
                for (let s = 0; s < slopes; s++) {
                    shift.value.set(Math.cos(angle), Math.sin(angle)).multiplyScalar(s / (slopes - 1));
                    renderer.setRenderTarget(target, a * slopes + s);
                    if (a === directions - 1 && s === slopes - 1) target.texture.generateMipmaps = true;
                    renderer.render(scene, camera);
                }
            }
            renderer.setRenderTarget(previous);
        },
    };
}

export function turfPaint(renderer: ResortRenderer, own: Own) {
    const scene = new Scene(),
        bounds = new Box3(),
        ready: Promise<void>[] = [];
    const map = { value: null as Texture | null },
        rect = { value: new Vector4(0, 0, 1, 1) };
    return {
        map,
        rect,
        add(geometry: BufferGeometry, matrices: Matrix4[], texture: Texture, alphaTest: number) {
            const material = own(
                new MeshBasicMaterial({ map: texture, side: DoubleSide, transparent: true, alphaTest })
            );
            ready.push(texture.userData.ready);
            matrices.forEach(matrix => {
                const mesh = new Mesh(geometry, material);
                mesh.applyMatrix4(matrix);
                scene.add(mesh);
                bounds.union(geometry.boundingBox!.clone().applyMatrix4(matrix));
            });
        },
        async bake(signal: AbortSignal) {
            if (bounds.isEmpty()) return;
            await Promise.all(ready);
            if (signal.aborted) return;
            const c = bounds.getCenter(new Vector3()),
                s = bounds.getSize(new Vector3());
            s.x += 0.1;
            s.z += 0.1;
            const scale = Math.min(96, 2048 / Math.max(s.x, s.z));
            const target = own(
                new RenderTarget(Math.ceil(s.x * scale), Math.ceil(s.z * scale), {
                    generateMipmaps: true,
                    minFilter: LinearMipmapLinearFilter,
                })
            );
            const cam = new OrthographicCamera(-s.x / 2, s.x / 2, s.z / 2, -s.z / 2, 0.01, s.y + 2);
            cam.up.set(0, 0, -1);
            cam.position.set(c.x, bounds.max.y + 1, c.z);
            cam.lookAt(c);
            const previous = renderer.getRenderTarget();
            renderer.setRenderTarget(target);
            renderer.render(scene, cam);
            renderer.setRenderTarget(previous);
            rect.value.set(c.x - s.x / 2, c.z + s.z / 2, 1 / s.x, -1 / s.z);
            map.value = target.texture;
        },
    };
}
