using BfresLibrary;
using BfresLibrary.Helpers;
using Syroot.BinaryData;
using System.Text.Json;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Numerics;

internal static class FlightInventory
{
    static string Digest<T>(T[] data) where T : struct => Convert.ToHexString(SHA256.HashData(MemoryMarshal.AsBytes(data.AsSpan()))).ToLowerInvariant();

    static Matrix4x4[] WorldBind(Model model)
    {
        var bind = new List<Matrix4x4>();
        foreach (var b in model.Skeleton.Bones.Values)
        {
            var r = b.Rotation;
            var rotation = b.FlagsRotation == BoneFlagsRotation.Quaternion
                ? Matrix4x4.CreateFromQuaternion(new Quaternion(r.X, r.Y, r.Z, r.W))
                : Matrix4x4.CreateRotationX(r.X) * Matrix4x4.CreateRotationY(r.Y) * Matrix4x4.CreateRotationZ(r.Z);
            var matrix = Matrix4x4.CreateScale(b.Scale.X, b.Scale.Y, b.Scale.Z) * rotation * Matrix4x4.CreateTranslation(b.Position.X, b.Position.Y, b.Position.Z);
            bind.Add(b.ParentIndex >= 0 ? matrix * bind[b.ParentIndex] : matrix);
        }
        return bind.ToArray();
    }

    static object Geometry(Model model, Shape shape, VertexBufferHelper vertices, Matrix4x4[] bind)
    {
        var ids = vertices.Contains("_i0") ? vertices["_i0"].Data : null;
        var weights = vertices.Contains("_w0") ? vertices["_w0"].Data : null;
        var p = vertices["_p0"].Data.Select(v => new Vector3(v.X, v.Y, v.Z)).ToArray();
        var n = vertices.Contains("_n0") ? vertices["_n0"].Data.Select(v => new Vector3(v.X, v.Y, v.Z)).ToArray() : null;
        var bakedP = (Vector3[])p.Clone();
        var bakedN = (Vector3[])n?.Clone();
        var skin = new ushort[p.Length * 4];
        var influence = new float[p.Length * 4];
        for (var i = 0; i < p.Length; i++)
        {
            var id = ids == null ? default : ids[i];
            var w = weights == null ? default : weights[i];
            if (shape.VertexSkinCount <= 1)
            {
                var j = shape.VertexSkinCount == 1 && ids != null ? model.Skeleton.MatrixToBoneList[(int)id.X] : shape.BoneIndex;
                bakedP[i] = Vector3.Transform(p[i], bind[j]);
                if (bakedN != null && Matrix4x4.Invert(bind[j], out var inv))
                    bakedN[i] = Vector3.Normalize(Vector3.TransformNormal(n[i], Matrix4x4.Transpose(inv)));
            }
            for (var k = 0; k < 4; k++)
            {
                var index = k switch { 0 => id.X, 1 => id.Y, 2 => id.Z, _ => id.W };
                skin[i * 4 + k] = shape.VertexSkinCount == 0 ? shape.BoneIndex : model.Skeleton.MatrixToBoneList[(int)index];
                influence[i * 4 + k] = shape.VertexSkinCount <= 1 ? (k == 0 ? 1 : 0) : k switch { 0 => w.X, 1 => w.Y, 2 => w.Z, _ => w.W };
            }
        }
        return new
        {
            position = Digest(p),
            bakedPosition = Digest(bakedP),
            normal = n == null ? null : Digest(n),
            bakedNormal = bakedN == null ? null : Digest(bakedN),
            joints = Digest(skin),
            weights = Digest(influence)
        };
    }

