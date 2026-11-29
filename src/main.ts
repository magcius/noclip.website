/* @preserve The source code to this website is under the MIT license and can be found at https://github.com/magcius/noclip.website */

import { Viewer, SceneGfx, InitErrorCode, makeErrorUI, resizeCanvas, ViewerUpdateInfo, initializeViewerWebGL2, initializeViewerWebGPU, SceneAudioContext } from './viewer.js';

import * as Scenes_Example from './Example/Scenes.js';
import * as Scenes_BanjoKazooie from './BanjoKazooie/scenes.js';
import * as Scenes_ZeldaTwilightPrincess from './ZeldaTwilightPrincess/Main.js';
import * as Scenes_MarioKartDoubleDash from './j3d/mkdd_scenes.js';
import * as Scenes_ZeldaWindWaker from './ZeldaWindWaker/Main.js';
import * as Scenes_SuperMarioSunshine from './j3d/sms_scenes.js';
import * as Scenes_Pikmin2 from './j3d/pik2_scenes.js';
import * as Scenes_SuperMarioGalaxy1 from './SuperMarioGalaxy/Scenes_SuperMarioGalaxy1.js';
import * as Scenes_SuperMarioGalaxy2 from './SuperMarioGalaxy/Scenes_SuperMarioGalaxy2.js';
import * as Scenes_SuperMario64DS from './SuperMario64DS/scenes.js';
import * as Scenes_Zelda_OcarinaOfTime from './zelview/scenes.js';
import * as Scenes_Zelda_OcarinaOfTime_Beta from './zelview/scenes_beta.js';
import * as Scenes_Zelda_OcarinaOfTime3D from './OcarinaOfTime3D/oot3d_scenes.js';
import * as Scenes_Zelda_MajorasMask3D from './OcarinaOfTime3D/mm3d_scenes.js';
import * as Scenes_LuigisMansion3D from './OcarinaOfTime3D/lm3d_scenes.js';
import * as Scenes_DarkSoulsCollision from './DarkSoulsCollisionData/scenes.js';
import * as Scenes_MetroidPrime from './MetroidPrime/scenes.js';
import * as Scenes_DonkeyKong64 from './DonkeyKong64/scenes.js';
import * as Scenes_DonkeyKongCountryReturns from './MetroidPrime/dkcr_scenes.js';
import * as Scenes_LuigisMansion from './LuigisMansion/scenes.js';
import * as Scenes_PaperMario_TheThousandYearDoor from './PaperMarioTTYD/Scenes_PaperMarioTTYD.js';
import * as Scenes_SuperPaperMario from './PaperMarioTTYD/Scenes_SuperPaperMario.js';
import * as Scenes_MarioKartDS from './nns_g3d/Scenes_MarioKartDS.js';
import * as Scenes_NewSuperMarioBrosDS from './nns_g3d/nsmbds_scenes.js';
import * as Scenes_KingdomHearts from './KingdomHearts/scenes.js';
import * as Scenes_KingdomHeartsIIFinalMix from './KingdomHearts2FinalMix/scenes.js';
import * as Scenes_Psychonauts from './psychonauts/scenes.js';
import * as Scenes_DarkSouls from './DarkSouls/scenes.js';
import * as Scenes_KatamariDamacy from './KatamariDamacy/scenes.js';
import * as Scenes_PaperMario64 from './PaperMario64/scenes.js';
import * as Scenes_Elebits from './rres/Scenes_Elebits.js';
import * as Scenes_KirbysReturnToDreamLand from './rres/Scenes_KirbysReturnToDreamLand.js';
import * as Scenes_Klonoa from './rres/Scenes_Klonoa.js';
import * as Scenes_MarioAndSonicAtThe2012OlympicGames from './rres/Scenes_MarioAndSonicAtTheOlympicGames2012.js';
import * as Scenes_MarioKartWii from './MarioKartWii/Scenes_MarioKartWii.js';
import * as Scenes_Okami from './rres/Scenes_Okami.js';
import * as Scenes_SonicColors from './rres/Scenes_SonicColors.js';
import * as Scenes_SuperSmashBrosBrawl from './rres/Scenes_SuperSmashBrosBrawl.js';
import * as Scenes_Test from './Scenes_Test.js';
import * as Scenes_WiiSports from './WiiSports/Scenes_WiiSports.js';
import * as Scenes_WiiSportsResort from './WiiSports/Scenes_WiiSportsResort.js';
import * as Scenes_Zelda_SkywardSword from './ZeldaSkywardSword/Main.js';
import * as Scenes_InteractiveExamples from './InteractiveExamples/Scenes.js';
import * as Scenes_Pilotwings64 from './Pilotwings64/Scenes.js';
import * as Scenes_Fez from './Fez/Scenes_Fez.js';
import * as Scenes_StarFoxAdventures from './StarFoxAdventures/scenes.js';
import * as Scenes_SuperMarioOdyssey from './fres_nx/smo_scenes.js';
import * as Scenes_GTA from './GrandTheftAuto3/scenes.js';
import * as Scenes_SpongeBobBFBB from './HeavyIron/Scenes_BFBB.js';
import * as Scenes_SpongeBobTSSM from './HeavyIron/Scenes_TSSM.js';
import * as Scenes_SuperSmashBrosMelee from './SuperSmashBrosMelee/Scenes_SuperSmashBrosMelee.js';
import * as Scenes_PokemonSnap from './PokemonSnap/scenes.js';
import * as Scenes_MetroidPrimeHunters from './MetroidPrimeHunters/Scenes_MetroidPrimeHunters.js';
import * as Scenes_PokemonPlatinum from './nns_g3d/Scenes_PokemonPlatinum.js';
import * as Scenes_PokemonHGSS from './nns_g3d/Scenes_PokemonHGSS.js';
import * as Scenes_WiiUTransferTool from './rres/Scenes_WiiUTransferTool.js';
import * as Scenes_BanjoTooie from './BanjoTooie/scenes.js';
import * as Scenes_SunshineWater from './InteractiveExamples/SunshineWater.js';
import * as Scenes_CounterStrikeSource from './SourceEngine/Scenes_CounterStrikeSource.js';
import * as Scenes_CounterStrikeGO from './SourceEngine/Scenes_CounterStrikeGO.js';
import * as Scenes_DayOfDefeatSource from './SourceEngine/Scenes_DayOfDefeatSource.js';
import * as Scenes_HalfLife2 from './SourceEngine/Scenes_HalfLife2.js';
import * as Scenes_HalfLife2DM from './SourceEngine/Scenes_HalfLife2DM.js';
import * as Scenes_HalfLife2LostCoast from './SourceEngine/Scenes_HalfLife2LostCoast.js';
import * as Scenes_HalfLife2Ep1 from './SourceEngine/Scenes_HalfLife2Ep1.js';
import * as Scenes_HalfLife2Ep2 from './SourceEngine/Scenes_HalfLife2Ep2.js';
import * as Scenes_NfsMostWanted from './NeedForSpeedMostWanted/scenes.js';
import * as Scenes_TeamFortress2 from './SourceEngine/Scenes_TeamFortress2.js';
import * as Scenes_Left4Dead2 from './SourceEngine/Scenes_Left4Dead2.js';
import * as Scenes_Portal from './SourceEngine/Scenes_Portal.js';
import * as Scenes_Portal2 from './SourceEngine/Scenes_Portal2.js';
import * as Scenes_TheStanleyParable from './SourceEngine/Scenes_TheStanleyParable.js';
import * as Scenes_Infra from './SourceEngine/Scenes_Infra.js';
import * as Scenes_NeoTokyo from './SourceEngine/Scenes_NeoTokyo.js';
import * as Scenes_BeetleAdventureRacing from './BeetleAdventureRacing/Scenes.js';
import * as Scenes_TheWitness from './TheWitness/Scenes_TheWitness.js';
import * as Scenes_FFX from './FinalFantasyX/scenes.js';
import * as Scenes_WiiBanner from './Common/NW4R/lyt/Scenes_WiiBanner.js';
import * as Scenes_DiddyKongRacing from './DiddyKongRacing/scenes.js';
import * as Scenes_SpongebobRevengeOfTheFlyingDutchman from "./SpongebobRevengeOfTheFlyingDutchman/scenes.js";
import * as Scenes_MarioKart8Deluxe from './MarioKart8Deluxe/Scenes.js';
import * as Scenes_JetSetRadio from './JetSetRadio/Scenes.js';
import * as Scenes_Halo1 from './Halo1/scenes.js';
import * as Scenes_WorldOfWarcraft from './WorldOfWarcraft/scenes.js';
import * as Scenes_Glover from './Glover/scenes.js';
import * as Scenes_HalfLife from './GoldSrc/Scenes_HalfLife.js';
import * as Scenes_CounterStrike from './GoldSrc/Scenes_CounterStrike.js';
import * as Scenes_TeamFortressClassic from './GoldSrc/Scenes_TeamFortressClassic.js';
import * as Scenes_DayOfDefeat from './GoldSrc/Scenes_DayOfDefeat.js';
import * as Scenes_Quake from './Quake/Scenes_Quake.js';
import * as Scenes_SuperMonkeyBall from './SuperMonkeyBall/Scenes_SuperMonkeyBall.js';
import * as Scenes_DragonQuest8 from './DragonQuest8/scenes.js';
import * as Scenes_Morrowind from './Morrowind/Scenes.js';
import * as Scenes_EstrangedActI from './SourceEngine/Scenes_EstrangedActI.js';
import * as Scenes_AShortHike from './AShortHike/Scenes.js';
import * as Scenes_NeonWhite from './NeonWhite/Scenes.js';
import * as Scenes_OuterWilds from './OuterWilds/Scenes.js';
import * as Scenes_CrashWarped from './CrashWarped/scenes.js';
import * as Scenes_PlusForXP from './PlusForXP/scenes.js';
import * as Scenes_MarioKart64 from './MarioKart64/scenes.js';
import * as Scenes_TopGearRally from './TopGearRally/scenes.js';
import * as Scenes_KirbyAirRide from './KirbyAirRide/scenes.js';
import * as Scenes_Descent1 from './Descent1_2/Scenes_Descent1.js';
import * as Scenes_Descent2 from './Descent1_2/Scenes_Descent2.js';
import * as Scenes_Descent2Vertigo from './Descent1_2/Scenes_Descent2Vertigo.js';
import * as Scenes_Spyro from './Spyro/scenes.js';
import * as Scenes_CrazyTaxi from './CrazyTaxi/scenes.js';
import * as Scenes_TokyoMirageSessionsSharpFE from './TokyoMirageSessionsSharpFE/scenes.js';
import * as Scenes_CasperSD from './CasperSpiritDimensions/scenes.js';
import * as Scenes_RatchetAndClank from './RatchetAndClank/scenes.js';
import * as Scenes_RagnarokOnline from './RagnarokOnline/scenes.js';
import * as Scenes_PaperMarioTheOrigamiKing from './PaperMarioTheOrigamiKing/scenes.js';
import * as Scenes_NarutoGNT4 from './NarutoGNT4/scenes.js'
import * as Scenes_KingdomHeartsDDD from './KingdomHeartsDDD/scenes.js';
import * as Scenes_KingdomHeartsBBS from './KingdomHeartsDDD/scenes_bbs.js';
import * as Scenes_RumbleRacing from "./RumbleRacing/Scenes.js";
import * as Scenes_PS2OsdSys from './PS2OsdSys/Scenes.js';

