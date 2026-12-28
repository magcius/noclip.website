import type { MarkTextures, Own, Params, Shader, TextureLookup } from './types.js';
import {
    AdditiveBlending,
    BufferGeometry,
    ClampToEdgeWrapping,
    Color,
    DoubleSide,
    Euler,
    Float32BufferAttribute,
    FrontSide,
    Group,
    InstancedBufferAttribute,
    InstancedMesh,
    MathUtils,
    MirroredRepeatWrapping,
    NoBlending,
    NormalBlending,
    Object3D,
    PerspectiveCamera,
    PlaneGeometry,
    Quaternion,
    RepeatWrapping,
    ShaderMaterial,
    Triangle,
    Vector2,
    Vector3,
    Vector4,
} from './gfx/model.js';
import { effectFragment } from './particle-shader.js';

export function effectLighting(env: Params, sun: Vector3) {
    const radiance = (rgb: Params, power: number) => new Color(rgb.R, rgb.G, rgb.B).multiplyScalar(power);
    return {
        lightDir: { value: sun },
        sunLight: { value: radiance(env.MainLightDiffuseColor, env.MainLightIntensity) },
        skyLight: { value: radiance(env.BakeHemisphereLightSkyColor, env.BakeHemisphereLightIntensity) },
        groundLight: { value: radiance(env.BakeHemisphereLightGroundColor, env.BakeHemisphereLightIntensity) },
    };
}

export function particleSpinOrder(billboard: number, source: Params) {
    return billboard === 6 && !source?.vatRow ? 'zyx' : 'xyz';
}

function spinMesh(billboard: number, source: Params) {
    const plane = { x: 'yz', y: 'zx', z: 'xy' };
    return [...particleSpinOrder(billboard, source)]
        .map(axis => {
            const uv = plane[axis as keyof typeof plane];
            return `local.${uv}=r${axis}*local.${uv};n.${uv}=r${axis}*n.${uv};`;
        })
        .join('\n');
}