    public static void Read(string source, string destination)
    {
        Directory.CreateDirectory(destination);
        var json = new JsonSerializerOptions { IncludeFields = true };
        foreach (var file in Directory.EnumerateFiles(source, "*.bfres"))
        {
            var res = new ResFile(file);
            using var streams = File.Create(Path.Combine(destination, Path.GetFileNameWithoutExtension(file) + ".channels.bin"));
            var models = res.Models.Values.Select(model =>
            {
                var bind = WorldBind(model); return new
                {
                    model.Name,
                    shapes = model.Shapes.Values.Select(shape =>
                    {
                        var vb = model.VertexBuffers[shape.VertexBufferIndex];
                        var mat = model.Materials.Values.ElementAt(shape.MaterialIndex);
                        var vertices = new VertexBufferHelper(vb, ByteOrder.LittleEndian);
                        float[] coverage = null;
                        if (mat.ShaderAssign.ShaderOptions.TryGetValue("ns_overwrite_surface_graph", out var graph)
                            && graph.String == "4163274164")
                        {
                            coverage = vertices["_c0"].Data.Select(v => v.X).ToArray();
                        }
                        var channels = new Dictionary<string, string>();
                        var offsets = new Dictionary<string, long>();
                        foreach (var key in vb.Attributes.Keys.Where(k => k.StartsWith("_u") || k.StartsWith("_c")))
                        {
                            var values = vertices[key].Data.SelectMany(v => key.StartsWith("_u") ? new[] { v.X, v.Y } : new[] { v.X, v.Y, v.Z, v.W }).ToArray();
                            channels[key] = Digest(values);
                            offsets[key] = streams.Position;
                            streams.Write(MemoryMarshal.AsBytes(values.AsSpan()));
                        }
                        if (vertices.Contains("_t0"))
                        {
                            var sourceT = vertices["_t0"].Data;
                            float[] local = new float[sourceT.Length * 4], baked = new float[local.Length];
                            var ids = vertices.Contains("_i0") ? vertices["_i0"].Data : null;
                            for (var i = 0; i < sourceT.Length; i++)
                            {
                                var t = sourceT[i];
                                var xyz = new Vector3(t.X, t.Y, t.Z);
                                var sign = t.W;
                                local[4 * i] = xyz.X; local[4 * i + 1] = xyz.Y; local[4 * i + 2] = xyz.Z; local[4 * i + 3] = sign;
                                if (shape.VertexSkinCount <= 1)
                                {
                                    var index = shape.VertexSkinCount == 1 && ids != null ? model.Skeleton.MatrixToBoneList[(int)ids[i].X] : shape.BoneIndex;
                                    if (!bind[index].IsIdentity && xyz.LengthSquared() > 0)
                                    {
                                        xyz = Vector3.Normalize(Vector3.TransformNormal(xyz, bind[index]));
                                        if (bind[index].GetDeterminant() < 0) sign = -sign;
                                    }
                                }
                                baked[4 * i] = xyz.X; baked[4 * i + 1] = xyz.Y; baked[4 * i + 2] = xyz.Z; baked[4 * i + 3] = sign;
                            }
                            channels["_t0"] = Digest(local);
                            offsets["_t0"] = streams.Position;
                            streams.Write(MemoryMarshal.AsBytes(local.AsSpan()));
                            channels["bindTangent"] = Digest(baked);
                            offsets["bindTangent"] = offsets["_t0"];
                            if (channels["bindTangent"] != channels["_t0"])
                            {
                                offsets["bindTangent"] = streams.Position;
                                streams.Write(MemoryMarshal.AsBytes(baked.AsSpan()));
                            }
                        }
                        return new
                        {
                            shape.Name,
                            material = mat.Name,
                            skin = shape.VertexSkinCount,
                            count = vb.VertexCount,
                            lods = shape.Meshes.Select(m => m.IndexCount),
                            attrs = vb.Attributes.Keys,
                            coverage,
                            indices = shape.Meshes.Select(m => Digest(m.GetIndices().Select(i => (uint)(i + m.FirstVertex)).ToArray())),
                            channels,
                            offsets,
                            geometry = Geometry(model, shape, vertices, bind)
                        };
                    }),
                    materials = model.Materials.Values.ToDictionary(m => m.Name, m => new
                    {
                        archive = m.ShaderAssign.ShaderArchiveName,
                        program = m.ShaderAssign.ShadingModelName,
                        options = m.ShaderAssign.ShaderOptions.Keys.ToDictionary(k => k, k => m.ShaderAssign.ShaderOptions[k].String),
                        bindings = m.ShaderAssign.SamplerAssigns.Keys.ToDictionary(k => k, k => m.Samplers.IndexOf(m.ShaderAssign.SamplerAssigns[k].String)),
                        textures = m.TextureRefs.Select(t => t.Name),
                        samplers = m.Samplers.Values.Select(item =>
                        {
                            var s = item.TexSampler;
                            return new
                            {
                                wrap = new[] { s.ClampX.ToString(), s.ClampY.ToString() },
                                min = s.MinFilter.ToString(),
                                mag = s.MagFilter.ToString(),
                                mip = s.MipFilter.ToString(),
                                minLod = s.MinLod,
                                maxLod = s.MaxLod,
                                bias = s.LodBias,
                                anisotropy = s.MaxAnisotropicRatio.ToString()
                            };
                        }),
                        state = m.RenderInfos.Values.Where(r => r.Name.StartsWith("gsys_")).ToDictionary(r => r.Name, r =>
                            r.Type == RenderInfoType.String ? (object)r.GetValueStrings().FirstOrDefault() : r.Type == RenderInfoType.Single ? r.GetValueSingles().FirstOrDefault() : r.GetValueInt32s().FirstOrDefault()),
                        parameters = m.ShaderParams.Values.Where(p => p.Name.StartsWith("ns_") || p.Name.StartsWith("anna_alpha_rim_") ||
                            p.Name.StartsWith("anna_height_color") ||
                            p.Name.StartsWith("anna_process_albedo_into_transmission_") || p.Name == "anna_adhoc_exposure_rate").ToDictionary(p => p.Name, p => p.DataValue)
                    }),
                    bones = model.Skeleton.Bones.Keys
                };
            });
            var inventory = new
            {
                models,
                skeletal = res.SkeletalAnims.Keys,
                materialClips = res.ShaderParamAnims.Keys,
                textureClips = res.TexPatternAnims.Keys,
                transformClips = res.TexSrtAnims.Keys,
                visibilityClips = res.BoneVisibilityAnims.Keys,
                materialVisibility = res.MatVisibilityAnims.Keys,
                shapeClips = res.ShapeAnims.Keys
            };
            File.WriteAllText(Path.Combine(destination, Path.GetFileNameWithoutExtension(file) + ".json"),
                JsonSerializer.Serialize(inventory, json));
        }
    }
}
