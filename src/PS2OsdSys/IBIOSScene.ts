import {GfxRenderHelper} from "../gfx/render/GfxRenderHelper";
import {GfxSampler} from "../gfx/platform/GfxPlatformImpl";
import TowersGeometry from "./Render/Towers";
import OpeningFogGeometry from "./Render/OpeningFog";
import OpeningFlaresGeometry from "./Render/OpeningFlares";
import LinesGeometry from "./Render/Lines";
import MultipassCubeGeometry from "./Render/MultipassCube";
import {MCHistoryEntry} from "./MCHistory";
import ClockBGGeometry from "./Render/ClockBG";
import ClockCrystalGeometry from "./Render/ClockCrystal";
import FullscreenBlitGeometry from "./Render/FullscreenBlit";
import ClockOrbSpriteGeometry from "./Render/ClockOrbSprite";
import {ResourceID} from "./ResourceIDs";
import OsdSnd, {SequenceState} from "./OsdSnd/OsdSnd";
import InputManager from "../InputManager";
import FullscreenColorGeometry from "./Render/FullscreenColor";
import ClockVignetteGeometry from "./Render/ClockVignette";
import WarningVertexColorFlaresGeometry from "./Render/WarningVertexColorFlares";
import WarningTextureFlaresGeometry from "./Render/WarningTextureFlares";
import WarningFogGeometry from "./Render/WarningFog";
import {BinConsts} from "./BinConsts";

export default interface IBIOSScene {
    renderHelper: GfxRenderHelper;
    inputManager: InputManager;
    linearSampler: GfxSampler;
    clampSampler: GfxSampler;

    binConsts: BinConsts;

    towersGeometry: TowersGeometry;
    openingFogGeometry: OpeningFogGeometry;
    openingFlaresGeometry: OpeningFlaresGeometry;
    warningVertexColorFlaresGeometry: WarningVertexColorFlaresGeometry;
    warningTextureFlaresGeometry: WarningTextureFlaresGeometry;
    warningFogGeometry: WarningFogGeometry;
    linesGeometry: LinesGeometry;
    multipassCubeGeometry: MultipassCubeGeometry;
    clockBGGeometry: ClockBGGeometry;
    clockVignetteGeometry: ClockVignetteGeometry;
    clockCrystalGeometry: ClockCrystalGeometry;
    clockOrbSpriteGeometry: ClockOrbSpriteGeometry;
    fullscreenBlitGeometry: FullscreenBlitGeometry;
    fullscreenColorGeometry: FullscreenColorGeometry;

    mcHistory: MCHistoryEntry[];
    cameraAspect: number;
    freeCam: boolean;

    wantsShowClockCrystals: boolean;
    wantsRestartScene: boolean;
    wantsNextSceneState: boolean;

    osdSnd: OsdSnd | null;
    sequenceStates: Map<ResourceID, SequenceState>;
}
