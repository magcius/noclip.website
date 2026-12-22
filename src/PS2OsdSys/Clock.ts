import {BIOSModule, DrawParams, StableStateOps} from "./BIOSModule";
import {lerp, MathConstants, Vec3Zero} from "../MathHelpers";
import IBIOSScene from "./IBIOSScene";
import {mat4, vec2, vec3, vec4} from "gl-matrix";
import {GfxRenderInstList} from "../gfx/render/GfxRenderInstManager";
import {assert, assertExists, nArray} from "../util";
import {
    GfxrAttachmentSlot,
    GfxrGraphBuilder,
    GfxrRenderTargetID,
    GfxrResolveTextureID
} from "../gfx/render/GfxRenderGraph";
import {
    makeBackbufferDescSimple,
    opaqueBlackFullClearRenderPassDescriptor,
    standardFullClearRenderPassDescriptor
} from "../gfx/helpers/RenderGraphHelpers";
import {ResourceID} from "./ResourceIDs";
import {OpeningModule, OverallOpeningState} from "./Opening";
import {extractVec4FromArrayTable, extractVec4sFromArrayTable} from "./Util";

const scratchVec: vec3 = vec3.create();
const scratchMtx: mat4 = mat4.create();

const NUM_CRYSTALS = 12;
const NUM_ORBS = 7;

const RGBA_WHITE: vec4 = [0x80, 0x80, 0x80, 0x80];

function cyclicUInt16LPF(current: number, target: number, coef: number): number {
    // Temporarily make signed for seamless interpolation at unsigned overflow.
    return ((current << 16 >> 16) + ((target - current) << 16 >> 16) * coef) << 16 >>> 16;
}

function cyclicUInt16Lerp(a: number, b: number, t: number): number {
    if (Math.abs(b - a) <= 0x7fff)
        return lerp(a, b, t);
    if (a < b)
        return lerp(a + 0x10000, b, t);
    return lerp(a, b + 0x10000, t);
}

interface ClockCrystalStableState {
    crystalLengthScale: number;
    crystalFillInterp: number;
    refractionRGBA: vec4;
    flowRGBA: vec4;
}

function makeClockCrystalStableState(): ClockCrystalStableState {
    return {
        crystalLengthScale: 0,
        crystalFillInterp: 0,
        refractionRGBA: vec4.create(),
        flowRGBA: vec4.create(),
    }
}

function copyClockCrystalStableState(to: ClockCrystalStableState, from: ClockCrystalStableState) {
    to.crystalLengthScale = from.crystalLengthScale;
    to.crystalFillInterp = from.crystalFillInterp;
    vec4.copy(to.refractionRGBA, from.refractionRGBA);
    vec4.copy(to.flowRGBA, from.flowRGBA);
}

function interpolateClockCrystalStableState(out: ClockCrystalStableState, a: ClockCrystalStableState, b: ClockCrystalStableState, alpha: number) {
    out.crystalLengthScale = lerp(a.crystalLengthScale, b.crystalLengthScale, alpha);
    out.crystalFillInterp = lerp(a.crystalFillInterp, b.crystalFillInterp, alpha);
    vec4.lerp(out.refractionRGBA, a.refractionRGBA, b.refractionRGBA, alpha);
    vec4.lerp(out.flowRGBA, a.flowRGBA, b.flowRGBA, alpha);
}

const DEBUG_COLOR_TABLE: vec4[] = [
    [0x80, 0x0, 0x0, 0x80],
    [0x80, 0x40, 0x0, 0x80],
    [0x80, 0x80, 0x0, 0x80],
    [0x0, 0x80, 0x0, 0x80],
    [0x0, 0x80, 0x80, 0x80],
    [0x0, 0x0, 0x80, 0x80],
    [0x80, 0x0, 0x80, 0x80],
];

/**
 * Any animated variables directly used in drawing should be kept here
 * and linear interpolated with the previous to resolve the stable tick results
 */
interface StableState {
    frameCounter: number;
    bgColorBias: vec3;
    bgScrollAnim: number;
    crystalStates: ClockCrystalStableState[];
    mainCrystalRefractionRGBA: vec4;
    mainCrystalReflectionRGBA: vec4;
    activeHourIdx: number;
    minuteRotationUint16: number;
    topHourBaseRotationUint16: number;
    twelveHourProgressUint16: number;
    hourProgressUint16: number;
    minuteProgressUint16: number;
    minuteProgressUnfilteredUint16: number;
    orbLocalY: number;
    orbAlphaLerp: number;
    orbMainLerp: number;
    orbInterpState: OrbInterpState;
    vignetteLerp: number;
}

const STABLE_STATE_OPS: StableStateOps<StableState> = {
    makeStableState: () => {
        return {
            frameCounter: 0,
            bgColorBias: vec3.create(),
            bgScrollAnim: 0,
            crystalStates: nArray(NUM_CRYSTALS, makeClockCrystalStableState),
            mainCrystalRefractionRGBA: vec4.create(),
            mainCrystalReflectionRGBA: vec4.create(),
            activeHourIdx: 0,
            minuteRotationUint16: 0,
            topHourBaseRotationUint16: 0,
            twelveHourProgressUint16: 0,
            hourProgressUint16: 0,
            minuteProgressUint16: 0,
            minuteProgressUnfilteredUint16: 0,
            orbLocalY: 0,
            orbAlphaLerp: 0,
            orbMainLerp: 0,
            orbInterpState: OrbInterpState.Idle,
            vignetteLerp: 0,
        };
    },

    copyStableState: (to: StableState, from: StableState) => {
        to.frameCounter = from.frameCounter;
        vec3.copy(to.bgColorBias, from.bgColorBias);
        to.bgScrollAnim = from.bgScrollAnim;
        for (let i = 0; i < NUM_CRYSTALS; ++i)
            copyClockCrystalStableState(to.crystalStates[i], from.crystalStates[i]);
        vec4.copy(to.mainCrystalRefractionRGBA, from.mainCrystalRefractionRGBA);
        vec4.copy(to.mainCrystalReflectionRGBA, from.mainCrystalReflectionRGBA);
        to.activeHourIdx = from.activeHourIdx;
        to.minuteRotationUint16 = from.minuteRotationUint16;
        to.topHourBaseRotationUint16 = from.topHourBaseRotationUint16;
        to.twelveHourProgressUint16 = from.twelveHourProgressUint16;
        to.hourProgressUint16 = from.hourProgressUint16;
        to.minuteProgressUint16 = from.minuteProgressUint16;
        to.minuteProgressUnfilteredUint16 = from.minuteProgressUnfilteredUint16;
        to.orbLocalY = from.orbLocalY;
        to.orbAlphaLerp = from.orbAlphaLerp;
        to.orbMainLerp = from.orbMainLerp;
        to.orbInterpState = from.orbInterpState;
        to.vignetteLerp = from.vignetteLerp;
    },

    interpolateStableState: (out: StableState, a: StableState, b: StableState, alpha: number) => {
        out.frameCounter = lerp(a.frameCounter, b.frameCounter, alpha);
        vec3.lerp(out.bgColorBias, a.bgColorBias, b.bgColorBias, alpha);
        out.bgScrollAnim = lerp(a.bgScrollAnim, b.bgScrollAnim, alpha);
        for (let i = 0; i < NUM_CRYSTALS; ++i)
            interpolateClockCrystalStableState(out.crystalStates[i], a.crystalStates[i], b.crystalStates[i], alpha);
        vec4.lerp(out.mainCrystalRefractionRGBA, a.mainCrystalRefractionRGBA, b.mainCrystalRefractionRGBA, alpha);
        vec4.lerp(out.mainCrystalReflectionRGBA, a.mainCrystalReflectionRGBA, b.mainCrystalReflectionRGBA, alpha);
        out.activeHourIdx = a.activeHourIdx;
        out.minuteRotationUint16 = cyclicUInt16Lerp(a.minuteRotationUint16, b.minuteRotationUint16, alpha);
        out.topHourBaseRotationUint16 = a.topHourBaseRotationUint16;
        out.twelveHourProgressUint16 = cyclicUInt16Lerp(a.twelveHourProgressUint16, b.twelveHourProgressUint16, alpha);
        out.hourProgressUint16 = cyclicUInt16Lerp(a.hourProgressUint16, b.hourProgressUint16, alpha);
        out.minuteProgressUint16 = cyclicUInt16Lerp(a.minuteProgressUint16, b.minuteProgressUint16, alpha);
        out.minuteProgressUnfilteredUint16 = cyclicUInt16Lerp(a.minuteProgressUnfilteredUint16, b.minuteProgressUnfilteredUint16, alpha);
        out.orbLocalY = lerp(a.orbLocalY, b.orbLocalY, alpha);
        out.orbAlphaLerp = lerp(a.orbAlphaLerp, b.orbAlphaLerp, alpha);
        out.orbMainLerp = lerp(a.orbMainLerp, b.orbMainLerp, alpha);
        out.orbInterpState = a.orbInterpState;
        out.vignetteLerp = lerp(a.vignetteLerp, b.vignetteLerp, alpha);
    }
};

enum LerpState {
    DoneDecreasing,
    Increasing,
    DoneIncreasing,
    Decreasing
}

