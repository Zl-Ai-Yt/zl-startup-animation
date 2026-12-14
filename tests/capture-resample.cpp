// Built and run by tests/native-transfer.test.mjs: checks capture.cpp's area resampler on synthetic BGRA frames.
#define wmain capture_wmain
#include "../extension/native-wallpaper/capture.cpp"
#undef wmain
#include <cassert>

static std::vector<unsigned char> frame(UINT w, UINT h, UINT pitch, unsigned char (*value)(UINT, UINT, int)) {
    std::vector<unsigned char> px(size_t(pitch) * h, 0);
    for (UINT y = 0; y < h; ++y)
        for (UINT x = 0; x < w; ++x)
            for (int c = 0; c < 4; ++c) px[size_t(y) * pitch + x * 4 + c] = c == 3 ? 255 : value(x, y, c);
    return px;
}
static std::vector<unsigned char> run(std::vector<unsigned char>& px, UINT w, UINT h, UINT pitch, UINT ow, UINT oh) {
    D3D11_MAPPED_SUBRESOURCE p{}; p.pData = px.data(); p.RowPitch = pitch;
    Taps tx = areaTaps(w, ow), ty = areaTaps(h, oh);
    const UINT stride = BitmapSlot::stride(ow);
    std::vector<unsigned char> out(size_t(stride) * oh, 7);
    resampleRows(p, ow, tx, ty, out.data(), stride, 0, oh, ow == w && oh == h);
    return out;
}
int main() {
    int failures = 0;
    {
        ComPtr<FrameSignal> event;
        event.Attach(new FrameSignal);
        event->Invoke(nullptr, nullptr);
        if(WaitForSingleObject(event->ready,0)!=WAIT_OBJECT_0 || WaitForSingleObject(event->ready,0)!=WAIT_TIMEOUT) failures++;
    }
    {
        SceneWindow direct;
        const std::wstring path = L"C:\\Scene Cache\\item";
        if (direct.projectPath(path.c_str()) != path + L"\\project.json" || !direct.drive.empty() ||
            directProjectPath(L"C:\\\u573a\u666f\\item") || directProjectPath(L"C:\\" + std::wstring(MAX_PATH, L'x')))
            failures++;
        std::printf("ASCII paths with spaces, Unicode and long paths: %s\n", failures ? "FAIL" : "ok");
    }
    // 1. Same size: exact BGR copy, alpha dropped, row pitch respected.
    {
        UINT w = 5, h = 3, pitch = 32;
        auto px = frame(w, h, pitch, [](UINT x, UINT y, int c) { return (unsigned char)(x * 40 + y * 7 + c * 3); });
        auto out = run(px, w, h, pitch, w, h);
        for (UINT y = 0; y < h; ++y) for (UINT x = 0; x < w; ++x) for (int c = 0; c < 3; ++c)
            if (out[y * BitmapSlot::stride(w) + x * 3 + c] != px[y * pitch + x * 4 + c]) { failures++; }
        std::printf("identity copy: %s\n", failures ? "FAIL" : "ok");
    }
    // 2. Exact 2x: each output pixel is the mean of its 2x2 block (checkerboard -> mid grey).
    {
        int before = failures; UINT w = 8, h = 6, pitch = w * 4;
        auto px = frame(w, h, pitch, [](UINT x, UINT y, int) { return (unsigned char)(((x + y) & 1) ? 200 : 100); });
        auto out = run(px, w, h, pitch, 4, 3);
        for (size_t i = 0; i < 3; ++i) for (UINT x = 0; x < 4; ++x) for (int c = 0; c < 3; ++c)
            if (out[i * BitmapSlot::stride(4) + x * 3 + c] != 150) failures++;
        std::printf("2x average: %s\n", failures == before ? "ok" : "FAIL");
    }
    // 3. Fractional ratio keeps flat areas exact and total brightness (no bias, no clipping).
    {
        int before = failures; UINT w = 3840, h = 2160, pitch = w * 4, ow = 2046, oh = 1151;
        auto flat = frame(w, h, pitch, [](UINT, UINT, int c) { return (unsigned char)(60 + c * 50); });
        auto out = run(flat, w, h, pitch, ow, oh);
        for (UINT y = 0; y < oh; ++y) for (UINT x = 0; x < ow; ++x) for (int c = 0; c < 3; ++c)
            if (out[size_t(y) * BitmapSlot::stride(ow) + x * 3 + c] != 60 + c * 50) failures++;
        auto ramp = frame(w, h, pitch, [](UINT x, UINT, int) { return (unsigned char)(x * 255 / 3839); });
        auto r = run(ramp, w, h, pitch, ow, oh);
        double inMean = 0, outMean = 0;
        for (UINT x = 0; x < w; ++x) inMean += ramp[x * 4];
        for (UINT x = 0; x < ow; ++x) outMean += r[x * 3];
        inMean /= w; outMean /= ow;
        if (std::fabs(inMean - outMean) > 0.6) failures++;
        std::printf("fractional 3840x2160 -> 2046x1151: %s (mean %.3f vs %.3f)\n", failures == before ? "ok" : "FAIL", inMean, outMean);
    }
    // 4. Taps cover every source pixel with weights summing to 1.
    {
        int before = failures;
        for (auto [s, d] : {std::pair<UINT, UINT>{3840, 2046}, {2160, 1151}, {1920, 1919}, {1000, 16}}) {
            Taps t = areaTaps(s, d);
            for (UINT i = 0; i < d; ++i) {
                float sum = 0; for (UINT k = 0; k < t.count[i]; ++k) sum += t.weight[t.offset[i] + k];
                if (std::fabs(sum - 1.f) > 1e-4f || t.start[i] + t.count[i] > s) failures++;
            }
        }
        std::printf("tap weights: %s\n", failures == before ? "ok" : "FAIL");
    }
    // 5. Speed of a 4K -> window-size frame on 8 threads (the real path).
    {
        UINT w = 3840, h = 2160, pitch = w * 4, ow = 2046, oh = 1151;
        auto px = frame(w, h, pitch, [](UINT x, UINT y, int c) { return (unsigned char)((x * 7 + y * 3 + c) & 255); });
        D3D11_MAPPED_SUBRESOURCE p{}; p.pData = px.data(); p.RowPitch = pitch;
        Taps tx = areaTaps(w, ow), ty = areaTaps(h, oh);
        std::vector<unsigned char> out(size_t(BitmapSlot::stride(ow)) * oh);
        LARGE_INTEGER f, a, b; QueryPerformanceFrequency(&f);
        QueryPerformanceCounter(&a);
        for (int i = 0; i < 20; ++i) {
            const UINT count = std::min<UINT>(8, std::max<UINT>(1, oh / 96));
            std::vector<std::future<void>> tasks;
            for (UINT t = 0; t < count; ++t) tasks.emplace_back(std::async(std::launch::async, resampleRows, std::cref(p), ow,
                std::cref(tx), std::cref(ty), out.data(), BitmapSlot::stride(ow), oh * t / count, oh * (t + 1) / count, false));
            for (auto& task : tasks) task.get();
        }
        QueryPerformanceCounter(&b);
        std::printf("4K -> 2046x1151 resample: %.1f ms per frame\n", (b.QuadPart - a.QuadPart) * 1000.0 / f.QuadPart / 20);
    }
    // 6. The GPU scaler (bitmap frames) writes exactly the CPU's bytes, for any size the page asks for.
    {
        ComPtr<ID3D11Device> gpu;
        ComPtr<ID3D11DeviceContext> context;
        if (FAILED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0,
                                     D3D11_SDK_VERSION, &gpu, nullptr, &context))) {
            std::printf("GPU scaler: skipped (no hardware Direct3D 11 device)\n");
        } else {
            struct Case { UINT w, h, ow, oh; };
            auto texture = [&](std::vector<unsigned char>& px, UINT w, UINT h) {
                D3D11_TEXTURE2D_DESC d{};
                d.Width = w; d.Height = h; d.MipLevels = d.ArraySize = 1; d.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
                d.SampleDesc = {1, 0}; d.Usage = D3D11_USAGE_DEFAULT; d.BindFlags = D3D11_BIND_SHADER_RESOURCE;
                D3D11_SUBRESOURCE_DATA init{px.data(), w * 4, 0};
                ComPtr<ID3D11Texture2D> t;
                check(gpu->CreateTexture2D(&d, &init, &t), "test texture");
                return t;
            };
            // Detailed noise: every source pixel and every tap weight matters.
            auto noise = [](UINT x, UINT y, int c) { return (unsigned char)(((x * 2654435761u) ^ (y * 40503u) ^ (c * 2246822519u)) >> 13); };
            for (auto c : {Case{3840, 2160, 2046, 1151}, Case{3840, 2160, 688, 387}, Case{3840, 2160, 2275, 1280},
                           Case{3840, 2160, 3839, 2159}, Case{1920, 1080, 1920, 1080}, Case{301, 157, 17, 16}, Case{64, 48, 61, 47}}) {
                int before = failures;
                auto px = frame(c.w, c.h, c.w * 4, noise);
                auto tex = texture(px, c.w, c.h);
                GpuScaler scaler;
                if (!scaler.init(gpu.Get(), tex.Get()) || !scaler.resize(gpu.Get(), context.Get(), c.w, c.h, c.ow, c.oh)) {
                    std::printf("GPU scaler %ux%u -> %ux%u: FAIL (could not start)\n", c.w, c.h, c.ow, c.oh);
                    failures++;
                    continue;
                }
                const UINT stride = BitmapSlot::stride(c.ow);
                std::vector<unsigned char> g(size_t(stride) * c.oh, 7);
                scaler.run(context.Get(), g.data());
                auto cpu = run(px, c.w, c.h, c.w * 4, c.ow, c.oh);
                size_t differ = 0; int worst = 0;
                for (UINT y = 0; y < c.oh; ++y)
                    for (UINT i = 0; i < c.ow * 3; ++i) {
                        int d = std::abs(int(g[size_t(y) * stride + i]) - int(cpu[size_t(y) * stride + i]));
                        if (d) { differ++; worst = std::max(worst, d); }
                    }
                if (differ) failures++;
                std::printf("GPU scaler %ux%u -> %ux%u: %s (%zu of %zu bytes differ, max %d)\n", c.w, c.h, c.ow, c.oh,
                            failures == before ? "ok" : "FAIL", differ, size_t(c.ow) * 3 * c.oh, worst);
                for (int axis = 0; axis < 2; ++axis) {
                    const UINT x = axis ? 0 : c.ow / 5, y = axis ? c.oh / 5 : 0;
                    const UINT cw = c.ow - 2*x, ch = c.oh - 2*y, pitch = BitmapSlot::stride(cw);
                    std::vector<unsigned char> a(size_t(pitch)*ch), b(a.size());
                    if (!scaler.resize(gpu.Get(), context.Get(), c.w, c.h, cw, ch, c.ow, c.oh)) { failures++; continue; }
                    scaler.run(context.Get(), a.data());
                    D3D11_MAPPED_SUBRESOURCE input{}; input.pData = px.data(); input.RowPitch = c.w*4;
                    resample(b.data(), input, c.w, c.h, cw, ch, areaTaps(c.w,cw,c.ow), areaTaps(c.h,ch,c.oh));
                    for (UINT row=0; row<ch; ++row) {
                        auto full = cpu.data()+size_t(y+row)*stride+x*3;
                        if (std::memcmp(a.data()+size_t(row)*pitch,full,cw*3) ||
                            std::memcmp(b.data()+size_t(row)*pitch,full,cw*3)) { failures++; break; }
                    }
                }
                std::printf("both centred crops vs full CPU frame: %s\n", failures == before ? "ok" : "FAIL");
            }
            // Cost per 4K frame shown at 2275x1280: GPU scaling and reading back the small picture,
            // against reading back the whole render and averaging it on the CPU.
            UINT w = 3840, h = 2160, ow = 2275, oh = 1280;
            auto px = frame(w, h, w * 4, noise);
            auto tex = texture(px, w, h);
            GpuScaler scaler;
            if (scaler.init(gpu.Get(), tex.Get()) && scaler.resize(gpu.Get(), context.Get(), w, h, ow, oh)) {
                std::vector<unsigned char> out(size_t(BitmapSlot::stride(ow)) * oh);
                D3D11_TEXTURE2D_DESC d{}; tex->GetDesc(&d);
                d.Usage = D3D11_USAGE_STAGING; d.BindFlags = 0; d.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
                ComPtr<ID3D11Texture2D> staging; check(gpu->CreateTexture2D(&d, nullptr, &staging), "staging");
                Taps tx = areaTaps(w, ow), ty = areaTaps(h, oh);
                LARGE_INTEGER f, a, b, e; QueryPerformanceFrequency(&f);
                scaler.run(context.Get(), out.data());
                QueryPerformanceCounter(&a);
                for (int i = 0; i < 30; ++i) scaler.run(context.Get(), out.data());
                QueryPerformanceCounter(&b);
                LARGE_INTEGER c, start;
                if (!scaler.resize(gpu.Get(), context.Get(), w, h, 965, oh, ow, oh)) failures++;
                scaler.run(context.Get(), out.data());
                QueryPerformanceCounter(&start);
                for (int i = 0; i < 30; ++i) scaler.run(context.Get(), out.data());
                QueryPerformanceCounter(&c);
                std::printf("4K -> visible 965x1280 per frame: GPU %.2f ms\n", (c.QuadPart-start.QuadPart)*1000.0/f.QuadPart/30);
                for (int i = 0; i < 30; ++i) {
                    context->CopyResource(staging.Get(), tex.Get());
                    D3D11_MAPPED_SUBRESOURCE m{}; check(context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &m), "map");
                    resample(out.data(), m, w, h, ow, oh, tx, ty);
                    context->Unmap(staging.Get(), 0);
                }
                QueryPerformanceCounter(&e);
                std::printf("4K -> 2275x1280 per frame: GPU %.1f ms, CPU readback + resample %.1f ms\n",
                            (b.QuadPart - a.QuadPart) * 1000.0 / f.QuadPart / 30, (e.QuadPart - c.QuadPart) * 1000.0 / f.QuadPart / 30);
            }
        }
    }
    // 7. A reused folder: an existing slot file is taken over at the new bitmap's exact length;
    //    a file with a second name (hard link) is refused and left unchanged.
    {
        int before = failures;
        wchar_t temp[MAX_PATH]; GetTempPathW(MAX_PATH, temp);
        const std::wstring dir = std::wstring(temp) + L"capture-slot-" + std::to_wstring(GetCurrentProcessId());
        CreateDirectoryW(dir.c_str(), nullptr);
        const std::wstring old = dir + L"\\0-1.bmp";
        { HANDLE f = CreateFileW(old.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, 0, nullptr);
          std::vector<char> junk(100000, 'j'); DWORD n = 0; WriteFile(f, junk.data(), (DWORD)junk.size(), &n, nullptr); CloseHandle(f); }
        {
            BitmapSlot slot;
            unsigned char* px = slot.prepare(dir, L"0-1.bmp", 16, 16);
            std::memset(px, 9, BitmapSlot::stride(16) * 16);
            HANDLE reader=CreateFileW(old.c_str(),GENERIC_READ,FILE_SHARE_READ|FILE_SHARE_WRITE|FILE_SHARE_DELETE,
                nullptr,OPEN_EXISTING,0,nullptr);
            if(reader==INVALID_HANDLE_VALUE || slot.canResize(dir))failures++;
            if(reader!=INVALID_HANDLE_VALUE)CloseHandle(reader);
            if(!slot.canResize(dir))failures++;
            slot.prepare(dir,L"0-1.bmp",32,32);
            if(!slot.canResize(dir))failures++;
            slot.prepare(dir,L"0-1.bmp",16,16);
            slot.close();
            WIN32_FILE_ATTRIBUTE_DATA a{};
            GetFileAttributesExW(old.c_str(), GetFileExInfoStandard, &a);
            if (a.nFileSizeLow != 54 + BitmapSlot::stride(16) * 16 || a.nFileSizeHigh) failures++;
        }
        const std::wstring link = dir + L"\\1-1.bmp", other = dir + L"\\other.bin";
        { HANDLE f = CreateFileW(other.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, 0, nullptr);
          DWORD n = 0; WriteFile(f, "keep", 4, &n, nullptr); CloseHandle(f); }
        if (CreateHardLinkW(link.c_str(), other.c_str(), nullptr)) {
            BitmapSlot slot; bool refused = false;
            try { slot.prepare(dir, L"1-1.bmp", 16, 16); } catch (const std::exception&) { refused = true; }
            slot.close();
            WIN32_FILE_ATTRIBUTE_DATA a{}; GetFileAttributesExW(other.c_str(), GetFileExInfoStandard, &a);
            if (!refused || a.nFileSizeLow != 4) failures++;
        } else failures++;
        if (!std::getenv("ANIMATION_TEST_OUTPUT")) {
            DeleteFileW(link.c_str()); DeleteFileW(other.c_str()); DeleteFileW(old.c_str()); RemoveDirectoryW(dir.c_str());
        }
        std::printf("reused slot file, hard link refused: %s\n", failures == before ? "ok" : "FAIL");
    }
    std::printf(failures ? "FAILED (%d)\n" : "all ok\n", failures);
    return failures ? 1 : 0;
}
