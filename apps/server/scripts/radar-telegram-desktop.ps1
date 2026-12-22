param([switch]$ProbeOnly)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$homeDir = Join-Path $env:LOCALAPPDATA 'SnarkRoute\TechRadarTelegram'
$staging = Join-Path $homeDir 'desktop-staging'
$statusFile = Join-Path $homeDir 'desktop-export-status.json'
$uri = 'tg://privatepost?channel=2210543990&post=91412'
$python = Join-Path $homeDir 'venv\Scripts\python.exe'
$reader = Join-Path $PSScriptRoot 'radar-telegram-group.py'
$started = Get-Date
$stage = 'start'
New-Item -ItemType Directory -Path $homeDir -Force | Out-Null
function Status([string]$state,[string]$reason) {
  $obj = @{state=$state;reason=$reason;stage=$script:stage;startedAt=$started.ToUniversalTime().ToString('o');updatedAt=(Get-Date).ToUniversalTime().ToString('o')}
  $tmp = $statusFile + '.tmp'
  [IO.File]::WriteAllText($tmp,($obj|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
  if (Test-Path -LiteralPath $statusFile) { [IO.File]::Replace($tmp,$statusFile,$null) } else { [IO.File]::Move($tmp,$statusFile) }
  Write-Output "$state $reason"
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class RadarDesktop {
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO {public uint cbSize; public uint dwTime;}
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO p);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr d);
  [DllImport("user32.dll")] static extern bool GetUserObjectInformation(IntPtr h, int index, System.Text.StringBuilder text, int n, out int needed);
  public static long IdleMs(){var p=new LASTINPUTINFO();p.cbSize=(uint)Marshal.SizeOf(p);if(!GetLastInputInfo(ref p)) return -1;return unchecked((uint)Environment.TickCount-p.dwTime);}
  public static bool Unlocked(){var d=OpenInputDesktop(0,false,0x0001);if(d==IntPtr.Zero)return false;try{var name=new System.Text.StringBuilder(128);int needed;return GetUserObjectInformation(d,2,name,256,out needed)&&name.ToString().Equals("Default",StringComparison.OrdinalIgnoreCase);}finally{CloseDesktop(d);}}
}
'@
$ae = [System.Windows.Automation.AutomationElement]
$scope = [System.Windows.Automation.TreeScope]
function TelegramPids { @(Get-Process Telegram -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id) }
function Guard {
  if (-not [RadarDesktop]::Unlocked()) { throw 'DESKTOP_LOCKED' }
  if ([RadarDesktop]::IdleMs() -lt 300000) { throw 'OWNER_ACTIVE' }
  [uint32]$fgPid=0
  [void][RadarDesktop]::GetWindowThreadProcessId([RadarDesktop]::GetForegroundWindow(),[ref]$fgPid)
  if ($fgPid -notin (TelegramPids)) { throw 'TELEGRAM_NOT_FOREGROUND' }
}
function Roots {
  $pids = TelegramPids
  foreach ($pidNumber in $pids) {
    $cond = New-Object System.Windows.Automation.PropertyCondition($ae::ProcessIdProperty,[int]$pidNumber)
    foreach ($r in $ae::RootElement.FindAll($scope::Children,$cond)) { if (-not $r.Current.IsOffscreen) { $r } }
  }
}
function Elements([string]$pattern,[string]$typePattern='.*') {
  foreach($root in (Roots)){
    foreach($el in $root.FindAll($scope::Subtree,[System.Windows.Automation.Condition]::TrueCondition)){
      try {
        $c=$el.Current
        if(-not $c.IsOffscreen -and $c.IsEnabled -and $c.Name -match $pattern -and $c.ControlType.ProgrammaticName -match $typePattern){$el}
      }catch{}
    }
  }
}
function FindOne([string]$pattern,[string]$typePattern='.*',[int]$seconds=15) {
  $end=(Get-Date).AddSeconds($seconds)
  do {
    Guard
    $found=@(Elements $pattern $typePattern)
    if($found.Count -eq 1){return $found[0]}
    if($found.Count -gt 1){throw 'AMBIGUOUS_CONTROL'}
    Start-Sleep -Milliseconds 700
  }while((Get-Date) -lt $end)
  throw 'CONTROL_NOT_FOUND'
}
function Click($el) {
  Guard
  $p=$null
  if($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$p)){ $p.Invoke(); return }
  if($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern,[ref]$p)){ $p.Select(); return }
  throw 'CONTROL_NOT_INVOKABLE'
}
function WaitLabel([string]$pattern,[int]$seconds=20){
  return FindOne $pattern '.*' $seconds
}
function MainTitle {
  @(Get-Process Telegram -ErrorAction SilentlyContinue | Where-Object MainWindowHandle | Select-Object -ExpandProperty MainWindowTitle)
}
function GroupOk { return [bool]((MainTitle) -match 'Нейронично|Aironically') }
try {
  if($ProbeOnly) {
    if(-not (Test-Path -LiteralPath $python)){throw 'PYTHON_NOT_FOUND'}
    Write-Output "PROBE_OK idleMs=$([RadarDesktop]::IdleMs()) unlocked=$([RadarDesktop]::Unlocked()) telegramRunning=$([bool](TelegramPids))"
    exit 0
  }
  if ((Get-Date).Hour -ne 4) { throw 'OUTSIDE_NIGHT_WINDOW' }
  if (-not [RadarDesktop]::Unlocked()) { throw 'DESKTOP_LOCKED' }
  if ([RadarDesktop]::IdleMs() -lt 600000) { throw 'OWNER_ACTIVE' }
  if (-not (Test-Path -LiteralPath $python)) { throw 'PYTHON_NOT_FOUND' }
  if ((Test-Path -LiteralPath (Join-Path $homeDir 'config.json')) -and (Test-Path -LiteralPath (Join-Path $homeDir 'reader.session'))) {Status 'skipped' 'TELETHON_CONFIGURED';exit 0}
  $stage='open-group';Status 'running' 'OPEN_GROUP'
  Start-Process $uri
  $until=(Get-Date).AddSeconds(40)
  do {
    Start-Sleep -Seconds 2
    if(GroupOk){break}
  }while((Get-Date) -lt $until)
  if(-not (GroupOk)){throw 'GROUP_TITLE_NOT_VERIFIED'}
  Guard
  $stage='menu'
  Click (FindOne '^(Меню чата|Chat menu)$' 'Button')
  Click (FindOne '^(Экспорт истории чата|Export chat history)$')
  $stage='verify-export-dialog'
  [void](WaitLabel '^(Настройки экспорта|Настройки экспорта чата|Chat export settings|Export settings)$')
  # Exactly the single-chat export dialog; require visible media controls, and verify all are off.
  $stage='disable-media'
  $checkboxes = @(Elements '^(Фотографии|Фото|Видеозаписи|Видео|Голосовые сообщения|Видеосообщения|Стикеры|GIF|GIF-анимации|Файлы|Photos|Videos|Voice messages|Video messages|Stickers|GIFs|Files)$' 'CheckBox')
  if($checkboxes.Count -lt 5){throw 'MEDIA_CONTROLS_NOT_VERIFIED'}
  foreach($el in $checkboxes){
    Guard;$p=$null
    if(-not $el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern,[ref]$p)){throw 'CHECKBOX_STATE_UNKNOWN'}
    if($p.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On){$p.Toggle();Start-Sleep -Milliseconds 150}
    if($p.Current.ToggleState -ne [System.Windows.Automation.ToggleState]::Off){throw 'MEDIA_NOT_DISABLED'}
  }
  $stage='json-format'
  $html=@(Elements '^(HTML|HTML для просмотра|Human-readable HTML)$')
  if($html.Count -eq 1){
    Click $html[0]
    Click (FindOne '^(Машиночитаемый JSON|Machine-readable JSON|JSON)$')
    Click (FindOne '^(Сохранить|Save)$' 'Button')
  }elseif($html.Count -gt 1){throw 'AMBIGUOUS_FORMAT'}
  [void](FindOne '^(JSON|Машиночитаемый JSON|Machine-readable JSON)$')
  $stage='destination'
  $runDir=Join-Path $staging ($started.ToString('yyyyMMdd-HHmmss'))
  New-Item -ItemType Directory -Path $runDir -Force | Out-Null
  # Choose a unique private destination, never the default Downloads folder.
  $paths=@(Elements '(^([A-Za-z]:[\\/]|/)|(?:Downloads|Загрузки)[\\/]|Telegram Desktop$)' 'Hyperlink|Button|Text')
  if($paths.Count -ne 1){throw 'EXPORT_PATH_CONTROL_NOT_VERIFIED'}
  Click $paths[0]
  $edit=FindOne '^(Папка:?|Folder:?|Имя папки:?|Folder name:?)$' 'Edit'
  $p=$null
  if(-not $edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$p)){throw 'FOLDER_INPUT_NOT_VERIFIED'}
  $p.SetValue($runDir)
  Click (FindOne '^(Выбор папки|Выбрать папку|Select Folder|Открыть|Open)$' 'Button')
  [void](FindOne ([regex]::Escape((Split-Path $runDir -Leaf))))
  $stage='export'
  Click (FindOne '^(Экспортировать|Экспорт|Export)$' 'Button')
  Status 'running' 'EXPORT_STARTED'
  $deadline=(Get-Date).AddMinutes(25)
  $finished=$false
  do {
    Start-Sleep -Seconds 10
    Guard
    $done=@(Elements '^(Показать мои данные|Показать данные|Show my data|Show data|Показать в папке|Show in folder)$' 'Button|Hyperlink')
    if($done.Count -eq 1){$finished=$true;break}
  }while((Get-Date) -lt $deadline)
  if(-not $finished){throw 'EXPORT_COMPLETION_NOT_VERIFIED'}
  $stage='publish'
  $files=@(Get-ChildItem -LiteralPath $runDir -Filter 'result.json' -Recurse -File)
  if($files.Count -ne 1){throw 'EXPORT_RESULT_NOT_FOUND'}
  $env:PYTHONUTF8='1'
  & $python $reader desktop-publish $files[0].FullName
  if($LASTEXITCODE -ne 0){throw 'EXPORT_VALIDATION_FAILED'}
  # Remove only the raw, freshly created export after validated atomic publication.
  Remove-Item -LiteralPath $files[0].FullName -ErrorAction Stop
  Status 'succeeded' 'EXPORT_PUBLISHED'
  exit 0
} catch {
  $reason=$_.Exception.Message
  if($reason -notmatch '^[A-Z_]+$'){ $reason='UNEXPECTED_UI_OR_SYSTEM_ERROR' }
  Status 'failed' $reason
  exit 1
}
