@echo off
rem Fuehrt die automatischen Tests aus und schreibt BERICHT.txt neben diese Datei. Sendet nichts.
setlocal EnableExtensions DisableDelayedExpansion
title Typenook Tests
"%~dp0node\node.exe" "%~dp0starter.mjs" testen
pause
