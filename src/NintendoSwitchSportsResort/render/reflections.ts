import type { Own, Params } from './types.js';
import type { ResortRenderer } from './gfx/device.js';
import {
    Box3,
    Camera,
    CubeCamera,
    CubeTarget,
    DepthTexture,
    EquirectangularReflectionMapping,
    FloatType,
    HalfFloatType,
    LessEqualDepth,
    LinearMipmapLinearFilter,
    Matrix4,
    Mesh,
    NoBlending,
    PerspectiveCamera,
    PlaneGeometry,
    RenderTarget,
    Scene,
    ShaderMaterial,
    Texture,
    UnsignedIntType,
    Vector2,
} from './gfx/model.js';
import { depthPyramid, reflectionVolume } from './hiz.js';

export function createCourseProbe(
    renderer: ResortRenderer,
    scene: Scene,
    initialSky: Params,
    point: Params,
    materials: Params[],
    own: Own,
    dynamic = false,
    shared?: Params
) {
    if (!point?.Enable || (!materials.length && !dynamic) || !renderer.extensions.has('EXT_color_buffer_float')) return;
    const size = initialSky.reflection.image.height / 2;
    const create = () => new CubeTarget(size, { type: HalfFloatType });
    const target = shared && dynamic ? (shared.probe ??= shared.own(create())) : own(create());
    if (dynamic) {
        target.texture.generateMipmaps = true;
        target.texture.minFilter = LinearMipmapLinearFilter;
    }
    const probe = new CubeCamera(point.Near, point.Far, target),
        p = point.Position;
    probe.position.set(p.X, p.Y, p.Z);
    return (sky = initialSky) => {
        sky.reflection.mapping = EquirectangularReflectionMapping;
        const background = scene.background,
            showSky = sky.mesh.visible,
            shadows = renderer.shadowMap.autoUpdate;
        try {
            renderer.shadowMap.autoUpdate = false;
            if (showSky && sky.mesh.material.visible) scene.background = sky.reflection;
            sky.mesh.visible = false;
            probe.update(renderer, scene);
        } finally {
            sky.mesh.visible = showSky;
            scene.background = background;
            renderer.shadowMap.autoUpdate = shadows;
        }
        for (const mat of materials) {
            if (mat.envMap === target.texture) continue;
            mat.envMap = target.texture;
            mat.needsUpdate = true;
        }
        return target.texture;
    };
}

