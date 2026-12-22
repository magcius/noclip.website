import { readFileSync, writeFileSync } from "fs";
import { Buffer } from "buffer";
import {align, assert, assertExists} from "../../util";
import ArrayBufferSlice from "../../ArrayBufferSlice";
import { ROMDir, ROMImage } from "../BIOSROM";

// Builds a minimal BIOS image with just the resources necessary for noclip.

function fetchDataSync(path: string): ArrayBufferSlice {
    const b: Buffer = readFileSync(path);
    return new ArrayBufferSlice(b.buffer, b.byteOffset, b.byteLength);
}

const PATH_IN  = `./data/PS2OsdSys_raw/bios.bin`;
const PATH_OUT = `./data/PS2OsdSys/bios.bin`;

const COPY_RESOURCES: string[] = [
    "ROMVER",
    "OSDSYS",
    "TEXIMAGE"
];
const INCLUDE_SNDIMAGE = false;
if (INCLUDE_SNDIMAGE)
    COPY_RESOURCES.push("SNDIMAGE");

interface OffsetAndData {
    fileOffset: number,
    data: ArrayBufferSlice,
}

function main() {
    const biosBuffer: ArrayBufferSlice = fetchDataSync(PATH_IN);
    const mainImage = ROMImage.parse(biosBuffer);

    const romverBin = mainImage.get("ROMVER");
    const romverStrEnd = romverBin.createTypedArray(Uint8Array).indexOf(0);
    const romver = new TextDecoder("utf-8").decode(romverBin.createTypedArray(Uint8Array, 0, romverStrEnd)).trim();
    assert(romver === "0200EC20040614", `0200EC20040614 is currently the only supported BIOS ROM`);

    const numRomdirEntries = COPY_RESOURCES.length + 3;
    let newImageSize = 16 * numRomdirEntries;
    const newRomdirEntries: ROMDir[] = [];
    const offsetAndDatas: OffsetAndData[] = [];
    newRomdirEntries.push(new ROMDir("RESET", 0, 0, 0));
    newRomdirEntries.push(new ROMDir("ROMDIR", 0, numRomdirEntries * 16, 0));
    for (const res of COPY_RESOURCES) {
        const romdir = assertExists(mainImage.romdirMap.get(res));
        newRomdirEntries.push(romdir);
        offsetAndDatas.push({
            fileOffset: newImageSize,
            data: romdir.get(biosBuffer)
        })
        newImageSize += align(romdir.fileSize, 16);
    }
    newRomdirEntries.push(new ROMDir("", 0, 0, 0));

    const buffer = new Uint8Array(newImageSize);
    for (let i = 0; i < newRomdirEntries.length; ++i)
        newRomdirEntries[i].writeInto(buffer, i * 16);

    for (let i = 0; i < COPY_RESOURCES.length; ++i) {
        const offsetAndData = offsetAndDatas[i];
        buffer.set(offsetAndData.data.createTypedArray(Uint8Array), offsetAndData.fileOffset);
    }

    writeFileSync(PATH_OUT, buffer);
}

main();
