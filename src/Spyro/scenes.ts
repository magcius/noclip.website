import { Destroyable, SceneContext, SceneDesc, SceneGroup } from "../SceneBase";
import { SceneGfx, ViewerRenderInput } from "../viewer";
import { GfxDevice, GfxFormat } from "../gfx/platform/GfxPlatform";
import { GfxRenderHelper } from "../gfx/render/GfxRenderHelper";
import { buildSpyroGround, buildSpyroSky, parseSpyroLevelSubfile, parseSpyroLevelSubfile2, SpyroLevelRawData } from "./bin";
import { parseSpyroMetalTexture, buildSpyroMobyInstances, buildSpyroMobyModels, buildSpyroSharedMobyModels, SpyroMobyModel } from "./bin_moby";
import ArrayBufferSlice from "../ArrayBufferSlice";
import { SpyroLevelData, SpyroRenderer } from "./render";
import { GfxrAttachmentSlot } from "../gfx/render/GfxRenderGraph";
import { GfxRenderInstList } from "../gfx/render/GfxRenderInstManager";
import { makeBackbufferDescSimple, opaqueBlackFullClearRenderPassDescriptor } from "../gfx/helpers/RenderGraphHelpers";
import { Checkbox, COOL_BLUE_COLOR, Panel, RENDER_HACKS_ICON } from "../ui";
import { FakeTextureHolder, TextureHolder } from "../TextureHolder";
import { CameraController } from "../Camera";
import { Color, colorNewFromRGBA } from "../Color";
import { buildSpyroRawTextures, SpyroTextureData } from "./texture";

// Credit to https://github.com/TheMobyCollective/spyro-1 for most of the moby parsing, some of the shader values and some advanced rendering logic
// Credit to "Spyro World Viewer" by Kly_Men_COmpany for the initial level ground parsing and reverse-engineering work

/*
TODO

More thoroughly check texture rotation permutations, SWV has some of them wrong. Annoying to check since they're so rare
Do more spot checking for water detection and transparency modes. It should be mostly right, aside from the opinionated wave animation
Cleanup which moby instances are visible by default and which animations are played
    These will be opinionated and can be partially disabled with a toggle

Spyro 2
    Stray geometry with scrolling texture in Shady Oasis (???)
    Mobys

Spyro 3
    Mushroom Speedway's mushrooms' stem texture has weird transparency bits
        Seems to be the same issue in the Icy Peaks thief sublevel with the supercharge panels, also some z-fighting 
    Figure out how some sublevels' textures have their COR versions loaded into VRAM
        Apparently COR textures that only appear in sublevels (as opposed to both itself and the parent level)
        won't have their data loaded into VRAM until you actually go into the sublevel itself. The tile headers
        are correctly parsed, so it's not an issue with parsing or other texture logic (the VRAM it's pointing to is garbage).
        For now, the workaround is to just use only their lower-resolution versions. I can only assume that somewhere in either of the
        sublevel's sub-subfiles, there's additional VRAM data. It's loaded in the lower left section of the right half
        when viewing the VRAM in an emulator (enter/leave the manta ray sublevel in desert ruins for an obvious example with
        the water surface texture). The level files aren't big enough to have multiple copies of the entire image VRAM,
        so it's not a complete overwrite
    Title screen (sf7) scene subfile has a shorter header than other levels (no 24 bytes of texture entries at +0x18)
        Skipping 48 bytes before the moby instance section lands mid-section and logs "Section size too small"
    Mobys
        Cutscene mobys?
        Investigate why some sublevel mobys don't have instances (runtime created?)
    Portals
        Homeworld cutscenes (sf58, sf61, sf64, sf67) have portal sections, but their outline points are in a different order
            (apex first instead of third), so they're skipped for now
        Ground polygons that straddle a portal plane are split by the depth buffer instead of being drawn wholly over or under it
            The S3 ground's ordering key isn't decoded yet, so the S1 straddler pass can't be reused
        The game's sideways visibility bound isn't decoded, frustum culling of the outline stands in for it
        The front/back side test for one-sided portals is read from the game code but hasn't been checked in game
        Every portal is drawn open (range 42) and without the opening animation, closed portals in the game draw nothing
        The modelless c988 moby placed at each portal isn't drawn and its purpose is unknown
        The shimmer speed assumes the game's frame counter runs at 30 per second
        Past about 2.3:1 at the game's FOV, the picture runs out and the edges only show the faded background color

Nice to have

Runtime color changes to mobys. Would need to approximate them, at best. Examples are the gem chests and flight level arches in S1
Remove hardcoded tile scrolling and read from level data (tile indices and speed)
    Scrolling may be per-part rather than per-texture, since it's possible, but rare, for two parts to be scrolling/not scrolling and share a texture
Animated textures such as the supercharge panels
Look into removing the hardcoded water animation and read from level data (if it's even there, it might be runtime instead)
Misc level effects, such as vertex color "shimmering" under water sections in S2/S3 (also in Dark Hollow in S1) and lava movement
Optional weather effects, such as the snow falling in S3 Super Bonus Round
Have an option to visualize the collision data (as a wireframe maybe?)
    This is a huge part of the level subfiles. The format has been somewhat deciphered in old forum posts
Have an option to simulate the game's LOD system
    Currently there is just a toggle for high and low LOD ground parts (referred to as MDL and LOD respectively)
    It's deceptively complicated and may not be worth the effort and performance cost (ironically) with modern rendering techniques
*/

