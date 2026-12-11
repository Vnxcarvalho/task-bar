; Ganchos do instalador NSIS (bundle.windows.nsis.installerHooks no tauri.conf.json).

; Antes de desinstalar: devolve a barra de tarefas do Windows. Sem isso o desinstalador
; mata o taskdock (e o processo vigia) a forca e a barra fica escondida, em "ocultar
; automaticamente". Nas atualizacoes ($UpdateMode = 1) o app ja se fechou sozinho e o
; "abrir com o Windows" tem que continuar, entao nao faz nada.
!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    nsExec::Exec '"$INSTDIR\${MAINBINARYNAME}.exe" --uninstall'
    Pop $0
  ${EndIf}
!macroend

; ---------------------------------------------------------------------------
; Migracao do taskdock (nome antigo do Dockia)
; ---------------------------------------------------------------------------
; O app se chamava taskdock. Como o instalador identifica o app pelo nome, sem isto o Dockia
; ficaria instalado ao lado do taskdock antigo (e os dois abririam com o Windows). Antes de
; copiar os arquivos: fecha o taskdock, roda o desinstalador dele em silencio (ele devolve a
; barra do Windows; os dados ficam, porque o identificador dev.taskdock.app nao mudou) e, se
; o taskdock abria com o Windows, o Dockia passa a abrir.
Var OldTaskdockDir
Var OldTaskdockRun
Var OldTaskdockTmp

!macro NSIS_HOOK_PREINSTALL
  ReadRegStr $OldTaskdockDir HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\taskdock" "InstallLocation"
  ${If} $OldTaskdockDir != ""
    ; O Tauri grava o caminho entre aspas.
    StrCpy $OldTaskdockTmp $OldTaskdockDir 1
    ${If} $OldTaskdockTmp == '"'
      StrCpy $OldTaskdockDir $OldTaskdockDir "" 1
      StrCpy $OldTaskdockDir $OldTaskdockDir -1
    ${EndIf}
    ReadRegStr $OldTaskdockRun HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "taskdock"
    nsExec::Exec 'taskkill /F /T /IM taskdock.exe'
    Pop $OldTaskdockTmp
    ${If} ${FileExists} "$OldTaskdockDir\uninstall.exe"
      ; _?= roda o desinstalador no lugar e espera ele terminar (sem copiar para o TEMP).
      ExecWait '"$OldTaskdockDir\uninstall.exe" /S _?=$OldTaskdockDir'
      Delete "$OldTaskdockDir\uninstall.exe"
      RMDir "$OldTaskdockDir"
    ${EndIf}
    ; Garante que a entrada antiga sumiu, mesmo se o desinstalador falhou.
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\taskdock"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "taskdock"
    ${If} $OldTaskdockRun != ""
      WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}" '"$INSTDIR\${MAINBINARYNAME}.exe"'
    ${EndIf}
  ${EndIf}
!macroend
