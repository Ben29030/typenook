@echo off
rem Fuer KI-Werkzeuge: zeigt offene Kommentare im aktuellen oder angegebenen Projektordner.
rem Siehe LIESMICH.txt. Wechselt den Ordner nicht und wartet nie auf eine Taste.
setlocal EnableExtensions DisableDelayedExpansion
"%~dp0node\node.exe" "%~dp0starter.mjs" kommentare %*
exit /b %ERRORLEVEL%