class SharedMobyModels implements Destroyable {
    constructor(public models: Map<number, SpyroMobyModel>) {

    }

    public destroy(): void {
        this.models.clear();
    }
}

class Renderer implements SceneGfx {
    public textureHolder: TextureHolder;
    private renderHelper: GfxRenderHelper;
    private renderInstListMain = new GfxRenderInstList();
    private levelRenderer: SpyroRenderer;
    private clearColor: Color;

    constructor(device: GfxDevice, data: SpyroLevelData) {
        this.renderHelper = new GfxRenderHelper(device);
        this.levelRenderer = new SpyroRenderer(this.renderHelper.renderCache, data);
        const [r, g, b] = data.sky.backgroundColor;
        this.clearColor = colorNewFromRGBA(r / 255, g / 255, b / 255);
        const textures = [...this.levelRenderer.textures, ...this.levelRenderer.mobyRenderer.textures];
        this.textureHolder = new FakeTextureHolder(textures.map((t) => ({ gfxTexture: t.gfxTexture })));
    }

    protected prepareToRender(viewerInput: ViewerRenderInput): void {
        this.renderHelper.renderInstManager.setCurrentList(this.renderInstListMain);
        this.levelRenderer.prepareToRender(this.renderHelper, viewerInput);
        this.renderHelper.prepareToRender();
    }

    public render(device: GfxDevice, viewerInput: ViewerRenderInput): void {
        this.prepareToRender(viewerInput);
        const builder = this.renderHelper.renderGraph.newGraphBuilder();
        const mainColorDesc = makeBackbufferDescSimple(GfxrAttachmentSlot.Color0, viewerInput, opaqueBlackFullClearRenderPassDescriptor);
        mainColorDesc.clearColor = this.clearColor;
        const mainDepthDesc = makeBackbufferDescSimple(GfxrAttachmentSlot.DepthStencil, viewerInput, opaqueBlackFullClearRenderPassDescriptor);
        mainDepthDesc.pixelFormat = GfxFormat.D24_S8;
        const mainColorTargetID = builder.createRenderTargetID(mainColorDesc, 'Main Color');
        const mainDepthTargetID = builder.createRenderTargetID(mainDepthDesc, 'Main Depth');
        builder.pushPass((pass) => {
            pass.setDebugName('Main');
            pass.attachRenderTargetID(GfxrAttachmentSlot.Color0, mainColorTargetID);
            pass.attachRenderTargetID(GfxrAttachmentSlot.DepthStencil, mainDepthTargetID);
            pass.exec((passRenderer) => {
                this.renderInstListMain.drawOnPassRenderer(this.renderHelper.renderCache, passRenderer);
            });
        });
        this.renderHelper.antialiasingSupport.pushPasses(builder, viewerInput, mainColorTargetID);
        builder.resolveRenderTargetToExternalTexture(mainColorTargetID, viewerInput.onscreenTexture);
        builder.execute();
        this.renderInstListMain.reset();
    }