import { DroppedFileSceneDesc, traverseFileSystemDataTransfer } from './Scenes_FileDrops.js';

import { UI, Panel } from './ui.js';
import { Camera, FPSCameraController } from './Camera.js';
import { assertExists, assert } from './util.js';
import { loadRustLib } from './rustlib.js';
import { DataFetcher } from './DataFetcher.js';
import { mat4 } from 'gl-matrix';
import { GlobalSaveManager, SaveStateLocation } from './SaveManager.js';
import { RenderStatistics } from './RenderStatistics.js';
import { Color } from './Color.js';
import { standardFullClearRenderPassDescriptor } from './gfx/helpers/RenderGraphHelpers.js';

import { SceneDesc, SceneGroup, SceneContext, Destroyable, SceneAudioDesc } from './SceneBase.js';
import { prepareFrameDebugOverlayCanvas2D } from './DebugJunk.js';
import { downloadBlob } from './DownloadUtils.js';
import { DataShare } from './DataShare.js';
import InputManager from './InputManager.js';
import { WebXRContext } from './WebXR.js';
import { debugJunk } from './DebugJunk.js';
import { IS_DEVELOPMENT } from './BuildVersion.js';
import { GfxPlatform } from './gfx/platform/GfxPlatform.js';
import { SaveState, SaveStateSerializer } from './SaveState.js';
import ArrayBufferSlice from './ArrayBufferSlice.js';
import {clamp} from "./MathHelpers";

