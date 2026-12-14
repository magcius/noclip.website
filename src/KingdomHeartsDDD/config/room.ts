import { vec3 } from "gl-matrix";
import { LuxObjectSet } from "../lux";

export interface DreamDropRoomConfig {
    externalCTT?: string[];
    defaultSets?: number[];
    hasTXA: boolean;
}

// for some awful reason, a few rooms have their textures in separate files instead of embedded in the PMP
const EXTERNAL_CTT: Map<string, string[]> = new Map([
    ["eh01", ["eh1_alp62a", "eh1_alp61a", "eh1_col02a", "eh1_col02b", "eh2kh_056", "eh1_col05a", "eh1_alp54a",
        "eh1_alp38a", "eh1_col54b", "eh1_alp56c", "eh1_col69a", "eh1_col53b", "eh2kh_053", "eh1_alp83b", "eh1_gra63a",
        "eh1_col70a", "eh1_alp64d", "eh1_alp36c", "eh1_alp44b", "eh1_alp64b", "eh1_alp56f", "eh1_alp25e", "eh1_alp40e",
        "eh1_alp40f", "eh1_alp64c", "eh1_alp34c", "eh1_alp34d", "eh1_alp39c", "eh1_alp47b", "eh1_alp30e", "eh1_alp53c",
        "eh1_alp53d", "eh1_alp64a", "eh1_alp85a", "eh1_col59a", "eh1_alp78a", "eh1_alp79a", "eh1_col05a2", "eh1_alp64b2",
        "eh1_col66a", "eh1_col76a", "eh1_col71a", "eh1_col72a", "eh1_col73a", "eh1_col75a", "eh1_col77a", "eh1_col77b",
        "eh1_col74a", "eh1_alp65a", "eh1_col08a", "eh1_col09a", "eh1_col09b", "eh1_col10a", "eh1_col10b", "eh1_col11a",
        "eh1_col13a", "eh1_col14a", "eh1_col16a", "eh1_col16b", "eh1_col17a", "eh1_col18a", "eh1_col19a", "eh1_col25a",
        "eh1_col25b", "eh1_col25c", "eh1_col25d", "eh1_col25f", "eh1_col25g", "eh1_col26a", "eh1_col27a", "eh1_col29a",
        "eh1_col30a", "eh1_col30b", "eh1_col30c", "eh1_col30d", "eh1_col32a", "eh1_col34a", "eh1_col34b", "eh1_col35b",
        "eh1_col35e", "eh1_col36a", "eh1_col36b", "eh1_col39a", "eh1_col39b", "eh1_col40a", "eh1_col40b", "eh1_col40c",
        "eh1_col40d", "eh1_col41a", "eh1_col41b", "eh1_col41c", "eh1_col41d", "eh1_col41e", "eh1_col42a", "eh1_col42b",
        "eh1_col43a", "eh1_col44a", "eh1_col45a", "eh1_col45b", "eh1_col47a", "eh1_col48a", "eh1_col48b", "eh1_col49a",
        "eh1_col49b", "eh1_col50a", "eh1_col51a", "eh1_col52a", "eh1_col53a", "eh1_col56a", "eh1_col56b", "eh1_col56d",
        "eh1_col56e", "eh1_col57b", "eh1_col58a", "eh1_col60a", "eh1_col81a", "eh1_col82a", "eh1_col82b", "eh1_col82c",
        "eh1_col86a", "eh1_col87a", "eh1_col12a", "eh1_col17b", "eh1_col20a", "eh1_col21a", "eh1_col22a", "eh1_col23a",
        "eh1_col23b", "eh1_col33a", "eh1_col55a", "eh1_col84a", "eh1_col70c", "eh1_col35a", "eh1_col38b", "eh1_col35c",
        "eh1_col35d", "eh1_col83a", "eh1_col38c", "eh1_col57a", "eh1_col57c", "eh1_col58b", "eh1_col58c", "eh1_col67a",
        "eh1_col68a", "eh1_col01a", "eh1_col03a", "eh1_col07a", "eh1_col37a", "eh2kh_051"]],
    ["eh02", ["eh2kh_056", "eh2kh_058", "eh2kh_053", "eh2kh_044", "eh2kh_038", "lp_eh02_008", "eh2kh_001", "eh2kh_057",
        "eh2kh_035", "lp_eh03_005", "eh_03_003", "eh2kh_031", "eh_03_002", "eh1_col70c", "eh1_col59a", "eh2kh_033",
        "eh2kh_007", "eh02_001", "eh2kh_045", "eh2kh_048", "eh_03_013", "eh2kh_050", "eh2kh_047", "eh2kh_009", "eh2kh_051",
        "eh2kh_020", "eh2kh_040", "eh_03_015", "eh_03_017", "lp_eh03_030", "lp_eh03_032", "eh2kh_039", "lp_eh03_008",
        "lp_eh03_021", "lp_eh03_023", "lp_eh03_024", "lp_eh03_025", "lp_eh03_026", "lp_eh03_027", "eh_03_011", "lp_eh02_005",
        "lp_eh02_016", "lp_eh03_013", "lp_eh03_016", "eh2kh_019", "eh_02_121", "eh2kh_034", "eh2kh_004", "eh2kh_005",
        "lp_eh02_007", "lp_eh02_009", "lp_eh04_006", "lp_eh04_004", "lp_eh04_005", "eh_04_005", "eh2kh_049", "eh2kh_014",
        "eh2kh_024", "eh2kh_018", "lp_eh03_046", "eh2kh_029", "eh2kh_030", "eh_02_119", "eh2kh_010", "eh2kh_011",
        "lp_eh03_006", "eh2kh_012", "eh2kh_036", "eh_03_009", "lp_eh03_001", "lp_eh03_015", "lp_eh03_019", "eh2kh_037",
        "eh_03_004", "eh_03_024", "eh_03_026", "lp_eh03_038", "lp_eh03_042", "lp_eh03_044", "eh2kh_042", "eh2kh_043",
        "eh_03_027", "eh2kh_041", "eh_03_000", "eh_03_001", "lp_eh03_000", "lp_eh03_003", "eh1_col70a", "eh2kh_023",
        "eh2kh_026", "eh2kh_028", "eh2kh_059", "eh_03_014", "eh_03_016", "eh_03_019", "lp_eh02_006", "lp_eh03_007",
        "lp_eh03_009", "lp_eh03_010", "lp_eh03_028", "lp_eh03_031", "lp_eh03_033", "lp_eh03_034", "lp_eh03_035"]],
    ["pi07", ["lppi4yk01", "pi07_001", "pi1ki006", "pi1ki008", "pi1ki010", "pi1ki013", "pi1ki020", "pi4yk001a", "pi4yk002a",
        "pi4yk003a", "pi4yk004a", "pi4yk005a", "pi4yk006a", "pi4yk007a", "pi4yk008", "pi4yk010", "pi4yk011", "pi4yk012",
        "pi4yk013", "pi4yk014", "pi4yk015", "pi4yk016", "pi4yk017", "pi4yk022_b", "pi4yk023", "wot"]],
    ["pi09", ["pi_09_001"]],
    ["pi10", ["lppi4yk01", "pi4yk001a", "pi4yk002a", "pi4yk003a", "pi4yk004a", "pi4yk005a", "pi4yk006a", "pi4yk007a",
        "pi4yk008", "pi4yk010", "pi4yk011", "pi4yk012", "pi4yk013", "pi4yk014", "pi4yk015", "pi4yk016", "pi4yk017"]],
    ["tm14", ["tm_05_014", "tm_14_007", "tm_14_008", "tm_14_011", "tm_14_012", "tm_14_013", "tm_14_019", "tm_14_020",
        "tm_14_021", "tm_14_023", "tm_14_024", "tm_14_025", "tm_14_029", "tm_14_030", "tm_14_032.", "tm_14_033", "tm_05_019",
        "tm_14_017", "tm_14_018", "tm_14_022", "tm_14_026", "tm_14_034", "tm_05_018", "tm_05_012", "tm_14_004", "tm_14_006",
        "tm_14_015", "tm_14_016", "tm_14_027", "tm_14_028", "tm_14_035", "tm_14_036", "tm_14_037", "tm_05_002", "tm_05_003",
        "tm_05_009", "tm_05_011", "tm_05_029", "tm_14_009", "tm_14_010", "tm_14_003"]]
]);

