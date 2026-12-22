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
import {GfxRenderInst} from "../gfx/render/GfxRenderInstManager";
import {SceneContext, SceneDesc, SceneGroup} from "../SceneBase";
import {SceneGfx, ViewerRenderInput} from "../viewer";
import * as UI from "../ui";
import {FakeTextureHolder} from "../TextureHolder";
import {BIOSROM} from "./BIOSROM";
import {HD, OsdSnd, SequenceState} from "./OsdSnd/OsdSnd";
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
import FullscreenColorGeometry from "./Render/FullscreenColor";
import ClockVignetteGeometry from "./Render/ClockVignette";
import {PANEL_BG_COLOR} from "../ui";
import WarningVertexColorFlaresGeometry from "./Render/WarningVertexColorFlares";
import WarningTextureFlaresGeometry from "./Render/WarningTextureFlares";
import WarningFogGeometry from "./Render/WarningFog";
import {BinConsts} from "./BinConsts";
import {clamp} from "../MathHelpers";

export interface SceneAudioContext {
    audioContext: AudioContext;
    mainGainNode: GainNode;
}

export interface SceneAudioDesc {
    initiallyPausedIfNotUserActivated: boolean;
    playPauseAudioContextWithScene: boolean;
}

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

class LabelSlider extends UI.Slider {
    private baseLabel: string;
    public onvaluepub: ((value: number) => void) | null = null;

    constructor(label: string, value: number, min?: number, max?: number) {
        super(`${label} (${value >> 0})`, undefined, min, max);
        this.baseLabel = label;
        this.setValue(value, false);
        this.onvalue = this.onValueInternal.bind(this);
    }

    private onValueInternal(value: number) {
        if (this.onvaluepub !== null)
            this.onvaluepub(value);
        this.setLabel(`${this.baseLabel} (${value >> 0})`)
    }

    override setValue(v: number, triggerCallback: boolean = false) {
        super.setValue(v, triggerCallback);
        this.setLabel(`${this.baseLabel} (${v >> 0})`)
    }
}

class LabelSliderLog extends UI.Slider {
    private baseLabel: string;
    private max: number;
    public onvaluepub: ((value: number) => void) | null = null;

    constructor(label: string, value: number, max: number) {
        super(`${label} (${value >> 0})`, undefined, 0, max);
        this.max = max;
        this.baseLabel = label;
        const virtualValue = (Math.pow(Math.max(0, value >> 0) / max, 1 / 3) * max) >> 0;
        this.setValue(virtualValue, false);
        this.onvalue = this.onValueInternal.bind(this);
    }

    private onValueInternal(value: number) {
        const realValue = (Math.pow(Math.max(0, value >> 0) / this.max, 3) * this.max) >> 0;
        if (this.onvaluepub !== null)
            this.onvaluepub(realValue);
        this.setLabel(`${this.baseLabel} (${realValue >> 0})`)
    }

    override setValue(v: number, triggerCallback: boolean = false) {
        const virtualValue = (Math.pow(Math.max(0, v >> 0) / this.max, 1 / 3) * this.max) >> 0;
        super.setValue(virtualValue, triggerCallback);
        this.setLabel(`${this.baseLabel} (${v >> 0})`)
    }
}

class BIOSScene implements SceneGfx, IBIOSScene {
    public renderHelper: GfxRenderHelper;
    public inputManager: InputManager;

    public linearSampler: GfxSampler;
    public clampSampler: GfxSampler;