class LerpController {
    private currentTicks: number = 0;
    private atEndpoint: boolean = false;
    private state: LerpState = LerpState.DoneDecreasing;
    constructor(private durationTicks: number = 0) {
    }

    public getDurationTicks(): number {
        return this.durationTicks;
    }

    public setDurationTicks(ticks: number): void {
        this.durationTicks = ticks;
    }

    public getCurrentTicks(): number {
        return this.currentTicks;
    }

    public lerpValue(value: number): number {
        assert(this.durationTicks !== 0);
        return this.currentTicks * value / this.durationTicks >> 0;
    }

    public getFloatValue(): number {
        assert(this.durationTicks !== 0);
        return this.currentTicks / this.durationTicks;
    }

    public isInState(state: LerpState): boolean {
        return state === this.state;
    }

    public isAtEndpoint(): boolean {
        return this.atEndpoint;
    }

    public reset() {
        this.state = LerpState.DoneDecreasing;
        this.currentTicks = 0;
        this.atEndpoint = false;
    }

    public conditionallyStartIncreasing() {
        if (this.state === LerpState.DoneDecreasing) {
            this.currentTicks = 0;
            this.state = LerpState.Increasing;
            this.atEndpoint = true;
        }
    }

    public conditionallyStartDecreasing() {
        if (this.state === LerpState.DoneIncreasing) {
            this.currentTicks = this.durationTicks;
            this.state = LerpState.Decreasing;
            this.atEndpoint = true;
        }
    }

    public tick() {
        this.atEndpoint = false;
        if (this.state === LerpState.Increasing) {
            this.currentTicks += 1;
            if (this.currentTicks === this.durationTicks) {
                this.atEndpoint = true;
                this.state = LerpState.DoneIncreasing;
            }
        } else if (this.state === LerpState.Decreasing) {
            this.currentTicks -= 1;
            if (this.currentTicks === 0) {
                this.atEndpoint = true;
                this.state = LerpState.DoneDecreasing;
            }
        }
    }
}

enum OrbInterpState {
    Idle,
    Increasing,
    IncreasingWithTrigger,
    Decreasing,
    Four
}

function incrementallySeekRGBAToTarget(rgba: vec4, target: vec4, delta: number): boolean {
    let changed = false;
    for (let i = 0; i < 4; ++i) {
        if (rgba[i] !== target[i]) {
            if (rgba[i] < target[i])
                rgba[i] += delta;
            else
                rgba[i] -= delta;
            changed = true;
        }
    }
    return !changed;
}

interface BaseRenderBlock {
    texScrollStep: number;
    objMtx: mat4;
}

function makeBaseRenderBlock(): BaseRenderBlock {
    return {
        texScrollStep: 0,
        objMtx: mat4.create(),
    };
}

function copyBaseRenderBlock(to: BaseRenderBlock, from: BaseRenderBlock) {
    to.texScrollStep = from.texScrollStep;
    mat4.copy(to.objMtx, from.objMtx);
}

interface CrystalRenderBlock extends BaseRenderBlock {
    objScale: vec3;
    refractionRGBA: vec4;
    viewDotScale: number;
    refractBumpRGBA: vec4;
    stScroll: vec2;
    refraction: number;
    flowRGBA: vec4;
    bumpRGBA: vec4;
}

function makeCrystalRenderBlock(): CrystalRenderBlock {
    return {
        ...makeBaseRenderBlock(),
        objScale: vec3.create(),
        refractionRGBA: vec4.create(),
        viewDotScale: 0,
        refractBumpRGBA: vec4.create(),
        stScroll: vec2.create(),
        refraction: 0,
        flowRGBA: vec4.create(),
        bumpRGBA: vec4.create()
    };
}

function copyCrystalRenderBlock(to: CrystalRenderBlock, from: CrystalRenderBlock) {
    copyBaseRenderBlock(to, from);
    vec3.copy(to.objScale, from.objScale);
    vec4.copy(to.refractionRGBA, from.refractionRGBA);
    to.viewDotScale = from.viewDotScale;
    vec4.copy(to.refractBumpRGBA, from.refractBumpRGBA);
    vec2.copy(to.stScroll, from.stScroll);
    to.refraction = from.refraction;
    vec4.copy(to.flowRGBA, from.flowRGBA);
    vec4.copy(to.bumpRGBA, from.bumpRGBA);
}

abstract class BaseRenderObject {
    public zOffset: number = 0;
    protected setZOffset(objMtx: mat4, viewMtx: mat4) {
        vec3.transformMat4(scratchVec, Vec3Zero, objMtx);
        scratchVec[0] = -scratchVec[0];
        vec3.transformMat4(scratchVec, scratchVec, viewMtx);
        this.zOffset = scratchVec[2];
    }
}

class OrbRenderObject extends BaseRenderObject {
    block: BaseRenderBlock = makeBaseRenderBlock();
    orbIdx: number = -1;

    public setOrb(template: BaseRenderBlock, viewMatrix: mat4, orbIdx: number) {
        this.setZOffset(template.objMtx, viewMatrix);
        copyBaseRenderBlock(this.block, template);
        this.orbIdx = orbIdx;
    }
}

class CrystalRenderObject extends BaseRenderObject {
    block: CrystalRenderBlock = makeCrystalRenderBlock();
    scaleInterp: number = 0;
    boostRefractionRgba: vec4 = vec4.create();
    boostViewDotScale: number = 0;
    reflectionRgba: vec4 = vec4.create();

    public setCrystal(scaleInterp: number, template: CrystalRenderBlock, viewMatrix: mat4,
                      boostRefractionRgba: vec4, boostViewDotScale: number, reflectionRgba: vec4) {
        this.setZOffset(template.objMtx, viewMatrix);
        copyCrystalRenderBlock(this.block, template);
        this.boostViewDotScale = boostViewDotScale;
        this.scaleInterp = scaleInterp;
        vec4.copy(this.boostRefractionRgba, boostRefractionRgba);
        vec4.copy(this.reflectionRgba, reflectionRgba);
    }
}

const CRYSTAL_Y_TRANSLATE: vec3 = [0, 20, 0];

interface RenderPassResolveBinding {
    bindingName: string,
    id: GfxrResolveTextureID,
}

/**
 * Immediate-like render graph abstraction which accumulates render instances and
 * stages resolves and passes per-render-target.
 *
 * The crystal refractive draws use this to maintain onscreen and offscreen render targets.
 * Crystal passes need to flexibly attach offscreen -> offscreen or offscreen -> onscreen.
 * This is difficult to manage directly because the contents of each pass varies
 * due to depth sorting of the crystals with the orb sprites.
 */
class RenderTargetStateTracker {
    private instList: GfxRenderInstList = new GfxRenderInstList(null);
    private debugName: string = "";
    private resolveBindings: RenderPassResolveBinding[] = [];
    private hasBeenInitialized: boolean = false;

    constructor(private readonly colorTargetID: GfxrRenderTargetID,
                private readonly depthTargetID: GfxrRenderTargetID,
                private readonly biosScene: IBIOSScene) {
    }

    public getInstList(): GfxRenderInstList { return this.instList; }

    public setDebugName(name: string) { this.debugName = name; }

    public flushRenderPass(builder: GfxrGraphBuilder, ensureInitialized: boolean = false) {
        if (this.instList.renderInsts.length === 0 && (!ensureInitialized || this.hasBeenInitialized))
            return;

        builder.pushPass((pass) => {
            const resolveBindings = this.resolveBindings;
            this.resolveBindings = [];
            const instList = this.instList;
            this.instList = new GfxRenderInstList(null);

            pass.setDebugName(this.debugName);
            pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, this.colorTargetID);
            pass.attachRenderTargetID(GfxrAttachmentSlot.DepthStencil, this.depthTargetID);

            for (let i = 0; i < resolveBindings.length; ++i) {
                pass.attachResolveTexture(resolveBindings[i].id);
            }

            pass.exec((passRenderer, scope) => {
                for (let i = 0; i < resolveBindings.length; ++i) {
                    const resolveBinding = resolveBindings[i];
                    instList.resolveLateSamplerBinding(resolveBinding.bindingName, {
                        gfxTexture: scope.getResolveTextureForID(resolveBinding.id),
                        gfxSampler: this.biosScene.clampSampler
                    });
                }
                instList.drawOnPassRenderer(this.biosScene.renderHelper.renderCache, passRenderer);
            });
        });

        this.hasBeenInitialized = true;
    }

    public resolveRenderPass(builder: GfxrGraphBuilder): GfxrResolveTextureID {
        this.flushRenderPass(builder, true);
        return builder.resolveRenderTarget(this.colorTargetID);
    }

    public resolveFrom(builder: GfxrGraphBuilder, resolveSource: RenderTargetStateTracker, bindingName: string) {
        this.flushRenderPass(builder);
        this.resolveBindings.push({
            bindingName,
            id: resolveSource.resolveRenderPass(builder)
        });
    }

    public resolveFromSelf(builder: GfxrGraphBuilder, bindingName: string) {
        this.resolveFrom(builder, this, bindingName);
    }
}

// History buffer increased from the original's 50.
// Aliasing is much more noticeable with higher resolution and potentially higher frame rate.
const ORB_LINE_HISTORY_LEN = 192;

