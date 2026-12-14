#pragma once
// 新帧到达通知。
// Free-threaded WinRT frame notifications replace 1 ms polling. An auto-reset
// event coalesces notifications while the page is busy. Only the capture thread
// drains the frame pool and touches the GPU. The callback owns its event.
using ArrivalHandler =
    ABI::Windows::Foundation::ITypedEventHandler<Capture::Direct3D11CaptureFramePool *, IInspectable *>;
struct FrameSignal final : ArrivalHandler {
    LONG refs = 1;
    HANDLE ready = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    ~FrameSignal() {
        if (ready)
            CloseHandle(ready);
    }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID id, void **out) override {
        if (!out)
            return E_POINTER;
        *out = nullptr;
        if (id != __uuidof(IUnknown) && id != __uuidof(ArrivalHandler) && id != __uuidof(IAgileObject))
            return E_NOINTERFACE;
        *out = static_cast<ArrivalHandler *>(this);
        AddRef();
        return S_OK;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return InterlockedIncrement(&refs); }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG n = InterlockedDecrement(&refs);
        if (!n)
            delete this;
        return n;
    }
    HRESULT STDMETHODCALLTYPE Invoke(Capture::IDirect3D11CaptureFramePool *, IInspectable *) override {
        SetEvent(ready);
        return S_OK;
    }
};
struct FrameArrival {
    Capture::IDirect3D11CaptureFramePool *pool;
    ComPtr<FrameSignal> signal;
    EventRegistrationToken token{};
    bool listening;
    explicit FrameArrival(Capture::IDirect3D11CaptureFramePool *p) : pool(p) {
        signal.Attach(new FrameSignal);
        listening = signal->ready && SUCCEEDED(pool->add_FrameArrived(signal.Get(), &token));
    }
    ~FrameArrival() {
        if (listening)
            pool->remove_FrameArrived(token);
    }
};
// Fallback for a frame pool without notifications. A plain Sleep(1..3) waits a whole 15.6 ms scheduler tick, which used
// to add that much to every frame. A high-resolution timer does not change the system tick.
struct ShortWait {
    HANDLE timer = CreateWaitableTimerExW(nullptr, nullptr, 0x00000002 /*CREATE_WAITABLE_TIMER_HIGH_RESOLUTION*/,
                                          TIMER_ALL_ACCESS);
    ~ShortWait() {
        if (timer)
            CloseHandle(timer);
    }
    void operator()() {
        LARGE_INTEGER due;
        due.QuadPart = -10000;
        if (timer && SetWaitableTimer(timer, &due, 0, nullptr, nullptr, FALSE))
            WaitForSingleObject(timer, 20);
        else
            Sleep(1);
    }
};
