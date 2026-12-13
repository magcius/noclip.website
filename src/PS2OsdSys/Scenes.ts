import {mat4} from "gl-matrix";
import {
    makeBackbufferDescSimple,
    opaqueBlackFullClearRenderPassDescriptor,
    standardFullClearRenderPassDescriptor
} from "../gfx/helpers/RenderGraphHelpers";
import {fillMatrix4x4} from "../gfx/helpers/UniformBufferHelpers";
import {GfxDevice, GfxMipFilterMode, GfxSampler, GfxTexFilterMode, GfxWrapMode} from "../gfx/platform/GfxPlatform";
import {GfxrAttachmentSlot} from "../gfx/render/GfxRenderGraph";
import {GfxRenderHelper} from "../gfx/render/GfxRenderHelper";
import {GfxRenderInst, GfxRenderInstList} from "../gfx/render/GfxRenderInstManager";
import {SceneAudioDesc, SceneContext, SceneDesc, SceneGroup} from "../SceneBase";
import {SceneAudioContext, SceneGfx, ViewerRenderInput} from "../viewer";
import * as UI from "../ui";
import {FakeTextureHolder} from "../TextureHolder";
import {BIOSROM} from "./BIOSROM";
import OsdSnd, {HD, SequenceState} from "./OsdSnd/OsdSnd";
import {assertExists} from "../util";
import {ResourceID} from "./ResourceIDs";
import IBIOSScene from "./IBIOSScene";
import OpeningFogGeometry from "./Render/OpeningFog";
import {BaseProgram} from "./Render/Base";
import TowersGeometry from "./Render/Towers";
import InputManager from "../InputManager";
import {CameraController} from "../Camera";
import {MCHistoryEntry, PlayerSimulationParams, simulatePlayer} from "./MCHistory";
import OpeningFlaresGeometry from "./Render/OpeningFlares";
import LinesGeometry from "./Render/Lines";
import MultipassCubeGeometry from "./Render/MultipassCube";
import {OpeningModule, OverallOpeningState} from "./Opening";
import {BIOSModule} from "./BIOSModule";
import ArrayBufferSlice from "../ArrayBufferSlice";
import ClockBGGeometry from "./Render/ClockBG";
import {ClockModule} from "./Clock";
import ClockCrystalGeometry from "./Render/ClockCrystal";
import FullscreenBlitGeometry from "./Render/FullscreenBlit";
import ClockOrbSpriteGeometry from "./Render/ClockOrbSprite";
import {Mat4Identity, setMatrixTranslation} from "../MathHelpers";
import FullscreenColorGeometry from "./Render/FullscreenColor";
import ClockVignetteGeometry from "./Render/ClockVignette";
import {PANEL_BG_COLOR} from "../ui";
import WarningVertexColorFlaresGeometry from "./Render/WarningVertexColorFlares";
import WarningTextureFlaresGeometry from "./Render/WarningTextureFlares";
import WarningFogGeometry from "./Render/WarningFog";

export const noclipSpaceFromOsdSysSpace = mat4.fromValues(
    -1, 0,  0, 0,
    0, 1, 0, 0,
    0, 0,  1, 0,
    0, 0,  0, 1,
);

const scratchMat: mat4 = mat4.create();

enum OsdSysScene {
    OpeningToClock,
    OpeningToError,
    OpeningOnly,
    ErrorOnly,
    ClockOnly
}

class BIOSScene implements SceneGfx, IBIOSScene {
    public renderHelper: GfxRenderHelper;
    public inputManager: InputManager;

    public linearSampler: GfxSampler;
    public clampSampler: GfxSampler;

    public towersGeometry: TowersGeometry;
    public openingFogGeometry: OpeningFogGeometry;
    public openingFlaresGeometry: OpeningFlaresGeometry;
    public warningVertexColorFlaresGeometry: WarningVertexColorFlaresGeometry;
    public warningTextureFlaresGeometry: WarningTextureFlaresGeometry;
    public warningFogGeometry: WarningFogGeometry;
    public linesGeometry: LinesGeometry;
    public multipassCubeGeometry: MultipassCubeGeometry;
    public clockBGGeometry: ClockBGGeometry;
    public clockVignetteGeometry: ClockVignetteGeometry;
    public clockCrystalGeometry: ClockCrystalGeometry;
    public clockOrbSpriteGeometry: ClockOrbSpriteGeometry;
    public fullscreenBlitGeometry: FullscreenBlitGeometry;
    public fullscreenColorGeometry: FullscreenColorGeometry;

