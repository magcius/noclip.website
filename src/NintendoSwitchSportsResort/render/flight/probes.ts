import type { Own, Params, Shader } from '../types.js';
import {
    Data3DTexture,
    HalfFloatType,
    LinearFilter,
    Material,
    NearestFilter,
    RGBAFormat,
    RedIntegerFormat,
    UnsignedIntType,
    UnsignedShortType,
    Vector4,
} from '../gfx/model.js';

export async function flightIrradiance(bytes: ArrayBuffer, own: Own) {
    const data = await new Response(
        new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
    ).arrayBuffer();
    const version = new TextDecoder().decode(new Uint8Array(data, 0, 4));
    if (version !== 'PRB1' && version !== 'PRB2') throw Error('Unsupported flight irradiance');
    const complete = version === 'PRB2';
    const [x, y, z, span] = new Float32Array(data, 4, 4);
    const [w, h, d, nx, ny, nz, side = 1] = new Uint32Array(data, 20, complete ? 6 : 7);
    function volume(view: Params, width: number, height: number, depth: number, integer: boolean) {
        const texture = own(new Data3DTexture(view, width, height, depth));
        texture.format = integer ? RedIntegerFormat : RGBAFormat;
        texture.type = integer ? (complete ? UnsignedIntType : UnsignedShortType) : HalfFloatType;
        texture.minFilter = texture.magFilter = integer ? NearestFilter : LinearFilter;
        texture.unpackAlignment = 1;
        texture.needsUpdate = true;
        return texture;
    }
    const indices = complete ? new Uint32Array(data, 44, w * h * d) : new Uint16Array(data, 48, w * h * d);
    const pages = volume(indices, w, h, d, true);
    const channels = volume(
        new Uint16Array(data, indices.byteOffset + indices.byteLength),
        nx * side,
        ny * side,
        nz * side * 3,
        false
    );
    const gridOrigin = { value: new Vector4(x, y, z, span) };
    const layout = { value: new Vector4(nx, ny, nz, side) };
    const lookup = `
        uniform highp usampler3D probePages;uniform highp sampler3D probeAtlas;
        uniform vec4 probeGrid,probeLayout;
        vec4 islandIrradiance(vec3 world,vec3 normalWorld) {
            vec3 grid=(world-probeGrid.xyz)/probeGrid.w;
            ivec3 cell=ivec3(floor(grid));
            if(any(lessThan(cell,ivec3(0)))||any(greaterThanEqual(cell,textureSize(probePages,0))))return vec4(0.);
            ivec3 layoutSize=ivec3(probeLayout.xyz);
            ${
                complete
                    ? `uint entry=texelFetch(probePages,cell,0).r;
            int index=int(entry&0xffffffu);
            vec3 tile=vec3(index%layoutSize.x,(index/layoutSize.x)%layoutSize.y,index/(layoutSize.x*layoutSize.y));
            vec3 uv=(tile+fract(grid)*float(entry>>24u)+.5)/probeLayout.xyz;`
                    : `int index=int(texelFetch(probePages,cell,0).r)-1;
            if(index<0)return vec4(0.);
            vec3 tile=vec3(index%layoutSize.x,(index/layoutSize.x)%layoutSize.y,index/(layoutSize.x*layoutSize.y));
            vec3 uv=(tile*probeLayout.w+fract(grid)*(probeLayout.w-1.)+.5)/(probeLayout.xyz*probeLayout.w);`
            }
            uv.z/=3.;
            vec4 basis=vec4(.886227,1.023327*normalWorld.yzx);
            vec3 light=vec3(dot(textureLod(probeAtlas,uv,0.),basis),
                dot(textureLod(probeAtlas,uv+vec3(0.,0.,1./3.),0.),basis),
                dot(textureLod(probeAtlas,uv+vec3(0.,0.,2./3.),0.),basis));
            return vec4(max(light,vec3(0.)),1.);
        }
    `;
    const uniforms = {
        probePages: { value: pages },
        probeAtlas: { value: channels },
        probeGrid: gridOrigin,
        probeLayout: layout,
    };
    function applyIrradiance(material: Material, water = false) {
        const compile = material.onBeforeCompile,
            key = material.customProgramCacheKey;
        material.customProgramCacheKey = () => key.call(material) + '/irradiance-bricks';
        material.onBeforeCompile = (shader: Shader) => {
            compile(shader);
            Object.assign(shader.uniforms, uniforms);
            if (water) {
                if (material.uniforms.horizonSky) {
                    shader.fragmentShader =
                        lookup +
                        '\n' +
                        shader.fragmentShader.replace(
                            'vec3 radiance=',
                            'vec4 flightBounce=reflectionPass ? vec4(0.) : islandIrradiance(surface,normalize(surfaceUp));\n vec3 radiance='
                        );
                } else {
                    shader.vertexShader =
                        lookup +
                        '\nvarying vec4 flightBounce;\n' +
                        shader.vertexShader.replace(
                            'gl_Position=projectionMatrix*mvPosition;',
                            'flightBounce=islandIrradiance(surface,normalize(surfaceUp));\n gl_Position=projectionMatrix*mvPosition;'
                        );
                    shader.fragmentShader = 'varying vec4 flightBounce;\n' + shader.fragmentShader;
                }
                shader.fragmentShader = shader.fragmentShader
                    .replace('skyLight*invFourPi', 'mix(skyLight,flightBounce.rgb*.318309886,flightBounce.a)*invFourPi')
                    .replace(
                        'skyLight+staticSun*sunLight',
                        'mix(skyLight,flightBounce.rgb*.318309886,flightBounce.a)+staticSun*sunLight'
                    );
                return;
            }
            shader.vertexShader =
                lookup +
                '\nvarying vec4 flightBounce;\n' +
                shader.vertexShader.replace(
                    '#include <worldpos_vertex>',
                    `#include <worldpos_vertex>
                vec4 probePoint=vec4(transformed,1.);
                #ifdef USE_INSTANCING
                    probePoint=instanceMatrix*probePoint;
                #endif
                flightBounce=islandIrradiance((modelMatrix*probePoint).xyz,normalize(transpose(mat3(viewMatrix))*transformedNormal));`
                );
            shader.fragmentShader =
                'varying vec4 flightBounce;\n' +
                shader.fragmentShader.replace(
                    '#include <lights_fragment_end>',
                    `
                #include <lights_fragment_end>
                reflectedLight.indirectDiffuse=mix(reflectedLight.indirectDiffuse,material.diffuseColor*flightBounce.rgb*RECIPROCAL_PI,flightBounce.a);`
                );
        };
    }
    return Object.assign(applyIrradiance, { lookup, uniforms });
}