const sceneGroups: (string | SceneGroup)[] = [
    "Development",
    Scenes_Example.sceneGroup,
    "Wii",
    Scenes_MarioKartWii.sceneGroup,
    Scenes_KirbysReturnToDreamLand.sceneGroup,
    Scenes_Klonoa.sceneGroup,
    Scenes_Zelda_SkywardSword.sceneGroup,
    Scenes_Okami.sceneGroup,
    Scenes_SuperMarioGalaxy1.sceneGroup,
    Scenes_SuperMarioGalaxy2.sceneGroup,
    Scenes_SuperPaperMario.sceneGroup,
    Scenes_SuperSmashBrosBrawl.sceneGroup,
    Scenes_WiiSports.sceneGroup,
    Scenes_WiiSportsResort.sceneGroup,
    "GameCube",
    Scenes_KirbyAirRide.sceneGroup,
    Scenes_LuigisMansion.sceneGroup,
    Scenes_MarioKartDoubleDash.sceneGroup,
    Scenes_MetroidPrime.sceneGroupMP1,
    Scenes_MetroidPrime.sceneGroupMP2,
    Scenes_PaperMario_TheThousandYearDoor.sceneGroup,
    Scenes_Pikmin2.sceneGroup,
    Scenes_StarFoxAdventures.sceneGroup,
    Scenes_SuperMonkeyBall.sceneGroup,
    Scenes_SuperMarioSunshine.sceneGroup,
    Scenes_ZeldaTwilightPrincess.sceneGroup,
    Scenes_ZeldaWindWaker.sceneGroup,
    "Nintendo 3DS",
    Scenes_KingdomHeartsDDD.sceneGroup,
    Scenes_LuigisMansion3D.sceneGroup,
    Scenes_Zelda_MajorasMask3D.sceneGroup,
    Scenes_Zelda_OcarinaOfTime3D.sceneGroup,
    "Nintendo DS",
    Scenes_MarioKartDS.sceneGroup,
    Scenes_MetroidPrimeHunters.sceneGroup,
    Scenes_NewSuperMarioBrosDS.sceneGroup,
    Scenes_PokemonPlatinum.sceneGroup,
    Scenes_PokemonHGSS.sceneGroup,
    Scenes_SuperMario64DS.sceneGroup,
    "Nintendo 64",
    Scenes_BanjoKazooie.sceneGroup,
    Scenes_BanjoTooie.sceneGroup,
    Scenes_BeetleAdventureRacing.sceneGroup,
    Scenes_DiddyKongRacing.sceneGroup,
    Scenes_Glover.sceneGroup,
    Scenes_MarioKart64.sceneGroup,
    Scenes_PaperMario64.sceneGroup,
    Scenes_Pilotwings64.sceneGroup,
    Scenes_PokemonSnap.sceneGroup,
    Scenes_Zelda_OcarinaOfTime.sceneGroup,
    "PlayStation 2",
    Scenes_DragonQuest8.sceneGroup,
    Scenes_FFX.sceneGroup,
    Scenes_GTA.sceneGroup.iii,
    Scenes_KatamariDamacy.sceneGroup,
    Scenes_KingdomHearts.sceneGroup,
    Scenes_KingdomHeartsIIFinalMix.sceneGroup,
    Scenes_RumbleRacing.sceneGroup,
    Scenes_PS2OsdSys.sceneGroup,
    "Xbox",
    Scenes_SpongeBobBFBB.sceneGroup,
    Scenes_SpongeBobTSSM.sceneGroup,
    "PC",
    Scenes_DarkSouls.sceneGroup,
    Scenes_DarkSoulsCollision.sceneGroup,
    Scenes_Fez.sceneGroup,
    Scenes_RagnarokOnline.sceneGroup,
    Scenes_CounterStrikeSource.sceneGroup,
    Scenes_DayOfDefeatSource.sceneGroup,
    Scenes_HalfLife2.sceneGroup,
    Scenes_HalfLife2DM.sceneGroup,
    Scenes_Halo1.sceneGroup,
    Scenes_NfsMostWanted.sceneGroup,
    Scenes_TeamFortress2.sceneGroup,
    Scenes_Portal.sceneGroup,
    Scenes_Portal2.sceneGroup,
    Scenes_WorldOfWarcraft.vanillaSceneGroup,
    Scenes_WorldOfWarcraft.bcSceneGroup,
    Scenes_WorldOfWarcraft.wotlkSceneGroup,
    "Experimental",
    Scenes_CrashWarped.sceneGroup,
    Scenes_CrazyTaxi.sceneGroup,
    Scenes_Spyro.sceneGroup,
    Scenes_Spyro.sceneGroup2,
    Scenes_Spyro.sceneGroup3,
    Scenes_RatchetAndClank.sceneGroup1,
    Scenes_RatchetAndClank.sceneGroup2,
    Scenes_PlusForXP.sceneGroup,
    Scenes_DonkeyKong64.sceneGroup,
    Scenes_DonkeyKongCountryReturns.sceneGroup,
    Scenes_Elebits.sceneGroup,
    Scenes_GTA.sceneGroup.vc,
    Scenes_GTA.sceneGroup.sa,
    Scenes_CasperSD.sceneGroup,
    Scenes_MarioAndSonicAtThe2012OlympicGames.sceneGroup,
    Scenes_MetroidPrime.sceneGroupMP3,
    Scenes_NarutoGNT4.sceneGroup,
    Scenes_PaperMarioTheOrigamiKing.sceneGroup,
    Scenes_Psychonauts.sceneGroup,
    Scenes_SpongebobRevengeOfTheFlyingDutchman.sceneGroup,
    Scenes_SonicColors.sceneGroup,
    Scenes_SuperMarioOdyssey.sceneGroup,
    Scenes_SuperSmashBrosMelee.sceneGroup,
    Scenes_WiiUTransferTool.sceneGroup,
    Scenes_Test.sceneGroup,
    Scenes_InteractiveExamples.sceneGroup,
    Scenes_SunshineWater.sceneGroup,
    Scenes_TheWitness.sceneGroup,
    Scenes_WiiBanner.sceneGroup,
    Scenes_Zelda_OcarinaOfTime_Beta.sceneGroup,
    Scenes_CounterStrikeGO.sceneGroup,
    Scenes_HalfLife2LostCoast.sceneGroup,
    Scenes_HalfLife2Ep1.sceneGroup,
    Scenes_HalfLife2Ep2.sceneGroup,
    Scenes_MarioKart8Deluxe.sceneGroup,
    Scenes_TheStanleyParable.sceneGroup,
    Scenes_Infra.sceneGroup,
    Scenes_JetSetRadio.sceneGroup,
    Scenes_HalfLife.sceneGroup,
    Scenes_CounterStrike.sceneGroup,
    Scenes_TeamFortressClassic.sceneGroup,
    Scenes_DayOfDefeat.sceneGroup,
    Scenes_Quake.sceneGroup,
    Scenes_Left4Dead2.sceneGroup,
    Scenes_NeoTokyo.sceneGroup,
    Scenes_Morrowind.sceneGroup,
    Scenes_EstrangedActI.sceneGroup,
    Scenes_AShortHike.sceneGroup,
    Scenes_NeonWhite.sceneGroup,
    Scenes_OuterWilds.sceneGroup,
    Scenes_Descent1.sceneGroup,
    Scenes_Descent2.sceneGroup,
    Scenes_Descent2Vertigo.sceneGroup,
    Scenes_TokyoMirageSessionsSharpFE.sceneGroup,
    Scenes_TopGearRally.sceneGroup,
    Scenes_KingdomHeartsBBS.sceneGroup,
];

enum SaveStatesAction {
    Load,
    LoadDefault,
    Save,
    Delete
};

class SceneDatabase {
    private sceneDescToGroup = new Map<SceneDesc, SceneGroup>();
    private sceneDescToId = new Map<SceneDesc, string>();
    private idToSceneDesc = new Map<string, SceneDesc>();

    public onchanged: (() => void) | null = null;

