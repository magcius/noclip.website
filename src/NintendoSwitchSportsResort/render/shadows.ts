import type { Params, Shader } from './types.js';
import type { ResortRenderer } from './gfx/device.js';
import {
    Box3,
    DirectionalLight,
    Material,
    MathUtils,
    Object3D,
    PerspectiveCamera,
    Scene,
    Sphere,
    Vector3,
    Vector4,
} from './gfx/model.js';

const cascadeOverlap = 0.25;

function golfRegions(root: Object3D, golf: Params, split: number[]) {
    const bounds = new Box3().expandByPoint(golf.tee).expandByPoint(golf.green);
    root.updateWorldMatrix(true, true);
    root.traverse(obj => {
        if (obj.isMesh && obj.castShadow) bounds.expandByObject(obj);
    });
    const whole = bounds.getBoundingSphere(new Sphere());
    whole.radius += split[2];
    return [new Sphere(golf.green, split[1]), new Sphere(golf.tee, split[2]), whole];
}

export function courseShadows(scene: Scene, sun: DirectionalLight) {
    const lights = [sun, new DirectionalLight(), new DirectionalLight()];
    for (const light of lights) {
        light.castShadow = true;
        light.layers.enable(1);
        light.layers.enable(2);
        scene.add(light, light.target);
    }
    const forward = new Vector3(),
        center = new Vector3(),
        right = new Vector3(),
        up = new Vector3();
    return function configure(root: Object3D, config: Params, dir: Vector3, golf: Params | null = null) {
        const split = config.splits,
            fade = config.prepass;
        const end = fade.IsUseFarFade ? fade.DynamicShadowFarFadeEnd : split[3];
        const regions = golf && golfRegions(root, golf, split);
        const ranges = {
            value: new Vector4(split[1], split[2], fade.IsUseFarFade ? fade.DynamicShadowFarFadeStart : end - 1, end),
        };
        const defines = regions
            ? { GOLF_SHADOW_REGIONS: 1 }
            : {
                  ISLAND_SHADOW_OVERLAP: cascadeOverlap,
                  GOLF_SHADOW_NEAR: 'islandShadowRanges.x',
                  GOLF_SHADOW_MIDDLE: 'islandShadowRanges.y',
                  GOLF_SHADOW_FADE: 'islandShadowRanges.z',
                  GOLF_SHADOW_END: 'islandShadowRanges.w',
              };
        function bindMaterial(material: Material) {
            if (!material?.isMeshStandardMaterial) return;
            Object.assign((material.defines ??= {}), defines);
            if (regions) return;
            const compile = material.onBeforeCompile,
                key = material.customProgramCacheKey();
            material.customProgramCacheKey = () => key;
            material.onBeforeCompile = function (shader: Shader, renderer: ResortRenderer) {
                compile.call(this, shader, renderer);
                shader.uniforms.islandShadowRanges = ranges;
                shader.fragmentShader = 'uniform vec4 islandShadowRanges;\n' + shader.fragmentShader;
            };
        }
        if (regions) root.traverse((obj: Params) => bindMaterial(obj.material));
        const lastDraw = [-Infinity, -Infinity, -Infinity];
        function updateLight() {
            for (const light of lights) {
                light.color.copy(sun.color);
                light.intensity = sun.intensity;
            }
            right.crossVectors(Object3D.DEFAULT_UP, dir).normalize();
            up.crossVectors(dir, right);
            lastDraw.fill(-Infinity);
        }
        updateLight();
        let lastProfile: Params;
        function follow(view: PerspectiveCamera, profile: Params, time: number) {
            if (!regions) view.getWorldDirection(forward);
            const tan = MathUtils.degToRad(view.fov * 0.5),
                corner = Math.tan(tan) * Math.hypot(1, view.aspect);
            for (const [i, light] of lights.entries()) {
                const shadow = light.shadow,
                    cam = shadow.camera;
                const size = Math.max(1, Math.round(config.size * profile.shadows[i]));
                if (shadow.mapSize.x !== size) {
                    shadow.map?.dispose();
                    shadow.map = null;
                    shadow.mapSize.setScalar(size);
                }
                let radius;
                if (regions) {
                    center.copy((i === 0 && golf?.ball?.()) || regions[i].center);
                    radius = regions[i].radius;
                } else {
                    const near = i === 0 ? view.near : split[i] * (1 - cascadeOverlap),
                        far = split[i + 1];
                    const mid = Math.min(far, (far + near) * (1 + corner * corner) * 0.5);
                    radius = Math.hypot(far - mid, far * corner);
                    center.copy(view.position).addScaledVector(forward, mid);
                }
                const texel = (2 * radius) / size;
                const interval = profile.shadowInterval[i];
                shadow.autoUpdate = interval === 0;
                if (
                    interval &&
                    profile === lastProfile &&
                    shadow.map &&
                    time - lastDraw[i] + 1e-6 < interval &&
                    Math.abs(cam.right - radius) < texel &&
                    center.distanceToSquared(light.target.position) < (texel * 4) ** 2
                )
                    continue;
                shadow.needsUpdate = true;
                lastDraw[i] = time;
                for (const axis of [right, up]) {
                    const x = center.dot(axis);
                    center.addScaledVector(axis, Math.round(x / texel) * texel - x);
                }
                light.target.position.copy(center);
                light.position.copy(center).addScaledVector(dir, split[3] + radius);
                cam.left = cam.bottom = -radius;
                cam.right = cam.top = radius;
                cam.near = 0.1;
                cam.far = split[3] + 2 * radius;
                shadow.normalBias = texel * 0.5;
                shadow.bias = (-(regions ? 1 : Math.max(1, config.slope)) * texel) / cam.far;
                cam.updateProjectionMatrix();
            }
            lastProfile = profile;
        }
        follow.bindMaterial = bindMaterial;
        follow.updateLight = updateLight;
        return follow;
    };
}
