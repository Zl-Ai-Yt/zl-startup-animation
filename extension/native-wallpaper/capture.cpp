// Captures only the unique Wallpaper Engine scene window opened for this session.
// F returns a lossless PNG of the full render. L publishes a full-colour bitmap slot at the
// output size set by S or centred region set by V (area-averaged on the GPU, never enlarged; see
// GpuScaler, with resampleRows as the CPU fallback) and replies with
// its file name. Both replies are length-prefixed. Effects are drawn by the engine alone;
// the pointer of the interactions reaches it through "--control" (below).
#define WIN32_LEAN_AND_MEAN
#define NTDDI_VERSION 0x0A00000B
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <dwmapi.h>
#include <tlhelp32.h>
#include <d3d11.h>
#include <d3dcompiler.h>
#include <roapi.h>
#include <winstring.h>
#include <windows.graphics.capture.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <wrl/client.h>
#include <zlib.h>
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <fcntl.h>
#include <io.h>
#include <stdexcept>
#include <string>
#include <string_view>
#include <future>
#include <vector>

using Microsoft::WRL::ComPtr;
namespace Capture = ABI::Windows::Graphics::Capture;
namespace DirectX = ABI::Windows::Graphics::DirectX;
using NativeDevice = DirectX::Direct3D11::IDirect3DDevice;
using SurfaceAccess = ::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess;
using Bytes = std::vector<unsigned char>;
static void check(HRESULT hr, const char *where) {
    if (FAILED(hr)) {
        std::fprintf(stderr, "%s: 0x%08lx\n", where, (unsigned long)hr);
        throw std::runtime_error(where);
    }
}
template <typename T> static ComPtr<T> factory(const wchar_t *name) {
    HSTRING id{};
    check(WindowsCreateString(name, (UINT32)wcslen(name), &id), "WindowsCreateString");
    ComPtr<T> result;
    HRESULT hr = RoGetActivationFactory(id, IID_PPV_ARGS(&result));
    WindowsDeleteString(id);
    check(hr, "RoGetActivationFactory");
    return result;
}
#include "png.h"
static bool engineWindow(HWND window, const wchar_t *first, const wchar_t *second) {
    DWORD pid = 0;
    GetWindowThreadProcessId(window, &pid);
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process)
        return false;
    wchar_t path[32768];
    DWORD length = 32768;
    const std::wstring alt =
        std::wstring(second).substr(0, std::wstring(second).find_last_of(L"\\/") + 1) + L"wallpaper32.exe";
    bool valid = QueryFullProcessImageNameW(process, 0, path, &length) &&
                 (!_wcsicmp(path, first) || !_wcsicmp(path, second) || !_wcsicmp(path, alt.c_str()));
    CloseHandle(process);
    return valid;
}
static DWORD number(const wchar_t *s) {
    wchar_t *end = nullptr;
    unsigned long v = wcstoul(s, &end, 10);
    if (!*s || *end || v < 16 || v > 8192)
        throw std::runtime_error("invalid size");
    return v;
}
#include "bitmap.h"
#include "gpu-scale.h"
#include "frame-signal.h"
#include "scene-window.h"
static bool validSceneTitle(std::wstring_view title) {
    constexpr std::wstring_view prefix = L"ZL-Prelude-Windows-WE-";
    return title.size() == prefix.size() + 32 && title.starts_with(prefix) &&
           title.find_first_not_of(L"0123456789abcdef", prefix.size()) == std::wstring_view::npos;
}
static int capture(int argc, wchar_t **argv) {
    if (argc != 8)
        return 2;
    std::wstring name = argv[1];
    if (!validSceneTitle(name))
        return 2;
    DWORD w = number(argv[4]), h = number(argv[5]);
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    SceneWindow scene;
    scene.open(argv[2], argv[3], argv[6], name, w, h);
    HWND hwnd = nullptr;
    for (int i = 0; i < 300 && !hwnd; ++i) {
        hwnd = FindWindowW(L"WPEOverlappedWallpaper", name.c_str());
        if (!hwnd) {
            if (scene.cold && (i == 40 || i == 120) && runningEngine(argv[2], argv[3]))
                control(scene.exe, scene.openCommand);
            Sleep(50);
        }
    }
    if (!hwnd || !engineWindow(hwnd, argv[2], argv[3]))
        throw std::runtime_error("original engine window unavailable");
    // Keep the capture source off the taskbar and outside the visible desktop. Never minimise it.
    LONG_PTR ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    SetWindowLongPtrW(hwnd, GWL_EXSTYLE, (ex | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) & ~WS_EX_APPWINDOW);
    LONG_PTR style = GetWindowLongPtrW(hwnd, GWL_STYLE);
    SetWindowLongPtrW(hwnd, GWL_STYLE, (style & ~WS_OVERLAPPEDWINDOW) | WS_POPUP);
    const POINT position = captureWindowPosition();
    RECT bounds{};
    if (!SetWindowPos(hwnd, HWND_BOTTOM, position.x, position.y, w, h, SWP_FRAMECHANGED | SWP_NOACTIVATE) ||
        !GetWindowRect(hwnd, &bounds) || MonitorFromRect(&bounds, MONITOR_DEFAULTTONULL)) {
        throw std::runtime_error("could not place scene capture outside the desktop");
    }
    check(RoInitialize(RO_INIT_MULTITHREADED), "RoInitialize");
    ComPtr<ID3D11Device> gpu;
    ComPtr<ID3D11DeviceContext> context;
    check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0,
                            D3D11_SDK_VERSION, &gpu, nullptr, &context),
          "D3D11CreateDevice");
    ComPtr<IDXGIDevice> dxgi;
    check(gpu.As(&dxgi), "DXGI");
    ComPtr<IInspectable> inspect;
    check(CreateDirect3D11DeviceFromDXGIDevice(dxgi.Get(), &inspect), "WinRT D3D device");
    ComPtr<NativeDevice> device;
    check(inspect.As(&device), "WinRT ID");
    auto interop = factory<IGraphicsCaptureItemInterop>(L"Windows.Graphics.Capture.GraphicsCaptureItem");
    ComPtr<Capture::IGraphicsCaptureItem> item;
    check(interop->CreateForWindow(hwnd, IID_PPV_ARGS(&item)), "capture window");
    ABI::Windows::Graphics::SizeInt32 size;
    check(item->get_Size(&size), "window size");
    if (size.Width <= 0 || size.Height <= 0)
        throw std::runtime_error("empty window");
    auto pools =
        factory<Capture::IDirect3D11CaptureFramePoolStatics2>(L"Windows.Graphics.Capture.Direct3D11CaptureFramePool");
    ComPtr<Capture::IDirect3D11CaptureFramePool> pool;
    check(pools->CreateFreeThreaded(device.Get(), DirectX::DirectXPixelFormat_B8G8R8A8UIntNormalized, 2, size, &pool),
          "capture pool");
    ComPtr<Capture::IGraphicsCaptureSession> session;
    check(pool->CreateCaptureSession(item.Get(), &session), "capture session");
    ComPtr<Capture::IGraphicsCaptureSession2> cursor;
    if (SUCCEEDED(session.As(&cursor)))
        cursor->put_IsCursorCaptureEnabled(false);
    ComPtr<Capture::IGraphicsCaptureSession3> border;
    if (SUCCEEDED(session.As(&border)))
        border->put_IsBorderRequired(false);
    FrameArrival arrival(pool.Get());
    check(session->StartCapture(), "start capture");
    // last: the newest engine frame, kept on the GPU (the scaler's source; a still scene's
    // next request reuses it). staging: CPU copy for a PNG (F) and for CPU scaling.
    ComPtr<ID3D11Texture2D> last, staging;
    GpuScaler scaler;
    bool gpuScale = false;
    bool sent = false, bitmapNeedsRefresh = true;
    BitmapSlot slots[2];
    int slot = 0;
    unsigned generation = 0;
    // Bitmap output size ('S'); the scene itself keeps rendering at w x h.
    UINT outW = w, outH = h, fullW = w, fullH = h;
    Taps tapsX = areaTaps(w, w), tapsY = areaTaps(h, h);
    ShortWait shortWait;
    // Takes the next bitmap slot (see BitmapSlot) and returns its file name.
    auto nextSlot = [&]() -> std::wstring {
        slot ^= 1;
        auto &current = slots[slot];
        // The page drains outstanding decodes before resizing. Avoid a new
        // multi-megabyte bitmap at every pixel of a window drag.
        if ((current.width == outW && current.height == outH) || current.canResize(argv[7]))
            return current.name;
        return std::to_wstring(slot) + L"-" + std::to_wstring(++generation) + L".bmp";
    };
    for (int command; (command = std::getchar()) != EOF;) {
        if (command == 'S' || command == 'V') {
            unsigned char s[8];
            size_t n = command == 'V' ? 8 : 4;
            if (std::fread(s, 1, n, stdin) != n)
                break;
            const UINT nw = std::clamp<UINT>(s[0] | (s[1] << 8), 16, w),
                       nh = std::clamp<UINT>(s[2] | (s[3] << 8), 16, h);
            const UINT fw = n == 8 ? UINT(s[4] | (s[5] << 8)) : nw, fh = n == 8 ? UINT(s[6] | (s[7] << 8)) : nh;
            if (fw < nw || fh < nh || fw > w || fh > h || (fw - nw) % 2 || (fh - nh) % 2 || (fw != nw && fh != nh))
                break;
            if (nw != outW || nh != outH || fw != fullW || fh != fullH) {
                outW = nw;
                outH = nh;
                fullW = fw;
                fullH = fh;
                tapsX = areaTaps(w, nw, fw);
                tapsY = areaTaps(h, nh, fh);
                scaler.ow = 0;
                bitmapNeedsRefresh = true;
            }
            continue;
        }
        if (command != 'F' && command != 'L')
            break;
        ComPtr<Capture::IDirect3D11CaptureFrame> frame;
        auto t0 = GetTickCount64();
        auto until = GetTickCount64() + (sent ? (command == 'L' && bitmapNeedsRefresh ? 0 : 300) : 10000);
        // Take the newest frame the engine has drawn; older queued frames are dropped,
        // so the picture is never shown late.
        for (;;) {
            ComPtr<Capture::IDirect3D11CaptureFrame> next;
            check(pool->TryGetNextFrame(&next), "next video frame");
            if (next) {
                frame = next;
                continue;
            }
            if (frame || GetTickCount64() >= until)
                break;
            if (!IsWindow(hwnd))
                throw std::runtime_error("original scene window closed");
            if (arrival.listening) {
                auto now = GetTickCount64();
                if (now < until)
                    WaitForSingleObject(arrival.signal->ready, (DWORD)std::min<ULONGLONG>(until - now, 50));
            } else
                shortWait();
        }
        if (!frame) {
            if (!sent)
                throw std::runtime_error("timed out waiting for first original frame");
            // A still scene draws no new frames. A live bitmap request then has nothing new
            // to show; a PNG request (an import's cover) gets the last frame again instead.
            if (!last || (command != 'F' && !bitmapNeedsRefresh)) {
                uint32_t zero = 0;
                std::fwrite(&zero, 4, 1, stdout);
                std::fflush(stdout);
                continue;
            }
        } else {
            ComPtr<DirectX::Direct3D11::IDirect3DSurface> surface;
            check(frame->get_Surface(&surface), "frame surface");
            ComPtr<SurfaceAccess> access;
            check(surface.As(&access), "surface interface");
            ComPtr<ID3D11Texture2D> texture;
            check(access->GetInterface(IID_PPV_ARGS(&texture)), "D3D frame");
            D3D11_TEXTURE2D_DESC desc{};
            texture->GetDesc(&desc);
            RECT ext{}, client{};
            POINT pt{};
            check(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &ext, sizeof(ext)), "frame bounds");
            GetClientRect(hwnd, &client);
            ClientToScreen(hwnd, &pt);
            UINT x = (UINT)std::max<LONG>(0, pt.x - ext.left), y = (UINT)std::max<LONG>(0, pt.y - ext.top);
            if (x + w > desc.Width || y + h > desc.Height || client.right != (LONG)w || client.bottom != (LONG)h)
                throw std::runtime_error("native scene client dimensions changed");
            if (!last) {
                desc.Width = w;
                desc.Height = h;
                desc.MipLevels = desc.ArraySize = 1;
                desc.SampleDesc = {1, 0};
                desc.MiscFlags = 0;
                desc.Usage = D3D11_USAGE_DEFAULT;
                desc.CPUAccessFlags = 0;
                desc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
                check(gpu->CreateTexture2D(&desc, nullptr, &last), "frame copy");
                gpuScale = scaler.init(gpu.Get(), last.Get());
            }
            D3D11_BOX box{x, y, 0, x + w, y + h, 1};
            context->CopySubresourceRegion(last.Get(), 0, 0, 0, 0, texture.Get(), 0, &box);
        }
        auto t1 = GetTickCount64();
        Bytes bytes;
        if (command == 'L' && gpuScale && (scaler.ow != outW || scaler.oh != outH))
            gpuScale = scaler.resize(gpu.Get(), context.Get(), w, h, outW, outH, fullW, fullH);
        if (command == 'L' && gpuScale) {
            const std::wstring fileName = nextSlot();
            scaler.run(context.Get(), slots[slot].prepare(argv[7], fileName, outW, outH));
            MemoryBarrier();
            for (wchar_t c : fileName)
                bytes.push_back((unsigned char)c);
        } else {
            if (!staging) {
                D3D11_TEXTURE2D_DESC desc{};
                last->GetDesc(&desc);
                desc.BindFlags = 0;
                desc.Usage = D3D11_USAGE_STAGING;
                desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
                check(gpu->CreateTexture2D(&desc, nullptr, &staging), "staging texture");
            }
            context->CopyResource(staging.Get(), last.Get());
            D3D11_MAPPED_SUBRESOURCE pixels{};
            check(context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &pixels), "map pixels");
            if (command == 'L') {
                const std::wstring fileName = nextSlot();
                publish(slots[slot], argv[7], fileName, pixels, w, h, outW, outH, tapsX, tapsY);
                for (wchar_t c : fileName)
                    bytes.push_back((unsigned char)c);
            } else
                bytes = png(pixels, w, h);
            context->Unmap(staging.Get(), 0);
        }
        auto t2 = GetTickCount64();
        uint32_t length = (uint32_t)bytes.size();
        if (std::fwrite(&length, 4, 1, stdout) != 1 || std::fwrite(bytes.data(), 1, length, stdout) != length ||
            std::fflush(stdout))
            break;
        sent = true;
        bitmapNeedsRefresh = command != 'L';
        if (std::getenv("ZL_PRELUDE_WINDOWS_NATIVE_FRAME_TIMING"))
            std::fprintf(stderr, "%llu/%llu/%llu\n", t1 - t0, t2 - t1, GetTickCount64() - t2);
    }
    return 0;
}
// "--control <title> <copied wallpaper64.exe> <installed wallpaper64.exe>": one resident process
// that hands a scene's property updates (the pointer of the interactions) to the engine that draws
// it. "wallpaper64.exe -control applyProperties" did the same by starting a whole engine
// executable for every update, about 12 times a second while the mouse moved, 50 ms each; the
// pointer reached the scene late and in coarse steps. That client sends one WM_COPYDATA
// (dwData 1008, a fixed header and the command as JSON) to the engine's "WPEEventWindow"; this
// mode sends the same message, prepared by the caller, to the event window of exactly the
// process that owns the scene window <title>. Packets on stdin: 'A', uint32 length, payload.
// One reply byte each: 'k' delivered and accepted (the engine returned 0, as the client's exit
// code shows), 'r' delivered but refused, 'w' the scene window is not there yet, 'f' failed.
// The engine takes the message between two of its frames (measured: 66 ms at its 15 fps cap,
// the same wait its own control client has), so each reply arrives about one engine frame later.
static HWND engineEventWindow(const std::wstring &title, const wchar_t *first, const wchar_t *second) {
    HWND scene = FindWindowW(L"WPEOverlappedWallpaper", title.c_str());
    if (!scene || !engineWindow(scene, first, second))
        return nullptr;
    struct Search {
        DWORD pid;
        HWND found;
    } search{0, nullptr};
    GetWindowThreadProcessId(scene, &search.pid);
    EnumWindows(
        [](HWND window, LPARAM data) -> BOOL {
            auto *s = reinterpret_cast<Search *>(data);
            wchar_t name[64];
            DWORD pid = 0;
            if (!GetClassNameW(window, name, 64) || wcscmp(name, L"WPEEventWindow"))
                return TRUE;
            GetWindowThreadProcessId(window, &pid);
            if (pid != s->pid)
                return TRUE;
            s->found = window;
            return FALSE;
        },
        reinterpret_cast<LPARAM>(&search));
    return search.found;
}
static int controlChannel(int argc, wchar_t **argv) {
    if (argc != 5)
        return 2;
    std::wstring title = argv[2];
    if (!validSceneTitle(title))
        return 2;
    HWND target = nullptr;
    std::vector<unsigned char> payload;
    for (;;) {
        unsigned char tag = 0;
        uint32_t length = 0;
        if (std::fread(&tag, 1, 1, stdin) != 1)
            return 0;
        if (tag != 'A' || std::fread(&length, 4, 1, stdin) != 1 || length < 17 || length > 65536)
            return 2;
        payload.resize(length);
        if (std::fread(payload.data(), 1, length, stdin) != length)
            return 2;
        if (!target || !IsWindow(target))
            target = engineEventWindow(title, argv[3], argv[4]);
        char reply = 'w';
        if (target) {
            COPYDATASTRUCT data{1008, length, payload.data()};
            DWORD_PTR result = 1;
            if (!SendMessageTimeoutW(target, WM_COPYDATA, 0, reinterpret_cast<LPARAM>(&data),
                                     SMTO_ABORTIFHUNG | SMTO_BLOCK, 1000, &result)) {
                reply = 'f';
                target = nullptr;
            } else
                reply = result == 0 ? 'k' : 'r';
        }
        if (std::fwrite(&reply, 1, 1, stdout) != 1 || std::fflush(stdout))
            return 0;
    }
}
int wmain(int argc, wchar_t **argv) {
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    if (argc >= 2 && !wcscmp(argv[1], L"--control"))
        return controlChannel(argc, argv);
    if (argc == 3 && !wcscmp(argv[1], L"--own-runtime")) {
        wchar_t self[32768];
        GetModuleFileNameW(nullptr, self, 32768);
        std::wstring base = self;
        for (int i = 0; i < 3; ++i)
            base = base.substr(0, base.find_last_of(L"\\/"));
        if (_wcsicmp((base + L"\\Windows\\wallpaper-engine\\wallpaper64.exe").c_str(), argv[2]))
            return 2;
        return ownRuntime(argv[2]);
    }
    try {
        return capture(argc, argv);
    } catch (const std::exception &e) {
        std::fprintf(stderr, "%s\n", e.what());
        return 1;
    }
}
