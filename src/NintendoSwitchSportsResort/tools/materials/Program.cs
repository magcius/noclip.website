using BfresLibrary;
using BfresLibrary.Helpers;
using System.Text.Json;
using Syroot.BinaryData;

var json = new JsonSerializerOptions { IncludeFields = true };
if (args[0] == "--inventory")
{
    FlightInventory.Read(args[1], args[2]);
    return;
}
if (args[0] == "--vat")
{
    var effects = new ResFile(args[1]);
    var result = new Dictionary<string, object>();
    foreach (var model in effects.Models.Values.Where(m => m.Name.StartsWith("VAT_")))
    {
        var buffer = model.VertexBuffers[model.Shapes.Values.First().VertexBufferIndex];
        var vb = new VertexBufferHelper(buffer, ByteOrder.LittleEndian);
        result[model.Name] = buffer.Attributes.Keys.Where(k => k.StartsWith("_u") || k.StartsWith("_c")).ToDictionary(k => k, k => vb[k].Data.Select(v => new[] { v.X, v.Y, v.Z, v.W }).ToArray());
    }
    File.WriteAllText(args[2], JsonSerializer.Serialize(result, json));
    return;
}
if (args[0] == "--camera")
{
    var resource = new ResFile(args[1]);
    var cams = resource.SceneAnims.Keys.ToDictionary(k => k, k => resource.SceneAnims[k].CameraAnims.Values.Select(c => new { c.Name, c.FrameCount, c.BaseData }));
    File.WriteAllText(args[2], JsonSerializer.Serialize(cams, json));
    return;
}
foreach (var file in Directory.EnumerateFiles(args[0], "*.bfres"))
{
    var resource = new ResFile(file);
    var model = resource.Models.Values.First();
    var prefix = Path.Combine(args[1], Path.GetFileNameWithoutExtension(file));
    var materials = new Dictionary<string, object>();
    var attributes = new Dictionary<string, object>();
    var occlusionUvs = new Dictionary<string, long>();
    using var raw = new BinaryWriter(File.Create(prefix + ".bin"));
    foreach (var mat in model.Materials.Values)
    {
        var opt = mat.ShaderAssign.ShaderOptions;
        var paramsByName = mat.ShaderParams;
        var names = mat.Samplers.Keys.ToArray();
        var samplers = mat.ShaderAssign.SamplerAssigns.Keys.ToDictionary(k => k, k => Array.IndexOf(names, mat.ShaderAssign.SamplerAssigns[k].String));
        materials[mat.Name] = new
        {
            archive = mat.ShaderAssign.ShaderArchiveName,
            program = mat.ShaderAssign.ShadingModelName,
            options = opt.Keys.Where(k => k.StartsWith("ns_") || k.StartsWith("anna_") || k.Contains("impostor")).ToDictionary(k => k, k => opt[k].String),
            samplers,
            render = mat.RenderInfos.Values.Where(r => r.Type == RenderInfoType.String).ToDictionary(r => r.Name, r => r.GetValueStrings().FirstOrDefault()),
            parameters = paramsByName.Keys.Where(k => k.StartsWith("ns_param") || k.StartsWith("ns_tex_mtx") || k.StartsWith("anna_custom_color_") || k.StartsWith("anna_wet_") || k.Contains("impostor") ||
                k is "ns_transmission_rate" or "ns_transmission_density" or "ns_transmission_scattering").ToDictionary(k => k, k => paramsByName[k].DataValue)
        };
    }
    foreach (var shape in model.Shapes.Values)
    {
        var mat = model.Materials.Values.ElementAt(shape.MaterialIndex);
        var opts = mat.ShaderAssign.ShaderOptions;
        string Option(string name) => opts.ContainsKey(name) ? opts[name].String : null;
        var vertexAlpha = Option("ns_enable_alpha") == "True" && (Option("ns_alpha_select") == "300" ||
            Enumerable.Range(0, 2).Any(i => Option($"ns_enable_operation{i}") == "True" &&
                new[] { "a", "b", "c" }.Any(arg => Option($"ns_operation{i}_operand_{arg}") == "300")));
        var seal = mat.RenderInfos.TryGetValue("gsys_pass", out var pass) && pass.GetValueStrings().FirstOrDefault() == "seal";
        var vertexOcclusion = new[] { "ao", "direct_illumination_occlusion" }.Any(k => Option("ns_enable_" + k) == "True" && Option("ns_" + k + "_select") == "300");
        var lavaRock = Option("ns_overwrite_surface_graph") == "268348603";
        bool UsesDetailLightMask(string input)
        {
            var select = Option("ns_" + input + "_select");
            var coord = Option("ns_texture" + select + "_texcoord");
            return Option("ns_enable_" + input) == "True" && Option("ns_texcoord" + coord + "_mapping") == "2";
        }
        var detailLightMask = UsesDetailLightMask("ao") || UsesDetailLightMask("direct_illumination_occlusion");
        var wetMask = Option("anna_enable_wet") == "True" && Option("anna_enable_wet_mask") == "True" && Option("anna_wet_mask_select") == "300";
        var paint = wetMask || vertexAlpha || vertexOcclusion || seal || lavaRock || mat.TextureRefs.Count(t => t.Name.Contains("_Alb")) >= 2;
        if (!paint && !detailLightMask) continue;
        var vb = new VertexBufferHelper(model.VertexBuffers[shape.VertexBufferIndex], ByteOrder.LittleEndian);
        if (detailLightMask && vb.Contains("_u2"))
        {
            occlusionUvs[shape.Name] = raw.BaseStream.Position;
            foreach (var v in vb["_u2"].Data) { raw.Write(v.X); raw.Write(v.Y); }
        }
        if (!paint || !vb.Contains("_c0")) continue;
        var offset = raw.BaseStream.Position;
        foreach (var v in vb["_c0"].Data) { raw.Write((byte)Math.Clamp((int)Math.Round(v.X * 255), 0, 255)); raw.Write((byte)Math.Clamp((int)Math.Round(v.Y * 255), 0, 255)); raw.Write((byte)Math.Clamp((int)Math.Round(v.Z * 255), 0, 255)); raw.Write((byte)Math.Clamp((int)Math.Round(v.W * 255), 0, 255)); }
        long uv = -1;
        if (vb.Contains("_u2"))
        {
            uv = raw.BaseStream.Position;
            foreach (var v in vb["_u2"].Data) { raw.Write(v.X); raw.Write(v.Y); }
        }
        attributes[shape.Name] = new { color = offset, uv };
    }
    var visibilityBones = model.Name.StartsWith("Npc_Integration")
        ? model.Shapes.Values.ToDictionary(shape => shape.Name, shape => model.Skeleton.Bones.Values.ElementAt(shape.BoneIndex).Name)
        : null;
    File.WriteAllText(prefix + ".json", JsonSerializer.Serialize(new { version = 7, materials, attributes, occlusionUvs, visibilityBones }, json));
}