interface OrbLineHistory {
    lastFrame: number,
    translationHistory: vec3[],
    translationHistoryCur: number,
    firstHistoryCycleFilled: boolean,
    orbLineSegs: vec3[];
    orbLineColorSegs: vec4[];
}

function makeOrbLineHistory(): OrbLineHistory {
    return {
        lastFrame: -2,
        translationHistory: [],
        translationHistoryCur: -1,
        firstHistoryCycleFilled: false,
        orbLineSegs: nArray(ORB_LINE_HISTORY_LEN * 2, vec3.create),
        orbLineColorSegs: nArray(ORB_LINE_HISTORY_LEN * 2, vec4.create)
    };
}

interface ClockDrawParams extends DrawParams {
    /** Final composition (what the user sees) */
    onscreenStateTracker: RenderTargetStateTracker,

    /** Full crystals (Offscreen 1 refraction source) */
    offscreen0StateTracker: RenderTargetStateTracker,

    /** Crystal backfaces only (Onscreen refraction source) */
    offscreen1StateTracker: RenderTargetStateTracker,

    clipFromWorldMatrix: mat4,
    clipFromWorldMatrixInv: mat4,
}

const BG_BIAS_INTERP_TICKS = 40;
const CONFIG_CUBES_INTERP_TICKS = 40;
const SOME_OTHER_INTERP_TICKS = 10;
const VIGNETTE_INTERP_TICKS = 80;
const ORB_ALPHA_INTERP_TICKS = 256;
const CRYSTAL_LENGTH_SCALE_INTERP_TICKS = 1;

export class ClockModule extends BIOSModule<StableState> {
    private frameCounter: number = 0;
    private eyeDirection: vec3 = vec3.create();
    private eyeUpDirection: vec3 = vec3.create();
    private cameraPosition: vec3 = vec3.create();

    private configModeLerp: LerpController = new LerpController(BG_BIAS_INTERP_TICKS + CONFIG_CUBES_INTERP_TICKS + SOME_OTHER_INTERP_TICKS);
    private vignetteLerp: LerpController = new LerpController(VIGNETTE_INTERP_TICKS);
    private orbInterpMidTriggerOffset = this.vignetteLerp.getDurationTicks();
    private perOrbInterp: number[] = nArray(NUM_ORBS, () => 0);

    private bgColorBiasLerp: LerpController = new LerpController(BG_BIAS_INTERP_TICKS);

    private conditionallyIncreaseBGBias() {
        if (this.bgColorBiasLerp.isInState(LerpState.DoneDecreasing)) {
            this.bgColorBiasLerp.conditionallyStartIncreasing();
        }
    }

    private conditionallyDecreaseBGBias() {
        if (this.bgColorBiasLerp.isInState(LerpState.DoneIncreasing)) {
            this.bgColorBiasLerp.conditionallyStartDecreasing();
        }
    }

    private tickBG() {
        this.bgColorBiasLerp.tick();
        if (!this.bgColorBiasLerp.isInState(LerpState.DoneDecreasing)) {
            this.tickStableState.bgColorBias[0] = this.bgColorBiasLerp.lerpValue(40);
            this.tickStableState.bgColorBias[1] = this.tickStableState.bgColorBias[0];
            this.tickStableState.bgColorBias[2] = this.tickStableState.bgColorBias[0];
        }
        this.tickStableState.bgScrollAnim += 1;
    }

    private drawBG(clockDrawParams: ClockDrawParams) {
        clockDrawParams.offscreen0StateTracker.setDebugName("BG Draw Pass 0");
        this.biosScene.clockBGGeometry.draw(this.biosScene, clockDrawParams.offscreen0StateTracker.getInstList(),
            this.drawStableState.bgColorBias, this.drawStableState.bgScrollAnim);

        clockDrawParams.offscreen1StateTracker.setDebugName("BG Draw Pass 1");
        this.biosScene.clockBGGeometry.draw(this.biosScene, clockDrawParams.offscreen1StateTracker.getInstList(),
            this.drawStableState.bgColorBias, this.drawStableState.bgScrollAnim);

        clockDrawParams.onscreenStateTracker.resolveFrom(clockDrawParams.builder, clockDrawParams.offscreen0StateTracker, "offscreen");
        clockDrawParams.onscreenStateTracker.setDebugName("BG Color Correct Pass");
        this.biosScene.fullscreenBlitGeometry.draw(this.biosScene, clockDrawParams.onscreenStateTracker.getInstList(),
            [55/128, 40/128, 60/128, 1], { gfxTexture: null, gfxSampler: null, lateBinding: "offscreen" }, false);
    }

    private incrementClockCrystalColors(inactiveHourRefractionRGBA: vec4,
                                        mainRefractionRGBA: vec4,
                                        activeHourReflectionRGBA: vec4,
                                        inactiveHourFlowRGBA: vec4,
                                        mainReflectionRGBA: vec4,
                                        activeHourFlowRGBA: vec4) {
        for (let i = 0; i < NUM_CRYSTALS; ++i) {
            if (i === this.tickStableState.activeHourIdx) {
                incrementallySeekRGBAToTarget(this.tickStableState.crystalStates[i].refractionRGBA, activeHourReflectionRGBA, 1);
                incrementallySeekRGBAToTarget(this.tickStableState.crystalStates[i].flowRGBA, activeHourFlowRGBA, 1);
            } else {
                incrementallySeekRGBAToTarget(this.tickStableState.crystalStates[i].refractionRGBA, inactiveHourRefractionRGBA, 1);
                incrementallySeekRGBAToTarget(this.tickStableState.crystalStates[i].flowRGBA, inactiveHourFlowRGBA, 1);
            }
        }
        incrementallySeekRGBAToTarget(this.tickStableState.mainCrystalRefractionRGBA, mainRefractionRGBA, 1);
        incrementallySeekRGBAToTarget(this.tickStableState.mainCrystalReflectionRGBA, mainReflectionRGBA, 1);
    }

    private hourRefractionColorTable: vec4[] = nArray(5, vec4.create);
    private mainRefractionColorTable: vec4[] = nArray(2, vec4.create);
    private initRefractionColorTables() {
        extractVec4sFromArrayTable(this.hourRefractionColorTable, this.biosScene.binConsts.HOUR_REFRACTION_COLOR_TABLE);
        extractVec4sFromArrayTable(this.mainRefractionColorTable, this.biosScene.binConsts.MAIN_REFRACTION_COLOR_TABLE);
    }

    private nextHourRefractionColor8FrameCounter: number = 0;
    private nextHourRefractionColorCur: number = 0;
    private getNextHourRefractionColor(out: vec4) {
        if (this.nextHourRefractionColor8FrameCounter++ >= 8) {
            this.nextHourRefractionColor8FrameCounter = 0;
            if (incrementallySeekRGBAToTarget(out, this.hourRefractionColorTable[this.nextHourRefractionColorCur], 1)) {
                this.nextHourRefractionColorCur = (this.nextHourRefractionColorCur + 1) % this.hourRefractionColorTable.length;
            }
        }
    }

    private nextMainRefractionColor8FrameCounter: number = 0;
    private nextMainRefractionColorCur: number = 0;
    private getMainRefractionColor(out: vec4) {
        if (this.nextMainRefractionColor8FrameCounter++ >= 8) {
            this.nextMainRefractionColor8FrameCounter = 0;
            if (incrementallySeekRGBAToTarget(out, this.mainRefractionColorTable[this.nextMainRefractionColorCur], 1)) {
                this.nextMainRefractionColorCur = (this.nextMainRefractionColorCur + 1) % this.mainRefractionColorTable.length;
            }
        }
    }

    private inactiveHourRefractionRGBA: vec4 = [0x2D, 0x55, 0x66, 0x80];
    private activeHourRefractionRGBA: vec4 = [0x0, 0x0, 0x0, 0x0];
    private mainRefractionRGBA: vec4 = [0x0, 0x0, 0x0, 0x0];
    private inactiveHourFlowRGBA: vec4 = [0x3C, 0x3C, 0x3C, 0x80];
    private mainReflectionRGBA: vec4 = [0x3C, 0x3C, 0x3C, 0x80];
    private activeHourFlowRGBA: vec4 = [0x80, 0x80, 0x80, 0x1E];
    private tickClockCrystalColors() {
        this.getNextHourRefractionColor(this.inactiveHourRefractionRGBA);
        vec4.copy(this.activeHourRefractionRGBA, this.inactiveHourRefractionRGBA);
        vec4.set(this.mainRefractionRGBA, 0xA7, 0xD9, 0xFF, 0x0);
        this.getMainRefractionColor(this.mainRefractionRGBA);
        for (let i = 0; i < 3; ++i) {
            this.activeHourRefractionRGBA[i] = (this.mainRefractionRGBA[i] + this.inactiveHourRefractionRGBA[i]) >> 1;
        }
        this.incrementClockCrystalColors(this.inactiveHourRefractionRGBA, this.mainRefractionRGBA,
            this.activeHourRefractionRGBA, this.inactiveHourFlowRGBA, this.mainReflectionRGBA, this.activeHourFlowRGBA);
    }

    private getCurrentSecondsFloat(): number {
        return this.currentSeconds + this.currentMilliseconds / 1000.0;
    }

    private getCurrentMinutesFloat(): number {
        return this.currentMinutes + this.getCurrentSecondsFloat() / 60.0;
    }