// override for default object set(s). If not specified then only the first set is turned on
const DEFAULT_SETS: Map<string, number[]> = new Map([
    ["tw01", [1]], ["tw02", [1]], ["tw03", [1]], ["tw04", [1]], ["tw05", [1]], ["tw07", [1]], ["tw06", [1]], ["tw08", [1]],
    ["tw09", [1]], ["nd10", [1]], ["nd02", [2]], ["nd19", [0, 1]], ["nd03", [1]], ["nd15", [2]], ["nd09", [1]], ["nd11", [1]],
    ["nd12", [1]], ["nd05", [1]], ["nd07", [1]], ["nd06", [1]], ["nd08", [1]], ["nd13", [2]], ["tl01", [1]], ["tl02", [1]],
    ["tl04", [1]], ["tl05", [1]], ["tl13", [1]], ["tl06", [1]], ["tl15", [1]], ["tl07", [1]], ["tl08", [1]], ["tl09", [1]],
    ["tl10", [1]], ["tl11", []], ["pi01", [1]], ["pi11", [1]], ["pi12", [1]], ["pi04", [1]], ["pi02", [1]], ["pi03", [1]],
    ["pi05", [1, 2]], ["pi06", [1]], ["pi07", [1]], ["pi08", [1]], ["pi09", [1]], ["pi10", [1]], ["tm01", [1]], ["tm02", [1]],
    ["tm03", [1]], ["tm04", [1]], ["tm05", [1]], ["tm06", [1]], ["tm07", [1]], ["tm09", [1]], ["tm10", [1]], ["tm11", [1]],
    ["tm12", [1]], ["tm13", [1]], ["tm14", [1]], ["fa01", [1]], ["fa02", [1]], ["fa03", [1]], ["fa05", [1]], ["fa11", [0, 1]],
    ["fa15", [1]], ["fa16", [1]], ["fa19", [1]], ["eh01", [1]], ["eh02", [1]], ["eh03", [1]], ["eh04", [1]], ["eh05", [2]],
    ["eh06", [2]], ["eh07", [2]], ["eh08", [1]], ["eh13", [2]], ["eh14", [1]]
]);