    public createPanels(): Panel[] {
        const panel = new Panel();
        panel.customHeaderBackgroundColor = COOL_BLUE_COLOR;
        panel.setTitle(RENDER_HACKS_ICON, "Render Hacks");

        if (this.levelRenderer.mobyRenderer.hasMobys) {
            const showMobys = new Checkbox("Show mobys", this.levelRenderer.mobyRenderer.visible);
            showMobys.onchanged = () => {
                this.levelRenderer.mobyRenderer.visible = showMobys.checked;
            };
            panel.contents.appendChild(showMobys.elem);
        }

        if (this.levelRenderer.portalRenderer !== null) {
            const distanceEffects = new Checkbox("Apply portal distance effects", this.levelRenderer.portalRenderer.distanceEffects);
            distanceEffects.onchanged = () => {
                this.levelRenderer.portalRenderer!.distanceEffects = distanceEffects.checked;
            };
            panel.contents.appendChild(distanceEffects.elem);
        }

        if (this.levelRenderer.hasLowLOD()) {
            const useLowLOD = new Checkbox("Use low LOD ground", this.levelRenderer.useLowLOD);
            useLowLOD.onchanged = () => {
                this.levelRenderer.useLowLOD = useLowLOD.checked;
            };
            panel.contents.appendChild(useLowLOD.elem);
        }

        return [panel];
    }

    public adjustCameraController(c: CameraController) {
        c.setSceneMoveSpeedMult(8 / 60);
    }

    public destroy(device: GfxDevice): void {
        this.renderHelper.destroy();
        this.textureHolder.destroy(device);
        this.levelRenderer.destroy(device);
    }
}

class LevelDesc implements SceneDesc {
    public id: string;

    constructor(private gameNumber: number, private subfileID: number, public name: string, private sublevelID = 0) {
        this.id = sublevelID > 0 ? `${subfileID}_${sublevelID}` : subfileID.toString();
    }

    private parseLevelData(levelFile: ArrayBufferSlice): SpyroLevelRawData {
        switch (this.gameNumber) {
            case 1:
                return parseSpyroLevelSubfile(levelFile, this.subfileID >= 11 && this.subfileID <= 79);
            case 2:
                {
                    const levelData = parseSpyroLevelSubfile2(levelFile, 2, 0, this.subfileID >= 188);
                    levelData.vram.applyFontStripFix();
                    return levelData;
                }
            default:
                return parseSpyroLevelSubfile2(levelFile, 3, this.sublevelID, this.subfileID >= 184);
        }
    }

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        device.checkForLeaks();
        const levelFile = await context.dataFetcher.fetchData(`Spyro${this.gameNumber}/sf${this.subfileID}.bin`);
        const rawData = this.parseLevelData(levelFile);
        const mobyInstances = buildSpyroMobyInstances(rawData.mobyInstances, this.gameNumber);
        const textures = buildSpyroRawTextures(rawData.vram, rawData.textureTable.createDataView(), this.gameNumber, this.subfileID, this.sublevelID);
        const ground = buildSpyroGround(rawData.ground.createDataView(), textures, this.gameNumber, this.subfileID);
        const sky = buildSpyroSky(rawData.sky.createDataView(), this.gameNumber);
        let mobyModels = new Map<number, SpyroMobyModel>();
        let sharedMobyModels = new Map<number, SpyroMobyModel>();
        let metalTexture: SpyroTextureData | null = null;
        const isMainLevel3 = this.gameNumber === 3 && this.subfileID >= 98 && this.subfileID <= 170;
        const hasMobyModels = this.gameNumber === 1 || isMainLevel3;
        if (hasMobyModels && mobyInstances.length > 0) {
            mobyModels = buildSpyroMobyModels(levelFile, rawData.vram, this.gameNumber);
            metalTexture = parseSpyroMetalTexture(levelFile, rawData.vram, this.gameNumber);
        }
        if (this.gameNumber === 1 && mobyInstances.length > 0) {
            const shared = await context.dataShare.ensureObject(`Spyro${this.gameNumber}/SharedMobyModels`, async () => {
                return new SharedMobyModels(buildSpyroSharedMobyModels(await context.dataFetcher.fetchData(`Spyro${this.gameNumber}/sf9.bin`)));
            });
            sharedMobyModels = shared.models;
        }
        return new Renderer(device, { ground, sky, portals: rawData.portals, mobyInstances, mobyModels, sharedMobyModels, metalTexture });
    }
}

class S1Level extends LevelDesc {
    constructor(subfileID: number, name: string) {
        super(1, subfileID, name);
    }
}

class S2Level extends LevelDesc {
    constructor(subfileID: number, name: string) {
        super(2, subfileID, name);
    }
}

class S3Level extends LevelDesc {
    constructor(subfileID: number, name: string, sublevelID = 0) {
        super(3, subfileID, name, sublevelID);
    }
}