    private getCurrentHoursFloat(): number {
        return this.currentHours + this.getCurrentMinutesFloat() / 60.0;
    }

    private orbLocalYScale: number = 0;
    private targetOrbLocalYScale: number = 1;
    private tickDisplayModeInterp() {
        this.orbLocalYScale += (this.targetOrbLocalYScale - this.orbLocalYScale) * 0.1;
    }

    private remainingHourFraction: number = 0;
    private remainingHourFraction_2: number = 0;
    private hourProgressFraction: number = 0;
    private tickClockProgressValues() {
        this.tickStableState.activeHourIdx = (this.getCurrentHoursFloat() >>> 0) % NUM_CRYSTALS;

        const topHourBaseRotationTarget = ((this.tickStableState.activeHourIdx << 16) / NUM_CRYSTALS) >>> 0;
        if (Math.abs(this.tickStableState.minuteRotationUint16 << 16 >> 16) <= 200)
            this.tickStableState.topHourBaseRotationUint16 = topHourBaseRotationTarget;
        else
            this.tickStableState.topHourBaseRotationUint16 = cyclicUInt16LPF(this.tickStableState.topHourBaseRotationUint16, topHourBaseRotationTarget, 0.1);

        const minuteRotationTarget = (this.getCurrentSecondsFloat() * 65536.0 / 60.0) >>> 0;
        this.tickStableState.minuteRotationUint16 = cyclicUInt16LPF(this.tickStableState.minuteRotationUint16, minuteRotationTarget, 0.1);

        const twelveHourProgressTarget = (this.getCurrentHoursFloat() * 65536.0 / 12.0) >>> 0;
        this.tickStableState.twelveHourProgressUint16 += ((twelveHourProgressTarget - this.tickStableState.twelveHourProgressUint16) * 0.1) >> 0;

        const minuteProgressTarget = (this.getCurrentSecondsFloat() * 65536.0 / 60.0) >>> 0;
        this.tickStableState.minuteProgressUint16 = cyclicUInt16LPF(this.tickStableState.minuteProgressUint16, minuteProgressTarget, 0.1);

        this.remainingHourFraction = 1.0 - this.getCurrentMinutesFloat() / 60.0;
        this.remainingHourFraction_2 = this.remainingHourFraction;

        this.tickStableState.hourProgressUint16 = this.getCurrentMinutesFloat() * 65536.0 / 60.0;
        this.tickStableState.minuteProgressUnfilteredUint16 = minuteProgressTarget;

        this.tickStableState.orbLocalY = (this.hourProgressFraction * 7.25 + 10.0) * this.orbLocalYScale;
        this.hourProgressFraction += ((1 - this.remainingHourFraction_2) - this.hourProgressFraction) * 0.005;
    }

    private initClockProgressValues() {
        this.tickStableState.activeHourIdx = (this.getCurrentHoursFloat() >>> 0) % NUM_CRYSTALS;
        this.tickStableState.twelveHourProgressUint16 = (this.getCurrentHoursFloat() * 65536.0 / 12.0) >>> 0;
        this.tickStableState.minuteProgressUint16 = (this.getCurrentSecondsFloat() * 65536.0 / 60.0) >>> 0;
        this.tickStableState.topHourBaseRotationUint16 = ((this.tickStableState.activeHourIdx << 16) / NUM_CRYSTALS) >>> 0;
        this.tickStableState.minuteRotationUint16 = (this.getCurrentSecondsFloat() * 65536.0 / 60.0) >>> 0;

        this.tickStableState.hourProgressUint16 = this.getCurrentMinutesFloat() * 65536.0 / 60.0;
        this.tickStableState.minuteProgressUnfilteredUint16 = this.tickStableState.minuteProgressUint16;

        this.remainingHourFraction = 1.0 - this.getCurrentMinutesFloat() / 60.0;
        this.remainingHourFraction_2 = this.remainingHourFraction;
        this.hourProgressFraction = 0;
        this.tickStableState.orbLocalY = (this.hourProgressFraction * 7.25 + 10.0) * this.orbLocalYScale;
    }

    private tickClockProgressInternal() {
        this.tickClockProgressValues();
        this.tickClockCrystalColors();
    }

    private orbAlphaLerp: LerpController = new LerpController(ORB_ALPHA_INTERP_TICKS);
    private crystalLengthScaleLerp: LerpController = new LerpController(CRYSTAL_LENGTH_SCALE_INTERP_TICKS);
    private tickClockProgress() {
        this.orbAlphaLerp.tick();
        this.tickStableState.orbAlphaLerp = this.orbAlphaLerp.getFloatValue();

        this.crystalLengthScaleLerp.tick();
        this.tickClockProgressInternal();
        for (let i = 0; i < NUM_CRYSTALS; ++i) {
            const crystalState = this.tickStableState.crystalStates[i];
            if (i === this.tickStableState.activeHourIdx) {
                if (this.remainingHourFraction < crystalState.crystalFillInterp)
                    crystalState.crystalFillInterp = this.remainingHourFraction;
                else
                    crystalState.crystalFillInterp = Math.min(this.remainingHourFraction, crystalState.crystalFillInterp + 0.004);
            } else {
                crystalState.crystalFillInterp = 0;
            }
            crystalState.crystalLengthScale = this.crystalLengthScaleLerp.lerpValue(128) / 128;
        }
    }

    private conditionalVignetteStartIncreasing() {
        if (this.vignetteLerp.isInState(LerpState.DoneDecreasing)) {
            this.vignetteLerp.conditionallyStartIncreasing();
        }
    }

    private conditionalVignetteStartDecreasing() {
        if (this.vignetteLerp.isInState(LerpState.DoneIncreasing)) {
            this.vignetteLerp.conditionallyStartDecreasing();
        }
    }

    private tickFadeToBlack() {
        this.vignetteLerp.tick();
        this.tickStableState.vignetteLerp = this.vignetteLerp.getFloatValue();
    }

    private setClockOrbInterpState(state: OrbInterpState) {
        this.tickStableState.orbInterpState = state;
        switch (state) {
            case OrbInterpState.Idle:
                break;
            case OrbInterpState.Increasing:
                this.tickStableState.orbMainLerp = 0;
                break;
            case OrbInterpState.IncreasingWithTrigger:
                this.tickStableState.orbMainLerp = 0;
                break;
            case OrbInterpState.Decreasing:
                this.tickStableState.orbMainLerp = 128;
                this.conditionalVignetteStartDecreasing();
                break;
            case OrbInterpState.Four:
                this.tickStableState.orbMainLerp = 0;
                break;
        }
    }

    private tickClockOrbInterp() {
        if (this.tickStableState.orbInterpState !== OrbInterpState.Idle) {
            if (this.tickStableState.orbInterpState === OrbInterpState.Increasing || this.tickStableState.orbInterpState === OrbInterpState.IncreasingWithTrigger) {
                ++this.tickStableState.orbMainLerp;
                if (this.tickStableState.orbMainLerp > 128) {
                    this.tickStableState.orbMainLerp = 128;
                    this.tickStableState.orbInterpState = OrbInterpState.Idle;
                }
            } else if (this.tickStableState.orbInterpState === OrbInterpState.Decreasing) {
                --this.tickStableState.orbMainLerp;
                if (this.tickStableState.orbMainLerp < 0) {
                    this.tickStableState.orbMainLerp = 0;
                }
            }
        }
        if (this.tickStableState.orbInterpState === OrbInterpState.IncreasingWithTrigger &&
            this.tickStableState.orbMainLerp == 128 - this.orbInterpMidTriggerOffset) {
            this.conditionalVignetteStartIncreasing();
        }
    }

    private initOrbAlphaLerp() {
        this.orbAlphaLerp.reset();
        this.orbAlphaLerp.conditionallyStartIncreasing();
        while (this.orbAlphaLerp.isInState(LerpState.DoneIncreasing)) {
            this.orbAlphaLerp.tick();
        }
    }

    private initClockProgress() {
        vec4.copy(this.mainRefractionRGBA, RGBA_WHITE);
        vec4.copy(this.mainReflectionRGBA, RGBA_WHITE);
        this.initClockProgressValues();
        this.tickClockProgressInternal();
        for (let i = 0; i < NUM_CRYSTALS; ++i) {
            this.tickStableState.crystalStates[(i + this.tickStableState.activeHourIdx) % NUM_CRYSTALS].crystalLengthScale = 0;
            this.tickStableState.crystalStates[i].crystalFillInterp = 0;
            if (i === this.tickStableState.activeHourIdx) {
                vec4.copy(this.tickStableState.crystalStates[i].refractionRGBA, RGBA_WHITE);
            } else {
                vec4.copy(this.tickStableState.crystalStates[i].refractionRGBA, RGBA_WHITE);
            }
        }
        for (let i = 0; i < NUM_ORBS; ++i) {
            this.perOrbInterp[i] = (Math.random() * 0xffff) >>> 0;
        }
        this.initOrbAlphaLerp();
    }

    private conditionallyStartCrystalGrow() {
        if (this.crystalLengthScaleLerp.isInState(LerpState.DoneDecreasing)) {
            this.crystalLengthScaleLerp.reset();
            this.crystalLengthScaleLerp.conditionallyStartIncreasing();
            for (let i = 0; i < NUM_CRYSTALS; ++i)
                this.tickStableState.crystalStates[i].crystalLengthScale = 0;
        }
    }