// if not specified for a room, then none of the sets are enabled
export const BBS_DEFAULT_SETS: Map<string, number[]> = new Map([
    ["dp01", [0]], ["dp07", [0]], ["dp05", [0]], ["dp16", [0]], ["dp06", [0]], ["dp15", [0]], ["sw02", [0]], ["sw08", [1]],
    ["sw10", [1]], ["sw06", [2]], ["sw03", [1]], ["sw05", [1]], ["sw04", [1]], ["sw09", [0]], ["cd01", [2]], ["cd02", [1]],
    ["cd13", [0]], ["cd05", [0]], ["cd07", [1]], ["cd10", [1]], ["cd12", [2]], ["sb01", [0]], ["sb39", [1]], ["sb03", [1]],
    ["sb08", [0]], ["sb16", [1]], ["sb15", [1]], ["sb18", [0]], ["yt02", [0]], ["yt03", [0]], ["yt04", [3]], ["rg14", [0]],
    ["rg05", [3]], ["rg08", [0]], ["he02", [0]], ["he06", [0]], ["ls01", [1]], ["ls02", [2]], ["ls05", [0]], ["ls06", [1]],
    ["ls07", [1]], ["ls09", [1]], ["di01", [0]], ["di02", [0]], ["di03", [0]], ["di04", [0]], ["pp01", [1]], ["pp02", [0]],
    ["pp03", [1]], ["pp06", [0]], ["pp07", [2]], ["pp08", [1]], ["dc02", [1]], ["dc03", [1]], ["dc14", [0]], ["dc13", [0]],
    ["dc06", [1]], ["dc07", [1]], ["dc05", [1]], ["dc12", [0]], ["dc04", [0]], ["dc09", [0]], ["dc08", [0]], ["dc10", [0]],
    ["kg56", [0]], ["kg02", [0]], ["kg03", [0]], ["kg07", [0]], ["kg12", [0]], ["kg10", [0]], ["kg11", [0]], ["kg51", [0]],
    ["vs01", [0]], ["wm01", [0]]
]);

/**
 * List of rooms that don't have data sets
 */
