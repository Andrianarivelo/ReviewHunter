; ============================================================================================
;  ReviewHunter-Setup.exe  (Inno Setup 6 script, compiled by installer\windows\build_setup.py)
;
;  One file that installs everything on a Windows computer with no Python and no internet:
;    1. copies the app and a complete private Python (all dependencies inside) to the user's
;       program folder (no administrator rights),
;    2. runs the app's own installer in "bundled runtime" mode
;       (installer\reviewhunter_installer.py --bundled-runtime): start test, shortcuts, browser
;       launcher, add-on shortcuts, optional Word add-in,
;    3. offers to start ReviewHunter and to add the connector to the default browser.
;
;  The library (%USERPROFILE%\ReviewHunter: database, PDFs, settings) is never touched,
;  neither by the setup nor by the uninstaller.
;
;  Do not compile this file by hand: build_setup.py prepares the files and passes the values below.
;      ISCC /DAppVersion=2.13.0 /DStageDir=...\stage /DOutputDir=...\dist /DIconFile=... /DSmallImage=...
; ============================================================================================

; ------------------------------------------------------------------ parameters
#define AppName "ReviewHunter"
#define AppUrl "https://github.com/Andrianarivelo/ReviewHunter"
; Never change AppId: Windows uses it to recognise an upgrade of the same program.
#define AppId "{{6E0B7A52-3C1D-4F7E-9A45-52D1C8E0B9F3}"
#define OutputName "ReviewHunter-Setup"
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef StageDir
  #error StageDir is not defined: run installer\windows\build_setup.py instead of compiling this file directly
#endif
#ifndef OutputDir
  #define OutputDir "."
#endif
; ------------------------------------------------------------------