    constructor(public sceneGroups: (SceneGroup | string)[]) {
        for (const sceneGroup of sceneGroups) {
            if (typeof sceneGroup !== "object")
                continue;

            for (const sceneDesc of sceneGroup.sceneDescs)
                if (typeof sceneDesc === "object")
                    this.addSceneDesc(sceneGroup, sceneDesc);

            if (sceneGroup.sceneIdMap !== undefined) {
                for (const [altSceneId, sceneId] of sceneGroup.sceneIdMap) {
                    const altSceneDescId = `${sceneGroup.id}/${altSceneId}`;
                    const sceneDescId = `${sceneGroup.id}/${sceneId}`;
                    const sceneDesc = assertExists(this.idToSceneDesc.get(sceneDescId));
                    this.idToSceneDesc.set(altSceneDescId, sceneDesc);
                }
            }
        }
    }

    private _makeSceneDescId(sceneGroup: SceneGroup, sceneDesc: SceneDesc): string {
        return `${sceneGroup.id}/${sceneDesc.id}`;
    }

    public getSceneDescId(sceneDesc: SceneDesc): string {
        return this.sceneDescToId.get(sceneDesc)!;
    }

    public getSceneDescGroup(sceneDesc: SceneDesc): SceneGroup {
        return this.sceneDescToGroup.get(sceneDesc)!;
    }

    public getSceneDescForId(sceneDescId: string): SceneDesc | null {
        return this.idToSceneDesc.get(sceneDescId) ?? null;
    }

    public getSceneDescForGroupAndId(sceneGroupId: string, sceneId: string): SceneDesc | null {
        const sceneDescId = `${sceneGroupId}/${sceneId}`;
        return this.getSceneDescForId(sceneDescId);
    }

    public addSceneDesc(sceneGroup: SceneGroup, sceneDesc: SceneDesc): void {
        assert(sceneGroup.sceneDescs.includes(sceneDesc));
        const sceneDescId = this._makeSceneDescId(sceneGroup, sceneDesc);
        this.sceneDescToGroup.set(sceneDesc, sceneGroup);
        this.sceneDescToId.set(sceneDesc, sceneDescId);
        this.idToSceneDesc.set(sceneDescId, sceneDesc);

        if (this.onchanged !== null)
            this.onchanged();
    }
}

type TimeState = { isPlaying: boolean, sceneTimeScale: number, sceneTime: number };

class AnimationLoop {
    public time: number = 0.0;
    public fpsLimit: number = -1;

    // Callback that will be called when we should render a frame.
    public onupdate!: () => void;

    // Call when a frame is requested from the underlying API.
    public frameRequested = (): void => {
        const newTime = window.performance.now();

        if (this.fpsLimit > 0) {
            const millisecondsPerFrame = 1000 / this.fpsLimit;
            const millisecondsSinceLastFrame = newTime - this.time;

            // Allow up to half a frame early.
            const minNextFrameTime = millisecondsPerFrame / 2;

            if (millisecondsSinceLastFrame < minNextFrameTime)
                return;
        }

        this.time = newTime;
        this.onupdate();
    };
}

class Main {
    public toplevel: HTMLElement;
    public canvas: HTMLCanvasElement;
    public viewer: Viewer;
    public ui: UI;
    public saveManager = GlobalSaveManager;

    private preferredPlatforms: GfxPlatform[] = [];

    private droppedFileGroup: SceneGroup;
    private sceneDatabase = new SceneDatabase(sceneGroups);

    private saveStateSerializer = new SaveStateSerializer();

    private currentSceneDesc: SceneDesc | null = null;

    private loadingSceneDesc: SceneDesc | null = null;
    private destroyablePool: Destroyable[] = [];
    private dataShare = new DataShare();
    private dataFetcher: DataFetcher;
    private lastUpdatedURLTimeSeconds: number = -1;

    private webXRContext: WebXRContext;
    private animationLoop = new AnimationLoop();

    private updateInfo: ViewerUpdateInfo = {
        time: 0.0,
        webXRContext: null,
    };

    public sceneTimeScale = 1.0;
    private isPlaying = false;
    private isUserPlaying = false;
    private isFrameStep = false;

    public isEmbedMode = false;
    private pixelSize = 1;

    private audioDesc: SceneAudioDesc | null = null;
    private audioContext: SceneAudioContext | null = null;
    private audioContextClosePromise: Promise<void> | null = null;

    // Link to debugJunk so we can reference it from the DevTools.
    private debugJunk = debugJunk;

    constructor() {
        this.init();
    }

    public async init() {
        this.isEmbedMode = window.location.pathname === '/embed.html';

        this.toplevel = document.createElement('div');
        document.body.appendChild(this.toplevel);

        this.toplevel.ondragover = (e) => {
            if (!e.dataTransfer || !e.dataTransfer.types.includes('Files'))
                return;
            this.ui.dragHighlight.style.display = 'block';
            e.preventDefault();
        };
        this.toplevel.ondragleave = (e) => {
            this.ui.dragHighlight.style.display = 'none';
            e.preventDefault();
        };
        this.toplevel.ondrop = this._onDrop.bind(this);

        await loadRustLib();

        this.initializePlatforms();
        if (!await this.initializeViewer()) {
            return;
        }

        window.onresize = this._onResize.bind(this);

        this.animationLoop.onupdate = this.animationLoopOnUpdate.bind(this);

        this._makeUI();

        this.dataFetcher = new DataFetcher(this.ui.sceneSelect);
        await this.dataFetcher.init();

        this.droppedFileGroup = { id: "drops", name: "Dropped Files", sceneDescs: [] };
        sceneGroups.push('Other');
        sceneGroups.push(this.droppedFileGroup);

        this.ui.sceneSelect.setSceneDatabase(this.sceneDatabase);

        window.onhashchange = this._onHashChange.bind(this);

        if (this.currentSceneDesc === null)
            this._loadInitialStateFromHash();

        if (this.currentSceneDesc === null) {
            // Make the user choose a scene if there's nothing loaded by default...
            this.ui.sceneSelect.setExpanded(true);
        }

        this._onRequestAnimationFrame();
    }

    private _reloadCurrentSceneDesc(saveState: SaveState | null = null): void {
        if (saveState === null)
            saveState = this._getSceneSaveState();
        if (this.currentSceneDesc !== null)
            this._loadSceneDesc(this.currentSceneDesc, saveState, true);
    }

    private initializePlatforms(): void {
        let defaultPlatform = GfxPlatform.WebGL2;
        if (location.search.includes('webgpu'))
            defaultPlatform = GfxPlatform.WebGPU;

        this.preferredPlatforms = [];
        this.preferredPlatforms.push(defaultPlatform);
        this.preferredPlatforms.push(defaultPlatform === GfxPlatform.WebGPU ? GfxPlatform.WebGL2 : GfxPlatform.WebGPU);
    }

