import { Destroyable, SceneContext, SceneDesc, SceneGroup } from "../SceneBase";
import { SceneGfx, ViewerRenderInput } from "../viewer";
import { GfxDevice, GfxFormat } from "../gfx/platform/GfxPlatform";
import { GfxRenderHelper } from "../gfx/render/GfxRenderHelper";
import { parseGround, parsePortals, parseSky, parseSubfile, parseSubfile2, SpyroLevelRawData } from "./bin";
import { decodeReflection, parseMobyInstances, parseMobyModels, parseSharedMobyModels, SpyroMobyModel } from "./bin_moby";
import ArrayBufferSlice from "../ArrayBufferSlice";
import { SpyroLevelData, SpyroLevelRenderer } from "./render";
import { GfxrAttachmentSlot } from "../gfx/render/GfxRenderGraph";
import { GfxRenderInstList } from "../gfx/render/GfxRenderInstManager";
import { makeBackbufferDescSimple, opaqueBlackFullClearRenderPassDescriptor } from "../gfx/helpers/RenderGraphHelpers";
import { Checkbox, COOL_BLUE_COLOR, Panel, RadioButtons, RENDER_HACKS_ICON } from "../ui";
import { FakeTextureHolder, TextureHolder } from "../TextureHolder";
import { CameraController } from "../Camera";
import { Color, colorNewFromRGBA } from "../Color";
import { parseTextureRecords } from "./bin_texture";
import { buildVRAM, decodeTextures, SpyroTextureData } from "./texture";

// Credit to https://github.com/TheMobyCollective/spyro-1 for some of the moby parsing, shader values and advanced rendering logic
// Credit to "Spyro World Viewer" by Kly_Men_COmpany for the initial level ground parsing and reverse-engineering work

/*
Known issues (expected to happen)

A few textures in sublevels in S3 have incomplete high-res versions
    I might put in a toggleable fix later on that just re-implements the previous fix of restricting these to low-res only
Some mobys are static when others of the same type are animated
    Right now they use the animation at a data-derived index and frame
Portals look weird up close in S2/S3 (looks really bad imo but that's how it is...)
    They are pre-projected meshes, presumably to save space in the larger level files (imagine that, optimizing game size? wow!)
    This is effectively hidden in the game due to the aspect ratio, low resolution and LOD system
Random polygons with the wrong texture (such as grass in trees or the wrong dirt texture)

TODO

Do more spot checking for water detection and transparency modes. It should be mostly right, aside from the opinionated wave animation
    Fish in the spooky swamp boss sublevel looks like a ghost?
Cleanup which moby instances are visible by default and which animations are played
    These will be opinionated, but also fix some "issues" (not actually) of mobys jittering/flashing with animations that aren't meant to loop
Investigate mobys that have more than one model like the butterfly bottles or thieves with eggs
Figure out color changes to mobys, i.e. thieves and gem chests
    Gems are already handled
Implement rest of blend states (actually used anywhere?)
Proper level data, scene, etc. data hierarchy from ref docs
Stray geometry with scrolling texture in shady oasis (???)
"Animated" (really just moved up) portal frame geometry in S3 homeworlds (when the portal is activated)
Some portals aren't showing in midday garden?
Figure out exit portals in S2/S3
Particle effects, mainly whirlwinds and power-up gates
Figure out gem animation
    These aren't regular moby animations, I think? Need to look at more
Remove hardcoded tile scrolling and read from scene data
Fix some parsing warnings in cutscene/flyover levels
The big yellow gnorcs in dry canyon have a missing polygon on their shoulder?
Super bonus round portal straddlers are wrong?
Check rotation/depth of most minigame entrance/exit mobys in S2/S3, they seem wrong
Some moby eye textures clip through their face, is that expected or not?
Back-face culling for ground, should be possible with some rework of winding order

Nice to have

Animated textures such as the supercharge panels
Look into removing the hardcoded water animation and read from level data (if it's even there, it might be runtime instead)
Misc level effects, such as vertex color "shimmering" under water sections in S2/S3 (also in Dark Hollow in S1) and lava movement
Optional weather effects, such as the snow falling in S3 Super Bonus Round
Have an option to visualize the collision data
Have an option to simulate the game's LOD system
    Currently there is just a toggle for high and low LOD ground parts (referred to as MDL and LOD respectively)
    It's deceptively complicated and may not be worth the effort and performance cost (ironically) with modern rendering techniques
Level names show up near homeworld portals
    These are the font mobys, might need to hardcode positions and animation
Come up with a way to handle ground animations, like doors open/closed or bridges expanded/contracted
    These can already be parsed and rendered (not here currently but format is known), but the trick is how to present these without
    hardcoding a bunch of different states, i.e. what would be expected vs how configurable to make it w/out being tedious
*/

class SharedMobyModels implements Destroyable {
    constructor(public models: Map<number, SpyroMobyModel>) {

    }

    public destroy(): void {
        this.models.clear();
    }
}

class Renderer implements SceneGfx, Destroyable {
    public textureHolder: TextureHolder;
    private renderHelper: GfxRenderHelper;
    private renderInstListMain = new GfxRenderInstList();
    private levelRenderer: SpyroLevelRenderer;
    private clearColor: Color;

