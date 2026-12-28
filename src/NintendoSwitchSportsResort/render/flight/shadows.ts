import type { Own, Shader } from '../types.js';
import {
    DataTexture,
    LinearFilter,
    LinearMipmapLinearFilter,
    Material,
    RedFormat,
    RedIntegerFormat,
    UnsignedShortType,
    Vector2,
    Vector3,
    Vector4,
} from '../gfx/model.js';

export async function flightSunDepth(bytes: ArrayBuffer, own: Own, bias: number, seaBytes: ArrayBuffer | null) {
    const data = await new Response(
        new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
    ).arrayBuffer();
    if (new TextDecoder().decode(new Uint8Array(data, 0, 4)) !== 'SUN1') throw Error('Unsupported flight sun depth');
    const side = new DataView(data).getUint32(4, true);
    const [dx, dz, x, z, w, d, lo, hi] = new Float32Array(data, 8, 8);
    const texture = own(
        new DataTexture(new Uint16Array(data, 40, side * side), side, side, RedIntegerFormat, UnsignedShortType)
    );
    texture.needsUpdate = true;
    const uniforms = {
        staticDepth: { value: texture },
        sunSlope: { value: new Vector2(dx, dz) },
        sunRect: { value: new Vector4(x, z, w, d) },
        sunHeight: { value: new Vector3(lo, hi, Math.abs(bias) * (hi - lo)) },
    };
    let seaShadow: DataTexture | null = null;
    if (seaBytes) {
        const mask = await new Response(
            new Blob([seaBytes]).stream().pipeThrough(new DecompressionStream('gzip'))
        ).arrayBuffer();
        if (mask.byteLength !== side * side) throw Error('Invalid sea shadow mask');
        seaShadow = own(new DataTexture(new Uint8Array(mask), side, side, RedFormat));
        seaShadow.minFilter = LinearMipmapLinearFilter;
        seaShadow.magFilter = LinearFilter;
        seaShadow.generateMipmaps = true;
        seaShadow.needsUpdate = true;
    }
    const lookup = `
        uniform highp usampler2D staticDepth;uniform vec2 sunSlope;uniform vec4 sunRect;uniform vec3 sunHeight;
        float islandSun(vec3 world){
            vec2 uv=(world.xz-world.y*sunSlope-sunRect.xy)/sunRect.zw;
            if(any(lessThanEqual(uv,vec2(0.)))||any(greaterThanEqual(uv,vec2(1.))))return 1.;
            ivec2 extent=textureSize(staticDepth,0);
            vec2 pixel=uv*vec2(extent)-.5;ivec2 base=ivec2(floor(pixel));vec2 blend=fract(pixel);
            float light=0.;
            for(int y=0;y<2;y++)for(int x=0;x<2;x++){
                uint value=texelFetch(staticDepth,clamp(base+ivec2(x,y),ivec2(0),extent-1),0).r;
                float height=mix(sunHeight.x,sunHeight.y,(float(value)-1.)/65534.);
                float lit=value==0u?1.:smoothstep(height-sunHeight.z,height,world.y+sunHeight.z);
                light+=lit*(x==0?1.-blend.x:blend.x)*(y==0?1.-blend.y:blend.y);
            }
            return light;
        }`;
    function applySun(material: Material, water = false) {
        if (water) {
            Object.assign(material.uniforms, uniforms);
            if (material.uniforms.horizonSky) {
                const seaLookup = seaShadow
                    ? `uniform sampler2D seaSun;uniform vec4 sunRect;
                    float islandSun(vec3 world){
                        vec2 uv=(world.xz-sunRect.xy)/sunRect.zw;
                        float visibility=texture2D(seaSun,uv).r;
                        return all(greaterThanEqual(uv,vec2(0.))) && all(lessThanEqual(uv,vec2(1.))) ? visibility : 1.;
                    }`
                    : lookup;
                if (seaShadow) material.uniforms.seaSun = { value: seaShadow };
                material.fragmentShader =
                    seaLookup +
                    '\nfloat staticSun;\n' +
                    material.fragmentShader.replace(
                        'vec3 radiance=',
                        'staticSun=reflectionPass ? 1. : islandSun(surface);\n vec3 radiance='
                    );
            } else {
                material.vertexShader =
                    lookup +
                    '\nvarying float staticSun;\n' +
                    material.vertexShader.replace(
                        'gl_Position=projectionMatrix*mvPosition;',
                        'staticSun=islandSun(surface);\n gl_Position=projectionMatrix*mvPosition;'
                    );
                material.fragmentShader = 'varying float staticSun;\n' + material.fragmentShader;
            }
            material.fragmentShader = material.fragmentShader
                .replace('return sunLight*', 'return staticSun*sunLight*')
                .replace('vec3 fogSun=sunLight;', 'vec3 fogSun=staticSun*sunLight;')
                .replace('skyLight+sunLight*', 'skyLight+staticSun*sunLight*');
            return;
        }
        const compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        material.customProgramCacheKey = () => key.call(material) + '/static-sun';
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            Object.assign(shader.uniforms, uniforms);
            shader.vertexShader =
                lookup +
                '\nvarying float staticSun;\n' +
                shader.vertexShader.replace(
                    '#include <worldpos_vertex>',
                    `
                #include <worldpos_vertex>
                vec4 shadowPoint=vec4(transformed,1.);
                #ifdef USE_INSTANCING
                    shadowPoint=instanceMatrix*shadowPoint;
                #endif
                staticSun=islandSun((modelMatrix*shadowPoint).xyz);`
                );
            shader.fragmentShader =
                'varying float staticSun;\n' +
                shader.fragmentShader.replace(
                    '#include <lights_fragment_end>',
                    `
                #include <lights_fragment_end>
                reflectedLight.directDiffuse*=staticSun;reflectedLight.directSpecular*=staticSun;`
                );
        };
    }
    return Object.assign(applySun, { lookup, uniforms });
}
