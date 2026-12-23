import type { Params, Shader } from './types.js';
import type { ResortRenderer } from './gfx/device.js';
import {
    AlwaysDepth,
    Camera,
    DepthTexture,
    FloatType,
    HalfFloatType,
    LinearMipmapLinearFilter,
    MathUtils,
    Mesh,
    NeverDepth,
    PerspectiveCamera,
    PlaneGeometry,
    RenderTarget,
    SRGBColorSpace,
    Scene,
    ShaderMaterial,
    Texture,
    UnsignedByteType,
    UnsignedIntType,
    Vector2,
    Vector4,
} from './gfx/model.js';
import { waterReflections } from './reflections.js';
import { ambientOcclusion } from './occlusion.js';
import { courseDisplay } from './display.js';
import { courseExposure, luminanceMeter, sampleExposureGrid } from './exposure.js';

const linearDepth = `
float depthInMetres(float z,vec2 clip){
    #ifdef USE_REVERSEDEPTHBUF
        return clip.x*clip.y/(clip.x+z*(clip.y-clip.x));
    #else
        return clip.x*clip.y/(clip.y-z*(clip.y-clip.x));
    #endif
}`;

export function makeBloom(renderer: ResortRenderer, flight = false) {
    const depthType = renderer.capabilities.reverseDepthBuffer ? FloatType : UnsignedIntType;
    const sceneTarget = new RenderTarget(1, 1, { type: HalfFloatType, depthBuffer: true });
    sceneTarget.depthTexture = new DepthTexture(1, 1, depthType);
    sceneTarget.texture.generateMipmaps = true;
    sceneTarget.texture.minFilter = LinearMipmapLinearFilter;
    const first = new RenderTarget(1, 1, { type: HalfFloatType, depthBuffer: false });
    const second = first.clone();
    const globalEV = { value: null as Texture | null },
        measure = luminanceMeter(renderer);
    const local = courseExposure(renderer, globalEV);
    const camera = new Camera(),
        quadScene = new Scene();
    const uniforms: Shader['uniforms'] = {
        base: { value: null as Texture | null },
        glow: { value: null as Texture | null },
        stepUV: { value: new Vector2() },
        threshold: { value: 1 },
        strength: { value: 0 },
        pass: { value: 0 },
    };
    Object.assign(uniforms, {
        depthMap: { value: sceneTarget.depthTexture },
        lens: { value: new Vector4() },
        exposure: { value: new Vector4() },
        clipRange: { value: new Vector2() },
        globalEV,
        meterEV: { value: new Vector4() },
        localLevels: { value: new Vector4() },
        useLocal: { value: false },
        gridSize: local.gridSize,
        localGrid: { value: null as Texture | null },
        bloomDepth: { value: new Vector4() },
        maxLight: { value: 10 },
        composePower: { value: 1 },
    });
    const mat = new ShaderMaterial({
        uniforms,
        depthTest: false,
        depthWrite: false,
        vertexShader: 'varying vec2 v;void main(){v=uv;gl_Position=vec4(position.xy,0.,1.);}',
        fragmentShader: `varying vec2 v;uniform sampler2D base,glow;uniform vec2 stepUV;uniform float threshold,strength;uniform int pass;
    uniform sampler2D depthMap,globalEV;uniform vec4 lens,exposure,meterEV,bloomDepth;uniform vec2 clipRange;
    uniform vec4 localLevels;uniform bool useLocal;uniform sampler2D localGrid;uniform float maxLight,composePower;
    float luminance(vec3 c){return dot(c,vec3(.2126,.7152,.0722));}
    ${sampleExposureGrid}
    ${courseDisplay}
    ${linearDepth}
    float metresAt(vec2 uv){return depthInMetres(texture2D(depthMap,uv).r,clipRange);}
    vec3 tap(float k){
      vec2 uv=v+k*stepUV;vec3 c=textureLod(base,uv,0.).rgb;
      if(pass==0){
        c=min(c,vec3(maxLight));
        ${
            flight
                ? `
        float lum=luminance(c);
        float excess=max(0.,lum-threshold);
        float weight=excess/(max(lum,.0001)*(1.+strength*excess));`
                : 'float weight=clamp(luminance(c)-threshold,0.,1.);'
        }
        float depthFactor=clamp((metresAt(uv)-bloomDepth.x)/max(.001,bloomDepth.y-bloomDepth.x),0.,1.);
        c*=weight*mix(bloomDepth.z,bloomDepth.w,depthFactor);
      }
      return c;
    }
    void main(){if(pass<2){gl_FragColor=vec4(.227*tap(0.)+.1946*(tap(1.)+tap(-1.))+.1216*(tap(2.)+tap(-2.))+.054*(tap(3.)+tap(-3.))+.0162*(tap(4.)+tap(-4.)),1.);}
    else {
    float z=texture2D(depthMap,v).r;
    float metres=depthInMetres(z,clipRange);
    float blur=lens.z*max(0.,1.-(lens.x+lens.y)/metres);
    vec3 color=textureLod(base,v,0.).rgb;
    if(blur>.01){
      vec2 pixel=1./vec2(textureSize(base,0));vec3 sum=color;float weights=1.;
      for(int i=0;i<8;i++){float angle=float(i)*.785398;
        vec2 uv=v+vec2(cos(angle),sin(angle))*pixel*blur;
        float sampleZ=texture2D(depthMap,uv).r;
        #ifdef USE_REVERSEDEPTHBUF
            float weight=step(sampleZ-.0001,z);
        #else
            float weight=step(z-.0001,sampleZ);
        #endif
        sum+=weight*textureLod(base,uv,0.).rgb;weights+=weight;}
      color=sum/weights;
    }
    color+=pow(max(vec3(0.),strength*texture2D(glow,v).rgb),vec3(composePower));
    color*=exp2(texelFetch(globalEV,ivec2(0),0).r);
    if(useLocal){
      float light=log2(max(.001,luminance(color))),span=meterEV.w-meterEV.z;
      float q=clamp((light-meterEV.z)/span,0.,1.);
      vec2 bin=gridAt(localGrid,v*gridSize.xy,q*gridSize.z-.5);
      float average=bin.y>0.?bin.x/bin.y*span+meterEV.z:light;
      float contrast=average>=localLevels.z?exposure.z:exposure.w;
      float target=contrast*(average-localLevels.z)+localLevels.w*(light-average)+localLevels.z;
      float delta=target-light;
      delta=min(0.,delta+localLevels.x)+max(0.,delta-localLevels.y);
      color*=exp2(clamp(delta,exposure.x,exposure.y));
    }
    gl_FragColor=vec4(toDisplay(color),1.);
    #include <colorspace_fragment>
    }}`,
    });
    const quad = new Mesh(new PlaneGeometry(2, 2), mat);
    quadScene.add(quad);
    const terrain = new RenderTarget(1, 1, { type: HalfFloatType, depthBuffer: true });
    terrain.depthTexture = new DepthTexture(1, 1, depthType);
    const hdr = renderer.extensions.has('EXT_color_buffer_float');
    const surface = new RenderTarget(1, 1, {
        type: hdr ? HalfFloatType : UnsignedByteType,
        depthBuffer: true,
    });
    if (!hdr) surface.texture.colorSpace = SRGBColorSpace;
    surface.depthTexture = new DepthTexture(1, 1, depthType);
    const opaque = new RenderTarget(1, 1, { type: HalfFloatType, depthBuffer: true });
    opaque.depthTexture = new DepthTexture(1, 1, depthType);
    const drawAO = ambientOcclusion(renderer, mat.vertexShader);
    const copy = new ShaderMaterial({
        depthWrite: true,
        depthTest: true,
        depthFunc: renderer.capabilities.reverseDepthBuffer ? NeverDepth : AlwaysDepth,
        uniforms: {
            base: { value: null as Texture | null },
            depth: { value: null as Texture | null },
            mask: { value: null as Texture | null },
            ambient: { value: false },
            clip: uniforms.clipRange,
            depthThreshold: { value: 5 },
            aoFar: { value: 0 },
        },
        vertexShader: mat.vertexShader,
        fragmentShader: `${linearDepth}
        uniform sampler2D base,depth,mask;uniform bool ambient;uniform vec2 clip;uniform float depthThreshold,aoFar;
      void main(){
        ivec2 pixel=ivec2(gl_FragCoord.xy);
        gl_FragColor=texelFetch(base,pixel,0);gl_FragDepth=texelFetch(depth,pixel,0).r;
        if(ambient){
          float z=depthInMetres(gl_FragDepth,clip);
          if(z>=aoFar)return;
          ivec2 size=textureSize(mask,0),center=pixel/2;float value=0.,weight=0.;
          for(int y=-2;y<=2;y++)for(int x=-2;x<=2;x++){
            vec2 tap=texelFetch(mask,clamp(center+ivec2(x,y),ivec2(0),size-1),0).rg;
            float w=float((3-abs(x))*(3-abs(y)))*max(0.,1.-abs(z-tap.g)/depthThreshold);
            value+=w*tap.r;weight+=w;
          }
          if(weight>0.)gl_FragColor.rgb*=value/weight;
        }
        #include <colorspace_fragment>
      }`,
    });

    const reflections = waterReflections(renderer);
    let reflectionScale = 1;
    return {
        terrain,
        surface,
        setWaterMaterials: reflections.setMaterials,
        dispose: reflections.dispose,
        resize(profile: Params) {
            const s = renderer.getDrawingBufferSize(new Vector2()),
                samples = Math.min(profile.samples, renderer.capabilities.maxSamples);
            for (const target of [opaque, sceneTarget]) {
                if (samples !== target.samples) {
                    target.dispose();
                    target.samples = samples;
                }
            }
            reflectionScale = profile.reflectionScale;
            opaque.setSize(s.x, s.y);
            terrain.setSize(s.x, s.y);
            surface.setSize(s.x, s.y);
            sceneTarget.setSize(s.x, s.y);
            first.setSize(Math.max(1, s.x >> 2), Math.max(1, s.y >> 2));
            second.setSize(first.width, first.height);
        },
        render(
            scene: Scene,
            view: PerspectiveCamera,
            env: Params,
            hasWater: boolean,
            hasTranslucency: boolean,
            dt: number
        ) {
            const objects = renderer.collect(scene);
            if (!hdr) {
                view.layers.set(0);
                renderer.render(scene, view, objects);
                renderer.autoClear = false;
                renderer.shadowMap.autoUpdate = false;
                if (hasWater) {
                    view.layers.set(1);
                    renderer.render(scene, view, objects);
                }
                if (hasTranslucency) {
                    view.layers.set(2);
                    renderer.render(scene, view, objects);
                }
                renderer.autoClear = true;
                renderer.shadowMap.autoUpdate = true;
                view.layers.set(0);
                return;
            }
            const baseTarget = hasWater ? terrain : hasTranslucency ? surface : sceneTarget;
            const ao = env?.ssao;
            sceneTarget.texture.generateMipmaps = !hasWater && !hasTranslucency;
            view.layers.set(0);
            renderer.setRenderTarget(ao?.IsEnable ? opaque : baseTarget);
            renderer.render(scene, view, objects);
            renderer.shadowMap.autoUpdate = false;
            if (ao?.IsEnable) {
                const c = copy.uniforms;
                uniforms.clipRange.value.set(view.near, view.far);
                c.mask.value = drawAO(opaque.depthTexture!, view, ao, opaque.width, opaque.height);
                c.ambient.value = true;
                c.depthThreshold.value = ao.AlchemyBilateralDepthThreshold;
                c.aoFar.value = ao.AoFar;
                c.base.value = opaque.texture;
                c.depth.value = opaque.depthTexture;
                quad.material = copy;
                renderer.setRenderTarget(baseTarget);
                renderer.render(quadScene, camera);
                quad.material = mat;
                c.ambient.value = false;
            }
            if (hasWater) {
                reflections.render(scene, view, env?.reflections, reflectionScale, terrain.depthTexture!, objects);
                renderer.setRenderTarget(hasTranslucency ? surface : sceneTarget);
                quad.material = copy;
                copy.uniforms.base.value = terrain.texture;
                copy.uniforms.depth.value = terrain.depthTexture;
                renderer.render(quadScene, camera);
                quad.material = mat;
                renderer.autoClear = false;
                renderer.shadowMap.autoUpdate = false;
                sceneTarget.texture.generateMipmaps = !hasTranslucency;
                view.layers.set(1);
                renderer.render(scene, view, objects);
                if (hasTranslucency) {
                    renderer.setRenderTarget(sceneTarget);
                    quad.material = copy;
                    copy.uniforms.base.value = surface.texture;
                    copy.uniforms.depth.value = surface.depthTexture;
                    renderer.render(quadScene, camera);
                    quad.material = mat;
                    sceneTarget.texture.generateMipmaps = true;
                    view.layers.set(2);
                    renderer.render(scene, view, objects);
                }
                renderer.autoClear = true;
                renderer.shadowMap.autoUpdate = true;
                view.layers.set(0);
            } else if (hasTranslucency) {
                quad.material = copy;
                copy.uniforms.base.value = surface.texture;
                copy.uniforms.depth.value = surface.depthTexture;
                renderer.setRenderTarget(sceneTarget);
                renderer.render(quadScene, camera);
                quad.material = mat;
                renderer.autoClear = false;
                renderer.shadowMap.autoUpdate = false;
                sceneTarget.texture.generateMipmaps = true;
                view.layers.set(2);
                renderer.render(scene, view, objects);
                view.layers.set(0);
                renderer.autoClear = true;
                renderer.shadowMap.autoUpdate = true;
            }
            renderer.shadowMap.autoUpdate = true;
            const b = env?.bloom,
                auto = env?.autoExposure,
                dof = env?.dof,
                ex = env?.exposure;
            uniforms.threshold.value = 2 ** (env?.BloomThreshold ?? 0);
            uniforms.strength.value = env?.BloomIntensity ?? 0;
            uniforms.composePower.value = b?.ComposePowerEnable ? env.BloomPower : 1;
            uniforms.maxLight.value = b?.EnableClampedLuminance ? b.ClampedLuminance : 65504;
            uniforms.bloomDepth.value.set(
                b?.DepthGainStart ?? 0,
                b?.DepthGainEnd ?? 1,
                b?.EnableDepthGain ? b.DepthGainValueStart : 1,
                b?.EnableDepthGain ? b.DepthGainValue : 1
            );
            uniforms.meterEV.value.set(
                auto?.IsEnable ? (auto.ExposureExpRange?.X ?? -3) : 0,
                auto?.IsEnable ? (auto.ExposureExpRange?.Y ?? 9) : 0,
                auto?.HistogramExpRange?.X ?? -4,
                auto?.HistogramExpRange?.Y ?? 12
            );
            uniforms.localLevels.value.set(
                ex?.HighlightsThreshold ?? 0,
                ex?.ShadowThreshold ?? 0,
                Math.log2(0.18) + (ex?.MiddleGrayBiasExp ?? 0),
                ex?.DetailStrength ?? 1
            );
            uniforms.useLocal.value =
                !!ex?.IsEnabled && (ex.HighlightsContrast !== 1 || ex.ShadowContrast !== 1 || ex.DetailStrength !== 1);
            uniforms.clipRange.value.set(view.near, view.far);
            const focus = dof?.MFocalDistance ?? 0,
                apertureMetres = (dof?.MAperture ?? 0) / 1000;
            const pixelFocalLength = sceneTarget.height / (2 * Math.tan(MathUtils.degToRad(view.fov / 2)));
            const maxBlur =
                dof?.Enable && focus > 0
                    ? (pixelFocalLength * apertureMetres) / (Math.max(1, dof.MFNumber ?? 1) * focus)
                    : 0;
            uniforms.lens.value.set(focus, dof?.MFocalRange ?? 0, maxBlur, 0);
            uniforms.exposure.value.set(
                ex?.IsEnabled ? (ex.AdaptationRangeExp?.X ?? 0) : 0,
                ex?.IsEnabled ? (ex.AdaptationRangeExp?.Y ?? 0) : 0,
                ex?.HighlightsContrast ?? 1,
                ex?.ShadowContrast ?? 1
            );
            globalEV.value = measure(sceneTarget, auto, uniforms.meterEV.value, dt);
            uniforms.glow.value = null;
            uniforms.base.value = sceneTarget.texture;
            uniforms.pass.value = 0;
            uniforms.stepUV.value.set(1 / first.width, 0);
            renderer.setRenderTarget(first);
            renderer.render(quadScene, camera);
            uniforms.pass.value = 1;
            uniforms.base.value = first.texture;
            uniforms.stepUV.value.set(0, 1 / first.height);
            renderer.setRenderTarget(second);
            renderer.render(quadScene, camera);
            if (uniforms.useLocal.value) {
                const range = uniforms.meterEV.value;
                local.render(
                    sceneTarget,
                    second.texture,
                    ex,
                    range.z,
                    range.w,
                    uniforms.strength.value,
                    uniforms.composePower.value
                );
                uniforms.localGrid.value = local.texture;
            }
            uniforms.pass.value = 2;
            uniforms.base.value = sceneTarget.texture;
            uniforms.glow.value = second.texture;
            renderer.setRenderTarget(null);
            renderer.render(quadScene, camera);
        },
    };
}