export const DREAMDROP_INVALID_SETDATA = [
    "de01", "de02", "de03", "de10", "fa04", "fa08", "fa12", "fa17", "fa18", "nd20", "pi15", "rg04", "rg06", "rg07", "tl03", "tp01",
    "tp02", "tp03", "tp04", "tp05", "tp06", "tp07", "tp08", "tp09", "tp10", "tp11", "rg08", "wm01", "yt03", "yt07"
];

/**
 * Object sets for rooms where objects are not placed by any OLO file
 *
 * wm01: Model names and positions taken from _grpdef/wm01.rgr and map/pas_*.mcv
 */
export const DREAMDROP_RUNTIME_SETS = new Map<string, LuxObjectSet[]>([
    ["wm01", [{
        name: "Worlds", instances: [
            { name: "g_wm010", position: vec3.fromValues(0, 0, 30), rotation: vec3.create() }, // traverse town
            { name: "g_wm060", position: vec3.fromValues(0, -0.695, 14.939), rotation: vec3.create() }, // hunchback
            { name: "g_wm050", position: vec3.fromValues(-4, 0.347, 9.03), rotation: vec3.create() }, // pinocchio
            { name: "g_wm070", position: vec3.fromValues(4, 0.347, 9.03), rotation: vec3.create() }, // tron
            { name: "g_wm030", position: vec3.fromValues(-2, -0.602, -7.589), rotation: vec3.create() }, // three musketeers
            { name: "g_wm040", position: vec3.fromValues(2, 0.602, -14.411), rotation: vec3.create() }, // fantasia
            { name: "g_wm080", position: vec3.fromValues(0, 0, -30), rotation: vec3.create() }, // twtnw
            // { name: "g_wm020", position: vec3.fromValues(0, 0, 0), rotation: vec3.create() } // mysterious tower (unused?)
        ]
    }]]
]);

/**
 * List of existent OLO file names by room ID. Some OLOs referenced in data sets were not included in the final release
 */