[Setup]
AppId={#AppId}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppName}
AppPublisherURL={#AppUrl}
AppSupportURL={#AppUrl}/issues
AppUpdatesURL={#AppUrl}/releases
VersionInfoVersion={#AppVersion}
VersionInfoDescription={#AppName} Setup
; Per-user install, same folder as the older installer: an existing install is upgraded in place.
PrivilegesRequired=lowest
DefaultDirName={localappdata}\Programs\{#AppName}
UsePreviousAppDir=yes
; As few pages as possible: welcome, options, progress, finish. (/DIR="..." still chooses another folder.)
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
DisableWelcomePage=no
WizardStyle=modern
#ifdef IconFile
SetupIconFile={#IconFile}
#endif
#ifdef SmallImage
WizardSmallImageFile={#SmallImage}
#endif
UninstallDisplayName={#AppName}
UninstallDisplayIcon={app}\installer\reviewhunter.ico
OutputDir={#OutputDir}
OutputBaseFilename={#OutputName}
Compression=lzma2/max
SolidCompression=yes
LZMAUseSeparateProcess=yes
ArchitecturesAllowed=x64compatible
MinVersion=10.0
; The running app is stopped by stop_app.ps1 (it knows the app's ports), not by the Restart Manager.
CloseApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "french"; MessagesFile: "compiler:Languages\French.isl"

[CustomMessages]
english.TaskDesktop=Create a shortcut on the Desktop
french.TaskDesktop=Créer un raccourci sur le Bureau
english.TaskWord=Set up the Word citation add-in (Windows asks once to trust a local certificate: answer Yes)
french.TaskWord=Installer le complément de citation pour Word (Windows demande une fois de faire confiance à un certificat local : répondre Oui)
english.Finishing=Finishing: testing that ReviewHunter starts and creating the shortcuts (about 30 seconds)...
french.Finishing=Finalisation : test de démarrage de ReviewHunter et création des raccourcis (environ 30 secondes)...
english.Stopping=Closing the ReviewHunter that is running...
french.Stopping=Fermeture de ReviewHunter en cours d'exécution...
english.FinishFailed=The files were copied, but the last step did not finish.%n%nDetails: %1%n%nRun the setup again. If it fails again, send this file to the developers.
french.FinishFailed=Les fichiers ont été copiés, mais la dernière étape n'a pas abouti.%n%nDétails : %1%n%nRelancez l'installation. Si le problème persiste, envoyez ce fichier aux développeurs.
english.RunApp=Start ReviewHunter
french.RunApp=Démarrer ReviewHunter
english.RunConnector=Add the ReviewHunter connector to my web browser (opens the browser: one confirmation there)
french.RunConnector=Ajouter le connecteur ReviewHunter à mon navigateur (ouvre le navigateur : une confirmation à y donner)

[Tasks]
Name: "desktopicon"; Description: "{cm:TaskDesktop}"
Name: "wordaddin"; Description: "{cm:TaskWord}"; Check: WordInstalled

[InstallDelete]
; Upgrade: program folders are replaced as a whole, so files removed in a new version do not linger.
; .venv is handled by the app's installer (kept when it only holds the person's added packages).
Type: filesandordirs; Name: "{app}\doi_hunter_web"
Type: filesandordirs; Name: "{app}\doi_hunter"
Type: filesandordirs; Name: "{app}\browser_extension"
Type: filesandordirs; Name: "{app}\word_addin"
Type: filesandordirs; Name: "{app}\scripts"
Type: filesandordirs; Name: "{app}\tools"
Type: filesandordirs; Name: "{app}\installer"
Type: filesandordirs; Name: "{app}\python"

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion
Source: "stop_app.ps1"; Flags: dontcopy

[Run]
Filename: "{app}\.venv\Scripts\pythonw.exe"; Parameters: "-m doi_hunter_web.launcher"; WorkingDir: "{app}"; \
    Description: "{cm:RunApp}"; Flags: nowait postinstall skipifsilent; Check: FinishSucceeded
Filename: "{app}\.venv\Scripts\pythonw.exe"; Parameters: "-m doi_hunter_web.integrations {code:DefaultBrowser}"; WorkingDir: "{app}"; \
    Description: "{cm:RunConnector}"; Flags: nowait postinstall skipifsilent; Check: CanAddConnector

[UninstallRun]
; Stops the app and removes what lives outside the folder: shortcuts, browser launcher, reviewhunter:// links.
Filename: "{app}\.venv\Scripts\python.exe"; \
    Parameters: """{app}\installer\reviewhunter_installer.py"" --uninstall --cli --yes --target ""{app}"""; \
    WorkingDir: "{app}"; Flags: runhidden; RunOnceId: "ReviewHunterUnregister"

[UninstallDelete]
; The program folder holds nothing personal (the library is in %USERPROFILE%\ReviewHunter).
Type: filesandordirs; Name: "{app}"

[Code]
var
  FinishOk: Boolean;   { True when the app's own installer finished (start test passed, shortcuts written) }

{ The Word task is only offered when Word is installed. }
function WordInstalled: Boolean;
begin
  Result := RegKeyExists(HKEY_CLASSES_ROOT, 'Word.Application');
end;

function FinishSucceeded: Boolean;
begin
  Result := FinishOk;
end;

{ Same places as find_browser() in doi_hunter_web\integrations.py. }
function BrowserInstalled(Name: String): Boolean;
var
  Rel: String;
begin
  if Name = 'chrome' then Rel := 'Google\Chrome\Application\chrome.exe'
  else if Name = 'edge' then Rel := 'Microsoft\Edge\Application\msedge.exe'
  else if Name = 'brave' then Rel := 'BraveSoftware\Brave-Browser\Application\brave.exe'
  else Rel := 'Mozilla Firefox\firefox.exe';
  Result := FileExists(ExpandConstant('{commonpf64}\') + Rel) or FileExists(ExpandConstant('{commonpf32}\') + Rel)
            or FileExists(ExpandConstant('{localappdata}\') + Rel);
end;

{ Name understood by "python -m doi_hunter_web.integrations": the person's default browser when the
  connector supports it, otherwise the first supported browser found. Empty when there is none. }
function DefaultBrowser(Param: String): String;
var
  ProgId: String;
begin
  Result := '';
  if RegQueryStringValue(HKEY_CURRENT_USER,
       'Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice', 'ProgId', ProgId) then
  begin
    ProgId := Lowercase(ProgId);
    if Pos('chrome', ProgId) = 1 then Result := 'chrome'
    else if Pos('firefox', ProgId) = 1 then Result := 'firefox'
    else if Pos('brave', ProgId) = 1 then Result := 'brave'
    else if Pos('msedge', ProgId) = 1 then Result := 'edge';
  end;
  if (Result <> '') and BrowserInstalled(Result) then exit;
  if BrowserInstalled('chrome') then Result := 'chrome'
  else if BrowserInstalled('edge') then Result := 'edge'
  else if BrowserInstalled('firefox') then Result := 'firefox'
  else if BrowserInstalled('brave') then Result := 'brave'
  else Result := '';
end;

{ The connector entry of the last page is shown only when the install succeeded and a browser exists. }
function CanAddConnector: Boolean;
begin
  Result := FinishOk and (DefaultBrowser('') <> '');
end;

{ Before any file is copied: stop a ReviewHunter that runs from this folder (upgrade or repair). }
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  Result := '';
  if DirExists(ExpandConstant('{app}\doi_hunter_web')) then
  begin
    WizardForm.PreparingLabel.Caption := CustomMessage('Stopping');
    ExtractTemporaryFile('stop_app.ps1');
    Exec('powershell.exe',
         '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ExpandConstant('{tmp}\stop_app.ps1') +
         '" -App "' + ExpandConstant('{app}') + '"',
         '', SW_HIDE, ewWaitUntilTerminated, Code);
  end;
end;

{ After the files are copied: the app's own installer does the rest with the bundled Python. }
procedure CurStepChanged(CurStep: TSetupStep);
var
  Code: Integer;
  Params, LogFile: String;
begin
  if CurStep <> ssPostInstall then
    exit;
  WizardForm.StatusLabel.Caption := CustomMessage('Finishing');
  WizardForm.FilenameLabel.Caption := '';
  WizardForm.ProgressGauge.Style := npbstMarquee;
  Params := '"' + ExpandConstant('{app}\installer\reviewhunter_installer.py') + '" --bundled-runtime --no-launch' +
            ' --target "' + ExpandConstant('{app}') + '"';
  if not WizardIsTaskSelected('desktopicon') then
    Params := Params + ' --no-desktop-shortcut';
  if WizardIsTaskSelected('wordaddin') then
    Params := Params + ' --word-addin';
  FinishOk := Exec(ExpandConstant('{app}\python\python.exe'), Params, ExpandConstant('{app}'),
                   SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0);
  WizardForm.ProgressGauge.Style := npbstNormal;
  if not FinishOk then
  begin
    LogFile := ExpandConstant('{%TEMP}\reviewhunter-install.log');
    SuppressibleMsgBox(FmtMessage(CustomMessage('FinishFailed'), [LogFile]), mbError, MB_OK, IDOK);
  end;
end;