    public textureHolder = new FakeTextureHolder([]);

    public osdSnd: OsdSnd | null = null;
    public sequenceStates: Map<ResourceID, SequenceState> = new Map<ResourceID, SequenceState>();

    public mcHistory: MCHistoryEntry[];
    public cameraAspect: number = 1.0;

    private activeModule: BIOSModule<any>;

    public onstatechanged!: () => void;

    constructor(private sceneContext: SceneContext, private biosROM: BIOSROM, private scene: OsdSysScene) {
        this.inputManager = sceneContext.inputManager;

        biosROM.textures.forEach((texture) => {
            this.textureHolder.viewerTextures.push(texture);
        });

        this.renderHelper = new GfxRenderHelper(sceneContext.device, sceneContext);

        const cache = this.renderHelper.renderCache;

        this.towersGeometry = new TowersGeometry(cache, this.biosROM);
        this.openingFogGeometry = new OpeningFogGeometry(cache, this.biosROM);
        this.openingFlaresGeometry = new OpeningFlaresGeometry(cache, this.biosROM);
        this.warningVertexColorFlaresGeometry = new WarningVertexColorFlaresGeometry(cache);
        this.warningTextureFlaresGeometry = new WarningTextureFlaresGeometry(cache, this.biosROM);
        this.warningFogGeometry = new WarningFogGeometry(cache, this.biosROM);
        this.linesGeometry = new LinesGeometry(cache);
        this.multipassCubeGeometry = new MultipassCubeGeometry(cache, this.biosROM);
        this.clockBGGeometry = new ClockBGGeometry(cache, this.biosROM);
        this.clockVignetteGeometry = new ClockVignetteGeometry(cache);
        this.clockCrystalGeometry = new ClockCrystalGeometry(cache, this.biosROM);
        this.clockOrbSpriteGeometry = new ClockOrbSpriteGeometry(cache, this.biosROM);
        this.fullscreenBlitGeometry = new FullscreenBlitGeometry(cache);
        this.fullscreenColorGeometry = new FullscreenColorGeometry(cache);

        this.linearSampler = cache.createSampler({
            minFilter: GfxTexFilterMode.Bilinear,
            magFilter: GfxTexFilterMode.Bilinear,
            mipFilter: GfxMipFilterMode.Nearest,
            wrapS: GfxWrapMode.Repeat,
            wrapT: GfxWrapMode.Repeat,
        });
        this.clampSampler = cache.createSampler({
            minFilter: GfxTexFilterMode.Bilinear,
            magFilter: GfxTexFilterMode.Bilinear,
            mipFilter: GfxMipFilterMode.Nearest,
            wrapS: GfxWrapMode.Clamp,
            wrapT: GfxWrapMode.Clamp,
        });

        const playerSimulationParams: PlayerSimulationParams = {
            numGames: 5,
            numSessions: 20000,
            gameSlotAllocationSeed: 100,
            favoriteDistributionSeed: 1234,
            gameSelectionSeed: 5678,
        };
        this.mcHistory = simulatePlayer(playerSimulationParams);

        this.initScene(false);
    }

    private initScene(resetAudio: boolean) {
        if (this.osdSnd && resetAudio)
            this.osdSnd.stopAllSeqs(0);

        switch (this.scene) {
            case OsdSysScene.OpeningToClock:
            case OsdSysScene.OpeningToError:
            case OsdSysScene.OpeningOnly:
                this.activeModule = new OpeningModule(this, OverallOpeningState.OpeningScreen, this.scene === OsdSysScene.OpeningToError);
                break;
            case OsdSysScene.ErrorOnly:
                this.activeModule = new OpeningModule(this, OverallOpeningState.WarningScreen, true);
                break;
            case OsdSysScene.ClockOnly:
                this.activeModule = new ClockModule(this);
                break;
        }

        switch (this.scene) {
            case OsdSysScene.OpeningToClock:
            case OsdSysScene.OpeningToError:
            case OsdSysScene.ErrorOnly:
                this.freeCamOnly = false;
                this.freeCam = false;
                break;
            case OsdSysScene.OpeningOnly:
            case OsdSysScene.ClockOnly:
                this.freeCamOnly = true;
                // Start this false so the camera position is initialized to what the scene wants
                this.freeCam = false;
                break;
        }

        this.initChangedActiveModule();
    }