    private async initializeViewer(): Promise<boolean> {
        const platformsToTry = this.preferredPlatforms;
        assert(platformsToTry.length !== 0);

        // Create a new canvas.
        const canvas = document.createElement('canvas');
        const currentPlatform = this.viewer !== undefined ? this.viewer.gfxDevice.queryVendorInfo().platform : null;

        // No sense in trying to recreate the current platform.
        let error = InitErrorCode.SUCCESS;
        for (let i = 0; i < platformsToTry.length; i++) {
            const platform = platformsToTry[i];

            // Already good.
            if (platform === currentPlatform)
                return true;

            const ret = platform === GfxPlatform.WebGL2 ?
                await initializeViewerWebGL2(canvas) :
                await initializeViewerWebGPU(canvas);

            error = ret.error;
            if (error !== InitErrorCode.SUCCESS)
                continue;

            // Success; initialize.
            if (this.canvas !== undefined)
                this.toplevel.removeChild(this.canvas);

            this.canvas = canvas;
            this.canvas.style.imageRendering = 'pixelated';
            this.canvas.style.outline = 'none';
            this.canvas.style.touchAction = 'none';

            // Immediately resize the canvas.
            this._onResize();

            this.toplevel.appendChild(this.canvas);

            if (this.viewer !== undefined)
                this._destroyScene();

            assert(ret.viewer !== undefined);
            this.viewer = ret.viewer;

            this.webXRContext = new WebXRContext(this.viewer.gfxDevice, this.viewer.gfxSwapChain);
            this.webXRContext.onframe = this.animationLoop.frameRequested;
            this.webXRContext.onsupportedchanged = this._syncWebXRSettingsVisible.bind(this);

            this.viewer.onstatistics = (statistics: RenderStatistics): void => {
                this.ui.statisticsPanel.addRenderStatistics(statistics);
            };
            this.viewer.oncamerachanged = (force: boolean) => {
                this._autoSaveState(force);
            };
            this.viewer.inputManager.ondraggingmodechanged = () => {
                this.ui.setDraggingMode(this.viewer.inputManager.getDraggingMode());
            };

            // HACK(jstpierre): Change the initialization here.
            if (this.ui !== undefined) {
                this.ui.setViewer(this.viewer);
                this._syncWebXRSettingsVisible();
            }

            return true;
        }

        assert(error !== InitErrorCode.SUCCESS);
        this.toplevel.appendChild(makeErrorUI(error));
        return false;
    }

    private async _swapPlatforms() {
        if (this.preferredPlatforms.length <= 1)
            return;

        const sceneSaveState = this._getSceneSaveState();

        this._destroyScene();

        // Wipe DataShare, since the data in there might be for the existing device/platform/
        this.dataShare.pruneOldObjects(this.viewer.gfxDevice, 0);

        // Shuffle around.
        const platform = this.preferredPlatforms.shift()!;
        this.preferredPlatforms.push(platform);
        await this.initializeViewer();

        this._reloadCurrentSceneDesc(sceneSaveState);
    }

    private initialPlayAllowed(): boolean {
        return this.audioDesc === null || this.audioContext !== null || !this.audioDesc.initiallyPausedIfNotUserActivated;
    }

    private setIsPlayingInitially(v: boolean): void {
        this.setIsPlaying(v && this.initialPlayAllowed());
        this.isUserPlaying = v;
        if (v && !this.isPlaying)
            this.ui.playPauseButton.setAutoplayFailure();
    }

    private setIsPlaying(v: boolean): void {
        this.isUserPlaying = v;
        if (this.isPlaying === v)
            return;

        this.isPlaying = v;
        this.ui.playPauseButton.setIsPlaying(v);

        if (IS_DEVELOPMENT)
            this._saveCurrentTimeState(this._getCurrentSceneDescId()!);

        if (this.isPlaying)
            this.tryToStartAudioContext();
    }

    private _decodeHashString(hashString: string): [string, SaveState | null] {
        let sceneDescId: string = '', saveStateStr: string | null = null;
        const firstSemicolon = hashString.indexOf(';');
        if (firstSemicolon >= 0) {
            sceneDescId = hashString.slice(0, firstSemicolon);
            saveStateStr = hashString.slice(firstSemicolon + 1);
        } else {
            sceneDescId = hashString;
        }

        const saveState = saveStateStr !== null ? this._deserializeSaveState(saveStateStr) : null;
        return [sceneDescId, saveState];
    }

    private _decodeHash(): [string | null, SaveState | null] {
        const hash = window.location.hash;
        if (hash.startsWith('#')) {
            return this._decodeHashString(decodeURIComponent(hash.slice(1)));
        } else {
            return ['', null];
        }
    }

    private _onHashChange(): void {
        const [sceneDescId, sceneSaveState] = this._decodeHash();
        const sceneDesc = sceneDescId !== null ? this.sceneDatabase.getSceneDescForId(sceneDescId) : null;
        if (sceneDesc !== null)
            this._loadSceneDesc(sceneDesc, sceneSaveState);
    }

    private _loadInitialStateFromHash(): void {
        let [sceneDescId, sceneSaveState] = this._decodeHash();
        const sceneDesc = sceneDescId !== null ? this.sceneDatabase.getSceneDescForId(sceneDescId) : null;
        if (sceneDesc !== null) {
            // Load save slot 0 from session storage.
            if (sceneSaveState === null) {
                const key = this.saveManager.getSaveStateSlotKey(sceneDescId!, 0);
                sceneSaveState = this._deserializeSaveState(this.saveManager.loadState(key));
            }
            this._loadSceneDesc(sceneDesc, sceneSaveState);
        }
    }

    private _exportSaveData() {
        const saveData = this.saveManager.export();
        const date = new Date();
        downloadBlob(`noclip_export_${date.toISOString()}.nclsp`, new Blob([saveData]));
    }

    private _pickSaveStatesAction(inputManager: InputManager): SaveStatesAction {
        if (inputManager.isKeyDown('ShiftLeft'))
            return SaveStatesAction.Save;
        else if (inputManager.isKeyDown('AltLeft'))
            return SaveStatesAction.Delete;
        else
            return SaveStatesAction.Load;
    }

    private _checkKeyShortcuts() {
        const inputManager = this.viewer.inputManager;
        if (inputManager.isKeyDownEventTriggered('KeyZ'))
            this._toggleUI();
        if (inputManager.isKeyDownEventTriggered('KeyT'))
            this.ui.sceneSelect.expandAndFocus();
        for (let i = 1; i <= 9; i++) {
            if (inputManager.isKeyDownEventTriggered('Digit' + i)) {
                if (this.currentSceneDesc) {
                    const key = this._getSaveStateSlotKey(i);
                    const action = this._pickSaveStatesAction(inputManager);
                    this.doSaveStatesAction(action, key);
                }
            }
        }

        if (inputManager.isKeyDownEventTriggered('Numpad3'))
            this._exportSaveData();
        if (inputManager.isKeyDownEventTriggered('Period'))
            this.setIsPlaying(!this.isPlaying);
        if (inputManager.isKeyDown('Comma')) {
            this.setIsPlaying(false);
            this.isFrameStep = true;
        }
        if (inputManager.isKeyDownEventTriggered('F4'))
            this._swapPlatforms();
        if (inputManager.isKeyDownEventTriggered('F9'))
            this._reloadCurrentSceneDesc();
    }

