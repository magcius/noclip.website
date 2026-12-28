import type { Own, Params, Shader } from '../types.js';
import {
    AdditiveBlending,
    Color,
    InstancedBufferAttribute,
    InstancedBufferGeometry,
    MathUtils,
    Mesh,
    PerspectiveCamera,
    PlaneGeometry,
    SRGBColorSpace,
    ShaderMaterial,
    Texture,
    Vector2,
    Vector3,
    Vector4,
} from '../gfx/model.js';

export function projectSun(out: Vector4, camera: PerspectiveCamera, direction: Vector3, size: number) {
    const p = camera.projectionMatrix;
    if (p.elements[15] === 1) return false;
    out.set(direction.x, direction.y, direction.z, 0).applyMatrix4(camera.matrixWorldInverse).applyMatrix4(p);
    if (out.w <= 0) return false;
    const radius = Math.tan(MathUtils.degToRad(size * 0.5)) / out.w;
    out.set(out.x / out.w, out.y / out.w, radius * p.elements[0], radius * p.elements[5]);
    return Math.abs(out.x) < 1 + out.z && Math.abs(out.y) < 1 + out.w;
}

export async function flightSunFlare(
    preset: Params,
    env: Params,
    surface: Params,
    loadTexture: (path: string) => Promise<Texture>,
    own: Own
) {
    const maps = await Promise.all(
        Object.entries(preset.textures).map(async ([id, file]) => {
            const texture = own(await loadTexture('assets/flight/' + file));
            texture.colorSpace = SRGBColorSpace;
            texture.flipY = false;
            return [Number(id), texture];
        })
    );
    const disc = new Vector4();
    const uniforms: Shader['uniforms'] = {
        disc: { value: disc },
        skyVisibility: { value: null as Texture | null },
        surfaceDepth: { value: surface.depthTexture },
        sunPower: { value: env.disc ? 2 * env.disc.intensity : (env.sky.RenderSunIntensity ?? 100) },
        sourceColor: { value: env.disc ? new Color(...env.disc.color) : new Color() },
        sourceSize: { value: preset.core / preset.radius },
        screenEdge: { value: new Vector2(preset.edge.X, preset.edge.Y) },
    };
    for (const [id, map] of maps) uniforms['flare' + id] = { value: map };
    const quad = new PlaneGeometry(2, 2);
    const geometry = own(new InstancedBufferGeometry());
    geometry.setIndex(quad.index);
    geometry.setAttribute('position', quad.getAttribute('position'));
    geometry.instanceCount = preset.elements.length;
    const attribute = (name: string, data: Params) =>
        geometry.setAttribute(name, new InstancedBufferAttribute(new Float32Array(preset.elements.flatMap(data)), 4));
    attribute('element', (e: Params) => [
        e.Position ?? 0,
        e.TextureIdx,
        e.Size?.X ?? preset.baseSize,
        e.Size?.Y ?? preset.baseSize,
    ]);
    attribute('tint', (e: Params) => [e.Color.R, e.Color.G, e.Color.B, e.Color.A * (e.Intensity ?? 1)]);
    attribute('centre', (e: Params) => [
        e.CenterPosAlphaRate ?? 0,
        e.CenterPosAlphaPow ?? 1,
        e.CenterPosScalingRate ?? 0,
        e.CenterPosScalingPow ?? 1,
    ]);
    attribute('edgeScale', (e: Params) => [
        e.IsEnableEdgeScaling ? (e.EdgeScaleRate?.X ?? 1) : 1,
        e.IsEnableEdgeScaling ? (e.EdgeScaleRate?.Y ?? 1) : 1,
        e.IsEnableRotate ? (e.Rotate ?? 0) - Math.PI / 2 : 0,
        Number(!!e.IsEnableOccludedScaling),
    ]);

    const material = own(
        new ShaderMaterial({
            uniforms,
            transparent: true,
            depthTest: false,
            depthWrite: false,
            blending: AdditiveBlending,
            vertexShader: `
            uniform sampler2D surfaceDepth,skyVisibility;
            uniform vec3 sourceColor;
            uniform vec4 disc;
            uniform vec2 screenEdge;
            uniform float sunPower,sourceSize;
            attribute vec4 element,tint,centre,edgeScale;
            varying vec2 coord;
            varying vec3 radiance;
            flat varying int texIndex;

            float visibility(vec2 sampleUv){
                float depth=textureLod(surfaceDepth,sampleUv,0.).r;
                #ifdef USE_REVERSEDEPTHBUF
                    if(depth>0.)return 0.;
                #else
                    if(depth<1.)return 0.;
                #endif
                return textureLod(skyVisibility,sampleUv,0.).a;
            }
            void main(){
                vec2 viewport=vec2(textureSize(surfaceDepth,0));
                vec2 aspect=vec2(viewport.x/viewport.y,1.);
                vec2 axis=disc.xy*aspect;
                float edge=max(abs(disc.x),abs(disc.y));
                float onAxis=clamp(1.-length(axis),0.,1.);
                float visible=0.;
                for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++){
                    vec2 at=disc.xy+disc.zw*vec2(x,y)*(.5+sourceSize*.5);
                    vec2 border=(1.-abs(at))*viewport*.5;
                    vec2 weight=smoothstep(-screenEdge,screenEdge,border);
                    visible+=visibility(at*.5+.5)*weight.x*weight.y;
                }
                visible/=9.;
                vec2 scale=mix(vec2(1.),edgeScale.xy,pow(min(edge,1.),3.));
                scale*=1.+centre.z*pow(onAxis,centre.w);
                scale*=mix(1.,sqrt(visible),edgeScale.w);
                vec2 offset=position.xy*element.zw*scale;
                if(edgeScale.z!=0. && dot(axis,axis)>.000001){
                    float angle=atan(axis.y,axis.x)+edgeScale.z;
                    float s=sin(angle),c=cos(angle);
                    offset=mat2(c,s,-s,c)*offset;
                }
                gl_Position=vec4((1.-element.x)*disc.xy+offset/aspect,0.,1.);
                coord=vec2(.5,-.5)*position.xy+.5;
                texIndex=int(element.y);
                float attenuation=1.+centre.x*pow(onAxis,centre.y);
                vec3 power=element.x==0. ? sourceColor*sunPower : vec3(${env.disc ? '.65' : '.24'});
                radiance=tint.rgb*tint.a*attenuation*visible*power;
            }`,
            fragmentShader: `
            ${maps.map(([id]) => 'uniform sampler2D flare' + id + ';').join('\n')}
            varying vec2 coord;
            varying vec3 radiance;
            flat varying int texIndex;
            void main(){
                vec3 light=vec3(0.);
                ${maps.map(([id]) => 'if(texIndex==' + id + ')light=texture2D(flare' + id + ',coord).rgb;').join('\n')}
                gl_FragColor=vec4(light*radiance,1.);
            }`,
        })
    );
    const mesh = new Mesh(geometry, material);
    mesh.layers.set(2);
    mesh.frustumCulled = false;
    mesh.renderOrder = 10000;
    return {
        mesh,
        update(camera: PerspectiveCamera, direction: Vector3, skyVisibility: Texture) {
            uniforms.skyVisibility.value = skyVisibility;
            mesh.visible = projectSun(disc, camera, direction, env.MainLightSize);
        },
    };
}