    private initChangedActiveModule() {
        if (this.osdSnd)
            this.activeModule.onOsdSndReady();
        this.sceneContext.viewerInput.camera.fovY = this.activeModule.defaultFovY;
        const ui = window.main.ui;
        if (ui.viewer.cameraController)
            ui.viewerSettings.setupFromCamera(ui.viewer.cameraController, ui.viewer.camera);
    }

    public receiveAudioContext(audioContext: SceneAudioContext): void {
        this.osdSnd = new OsdSnd(audioContext);
        const uniqueHDs = new Set<HD>();
        this.biosROM.sequences.forEach((pair, id) => {
            this.sequenceStates.set(id, this.osdSnd!.addSQ(pair.hd, pair.sq));
            uniqueHDs.add(pair.hd);
        });
        this.osdSnd.start();
        uniqueHDs.forEach((hd) => this.osdSnd!.precacheSamples(hd));
        this.activeModule.onOsdSndReady();
    }

    public freeCam: boolean = false;
    private freeCamOnly: boolean = false;
    private lastWorldMatrix: mat4 | null = null;
    private updateAndFillSceneParams(template: GfxRenderInst, viewerInput: ViewerRenderInput): void {
        const wasFreeCam = this.freeCam;

        if (this.lastWorldMatrix === null) {
            this.lastWorldMatrix = mat4.clone(viewerInput.camera.worldMatrix);
        } else if (!mat4.equals(this.lastWorldMatrix, viewerInput.camera.worldMatrix)) {
            if (!this.wantsFreeCam)
                this.setWantsFreeCam(true);
            mat4.copy(this.lastWorldMatrix, viewerInput.camera.worldMatrix);
        }

        this.freeCam = this.wantsFreeCam;

        if (this.freeCamOnly)
            this.freeCam = true;

        if (!this.freeCam) {
            this.activeModule.updateCameraMatrix(viewerInput.camera.worldMatrix, true);
            viewerInput.camera.worldMatrixUpdated();
            mat4.copy(this.lastWorldMatrix, viewerInput.camera.worldMatrix);
        } else if (!wasFreeCam) {
            this.activeModule.updateCameraMatrix(viewerInput.camera.worldMatrix, false);
            viewerInput.camera.worldMatrixUpdated();
            mat4.copy(this.lastWorldMatrix, viewerInput.camera.worldMatrix);
        }

        const data = template.allocateUniformBufferF32(BaseProgram.ub_SceneParams, 48);
        let offs = 0;

        mat4.mul(scratchMat, viewerInput.camera.clipFromWorldMatrix, noclipSpaceFromOsdSysSpace);
        offs += fillMatrix4x4(data, offs, scratchMat);

        mat4.mul(scratchMat, viewerInput.camera.viewMatrix, noclipSpaceFromOsdSysSpace);
        offs += fillMatrix4x4(data, offs, scratchMat);

        offs += fillMatrix4x4(data, offs, viewerInput.camera.projectionMatrix);
    }

    wantsFreeCam: boolean = false;
    wantsFreeCamWidget: UI.Checkbox;
    wantsShowClockCrystals: boolean = false;
    wantsShowClockCrystalsWidget: UI.Checkbox;
    wantsRestartScene: boolean = false;
    wantsNextSceneState: boolean = false;

    private setWantsFreeCam(v: boolean) {
        this.wantsFreeCam = v;
        this.wantsFreeCamWidget.setChecked(v);
        this.onstatechanged();
    }

    private setWantsShowClockCrystals(v: boolean) {
        this.wantsShowClockCrystals = v;
        this.wantsShowClockCrystalsWidget.setChecked(v);
        this.onstatechanged();
    }