    private conditionallyStartCrystalShrink() {
        if (this.crystalLengthScaleLerp.isInState(LerpState.DoneIncreasing)) {
            this.crystalLengthScaleLerp.conditionallyStartDecreasing();
            for (let i = 0; i < NUM_CRYSTALS; ++i)
                this.tickStableState.crystalStates[i].crystalLengthScale = 0;
        }
    }

    private currentHours: number = 0;
    private currentMinutes: number = 0;
    private currentSeconds: number = 0;
    private currentMilliseconds: number = 0;
    private rtcFrameTimeDelta: number | null = null;
    private updateClockFromLatestRTC(frameTime: number | null) {
        const date = new Date();
        let subMsRemainder = 0;
        // Frame time provides the primary timing source for stability and precision of the animation.
        if (frameTime !== null) {
            // If frame time drifts from real time by more than 100ms, force re-lock.
            if (this.rtcFrameTimeDelta !== null && Math.abs(this.rtcFrameTimeDelta + frameTime - date.getTime()) > 100)
                this.rtcFrameTimeDelta = null;
            // Lock delta between frame time and real time.
            if (this.rtcFrameTimeDelta === null)
                this.rtcFrameTimeDelta = date.getTime() - frameTime;
            const frameLockedTime = this.rtcFrameTimeDelta + frameTime;
            date.setTime(frameLockedTime);
            // Frame time provides sub-ms precision, so make sure this gets added back in for clock animation.
            subMsRemainder = frameLockedTime - date.getTime();
        }
        this.currentHours = date.getHours();
        this.currentMinutes = date.getMinutes();
        this.currentSeconds = date.getSeconds();
        this.currentMilliseconds = date.getMilliseconds() + subMsRemainder;
    }

    private orbRenderObjects: OrbRenderObject[] = nArray(NUM_ORBS, () => new OrbRenderObject());
    private crystalRenderObjects: CrystalRenderObject[] = nArray(NUM_CRYSTALS, () => new CrystalRenderObject());
    private sortedRenderObjects: BaseRenderObject[] = [...this.orbRenderObjects, ...this.crystalRenderObjects];

    private crystalRenderBlockTemplate: CrystalRenderBlock = {
        texScrollStep: 0,
        objMtx: mat4.create(),
        objScale: vec3.fromValues(1, 1, 1),
        refractionRGBA: vec4.fromValues(0, 0, 0, 128),
        viewDotScale: 128,
        refractBumpRGBA: vec4.fromValues(8, 8, 8, 128),
        stScroll: vec2.fromValues(-0.008, -0.008),
        refraction: 1,
        flowRGBA: vec4.fromValues(0, 0, 0, 128),
        bumpRGBA: vec4.fromValues(40, 40, 40, 128)
    };

    private updateRenderCrystals(viewMatrix: mat4) {
        for (let i = 0; i < NUM_CRYSTALS; ++i) {
            const hourIdx = (i + this.drawStableState.activeHourIdx) % NUM_CRYSTALS;
            const crystalState = this.drawStableState.crystalStates[hourIdx];

            this.crystalRenderBlockTemplate.objScale[1] = crystalState.crystalLengthScale;

            this.crystalRenderBlockTemplate.texScrollStep = hourIdx;

            mat4.identity(this.crystalRenderBlockTemplate.objMtx);
            mat4.rotateZ(this.crystalRenderBlockTemplate.objMtx, this.crystalRenderBlockTemplate.objMtx,
                this.drawStableState.topHourBaseRotationUint16 * -MathConstants.TAU / 0x10000);
            mat4.rotateY(this.crystalRenderBlockTemplate.objMtx, this.crystalRenderBlockTemplate.objMtx,
                this.drawStableState.minuteRotationUint16 * MathConstants.TAU / 0x10000);
            mat4.rotateZ(this.crystalRenderBlockTemplate.objMtx, this.crystalRenderBlockTemplate.objMtx,
                i * -MathConstants.TAU / NUM_CRYSTALS);
            mat4.translate(this.crystalRenderBlockTemplate.objMtx, this.crystalRenderBlockTemplate.objMtx, CRYSTAL_Y_TRANSLATE);
            mat4.rotateY(this.crystalRenderBlockTemplate.objMtx, this.crystalRenderBlockTemplate.objMtx,
                this.drawStableState.minuteRotationUint16 * 4 * -MathConstants.TAU / 0x10000);

            vec4.copy(this.crystalRenderBlockTemplate.refractionRGBA, crystalState.refractionRGBA);

            vec4.copy(this.crystalRenderBlockTemplate.flowRGBA, crystalState.flowRGBA);

            if (i === 0) {
                this.crystalRenderBlockTemplate.viewDotScale = 200;
                this.crystalRenderObjects[i].setCrystal(crystalState.crystalFillInterp, this.crystalRenderBlockTemplate, viewMatrix,
                    this.drawStableState.mainCrystalRefractionRGBA, 100, this.drawStableState.mainCrystalReflectionRGBA);
            } else {
                this.crystalRenderBlockTemplate.viewDotScale = 160;
                this.crystalRenderObjects[i].setCrystal(-1, this.crystalRenderBlockTemplate, viewMatrix,
                    this.drawStableState.mainCrystalRefractionRGBA, 0, this.drawStableState.mainCrystalReflectionRGBA);
            }
        }
    }

    private orbRenderBlockTemplate: BaseRenderBlock = {
        texScrollStep: 0,
        objMtx: mat4.create()
    };

    private updateRenderOrbs(viewMatrix: mat4) {
        for (let i = 0; i < NUM_ORBS; ++i) {
            mat4.identity(this.orbRenderBlockTemplate.objMtx);
            mat4.rotateZ(this.orbRenderBlockTemplate.objMtx, this.orbRenderBlockTemplate.objMtx,
                this.drawStableState.twelveHourProgressUint16 * -MathConstants.TAU / 0x10000 - Math.PI);
            mat4.rotateY(this.orbRenderBlockTemplate.objMtx, this.orbRenderBlockTemplate.objMtx,
                this.drawStableState.minuteProgressUint16 * MathConstants.TAU / 0x10000);
            mat4.rotateZ(this.orbRenderBlockTemplate.objMtx, this.orbRenderBlockTemplate.objMtx, -Math.PI);
            mat4.rotateY(this.orbRenderBlockTemplate.objMtx, this.orbRenderBlockTemplate.objMtx,
                this.drawStableState.hourProgressUint16 * 1100 * MathConstants.TAU / 0x10000);
            mat4.rotateX(this.orbRenderBlockTemplate.objMtx, this.orbRenderBlockTemplate.objMtx,
                (i + 21) * this.drawStableState.minuteProgressUnfilteredUint16 * MathConstants.TAU / 0x10000);
            mat4.translate(this.orbRenderBlockTemplate.objMtx, this.orbRenderBlockTemplate.objMtx, [0, this.drawStableState.orbLocalY, 0]);
            mat4.rotateY(this.orbRenderBlockTemplate.objMtx, this.orbRenderBlockTemplate.objMtx, -Math.PI / 4);

            this.orbRenderObjects[i].setOrb(this.orbRenderBlockTemplate, viewMatrix, i);
        }
    }

    private updateRenderObjects(viewMatrix: mat4) {
        this.updateRenderCrystals(viewMatrix);
        this.updateRenderOrbs(viewMatrix);
        this.sortedRenderObjects.sort((a, b) => a.zOffset - b.zOffset);
    }

    private drawRefractivePass(clockDrawParams: ClockDrawParams, withCrystals: boolean) {
        if (!withCrystals) {
            for (let i = 0; i < this.sortedRenderObjects.length; ++i) {
                const renderObject = this.sortedRenderObjects[i];
                if (renderObject instanceof OrbRenderObject)
                    this.drawOrb(clockDrawParams, renderObject);
            }
            return;
        }

        // Resolve render targets with crystals grouped as pairs reflected across the view axis.
        // It is not possible for either crystal in the pair to overlap its samples, so we can
        // batch these draws together to gain some pass parallelization. This requires a total
        // of 7 resolve cycles instead of 12 (far crystal, 5x mid crystal pairs, close crystal).
        let groupedCrystals: CrystalRenderObject[] = [];
        let groupedOrbs: OrbRenderObject[] = [];
        const flushGroupedRenderObjects = () => {
            if (groupedCrystals.length) {
                clockDrawParams.offscreen1StateTracker.resolveFrom(clockDrawParams.builder, clockDrawParams.offscreen0StateTracker, "offscreen");
                for (let i = 0; i < groupedCrystals.length; ++i) {
                    const renderObject = groupedCrystals[i];
                    this.drawCrystalRefractivePass(clockDrawParams, renderObject, false);
                }
                clockDrawParams.onscreenStateTracker.resolveFrom(clockDrawParams.builder, clockDrawParams.offscreen1StateTracker, "offscreen");
                clockDrawParams.offscreen0StateTracker.resolveFrom(clockDrawParams.builder, clockDrawParams.offscreen1StateTracker, "offscreen");
                for (let i = 0; i < groupedCrystals.length; ++i) {
                    const renderObject = groupedCrystals[i];
                    this.drawCrystalRefractivePass(clockDrawParams, renderObject, true);
                }
            }

            for (let i = 0; i < groupedOrbs.length; ++i) {
                const renderObject = groupedOrbs[i];
                this.drawOrb(clockDrawParams, renderObject);
            }

            groupedCrystals.length = 0;
            groupedOrbs.length = 0;
        };

        let crystalIndex = 0;
        for (let i = 0; i < this.sortedRenderObjects.length; ++i) {
            const renderObject = this.sortedRenderObjects[i];
            if (renderObject instanceof OrbRenderObject) {
                groupedOrbs.push(renderObject);
            } else if (renderObject instanceof CrystalRenderObject) {
                if (crystalIndex === 0 || ((crystalIndex + 1) % 2) === 0)
                    flushGroupedRenderObjects();
                groupedCrystals.push(renderObject);
                ++crystalIndex;
            }
        }
        flushGroupedRenderObjects();
    }

