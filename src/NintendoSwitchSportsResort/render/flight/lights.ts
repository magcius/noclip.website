import type { Own, Params, Shader } from '../types.js';
import {
    Box3,
    DataTexture,
    Euler,
    FloatType,
    Material,
    Matrix4,
    Quaternion,
    RGBAFormat,
    Sphere,
    Vector3,
} from '../gfx/model.js';

const cellSize = 32,
    rowWidth = 256;

function transform([position, rotation, scale]: number[][]) {
    const q = new Quaternion();
    if (rotation.length === 4) q.fromArray(rotation);
    else q.setFromEuler(new Euler(...(rotation as [number, number, number]), 'ZYX'));
    return new Matrix4().compose(new Vector3(...position), q, new Vector3(...scale));
}

export function flightLocalLights({ course, models }: Params, own: Own) {
    const lights: Params[] = [],
        bounds = new Box3();
    const seaCaves = [];
    for (const model of Object.keys(course.objects)) {
        if (!model.startsWith('Fld_Isd_AreaOCaveSea')) continue;
        const [min, max] = models[model];
        for (const placement of course.objects[model])
            seaCaves.push(new Box3(new Vector3(...min), new Vector3(...max)).applyMatrix4(transform(placement)));
    }
    for (const [model, rig] of Object.entries<Params>(course.localLightRigs ?? {})) {
        const bones = rig.bones.map((chain: number[][][]) =>
            chain.reduce((matrix: Matrix4, t: number[][]) => matrix.multiply(transform(t)), new Matrix4())
        );
        for (const placement of course.objects[model]) {
            for (const bone of bones) {
                const matrix = transform(placement).multiply(bone);
                const center = new Vector3(...rig.offset).applyMatrix4(matrix);
                const scale = rig.syncScale ? matrix.getMaxScaleOnAxis() : 1;
                const radius = rig.radius * scale;
                const scalePower = !rig.direction || seaCaves.some(box => box.containsPoint(center));
                const intensity = scalePower ? rig.intensity * scale * scale : rig.intensity;
                const box = new Box3().setFromCenterAndSize(center, new Vector3().setScalar(2 * radius));
                bounds.union(box);
                const dir = rig.direction ? new Vector3(...rig.direction).transformDirection(matrix) : new Vector3();
                lights.push({ rig, center, dir, radius, intensity, box, sphere: new Sphere(center, radius) });
            }
        }
    }
    if (!lights.length) return null;
    const origin = bounds.min.clone().divideScalar(cellSize).floor().multiplyScalar(cellSize);
    const dims = bounds.max.clone().sub(origin).divideScalar(cellSize).floor().addScalar(1);
    const cells = new Array(dims.x * dims.y * dims.z);
    const texels = new Array(cells.length * 4).fill(0);
    for (const { rig, center, dir, radius, intensity, box } of lights) {
        const addr = texels.length / 4;
        texels.push(
            center.x,
            center.y,
            center.z,
            radius,
            ...rig.color.map((c: number) => c * intensity),
            rig.damp,
            dir.x,
            dir.y,
            dir.z,
            rig.outer ?? -2,
            rig.inner ?? 0,
            rig.coneDamp ?? 1,
            0,
            0
        );
        const lo = box.min.clone().sub(origin).divideScalar(cellSize).floor();
        const hi = box.max.clone().sub(origin).divideScalar(cellSize).floor();
        for (let z = lo.z; z <= hi.z; z++)
            for (let y = lo.y; y <= hi.y; y++)
                for (let x = lo.x; x <= hi.x; x++) {
                    const i = x + dims.x * (y + dims.y * z);
                    (cells[i] ??= []).push(addr);
                }
    }
    cells.forEach((list, i) => {
        texels[i * 4] = texels.length / 4;
        texels[i * 4 + 1] = list.length;
        for (let j = 0; j < list.length; j += 4)
            texels.push(list[j], list[j + 1] ?? 0, list[j + 2] ?? 0, list[j + 3] ?? 0);
    });
    const h = Math.ceil(texels.length / (rowWidth * 4));
    const data = new Float32Array(rowWidth * h * 4);
    data.set(texels);
    const atlas = own(new DataTexture(data, rowWidth, h, RGBAFormat, FloatType));
    atlas.needsUpdate = true;
    const uniforms = { localGrid: { value: atlas }, localOrigin: { value: origin }, localDims: { value: dims } };
    const lookup = `
        uniform highp sampler2D localGrid; uniform vec3 localOrigin,localDims;
        vec4 lightTexel(int i){return texelFetch(localGrid,ivec2(i%${rowWidth},i/${rowWidth}),0);}
        ivec2 lightList(vec3 p){
            ivec3 cell=ivec3(floor((p-localOrigin)/${cellSize.toFixed(1)})), dims=ivec3(localDims);
            if(any(lessThan(cell,ivec3(0)))||any(greaterThanEqual(cell,dims)))return ivec2(0);
            return ivec2(lightTexel(cell.x+dims.x*(cell.y+dims.y*cell.z)).xy);
        }
        vec3 lightAt(int addr, vec3 point, out vec3 L){
            vec4 source=lightTexel(addr);
            vec3 delta=source.xyz-point; float d2=dot(delta,delta);
            L=delta*inversesqrt(max(d2,1.e-6));
            if(d2>=source.w*source.w)return vec3(0.);
            vec4 power=lightTexel(addr+1), aim=lightTexel(addr+2), shape=lightTexel(addr+3);
            float falloff=max(0.,1.-d2*d2/pow(source.w,4.));
            float energy=falloff*falloff/max(1.,d2*power.w*power.w);
            if(aim.w>-1.)energy*=pow(smoothstep(aim.w,shape.x,dot(-L,aim.xyz)),shape.y);
            return power.rgb*energy;
        }`;
    function sampleAt(point: string, accumulate: string) {
        return `ivec2 nearby=lightList(${point});
            for(int j=0;j<nearby.y;j++){
                int addr=int(lightTexel(nearby.x+j/4)[j%4]);vec3 L;
                vec3 lampRadiance=lightAt(addr,${point},L);
                if(max(lampRadiance.r,max(lampRadiance.g,lampRadiance.b))>0.){${accumulate}}
            }`;
    }
    return function apply(material: Material, water = false, staticBounds: Box3 | null = null) {
        if (staticBounds && !lights.some(light => staticBounds.intersectsSphere(light.sphere))) return;
        if (water) {
            Object.assign(material.uniforms, uniforms);
            material.defines.FLIGHT_WATER_LIGHTS = 1;
            material.fragmentShader =
                lookup +
                `
                void sampleWaterLights(vec3 point,vec3 normal,vec3 eye,
                    inout vec3 scatter,inout vec3 diffuse,inout vec3 specular){
                    vec3 reflected=reflect(-eye,normal);
                    ${sampleAt(
                        'point',
                        `
                        vec3 incident=lampRadiance*max(0.,dot(normal,L));
                        scatter+=lampRadiance;
                        diffuse+=incident;
                        specular+=incident*pow(clamp(dot(reflected,L),0.,1.),800.);`
                    )}
                }
            ` +
                material.fragmentShader;
            return;
        }
        const compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        material.customProgramCacheKey = () => key.call(material) + '/local-lights';
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            Object.assign(shader.uniforms, uniforms);
            shader.vertexShader =
                'varying vec3 fixtureWorld;\n' +
                shader.vertexShader.replace(
                    '#include <project_vertex>',
                    `
                vec4 fixturePoint=vec4(transformed,1.);
                #ifdef USE_INSTANCING
                    fixturePoint=instanceMatrix*fixturePoint;
                #endif
                fixtureWorld=(modelMatrix*fixturePoint).xyz;
                #include <project_vertex>`
                );
            shader.fragmentShader =
                lookup +
                '\nvarying vec3 fixtureWorld;\n' +
                shader.fragmentShader.replace(
                    '#include <lights_fragment_end>',
                    `#include <lights_fragment_end>
                    ReflectedLight fixtureSum=ReflectedLight(vec3(0.),vec3(0.),vec3(0.),vec3(0.));
                    ${sampleAt(
                        'fixtureWorld',
                        `IncidentLight lamp;lamp.color=lampRadiance;
                        lamp.direction=mat3(viewMatrix)*L;lamp.visible=true;
                        RE_Direct(lamp,geometryPosition,geometryNormal,geometryViewDir,geometryClearcoatNormal,material,fixtureSum);`
                    )}`
                );
            const marker = shader.fragmentShader.includes('outgoingLight=surfaceHaze(outgoingLight,courseWorld);')
                ? 'outgoingLight=surfaceHaze(outgoingLight,courseWorld);'
                : '#include <opaque_fragment>';
            shader.fragmentShader = shader.fragmentShader.replace(
                marker,
                'outgoingLight+=fixtureSum.directDiffuse+fixtureSum.directSpecular;\n' + marker
            );
        };
    };
}
