@echo off
rem Fuer KI-Werkzeuge: uebersetzt den aktuellen oder angegebenen Projektordner und zeigt Fehler.
rem Siehe LIESMICH.txt. Wechselt den Ordner nicht und wartet nie auf eine Taste.
setlocal EnableExtensions DisableDelayedExpansion
"%~dp0node\node.exe" "%~dp0starter.mjs" kompilieren %*
exit /b %ERRORLEVEL%