export const DREAMDROP_VALID_OLO = new Map<string, string[]>([
    ["de01", ["m20_"]], ["di05", ["b50s", "b90s", "e10_", "e11_", "m20_", "m21_", "m22_", "m23_"]],
    ["eh01", ["b01s", "e01_", "e10_", "m01_", "m10_", "m11_", "m20_", "n99_"]],
    ["eh02", ["b01s", "e01_", "e02_", "e10_", "e50s", "m11_", "m20_"]], ["eh03", ["e01_", "e50s", "m10_", "n99_"]],
    ["eh04", ["b01r", "e01_", "e10_", "e15_", "m01_", "m10_", "m11_", "m20_", "m21_", "n99_"]],
    ["eh05", ["b01r", "e01_", "e02_", "m10_", "m11_", "m20_"]], ["eh06", ["b01r", "e01_", "e02_", "m01_", "m05_", "m11_", "m20_"]],
    ["eh07", ["b01r", "b70r", "e01_", "e10_", "e20_", "e50_", "m05_", "m10_", "m11_", "m20_", "m21_", "m22_", "m23_", "n99_"]],
    ["eh08", ["b70r", "e10_", "m01_", "m20_", "m21_", "m22_"]], ["eh09", ["b70r", "e10_", "m20_"]], ["eh10", ["b70r", "m20_"]],
    ["eh12", ["b70s", "e10_", "m20_"]], ["eh13", ["e01_", "e10_", "e50_", "m10_", "m20_", "n99_"]],
    ["eh14", ["e01_", "e10_", "e50_", "m20_", "m21_"]], ["eh15", ["m20_", "m23_"]], ["fa01", ["b01s", "e01_", "m20_"]],
    ["fa02", ["b01s", "e01_", "e02_", "m11_", "m20_"]], ["fa03", ["b01s", "e01_", "e02_", "m10_", "m11_", "m20_", "m21_", "m22_"]],
    ["fa05", ["b01s", "e01_", "e50_", "m01_", "m11_", "m20_", "m21_", "m22_", "m23_"]],
    ["fa06", ["b01r", "b50r", "e01_", "e02_", "e10_", "m01_", "m11_", "m20_", "n50r"]],
    ["fa07", ["b01r", "e01_", "e02_", "e20_", "e21_", "m01_", "m10_", "m11_", "m20_"]],
    ["fa09", ["b01r", "e01_", "e50_", "m01_", "m10_", "m11_", "m20_", "m21_"]], ["fa11", ["b70s", "m20_"]],
    ["fa15", ["e01_", "e02_", "e03_", "e04_", "m10_", "m20r", "m20s", "m21s", "m22_", "m23_", "n99_"]],
    ["fa16", ["e03_", "e04_", "m10_", "m20r", "m22_", "n99_"]], ["fa17", ["b01r", "b01s", "e01_", "e02_", "m11_"]],
    ["fa18", ["e01_", "e02_", "m11_"]], ["fa19", ["e01_", "e02_", "m11_"]], ["n06", ["b01s"]],
    ["nd01", ["b01r", "b01s", "b01_", "b50s", "b50_", "e01_", "e02_", "e03_", "e04_", "e10r", "e10s", "e11_", "e20_", "e50_", "m01_", "m11_", "m90_"]],
    ["nd02", ["b01r", "b70s", "b99_", "e01_", "e02_", "e10_", "e50_", "m01_", "m11_", "m20r", "m20_", "m21_", "m50_", "n01_"]],
    ["nd03", ["b01r", "b01s", "b50r", "e01_", "e02_", "e10_", "e11_", "e20_", "m11r", "m11s", "m11_", "m20r", "m20_", "n50r"]],
    ["nd04", ["e01_", "e10_", "e20_", "e50_", "m01_", "m10_", "m11_", "m20_", "n01_"]],
    ["nd05", ["b01s", "e01_", "e02_", "m10_", "m11_"]], ["nd06", ["b01s", "e01_", "e02_", "e20_", "e50_", "m11_", "m20_", "m21_", "m22_"]],
    ["nd07", ["b01s", "e01_", "e02_", "m11_"]], ["nd08", ["b01s", "e01_", "e02_", "e20_", "m11_", "m20_", "m21_", "m22_"]],
    ["nd09", ["b01s", "e01_", "e50s", "m01_", "m10_", "m11_", "m20_", "n01s", "n99_"]],
    ["nd10", ["b01r", "b01s", "b02s", "b50s", "e01_", "e02_", "e03_", "e04_", "e10s", "e11_", "e12_", "e50r", "e50s", "e51s", "e52s", "m10_", "m11r", "m11s", "m11_", "m20_", "m21_", "m22_", "m23_", "m24_", "m25_", "m26s", "m26_", "m40_", "m41_", "n99_"]],
    ["nd11", ["b01r", "b01s", "b50r", "e01_", "e02_", "e10_", "e11_", "e20_", "m01_", "m11_", "m20_", "m21_", "m22_", "m23_", "m40_"]],
    ["nd12", ["b01r", "b01s", "b50r", "e01_", "e02_", "e03_", "e04_", "e05_", "e10_", "m11_", "m20_", "m21_", "m22_", "m23r", "m23s", "m23_", "m24_", "m40_"]],
    ["nd13", ["b01r", "e01_", "e10_", "m10_", "m11_", "m20_"]], ["nd14", ["b50r", "b70r", "e10r", "e70r", "m20r", "m21r"]], ["nd15", ["b01r", "e01_", "e02_", "e20_", "m11_", "m20_"]],
    ["nd17", ["b01r", "e01_", "e10_", "m10_", "m11_", "m20_"]], ["nd18", ["b01r", "e01_", "e02_", "e10_", "m01_", "m11_", "m20_", "m21_", "m22_"]], ["nd19", ["b70s", "e10_", "m11_"]],
    ["pi01", ["b01s", "b10_", "b50s", "e01_", "e10_", "e11_", "e12_", "e50s", "e51s", "m01_", "m10_", "m11_", "m20_", "m21_", "m22_", "m78_", "n01_", "n02_", "n99_"]],
    ["pi02", ["b01s", "e01_", "e02_", "e03_", "m01_", "m11_", "m20_", "m21_"]], ["pi03", ["b01s", "e01_", "e02_", "e20_", "e50_", "m01_", "m10_", "m11_", "m20_", "m21_", "n99_"]],
    ["pi04", ["b01s", "b50s", "e01_", "e02_", "e10_", "m11_", "n50s"]], ["pi05", ["b50_", "b51_", "b70s", "e01_", "e10_", "m20_", "m21_"]],
    ["pi06", ["b01r", "b50_", "e01_", "e10_", "e11_", "m01_", "m10_", "m11_", "m20_", "n01_", "n99_"]],
    ["pi07", ["b01r", "b11r", "e01_", "e02_", "e10_", "m10_", "m11_", "m20_", "m21_", "m22_"]],
    ["pi08", ["b01r", "e01_", "e02_", "m11_", "m20_", "m98_"]], ["pi09", ["b01r", "b11r", "b21r", "e01_", "e02_", "m10_", "m11_", "m20_", "m21_"]],
    ["pi10", ["70r", "b01r", "b50_", "b70r", "e01_", "e10_", "m20_", "m21_"]], ["pi11", ["b01s", "e01_", "e02_", "e03_", "e50_", "m01_", "m10_", "m11_", "m20_"]],
    ["pi12", ["b50s", "e01_", "e10_", "e11_", "m01_", "m11_", "m20_", "m21_", "m22_", "m23_"]], ["pi13", ["b50s", "b51s", "b51_"]],
    ["pi19", ["b01s", "e01_", "e20_", "e50_", "m01_", "m10_", "m11_", "m20_", "m21_", "n99_"]], ["tl01", ["b50_", "b70r", "b70s", "e01_", "e10_", "m20_", "m21_"]],
    ["tl02", ["b01r", "b01s", "e01_", "e02_", "e10_", "m01_", "m10_", "m11_", "m20_"]], ["tl04", ["b01r", "b01s", "e01_", "e10_", "e50_", "m05_", "m20_", "m21_"]],
    ["tl05", ["b01r", "b01s", "e01_", "e02_", "e10_", "e20_", "e50_", "m05_", "m06_", "m07s", "m11r", "m11s", "m11_", "m20_"]],
    ["tl06", ["b01r", "b01s", "b99_", "e01_", "e20_", "e50_", "m01_", "m11r", "m11s", "m11_", "m20_"]],
    ["tl07", ["b01r", "b01s", "e01_", "e02_", "e03_", "e10_", "e20_", "m05_", "m06_", "m07_", "m08_", "m10_", "m11r", "m11s", "m11_", "m20_"]],
    ["tl08", ["b01r", "b01s", "b50r", "e01_", "e02_", "e03_", "e04_", "e10_", "e11_", "e12_", "e30_", "e31_", "e40r", "e40s", "e50_", "m01_", "m05r", "m05s", "m05_", "m06_", "m07_", "m10_", "m11r", "m11s", "m11_", "m20_", "m21_", "m22_", "n99_"]],
    ["tl09", ["b01r", "b01s", "b02s", "e01_", "e02_", "e10_", "e40_", "e50_", "m01_", "m05_", "m06_", "m11r", "m11s", "m11_"]],
    ["tl10", ["b01r", "b01s", "b02s", "b50_", "e01_", "e10_", "e11_", "e40_", "m01_", "m05s", "m05_", "m10s", "m10_", "m11_"]],
    ["tl11", ["b51r", "b52r", "b53r", "m20_"]], ["tl12", ["b50r", "b70s", "m20_"]],
    ["tl13", ["b01r", "b01s", "e01_", "e02_", "e20_", "e40_", "m05_", "m06_", "m10_", "m11r", "m11s", "m11_", "m20_", "n99_"]],
    ["tl15", ["b01r", "b01s", "e01_", "e20_", "m01_", "m11r", "m11s", "m11_", "m20_"]], ["tm01", ["b01r", "b01s", "e01_", "e10_", "m01_", "m05_", "m11_", "m20_", "m98_"]],
    ["tm02", ["b01r", "b01s", "e01_", "e02_", "e03_", "e04_", "e20_", "m10_", "m11r", "m11s", "m11_", "m21_", "n99_"]],
    ["tm03", ["b01r", "b01s", "b10s", "b50_", "b70s", "e01_", "e02_", "e10_", "e11_", "m11_", "m20_", "m21_", "m22_", "m30_"]],
    ["tm04", ["b01s", "e01_", "e02_", "m01_", "m10_", "m11_", "m20_", "m98_"]],
    ["tm05", ["b01s", "e02_", "e03_", "e10_", "m01_", "m05_", "m06_", "m07_", "m10_", "m11_", "m20_"]],
    ["tm06", ["b01s", "b50_", "e01_", "e10_", "e20_", "e50_", "m01_", "m11_", "m20_", "m22_"]],
    ["tm07", ["b01s", "b50_", "e01_", "e02_", "e10_", "e50_", "e51_", "m05_", "m11_", "m20_", "m21_", "m22_"]],
    ["tm08", ["b10_", "b50_", "b99_", "e10_", "m05_", "m10_", "m11_", "n50_", "n99_"]],
    ["tm09", ["b01s", "e02_", "e10_", "e11_", "m01_", "m05_", "m06_", "m07_", "m11_", "m20_"]],
    ["tm10", ["b01r", "b50r", "e01_", "e02_", "e20_", "e50r", "m10_", "m11_", "m20_", "m21_", "m22_"]],
    ["tm11", ["b01r", "b50r", "e01_", "e02_", "e03_", "e10_", "e20_", "e50r", "m01_", "m11_", "m20_", "m23_", "m24_", "m98_"]],
    ["tm12", ["b01r", "b50_", "b70r", "e01_", "e02_", "e10_", "e50_", "m01_", "m11r", "m11s", "m11_", "m20_", "m21_", "m22_"]],
    ["tm13", ["e01_", "m05_", "m11_"]], ["tm14", ["b50_", "e01_", "m20_", "m21_"]], ["tm15", ["b01s", "b01_", "e10_", "m05_", "m06_", "m10_", "m11_", "n99_"]],
    ["tm16", ["b70s", "m20_"]], ["tm17", ["b01r", "e01_", "e02_", "e10_", "m01_", "m11_", "m98_"]], ["tm18", ["b01s", "b01_", "b50_", "e01_", "e10_", "e20_", "m01_", "m11_", "m22_"]],
    ["tw01", ["b01r", "b01s", "b01_", "b02r", "b02s", "b11r", "b50r", "b50s", "b51r", "b70r", "b70s", "e01_", "e02_", "e03_", "e04_", "e10_", "e11_", "e12_", "m01_", "m05_", "m10_", "m11_", "m20_", "m21_", "m22_", "m23_", "m24_", "m25_", "m26_", "n99_"]],
    ["tw02", ["b01r", "b01s", "b01_", "b02r", "b02s", "b50r", "b50s", "b60r", "b60s", "b70s", "e01_", "e02_", "e03_", "e10_", "e11_", "e50r", "e50s", "m01_", "m11r", "m11s", "m11_", "m20_"]],
    ["tw03", ["b01r", "b01s", "b01_", "b02r", "b02s", "b70r", "b70s", "b71s", "b72s", "b73s", "b99_", "e01_", "e02_", "e10_", "e11_", "e50s", "m01_", "m11_", "m20_", "m21_", "m22_", "m23_", "m90r", "m91r", "m91s", "m93r", "n50s"]],
    ["tw04", ["b01r", "b01s", "b02r", "b02s", "e01_", "e02_", "e10_", "e50s", "m01_", "m10_", "m11r", "m11s", "m11_", "m20_", "m51_", "m98_", "n50_", "n99_"]],
    ["tw05", ["b01r", "b01s", "b02r", "b02s", "b70r", "b70s", "e01_", "e02_", "e10_", "m01_", "m11_", "m20_", "m21_", "n01_"]],
    ["tw06", ["b01r", "b01s", "b02r", "b02s", "e01_", "m11_", "m20_", "m98_"]],
    ["tw07", ["b01s", "b02s", "e01_", "e02_", "m01_", "m05s", "m10_", "m11_", "m20_", "m21_", "m22_", "m98_"]],
    ["tw08", ["b01r", "b02r", "b10_", "b50r", "e01_", "e02_", "e10_", "e11_", "e20_", "e50r", "m10_", "m11_", "m21_"]],
    ["tw09", ["b01r", "b01s", "b02r", "b02s", "b50s", "e01_", "e02_", "e03_", "e10_", "e11_", "e12_", "e50r", "m01_", "m11r", "m11s", "m11_", "m20_", "m21_", "m22_", "m23_"]],
    ["tw10", ["b70s", "b70_", "e10_", "m01_", "m11_", "m20_", "m21_"]], ["tw11", ["b70r", "m11_", "m20_"]],
    ["tw12", ["b70_", "m01_", "m11s", "m11_", "m20_"]], ["tw14", ["b01s", "e01_", "e10_", "e30s", "m01_", "m11_", "m20_", "m21_", "m22_"]], ["yt01", ["e99_"]], ["yt04", ["b70r"]]
]);

