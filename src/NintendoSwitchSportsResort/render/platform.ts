export const browser = globalThis.navigator as Navigator & {
    deviceMemory?: number;
    connection?: { saveData?: boolean };
};
