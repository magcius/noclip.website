using BfresLibrary;
using BfresLibrary.Helpers;
using System.Text.Json;
using Syroot.Maths;
using System.Runtime.InteropServices;
using Half = System.Half;

if (args[0] == "--images")
{
    Images.Convert(args[1], int.Parse(args[2]));
    return;
}
if (args[0] == "--batch")
{
    var entries = JsonSerializer.Deserialize<string[][]>(File.ReadAllText(args[1]));
    foreach (var entry in entries) ExportModel(entry);
    return;
}
ExportModel(args);

static void ExportModel(string[] args)
{
    var source = args[0];
    var output = args[1];
    if (source == "--irradiance")
    {
        using var input = new BinaryReader(File.OpenRead(output));
        using var file = File.Create(args[2]);
        using var gzip = new System.IO.Compression.GZipStream(file, System.IO.Compression.CompressionLevel.Fastest);
        using var hdr = new BinaryWriter(gzip);
        var width = input.ReadInt32(); var height = input.ReadInt32(); var levels = input.ReadInt32();
        hdr.Write(width); hdr.Write(height); hdr.Write(levels);
        var decoder = new BCnEncoder.Decoder.BcDecoder();
        for (int level = 0; level < levels; level++)
        {
            var w = Math.Max(1, width >> level); var h = Math.Max(1, height >> level);
            var bytes = input.ReadBytes(((w + 3) / 4) * ((h + 3) / 4) * 16);
            var pixels = decoder.DecodeRawHdr(bytes, w, h, BCnEncoder.Shared.CompressionFormat.Bc6U);
            var channels = new Half[w * h * 3];
            for (int i = 0; i < pixels.Length; i++)
            {
                channels[i * 3] = (Half)pixels[i].r;
                channels[i * 3 + 1] = (Half)pixels[i].g;
                channels[i * 3 + 2] = (Half)pixels[i].b;
            }
            hdr.Write(MemoryMarshal.AsBytes(channels.AsSpan()));
        }
        return;
    }
    var res = new ResFile(source);
    float[] V3(Vector3F v) => [v.X, v.Y, v.Z];
    float[] V4(Vector4F v) => [v.X, v.Y, v.Z, v.W];
    if (output == "--list") { foreach (var name in res.Models.Keys) Console.WriteLine(name); return; }
    var model = args.Length > 3 && args[2] == "--model" ? res.Models[args[3]] : res.Models.Values.First();
    var bones = model.Skeleton.Bones.Values.ToArray();
    var animated = res.SkeletalAnims.Count > 0 || args.Length == 3;
    if (animated)
    {
        var rig = bones.Select(b => new { name = b.Name, parent = b.ParentIndex, position = V3(b.Position), scale = V3(b.Scale), rotation = V4(b.Rotation), quaternion = b.FlagsRotation == BoneFlagsRotation.Quaternion });
        File.WriteAllText(output + ".rig.json", JsonSerializer.Serialize(new { bones = rig }));
    }
    var bind = new System.Numerics.Matrix4x4[bones.Length];
    for (int i = 0; i < bones.Length; i++)
    {
        var b = bones[i]; var r = b.Rotation;
        var rotation = b.FlagsRotation == BoneFlagsRotation.Quaternion
            ? System.Numerics.Matrix4x4.CreateFromQuaternion(new System.Numerics.Quaternion(r.X, r.Y, r.Z, r.W))
            : System.Numerics.Matrix4x4.CreateRotationX(r.X) * System.Numerics.Matrix4x4.CreateRotationY(r.Y) * System.Numerics.Matrix4x4.CreateRotationZ(r.Z);
        bind[i] = System.Numerics.Matrix4x4.CreateScale(b.Scale.X, b.Scale.Y, b.Scale.Z) * rotation * System.Numerics.Matrix4x4.CreateTranslation(b.Position.X, b.Position.Y, b.Position.Z);
        if (b.ParentIndex >= 0) bind[i] *= bind[b.ParentIndex];
    }
    var shapes = new List<object>();
    using var stream = File.Create(output + ".bin");
    using var writer = new BinaryWriter(stream);
    foreach (var shape in model.Shapes.Values)
    {
        if (model.Name.StartsWith("Npc_IntegrationMii") && !shape.Name.StartsWith("Body__") && !shape.Name.StartsWith("Clothes__")) continue;
        var helper = new VertexBufferHelper(model.VertexBuffers[shape.VertexBufferIndex], Syroot.BinaryData.ByteOrder.LittleEndian);
        var pos = helper["_p0"].Data;
        var uv = helper.Contains("_u0") ? helper["_u0"].Data : null;
        var mesh = shape.Meshes[0];
        var indices = mesh.GetIndices().Select(i => i + mesh.FirstVertex).ToArray();
        var mat = model.Materials.Values.ElementAt(shape.MaterialIndex);
        bool Enabled(string key) => mat.ShaderAssign.ShaderOptions.ContainsKey(key) && mat.ShaderAssign.ShaderOptions[key].String == "True";
        string Sampler(string key)
        {
            var samplerName = mat.ShaderAssign.SamplerAssigns.ContainsKey(key) ? mat.ShaderAssign.SamplerAssigns[key].String : key;
            var index = mat.Samplers.IndexOf(samplerName);
            return index >= 0 && index < mat.TextureRefs.Count ? mat.TextureRefs[index].Name : null;
        }
        float Scalar(string name, float fallback) => mat.ShaderParams.ContainsKey(name) && mat.ShaderParams[name].DataValue is float v ? v : fallback;
        string Option(string key) => mat.ShaderAssign.ShaderOptions.ContainsKey(key) ? mat.ShaderAssign.ShaderOptions[key].String : null;
        string Info(string key) => mat.RenderInfos.ContainsKey(key) ? mat.RenderInfos[key].GetValueStrings().FirstOrDefault() : null;
        float NumberInfo(string key, float fallback) => mat.RenderInfos.ContainsKey(key) && mat.RenderInfos[key].Type == RenderInfoType.Single ? mat.RenderInfos[key].GetValueSingles()[0] : fallback;
        string SelectedTexture(string channel)
        {
            if (!int.TryParse(Option("ns_" + channel + "_select"), out int slot) || slot < 0 || slot > 10) return null;
            if (!int.TryParse(Option("ns_texture" + slot + "_sampler"), out int sampler)) return null;
            string[] names = ["_a0", "_n0", "_r0", "_m0", "_ao0", "_s0"];
            return sampler >= 0 && sampler < names.Length ? Sampler(names[sampler]) : null;
        }
        object Param(string name) => mat.ShaderParams.ContainsKey(name) ? mat.ShaderParams[name].DataValue : null;
        float[] Constant(string selector)
        {
            if (!int.TryParse(selector, out var value)) return null;
            if (value >= 110 && value < 114) return Param("ns_param_color" + (value - 110)) as float[];
            float? constant = value switch
            {
                >= 100 and < 104 => Scalar("ns_param_scalar" + (value - 100), 0),
                1000 => 0,
                1001 => 1,
                _ => null
            };
            return constant.HasValue ? Enumerable.Repeat(constant.Value, 4).ToArray() : null;
        }
        float[] Operand(string name)
        {
            var sourceValue = Constant(Option(name));
            if (sourceValue == null) return null;
            int.TryParse(Option(name + "_channel"), out var channel);
            return channel == 0 ? sourceValue : channel >= 1 && channel <= 4 ? Enumerable.Repeat(sourceValue[channel - 1], 4).ToArray() : null;
        }
        float[] MaterialColor()
        {
            var selector = Option("ns_albedo_select");
            if (selector != "200") return Constant(selector);
            if (!Enabled("ns_enable_operation0") || Enabled("ns_enable_operation1") || Option("ns_operation0_operator") != "300" || Option("ns_operation0_result") != selector) return null;
            var a = Operand("ns_operation0_operand_a"); var b = Operand("ns_operation0_operand_b");
            return a == null || b == null ? null : a.Zip(b, (x, y) => x * y).ToArray();
        }
        float? FixedChannel(string name, string prefix = "ns_")
        {
            var values = Constant(Option(prefix + name + "_select"));
            return values != null && int.TryParse(Option(prefix + name + "_channel"), out var c) && c >= 0 && c < 4 ? values[c] : null;
        }
        float[] UvScale(string key) => Param(key) is TexSrt t ? [t.Scaling.X, t.Scaling.Y] : [1, 1];
        float[] UvTranslation(string key) => Param(key) is TexSrt t ? [t.Translation.X, t.Translation.Y] : [0, 0];
        int BindIndex(int i) => shape.VertexSkinCount == 1 && helper.Contains("_i0") ? model.Skeleton.MatrixToBoneList[(int)helper["_i0"].Data[i].X] : shape.BoneIndex;
        long? WriteRiverTangents()
        {
            if (Option("ns_overwrite_surface_graph") != "2952687807" || !helper.Contains("_t0")) return null;
            var start = stream.Position;
            var tangents = helper["_t0"].Data;
            for (int i = 0; i < tangents.Length; i++)
            {
                var t = tangents[i]; var v = new System.Numerics.Vector3(t.X, t.Y, t.Z); var sign = t.W;
                if (!animated && shape.VertexSkinCount <= 1)
                {
                    var matrix = bind[BindIndex(i)];
                    v = System.Numerics.Vector3.Normalize(System.Numerics.Vector3.TransformNormal(v, matrix));
                    if (matrix.GetDeterminant() < 0) sign = -sign;
                }
                writer.Write(v.X); writer.Write(v.Y); writer.Write(v.Z); writer.Write(sign);
            }
            return start;
        }
        Dictionary<string, object> SurfaceOcclusion(string input)
        {
            if (!Enabled("ns_enable_" + input) || !int.TryParse(Option("ns_" + input + "_channel"), out int channel) || channel < 0 || channel > 3) return null;
            var slot = Option("ns_" + input + "_select");
            if (slot == "300") return helper.Contains("_c0") ? new() { ["vertex"] = channel } : null;
            var texture = SelectedTexture(input);
            var coord = Option("ns_texture" + slot + "_texcoord");
            var mapping = Option("ns_texcoord" + coord + "_mapping");
            if (texture == null || (mapping != "0" && mapping != "2") || !helper.Contains("_u" + mapping) || Option("ns_texcoord" + coord + "_srt") != "-1") return null;
            var value = new Dictionary<string, object> { ["map"] = texture, ["channel"] = channel };
            if (mapping == "2") value["uvSet"] = 2;
            return value;
        }
        var ao = SurfaceOcclusion("ao");
        var directOcclusion = SurfaceOcclusion("direct_illumination_occlusion");
        bool NeedsOcclusionAttribute(string key) => ao?.ContainsKey(key) == true || directOcclusion?.ContainsKey(key) == true;
        var shader = new
        {
            ao,
            direct_illumination_occlusion = directOcclusion,
            turfBase = Enabled("gym_enable_turf_paintee"),
            turfPaint = Enabled("gym_enable_turf_painter"),
            tilling = Enabled("anna_enable_tilling_blend"),
            turfScale = Scalar("gym_turf_proj_mat_scale", 1),
            turfBorder = Enabled("gym_enable_turf_paintee") ? Scalar("gym_turf_border_width", 0) : (float?)null,
            tillingParams = new[] { Scalar("anna_tilling_blend_uv_scale", 1), Scalar("anna_tilling_blend_gradient_min", 0), Scalar("anna_tilling_blend_gradient_max", 1), Scalar("anna_tilling_blend_blend_offset", 0) },
            uvScale0 = UvScale("ns_tex_mtx0"),
            uvScale1 = UvScale("ns_tex_mtx1"),
            turfDepth = Scalar("gym_turf_depth_offset", 0),
            albedoWorld = Option("ns_texcoord0_mapping") == "100",
            turfWind = Enabled("gym_enable_turf") ? new { field = Sampler("_r0"), wave = Param("ns_param_vector1"), amplitude = Scalar("ns_param_scalar0", 0) } : null,
            refraction = Scalar("gym_rcp_simple_refractive_index", 1),
            absorb = Param("anna_water_fog_absorption_coeff"),
            waterSurface = Enabled("gym_enable_simple_refraction") ? new
            {
                offset0 = UvTranslation("ns_tex_mtx0"),
                offset1 = UvTranslation("ns_tex_mtx1"),
                tangent = WriteRiverTangents(),
                vertexAlpha = Enabled("ns_enable_alpha") && Option("ns_alpha_select") == "300",
                waveAttenuation = Enabled("anna_enable_wave_dist_atten") ? new
                {
                    offset = Scalar("anna_wave_dist_atten_offset", 0),
                    range = Scalar("anna_wave_dist_atten_range_inv", 1),
                    normal = Enabled("anna_enable_wave_dist_atten_normal"),
                    roughness = Enabled("anna_enable_wave_dist_atten_roughness") ? Scalar("anna_wave_dist_atten_roughness", 0) : (float?)null
                } : null,
                underSea = Enabled("anna_enable_water_under_sea"),
                bedType = Option("anna_water_under_sea_type"),
                overrideBed = Info("anna_overwrite_under_sea_fixed_color") == "1",
                overrideRayleigh = Info("anna_overwrite_water_fog_scatter_coeff_r") == "1",
                overrideAbsorption = Info("anna_overwrite_water_fog_absorption_coeff") == "1",
                fixedShallow = Param("anna_under_sea_shallow_fixed_color"),
                fixedDeep = Param("anna_under_sea_deep_fixed_color"),
                bedFogHeight = Enabled("anna_enable_water_fog_under_sea_height") ? Scalar("anna_water_fog_under_sea_height_scale", 0) : 0,
                rotation = Scalar("anna_water_under_sea_rot_radian", 0),
                bedScale = Scalar("anna_under_sea_uv_scale", 1),
                fogOffset = Scalar("anna_water_fog_offset", 0),
                fogRange = Scalar("anna_water_fog_range_inv", 1),
                fogPower = Scalar("anna_water_fog_power", 1),
                bedOffset = Param("anna_water_under_sea_offset"),
                bedStart = Scalar("anna_under_sea_start_height", 0),
                bedRange = Scalar("anna_under_sea_start_range_inv", 1),
                bedPower = Scalar("anna_under_sea_start_power", 1),
                bedSurface = Scalar("anna_under_sea_texture_offset", 0),
                heightScale = Scalar("anna_water_fog_height_scale", 1),
                distanceRange = Scalar("anna_water_fog_dist_att_range_inv", 1),
                fogCalc = Option("anna_water_fog_calc_type"),
                fogColorType = Option("anna_water_fog_color_type"),
                scatterR = Param("anna_water_fog_scatter_coeff_r"),
                scatterM = Scalar("anna_water_fog_scatter_coeff_m", 0),
                scatterLight = Scalar("anna_water_fog_light_scale", 1),
                scatterScale = Scalar("anna_water_fog_scatter_fog_scale", 1),
                scatterHeight = Enabled("anna_enable_water_fog_scatter_height_limit") ? Scalar("anna_water_fog_scatter_height_max", 0) : 65504f,
                fogMin = Scalar("anna_water_fog_min_ratio", 0),
                bedPlanes = new[] { Scalar("anna_under_sea_texture_height_offset1", -5), Scalar("anna_under_sea_texture_height_offset2", -10) },
                normalIntensity = Scalar("ns_normal_intensity", 1),
                fixedNormal = Enabled("anna_enable_water_fixed_normal"),
                waves = new[] { Scalar("ns_param_scalar0", 0), Scalar("ns_param_scalar1", 0), Scalar("ns_param_scalar2", 0), Scalar("ns_param_scalar3", 0) },
                graph = Option("ns_overwrite_surface_graph"),
                flow = Param("ns_param_vector0"),
                flowColor = Param("ns_param_color0"),
                foamWave = Param("ns_param_vector1"),
                foamColor = Param("ns_param_color1"),
                foamMask = Param("ns_param_color2"),
                foamUvScale = UvScale("ns_tex_mtx2"),
                flowUv2 = Option("ns_texcoord2_mapping") == "2",
                edgeProfile = new[] { Scalar("anna_water_edge_offset", 0), Scalar("anna_water_edge_range_inv", 1), Scalar("anna_water_edge_power", 1) },
                edgeDepth = Enabled("anna_enable_water_edge") && Enabled("anna_enable_water_edge_depth"),
                ambientSpecular = Enabled("anna_enable_reduce_specular") && Enabled("anna_enable_reduce_specular_ambient")
                    ? FixedChannel("reduce_specular_rate", "anna_") : 1f,
                ambientFalloff = Enabled("anna_enable_reduce_specular") && Enabled("anna_enable_reduce_specular_ambient") &&
                    Enabled("anna_enable_reduce_specular_distance_attenuation") && FixedChannel("reduce_specular_dist_att", "anna_") is float farSpecular
                    ? new[]{farSpecular,Scalar("anna_reduce_specular_dist_att_offset",0),Scalar("anna_reduce_specular_dist_att_range_inv",1),
                    Scalar("anna_reduce_specular_dist_att_power",1)} : null,
                shoreAlpha = Enabled("anna_enable_alpha_mul_ssr_reflectance"),
                ssr = Enabled("gym_enable_ssr"),
                edge = Param("anna_water_edge_color"),
                edgeWidth = Scalar("anna_water_edge_depth_offset", 1)
            } : null,
            contour = Option("ns_expression_evaluate_graph") == "1040403444" ? Param("ns_param_vector0") : null,
            waterfall = Option("ns_expression_evaluate_graph") == "1123679603" ? new
            {
                scroll = Param("ns_param_vector0"),
                scattering = Param("ns_param_vector1"),
                scale = Param("ns_param_color0"),
                color = Param("ns_param_color1"),
                blend = Scalar("ns_param_scalar2", 1),
                layer0 = Scalar("ns_param_scalar0", 1),
                layer1 = Scalar("ns_param_scalar1", 1)
            } : null,
            reduceDirect = Enabled("anna_enable_reduce_specular_direct"),
            reduceAmbient = Enabled("anna_enable_reduce_specular_ambient"),
            fuzz = Enabled("ns_enable_fuzz") && Option("ns_fuzz_type") == "0" && !Enabled("ns_enable_fuzz_mask") ?
                new[] { Scalar("ns_fuzz_rim_power", 1), Scalar("ns_fuzz_abledo_scale", 1), Scalar("ns_fuzz_reflectance_scale", 1) } : null,
            shallow = Param("anna_water_fog_shallow_color"),
            deep = Param("anna_water_fog_deep_color"),
            depthWrite = Info("gsys_depth_test_write"),
            alphaTest = Info("gsys_alpha_test_enable"),
            shadow = Info("gsys_dynamic_depth_shadow"),
            rgbSrc = Info("gsys_color_blend_rgb_src_func"),
            rgbDst = Info("gsys_color_blend_rgb_dst_func"),
            turfBlend = Enabled("ns_enable_operation1") && Option("ns_operation1_operator") == "604" && Option("ns_texture3_sampler") == "2" && Option("ns_texcoord1_mapping") == "2" && Option("ns_operation1_operand_c") == "3",
            color0 = mat.ShaderParams.ContainsKey("ns_param_color0") ? mat.ShaderParams["ns_param_color0"].DataValue : null,
            turfColorB = Enabled("gym_enable_turf") ? Param("ns_param_color1") : null,
            mode = Info("gsys_render_state_mode"),
            face = Info("gsys_render_state_display_face"),
            shadowOnly = Info("gsys_dynamic_depth_shadow_only") == "1" || Info("gsys_static_depth_shadow_only") == "1",
            alphaMap = Enabled("ns_enable_alpha") && Option("ns_alpha_select") != "0" ? SelectedTexture("alpha") : null,
            alphaChannel = Option("ns_alpha_channel"),
            secondAlbedo = Sampler("_a1"),
            mask = Sampler("_msk0"),
            normal = Enabled("ns_enable_normal_map") ? Sampler("_n0") : null,
            albedo = Sampler("_a0"),
            albedoConstant = MaterialColor(),
            opacity = Enabled("ns_enable_alpha") ? FixedChannel("alpha") : null,
            roughConstant = Enabled("ns_enable_roughness") ? FixedChannel("roughness") : null,
            metalConstant = Enabled("ns_enable_metalness") ? FixedChannel("metalness") : null,
            emission = Enabled("ns_enable_emission") ? Sampler("_e0") : null,
            glow = Scalar("ns_emission_intensity", 1),
            rough = Enabled("ns_enable_roughness") ? SelectedTexture("roughness") : null,
            roughChannel = Option("ns_roughness_channel"),
            metal = Enabled("ns_enable_metalness") ? SelectedTexture("metalness") : null,
            metalChannel = Option("ns_metalness_channel"),
            fog = Enabled("ns_enable_fog"),
            bakeGi = Enabled("gym_enable_bake_gi"),
            bakeAo = Enabled("gym_enable_bake_ao"),
            bakeShadow = Enabled("gym_enable_bake_shadow"),
            albedoUv2 = Option("ns_texcoord" + Option("ns_texture0_texcoord") + "_mapping") == "2",
            alpha = Info("gsys_alpha_test_enable") == "true" ? NumberInfo("gsys_alpha_test_value", .5f) : 0,
            baked = Enabled("gym_enable_bake_shadow") || Enabled("gym_enable_bake_gi"),
            cloud = Enabled("ns_enable_projection_shadow"),
            wind = Enabled("gym_enable_vtx_swell_wind") || Enabled("anna_enable_wind"),
            wet = Enabled("anna_enable_wet") ? new
            {
                height = Enabled("anna_enable_wet_mask_height"),
                color = Param("anna_wet_albedo_color"),
                roughness = Scalar("anna_wet_roughness", 1),
                intensity = Scalar("anna_wet_intensity", 1),
                start = Scalar("anna_wet_mask_height_start", 0),
                end = Scalar("anna_wet_mask_height_end", 0),
                vertex = Enabled("anna_enable_wet_mask") && Option("anna_wet_mask_select") == "300",
                channel = Option("anna_wet_mask_channel")
            } : null,
            caustics = Enabled("anna_enable_caustics") ? new
            {
                size = Scalar("anna_caustics_projection_size", 1),
                bias = new[] { Scalar("anna_caustics_projection_bias_x", 0), Scalar("anna_caustics_projection_bias_z", 0) },
                speed = Scalar("anna_caustics_speed_scale", 0),
                flowScale = Scalar("anna_caustics_flow_scale", 0),
                intensity = Scalar("anna_caustics_intensity", 0),
                mask = Option("anna_caustics_mask_select"),
                channel = Option("anna_caustics_mask_channel")
            } : null
        };
        var offset = stream.Position;
        for (int i = 0; i < pos.Length; i++)
        {
            var v = new System.Numerics.Vector3(pos[i].X, pos[i].Y, pos[i].Z);
            if (!animated && shape.VertexSkinCount <= 1) v = System.Numerics.Vector3.Transform(v, bind[BindIndex(i)]);
            writer.Write(v.X); writer.Write(v.Y); writer.Write(v.Z);
        }
        foreach (var i in indices) writer.Write(i);
        if (uv != null) foreach (var v in uv) { writer.Write(v.X); writer.Write(v.Y); }
        long normals = -1, uv1 = -1, skin = -1;
        if (helper.Contains("_n0"))
        {
            normals = stream.Position;
            var normalsData = helper["_n0"].Data;
            for (int i = 0; i < pos.Length; i++)
            {
                var n = normalsData[i]; var v = new System.Numerics.Vector3(n.X, n.Y, n.Z);
                if (!animated && shape.VertexSkinCount <= 1 && System.Numerics.Matrix4x4.Invert(bind[BindIndex(i)], out var inv))
                    v = System.Numerics.Vector3.Normalize(System.Numerics.Vector3.TransformNormal(v, System.Numerics.Matrix4x4.Transpose(inv)));
                writer.Write(v.X); writer.Write(v.Y); writer.Write(v.Z);
            }
        }
        var bakeUv = new[] { "_u1", "_u2" }.FirstOrDefault(name => helper.Contains(name) &&
            helper[name].Data.All(v => v.X >= -.002f && v.X <= 1.002f && v.Y >= -.002f && v.Y <= 1.002f));
        if (bakeUv != null)
        {
            uv1 = stream.Position;
            foreach (var v in helper[bakeUv].Data) { writer.Write(v.X); writer.Write(v.Y); }
        }
        long detailUv = -1;
        if ((NeedsOcclusionAttribute("uvSet") || shader.turfBlend || shader.albedoUv2 || shader.waterfall != null || shader.waterSurface?.flowUv2 == true) && helper.Contains("_u2"))
        {
            detailUv = stream.Position;
            foreach (var v in helper["_u2"].Data) { writer.Write(v.X); writer.Write(v.Y); }
        }
        long vertexColor = -1;
        if (helper.Contains("_c0") && (args.Length > 3 || NeedsOcclusionAttribute("vertex") || shader.waterfall != null || shader.waterSurface != null || shader.caustics != null || shader.wet != null))
        {
            vertexColor = stream.Position;
            foreach (var v in helper["_c0"].Data) foreach (var channel in V4(v)) writer.Write(channel);
        }
        if (animated)
        {
            skin = stream.Position;
            var ids = helper.Contains("_i0") ? helper["_i0"].Data : null;
            var weights = helper.Contains("_w0") ? helper["_w0"].Data : null;
            for (int i = 0; i < pos.Length; i++)
            {
                var indices4 = ids == null ? new float[4] : V4(ids[i]);
                foreach (var index in indices4) writer.Write((ushort)(shape.VertexSkinCount == 0 ? shape.BoneIndex : model.Skeleton.MatrixToBoneList[(int)index]));
            }
            for (int i = 0; i < pos.Length; i++)
            {
                float[] values = shape.VertexSkinCount <= 1 ? [1, 0, 0, 0] : V4(weights![i]);
                foreach (var weight in values) writer.Write(weight);
            }
        }
        var lods = new List<object>();
        foreach (var level in shape.Meshes.Skip(1))
        {
            var start = stream.Position;
            foreach (var index in level.GetIndices()) writer.Write((uint)(index + level.FirstVertex));
            lods.Add(new { offset = start, count = (stream.Position - start) / 4 });
        }
        var bone = model.Skeleton.Bones.Values.ElementAt(shape.BoneIndex);
        shapes.Add(new { name = shape.Name, shader, normals, uv1, detailUv, vertexColor, skin, lods, skinCount = shape.VertexSkinCount, material = mat.Name, refs = mat.TextureRefs.Select(t => t.Name), offset, vertices = pos.Length, indices = indices.Length, uv = uv != null, bone = new[] { bone.Position.X, bone.Position.Y, bone.Position.Z } });
    }
    File.WriteAllText(output + ".json", JsonSerializer.Serialize(shapes));
}
