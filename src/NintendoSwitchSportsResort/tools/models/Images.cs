using System.Text.Json;
using System.IO.Compression;
using AssetRipper.TextureDecoder.Astc;
using AssetRipper.TextureDecoder.Bc;
using RGBA = AssetRipper.TextureDecoder.Rgb.Formats.ColorRGBA<byte>;
using SixLabors.ImageSharp;
using SixLabors.ImageSharp.Formats.Webp;
using SixLabors.ImageSharp.PixelFormats;
using SixLabors.ImageSharp.Processing;

static class Images
{
    record Level(string input, int width, int height, string[] outputs);
    record Job(string name, int format, int[] layout, int[] channels, int layers, string mode, string result, Level[] levels);

    public static void Convert(string file, int jobs)
    {
        var items = JsonSerializer.Deserialize<Job[]>(File.ReadAllText(file));
        Parallel.ForEach(items, new ParallelOptions { MaxDegreeOfParallelism = jobs }, item =>
        {
            try { Write(item); }
            catch (Exception ex) { throw new InvalidDataException(item.name, ex); }
        });
    }

    static void SignedNormal(byte[] src, int width, int height, byte[] rgba)
    {
        Span<float> palette = stackalloc float[8];
        Span<float> values = stackalloc float[32];
        int offset = 0;
        for (int by = 0; by < height; by += 4)
            for (int bx = 0; bx < width; bx += 4)
            {
                for (int channel = 0; channel < 2; channel++, offset += 8)
                {
                    float a = palette[0] = Math.Max(-127, (int)(sbyte)src[offset]) / 127f;
                    float b = palette[1] = Math.Max(-127, (int)(sbyte)src[offset + 1]) / 127f;
                    for (int k = 1; k <= 6; k++)
                        palette[k + 1] = a > b ? ((7 - k) * a + k * b) / 7 : k < 5 ? ((5 - k) * a + k * b) / 5 : k == 5 ? -1 : 1;
                    ulong bits = BitConverter.ToUInt64(src, offset) >> 16;
                    for (int k = 0; k < 16; k++, bits >>= 3) values[2 * k + channel] = palette[(int)(bits & 7)];
                }
                for (int k = 0; k < 16; k++)
                {
                    int x = bx + k % 4, y = by + k / 4;
                    if (x < width && y < height) Normal(rgba, (y * width + x) * 4, values[2 * k], values[2 * k + 1]);
                }
            }
    }

    static void Normal(byte[] data, int p, float x, float y)
    {
        data[p] = (byte)(x * 127.5f + 127.5f);
        data[p + 1] = (byte)(y * 127.5f + 127.5f);
        data[p + 2] = (byte)(MathF.Sqrt(Math.Max(0, 1 - (x * x + y * y))) * 127.5f + 127.5f);
        data[p + 3] = 255;
    }

    static byte[] Decode(Job job, byte[] src, int w, int h, ref bool opaque)
    {
        int kind = job.format >> 8;
        var dst = new byte[4 * w * h];
        if (job.format == 0x1e02)
        {
            SignedNormal(src, w, h, dst);
            return dst;
        }
        switch (kind)
        {
            case 0x0b: dst = src; break;
            case 0x02:
            case 0x07:
            case 0x09:
                for (int i = 0; i < w * h; i++)
                {
                    dst[4 * i] = kind == 2 ? src[i] : src[2 * i];
                    dst[4 * i + 1] = kind == 2 ? src[i] : src[2 * i + 1];
                    dst[4 * i + 2] = kind == 2 ? src[i] : (byte)0;
                    dst[4 * i + 3] = 255;
                }
                break;
            case 0x1a: Bc1.Decompress<RGBA, byte>(src, w, h, dst); break;
            case 0x1c: Bc3.Decompress<RGBA, byte>(src, w, h, dst); break;
            case 0x1d: Bc4.Decompress<RGBA, byte>(src, w, h, dst); break;
            case 0x1e: Bc5.Decompress<RGBA, byte>(src, w, h, dst); break;
            case 0x20: Bc7.Decompress<RGBA, byte>(src, w, h, dst); break;
            case >= 0x2d: AstcDecoder.DecodeASTC<RGBA, byte>(src, w, h, job.layout[0], job.layout[1], dst); break;
            default: throw new InvalidDataException("Unknown texture format " + job.format);
        }
        bool normal = job.name.EndsWith("_Nrm");
        Span<byte> channels = stackalloc byte[6] { 0, 255, 0, 0, 0, 0 };
        for (int p = 0; p < dst.Length; p += 4)
        {
            if (dst[p + 3] != 255) opaque = false;
            dst.AsSpan(p, 4).CopyTo(channels[2..]);
            for (int k = 0; k < 4; k++) dst[p + k] = channels[job.channels[k]];
            if (normal) Normal(dst, p, dst[p] / 127.5f - 1, dst[p + 1] / 127.5f - 1);
            if (job.mode == "disc") dst[p] = dst[p + 1] = dst[p + 2] = dst[p + 3];
            if (job.mode is "disc" or "rgb") dst[p + 3] = 255;
        }
        return dst;
    }

