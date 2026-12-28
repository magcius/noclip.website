import type { Params } from './types.js';

export function effectFragment(e: Params, hasSurface: boolean) {
    const id = e.program,
        frame = e.shaderType === 1,
        distorted = e.shaderType === 2;
    const wind = id === 812 || id === 814;
    const leaf = id === 813 || id === 815;
    const mist = id === 413 || id === 417;
    const wake = id === 478 || id === 484,
        spray = id === 479 || id === 480 || id === 481 || id === 485;
    const impact = [479, 480, 481, 490, 508].includes(id);
    const crest = [496, 499, 500, 504, 509, 512, 833].includes(id);
    const waveDissolve = [493, 494, 498, 502].includes(id);
    const dolphin = [824, 827, 830, 831, 832, 833].includes(id);
    const island = (id >= 421 && id <= 486) || dolphin;
    const caveSmoke = id >= 427 && id <= 431;
    const lightShaft = id >= 434 && id <= 437;
    const impactRing = id === 449;
    const falls = id >= 448 && id <= 477;
    const fallMist = id === 451;
    const dissolve = waveDissolve || (falls && !fallMist && ![448, 453, 462, 471].includes(id));
    const droplets = e.texture === 'Water_spl_s_im_02_Fia' || e.texture === 'WaterDrop_Fia';
    const ramp = distorted && e.mask?.endsWith('_Fc');
    const coverage = (name: string, sample: string) => (name?.endsWith('_Fi') ? sample + '.r' : sample + '.a');
    const islandMask = ramp
        ? 'mainTex.a*detail.a'
        : distorted || e.texture?.endsWith('_Dst')
          ? coverage(e.mask, 'aux')
          : [coverage(e.texture, 'mainTex'), ...(e.mask ? [coverage(e.mask, 'aux')] : [])].join('*');
    const threshold =
        impact ||
        crest ||
        [492, 495, 503, 510, 511, 827, 830, 831].includes(id) ||
        (id >= 401 && id <= 406) ||
        id === 412 ||
        id === 416 ||
        id === 414;
    const ring = id === 412 || id === 416;
    const maskOnly = id === 415 || wind;
    const mainOnly = id === 401 || id === 403 || id === 404 || id === 405;
    const paddle = id === 483;
    const sampleColor = e.dropKeys
        ? 'dropColor*(dropParams.y+dot(dropColor,vec3(.298912,.586611,.114478)))'
        : crest
          ? 'color0*(aux.rgb+detail.rgb*detail.rgb)'
          : paddle
            ? 'behind + vec3(foamHighlight)'
            : id === 471
              ? 'color0*mainTex.rgb'
              : caveSmoke
                ? 'mix(color1,color0,pigment)'
                : lightShaft
                  ? 'color0*mainTex.rgb*mainTex.rgb'
                  : island && (e.texture?.endsWith('_Fca') || ramp)
                    ? 'color0*pigment'
                    : frame
                      ? id === 400
                          ? '(color1+color0*aux.rgb*behind)'
                          : 'mix(color1,color0,behind)'
                      : id === 789 || id === 790
                        ? 'color0*(vec3(1.)+pigment)'
                        : wind
                          ? 'color0'
                          : mainOnly
                            ? 'color0*pigment'
                            : 'mix(color1,color0,pigment)';
    return `uniform sampler2D sprite,mask,detailMap,terrainColor,surfaceDepth;
    ${e.colorTrack0 ? 'varying' : 'uniform'} vec3 color0;
    ${e.colorTrack1 ? 'varying' : 'uniform'} vec3 color1;
    ${e.dropKeys ? 'varying vec3 dropParams;' : ''}
    uniform vec3 lightDir,sunLight,skyLight,groundLight;uniform vec2 distortion,fresnel;
    uniform float softRange,softOffset,cutoff;uniform mat4 projectionMatrix;
    ${e.mask3 ? 'uniform sampler2D fourthMap;varying vec2 fourthCoord;' : ''}
    varying vec4 primitive;varying vec2 coord,maskCoord,detailCoord;varying vec3 effectNormal,viewPoint;
    ${e.maskTiles ? 'varying vec4 maskRegion;' : ''}
    ${droplets ? 'varying vec2 particleUv;' : ''}
    varying float fade;varying vec3 tracks;
    void main(){
      vec4 mainTex=${id === 441 ? 'vec4(1.)' : 'texture2D(sprite,coord)'};
      vec2 bend=(${crest ? 'vec2(mainTex.a)' : ring || id === 419 || wake || impactRing ? 'mainTex.rg*mainTex.rg' : 'mainTex.rg'}*2.-1.)*distortion*tracks.z;
      ${
          e.maskTiles
              ? `
      vec2 inset=.5/vec2(textureSize(mask,0));
      vec2 atlasUv=maskRegion.xy+(maskCoord+bend)*maskRegion.zw;
      atlasUv=clamp(atlasUv,maskRegion.xy+inset,maskRegion.xy+maskRegion.zw-inset);`
              : ''
      }
      vec4 aux=${e.mask ? 'texture2D(mask,' + (e.maskTiles ? 'atlasUv' : distorted ? 'maskCoord+bend' : 'maskCoord') + ')' : 'vec4(1.)'};
      vec4 detail=${e.detail ? 'texture2D(detailMap,detailCoord)' : 'vec4(1.)'};
      ${e.dropKeys ? 'vec3 dropColor=texture2D(mask,vec2(mainTex.r*mainTex.r,mainTex.a*dropParams.x)).rgb;' : ''}
      vec3 texColor=${distorted || caveSmoke ? 'aux.rgb' : 'mainTex.rgb'};
      vec3 pigment=${leaf || (island && (ramp || /_Fca?$/.test(e.texture))) ? 'texColor' : 'texColor*texColor'};
      ${id === 404 || spray || impact || id === 792 ? 'pigment*=aux.rgb*aux.rgb;' : ''}
      ${e.detail && !ramp ? (wake ? 'pigment+=detail.rgb*detail.rgb;' : 'pigment*=detail.rgb*detail.rgb;') : ''}
      float maskValue=${e.dropKeys ? 'mainTex.a*dropParams.z' : crest ? 'aux.a*detail.a' : island ? islandMask : id === 400 ? 'aux.r' : distorted || maskOnly ? 'aux.a' : e.mask ? 'mainTex.a*aux.a' : 'mainTex.a'}*primitive.a;
      ${droplets && !e.dropKeys && !crest && !dolphin ? 'maskValue*=texture2D(sprite,particleUv).a;' : ''}
      ${id === 830 ? 'maskValue*=detail.a;' : ''}
      ${ring ? 'maskValue*=detail.a;' : ''}
      ${impactRing ? 'maskValue*=detail.a*texture2D(fourthMap,fourthCoord).a;' : ''}
      ${wake && e.mask3 ? 'maskValue*=texture2D(fourthMap,fourthCoord).a;' : ''}
      float alpha=${
          impactRing
              ? 'clamp(tracks.y*clamp(4.*(maskValue-tracks.x),0.,1.),0.,1.)'
              : dissolve
                ? 'clamp((maskValue-tracks.x)*tracks.y,0.,1.)'
                : id === 788
                  ? 'clamp(tracks.y*(maskValue-tracks.x),0.,1.)'
                  : id === 789 || id === 790
                    ? 'clamp(tracks.x*tracks.y*maskValue,0.,1.)'
                    : threshold
                      ? 'clamp(tracks.y*clamp((maskValue-tracks.x)*4.,0.,1.),0.,1.)'
                      : mist
                        ? 'clamp(tracks.y*(maskValue-tracks.x),0.,1.)'
                        : id === 400 || fallMist || caveSmoke
                          ? 'clamp(maskValue*tracks.x*tracks.y,0.,1.)'
                          : 'clamp(maskValue*tracks.x,0.,1.)'
      }*fade;
      ${
          caveSmoke || fallMist
              ? `
      vec2 rim=${fallMist ? 'maskCoord' : '2.*maskCoord'}-1.;
      alpha*=${fallMist ? 'mainTex.r' : 'detail.r*detail.r'}*(1.-smoothstep(${fallMist ? '.64' : '.42'},1.,dot(rim,rim)));`
              : ''
      }
      vec3 n=normalize(effectNormal);float facing=abs(dot(n,normalize(viewPoint)));
      ${e.fresnel ? 'alpha*=smoothstep(fresnel.x,fresnel.y,facing);' : ''}
      ${hasSurface && (frame || e.softDepth > 0) ? 'vec2 screen=gl_FragCoord.xy/vec2(textureSize(surfaceDepth,0));' : ''}
      ${
          hasSurface && e.softDepth > 0
              ? `float z=texture2D(surfaceDepth,screen).r;
        #ifndef USE_REVERSEDEPTHBUF
            z=2.*z-1.;
        #endif
        float distanceBehind=projectionMatrix[3][3]==1. ?
            (projectionMatrix[3][2]-z)/projectionMatrix[2][2] :
            projectionMatrix[3][2]/(z+projectionMatrix[2][2]);
        float separation=distanceBehind+viewPoint.z-softOffset*(1.-aux.g);
        alpha*=clamp(separation/softRange,0.,1.);`
              : ''
      }
      ${
          paddle
              ? `float ripple=mainTex.r*aux.r*detail.r;
        alpha*=detail.r;
        bend=vec2(dFdx(ripple),dFdy(ripple))*color0.r/vec2(textureSize(sprite,0));
        float foamHighlight=pow(clamp(ripple,0.,1.),4.)*tracks.z;`
              : ''
      }
      ${e.renderState?.alphaTest === false ? 'if(fade<=0.)discard;' : 'if(alpha<=cutoff)discard;'}
      ${frame ? (hasSurface ? 'vec3 behind=texture2D(terrainColor,clamp(screen+vec2(bend.x,-bend.y),0.,1.)).rgb;' : 'vec3 behind=texColor;') : ''}
      vec3 color=${sampleColor}*primitive.rgb;
      ${
          !(frame || ring || id === 471 || (island && (e.blend === 1 || e.blend === 4)))
              ? `vec3 nw=normalize(transpose(mat3(viewMatrix))*n);
        vec3 ambient=mix(groundLight,skyLight,.5+.5*nw.y);
        color*=.31830988618*(ambient+.25*sunLight*max(0.,dot(nw,lightDir)));`
              : ''
      }
      ${lightShaft ? 'color*=clamp((transpose(mat3(viewMatrix))*normalize(viewPoint)).y,0.,1.);' : ''}
      gl_FragColor=vec4(color,alpha);
      #include <colorspace_fragment>
    }`;
}
