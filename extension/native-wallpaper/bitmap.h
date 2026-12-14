#pragma once
// 位图双缓冲和 CPU 面积采样。
// Area-average resampling taps for one axis (src >= dst). Every output pixel is the
// exact average of the source area it covers, so a 4K render shown in a smaller window
// keeps all of its detail without the shimmer of a bilinear browser downscale.
struct Taps {
    std::vector<UINT> start, count, offset;
    std::vector<float> weight;
};
// Keep the full-frame sampling grid. Only omit symmetric margins that CSS cover
// would clip, never rescale the remaining pixels to a different grid.
static Taps areaTaps(UINT src, UINT dst, UINT full = 0) {
    Taps t;
    t.start.resize(dst);
    t.count.resize(dst);
    t.offset.resize(dst);
    if (!full)
        full = dst;
    const UINT first = (full - dst) / 2;
    const double scale = (double)src / full;
    for (UINT i = 0; i < dst; ++i) {
        const double a = (first + i) * scale, b = std::min<double>(src, (first + i + 1) * scale);
        const UINT s = (UINT)a, e = std::min<UINT>(src, (UINT)std::ceil(b - 1e-9));
        t.start[i] = s;
        t.count[i] = std::max<UINT>(1, e - s);
        t.offset[i] = (UINT)t.weight.size();
        for (UINT k = s; k < s + t.count[i]; ++k) {
            const double lo = std::max<double>(a, k), hi = std::min<double>(b, k + 1.0);
            t.weight.push_back((float)(std::max(0.0, hi - lo) / scale));
        }
    }
    return t;
}
// Writes output rows [y0,y1) as 24-bit BGR. The alpha byte of the capture is always
// opaque and is not part of the picture, so dropping it loses nothing.
static void resampleRows(const D3D11_MAPPED_SUBRESOURCE &p, UINT ow, const Taps &tx, const Taps &ty, unsigned char *out,
                         UINT stride, UINT y0, UINT y1, bool same) {
    std::vector<float> acc(size_t(ow) * 3);
    for (UINT oy = y0; oy < y1; ++oy) {
        unsigned char *d = out + size_t(oy) * stride;
        if (same) {
            auto s = (const unsigned char *)p.pData + size_t(oy) * p.RowPitch;
            for (UINT x = 0; x < ow; ++x, s += 4, d += 3) {
                d[0] = s[0];
                d[1] = s[1];
                d[2] = s[2];
            }
            continue;
        }
        std::fill(acc.begin(), acc.end(), 0.f);
        for (UINT k = 0; k < ty.count[oy]; ++k) {
            const float wy = ty.weight[ty.offset[oy] + k];
            auto row = (const unsigned char *)p.pData + size_t(ty.start[oy] + k) * p.RowPitch;
            float *a = acc.data();
            for (UINT ox = 0; ox < ow; ++ox, a += 3) {
                const float *wx = &tx.weight[tx.offset[ox]];
                auto s = row + size_t(tx.start[ox]) * 4;
                float b = 0, g = 0, r = 0;
                for (UINT j = 0; j < tx.count[ox]; ++j, s += 4) {
                    b += s[0] * wx[j];
                    g += s[1] * wx[j];
                    r += s[2] * wx[j];
                }
                a[0] += b * wy;
                a[1] += g * wy;
                a[2] += r * wy;
            }
        }
        for (size_t i = 0; i < acc.size(); ++i) {
            float v = acc[i] + 0.5f;
            d[i] = (unsigned char)(v < 0.f ? 0.f : v > 255.f ? 255.f : v);
        }
    }
}
// Two cache-backed temporary bitmaps. Only an already verified Windows app page
// receives their names. The consumer acknowledges a frame before requesting another,
// and has finished reading a slot before the one after next overwrites it. If the old
// file still has a reader on resize, use a fresh name instead of truncating it. Each
// session's folder has its own name, so its pictures never share an address with another's.
struct BitmapSlot {
    HANDLE file = INVALID_HANDLE_VALUE, mapping = nullptr;
    unsigned char *bytes = nullptr;
    DWORD width = 0, height = 0;
    std::wstring name;
    void close() {
        if (bytes)
            UnmapViewOfFile(bytes);
        if (mapping)
            CloseHandle(mapping);
        if (file != INVALID_HANDLE_VALUE)
            CloseHandle(file);
        bytes = nullptr;
        mapping = nullptr;
        file = INVALID_HANDLE_VALUE;
        width = height = 0;
    }
    ~BitmapSlot() { close(); }
    bool canResize(const std::wstring &dir) {
        if (name.empty())
            return false;
        close();
        HANDLE probe = CreateFileW((dir + L"\\" + name).c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr,
                                   OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
        if (probe == INVALID_HANDLE_VALUE)
            return false;
        CloseHandle(probe);
        return true;
    }
    static DWORD stride(DWORD w) { return (w * 3 + 3) & ~3u; }
    unsigned char *prepare(const std::wstring &dir, const std::wstring &fileName, DWORD w, DWORD h) {
        if (bytes && w == width && h == height)
            return bytes + 54;
        close();
        const DWORD size = 54 + stride(w) * h;
        // The folder may be reused from an earlier session (native-wallpaper.mjs claimFrameSlots).
        // Open without truncating, accept only a plain file with a single name, then give it
        // exactly this bitmap's length.
        file = CreateFileW((dir + L"\\" + fileName).c_str(), GENERIC_READ | GENERIC_WRITE,
                           FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_ALWAYS,
                           FILE_ATTRIBUTE_TEMPORARY | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
        if (file == INVALID_HANDLE_VALUE)
            throw std::runtime_error("native surface file");
        BY_HANDLE_FILE_INFORMATION info{};
        LARGE_INTEGER length;
        length.QuadPart = size;
        if (!GetFileInformationByHandle(file, &info) || info.nNumberOfLinks != 1 ||
            (info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) ||
            !SetFilePointerEx(file, length, nullptr, FILE_BEGIN) || !SetEndOfFile(file))
            throw std::runtime_error("native surface file");
        mapping = CreateFileMappingW(file, nullptr, PAGE_READWRITE, 0, size, nullptr);
        if (!mapping || !(bytes = (unsigned char *)MapViewOfFile(mapping, FILE_MAP_WRITE, 0, 0, size)))
            throw std::runtime_error("native surface mapping");
        BITMAPFILEHEADER f{};
        f.bfType = 0x4d42;
        f.bfSize = size;
        f.bfOffBits = 54;
        BITMAPINFOHEADER b{};
        b.biSize = 40;
        b.biWidth = w;
        b.biHeight = -(LONG)h;
        b.biPlanes = 1;
        b.biBitCount = 24;
        b.biSizeImage = stride(w) * h;
        memcpy(bytes, &f, sizeof(f));
        memcpy(bytes + 14, &b, sizeof(b));
        width = w;
        height = h;
        name = fileName;
        return bytes + 54;
    }
};
// Writes the ow x oh picture (rows of BitmapSlot::stride(ow) bytes) to out.
static void resample(unsigned char *out, const D3D11_MAPPED_SUBRESOURCE &p, UINT w, UINT h, UINT ow, UINT oh,
                     const Taps &tx, const Taps &ty) {
    const UINT stride = BitmapSlot::stride(ow);
    const bool same = ow == w && oh == h;
    const UINT count = std::min<UINT>(8, std::max<UINT>(1, oh / 96));
    std::vector<std::future<void>> tasks;
    for (UINT i = 0; i < count; ++i)
        tasks.emplace_back(std::async(std::launch::async, resampleRows, std::cref(p), ow, std::cref(tx), std::cref(ty),
                                      out, stride, oh * i / count, oh * (i + 1) / count, same));
    for (auto &task : tasks)
        task.get();
}
static void publish(BitmapSlot &slot, const std::wstring &dir, const std::wstring &fileName,
                    const D3D11_MAPPED_SUBRESOURCE &p, UINT w, UINT h, UINT ow, UINT oh, const Taps &tx,
                    const Taps &ty) {
    resample(slot.prepare(dir, fileName, ow, oh), p, w, h, ow, oh, tx, ty);
    MemoryBarrier();
}
