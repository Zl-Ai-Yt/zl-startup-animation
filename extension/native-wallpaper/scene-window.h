#pragma once
// 原引擎窗口和子进程生命周期。
static HANDLE start(const std::wstring &exe, const std::wstring &args) {
    STARTUPINFOW si{sizeof(si)};
    PROCESS_INFORMATION pi{};
    std::wstring line = L"\"" + exe + L"\" " + args;
    std::wstring dir = exe.substr(0, exe.find_last_of(L"\\/"));
    if (!CreateProcessW(exe.c_str(), line.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, dir.c_str(), &si,
                        &pi))
        throw std::runtime_error("could not launch the original engine");
    CloseHandle(pi.hThread);
    return pi.hProcess;
}
static void control(const std::wstring &exe, const std::wstring &args) {
    HANDLE p = start(exe, L"-control " + args);
    DWORD waited = WaitForSingleObject(p, 8000);
    CloseHandle(p);
    if (waited != WAIT_OBJECT_0)
        throw std::runtime_error("engine control timed out");
}
static bool runningEngine(const wchar_t *a, const wchar_t *b) {
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE)
        throw std::runtime_error("engine discovery failed");
    PROCESSENTRY32W p{sizeof(p)};
    bool found = false;
    for (BOOL more = Process32FirstW(snap, &p); more && !found; more = Process32NextW(snap, &p)) {
        if (_wcsicmp(p.szExeFile, L"wallpaper64.exe") && _wcsicmp(p.szExeFile, L"wallpaper32.exe"))
            continue;
        HANDLE proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, p.th32ProcessID);
        if (!proc)
            continue;
        wchar_t path[32768];
        DWORD len = 32768;
        const std::wstring alt =
            std::wstring(b).substr(0, std::wstring(b).find_last_of(L"\\/") + 1) + L"wallpaper32.exe";
        found = QueryFullProcessImageNameW(proc, 0, path, &len) &&
                (!_wcsicmp(path, a) || !_wcsicmp(path, b) || !_wcsicmp(path, alt.c_str()));
        CloseHandle(proc);
    }
    CloseHandle(snap);
    return found;
}
// The guard owns only a cold-started private copy. Existing Steam engine processes
// never enter this job. Its clients' event disappears even on an unexpected exit.
static std::wstring ownerKey(const std::wstring &path) {
    uint64_t h = 1469598103934665603ULL;
    for (auto c : path) {
        h ^= towlower(c);
        h *= 1099511628211ULL;
    }
    return L"Local\\ZL-Prelude-Windows-WE-" + std::to_wstring(h);
}
static int ownRuntime(const std::wstring &exe) {
    const std::wstring dir = exe.substr(0, exe.find_last_of(L"\\/")), key = ownerKey(exe) + L"-clients";
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    if (!job)
        return 1;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
        CloseHandle(job);
        return 1;
    }
    STARTUPINFOW si{sizeof(si)};
    PROCESS_INFORMATION pi{};
    std::wstring args = L"\"" + exe + L"\" -silent -nowallpapers";
    if (!CreateProcessW(exe.c_str(), args.data(), nullptr, nullptr, FALSE, CREATE_SUSPENDED | CREATE_NO_WINDOW, nullptr,
                        dir.c_str(), &si, &pi)) {
        CloseHandle(job);
        return 1;
    }
    bool attached = AssignProcessToJobObject(job, pi.hProcess);
    if (attached)
        ResumeThread(pi.hThread);
    else
        TerminateProcess(pi.hProcess, 1);
    CloseHandle(pi.hThread);
    unsigned idle = 0;
    while (attached && WaitForSingleObject(pi.hProcess, 250) == WAIT_TIMEOUT && idle < 16) {
        HANDLE clients = OpenEventW(SYNCHRONIZE, FALSE, key.c_str());
        if (clients) {
            CloseHandle(clients);
            idle = 0;
        } else
            ++idle;
    }
    CloseHandle(job);
    CloseHandle(pi.hProcess);
    return attached ? 0 : 1;
}
// Wallpaper Engine 2.8 clamps a negative -x to zero before showing its window.
// Give the engine positive coordinates beyond the entire virtual desktop from
// the outset, including when the primary monitor has screens to its left/above.
static POINT captureWindowPosition() {
    const int width = GetSystemMetrics(SM_CXVIRTUALSCREEN), height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
    if (width <= 0 || height <= 0)
        throw std::runtime_error("virtual desktop bounds unavailable");
    const LONG right = GetSystemMetrics(SM_XVIRTUALSCREEN) + width;
    const LONG bottom = GetSystemMetrics(SM_YVIRTUALSCREEN) + height;
    return {std::max<LONG>(0, right) + 128, std::max<LONG>(0, bottom) + 128};
}
static bool directProjectPath(const std::wstring &dir) {
    return dir.length() + std::wstring_view(L"\\project.json").size() < MAX_PATH && dir.size() >= 3 && dir[1] == L':' &&
           dir[2] == L'\\' && std::all_of(dir.begin(), dir.end(), [](wchar_t c) { return c >= 32 && c <= 126; });
}
struct SceneWindow {
    std::wstring exe, installedPath, title, drive, device, openCommand;
    bool opened = false, cold = false;
    HANDLE client = nullptr;
    std::wstring projectPath(const wchar_t *dir) {
        if (directProjectPath(dir))
            return std::wstring(dir) + L"\\project.json";
        // Older engine loaders need a short ASCII name for these paths.
        device = L"\\??\\" + std::wstring(dir);
        HANDLE lock = CreateMutexW(nullptr, FALSE, L"Local\\ZL-Prelude-Windows-Wallpaper-Drive-Allocator");
        if (!lock)
            throw std::runtime_error("drive allocator");
        DWORD wait = WaitForSingleObject(lock, 5000);
        if (wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED) {
            wchar_t buf[2048];
            for (wchar_t c = L'Z'; c >= L'D'; --c) {
                std::wstring letter(1, c);
                letter += L":";
                if (!QueryDosDeviceW(letter.c_str(), buf, 2048) && GetLastError() == ERROR_FILE_NOT_FOUND &&
                    DefineDosDeviceW(DDD_RAW_TARGET_PATH | DDD_NO_BROADCAST_SYSTEM, letter.c_str(), device.c_str())) {
                    drive = letter;
                    break;
                }
            }
            ReleaseMutex(lock);
        }
        CloseHandle(lock);
        if (drive.empty())
            throw std::runtime_error("no free local drive alias");
        return drive + L"\\project.json";
    }
    void open(const wchar_t *copied, const wchar_t *installed, const wchar_t *dir, const std::wstring &name, DWORD w,
              DWORD h) {
        exe = copied;
        installedPath = installed;
        title = name;
        const auto project = projectPath(dir);
        // A shared engine belongs to the user. Only address this uniquely named window.
        const auto key = ownerKey(exe);
        client = CreateEventW(nullptr, TRUE, FALSE, (key + L"-clients").c_str());
        HANDLE startup = CreateMutexW(nullptr, FALSE, (key + L"-starting").c_str());
        if (!client || !startup)
            throw std::runtime_error("engine ownership");
        DWORD wait = WaitForSingleObject(startup, 10000);
        if (wait != WAIT_OBJECT_0 && wait != WAIT_ABANDONED) {
            CloseHandle(startup);
            throw std::runtime_error("engine start lock");
        }
        try {
            if (!runningEngine(copied, installed)) {
                cold = true;
                wchar_t self[32768];
                GetModuleFileNameW(nullptr, self, 32768);
                HANDLE guard = start(self, L"--own-runtime \"" + exe + L"\"");
                CloseHandle(guard);
                for (int i = 0; i < 80 && !runningEngine(copied, installed); ++i)
                    Sleep(100);
                if (!runningEngine(copied, installed))
                    throw std::runtime_error("WALLPAPER_ENGINE_NOT_RUNNING");
                Sleep(650);
            }
        } catch (...) {
            ReleaseMutex(startup);
            CloseHandle(startup);
            throw;
        }
        ReleaseMutex(startup);
        CloseHandle(startup);
        const POINT position = captureWindowPosition();
        opened = true;
        openCommand = L"openWallpaper -file \"" + project + L"\" -playInWindow " + name + L" -width " +
                      std::to_wstring(w) + L" -height " + std::to_wstring(h) + L" -x " + std::to_wstring(position.x) +
                      L" -y " + std::to_wstring(position.y) + L" -borderless";
        control(exe, openCommand);
    }
    ~SceneWindow() {
        if (opened) {
            try {
                if (runningEngine(exe.c_str(), installedPath.c_str()))
                    control(exe, L"closeWallpaper -location " + title);
            } catch (...) {
            }
        }
        if (!drive.empty())
            DefineDosDeviceW(DDD_REMOVE_DEFINITION | DDD_EXACT_MATCH_ON_REMOVE | DDD_RAW_TARGET_PATH |
                                 DDD_NO_BROADCAST_SYSTEM,
                             drive.c_str(), device.c_str());
        if (client)
            CloseHandle(client);
    }
};
