import {GfxProgram} from "../../gfx/platform/GfxPlatformImpl";
import {GfxRenderCache} from "../../gfx/render/GfxRenderCache";
import {
    GfxBlendFactor,
    GfxBlendMode,
    GfxChannelWriteMask,
    GfxDevice,
} from "../../gfx/platform/GfxPlatform";
import IBIOSScene from "../IBIOSScene";
import {GfxRenderInstList} from "../../gfx/render/GfxRenderInstManager";
import {DeviceProgram} from "../../Program";
import {GfxShaderLibrary} from "../../gfx/helpers/GfxShaderLibrary";
import {vec4} from "gl-matrix";
import {fullscreenMegaState, makeMegaState} from "../../gfx/helpers/GfxMegaStateDescriptorHelpers";
import {fillVec4v} from "../../gfx/helpers/UniformBufferHelpers";

class FullscreenColorProgram extends DeviceProgram {
    public static ub_ColorParams = 0;

    public override vert = GfxShaderLibrary.fullscreenVS;
    public override frag = `
layout(std140) uniform ub_ColorParams {
    vec4 u_PremultipliedRGBA;
};

void main() {
    gl_FragColor = u_PremultipliedRGBA;
}
`;
}

export default class FullscreenColorGeometry {
    private readonly gfxProgram: GfxProgram;

    constructor(cache: GfxRenderCache) {
        this.gfxProgram = cache.createProgram(new FullscreenColorProgram());
    }

    public destroy(device: GfxDevice): void {
    }

    public draw(biosScene: IBIOSScene, instList: GfxRenderInstList, premultipliedColor: vec4){
        const renderInst = biosScene.renderHelper.renderInstManager.newRenderInst();

        renderInst.setMegaStateFlags(makeMegaState({
            attachmentsState: [
                {
                    channelWriteMask: GfxChannelWriteMask.AllChannels,
                    rgbBlendState: {
                        blendMode: GfxBlendMode.Add,
                        blendSrcFactor: GfxBlendFactor.One,
                        blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha
                    },
                    alphaBlendState: {
                        blendMode: GfxBlendMode.Add,
                        blendSrcFactor: GfxBlendFactor.One,
                        blendDstFactor: GfxBlendFactor.OneMinusSrcAlpha
                    }
                }
            ],
        }, fullscreenMegaState));
        renderInst.setBindingLayouts([{ numUniformBuffers: 1, numSamplers: 0 }]);
        renderInst.setDrawCount(3);

        renderInst.setGfxProgram(this.gfxProgram);

        const blitParams = renderInst.allocateUniformBufferF32(FullscreenColorProgram.ub_ColorParams, 4);
        fillVec4v(blitParams, 0, premultipliedColor);

        instList.submitRenderInst(renderInst);
    }
}