export function waterReflections(renderer: ResortRenderer) {
    function target() {
        const rt = new RenderTarget(1, 1, { type: HalfFloatType, depthBuffer: true });
        rt.depthTexture = new DepthTexture(
            1,
            1,
            renderer.capabilities.reverseDepthBuffer ? FloatType : UnsignedIntType
        );
        return rt;
    }
    const rays = target(),
        histories = [[target(), target()]];
    const scene = new Scene(),
        camera = new Camera(),
        size = new Vector2();
    const u = {
        current: { value: rays.texture },
        depth: { value: rays.depthTexture },
        previous: { value: null as Texture | null },
        oldDepth: { value: null as Texture | null },
        reconstruct: { value: new Matrix4() },
        reproject: { value: new Matrix4() },
        useHistory: { value: false },
        denoise: { value: false },
    };
    const material = new ShaderMaterial({
        depthFunc: LessEqualDepth,
        depthWrite: true,
        uniforms: u,
        vertexShader: 'varying vec2 coord;void main(){coord=uv;gl_Position=vec4(position.xy,0.,1.);}',
        fragmentShader: `varying vec2 coord;uniform sampler2D current,depth,previous,oldDepth;
      uniform mat4 reconstruct,reproject;uniform bool denoise,useHistory;
      float forwardDepth(float z){
        #ifdef USE_REVERSEDEPTHBUF
            return 1.-z;
        #else
            return z;
        #endif
      }
      void main(){
        gl_FragDepth=texture2D(depth,coord).r;
        float z=forwardDepth(gl_FragDepth);
        if(z>=1.){gl_FragColor=vec4(0.);return;}
        vec2 pixel=1./vec2(textureSize(depth,0));
        float slope=max(fwidth(z)*2.,2.e-6);
        vec4 sum=vec4(0.),lo=vec4(65504.),hi=vec4(0.);float weights=0.;
        for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++){
          if(!denoise && (x!=0 || y!=0))continue;
          vec2 uv=coord+vec2(x,y)*pixel;
          float d=forwardDepth(texture2D(depth,uv).r);
          if(d>=1.)continue;
          float w=float((2-abs(x))*(2-abs(y)))*exp(-abs(z-d)/slope);
          vec4 value=texture2D(current,uv);
          lo=min(lo,value);hi=max(hi,value);sum+=w*value;weights+=w;
        }
        vec4 now=sum/max(.0001,weights);
        if(useHistory){
          vec4 world=reconstruct*vec4(coord*2.-1.,z*2.-1.,1.);
          vec4 old=reproject*vec4(world.xyz/world.w,1.);
          vec3 pos=old.xyz/old.w*.5+.5;
          if(old.w>0. && all(greaterThanEqual(pos,vec3(0.))) && all(lessThanEqual(pos,vec3(1.))) &&
             abs(forwardDepth(texture2D(oldDepth,pos.xy).r)-pos.z)<slope){
            vec4 prior=clamp(texture2D(previous,pos.xy),lo,hi);
            now=mix(now,prior,.5);
          }
        }
        gl_FragColor=now;
      }`,
    });
    const quad = new Mesh(new PlaneGeometry(2, 2), material);
    scene.add(quad);
    const volume = new Box3();
    let pyramid: Params, hierarchical: boolean;
    let waters: Params[] = [],
        groups: Params[][] = [],
        index = 0,
        valid = false;
    return {
        setMaterials(materials: Params[]) {
            waters = materials.map(mat => ({ mat, blend: mat.blending, write: mat.depthWrite }));
            hierarchical = waters.some(({ mat }) => mat.uniforms.hiZRows);
            groups = [
                waters.filter(w => !w.mat.userData.partialCoverage),
                waters.filter(w => w.mat.userData.partialCoverage),
            ].filter(g => g.length);
            if (groups.length === 2 && histories.length === 1) histories.push([target(), target()]);
            if (groups.length < 2 && histories.length === 2) for (const rt of histories.pop()!) rt.dispose();
            valid = false;
        },
        dispose() {
            pyramid?.dispose();
            material.dispose();
            quad.geometry.dispose();
            rays.dispose();
            for (const pair of histories) for (const rt of pair) rt.dispose();
        },
        render(
            world: Scene,
            view: PerspectiveCamera,
            config: Params,
            historyScale: number,
            depth: Texture,
            objects: ReturnType<ResortRenderer['collect']>
        ) {
            if (!config?.Enable || waters.length === 0) return;
            const filter = config.UseTaaUpscale || config.UseDenoise;
            if (hierarchical && !filter) reflectionVolume(volume, view, config.ReflectionFadeRange.Y);
            let trace = false;
            for (const water of waters) {
                const { mat } = water;
                const bounds = mat.userData.reflectionBounds;
                water.trace =
                    mat.visible &&
                    (filter ||
                        !mat.uniforms.hiZRows ||
                        (bounds
                            ? volume.intersectsBox(bounds)
                            : !mat.uniforms.horizonDistance || (volume.min.y <= 0 && volume.max.y >= 0)));
                if (water.trace) trace = true;
                else mat.uniforms.reflectedScene.value = null;
            }
            if (!trace) {
                valid = false;
                return;
            }
            if (hierarchical) {
                pyramid ??= depthPyramid(renderer);
                pyramid.update(depth);
                for (const { mat } of waters) if (mat.uniforms.hiZRows) pyramid.bind(mat.uniforms);
            }
            renderer.getDrawingBufferSize(size);
            const scale = (config.UseTaaUpscale ? 0.5 : 1) * historyScale;
            const width = Math.max(1, Math.ceil(size.x * scale)),
                height = Math.max(1, Math.ceil(size.y * scale));
            if (filter && (rays.width !== width || rays.height !== height)) {
                rays.setSize(width, height);
                valid = false;
            }
            const historyWidth = Math.max(1, Math.ceil(size.x * historyScale)),
                historyHeight = Math.max(1, Math.ceil(size.y * historyScale));
            for (const [j, history] of histories.entries()) {
                if (!groups[j]?.some((w: Params) => w.trace)) continue;
                for (let i = 0; i < (filter ? 2 : 1); i++) {
                    const rt = history[i];
                    if (rt.width !== historyWidth || rt.height !== historyHeight) {
                        rt.setSize(historyWidth, historyHeight);
                        renderer.initRenderTarget(rt);
                        valid = false;
                    }
                }
            }
            for (const water of waters) {
                const mat = water.mat;
                water.visible = mat.visible;
                mat.visible = false;
                mat.uniforms.reflectionPass.value = true;
                mat.uniforms.reflectedScene.value = null;
                mat.blending = NoBlending;
                mat.depthWrite = true;
            }
            try {
                view.layers.set(1);
                u.reconstruct.value.multiplyMatrices(view.matrixWorld, view.projectionMatrixInverse);
                u.useHistory.value = valid && config.UseTaaUpscale;
                u.denoise.value = config.UseDenoise;
                for (const [i, group] of groups.entries()) {
                    if (!group.some((w: Params) => w.trace)) continue;
                    for (const { mat, trace } of group) mat.visible = trace;
                    const raw = histories[i][0];
                    renderer.setRenderTarget(filter ? rays : raw);
                    renderer.render(world, view, objects);
                    if (!filter) {
                        for (const { mat } of group) {
                            mat.uniforms.reflectedScene.value = mat.visible ? raw.texture : null;
                            mat.visible = false;
                        }
                        continue;
                    }
                    const last = histories[i][index],
                        next = histories[i][1 - index];
                    u.previous.value = valid ? last.texture : null;
                    u.oldDepth.value = valid ? last.depthTexture! : null;
                    renderer.setRenderTarget(next);
                    renderer.render(scene, camera);
                    for (const { mat } of group) {
                        mat.uniforms.reflectedScene.value = next.texture;
                        mat.visible = false;
                    }
                }
                index = 1 - index;
                valid = !!filter;
                u.reproject.value.multiplyMatrices(view.projectionMatrix, view.matrixWorldInverse);
            } finally {
                for (const { mat, blend, write, visible } of waters) {
                    mat.uniforms.reflectionPass.value = false;
                    mat.blending = blend;
                    mat.depthWrite = write;
                    mat.visible = visible;
                }
            }
        },
    };
}
