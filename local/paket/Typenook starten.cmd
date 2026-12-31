@echo off
rem Startet Typenook. Braucht keine Installation und keine Adminrechte.
setlocal EnableExtensions DisableDelayedExpansion
title Typenook
if not exist "%~dp0programm\starter.mjs" goto entpacken
if not exist "%~dp0programm\node\node.exe" goto fehlt
set "TYPENOOK_NEUSTART=1"

:start
"%~dp0programm\node\node.exe" "%~dp0programm\starter.mjs" start
rem 75 heisst: bitte sofort neu starten, zum Beispiel nach einem Update.
if %ERRORLEVEL% EQU 75 goto start
if errorlevel 1 pause
exit /b

:entpacken
echo Das ZIP ist noch nicht vollstaendig entpackt.
echo Bitte Rechtsklick auf das ZIP, "Alle extrahieren", und dort neu starten.
pause
exit /b 1

:fehlt
echo Es fehlt programm\node\node.exe. Wahrscheinlich hat der Virenschutz die Datei entfernt
echo oder das ZIP ist nicht vollstaendig entpackt. Bitte neu entpacken.
pause
exit /b 1