    private async _onWebXRStateRequested(state: boolean) {
        if (!this.webXRContext)
            return;

        if (state) {
            try {
                await this.webXRContext.start();
                if (!this.webXRContext.xrSession) {
                    return;
                }
                mat4.getTranslation(this.viewer.xrCameraController.offset, this.viewer.camera.worldMatrix);
                this.webXRContext.xrSession.addEventListener('end', () => {
                    this.ui.toggleWebXRCheckbox(false);
                });
            } catch (e) {
                console.error("Failed to start XR");
                this.ui.toggleWebXRCheckbox(false);
            }
        } else {
            this.webXRContext.end();
        }
    }

    private animationLoopOnUpdate(): void {
        this._checkKeyShortcuts();

        prepareFrameDebugOverlayCanvas2D();

        if (!this.viewer.externalControl) {
            this.updateInfo.time = this.animationLoop.time;
            this.updateInfo.webXRContext = this.webXRContext.xrSession !== null ? this.webXRContext : null;

            let sceneTimeScale = this.sceneTimeScale;
            if (this.isFrameStep) {
                sceneTimeScale /= 4.0;
                this.isFrameStep = false;
            } else if (!this.isPlaying) {
                sceneTimeScale = 0.0;
            }

            this.viewer.sceneTimeScale = sceneTimeScale;
            this.viewer.update(this.updateInfo);
        }

        this.ui.update();
    };

    private _onRequestAnimationFrame = (): void => {
        if (this.webXRContext.xrSession !== null) {
            // Currently presenting to XR. Skip the canvas render.
        } else {
            this.animationLoop.frameRequested();
        }

        window.requestAnimationFrame(this._onRequestAnimationFrame);
    };

    private async _onDrop(e: DragEvent) {
        this.ui.dragHighlight.style.display = 'none';

        if (!e.dataTransfer || e.dataTransfer.files.length === 0)
            return;

        e.preventDefault();
        const transfer = e.dataTransfer;
        const files = await traverseFileSystemDataTransfer(transfer);
        const sceneDesc = new DroppedFileSceneDesc(files);
        this.droppedFileGroup.sceneDescs.push(sceneDesc);
        this.sceneDatabase.addSceneDesc(this.droppedFileGroup, sceneDesc);
        this._loadSceneDesc(sceneDesc);
    }

    private _onResize() {
        resizeCanvas(this.canvas, window.innerWidth, window.innerHeight, window.devicePixelRatio / this.pixelSize);
    }

    private _getSceneSaveState(): SaveState {
        const saveState: SaveState = {
            cameraWorldMatrix: this.viewer.camera.worldMatrix,
            sceneData: null,
        };

        // TODO(jstpierre): Pass DataView into serializeSaveState
        if (this.viewer.scene !== null && this.viewer.scene.serializeSaveState) {
            const extraData = new ArrayBuffer(512);
            const byteLength = this.viewer.scene.serializeSaveState(extraData, 0);
            saveState.sceneData = new ArrayBufferSlice(extraData, 0, byteLength);
        }

        if (this.saveManager.loadSetting("SaveStateFovY", false) && this.viewer.camera.fovY !== Camera.DefaultFovY) {
            saveState.fovY = this.viewer.camera.fovY;
        }

        return saveState;
    }

    private _getSceneSaveStateStr() {
        const saveState = this._getSceneSaveState();
        return this.saveStateSerializer.serializeSaveState(saveState);
    }

    private _getCurrentSceneDescId() {
        if (this.currentSceneDesc === null)
            return null;

        return this.sceneDatabase.getSceneDescId(this.currentSceneDesc);
    }

    private _applyTimeState(timeState: TimeState): void {
        this.setIsPlayingInitially(timeState.isPlaying);
        this.sceneTimeScale = timeState.sceneTimeScale;
        this.viewer.sceneTime = timeState.sceneTime;
    }

    private _loadTimeState(sceneDescId: string): TimeState | null {
        const timeStateKey = `TimeState/${sceneDescId}`;
        const timeStateStr = this.saveManager.loadStateFromLocation(timeStateKey, SaveStateLocation.SessionStorage);
        if (!timeStateStr)
            return null;

        const timeState = JSON.parse(timeStateStr) as TimeState;
        return timeState;
    }

    private _saveCurrentTimeState(sceneDescId: string): void {
        const timeState: TimeState = { isPlaying: this.isUserPlaying, sceneTimeScale: this.sceneTimeScale, sceneTime: this.viewer.sceneTime };
        const timeStateStr = JSON.stringify(timeState);
        const timeStateKey = `TimeState/${sceneDescId}`;
        this.saveManager.saveTemporaryState(timeStateKey, timeStateStr);
    }

    private _autoSaveState(forceUpdateURL: boolean = false) {
        if (this.currentSceneDesc === null)
            return;

        const sceneStateStr = this._getSceneSaveStateStr();
        const currentSceneDescId = this._getCurrentSceneDescId()!;
        const key = this.saveManager.getSaveStateSlotKey(currentSceneDescId, 0);
        this.saveManager.saveTemporaryState(key, sceneStateStr);

        if (IS_DEVELOPMENT)
            this._saveCurrentTimeState(currentSceneDescId);

        const saveState = `${currentSceneDescId};${sceneStateStr}`;
        this.ui.setShareSaveState(saveState);

        let shouldUpdateURL = forceUpdateURL;
        if (!shouldUpdateURL) {
            const timeSeconds = window.performance.now() / 1000;
            const secondsElapsedSinceLastUpdatedURL = timeSeconds - this.lastUpdatedURLTimeSeconds;

            if (secondsElapsedSinceLastUpdatedURL >= 2)
                shouldUpdateURL = true;
        }

        if (shouldUpdateURL) {
            window.history.replaceState('', document.title, `#${saveState}`);

            const timeSeconds = window.performance.now() / 1000;
            this.lastUpdatedURLTimeSeconds = timeSeconds;
        }
    }

    private _saveStateAndUpdateURL(): void {
        this._autoSaveState(true);
    }

    private _getSaveStateSlotKey(slotIndex: number): string {
        return this.saveManager.getSaveStateSlotKey(assertExists(this._getCurrentSceneDescId()), slotIndex);
    }

    private _applySaveState(saveState: SaveState): void {
        mat4.copy(this.viewer.camera.worldMatrix, saveState.cameraWorldMatrix);

        if (this.viewer.scene !== null && this.viewer.scene.deserializeSaveState && saveState.sceneData !== null)
            this.viewer.scene.deserializeSaveState(saveState.sceneData);

        if (this.viewer.cameraController !== null)
            this.viewer.cameraController.cameraUpdateForced();

        if (saveState.fovY !== undefined)
            this.viewer.camera.fovY = saveState.fovY;
    }

