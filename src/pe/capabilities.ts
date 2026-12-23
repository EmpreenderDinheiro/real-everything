import type { PeImport } from "./image.ts";

/**
 * Groups imports into plain areas. An import shows that code can call something, not that it does,
 * and code reached through COM or GetProcAddress leaves no import at all.
 */
interface Rule {
  name: string;
  /** Any import from these DLLs counts. */
  dlls?: RegExp;
  /** These function names count, from any DLL. */
  functions?: RegExp;
  /** Names that count only when one of each is imported: either alone is ordinary. */
  together?: readonly [RegExp, RegExp];
}

const RULES: readonly Rule[] = [
  { name: "audio capture", functions: /^(?:waveIn[A-Z]\w*|ActivateAudioInterfaceAsync|DirectSoundCapture\w*)$/ },
  { name: "audio playback", functions: /^(?:waveOut[A-Z]\w*|PlaySound[AW]?|DirectSoundCreate8?|XAudio2Create)$/ },
  { name: "keyboard and mouse monitoring", functions: /^(?:SetWindowsHookEx[AW]|RegisterRawInputDevices|GetRawInput(?:Data|Buffer)|RegisterHotKey|GetAsyncKeyState|GetKeyboardState)$/ },
  { name: "input injection", functions: /^(?:SendInput|keybd_event|mouse_event)$/ },
  { name: "clipboard", functions: /^(?:(?:Open|Get|Set|Empty)Clipboard(?:Data)?|AddClipboardFormatListener|SetClipboardViewer|Ole(?:Get|Set)Clipboard)$/ },
  // Copying bitmaps is how any window is painted; it suggests capture only beside a handle to the screen or another window.
  { name: "screen capture", functions: /^(?:PrintWindow|CreateDirect3D11DeviceFromDXGIDevice)$/, together: [/^(?:BitBlt|StretchBlt)$/, /^(?:GetDesktopWindow|GetWindowDC|CreateDC[AW])$/] },
  { name: "window inspection", functions: /^(?:EnumWindows|EnumChildWindows|GetForegroundWindow|GetWindowText(?:Length)?[AW]|SetWinEventHook)$/ },
  { name: "UI automation and accessibility", dlls: /^(?:uiautomationcore|oleacc)$/ },
  { name: "camera and media foundation", dlls: /^(?:mf|mfplat|mfreadwrite|mfcore|mfsensorgroup|avicap32)$/, functions: /^(?:MFEnumDeviceSources|MFCreateDeviceSource|capCreateCaptureWindow[AW])$/ },
  { name: "networking", dlls: /^(?:ws2_32|wsock32|winhttp|wininet|urlmon|mswsock|dnsapi|websocket|httpapi)$/ },
  { name: "registry", functions: /^Reg(?:OpenKey|CreateKey|QueryValue|QueryInfoKey|SetValue|SetKeyValue|GetValue|DeleteKey|DeleteValue|DeleteTree|EnumKey|EnumValue|NotifyChangeKeyValue|LoadKey|SaveKey|ConnectRegistry|CopyTree)\w*$/ },
  { name: "process inspection", functions: /^(?:OpenProcess|ReadProcessMemory|CreateToolhelp32Snapshot|Process32(?:First|Next)W?|(?:K32)?EnumProcess(?:es|Modules(?:Ex)?)|(?:K32)?GetModuleFileNameEx[AW]|QueryFullProcessImageName[AW]|NtQueryInformationProcess)$/ },
  { name: "remote process memory and threads", functions: /^(?:WriteProcessMemory|CreateRemoteThread(?:Ex)?|VirtualAllocEx|VirtualProtectEx|QueueUserAPC|NtMapViewOfSection)$/ },
  { name: "process launch", functions: /^(?:CreateProcess(?:AsUser|WithLogon|WithToken)?[AW]|ShellExecute(?:Ex)?[AW]|WinExec)$/ },
  { name: "windows services", functions: /^(?:OpenSCManager[AW]|CreateService[AW]|StartService(?:CtrlDispatcher)?[AW])$/ },
  { name: "devices", dlls: /^(?:setupapi|hid|winusb|bthprops\.cpl|bluetoothapis)$/ },
  { name: "cryptography", dlls: /^(?:bcrypt|bcryptprimitives|ncrypt|crypt32|wintrust|secur32)$/, functions: /^Crypt(?:AcquireContext|GenRandom|Encrypt|Decrypt|CreateHash|HashData|GenKey|DeriveKey|ImportKey)[AW]?$/ },
  { name: "stored credentials and data protection", functions: /^(?:CryptProtect(?:Data|Memory)|CryptUnprotect(?:Data|Memory)|Cred(?:Read|Write|Enumerate|Delete)[AW])$/ },
  { name: "COM and WinRT", functions: /^(?:CoCreateInstance(?:Ex)?|CoInitialize(?:Ex)?|CoGetClassObject|RoInitialize|RoActivateInstance|RoGetActivationFactory)$/ },
];

const MAX_SYMBOLS = 40;

export interface Capability {
  name: string;
  confidence: "inferred";
  /** `dll!function`, at most 40; `total` counts them all. */
  symbols: string[];
  total: number;
}

export function capabilitiesOf(imports: readonly PeImport[]): Capability[] {
  const names = imports.flatMap((row) => row.functions);
  return RULES.flatMap((rule) => {
    const paired = rule.together?.every((pattern) => names.some((name) => pattern.test(name))) ?? false;
    const symbols = new Set<string>();
    for (const { dll, functions } of imports) {
      const wholeDll = rule.dlls?.test(dll.toLowerCase().replace(/\.dll$/, "")) ?? false;
      for (const name of functions) {
        if (wholeDll || rule.functions?.test(name) || (paired && rule.together?.some((pattern) => pattern.test(name)))) symbols.add(`${dll.toLowerCase()}!${name}`);
      }
    }
    if (symbols.size === 0) return [];
    return [{ name: rule.name, confidence: "inferred" as const, symbols: [...symbols].sort().slice(0, MAX_SYMBOLS), total: symbols.size }];
  });
}