    public binConsts: BinConsts;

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
        this.binConsts = this.biosROM.binConsts;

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
        this.setWantsFreeCam(false);
        if (this.osdSnd)
            this.activeModule.onOsdSndReady();
        this.sceneContext.viewerInput.camera.fovY = this.activeModule.defaultFovY;
        const ui = window.main.ui;
        if (ui.viewer.cameraController)
            ui.viewerSettings.setupFromCamera(ui.viewer.cameraController, ui.viewer.camera);
    }

    public receiveAudioContext(audioContext: SceneAudioContext): void {
        if (this.biosROM.sequences.size === 0)
            return;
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

    playerSimulationParams: PlayerSimulationParams = {
        numGames: 5,
        numSessions: 20000,
        gameSlotAllocationSeed: 100,
        favoriteDistributionSeed: 1234,
        gameSelectionSeed: 5678,
    };
    numGamesWidget: LabelSlider;
    numSessionsWidget: LabelSliderLog;
    gameSlotAllocationSeedWidget: UI.TextField;
    favoriteDistributionSeedWidget: UI.TextField;
    gameSelectionSeedWidget: UI.TextField;

    private refreshPlayerSimulationParams() {
        this.mcHistory = simulatePlayer(this.playerSimulationParams);
        this.activeModule.onMcHistoryRefreshed();
        this.onstatechanged();
    }

    private setWantsFreeCam(v: boolean) {
        this.wantsFreeCam = v;
        if (this.wantsFreeCamWidget)
            this.wantsFreeCamWidget.setChecked(v);
    }

    private setWantsShowClockCrystals(v: boolean) {
        this.wantsShowClockCrystals = v;
        this.wantsShowClockCrystalsWidget.setChecked(v);
        this.onstatechanged();
    }

    public serializeSaveState(dst: ArrayBuffer, offs: number): number {
        const view = new DataView(dst);
        view.setUint8(offs++, this.wantsShowClockCrystals ? 1 : 0);
        view.setUint8(offs++, this.playerSimulationParams.numGames);
        view.setUint32(offs, this.playerSimulationParams.numSessions);
        offs += 4;
        view.setUint32(offs, this.playerSimulationParams.gameSlotAllocationSeed);
        offs += 4;
        view.setUint32(offs, this.playerSimulationParams.favoriteDistributionSeed);
        offs += 4;
        view.setUint32(offs, this.playerSimulationParams.gameSelectionSeed);
        offs += 4;
        return offs;
    }

    public deserializeSaveState(src: ArrayBufferSlice): void {
        const view = src.createDataView();
        let offs = 0;
        if (offs < view.byteLength)
            this.wantsShowClockCrystals = !!view.getUint8(offs++);
        if (offs < view.byteLength)
            this.playerSimulationParams.numGames = clamp(view.getUint8(offs++), 0, 21);
        if ((offs + 3) < view.byteLength) {
            this.playerSimulationParams.numSessions = view.getUint32(offs);
            offs += 4;
        }
        if ((offs + 3) < view.byteLength) {
            this.playerSimulationParams.gameSlotAllocationSeed = view.getUint32(offs);
            offs += 4;
        }
        if ((offs + 3) < view.byteLength) {
            this.playerSimulationParams.favoriteDistributionSeed = view.getUint32(offs);
            offs += 4;
        }
        if ((offs + 3) < view.byteLength) {
            this.playerSimulationParams.gameSelectionSeed = view.getUint32(offs);
            offs += 4;
        }
        this.wantsShowClockCrystalsWidget.setChecked(this.wantsShowClockCrystals);
        this.numGamesWidget.setValue(this.playerSimulationParams.numGames);
        this.numSessionsWidget.setValue(this.playerSimulationParams.numSessions);
        this.gameSlotAllocationSeedWidget.setValue(`${this.playerSimulationParams.gameSlotAllocationSeed}`);
        this.favoriteDistributionSeedWidget.setValue(`${this.playerSimulationParams.favoriteDistributionSeed}`);
        this.gameSelectionSeedWidget.setValue(`${this.playerSimulationParams.gameSelectionSeed}`);
        this.mcHistory = simulatePlayer(this.playerSimulationParams);
        this.activeModule.onMcHistoryRefreshed();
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

        this.wantsFreeCamWidget = new UI.Checkbox("Use Free Cam (F)", false);
        this.wantsFreeCamWidget.onchanged = () => {
            this.setWantsFreeCam(this.wantsFreeCamWidget.checked);
        };
        if (this.freeCamOnly)
            this.wantsFreeCamWidget.elem.style.display = "none";
        renderSettingsPanel.contents.appendChild(this.wantsFreeCamWidget.elem);

        this.numGamesWidget = new LabelSlider("Num Games", this.playerSimulationParams.numGames, 0, 21);
        this.numGamesWidget.onvaluepub = (value: number) => {
            this.playerSimulationParams.numGames = clamp(value >> 0, 0, 21);
            this.refreshPlayerSimulationParams();
        };
        renderSettingsPanel.contents.appendChild(this.numGamesWidget.elem);

        let gridDiv = document.createElement('div');
        gridDiv.style.display = "grid";
        gridDiv.style.gridTemplateColumns = "1fr 1fr";
        renderSettingsPanel.contents.appendChild(gridDiv);

        const makeLabel = (text: string) => {
            let l1 = document.createElement('div');
            l1.style.userSelect = 'none';
            l1.style.fontWeight = 'bold';
            l1.textContent = text;
            return l1;
        };

        gridDiv.appendChild(makeLabel("Slot Allocation Seed"));
        this.gameSlotAllocationSeedWidget = new UI.TextField();
        this.gameSlotAllocationSeedWidget.setValue(`${this.playerSimulationParams.gameSlotAllocationSeed}`);
        this.gameSlotAllocationSeedWidget.textarea.oninput = () => {
            this.playerSimulationParams.gameSlotAllocationSeed = parseInt(this.gameSlotAllocationSeedWidget.getValue());
            this.refreshPlayerSimulationParams();
        };
        gridDiv.appendChild(this.gameSlotAllocationSeedWidget.elem);

        gridDiv.appendChild(makeLabel("Fav Distribution Seed"));
        this.favoriteDistributionSeedWidget = new UI.TextField();
        this.favoriteDistributionSeedWidget.setValue(`${this.playerSimulationParams.favoriteDistributionSeed}`);
        this.favoriteDistributionSeedWidget.textarea.oninput = () => {
            this.playerSimulationParams.favoriteDistributionSeed = parseInt(this.favoriteDistributionSeedWidget.getValue());
            this.refreshPlayerSimulationParams();
        };
        gridDiv.appendChild(this.favoriteDistributionSeedWidget.elem);

        gridDiv.appendChild(makeLabel("Selection Seed"));
        this.gameSelectionSeedWidget = new UI.TextField();
        this.gameSelectionSeedWidget.setValue(`${this.playerSimulationParams.gameSelectionSeed}`);
        this.gameSelectionSeedWidget.textarea.oninput = () => {
            this.playerSimulationParams.gameSelectionSeed = parseInt(this.gameSelectionSeedWidget.getValue());
            this.refreshPlayerSimulationParams();
        };
        gridDiv.appendChild(this.gameSelectionSeedWidget.elem);

        this.numSessionsWidget = new LabelSliderLog("Num Sessions", this.playerSimulationParams.numSessions, 15000);
        this.numSessionsWidget.onvaluepub = (value: number) => {
            this.playerSimulationParams.numSessions = value;
            this.refreshPlayerSimulationParams();
        };
        renderSettingsPanel.contents.appendChild(this.numSessionsWidget.elem);

        this.wantsShowClockCrystalsWidget = new UI.Checkbox("Show Clock Crystals (V)", false);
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
        const biosBuffer = await sceneContext.dataFetcher.fetchData("PS2OsdSys/bios.bin");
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