export function addCourseEffects(
    data: Params,
    locators: Params[],
    root: Object3D,
    texture: TextureLookup,
    own: Own,
    clock: Params,
    terrain: Params,
    camera: PerspectiveCamera,
    wind: Params,
    groundDistance: { value: number },
    env: Params,
    sun: Vector3,
    streamTextures: MarkTextures | null,
    lighting = effectLighting(env, sun)
) {
    const updates: ((time: number) => void)[] = [];
    const wakeMeshes = new Map(),
        world = new Vector3();
    locators = [
        ...locators,
        ...['GlfWind01', 'GlfWind02', 'GlfWindLeaf01']
            .filter(set => data.sets[set])
            .map(set => ({
                set,
                position: [0, 0, 0],
                rotation: [0, 0, 0],
                air: true,
            })),
    ];
    for (const locator of locators) {
        const base = new Group();
        base.position.fromArray(locator.position);
        const binding = locator.key ? data.locators[locator.key] : null;
        if (!binding && !locator.set) continue;
        if (!binding?.translationOnly) {
            if (locator.scale) base.scale.fromArray(locator.scale);
            base.rotation.set(...(locator.rotation as [number, number, number]), 'ZYX');
        }
        if (binding) {
            base.position.add(new Vector3(...binding.offset).applyQuaternion(base.quaternion));
            base.quaternion.multiply(
                new Quaternion().setFromEuler(new Euler(...(binding.rotate as [number, number, number]), 'ZYX'))
            );
        }
        (locator.parent ?? root).add(base);
        const set = binding?.set ?? locator.set;
        const effectClock = locator.trigger ? { value: 0 } : clock;
        const emitters = data.sets[set];
        let emitterRoot = base;
        if (binding?.turn) {
            const { frames, radians } = binding.turn;
            emitterRoot = new Group();
            base.add(emitterRoot);
            updates.push((t: number) => {
                emitterRoot.rotation.y = (((t * 60) % frames) / frames) * radians;
            });
        }
        const caveSmoke = emitters.some((e: Params) => e.program >= 427 && e.program <= 431);
        const smokeFade = caveSmoke ? { value: 1 } : null;
        const lastFrame = locator.trigger
            ? Math.max(...emitters.map((e: Params) => e.start + (e.duration ?? Infinity) + e.life))
            : 0;
        if (streamTextures || locator.trigger || smokeFade) {
            const refs = [
                ...new Set<string>(
                    emitters.flatMap((e: Params) => [e.texture, e.detail, e.mask, e.mask3]).filter(Boolean)
                ),
            ];
            updates.push((time: number) => {
                if (locator.trigger) {
                    const age = time - locator.trigger.started;
                    base.visible = age >= 0 && age * 60 <= lastFrame;
                    if (!base.visible) return;
                    effectClock.value = age;
                }
                if (!base.parent?.visible) return;
                const distance = base.getWorldPosition(world).distanceTo(camera.position);
                base.visible = !(locator.display > 0 && distance > locator.display);
                if (smokeFade && locator.display > 0)
                    smokeFade.value = 1 - MathUtils.smoothstep(distance, locator.display * 0.65, locator.display);
                if (base.visible) streamTextures?.(refs, distance);
            });
        }
        if (locator.wake && wakeMeshes.has(set)) {
            for (const mesh of wakeMeshes.get(set)) base.add(own(mesh.clone()));
            continue;
        }
        if (locator.wake) wakeMeshes.set(set, base.children);
        for (const e of emitters) {
            const refract = e.shaderType === 1;
            if (refract && !terrain) continue;
            const source = data.geometry[e.model];
            const billboardMesh = source && e.billboard === 0;
            const emitterPlane = !source && e.billboard === 4;
            const g = own(source ? new BufferGeometry() : new PlaneGeometry(1, 1));
            if (source) {
                g.setAttribute('position', new Float32BufferAttribute(source.position, 3));
                g.setAttribute('uv', new Float32BufferAttribute(source.uv, 2));
                g.setIndex(source.index);
                if (source.normal) g.setAttribute('normal', new Float32BufferAttribute(source.normal, 3));
                else g.computeVertexNormals();
                if (source.color) g.setAttribute('effectColor', new Float32BufferAttribute(source.color, 4));
                if (source.vatRow) g.setAttribute('vatRow', new Float32BufferAttribute(source.vatRow, 1));
            }
            const interval = Math.max(1, e.interval + 1);
            const finite = locator.trigger && e.duration != null;
            const count =
                binding?.turn && e.shape === 2
                    ? e.divideCircle
                    : finite
                      ? Math.floor(e.rate * Math.ceil(e.duration / interval))
                      : e.infinite
                        ? e.rate
                        : Math.ceil(e.life / interval) * e.rate;
            const keyArray = (keys: Params) =>
                Array.from({ length: 8 }, (_, j) => new Vector4(...keys[Math.min(j, keys.length - 1)]));
            const intensity = e.colorScale * (binding?.turn ? (e.program === 442 ? 0.32 : 0.5) : 1);
            const colorUniforms: Shader['uniforms'] = {},
                colorDeclarations = [],
                colorAssignments = [];
            for (const channel of [0, 1]) {
                const track = e['colorTrack' + channel];
                if (!track?.keys.length) continue;
                const name = 'color' + channel,
                    table = name + 'Keys';
                const keys = keyArray(track.keys);
                for (const key of keys) {
                    key.x *= intensity;
                    key.y *= intensity;
                    key.z *= intensity;
                }
                colorUniforms[table] = { value: keys };
                colorDeclarations.push('uniform vec4 ' + table + '[8]; varying vec3 ' + name + ';');
                const count = track.keys.length;
                const value =
                    track.mode === 3
                        ? `${table}[min(${count - 1}, int((phaseSeed.x*.5+.5)*${count}.))].rgb`
                        : `sampleKeys(${table},phase)`;
                colorAssignments.push(name + '=' + value + ';');
            }
            const opaque = e.renderState?.blend === false;
            const additive = e.blend === 1;
            const repeats = e.scroll.flatMap((s: Params) => [s.repeat & 1 ? 2 : 1, s.repeat & 2 ? 2 : 1]);
            const flipAxes = e.scroll.flatMap((s: Params) => [Number(s.flipU), Number(s.flipV)]);
            const uvOrigin = new Vector4(...e.scroll[0].offset, ...e.scroll[1].offset);
            if (e.model === 'Mdl_water_im_01' && e.mask === 'Water_nami_u_im_01_Fia') uvOrigin.w *= -1;
            const spin = e.spin,
                angles = (key: string) =>
                    new Vector3(...spin[key].map((v: number, i: number) => (spin.axes[i] ? v : 0)));
            function sampler(name: string, i: number) {
                if (!name) return null;
                const wrapping = [MirroredRepeatWrapping, RepeatWrapping, ClampToEdgeWrapping, ClampToEdgeWrapping];
                const [wrapS, wrapT] = e.wrap[i].map((w: number) => wrapping[w]);
                const original = texture(name);
                if (original.userData.flightSampler) return original.userData.flightSampler(wrapS, wrapT);
                const tex = own(original.clone());
                tex.wrapS = wrapS;
                tex.wrapT = wrapT;
                original.userData.ready.then(
                    () => {
                        tex.needsUpdate = true;
                    },
                    () => {}
                );
                return tex;
            }
            const mat = own(
                new ShaderMaterial({
                    transparent: !opaque,
                    side: e.program === 441 ? FrontSide : DoubleSide,
                    depthTest: e.renderState?.depthTest ?? true,
                    depthWrite: e.renderState?.depthWrite ?? false,
                    blending: opaque ? NoBlending : additive ? AdditiveBlending : NormalBlending,
                    uniforms: {
                        clock: effectClock,
                        ...(smokeFade ? { smokeFade } : {}),
                        ...colorUniforms,
                        ...(e.dropKeys ? { dropTable: { value: keyArray(e.dropKeys) } } : {}),
                        orbitSpeed: { value: e.orbit?.radiansPerFrame ?? 0 },
                        fieldMotion: {
                            value: new Vector4(
                                ...(e.fluctuation?.amplitude ?? [0, 0, 0]),
                                Math.max(1, e.fluctuation?.interval ?? 1)
                            ),
                        },
                        ...(e.fluctuation
                            ? {
                                  fieldWeights: { value: new Vector4(...(e.fluctuation.weights ?? [4, 3, 2, 1.5])) },
                                  fieldCycles: {
                                      value: new Vector4(...(e.fluctuation.cycles ?? [0.6, 0.42, 0.23, 0.15])),
                                  },
                              }
                            : {}),
                        life: { value: e.life },
                        randomLife: { value: e.lifeRandom },
                        sprite: { value: sampler(e.texture, 0) },
                        terrainColor: { value: terrain?.texture ?? null },
                        velocityScale: { value: 1 },
                        alphaKeys: { value: keyArray(e.alpha) },
                        alpha1Keys: { value: keyArray(e.alpha1) },
                        paramKeys: { value: keyArray(e.shaderKeys.length ? e.shaderKeys : [[1, 1, 1, 0]]) },
                        sizeKeys: { value: keyArray(e.scaleKeys.length ? e.scaleKeys : [[1, 1, 1, 0]]) },
                        uv0: { value: new Vector4(...e.uv0) },
                        uv1: { value: new Vector4(...e.uv1) },
                        nearFade: { value: new Vector2(...(e.nearFade ?? [-2, -1])) },
                        farFade: { value: new Vector2(...(e.farFade ?? [1e8, 2e8])) },
                        uvOrigin: { value: uvOrigin },
                        uvRandom: { value: new Vector4(...e.scroll[0].random, ...e.scroll[1].random) },
                        repeats: { value: new Vector4(...repeats) },
                        randomFlip: { value: new Vector4(...flipAxes) },
                        uvAngle: {
                            value: new Vector4(
                                ...e.scroll.map((s: Params) => s.rotation),
                                ...e.scroll.map((s: Params) => s.rotationAdd)
                            ),
                        },
                        spinStart: { value: angles('initial') },
                        spinRandom: { value: angles('random') },
                        spinStep: { value: angles('step') },
                        spinStepRandom: { value: angles('stepRandom') },
                        mask: { value: sampler(e.mask, 1) },
                        detailMap: { value: e.detail?.endsWith('_Vsp') ? texture(e.detail) : sampler(e.detail, 2) },
                        detailTransform: { value: new Vector4(...e.uv2) },
                        ...(e.mask3
                            ? {
                                  fourthMap: { value: sampler(e.mask3, 3) },
                                  fourthTransform: { value: new Vector4(...e.uv3) },
                                  fourthOffset: { value: new Vector2(...e.uv3Offset) },
                              }
                            : {}),
                        detailOffset: { value: new Vector2(...e.uv2Offset) },
                        color0: { value: new Color(...e.color).multiplyScalar(intensity) },
                        color1: { value: new Color(...e.color1).multiplyScalar(intensity) },
                        distortion: { value: new Vector2(...e.distortion) },
                        softRange: { value: e.softDepth },
                        softOffset: { value: e.softOffset ?? 0 },
                        surfaceDepth: { value: terrain?.depthTexture ?? null },
                        fresnel: { value: new Vector2(...(e.fresnel ?? [0, 1])) },
                        cutoff: { value: e.renderState?.alphaRef ?? e.alphaThreshold },
                        ...lighting,
                        gravity: { value: new Vector3(...e.gravity) },
                    },
                    vertexShader: `attribute vec3 initialVelocity;attribute vec${e.alphaFadeIn ? 3 : 2} spawn;attribute vec4 phaseSeed;uniform vec4 uvOrigin,uvRandom,repeats,randomFlip,uvAngle,detailTransform;
          uniform vec2 detailOffset;
          ${colorDeclarations.join('\n')}
          ${e.dropKeys ? 'uniform vec4 dropTable[8];varying vec3 dropParams;' : ''}
          ${source?.vatRow ? 'attribute float vatRow;uniform sampler2D detailMap;' : ''}
          ${e.mask3 ? 'uniform vec2 fourthOffset;uniform vec4 fourthTransform;varying vec2 fourthCoord;' : ''}
          uniform vec3 spinStart,spinRandom,spinStep,spinStepRandom;
          mat2 rotate2(float a){float c=cos(a),s=sin(a);return mat2(c,s,-s,c);}
          ${source?.color ? 'attribute vec4 effectColor;' : ''} varying vec4 primitive;varying vec2 coord,maskCoord,detailCoord;varying float fade;
          varying vec3 effectNormal,viewPoint,tracks;
          ${e.maskTiles ? 'varying vec4 maskRegion;' : ''}
          ${e.texture === 'Water_spl_s_im_02_Fia' || e.texture === 'WaterDrop_Fia' ? 'varying vec2 particleUv;' : ''}
          uniform vec4 alphaKeys[8],alpha1Keys[8],paramKeys[8],sizeKeys[8],uv0,uv1;uniform vec2 nearFade,farFade;uniform float velocityScale;
          vec3 sampleKeys(vec4 keys[8],float p){
            vec3 v=keys[0].xyz;
            for(int i=1;i<8;i++){float span=keys[i].w-keys[i-1].w;if(span>0.)v=mix(v,keys[i].xyz,clamp((p-keys[i-1].w)/span,0.,1.));}
            return v;
          }
          uniform float clock,life,randomLife,orbitSpeed;uniform vec3 gravity;uniform vec4 fieldMotion;
          ${smokeFade ? 'uniform float smokeFade;' : ''}
          ${
              e.fluctuation
                  ? `uniform vec4 fieldWeights,fieldCycles;
          vec3 fieldAt(vec3 phase) {
            vec3 result=vec3(0.);
            for(int i=0;i<4;i++) result+=fieldWeights[i]*sin(phase*(6.283184/fieldCycles[i]));
            return result;
          }`
                  : ''
          }
          void main(){
            float age=${locator.air || locator.trigger ? 'clock*60.-spawn.x' : 'mod(clock*60.+spawn.x,life)'};
            ${locator.trigger && !finite ? 'if(age>=0.) age=mod(age,life);' : ''}
            float duration=max(1.,life-spawn.y*randomLife);
            float phase=clamp(age/duration,0.,1.);fade=step(0.,age)*${e.infinite ? '1.' : 'step(age,duration)'};
            ${
                smokeFade
                    ? `
            fade*=smokeFade/${Math.max(1, count).toFixed(1)};`
                    : ''
            }
            ${e.alphaFadeIn ? `fade*=clamp((clock*60.-spawn.z)/${e.alphaFadeIn.toFixed(1)},0.,1.);` : ''}
            ${colorAssignments.join('\n')}
            ${e.dropKeys ? 'dropParams=sampleKeys(dropTable,phase);' : ''}
            tracks=vec3(sampleKeys(alphaKeys,phase).x,sampleKeys(alpha1Keys,phase).x,sampleKeys(paramKeys,phase).x);
            primitive=${source?.color ? 'effectColor' : 'vec4(1.)'};
            vec3 drift=${e.infinite && !locator.air ? 'vec3(0.)' : 'initialVelocity*clamp(age,0.,duration)*velocityScale+0.5*gravity*pow(clamp(age,0.,duration),2.)'};
            ${
                e.fluctuation
                    ? `vec3 seedPhase=phaseSeed.xyz*.5+.5;
            float particleAge=${e.infinite ? 'max(0.,clock*60.-spawn.x)' : 'age'};
            drift+=fieldMotion.xyz*(fieldAt(seedPhase+particleAge/fieldMotion.w)-fieldAt(seedPhase));`
                    : ''
            }
            ${locator.air ? 'drift=mat3(instanceMatrix)*drift/max(length(instanceMatrix[2].xyz),.0001);' : ''}
            vec3 size=sampleKeys(sizeKeys,phase);
            vec3 angles=spinStart+spinRandom*phaseSeed.xyz+(spinStep+spinStepRandom*phaseSeed.yzw)*${e.infinite && locator.kind === 'spin' ? 'max(age,0.)' : 'clamp(age,0.,duration)'};
            ${(spin.waves ?? [])
                .map((w: Params) => {
                    const axis = 'xyz'[w.axis],
                        number = (v: number) => Number(v).toExponential(8);
                    const phase =
                        '((clock*60.-spawn.x+' +
                        number(w.offset) +
                        ')/' +
                        number(w.period) +
                        '+(.5+.5*phaseSeed.' +
                        axis +
                        ')*' +
                        number(w.randomPhase) +
                        ')';
                    return 'angles.' + axis + '+=sin(6.2831853*' + phase + ')*' + number(w.amplitude * Math.PI) + ';';
                })
                .join('\n')}
            ${e.reverseSpin?.some(Boolean) ? `angles*=mix(vec3(1.),sign(phaseSeed.yzw),vec3(${e.reverseSpin.map((v: number) => (v ? '1.' : '0.')).join(',')}));` : ''}
            vec3 local=position*size,n=normal;
            ${
                source?.vatRow
                    ? `ivec2 dims=textureSize(detailMap,0);float frame=mod(age*.5,float(dims.x));int y=int(vatRow);
              local=size*mix(texelFetch(detailMap,ivec2(int(frame),y),0).xyz,texelFetch(detailMap,ivec2((int(frame)+1)%dims.x,y),0).xyz,fract(frame));`
                    : ''
            }
            mat2 rx=rotate2(angles.x),ry=rotate2(angles.y),rz=rotate2(angles.z);
            ${
                (e.billboard === 5 || e.billboard === 6) && e.program !== 442 && e.program !== 444
                    ? `
            vec3 dimensions=vec3(length(instanceMatrix[0].xyz),length(instanceMatrix[1].xyz),length(instanceMatrix[2].xyz));
            local*=dimensions;n/=max(dimensions,vec3(.00001));
            ${spinMesh(e.billboard, source)}
            vec3 velocity=initialVelocity;
            ${e.orbit ? `velocity+=orbitSpeed*cross(${['vec3(1.,0.,0.)', 'vec3(0.,1.,0.)', 'vec3(0.,0.,1.)'][e.orbit.axis]},instanceMatrix[3].xyz);` : ''}
            vec3 axis=length(velocity)>.00001?normalize(velocity):vec3(0.,1.,0.);
            ${
                e.billboard === 5
                    ? `
            axis=normalize(mat3(instanceMatrix)*axis);
            vec3 reference=transpose(mat3(viewMatrix))*vec3(0.,0.,1.);
            if(abs(dot(axis,reference))>.9999)reference=vec3(0.,1.,0.);`
                    : 'vec3 reference=abs(axis.y)>.9999?vec3(0.,1.,.001):vec3(0.,1.,0.);'
            }
            vec3 sideAxis=normalize(cross(axis,reference));
            mat3 basis=mat3(sideAxis,axis,cross(sideAxis,axis));
            n=basis*n;vec4 point=vec4(instanceMatrix[3].xyz+basis*local,1.);`
                    : `
            local.zx=ry*local.zx;local.xy=rz*local.xy;local.yz=rx*local.yz;
            n.zx=ry*n.zx;n.xy=rz*n.xy;n.yz=rx*n.yz;
            vec4 point=instanceMatrix*vec4(local,1.);`
            }
            ${
                e.orbit
                    ? `mat2 orbit=rotate2(orbitSpeed*(clock*60.+spawn.x));
                    point.${['yz', 'zx', 'xy'][e.orbit.axis]}=orbit*point.${['yz', 'zx', 'xy'][e.orbit.axis]};
                    n.${['yz', 'zx', 'xy'][e.orbit.axis]}=orbit*n.${['yz', 'zx', 'xy'][e.orbit.axis]};`
                    : ''
            }
            ${
                e.program === 442
                    ? `vec4 mv=modelViewMatrix*vec4(instanceMatrix[3].xyz,1.);
                        vec3 axis=normalize(modelViewMatrix[2].xyz);
                        vec3 across=cross(axis,vec3(0.,0.,1.));
                        across/=max(length(across),1.e-5);
                        mv.xyz+=across*local.x*length(instanceMatrix[0].xyz)
                            +axis*(.5-local.y)*length(instanceMatrix[1].xyz);
                        n=dot(across,across)>0. ? cross(across,axis) : vec3(1.,0.,0.);`
                    : e.program === 444
                      ? 'vec4 mv=modelViewMatrix*instanceMatrix*vec4(position,1.);n=normal;'
                      : billboardMesh
                        ? `vec4 anchor=modelViewMatrix*vec4(instanceMatrix[3].xyz+drift,1.);
                        mat3 axes=mat3(modelViewMatrix)*mat3(instanceMatrix);
                        vec3 dimensions=vec3(length(axes[0]),length(axes[1]),length(axes[2]));
                        vec4 mv=anchor+vec4(local*dimensions,0.);`
                        : source && e.billboard === 7
                          ? `vec4 anchor=modelMatrix*vec4(instanceMatrix[3].xyz+drift,1.);
                        vec3 up=normalize(modelMatrix[1].xyz);
                        vec3 towards=cameraPosition-anchor.xyz;
                        vec3 sideways=cross(up,towards);
                        vec3 right=length(sideways)>1.e-5?normalize(sideways):normalize(modelMatrix[0].xyz);
                        mat3 frame=mat3(right,up,cross(right,up));
                        vec3 scale=vec3(length(modelMatrix[0].xyz),length(modelMatrix[1].xyz),length(modelMatrix[2].xyz));
                        vec4 mv=viewMatrix*vec4(anchor.xyz+frame*((point.xyz-instanceMatrix[3].xyz)*scale),1.);
                        n=mat3(viewMatrix)*frame*mat3(instanceMatrix)*n;`
                          : source
                            ? 'vec4 mv=modelViewMatrix*vec4(point.xyz+drift,1.);'
                            : emitterPlane
                              ? `vec3 offset=point.xyz-instanceMatrix[3].xyz;
                        vec4 mv=modelViewMatrix*vec4(instanceMatrix[3].xyz+vec3(offset.x,offset.z,-offset.y)+drift,1.);`
                              : 'vec4 mv=modelViewMatrix*vec4(instanceMatrix[3].xyz+drift,1.);mv.xy+=local.xy*vec2(length(instanceMatrix[0].xyz),length(instanceMatrix[1].xyz));'
            }
            viewPoint=mv.xyz;
            effectNormal=${e.program === 442 || billboardMesh || (source && e.billboard === 7) ? 'n' : e.billboard === 5 || e.billboard === 6 ? 'normalMatrix*n' : source ? 'normalMatrix*mat3(instanceMatrix)*n' : emitterPlane ? 'normalMatrix*vec3(n.x,n.z,-n.y)' : 'vec3(0.,0.,1.)'};
            float fadeDepth=${billboardMesh ? '-anchor.z' : '-mv.z'};
            fade*=smoothstep(nearFade.x,nearFade.y,fadeDepth)*(1.-smoothstep(farFade.x,farFade.y,fadeDepth));
            float uvAge=${e.infinite ? 'clock*60.' : 'age'};
            vec4 inputUv=mix(vec4(uv,uv),1.-vec4(uv,uv),step(vec4(0.),phaseSeed)*randomFlip);
            vec2 rotation=uvAngle.xy+uvAngle.zw*uvAge;
            vec4 st=vec4(rotate2(rotation.x)*(inputUv.xy-.5)+.5,rotate2(rotation.y)*(inputUv.zw-.5)+.5);
            st=st*repeats*vec4(uv0.zw,uv1.zw)-vec4(uv0.xy,uv1.xy)*uvAge+uvOrigin+uvRandom*phaseSeed;
            ${e.texture === 'Water_spl_s_im_02_Fia' || e.texture === 'WaterDrop_Fia' ? 'particleUv=uv;' : ''}
            ${
                e.maskTiles
                    ? `vec2 tiles=vec2(${e.maskTiles.map((n: number) => n.toFixed(1)).join(',')});
            vec2 tile=min(floor((phaseSeed.zw*.5+.5)*tiles),tiles-1.);
            maskRegion=vec4(tile,1.,1.)/tiles.xyxy;`
                    : ''
            }
            coord=st.xy;maskCoord=st.zw;detailCoord=uv*detailTransform.zw-uvAge*detailTransform.xy+detailOffset;
            ${e.mask3 ? 'fourthCoord=uv*fourthTransform.zw-uvAge*fourthTransform.xy+fourthOffset;' : ''}
            gl_Position=projectionMatrix*mv;
            ${
                locator.air
                    ? `
            #ifdef USE_REVERSEDEPTHBUF
                gl_Position.z=min(gl_Position.z,gl_Position.w);
            #else
                gl_Position.z=max(gl_Position.z,-gl_Position.w);
            #endif`
                    : ''
            }
          }`,
                    fragmentShader: effectFragment(e.detail?.endsWith('_Vsp') ? { ...e, detail: null } : e, !!terrain),
                })
            );
            const mesh = own(new InstancedMesh(g, mat, count)),
                spawn = [],
                velocity: number[] = [],
                seeds = [];
            const local = new Object3D();
            const direction = new Vector3(),
                radial = new Vector3(),
                jitter = new Vector3();
            const volume = e.volume;
            const volumeScale = volume && new Vector3(...volume.scale);
            const triangles: [number, Triangle][] = [];
            let totalArea = 0;
            if (volume?.points) {
                const vertices = volume.points.map((p: number[]) => new Vector3(...p));
                for (let k = 0; k < volume.indices.length; k += 3) {
                    const triangle = new Triangle(
                        ...(volume.indices.slice(k, k + 3).map((i: number) => vertices[i]) as [
                            Vector3,
                            Vector3,
                            Vector3,
                        ])
                    );
                    totalArea += triangle.getArea();
                    triangles.push([totalArea, triangle]);
                }
            }
            let maxVelocity = 0;
            mesh.position.fromArray(e.position);
            mesh.rotation.set(...(e.rotation as [number, number, number]), 'ZYX');
            mesh.scale.fromArray(e.scale);
            if (e.program === 441) {
                local.rotation.x = spin.initial[0];
                mat.uniforms.spinStart.value.setScalar(0);
            }
            for (let j = 0; j < count; j++) {
                const angle =
                    e.startAngle + e.sweep * (e.shape === 2 ? (j % e.divideCircle) / e.divideCircle : Math.random());
                const dx = e.line ? 0 : Math.sin(angle),
                    dz = e.line ? 1 : Math.cos(angle);
                radial.set(dx, 0, dz);
                if (e.line) local.position.set(0, 0, (Math.random() - 0.5 * (1 + e.line.center)) * e.line.length);
                else if (volume && e.shape === 11) {
                    local.position
                        .random()
                        .multiplyScalar(2)
                        .subScalar(1)
                        .multiply(jitter.fromArray(e.radius))
                        .multiply(volumeScale);
                } else if (totalArea > 0) {
                    const area = Math.random() * totalArea;
                    const [, triangle] = triangles.find(([end]) => end >= area)!;
                    const edge = Math.sqrt(Math.random());
                    local.position
                        .lerpVectors(triangle.b, triangle.c, Math.random())
                        .lerp(triangle.a, 1 - edge)
                        .multiply(volumeScale);
                } else {
                    const filled = volume && (e.shape === 3 || e.shape === 9);
                    const inner = filled ? 1 - volume.fill : 1;
                    const radius = filled ? Math.sqrt(MathUtils.lerp(inner * inner, 1, Math.random())) : 1;
                    local.position.set(
                        e.shape ? e.radius[0] * dx * radius : 0,
                        volume && e.shape === 9 ? (2 * Math.random() - 1) * e.radius[1] : 0,
                        e.shape ? e.radius[2] * dz * radius : 0
                    );
                    if (volume) local.position.multiply(volumeScale);
                    if (filled && e.shape === 3) radial.multiplyScalar(radius);
                }
                if (volume && e.positionRandom)
                    local.position.addScaledVector(
                        jitter.randomDirection(),
                        Math.cbrt(Math.random()) * e.positionRandom
                    );
                local.rotation.y = e.shape && !e.line && e.billboard !== 6 ? Math.PI + angle : 0;
                local.scale.fromArray(e.size);
                local.updateMatrix();
                mesh.setMatrixAt(j, local.matrix);
                spawn.push(
                    locator.air ? -1e8 : (locator.trigger ? e.start : 0) + Math.floor(j / e.rate) * interval,
                    Math.random()
                );
                if (e.alphaFadeIn) spawn.push((locator.frame ?? 0) + e.start);
                seeds.push(...Array.from({ length: 4 }, () => Math.random() * 2 - 1));
                direction.fromArray(e.velocity);
                direction.addScaledVector(radial, e.radialSpeed);
                direction.toArray(velocity, j * 3);
                maxVelocity = Math.max(maxVelocity, direction.length());
            }
            g.setAttribute('initialVelocity', new InstancedBufferAttribute(new Float32Array(velocity), 3));
            g.setAttribute('spawn', new InstancedBufferAttribute(new Float32Array(spawn), e.alphaFadeIn ? 3 : 2));
            g.setAttribute('phaseSeed', new InstancedBufferAttribute(new Float32Array(seeds), 4));
            mesh.computeBoundingSphere();
            if (e.program === 442) mesh.boundingSphere!.radius += e.size[1] / 2;
            if (e.orbit) {
                mesh.boundingSphere!.radius += mesh.boundingSphere!.center.length();
                mesh.boundingSphere!.center.set(0, 0, 0);
            }
            mesh.boundingSphere!.radius +=
                e.life * maxVelocity + e.life * e.life * new Vector3(...e.gravity).length() * 0.5;
            if (locator.air) {
                const links = data.windLinks.filter((l: Params) => l.set === locator.set);
                const ages = g.getAttribute('spawn'),
                    randoms = g.getAttribute('phaseSeed'),
                    volume = new Vector3(...e.radius);
                const randomOffset = new Vector3(),
                    lastEye = camera.position.clone(),
                    anchor = new Vector3();
                let lastAngle = -1,
                    lastSpeed = -1,
                    cursor = 0,
                    nextBirth = 0,
                    liveUntil = 0,
                    previousFrame: number | null = null;
                const curve = (entry: Params) => {
                    if (!entry) return 1;
                    const [[x0, y0], [x1, y1]] = entry.points,
                        x = entry.driver === 'GolfWindStrength' ? wind.speed : groundDistance.value;
                    return MathUtils.lerp(y0, y1, MathUtils.clamp((x - x0) / (x1 - x0), 0, 1));
                };
                mesh.frustumCulled = false;
                updates.push((t: number) => {
                    const frame = t * 60;
                    const previous = previousFrame ?? frame;
                    previousFrame = frame;
                    const from = anchor.copy(lastEye);
                    lastEye.copy(camera.position);
                    if (lastSpeed !== wind.speed || lastAngle !== wind.angle) {
                        for (let j = 0; j < count; j++) ages.setX(j, -1e8);
                        ages.needsUpdate = true;
                        nextBirth = frame;
                        liveUntil = 0;
                        lastSpeed = wind.speed;
                        lastAngle = wind.angle;
                    }
                    mesh.visible = frame < liveUntil;
                    const link = links.find(
                        (l: Params) =>
                            l.min <= wind.speed &&
                            wind.speed <= l.max &&
                            l.bearing === Math.round((wind.angle * 180) / Math.PI)
                    );
                    const frequency = link ? curve(link.interval) * curve(link.rate) : 0;
                    if (frequency <= 0) {
                        nextBirth = frame;
                        return;
                    }
                    if (frame < nextBirth) return;
                    const heading = Math.PI - link.rotation;
                    mat.uniforms.velocityScale.value = curve(link.velocity);
                    const step = interval / frequency;
                    if (
                        frame - previous > e.life ||
                        from.distanceToSquared(camera.position) > (volume.length() + e.positionRandom) ** 2
                    )
                        nextBirth = frame;
                    nextBirth = Math.max(nextBirth, previous);
                    while (nextBirth <= frame) {
                        local.rotation.set(0, heading, 0);
                        local.position.set(0, 0, 0);
                        if (e.shape === 10 || e.shape === 11) {
                            local.position.random().multiplyScalar(2).subScalar(1);
                            if (e.shape === 10) {
                                const k = Math.floor(Math.random() * 3);
                                local.position.setComponent(k, Math.sign(local.position.getComponent(k)));
                            }
                            local.position.multiply(volume);
                        }
                        if (e.positionRandom > 0)
                            local.position.addScaledVector(
                                randomOffset.randomDirection(),
                                Math.cbrt(Math.random()) * e.positionRandom
                            );
                        local.position.applyAxisAngle(base.up, heading).add(from);
                        local.position.addScaledVector(
                            randomOffset.subVectors(camera.position, from),
                            Math.min(1, (nextBirth - previous) / Math.max(0.0001, frame - previous))
                        );
                        local.updateMatrix();
                        mesh.setMatrixAt(cursor, local.matrix);
                        randoms.setXYZW(
                            cursor,
                            Math.random() * 2 - 1,
                            Math.random() * 2 - 1,
                            Math.random() * 2 - 1,
                            Math.random() * 2 - 1
                        );
                        ages.setXY(cursor, nextBirth, Math.random());
                        cursor = (cursor + 1) % count;
                        liveUntil = nextBirth + e.life;
                        nextBirth += step;
                    }
                    mesh.visible = true;
                    ages.needsUpdate = true;
                    randoms.needsUpdate = true;
                    mesh.instanceMatrix.needsUpdate = true;
                });
            }
            mesh.name = e.name;
            mesh.layers.set(opaque ? 0 : 2);
            emitterRoot.add(mesh);
        }
    }
    return (t: number) => {
        for (const update of updates) update(t);
    };
}
