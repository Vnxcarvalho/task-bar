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