export const DREAMDROP_VALID_DROP_OLO = [
    "di60", "di61", "eh60", "eh61", "fa60", "fa61", "nd60", "nd61", "pi60", "pi61", "tl60", "tl61", "tm60", "tm61", "tw60", "tw61", "yt60"
];

// rooms with mirrored geometry that doesn't work with the current backface culling logic
export const DREAMDROP_NO_CULL_ROOMS = [
    "nd15", "nd03", "tl01", "tl02", "tl04", "tl17", "tm02", "tm03", "tm16", "fa02", "rg02", "tp01", "tw12"
];

export const BBS_NO_CULL_ROOMS = [
    "dp02", "sw04", "cd07", "cd08", "cd09", "cd10", "sb03", "sb05", "sb17", "sb19", "sb38", "sb11", "sb12", "rg02", "he01", "ls01", "ls02",
    "vs02", "vs10", "bd03", "rg07", "rg09"
];

export const DREAMDROP_VALID_PVD = [
    "de01", "de02", "de03", "di01", "di02", "di03", "di05", "di60", "eh01", "eh02", "eh03", "eh04", "eh05", "eh06", "eh07", "eh08", "eh10",
    "eh11", "eh12", "eh13", "eh14", "eh20", "eh60", "eh61", "fa01", "fa02", "fa03", "fa05", "fa06", "fa07", "fa09", "fa10", "fa11", "fa15",
    "fa16", "fa19", "fa60", "fa61", "fa62", "nd01", "nd02", "nd03", "nd04", "nd05", "nd06", "nd07", "nd08", "nd09", "nd10", "nd11", "nd12",
    "nd13", "nd14", "nd15", "nd16", "nd17", "nd18", "nd19", "nd20", "nd60", "nd61", "pi01", "pi02", "pi03", "pi04", "pi05", "pi06", "pi07",
    "pi08", "pi09", "pi10", "pi11", "pi12", "pi13", "pi14", "pi15", "pi16", "pi17", "pi18", "pi19", "pi60", "pi61", "rg02", "rg03", "rg04",
    "rg05", "rg06", "rg07", "rg08", "tl01", "tl02", "tl04", "tl05", "tl06", "tl07", "tl08", "tl09", "tl10", "tl11", "tl12", "tl13", "tl14",
    "tl15", "tl16", "tl17", "tl18", "tl60", "tl61", "tm04", "tm05", "tm06", "tm07", "tm09", "tm11", "tm13", "tm14", "tm17", "tm60", "tm61",
    "tw01", "tw02", "tw03", "tw04", "tw05", "tw06", "tw07", "tw08", "tw09", "tw10", "tw11", "tw13", "tw14", "tw60", "tw61", "wm01", "yt01",
    "yt02", "yt03", "yt04", "yt06", "yt07", "yt60"
];

const TXA = [
    "tw02", "tw03", "tw04", "tw07", "tm03", "tm04", "tm07", "tm13", "tm16", "tl06", "tl15", "tl18", "rg08", "pi07", "pi08", "pi10", "pi11",
    "pi13", "pi18", "nd03", "nd06", "nd08", "nd15", "fa03", "fa05", "fa06", "fa07", "fa09", "eh09", "di05"
];

export function getDreamDropRoomConfig(roomId: string): DreamDropRoomConfig | undefined {
    const externalCTT = EXTERNAL_CTT.get(roomId);
    const defaultSets = DEFAULT_SETS.get(roomId);
    const hasTXA = TXA.includes(roomId);

    if (!externalCTT && !defaultSets && !hasTXA) {
        return undefined;
    }

    return { externalCTT, defaultSets, hasTXA };
}
