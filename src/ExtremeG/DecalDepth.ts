/**
 * GLSL functions for packing 18-bit N64 fragment depth and triangle slope and testing decals
 * against the stored surface.
 */
export const decalDepth = `
int depthExponent(int z) {
    return min(7, 17 - int(floor(log2(float(max(1, 0x3ffff - z))))));
}

int depthSlope(float z, float pixelScale) {
    vec2 derivative = vec2(dFdx(z), dFdy(z));
#if !GFX_VIEWPORT_ORIGIN_TL()
    derivative.y = -derivative.y;
#endif
    ivec2 d = ivec2(floor(derivative * (pixelScale / 8.0))) & 65535;
    ivec2 magnitude = d ^ ((d >> 15) * 65535);
    int sum = magnitude.x + magnitude.y;
    return sum == 0 ? 0 : min(15, int(floor(log2(float(sum)))) + 1);
}

vec4 packDecalDepth(int z, int slope) {
    int exponent = depthExponent(z);
    int mantissa = (z >> max(0, 6 - exponent)) & 2047;
    return vec4(1 + exponent + (slope << 3), mantissa >> 8, mantissa & 255, 255) / 255.0;
}

bool decalIntersects(int z, int slope, vec4 sampleValue) {
    ivec4 packedZ = ivec4(round(sampleValue * 255.0));
    if (packedZ.r == 0) {
        return false;
    }
    int exponent = (packedZ.r - 1) & 7;
    int stored = 0x40000 - (0x40000 >> exponent)
        + (((packedZ.g << 8) | packedZ.b) << max(0, 6 - exponent));
    if (stored == 0x3ffff) {
        return false;
    }
    int dz = 1 << ((packedZ.r - 1) >> 3);
    if (exponent < 3) {
        if (dz == 0x8000) {
            return true;
        }
        dz = max(dz * 2, 16 >> exponent);
    }
    return abs(z - stored) <= 8 * max(dz, 1 << slope);
}
`;