    static void Write(Job job)
    {
        bool opaque = true, split = false;
        int cols = (int)Math.Ceiling(Math.Sqrt(job.layers)), rows = (job.layers + cols - 1) / cols;
        foreach (var level in job.levels)
        {
            int w = level.width, h = level.height, width = w * cols, height = h * rows;
            byte[] data = File.ReadAllBytes(level.input);
            int size = data.Length / job.layers;
            var pixels = new byte[width * height * 4];
            for (int i = 0; i < job.layers; i++)
            {
                var rgba = Decode(job, job.layers == 1 ? data : data.AsSpan(i * size, size).ToArray(), w, h, ref opaque);
                for (int y = 0; y < h; y++)
                    Buffer.BlockCopy(rgba, y * w * 4, pixels, ((i / cols * h + y) * width + i % cols * w) * 4, w * 4);
            }
            if (level.outputs.Length == 0) continue;
            if (job.mode == "shadow")
            {
                for (int p = 0; p < width * height; p++)
                {
                    pixels[2 * p] = pixels[4 * p]; pixels[2 * p + 1] = pixels[4 * p + 1];
                }
                using var output = File.Create(level.outputs[0]);
                using var gzip = new GZipStream(output, CompressionLevel.Optimal);
                gzip.Write(pixels, 0, width * height * 2);
                continue;
            }
            if (job.mode == "raw") { File.WriteAllBytes(level.outputs[0], pixels); continue; }
            if (job.mode == "flight" && level == job.levels[0])
            {
                for (int i = 3; i < pixels.Length; i += 4) if (pixels[i] != 255) { split = true; break; }
            }
            string encoded = null;
            foreach (var path in level.outputs)
            {
                bool thumbnail = path.EndsWith(".preview.webp") && job.layers == 1 && Math.Max(width, height) > 128;
                if (!thumbnail && encoded != null)
                {
                    File.Copy(encoded, path, true);
                    continue;
                }
                using var image = Image.LoadPixelData<Rgba32>(pixels, width, height);
                if (thumbnail)
                    image.Mutate(x => x.Resize(new ResizeOptions { Size = new Size(128, 128), Mode = ResizeMode.Max, Sampler = KnownResamplers.Lanczos3, PremultiplyAlpha = false }));
                if (path.EndsWith(".png")) { image.SaveAsPng(path); continue; }
                var encoder = new WebpEncoder { FileFormat = WebpFileFormatType.Lossless, Method = WebpEncodingMethod.Level0, TransparentColorMode = WebpTransparentColorMode.Preserve };
                if (split)
                {
                    var planes = new byte[image.Width * image.Height * 8];
                    int n = planes.Length / 2;
                    image.CopyPixelDataTo(planes.AsSpan(0, n));
                    for (int i = 0; i < n; i += 4)
                    {
                        planes[i + n] = planes[i + n + 1] = planes[i + n + 2] = planes[i + 3];
                        planes[i + 3] = planes[i + n + 3] = 255;
                    }
                    using var channels = Image.LoadPixelData<Rgba32>(planes, image.Width, image.Height * 2);
                    channels.SaveAsWebp(path, encoder);
                }
                else image.SaveAsWebp(path, encoder);
                if (!thumbnail) encoded = path;
            }
        }
        if (job.result != null) File.WriteAllText(job.result, JsonSerializer.Serialize(new { opaque, split }));
    }
}