// all subfile/level ids are 1-based from the NTSC versions and v1.1 of Spyro 3
const sceneDescs = [
    "Artisans",
    new S1Level(11, "Artisans"),
    new S1Level(13, "Stone Hill"),
    new S1Level(15, "Dark Hollow"),
    new S1Level(17, "Town Square"),
    new S1Level(21, "Sunny Flight"),
    new S1Level(19, "Toasty"),
    "Peace Keepers",
    new S1Level(23, "Peace Keepers"),
    new S1Level(25, "Dry Canyon"),
    new S1Level(27, "Cliff Town"),
    new S1Level(29, "Ice Cavern"),
    new S1Level(33, "Night Flight"),
    new S1Level(31, "Doctor Shemp"),
    "Magic Crafters",
    new S1Level(35, "Magic Crafters"),
    new S1Level(37, "Alpine Ridge"),
    new S1Level(39, "High Caves"),
    new S1Level(41, "Wizard Peak"),
    new S1Level(45, "Crystal Flight"),
    new S1Level(43, "Blowhard"),
    "Beast Makers",
    new S1Level(47, "Beast Makers"),
    new S1Level(49, "Terrace Village"),
    new S1Level(51, "Misty Bog"),
    new S1Level(53, "Tree Tops"),
    new S1Level(57, "Wild Flight"),
    new S1Level(55, "Metalhead"),
    "Dream Weavers",
    new S1Level(59, "Dream Weavers"),
    new S1Level(61, "Dark Passage"),
    new S1Level(63, "Lofty Castle"),
    new S1Level(65, "Haunted Towers"),
    new S1Level(69, "Icy Flight"),
    new S1Level(67, "Jacques"),
    "Gnorc Gnexus",
    new S1Level(71, "Gnorc Gnexus"),
    new S1Level(73, "Gnorc Cove"),
    new S1Level(75, "Twilight Harbor"),
    new S1Level(77, "Gnasty Gnorc"),
    new S1Level(79, "Gnasty's Loot"),
    "Cutscenes",
    new S1Level(4, "Title Screen"),
    new S1Level(5, "Introduction"),
    new S1Level(6, "Ending"),
    new S1Level(7, "Ending (Full Completion)"),
    "Credits Flyover",
    new S1Level(83, "Artisans"),
    new S1Level(84, "Stone Hill"),
    new S1Level(85, "Town Square"),
    new S1Level(92, "Toasty"),
    new S1Level(86, "Peace Keepers"),
    new S1Level(87, "Cliff Town"),
    new S1Level(88, "Doctor Shemp"),
    new S1Level(89, "Magic Crafters"),
    new S1Level(90, "High Caves"),
    new S1Level(91, "Wizard Peak"),
    new S1Level(93, "Terrace Village"),
    new S1Level(97, "Wild Flight"),
    new S1Level(94, "Metalhead"),
    new S1Level(95, "Dark Passage"),
    new S1Level(96, "Haunted Towers"),
    new S1Level(99, "Icy Flight"),
    new S1Level(102, "Jacques"),
    new S1Level(98, "Gnorc Cove"),
    new S1Level(101, "Twilight Harbor"),
    new S1Level(100, "Gnasty Gnorc")
];
const sceneDescs2 = [
    "Summer Forest",
    new S2Level(16, "Summer Forest"),
    new S2Level(18, "Glimmer"),
    new S2Level(20, "Idol Springs"),
    new S2Level(22, "Colossus"),
    new S2Level(24, "Hurricos"),
    new S2Level(28, "Sunny Beach"),
    new S2Level(26, "Aquaria Towers"),
    new S2Level(30, "Ocean Speedway"),
    new S2Level(32, "Crush's Dungeon"),
    "Autumn Plains",
    new S2Level(34, "Autumn Plains"),
    new S2Level(36, "Skelos Badlands"),
    new S2Level(38, "Crystal Glacier"),
    new S2Level(40, "Breeze Harbor"),
    new S2Level(42, "Zephyr"),
    new S2Level(46, "Scorch"),
    new S2Level(52, "Fracture Hills"),
    new S2Level(50, "Magma Cone"),
    new S2Level(48, "Shady Oasis"),
    new S2Level(44, "Metro Speedway"),
    new S2Level(54, "Icy Speedway"),
    new S2Level(56, "Gulp's Overlook"),
    "Winter Tundra",
    new S2Level(58, "Winter Tundra"),
    new S2Level(62, "Cloud Temples"),
    new S2Level(60, "Mystic Marsh"),
    new S2Level(66, "Robotica Farms"),
    new S2Level(68, "Metropolis"),
    new S2Level(64, "Canyon Speedway"),
    new S2Level(72, "Ripto's Arena"),
    new S2Level(70, "Dragon Shores"),
    "Cutscenes",
    new S2Level(96, "Title Screen"),
    new S2Level(74, "We Need a Vacation"),
    new S2Level(76, "I've got a Dragon"),
    new S2Level(78, "I'm a Faun you Dork!"),
    new S2Level(80, "No Dragons? Wonderful!"),
    new S2Level(82, "Bring it on Shorty!"),
    new S2Level(84, "Boo!"),
    new S2Level(86, "Gulp, Lunchtime!"),
    new S2Level(88, "Spyro you did it!"),
    new S2Level(90, "You Little Fools!"),
    new S2Level(92, "What?! YOU AGAIN!"),
    new S2Level(94, "Come on Sparx!"),
    "Credits Flyover",
    new S2Level(188, "Summer Forest"),
    new S2Level(189, "Glimmer"),
    new S2Level(190, "Idol Springs"),
    new S2Level(191, "Colossus"),
    new S2Level(192, "Aquaria Towers"),
    new S2Level(193, "Sunny Beach"),
    new S2Level(194, "Skelos Badlands"),
    new S2Level(195, "Scorch"),
    new S2Level(196, "Shady Oasis"),
    new S2Level(197, "Cloud Temples")
];
const sceneDescs3 = [
    "Sunrise Spring",
    new S3Level(98, "Sunrise Spring"),
    new S3Level(100, "Sunny Villa"),
    new S3Level(100, "Sunny Villa (Sheila)", 1),
    new S3Level(100, "Sunny Villa (Skateboarding)", 2),
    new S3Level(102, "Cloud Spires"),
    new S3Level(102, "Cloud Spires (Sun Minigame)", 1),
    new S3Level(102, "Cloud Spires (Storm Minigame)", 2),
    new S3Level(104, "Molten Crater"),
    new S3Level(104, "Molten Crater (Sgt. Byrd)", 1),
    new S3Level(104, "Molten Crater (Thieves)", 2),
    new S3Level(106, "Seashell Shore"),
    new S3Level(106, "Seashell Shore (Sheila)", 1),
    new S3Level(106, "Seashell Shore (Boss)", 2),
    new S3Level(106, "Seashell Shore (Flooded Tunnel)", 3),
    new S3Level(108, "Mushroom Speedway"),
    new S3Level(110, "Sheila's Alp"),
    new S3Level(112, "Buzz's Dungeon"),
    new S3Level(114, "Crawdad Farm"),
    "Midday Garden",
    new S3Level(116, "Midday Garden"),
    new S3Level(118, "Icy Peak"),
    new S3Level(118, "Icy Peak (Thieves)", 1),
    new S3Level(118, "Icy Peak (Ice Skating)", 2),
    new S3Level(120, "Enchanted Towers"),
    new S3Level(120, "Enchanted Towers (Skateboarding)", 1),
    new S3Level(120, "Enchanted Towers (Wolf Minigame)", 2),
    new S3Level(122, "Spooky Swamp"),
    new S3Level(122, "Spooky Swamp (Sheila)", 2),
    new S3Level(122, "Spooky Swamp (Boss)", 1),
    new S3Level(124, "Bamboo Terrace"),
    new S3Level(124, "Bamboo Terrace (Bentley)", 2),
    new S3Level(124, "Bamboo Terrace (Boat Minigame)", 1),
    new S3Level(126, "Country Speedway"),
    new S3Level(128, "Sgt. Byrd's Base"),
    new S3Level(130, "Spike's Arena"),
    new S3Level(132, "Spider Town"),
    "Evening Lake",
    new S3Level(134, "Evening Lake"),
    new S3Level(136, "Frozen Altars"),
    new S3Level(136, "Frozen Altars (Boxing)", 1),
    new S3Level(136, "Frozen Altars (Hockey)", 2),
    new S3Level(138, "Lost Fleet"),
    new S3Level(138, "Lost Fleet (Submarine)", 1),
    new S3Level(138, "Lost Fleet (Skateboarding)", 2),
    new S3Level(140, "Fireworks Factory"),
    new S3Level(140, "Fireworks Factory (Agent 9)", 2),
    new S3Level(140, "Fireworks Factory (Dragons)", 1),
    new S3Level(140, "Fireworks Factory (Enemy Gauntlet)", 3),
    new S3Level(142, "Charmed Ridge"),
    new S3Level(142, "Charmed Ridge (Sgt. Byrd)", 1),
    new S3Level(142, "Charmed Ridge (Beanstalk)", 2),
    new S3Level(144, "Honey Speedway"),
    new S3Level(146, "Bentley's Outpost"),
    new S3Level(148, "Scorch's Pit"),
    new S3Level(150, "Starfish Reef"),
    "Midnight Mountain",
    new S3Level(152, "Midnight Mountain"),
    new S3Level(154, "Crystal Islands"),
    new S3Level(154, "Crystal Islands (Bentley)", 2),
    new S3Level(154, "Crystal Islands (Slide)", 1),
    new S3Level(156, "Desert Ruins"),
    new S3Level(156, "Desert Ruins (Sheila)", 1),
    new S3Level(156, "Desert Ruins (Manta Ray)", 2),
    new S3Level(158, "Haunted Tomb"),
    new S3Level(158, "Haunted Tomb (Agent 9)", 2),
    new S3Level(158, "Haunted Tomb (Hoverboard)", 1),
    new S3Level(160, "Dino Mines"),
    new S3Level(160, "Dino Mines (Agent 9)", 3),
    new S3Level(160, "Dino Mines (Flooded Tunnel)", 2),
    new S3Level(160, "Dino Mines (Unused Sublevel)", 1),
    new S3Level(162, "Harbor Speedway"),
    new S3Level(164, "Agent 9's Lab"),
    new S3Level(166, "Sorceress's Lair"),
    new S3Level(168, "Bugbot Factory"),
    new S3Level(170, "Super Bonus Round"),
    new S3Level(170, "Super Bonus Round (Submarine)", 1),
    new S3Level(170, "Super Bonus Round (Rocketboarding)", 2),
    new S3Level(170, "Super Bonus Round (Sorceress Rematch)", 3),
    "Cutscenes",
    new S3Level(7, "Title Screen"),
    new S3Level(10, "An Evil Plot Unfolds..."),
    new S3Level(52, "A Powerful Villain Emerges..."),
    new S3Level(55, "A Desperate Rescue Begins..."),
    new S3Level(58, "No Hard Feelings"),
    new S3Level(13, "The Second Warning"),
    new S3Level(22, "Bianca Strikes Back"),
    new S3Level(61, "Byrd, James Byrd"),
    new S3Level(19, "Hunter's Tussle"),
    new S3Level(28, "Spike Is Born"),
    new S3Level(64, "A Duplicitous, Larcenous Ursine"),
    new S3Level(25, "An Apology, And Lunch"),
    new S3Level(16, "A Monster To End All Monsters"),
    new S3Level(31, "The Escape!"),
    new S3Level(67, "The Dancing Bear"),
    new S3Level(34, "Deja Vu?"),
    new S3Level(37, "A Familiar Face"),
    new S3Level(40, "Billy In The Wall"),
    new S3Level(46, "One Less Noble Warrior"),
    new S3Level(49, "THE END"),
    "Credits Flyover",
    new S3Level(184, "Sheila's Alp"),
    new S3Level(185, "Seashell Shore"),
    new S3Level(186, "Icy Peak"),
    new S3Level(187, "Spooky Swamp (Sheila)"),
    new S3Level(188, "Lost Fleet (Submarine)"),
    new S3Level(189, "Fireworks Factory (Dragons)"),
    new S3Level(190, "Desert Ruins"),
    new S3Level(191, "Dino Mines (Agent 9)"),
    new S3Level(192, "Charmed Ridge (Beanstalk)"),
    new S3Level(193, "Haunted Tomb"),
    new S3Level(194, "Cloud Spires"),
    new S3Level(195, "Bamboo Terrace (Boat Minigame)")
];

export const sceneGroup: SceneGroup = { id: "Spyro1", name: "Spyro the Dragon", sceneDescs };
export const sceneGroup2: SceneGroup = { id: "Spyro2", name: "Spyro 2: Ripto's Rage!", sceneDescs: sceneDescs2 };
export const sceneGroup3: SceneGroup = { id: "Spyro3", name: "Spyro: Year of the Dragon", sceneDescs: sceneDescs3 };
