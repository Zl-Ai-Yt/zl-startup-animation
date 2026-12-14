#pragma once
// GPU 面积采样，保持原像素权重和着色器源码。
// The same area average on the GPU, for bitmap frames. The engine still renders at w x h;
// only the output-size picture is read back. Reading back a whole 4K render (33 MB) and
// averaging it on the CPU cost about 70 % of a core and halved the frame rate. Same taps
// (areaTaps), the same order of operations as resampleRows and no fused multiply-add
// ('precise', IEEE strictness): the bytes are the CPU result (tests/capture-resample.cpp).
// Each thread writes four output pixels: 12 bytes, three aligned words of the bitmap row.
static const char scaleShader[] = R"(
Texture2D<float4> source:register(t0);
StructuredBuffer<uint4> tapsX:register(t1);
StructuredBuffer<uint4> tapsY:register(t2);
StructuredBuffer<float> weightX:register(t3);
StructuredBuffer<float> weightY:register(t4);
RWByteAddressBuffer target:register(u0);
cbuffer Size:register(b0){uint ow;uint oh;uint stride;uint same;};
uint3 bgrAt(uint x,uint y){const float4 c=source.Load(int3(x,y,0));return uint3(round(c.bgr*255.0));}
[numthreads(16,8,1)]
void main(uint3 id:SV_DispatchThreadID){
    const uint oy=id.y,first=id.x*4;
    if(first>=ow||oy>=oh)return;
    uint words[3]={0,0,0};
    const uint4 ty=tapsY[oy];
    for(uint p=0;p<4;++p){
        const uint ox=first+p;
        if(ox>=ow)break;
        uint3 bgr;
        if(same!=0)bgr=bgrAt(ox,oy);
        else{
            const uint4 tx=tapsX[ox];
            precise float ab=0,ag=0,ar=0;
            for(uint k=0;k<ty.y;++k){
                const float wy=weightY[ty.z+k];
                precise float b=0,g=0,r=0;
                for(uint j=0;j<tx.y;++j){
                    const float wx=weightX[tx.z+j];
                    const float3 s=float3(bgrAt(tx.x+j,ty.x+k));
                    b+=s.x*wx;g+=s.y*wx;r+=s.z*wx;
                }
                ab+=b*wy;ag+=g*wy;ar+=r*wy;
            }
            bgr=uint3(clamp(float3(ab,ag,ar)+0.5,0.0,255.0));
        }
        for(uint c=0;c<3;++c){const uint i=p*3+c;words[i>>2]|=bgr[c]<<((i&3)*8);}
    }
    const uint at=oy*stride+first*3;
    for(uint n=0;n<3;++n)if(first*3+n*4<stride)target.Store(at+n*4,words[n]);
}
)";
struct GpuScaler {
    struct Tap {
        UINT start, count, offset, unused;
    };
    ComPtr<ID3D11ComputeShader> shader;
    ComPtr<ID3D11Buffer> constants, target, readback;
    ComPtr<ID3D11ShaderResourceView> source, taps[4];
    ComPtr<ID3D11UnorderedAccessView> output;
    UINT ow = 0, oh = 0;
    // False where the GPU or the system's shader compiler cannot do it: frames then use resampleRows.
    bool init(ID3D11Device *gpu, ID3D11Texture2D *frame) {
        if (std::getenv("ZL_PRELUDE_WINDOWS_NATIVE_CPU_SCALE") || gpu->GetFeatureLevel() < D3D_FEATURE_LEVEL_11_0)
            return false;
        HMODULE dll = LoadLibraryExW(L"d3dcompiler_47.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        auto compile = dll ? (pD3DCompile)(void *)GetProcAddress(dll, "D3DCompile") : nullptr;
        if (!compile)
            return false;
        ComPtr<ID3DBlob> code, errors;
        if (FAILED(compile(scaleShader, sizeof(scaleShader) - 1, "scale", nullptr, nullptr, "main", "cs_5_0",
                           D3DCOMPILE_IEEE_STRICTNESS | D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &code, &errors))) {
            if (errors)
                std::fprintf(stderr, "%.*s\n", (int)errors->GetBufferSize(), (const char *)errors->GetBufferPointer());
            return false;
        }
        D3D11_BUFFER_DESC cb{16, D3D11_USAGE_DEFAULT, D3D11_BIND_CONSTANT_BUFFER, 0, 0, 0};
        return SUCCEEDED(gpu->CreateComputeShader(code->GetBufferPointer(), code->GetBufferSize(), nullptr, &shader)) &&
               SUCCEEDED(gpu->CreateBuffer(&cb, nullptr, &constants)) &&
               SUCCEEDED(gpu->CreateShaderResourceView(frame, nullptr, &source));
    }
    template <typename T>
    static bool structured(ID3D11Device *gpu, const std::vector<T> &data, ComPtr<ID3D11ShaderResourceView> &view) {
        D3D11_BUFFER_DESC d{};
        d.ByteWidth = UINT(sizeof(T) * data.size());
        d.Usage = D3D11_USAGE_IMMUTABLE;
        d.BindFlags = D3D11_BIND_SHADER_RESOURCE;
        d.MiscFlags = D3D11_RESOURCE_MISC_BUFFER_STRUCTURED;
        d.StructureByteStride = sizeof(T);
        D3D11_SUBRESOURCE_DATA init{data.data(), 0, 0};
        ComPtr<ID3D11Buffer> buffer;
        D3D11_SHADER_RESOURCE_VIEW_DESC v{};
        v.Format = DXGI_FORMAT_UNKNOWN;
        v.ViewDimension = D3D11_SRV_DIMENSION_BUFFER;
        v.Buffer.FirstElement = 0;
        v.Buffer.NumElements = (UINT)data.size();
        return SUCCEEDED(gpu->CreateBuffer(&d, &init, &buffer)) &&
               SUCCEEDED(gpu->CreateShaderResourceView(buffer.Get(), &v, &view));
    }
    static std::vector<Tap> table(const Taps &t) {
        std::vector<Tap> out(t.start.size());
        for (size_t i = 0; i < out.size(); ++i)
            out[i] = {t.start[i], t.count[i], t.offset[i], 0};
        return out;
    }
    // New output size: new taps and buffers. False leaves the CPU path to take over.
    bool resize(ID3D11Device *gpu, ID3D11DeviceContext *context, UINT w, UINT h, UINT nw, UINT nh, UINT fw = 0,
                UINT fh = 0) {
        const Taps tx = areaTaps(w, nw, fw), ty = areaTaps(h, nh, fh);
        const UINT bytes = BitmapSlot::stride(nw) * nh;
        D3D11_BUFFER_DESC t{};
        t.ByteWidth = bytes;
        t.Usage = D3D11_USAGE_DEFAULT;
        t.BindFlags = D3D11_BIND_UNORDERED_ACCESS;
        t.MiscFlags = D3D11_RESOURCE_MISC_BUFFER_ALLOW_RAW_VIEWS;
        D3D11_BUFFER_DESC r{};
        r.ByteWidth = bytes;
        r.Usage = D3D11_USAGE_STAGING;
        r.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        D3D11_UNORDERED_ACCESS_VIEW_DESC u{};
        u.Format = DXGI_FORMAT_R32_TYPELESS;
        u.ViewDimension = D3D11_UAV_DIMENSION_BUFFER;
        u.Buffer.NumElements = bytes / 4;
        u.Buffer.Flags = D3D11_BUFFER_UAV_FLAG_RAW;
        target.Reset();
        readback.Reset();
        output.Reset();
        ow = oh = 0;
        if (!structured(gpu, table(tx), taps[0]) || !structured(gpu, table(ty), taps[1]) ||
            !structured(gpu, tx.weight, taps[2]) || !structured(gpu, ty.weight, taps[3]) ||
            FAILED(gpu->CreateBuffer(&t, nullptr, &target)) || FAILED(gpu->CreateBuffer(&r, nullptr, &readback)) ||
            FAILED(gpu->CreateUnorderedAccessView(target.Get(), &u, &output)))
            return false;
        const UINT size[4] = {nw, nh, BitmapSlot::stride(nw), nw == w && nh == h};
        context->UpdateSubresource(constants.Get(), 0, nullptr, size, 0, 0);
        ow = nw;
        oh = nh;
        return true;
    }
    // Scales the frame copied into `frame` (see init) and writes the bitmap rows to out.
    void run(ID3D11DeviceContext *context, unsigned char *out) {
        ID3D11ShaderResourceView *views[5] = {source.Get(), taps[0].Get(), taps[1].Get(), taps[2].Get(), taps[3].Get()};
        ID3D11UnorderedAccessView *uav = output.Get();
        ID3D11Buffer *cb = constants.Get();
        context->CSSetShader(shader.Get(), nullptr, 0);
        context->CSSetShaderResources(0, 5, views);
        context->CSSetUnorderedAccessViews(0, 1, &uav, nullptr);
        context->CSSetConstantBuffers(0, 1, &cb);
        context->Dispatch((ow + 63) / 64, (oh + 7) / 8, 1);
        ID3D11ShaderResourceView *noViews[5]{};
        ID3D11UnorderedAccessView *noUav = nullptr;
        context->CSSetShaderResources(0, 5, noViews);
        context->CSSetUnorderedAccessViews(0, 1, &noUav, nullptr);
        context->CopyResource(readback.Get(), target.Get());
        D3D11_MAPPED_SUBRESOURCE m{};
        check(context->Map(readback.Get(), 0, D3D11_MAP_READ, 0, &m), "map scaled frame");
        memcpy(out, m.pData, size_t(BitmapSlot::stride(ow)) * oh);
        context->Unmap(readback.Get(), 0);
    }
};