    public serializeSaveState(dst: ArrayBuffer, offs: number): number {
        const view = new DataView(dst);
        view.setUint8(offs++, this.wantsFreeCam ? 1 : 0);
        view.setUint8(offs++, this.wantsShowClockCrystals ? 1 : 0);
        return offs;
    }

    public deserializeSaveState(src: ArrayBufferSlice): void {
        const view = src.createDataView();
        let offs = 0;
        if (offs < view.byteLength)
            this.wantsFreeCam = !!view.getUint8(offs++);
        if (offs < view.byteLength)
            this.wantsShowClockCrystals = !!view.getUint8(offs++);
        this.wantsFreeCamWidget.setChecked(this.wantsFreeCam);
        this.wantsShowClockCrystalsWidget.setChecked(this.wantsShowClockCrystals);
    }

    public render(device: GfxDevice, viewerInput: ViewerRenderInput): void {
        this.cameraAspect = viewerInput.camera.aspect;

        if (this.inputManager.isKeyDownEventTriggered("KeyF")) {
            this.setWantsFreeCam(!this.wantsFreeCam);
        }
        if (this.inputManager.isKeyDownEventTriggered("KeyV")) {
            this.setWantsShowClockCrystals(!this.wantsShowClockCrystals);
        }
        if (this.inputManager.isKeyDownEventTriggered("KeyR")) {
            this.wantsRestartScene = true;
        }
        if (this.inputManager.isKeyDownEventTriggered("KeyN")) {
            this.wantsNextSceneState = true;
        }

        if (this.wantsRestartScene) {
            this.initScene(true);
            this.wantsRestartScene = false;
        }

        while (true) {
            const tickedModule = this.activeModule;
            this.activeModule = tickedModule.tick(viewerInput.time);
            if (this.activeModule != tickedModule) {
                if (this.freeCamOnly) {
                    this.initScene(false);
                    break;
                } else {
                    this.initChangedActiveModule();
                }
                continue;
            }
            break;
        }

        // Prepare for rendering.
        this.renderHelper.debugDraw.beginFrame(
            viewerInput.camera.projectionMatrix,
            viewerInput.camera.viewMatrix,
            viewerInput.backbufferWidth,
            viewerInput.backbufferHeight
        );
        const template = this.renderHelper.pushTemplateRenderInst();
        template.setBindingLayouts([
            { numSamplers: 1, numUniformBuffers: 2 },
        ]);
        this.updateAndFillSceneParams(template, viewerInput);

        const builder = this.renderHelper.renderGraph.newGraphBuilder();

        const mainColorDesc = makeBackbufferDescSimple(GfxrAttachmentSlot.Color0, viewerInput, opaqueBlackFullClearRenderPassDescriptor);
        const mainDepthDesc = makeBackbufferDescSimple(GfxrAttachmentSlot.DepthStencil, viewerInput, standardFullClearRenderPassDescriptor);

        const mainColorTargetID = builder.createRenderTargetID(mainColorDesc, 'Main Color');
        const mainDepthTargetID = builder.createRenderTargetID(mainDepthDesc, 'Main Depth');

        // This will update our uniforms and populate the inst lists.
        this.activeModule.draw({
            builder,
            mainColorTargetID,
            mainDepthTargetID,
            viewerInput
        });

        this.renderHelper.renderInstManager.popTemplate();
        this.renderHelper.debugDraw.pushPasses(builder, mainColorTargetID, mainDepthTargetID);
        this.renderHelper.antialiasingSupport.pushPasses(builder, viewerInput, mainColorTargetID);
        builder.resolveRenderTargetToExternalTexture(mainColorTargetID, viewerInput.onscreenTexture);
        this.renderHelper.prepareToRender();
        builder.execute();
    }

    public adjustCameraController(c: CameraController) {
        c.setSceneMoveSpeedMult(0.015);
    }