    constructor(device: GfxDevice, data: SpyroLevelData, gameNumber: number, id: number) {
        this.renderHelper = new GfxRenderHelper(device);
        this.levelRenderer = new SpyroLevelRenderer(this.renderHelper.renderCache, data, gameNumber, id);
        const [r, g, b] = data.sky.background;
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
        this.prepareToRender(viewerInput);
        builder.execute();
        this.renderInstListMain.reset();
    }

    public createPanels(): Panel[] {
        const panel = new Panel();
        panel.customHeaderBackgroundColor = COOL_BLUE_COLOR;
        panel.setTitle(RENDER_HACKS_ICON, "Render Hacks");

        if (this.levelRenderer.mobyRenderer.hasVisibleMobys()) {
            const showMobys = new Checkbox("Show mobys", this.levelRenderer.mobyRenderer.visible);
            showMobys.onchanged = () => {
                this.levelRenderer.mobyRenderer.visible = showMobys.checked;
            };
            panel.contents.appendChild(showMobys.elem);
        }

        if (this.levelRenderer.mobyRenderer.hasHiddenMobys()) {
            const showHidden = new Checkbox("Show hidden mobys", this.levelRenderer.mobyRenderer.showHidden);
            showHidden.onchanged = () => {
                this.levelRenderer.mobyRenderer.showHidden = showHidden.checked;
            };
            panel.contents.appendChild(showHidden.elem);
        }

        if (this.levelRenderer.mobyRenderer.hasDifficulties()) {
            const difficulty = new RadioButtons("Difficulty", ["Easy", "Normal", "Hard"]);
            difficulty.setSelectedIndex(this.levelRenderer.mobyRenderer.difficulty);
            difficulty.onselectedchange = () => {
                this.levelRenderer.mobyRenderer.difficulty = difficulty.selectedIndex;
            };
            panel.contents.appendChild(difficulty.elem);
        }

        if (this.levelRenderer.portalRenderer !== null) {
            const distanceEffects = new Checkbox("Apply portal distance effects", this.levelRenderer.portalRenderer.distanceEffects);
            distanceEffects.onchanged = () => {
                this.levelRenderer.portalRenderer!.distanceEffects = distanceEffects.checked;
            };
            panel.contents.appendChild(distanceEffects.elem);
            if (this.levelRenderer.portalRenderer.hasClosedPortals) {
                const showClosed = new Checkbox("Show closed portals", this.levelRenderer.portalRenderer.showClosed);
                showClosed.onchanged = () => {
                    this.levelRenderer.portalRenderer!.showClosed = showClosed.checked;
                };
                panel.contents.appendChild(showClosed.elem);
            }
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
                return parseSubfile(levelFile, this.subfileID >= 11 && this.subfileID <= 79);
            case 2:
                return parseSubfile2(levelFile, 2, 0, this.subfileID >= 188);
            default:
                return parseSubfile2(levelFile, 3, this.sublevelID, this.subfileID >= 184);
        }
    }

    public async createScene(device: GfxDevice, context: SceneContext): Promise<SceneGfx> {
        const file = await context.dataFetcher.fetchData(`Spyro${this.gameNumber}/sf${this.subfileID}.bin`);
        const levelData = this.parseLevelData(file); // this is really a mix of level data and the scene, but calling it data for now
        const vram = buildVRAM(levelData.vram, levelData.vramImages);
        if (this.gameNumber === 2) {
            vram.applyFontStripFix();
        }
        const textureRecords = parseTextureRecords(levelData.textureTable.createDataView(), this.gameNumber);
        const textures = decodeTextures(vram, textureRecords);
        const ground = parseGround(levelData.ground, textureRecords, this.gameNumber);
        const sky = parseSky(levelData.sky, this.gameNumber);

        // temp restrict mobys to standard levels
        let isStandardLevel = false;
        if ((this.gameNumber === 1 && this.subfileID >= 11 && this.subfileID <= 79) ||
            (this.gameNumber === 2 && this.subfileID >= 16 && this.subfileID <= 72) ||
            (this.gameNumber === 3 && this.subfileID >= 98 && this.subfileID <= 170)) {
            isStandardLevel = true;
        }

        let mobyModels = new Map<number, SpyroMobyModel>();
        let sharedMobyModels = new Map<number, SpyroMobyModel>();
        let metalTexture: SpyroTextureData | null = null;
        if (isStandardLevel) {
            mobyModels = parseMobyModels(levelData.modelTable, vram, this.gameNumber);
            metalTexture = decodeReflection(vram, levelData.reflection);
            if (this.gameNumber === 1) {
                const shared = await context.dataShare.ensureObject(`Spyro${this.gameNumber}/SharedMobyModels`, async () => {
                    return new SharedMobyModels(parseSharedMobyModels(await context.dataFetcher.fetchData(`Spyro${this.gameNumber}/sf9.bin`)));
                });
                sharedMobyModels = shared.models;
            }
        }

        const farColor = this.gameNumber === 1 && (this.subfileID === 47 || this.subfileID === 51) ? sky.background : null;
        const portals = parsePortals(levelData.portals, this.gameNumber, farColor);
        const mobyInstances = parseMobyInstances(levelData.mobyInstances, new Map([...sharedMobyModels, ...mobyModels]), this.gameNumber);
        return new Renderer(device, { ground, textures, sky, portals, mobyInstances, mobyModels, sharedMobyModels, metalTexture }, this.gameNumber, this.subfileID);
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

// all subfile/level ids are 1-based from the NTSC versions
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