    private _deserializeSaveState(str: string | null): SaveState | null {
        if (str === null)
            return null;

        const saveState: SaveState = {
            cameraWorldMatrix: mat4.create(),
            sceneData: null,
        };

        if (!this.saveStateSerializer.deserializeSaveState(saveState, str))
            return null;

        return saveState;
    }

    private _loadSaveStateString(str: string | null): boolean {
        const saveState = this._deserializeSaveState(str);
        if (saveState !== null) {
            this._applySaveState(saveState);
            return true;
        } else {
            return false;
        }
    }

    private _onSceneChanged(scene: SceneGfx, saveState: SaveState | null, timeState: TimeState | null): void {
        scene.onstatechanged = () => {
            this._saveStateAndUpdateURL();
        };

        if (this.audioContext !== null && scene.receiveAudioContext)
            scene.receiveAudioContext(this.audioContext);

        let scenePanels: Panel[] = [];
        if (scene.createPanels)
            scenePanels = scene.createPanels();
        this.ui.setScenePanels(scenePanels);

        // Force time to play when loading a map.
        this.setIsPlayingInitially(true);

        const sceneDescId = this._getCurrentSceneDescId()!;
        this.saveManager.setCurrentSceneDescId(sceneDescId);

        if (scene.createCameraController !== undefined)
            this.viewer.setCameraController(scene.createCameraController());
        if (this.viewer.cameraController === null)
            this.viewer.setCameraController(new FPSCameraController());

        if (saveState !== null) {
            this._applySaveState(saveState);
        } else {
            const camera = this.viewer.camera;

            const key = this.saveManager.getSaveStateSlotKey(sceneDescId, 1);
            const didLoadSaveState = this._loadSaveStateString(this.saveManager.loadState(key));

            if (!didLoadSaveState) {
                if (scene.getDefaultWorldMatrix !== undefined)
                    scene.getDefaultWorldMatrix(camera.worldMatrix);
                else
                    mat4.identity(camera.worldMatrix);
            }
        }

        if (timeState !== null)
            this._applyTimeState(timeState);

        mat4.getTranslation(this.viewer.xrCameraController.offset, this.viewer.camera.worldMatrix);

        this.ui.sceneChanged();
        this._saveStateAndUpdateURL();
    }

    private _onSceneDescSelected(sceneDesc: SceneDesc) {
        this._loadSceneDesc(sceneDesc);
    }

    private doSaveStatesAction(action: SaveStatesAction, key: string): void {
        if (action === SaveStatesAction.Save) {
            this.saveManager.saveState(key, this._getSceneSaveStateStr());
        } else if (action === SaveStatesAction.Delete) {
            this.saveManager.deleteState(key);
        } else if (action === SaveStatesAction.Load) {
            const state = this.saveManager.loadState(key);
            if (this._loadSaveStateString(state))
                this._saveStateAndUpdateURL();
        } else if (action === SaveStatesAction.LoadDefault) {
            const state = this.saveManager.loadStateFromLocation(key, SaveStateLocation.Defaults);
            if (this._loadSaveStateString(state))
                this._saveStateAndUpdateURL();
        }
    }

    // How many previous scenes of data share contents to keep? Set it to 0 for leak checking.
    private get loadSceneDelta(): number {
        return this.saveManager.loadSetting("LoadSceneDelta", 1);
    }

    private set loadSceneDelta(v: number) {
        this.saveManager.saveSetting("LoadSceneDelta", v);
    }

    private _destroyScene(): void {
        const device = this.viewer.gfxDevice;

        // Tear down old scene.
        if (this.dataFetcher !== null)
            this.dataFetcher.abort();
        this.ui.destroyScene();
        if (this.viewer.scene && !this.destroyablePool.includes(this.viewer.scene))
            this.destroyablePool.push(this.viewer.scene);
        this.viewer.setScene(null);
        for (let i = 0; i < this.destroyablePool.length; i++)
            this.destroyablePool[i].destroy(device);
        this.destroyablePool.length = 0;

        this.destroyAudioContext();

        this.ui.sceneChanged();
    }

    private static makeAudioContext(): AudioContext {
        return new AudioContext({ latencyHint: "interactive" });
    }

    private volume: number = 0.7;
    private mute: boolean = false;

    private updateVolume() {
        if (this.audioContext !== null) {
            this.audioContext.mainGainNode.gain.value = this.mute ? 0 : this.volume;
        }
    }

    private applyAudioContext(audioContext: AudioContext) {
        if (this.audioContext !== null)
            this.audioContext.audioContext.close();

        this.audioContext = {
            audioContext,
            mainGainNode: audioContext.createGain()
        };
        this.audioContext.mainGainNode.connect(this.audioContext.audioContext.destination);

        this.ui.muteButton.onmuteunmute = (mute: boolean) => {
            this.mute = mute;
            window.localStorage.setItem("Muted", mute ? "1" : "0");
            this.updateVolume();
        };
        this.ui.muteButton.setVisible(true);

        this.ui.volumeSlider.onchanged = (vol: number, interactive: boolean) => {
            this.volume = vol;
            this.updateVolume();
            if (!interactive)
                window.localStorage.setItem("Volume", vol.toString());
        };
        this.ui.volumeSlider.setVisible(true);

        const storedMute = window.localStorage.getItem("Muted");
        this.mute = storedMute === "1";
        this.ui.muteButton.setMute(this.mute);

        const storedVolume = window.localStorage.getItem("Volume");
        if (storedVolume !== null)
            this.volume = clamp(Number.parseFloat(storedVolume), 0, 1);
        this.ui.volumeSlider.setVolume(this.volume);

        this.updateVolume();
    }

    private destroyAudioContext() {
        this.audioDesc = null;
        if (this.audioContext !== null) {
            this.audioContextClosePromise = this.audioContext.audioContext.close();
            this.audioContext = null;
        }

        this.ui.muteButton.onmuteunmute = null;
        this.ui.muteButton.setVisible(false);

        this.ui.volumeSlider.onchanged = null;
        this.ui.volumeSlider.setVisible(false);
    }

    public async tryToStartAudioContext(): Promise<boolean> {
        if (this.scene === null || this.audioDesc === null || this.audioContext !== null) {
            return false;
        }

        await this.closeAndOpenAudioContextIfNeeded(this.audioDesc);

        if (this.audioContext !== null) {
            if (this.scene.receiveAudioContext)
                this.scene.receiveAudioContext(this.audioContext);
            return true;
        }

        return false;
    }