    public createPanels(): UI.Panel[] {
        const renderSettingsPanel = new UI.Panel();
        renderSettingsPanel.customHeaderBackgroundColor = UI.COOL_BLUE_COLOR;
        renderSettingsPanel.setTitle(UI.RENDER_HACKS_ICON, "Render Settings");

        this.wantsFreeCamWidget = new UI.Checkbox("Use Free Cam (F)", true);
        this.wantsFreeCamWidget.onchanged = () => {
            this.setWantsFreeCam(this.wantsFreeCamWidget.checked);
        };
        if (this.freeCamOnly)
            this.wantsFreeCamWidget.elem.style.display = "none";
        renderSettingsPanel.contents.appendChild(this.wantsFreeCamWidget.elem);

        this.wantsShowClockCrystalsWidget = new UI.Checkbox("Show Clock Crystals (V)", true);
        this.wantsShowClockCrystalsWidget.onchanged = () => {
            this.setWantsShowClockCrystals(this.wantsShowClockCrystalsWidget.checked);
        };
        renderSettingsPanel.contents.appendChild(this.wantsShowClockCrystalsWidget.elem);

        const makeButton = (label: string, onclick: () => void) => {
            const option = document.createElement('div');
            option.style.fontWeight = `bold`;
            option.style.lineHeight = `24px`;
            option.style.cursor = `pointer`;
            option.style.backgroundColor = PANEL_BG_COLOR;
            option.textContent = label;
            option.onclick = onclick;
            return option;
        };
        renderSettingsPanel.contents.appendChild(makeButton("Restart Scene (R)", () => {
            this.wantsRestartScene = true;
        }));
        renderSettingsPanel.contents.appendChild(makeButton("Next Scene State (N)", () => {
            this.wantsNextSceneState = true;
        }));

        return [renderSettingsPanel];
    }

    public destroy(device: GfxDevice): void {
        this.renderHelper.destroy();
        this.towersGeometry.destroy(device);
        this.openingFogGeometry.destroy(device);
        this.openingFlaresGeometry.destroy(device);
        this.warningVertexColorFlaresGeometry.destroy(device);
        this.warningTextureFlaresGeometry.destroy(device);
        this.warningFogGeometry.destroy(device);
        this.linesGeometry.destroy(device);
        this.multipassCubeGeometry.destroy(device);
        this.clockBGGeometry.destroy(device);
        this.clockVignetteGeometry.destroy(device);
        this.clockCrystalGeometry.destroy(device);
        this.clockOrbSpriteGeometry.destroy(device);
        this.fullscreenBlitGeometry.destroy(device);
        this.fullscreenColorGeometry.destroy(device);

        this.biosROM.destroy(device);

        if (this.osdSnd !== null)
            this.osdSnd.stop();
    }
}

class OsdSysSceneDesc implements SceneDesc {
    id: string;

    constructor(public scene: OsdSysScene, public name: string, public audio?: SceneAudioDesc) {
        this.id = OsdSysScene[scene];
    }

    public async createScene(device: GfxDevice, sceneContext: SceneContext): Promise<SceneGfx> {
        const biosBuffer = await sceneContext.dataFetcher.fetchData("PS2OsdSys/SCPH-70004_BIOS_V12_PAL_200.BIN");
        return new BIOSScene(sceneContext, new BIOSROM(biosBuffer, sceneContext.device), this.scene);
    }
}

export const sceneGroup: SceneGroup = {
    id: "PS2Bios",
    name: "PS2 Bios",
    sceneDescs: [
        new OsdSysSceneDesc(OsdSysScene.OpeningToClock, "Opening to Clock", {
            initiallyPausedIfNotUserActivated: true,
            playPauseAudioContextWithScene: true,
        }),
        new OsdSysSceneDesc(OsdSysScene.OpeningToError, "Opening to Error", {
            initiallyPausedIfNotUserActivated: true,
            playPauseAudioContextWithScene: true,
        }),
        new OsdSysSceneDesc(OsdSysScene.OpeningOnly, "Opening Only"),
        new OsdSysSceneDesc(OsdSysScene.ErrorOnly, "Error Only", {
            initiallyPausedIfNotUserActivated: false,
            playPauseAudioContextWithScene: true,
        }),
        new OsdSysSceneDesc(OsdSysScene.ClockOnly, "Clock Only", {
            initiallyPausedIfNotUserActivated: false,
            playPauseAudioContextWithScene: true,
        }),
    ],
};
