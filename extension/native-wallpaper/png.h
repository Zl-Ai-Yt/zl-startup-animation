#pragma once
// 无损 PNG 编码。
static void be32(Bytes &out, uint32_t n) {
    out.push_back(n >> 24);
    out.push_back(n >> 16);
    out.push_back(n >> 8);
    out.push_back(n);
}
static void chunk(Bytes &out, const char *name, const unsigned char *data, size_t size) {
    be32(out, (uint32_t)size);
    size_t start = out.size();
    out.insert(out.end(), name, name + 4);
    if (size)
        out.insert(out.end(), data, data + size);
    be32(out, crc32(0, out.data() + start, (uInt)(4 + size)));
}
struct Band {
    Bytes compressed;
    uLong checksum;
    size_t bytes;
};
static Band encodeBand(const D3D11_MAPPED_SUBRESOURCE &pixels, UINT w, UINT start, UINT end, bool last) {
    size_t stride = 1 + size_t(w) * 3;
    Bytes rows(stride * (end - start));
    for (UINT y = start; y < end; ++y) {
        auto src = (const unsigned char *)pixels.pData + y * pixels.RowPitch;
        auto dst = rows.data() + (y - start) * stride;
        *dst++ = 1; // PNG Sub, no quantisation.
        unsigned char r = 0, g = 0, b = 0;
        for (UINT x = 0; x < w; ++x, src += 4) {
            *dst++ = src[2] - r;
            *dst++ = src[1] - g;
            *dst++ = src[0] - b;
            r = src[2];
            g = src[1];
            b = src[0];
        }
    }
    z_stream z{};
    if (deflateInit2(&z, 1, Z_DEFLATED, -15, 8, Z_DEFAULT_STRATEGY) != Z_OK)
        throw std::runtime_error("PNG compression");
    Band band{Bytes(compressBound((uLong)rows.size()) + 64), adler32(1, rows.data(), (uInt)rows.size()), rows.size()};
    z.next_in = rows.data();
    z.avail_in = (uInt)rows.size();
    z.next_out = band.compressed.data();
    z.avail_out = (uInt)band.compressed.size();
    int result = deflate(&z, last ? Z_FINISH : Z_SYNC_FLUSH);
    band.compressed.resize(z.total_out);
    bool ok = !z.avail_in && z.avail_out && (last ? result == Z_STREAM_END : result == Z_OK);
    deflateEnd(&z);
    if (!ok)
        throw std::runtime_error("incomplete PNG stream");
    return band;
}
static Bytes png(const D3D11_MAPPED_SUBRESOURCE &pixels, UINT w, UINT h) {
    const UINT count = std::min<UINT>(8, std::max<UINT>(1, (w * h + 262143) / 262144));
    std::vector<std::future<Band>> tasks;
    for (UINT i = 0; i < count; i++)
        tasks.emplace_back(std::async(std::launch::async, encodeBand, std::cref(pixels), w, h * i / count,
                                      h * (i + 1) / count, i + 1 == count));
    Bytes compressed{0x78, 0x01};
    uLong checksum = 1;
    for (auto &task : tasks) {
        auto b = task.get();
        checksum = adler32_combine(checksum, b.checksum, b.bytes);
        compressed.insert(compressed.end(), b.compressed.begin(), b.compressed.end());
    }
    be32(compressed, checksum);
    Bytes out{137, 80, 78, 71, 13, 10, 26, 10}, header;
    be32(header, w);
    be32(header, h);
    header.insert(header.end(), {8, 2, 0, 0, 0});
    chunk(out, "IHDR", header.data(), header.size());
    chunk(out, "IDAT", compressed.data(), compressed.size());
    chunk(out, "IEND", nullptr, 0);
    return out;
}