    private closeAndOpenAudioContextIfNeeded(audioDesc: SceneAudioDesc | null): Promise<void> {
        // If there is an outstanding close promise, wait on it so only one AudioContext exists.
        let audioContextClosePromise: Promise<void>;
        if (this.audioContextClosePromise !== null) {
            audioContextClosePromise = this.audioContextClosePromise;
            this.audioContextClosePromise = null;
        } else {
            audioContextClosePromise = Promise.resolve();
        }

        if (audioDesc) {
            // Incoming scene requires an AudioContext.
            //
            // Attempt to proactively create one in "running" state if user's autoplay policy permits.
            //
            // From https://webaudio.github.io/web-audio-api/#AudioContext:
            // > An AudioContext is said to be allowed to start if the user agent allows the context
            // > state to transition from "suspended" to "running". A user agent may disallow this
            // > initial transition, and to allow it only when the AudioContext’s relevant global
            // > object has sticky activation.
            //
            // However, sticky activation is not the only deciding factor. Users may have explicitly
            // allowed (or denied) autoplay through the browser's per-domain settings. This method
            // uses a brief timeout and onstatechange to empirically detect the effective autoplay
            // condition.
            const audioContextOpen = () => {
                return new Promise<void>((resolve) => {
                    const audioContext = Main.makeAudioContext();

                    const doResolve = (success: boolean) => {
                        // Apply AudioContext if we started successfully otherwise close it.
                        if (success)
                            this.applyAudioContext(audioContext);
                        else if (audioContext.state !== "closed")
                            this.audioContextClosePromise = audioContext.close();
                        resolve();
                    };

                    // In a perfect world, this will actually happen.
                    if (audioContext.state === "running") {
                        doResolve(true);
                        return;
                    }

                    // On recent Firefox versions we can use https://w3c.github.io/autoplay/
                    // to avoid the timeout-based not-allowed detection.
                    if ((navigator as any).getAutoplayPolicy &&
                        (navigator as any).getAutoplayPolicy(audioContext) !== "allowed") {
                        doResolve(false);
                        return;
                    }

                    // Other browsers require us to listen for onstatechange with a non-trivial
                    // timeout as the not-allowed detection mechanism :/
                    const timeoutId = setTimeout(() => {
                        doResolve(false);
                    }, 300);
                    audioContext.onstatechange = () => {
                        audioContext.onstatechange = null;
                        clearTimeout(timeoutId);
                        doResolve(audioContext.state === "running");
                    };
                });
            };
            return audioContextClosePromise.then(audioContextOpen, audioContextOpen);
        } else {
            // Incoming scene does not require an AudioContext.
            // Just wait for the outstanding close.
            return audioContextClosePromise;
        }
    }

    private _loadSceneDesc(sceneDesc: SceneDesc, saveState: SaveState | null = null, force: boolean = false): void {
        if (this.currentSceneDesc === sceneDesc && !force) {
            if (saveState !== null)
                this._applySaveState(saveState);
            return;
        }

        this._destroyScene();
        const sceneGroup = this.sceneDatabase.getSceneDescGroup(sceneDesc);

        // Unhide any hidden scene groups upon being loaded.
        if (sceneGroup.hidden)
            sceneGroup.hidden = false;
        if (sceneDesc.hidden)
            sceneDesc.hidden = false;

        this.currentSceneDesc = sceneDesc;
        this.ui.sceneSelect.setCurrentDesc(sceneGroup, this.currentSceneDesc);

        this.ui.sceneSelect.setProgress(0);

        const device = this.viewer.gfxDevice;
        const dataFetcher = this.dataFetcher;
        dataFetcher.reset();
        const dataShare = this.dataShare;
        const uiContainer: HTMLElement = document.createElement('div');
        this.ui.sceneUIContainer.appendChild(uiContainer);
        const destroyablePool: Destroyable[] = this.destroyablePool;
        const inputManager = this.viewer.inputManager;
        inputManager.reset();
        const viewerInput = this.viewer.viewerRenderInput;
        const sceneLoader = this;

        const timeState = IS_DEVELOPMENT ? this._loadTimeState(this.sceneDatabase.getSceneDescId(sceneDesc)) : null;
        const initialSceneTime = timeState !== null ? timeState.sceneTime : 0;

        const context: SceneContext = {
            device, dataFetcher, dataShare, uiContainer, destroyablePool, inputManager, viewerInput, sceneLoader, initialSceneTime,
        };

        // We save loadSceneDelta's worth of old objects -- the idea being that if you're navigating between similar
        // scenes, we want to keep stuff in the data share (e.g. going between two Mario Kart tracks, you want to
        // keep the models for the same objects so we don't need to redownload them). Any objects that haven't been
        // touched since then will get eliminated eventually.
        this.dataShare.pruneOldObjects(device, this.loadSceneDelta);

        if (this.loadSceneDelta === 0)
            this.viewer.gfxDevice.checkForLeaks();

        this.dataShare.loadNewScene();
        window.dispatchEvent(new Event('loadNewScene'));

        this.loadingSceneDesc = sceneDesc;
        const scenePromise = sceneDesc.createScene(device, context);

        if (scenePromise === null) {
            console.error(`Cannot load ${sceneDesc.id}. Probably an unsupported file extension.`);
            throw new Error("whoops");
        }

        // Finish closing outstanding AudioContext and attempt to start a new one if the scene wants one.
        // Gobble any exceptions so this doesn't prevent the scenePromise from going through.
        this.audioDesc = sceneDesc.audio ? sceneDesc.audio : null;
        const audioContextPromise = this.closeAndOpenAudioContextIfNeeded(this.audioDesc).catch(() => {});

        Promise.all([scenePromise, audioContextPromise]).then(([scene, _]: [SceneGfx, void]) => {
            if (this.loadingSceneDesc === sceneDesc) {
                dataFetcher.setProgress();
                this.loadingSceneDesc = null;
                this.viewer.setScene(scene);
                this._onSceneChanged(scene, saveState, timeState);
            }
        });

        // Set window title.
        document.title = `${sceneDesc.name} - ${sceneGroup.name} - noclip`;
    }

    // SceneLoader API
    public loadSceneById(sceneGroup: string, sceneId: string, saveState: SaveState | null): void {
        const sceneDesc = assertExists(this.sceneDatabase.getSceneDescForGroupAndId(sceneGroup, sceneId));
        this._loadSceneDesc(sceneDesc, saveState, true);
    }

    private _makeUI() {
        this.ui = new UI(this.viewer);
        this.ui.setEmbedMode(this.isEmbedMode);
        this.toplevel.appendChild(this.ui.elem);
        this.ui.sceneSelect.onscenedescselected = this._onSceneDescSelected.bind(this);
        this.ui.xrSettings.onWebXRStateRequested = this._onWebXRStateRequested.bind(this);
        this.ui.playPauseButton.onplaypause = this.setIsPlaying.bind(this);
        this._syncWebXRSettingsVisible();
    }

    private _syncWebXRSettingsVisible(): void {
        if (this.ui === undefined)
            return;
        this.ui.xrSettings.setVisible(this.webXRContext.isSupported);
    }

    private _toggleUI(visible?: boolean) {
        this.ui.toggleUI(visible);
    }

    // Hooks for people who want to mess with stuff.
    public getStandardClearColor(): Color {
        return standardFullClearRenderPassDescriptor.clearColor as Color;
    }

    public get scene() {
        return this.viewer.scene;
    }
}

// Declare a "main" object for easy access.
declare global {
    interface Window {
        main: Main;
    }
}

window.main = new Main();

// Debug utilities.
declare global {
    interface Window {
        debug: any;
        debugObj: any;
        gl: any;
    }
}