    private drawReflectivePass(clockDrawParams: ClockDrawParams, withCrystals: boolean) {
        if (!withCrystals)
            return;

        const reflectColorDesc = makeBackbufferDescSimple(GfxrAttachmentSlot.Color0, clockDrawParams.viewerInput, opaqueBlackFullClearRenderPassDescriptor);
        const reflectDepthDesc = makeBackbufferDescSimple(GfxrAttachmentSlot.DepthStencil, clockDrawParams.viewerInput, standardFullClearRenderPassDescriptor);

        for (let p = 0; p < 2; ++p) {
            const instList = new GfxRenderInstList(null);
            for (let i = 0; i < this.sortedRenderObjects.length; ++i) {
                const renderObject = this.sortedRenderObjects[i];
                if (renderObject instanceof CrystalRenderObject) {
                    this.drawCrystalReflectivePass(instList, renderObject, p);
                }
            }

            const reflectColorTargetID = clockDrawParams.builder.createRenderTargetID(reflectColorDesc, 'Reflect Color');
            const reflectDepthTargetID = clockDrawParams.builder.createRenderTargetID(reflectDepthDesc, 'Reflect Depth');
            clockDrawParams.builder.pushPass((pass) => {
                pass.setDebugName(`Reflect Pass ${p}`);
                pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, reflectColorTargetID);
                pass.attachRenderTargetID(GfxrAttachmentSlot.DepthStencil, reflectDepthTargetID);
                pass.exec((passRenderer, scope) => {
                    instList.drawOnPassRenderer(this.biosScene.renderHelper.renderCache, passRenderer);
                });
            });

            const reflectColorResolveTextureID = clockDrawParams.builder.resolveRenderTarget(reflectColorTargetID);
            clockDrawParams.builder.pushPass((pass) => {
                pass.setDebugName(`Merge Reflect Pass ${p}`);
                pass.attachResolveTexture(reflectColorResolveTextureID);
                pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, clockDrawParams.mainColorTargetID);
                pass.attachRenderTargetID(GfxrAttachmentSlot.DepthStencil, clockDrawParams.mainDepthTargetID);
                const instList = new GfxRenderInstList(null);
                this.biosScene.fullscreenBlitGeometry.draw(this.biosScene, instList, [30/128, 30/128, 30/128, 1],
                    { gfxTexture: null, gfxSampler: null, lateBinding: "reflect" }, true);
                pass.exec((passRenderer, scope) => {
                    instList.resolveLateSamplerBinding("reflect", {
                        gfxTexture: scope.getResolveTextureForID(reflectColorResolveTextureID),
                        gfxSampler: this.biosScene.clampSampler
                    });
                    instList.drawOnPassRenderer(this.biosScene.renderHelper.renderCache, passRenderer);
                });
            });
        }
    }

    private orbColor: vec4 = vec4.create();
    private orbFlyInColors: vec4[] = nArray(NUM_ORBS, vec4.create);
    private initOrbColors() {
        extractVec4FromArrayTable(this.orbColor, this.biosScene.binConsts.CLOCK_ORB_COLORS);
        extractVec4sFromArrayTable(this.orbFlyInColors, this.biosScene.binConsts.CLOCK_ORB_COLORS, 4);
    }

    private orbLineHistory: OrbLineHistory[] = nArray(NUM_ORBS, makeOrbLineHistory);
    private useOrbColor: vec4 = vec4.create();
    private useOrbPos: vec3 = vec3.create();
    private orbWorldPos: vec4 = vec4.create();
    private orbClipPos: vec4 = vec4.create();
    private drawOrb(clockDrawParams: ClockDrawParams, object: OrbRenderObject) {
        mat4.getTranslation(this.useOrbPos, object.block.objMtx);

        let orbInterpIdx = 0;
        let wantsFlyIn = true;
        const doOrbFlyIn = true; // DAT_001f05ec == 1
        if (this.drawStableState.orbInterpState === OrbInterpState.IncreasingWithTrigger && doOrbFlyIn) {
            orbInterpIdx = object.orbIdx;
        } else if (this.drawStableState.orbInterpState !== OrbInterpState.IncreasingWithTrigger) {
            if (this.drawStableState.orbInterpState !== OrbInterpState.Decreasing || object.orbIdx != 0)
                wantsFlyIn = false;
        }

        if (wantsFlyIn) {
            const perOrbInterp = this.perOrbInterp[orbInterpIdx];
            const radialInterp = Math.sin(this.drawStableState.orbMainLerp * Math.PI / 2 / 128);
            const xScreenBias = Math.cos(perOrbInterp * MathConstants.TAU / 0xffff) * (1 - radialInterp);
            const yScreenBias = Math.sin(perOrbInterp * MathConstants.TAU / 0xffff) * (1 - radialInterp);
            const modifyPosInClipSpace = (modFunc: (clipPos: vec4) => void) => {
                vec4.set(this.orbWorldPos, this.useOrbPos[0], this.useOrbPos[1], this.useOrbPos[2], 1);
                vec4.transformMat4(this.orbClipPos, this.orbWorldPos, clockDrawParams.clipFromWorldMatrix);
                modFunc(this.orbClipPos);
                vec4.transformMat4(this.orbWorldPos, this.orbClipPos, clockDrawParams.clipFromWorldMatrixInv);
                vec3.set(this.useOrbPos, this.orbWorldPos[0], this.orbWorldPos[1], this.orbWorldPos[2]);
            };
            if (this.drawStableState.orbInterpState === OrbInterpState.IncreasingWithTrigger) {
                modifyPosInClipSpace((clipPos: vec4) => {
                    clipPos[0] += xScreenBias * clipPos[3];
                    clipPos[1] += yScreenBias * clipPos[3];
                });
            } else if (this.drawStableState.orbInterpState === OrbInterpState.Decreasing) {
                modifyPosInClipSpace((clipPos: vec4) => {
                    clipPos[0] *= this.drawStableState.orbMainLerp / 128;
                    clipPos[1] *= this.drawStableState.orbMainLerp / 128;
                    clipPos[0] += xScreenBias * 1.5 * clipPos[3];
                    clipPos[1] += yScreenBias * 1.5 * clipPos[3];
                });
            }
        }

        if (this.drawStableState.orbInterpState === OrbInterpState.Decreasing && object.orbIdx === 0) {
            vec4.lerp(this.useOrbColor, this.orbFlyInColors[0], this.orbColor, this.drawStableState.orbMainLerp / 128);
        } else if (this.drawStableState.orbInterpState === OrbInterpState.IncreasingWithTrigger) {
            vec4.lerp(this.useOrbColor, this.orbFlyInColors[object.orbIdx], this.orbColor, this.drawStableState.orbMainLerp / 128);
        } else {
            vec4.copy(this.useOrbColor, this.orbColor);
        }

        this.useOrbColor[3] *= this.drawStableState.orbAlphaLerp;

        const lineHistory = this.orbLineHistory[object.orbIdx];

        // Update line history buffer regulated by 60Hz frames.
        // This is a 15Hz buffer in the original (add one skip three).
        // Creative liberty has been taken to update every 60Hz;
        // resulting in better curves at HD resolutions.
        if (lineHistory.lastFrame !== this.drawStableState.frameCounter >>> 0) {
            lineHistory.lastFrame = this.drawStableState.frameCounter >>> 0;

            if (lineHistory.translationHistory.length === 0) {
                lineHistory.translationHistory = nArray(ORB_LINE_HISTORY_LEN, vec3.create);
                for (let h = 0; h < ORB_LINE_HISTORY_LEN; ++h) {
                    vec3.copy(lineHistory.translationHistory[h], this.useOrbPos);
                }
                lineHistory.translationHistoryCur = 0;
                lineHistory.firstHistoryCycleFilled = false;
            } else {
                vec3.copy(lineHistory.translationHistory[lineHistory.translationHistoryCur], this.useOrbPos);
            }

            // This is handled differently than the original.
            // Instead of an alternate loop that iterates a subset of the history buffer to begin,
            // the buffer is kept fixed-length and alpha is scaled to hide the extra line segments.
            const historyAlphaScale = !lineHistory.firstHistoryCycleFilled
                ? ORB_LINE_HISTORY_LEN / lineHistory.translationHistoryCur
                : 1.0;

            for (let h = 0; h < ORB_LINE_HISTORY_LEN - 1; ++h) {
                const rh0 = (ORB_LINE_HISTORY_LEN - h - 1) * historyAlphaScale;
                const rh1 = (ORB_LINE_HISTORY_LEN - h - 2) * historyAlphaScale;
                // These values are scaled differently from the original to distribute values
                // over the larger 60Hz update buffer.
                const alpha0 = Math.max(0, 128 - rh0 * 2 / 3) / 128;
                const alpha1 = Math.max(0, 128 - rh1 * 2 / 3) / 128;
                const sourceIdx = (lineHistory.translationHistoryCur + 1 + h) % ORB_LINE_HISTORY_LEN;
                const nextSourceIdx = (lineHistory.translationHistoryCur + 2 + h) % ORB_LINE_HISTORY_LEN;
                const outIdx = h * 2;
                vec3.copy(lineHistory.orbLineSegs[outIdx], lineHistory.translationHistory[sourceIdx]);
                vec3.copy(lineHistory.orbLineSegs[outIdx + 1], lineHistory.translationHistory[nextSourceIdx]);
                lineHistory.orbLineColorSegs[outIdx][0] = this.useOrbColor[0] * alpha0 * alpha0 * alpha0 * alpha0 / 128;
                lineHistory.orbLineColorSegs[outIdx][1] = this.useOrbColor[1] * alpha0 * alpha0 / 128;
                lineHistory.orbLineColorSegs[outIdx][2] = this.useOrbColor[2] * alpha0 / 128;
                lineHistory.orbLineColorSegs[outIdx][3] = alpha0 * this.drawStableState.orbAlphaLerp;
                lineHistory.orbLineColorSegs[outIdx + 1][0] = this.useOrbColor[0] * alpha1 * alpha1 * alpha1 * alpha1 / 128;
                lineHistory.orbLineColorSegs[outIdx + 1][1] = this.useOrbColor[1] * alpha1 * alpha1 / 128;
                lineHistory.orbLineColorSegs[outIdx + 1][2] = this.useOrbColor[2] * alpha1 / 128;
                lineHistory.orbLineColorSegs[outIdx + 1][3] = alpha1 * this.drawStableState.orbAlphaLerp;
            }

            lineHistory.translationHistoryCur = (lineHistory.translationHistoryCur + 1) % ORB_LINE_HISTORY_LEN;
            if (lineHistory.translationHistoryCur === 0)
                lineHistory.firstHistoryCycleFilled = true;
        } else {
            // For intermediate frames, use the latest translation on the final segment.
            const outIdx = (ORB_LINE_HISTORY_LEN - 2) * 2;
            vec3.copy(lineHistory.orbLineSegs[outIdx + 1], this.useOrbPos);
        }

        clockDrawParams.onscreenStateTracker.setDebugName("Orb Onscreen");
        this.biosScene.linesGeometry.draw(this.biosScene, clockDrawParams.onscreenStateTracker.getInstList(), lineHistory.orbLineSegs, lineHistory.orbLineColorSegs);
        this.biosScene.clockOrbSpriteGeometry.draw(this.biosScene, clockDrawParams.onscreenStateTracker.getInstList(),
            this.useOrbPos, this.useOrbColor, [0x80, 0x80, 0x80, 0x80 * this.drawStableState.orbAlphaLerp]);

        // Boost the intensity of orbs in the offscreen buffer to appear brighter through crystals.
        this.useOrbColor[3] = 0x80;

        clockDrawParams.offscreen0StateTracker.setDebugName("Orb Offscreen");
        this.biosScene.linesGeometry.draw(this.biosScene, clockDrawParams.offscreen0StateTracker.getInstList(), lineHistory.orbLineSegs, lineHistory.orbLineColorSegs);
        this.biosScene.clockOrbSpriteGeometry.draw(this.biosScene, clockDrawParams.offscreen0StateTracker.getInstList(),
            this.useOrbPos, this.useOrbColor, [0xff, 0xff, 0xff, 0x80 * this.drawStableState.orbAlphaLerp]);
    }

    private topCrystalInnerMtx: mat4 = mat4.create();
    private topCrystalOuterMtx: mat4 = mat4.create();
    private drawCrystalRefractivePass(clockDrawParams: ClockDrawParams, object: CrystalRenderObject, frontface: boolean) {
        const block = object.block;
        if (block.objScale[1] < 0)
            return;

        if (object.scaleInterp > 0) {

            vec3.copy(scratchVec, block.objScale);
            scratchVec[1] *= object.scaleInterp;
            mat4.scale(this.topCrystalInnerMtx, block.objMtx, scratchVec);

            mat4.translate(scratchMtx, block.objMtx, [0, block.objScale[1] * 26 * object.scaleInterp, 0]);
            vec3.copy(scratchVec, block.objScale);
            scratchVec[1] *= 1 - object.scaleInterp;
            mat4.scale(this.topCrystalOuterMtx, scratchMtx, scratchVec);

            if (!frontface) {

                clockDrawParams.offscreen1StateTracker.setDebugName("Crystal Refract Offscreen Backface");
                this.biosScene.clockCrystalGeometry.drawRefractive(this.biosScene,
                    clockDrawParams.offscreen1StateTracker.getInstList(), false,
                    this.topCrystalInnerMtx, object.boostRefractionRgba, object.boostViewDotScale,
                    block.refraction, block.texScrollStep, 0, block.stScroll, block.refractBumpRGBA);
                this.biosScene.clockCrystalGeometry.drawRefractive(this.biosScene,
                    clockDrawParams.offscreen1StateTracker.getInstList(), false,
                    this.topCrystalOuterMtx, block.refractionRGBA, block.viewDotScale,
                    block.refraction, block.texScrollStep, 0, block.stScroll, block.refractBumpRGBA);

            } else {

                clockDrawParams.onscreenStateTracker.setDebugName("Crystal Refract Onscreen Frontface");
                this.biosScene.clockCrystalGeometry.drawRefractive(this.biosScene,
                    clockDrawParams.onscreenStateTracker.getInstList(), true,
                    this.topCrystalInnerMtx, object.boostRefractionRgba, object.boostViewDotScale,
                    block.refraction, block.texScrollStep, 0, block.stScroll, [0,0,0,0]);
                this.biosScene.clockCrystalGeometry.drawRefractive(this.biosScene,
                    clockDrawParams.onscreenStateTracker.getInstList(), true,
                    this.topCrystalOuterMtx, block.refractionRGBA, block.viewDotScale,
                    block.refraction, block.texScrollStep, 0, block.stScroll, [0,0,0,0]);

                clockDrawParams.offscreen0StateTracker.setDebugName("Crystal Refract Offscreen Frontface");
                this.biosScene.clockCrystalGeometry.drawRefractive(this.biosScene,
                    clockDrawParams.offscreen0StateTracker.getInstList(), true,
                    this.topCrystalInnerMtx, object.boostRefractionRgba, object.boostViewDotScale,
                    block.refraction, block.texScrollStep, 0xff, block.stScroll, [0,0,0,0]);
                this.biosScene.clockCrystalGeometry.drawRefractive(this.biosScene,
                    clockDrawParams.offscreen0StateTracker.getInstList(), true,
                    this.topCrystalOuterMtx, block.refractionRGBA, block.viewDotScale,
                    block.refraction, block.texScrollStep, 0xff, block.stScroll, [0,0,0,0]);

            }

        } else {

            mat4.scale(scratchMtx, block.objMtx, block.objScale);

            if (!frontface) {

                clockDrawParams.offscreen1StateTracker.setDebugName("Crystal Refract Offscreen Backface");
                this.biosScene.clockCrystalGeometry.drawRefractive(this.biosScene,
                    clockDrawParams.offscreen1StateTracker.getInstList(), false,
                    scratchMtx, block.refractionRGBA, block.viewDotScale,
                    block.refraction, block.texScrollStep, 0, block.stScroll, block.refractBumpRGBA);

            } else {

                clockDrawParams.onscreenStateTracker.setDebugName("Crystal Refract Onscreen Frontface");
                this.biosScene.clockCrystalGeometry.drawRefractive(this.biosScene,
                    clockDrawParams.onscreenStateTracker.getInstList(), true,
                    scratchMtx, block.refractionRGBA, block.viewDotScale,
                    block.refraction, block.texScrollStep, 0, block.stScroll, [0,0,0,0]);

                clockDrawParams.offscreen0StateTracker.setDebugName("Crystal Refract Offscreen Frontface");
                this.biosScene.clockCrystalGeometry.drawRefractive(this.biosScene,
                    clockDrawParams.offscreen0StateTracker.getInstList(), true,
                    scratchMtx, block.refractionRGBA, block.viewDotScale,
                    block.refraction, block.texScrollStep, 0xff, block.stScroll, [0,0,0,0]);

            }
        }
    }

    private drawCrystalReflectivePass(instList: GfxRenderInstList, object: CrystalRenderObject, bumpDir: number) {
        const block = object.block;
        if (block.objScale[1] < 0)
            return;

        if (object.scaleInterp > 0) {
            vec3.copy(scratchVec, block.objScale);
            scratchVec[1] *= object.scaleInterp;
            mat4.scale(this.topCrystalInnerMtx, block.objMtx, scratchVec);

            mat4.translate(scratchMtx, block.objMtx, [0, block.objScale[1] * 26 * object.scaleInterp, 0]);
            vec3.copy(scratchVec, block.objScale);
            scratchVec[1] *= 1 - object.scaleInterp;
            mat4.scale(this.topCrystalOuterMtx, scratchMtx, scratchVec);

            this.biosScene.clockCrystalGeometry.drawReflective(this.biosScene, instList,
                this.topCrystalInnerMtx, block.texScrollStep, block.flowRGBA, block.bumpRGBA, bumpDir, block.stScroll);

            this.biosScene.clockCrystalGeometry.drawReflective(this.biosScene, instList,
                this.topCrystalOuterMtx, block.texScrollStep, block.flowRGBA, block.bumpRGBA, bumpDir, block.stScroll);
        } else {
            mat4.scale(scratchMtx, block.objMtx, block.objScale);
            this.biosScene.clockCrystalGeometry.drawReflective(this.biosScene, instList,
                scratchMtx, block.texScrollStep, block.flowRGBA, block.bumpRGBA, bumpDir, block.stScroll);
        }
    }

    private startSysConfig() {
        if (this.configModeLerp.isInState(LerpState.DoneDecreasing)) {
            this.configModeLerp.setDurationTicks(BG_BIAS_INTERP_TICKS + CONFIG_CUBES_INTERP_TICKS + SOME_OTHER_INTERP_TICKS);
            this.configModeLerp.conditionallyStartIncreasing();
            this.conditionalVignetteStartDecreasing();
            this.conditionallyIncreaseBGBias();
            this.conditionallyStartCrystalGrow();
        }
    }

    private endSysConfig() {
        if (this.configModeLerp.isInState(LerpState.DoneIncreasing)) {
            this.configModeLerp.conditionallyStartDecreasing();
        }
    }

    private setSysConfig() {
        if (this.tickStableState.orbInterpState !== OrbInterpState.Idle)
            return;
        if (this.configModeLerp.isInState(LerpState.DoneDecreasing) && this.biosScene.wantsShowClockCrystals) {
            this.startSysConfig();
        } else if (this.configModeLerp.isInState(LerpState.DoneIncreasing) && !this.biosScene.wantsShowClockCrystals)
            this.endSysConfig();
    }

    private tickConfigScreen() {
        this.configModeLerp.tick();
        const curTicks = this.configModeLerp.getCurrentTicks();
        if (this.configModeLerp.isInState(LerpState.Increasing)) {
            if (curTicks === BG_BIAS_INTERP_TICKS) {
                // Conditional start config cubes increasing
            }
        } else if (this.configModeLerp.isInState(LerpState.Decreasing)) {
            if (this.configModeLerp.getDurationTicks() - curTicks === SOME_OTHER_INTERP_TICKS) {
                // Conditional start config cubes decreasing
            }
            if (curTicks === BG_BIAS_INTERP_TICKS + CONFIG_CUBES_INTERP_TICKS) {
                this.conditionalVignetteStartIncreasing();
            } else if (curTicks === BG_BIAS_INTERP_TICKS) {
                this.conditionallyDecreaseBGBias();
            } else if (curTicks === CRYSTAL_LENGTH_SCALE_INTERP_TICKS) {
                this.conditionallyStartCrystalShrink();
            }
        }

        this.setSysConfig();
    }

    protected stableTick(time: number): BIOSModule<any> {
        this.tickStableState.frameCounter = this.frameCounter;

        if (this.frameCounter !== 0) {
            if (this.tickStableState.orbInterpState === OrbInterpState.Idle) {
                if (this.biosScene.wantsNextSceneState) {
                    this.biosScene.wantsNextSceneState = false;
                    if (this.biosScene.osdSnd) {
                        this.biosScene.osdSnd.stopSeq(assertExists(this.biosScene.sequenceStates.get(ResourceID.SNDCLOKS)), 0xf);
                    }
                    this.setClockOrbInterpState(OrbInterpState.Decreasing);
                }
            } else if (this.tickStableState.orbMainLerp <= 0) {
                return new OpeningModule(this.biosScene, OverallOpeningState.OpeningScreen);
            }
        }

        this.tickClockProgress();
        this.tickDisplayModeInterp();
        this.tickBG();
        this.tickClockOrbInterp();
        this.tickFadeToBlack();
        this.tickConfigScreen();
        this.updateClockFromLatestRTC(time);

        this.frameCounter += 1;

        return this;
    }

    public draw(params: DrawParams) {
        const offscreenColorDesc = makeBackbufferDescSimple(GfxrAttachmentSlot.Color0, params.viewerInput, opaqueBlackFullClearRenderPassDescriptor);
        const offscreenDepthDesc = makeBackbufferDescSimple(GfxrAttachmentSlot.DepthStencil, params.viewerInput, standardFullClearRenderPassDescriptor);

        // Full crystals (Offscreen 1 refraction source)
        const offscreen0ColorTargetID = params.builder.createRenderTargetID(offscreenColorDesc, 'Offscreen 0 Color');
        const offscreen0DepthTargetID = params.builder.createRenderTargetID(offscreenDepthDesc, 'Offscreen 0 Depth');

        // Crystal backfaces only (Onscreen refraction source)
        const offscreen1ColorTargetID = params.builder.createRenderTargetID(offscreenColorDesc, 'Offscreen 1 Color');
        const offscreen1DepthTargetID = params.builder.createRenderTargetID(offscreenDepthDesc, 'Offscreen 1 Depth');

        const offscreen0StateTracker = new RenderTargetStateTracker(offscreen0ColorTargetID, offscreen0DepthTargetID, this.biosScene);
        const offscreen1StateTracker = new RenderTargetStateTracker(offscreen1ColorTargetID, offscreen1DepthTargetID, this.biosScene);
        const onscreenStateTracker = new RenderTargetStateTracker(params.mainColorTargetID, params.mainDepthTargetID, this.biosScene);

        const clipFromWorldMatrixInv = mat4.create();
        mat4.invert(clipFromWorldMatrixInv, params.viewerInput.camera.clipFromWorldMatrix);
        const clockDrawParams: ClockDrawParams = {
            ...params,
            onscreenStateTracker,
            offscreen0StateTracker,
            offscreen1StateTracker,
            clipFromWorldMatrix: params.viewerInput.camera.clipFromWorldMatrix,
            clipFromWorldMatrixInv
        };

        const withCrystals = this.drawStableState.crystalStates[0].crystalLengthScale > 0.05;
        if (withCrystals)
            this.drawBG(clockDrawParams);

        this.updateRenderObjects(params.viewerInput.camera.viewMatrix);

        this.drawRefractivePass(clockDrawParams, withCrystals);

        onscreenStateTracker.flushRenderPass(params.builder);

        this.drawReflectivePass(clockDrawParams, withCrystals);

        const vignetteLerp = this.drawStableState.vignetteLerp;
        const wantsVignette = this.drawStableState.orbInterpState === OrbInterpState.Idle && vignetteLerp !== 0;
        const fadeToBlackLerp = this.drawStableState.orbMainLerp / 128;
        const wantsFadeToBlack = fadeToBlackLerp !== 1;
        if (wantsVignette || wantsFadeToBlack) {
            clockDrawParams.builder.pushPass((pass) => {
                pass.setDebugName(`Vignette and Fade To Black`);
                pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, clockDrawParams.mainColorTargetID);
                pass.attachRenderTargetID(GfxrAttachmentSlot.DepthStencil, clockDrawParams.mainDepthTargetID);
                const instList = new GfxRenderInstList(null);
                if (wantsVignette)
                    this.biosScene.clockVignetteGeometry.draw(this.biosScene, instList, 15, vignetteLerp);
                if (wantsFadeToBlack)
                    this.biosScene.fullscreenColorGeometry.draw(this.biosScene, instList, [0, 0, 0, 1 - fadeToBlackLerp])
                pass.exec((passRenderer, scope) => {
                    instList.drawOnPassRenderer(this.biosScene.renderHelper.renderCache, passRenderer);
                });
            });
        }
    }

    public updateCameraMatrix(cameraMatrix: mat4, roll: boolean) {
        vec3.add(scratchVec, this.cameraPosition, this.eyeDirection);
        mat4.targetTo(cameraMatrix, this.cameraPosition, scratchVec, roll ? this.eyeUpDirection : [0, 1, 0]);
    }

    public override onOsdSndReady() {
        this.biosScene.osdSnd!.startSeq(assertExists(this.biosScene.sequenceStates.get(ResourceID.SNDCLOKS)));
    }

    constructor(biosScene: IBIOSScene) {
        super(biosScene, STABLE_STATE_OPS, 0.7813779543);
        vec3.set(this.eyeDirection, 0, 0, 1);
        vec3.set(this.eyeUpDirection, 0, 1, 0);
        vec3.set(this.cameraPosition, 0, 0, -103);
        this.initOrbColors();
        this.initRefractionColorTables();
        this.updateClockFromLatestRTC(null);
        this.initClockProgress();

        // TODO: remove test
        //this.conditionallyIncreaseBGBias();
        //this.conditionallyStartCrystalGrow();
        this.setClockOrbInterpState(OrbInterpState.IncreasingWithTrigger);
    }
}
