# Typenook

Typenook ist ein LaTeX-Editor für den eigenen Rechner. Er läuft unter Windows und auf dem Mac, unter Windows ohne Installation, Adminrechte und Registry-Einträge, und arbeitet direkt auf deinen Ordnern. TeX ist dabei. Typenook verbindet sich nicht mit dem Internet.

- Schreiben mit Vorschau als PDF, Gliederung, Suche und Rechtschreibprüfung
- Versionsverlauf, verschlüsseltes Backup, Kommentare, Änderungsvorschläge und eigene Vorlagen
- Andere Programme wie Zotero oder Claude Code dürfen dieselben Dateien gleichzeitig ändern
- Import von Projekten aus Overleaf-ZIP-Dateien und aus TeXnicCenter

## Auf Windows einrichten

Du brauchst Windows 10 oder 11 mit 64 Bit, rund 1,5 GB freien Platz und Edge, Chrome oder Firefox.

1. Unter [Releases](https://github.com/Ben29030/typenook/releases/latest) die Datei `Typenook-VERSION-Windows.zip` laden. Die anderen Dateien brauchst du nicht zum Benutzen.
2. Prüfsumme vergleichen. Dazu die PowerShell im Ordner des ZIP öffnen und das Ergebnis mit dem Wert im Release vergleichen:

   ```powershell
   Get-FileHash .\Typenook-*-Windows.zip
   ```

3. Rechtsklick auf das ZIP, „Alle extrahieren“. Am besten unter „Downloads“ oder „Dokumente“, nicht in OneDrive. Das dauert einige Minuten.
4. `Typenook starten.cmd` doppelklicken. Der Browser öffnet sich unter `http://typenook.localhost:47810`. Das schwarze Fenster muss offen bleiben.
5. Beim ersten Mal richtet sich TeX ein. Das kann einige Minuten dauern, danach braucht das Kompilieren nur Sekunden.

Warnt Windows beim Start, fahre nur fort, wenn die Prüfsumme stimmt. Verbietet deine Firma den Start, frage die IT und umgehe die Sperre nicht.

**Projekte** liegen in deinem Nutzerordner unter `Ultraleaf\Projekte`, je Projekt ein Ordner. Der Ordnername stammt aus früheren Fassungen und bleibt aus Gründen der Verträglichkeit so. Alles Weitere steht in `LIESMICH.txt` im Paket, etwa Backup, Kommentare und der Umstieg von TeXnicCenter.

**Aktualisieren:** Kleine Updates wählst du in Typenook unter „Über Typenook“ aus, ohne sie zu entpacken. Ein neues volles Paket entpackst du in einen neuen Ordner. Projekte und Einstellungen bleiben in beiden Fällen erhalten.

**Entfernen:** Den entpackten Ordner löschen. Deine Projekte bleiben unter `Ultraleaf`.

## Auf dem Mac einrichten

Du brauchst einen Mac mit Apple-Prozessor (M1 oder neuer), macOS 14.2 oder neuer und rund 1,5 GB freien Platz. Für Macs mit Intel-Prozessor gibt es kein Paket.

1. Unter [Releases](https://github.com/Ben29030/typenook/releases/latest) die Datei `Typenook-VERSION-Mac.dmg` laden.
2. Prüfsumme im Programm „Terminal“ mit dem Wert im Release vergleichen:

   ```bash
   shasum -a 256 ~/Downloads/Typenook-*-Mac.dmg
   ```

3. Die Datei doppelklicken und darin Typenook auf den Ordner „Programme“ ziehen.
4. Typenook im Ordner „Programme“ doppelklicken. macOS meldet beim ersten Mal, dass es die Datei nicht prüfen konnte, denn Typenook ist nicht bei Apple angemeldet. „Fertig“ wählen.
5. Stimmt die Prüfsumme, unter „Systemeinstellungen“, „Datenschutz & Sicherheit“ ganz unten bei Typenook „Dennoch öffnen“ wählen und mit dem Mac-Passwort bestätigen. Das ist einmal je vollem Paket nötig und gilt nur für Typenook. [Apple beschreibt den Weg hier.](https://support.apple.com/de-de/102445)
6. Beim ersten Mal richtet sich TeX ein. Das kann einige Minuten dauern, danach braucht das Kompilieren nur Sekunden.

Typenook läuft, solange sein Symbol im Dock steht. Ein Klick darauf öffnet es im Browser, Rechtsklick und „Beenden“ schließt es. Verbietet deine Firma die Freigabe, frage die IT und umgehe die Sperre nicht.

**Projekte** liegen in deinem Benutzerordner unter `Ultraleaf/Projekte`. **Aktualisieren** geht wie unter Windows, ein neues volles Paket ersetzt Typenook im Ordner „Programme“. **Entfernen:** Typenook in den Papierkorb legen, deine Projekte bleiben.

## Mit Zotero benutzen

Typenook holt Quellen direkt aus dem Zotero auf demselben Rechner, ohne Internet und ohne Anmeldung. Nötig ist Zotero ab Version 7.

1. In Zotero einmal unter „Einstellungen“, „Erweitert“ einschalten, dass andere Programme auf diesem Rechner mit Zotero kommunizieren dürfen. Zotero muss beim Abrufen laufen.
2. Im Editor „Neue Datei“, „Von Zotero“ wählen, dann die ganze Bibliothek, eine Sammlung oder eine Gruppe.
3. Im Dokument einbinden:

   ```latex
   \usepackage{biblatex}
   \addbibresource{zotero.bib}
   % … Text mit \cite{schluessel}
   \printbibliography
   ```

Der Editor schlägt die Quellen bei `\cite{` vor. Neue Quellen holt „Neu abrufen“ unten links unter „Dokument“. Hast du die Datei von Hand geändert, fragt Typenook vor dem Ersetzen nach.

Brauchst du die Kürzel der Erweiterung [Better BibTeX](https://retorque.re/zotero-better-bibtex/), exportiere die Sammlung stattdessen aus Zotero als „Better BibLaTeX“ mit „Keep updated“ in den Projektordner. Typenook bemerkt neue Fassungen von selbst.

## Mit KI-Werkzeugen arbeiten

Claude Code, Antigravity und ähnliche Werkzeuge öffnen einfach den Projektordner. Zum Kompilieren und Lesen von Kommentaren gibt es `programm\KOMPILIEREN.cmd` und `programm\KOMMENTARE.cmd`, auf dem Mac `KOMPILIEREN.command` und `KOMMENTARE.command` unter `/Applications/Typenook.app/Contents/Resources/programm`. Der fertige Absatz für die Anweisungsdatei des Werkzeugs steht in `LIESMICH.txt`.

## Sicherheit

TeX läuft mit deinen Rechten und kann deine Dateien lesen. Öffne nur Dokumente aus vertrauenswürdiger Quelle. Der Dienst nimmt nur Verbindungen vom eigenen Rechner an.

## Selbst bauen

Erprobt auf einem Mac mit Apple Silicon. Voraussetzungen: Docker, Node ab 22.18, Python ab 3.12, Git und für TeX eine vollständige Installation von TeX Live 2026 (MacTeX).

### Oberfläche bauen und auf dem Mac starten

`scripts/prepare-build` ändert Sprachdateien, deshalb entsteht das Image in einer Kopie. Docker lädt dabei viele Pakete.

```bash
cp -R . ../typenook-bau
```

```bash
(cd ../typenook-bau && ./scripts/prepare-build --ci && docker build --file server-ce/Dockerfile-base --tag typenook-base . && docker build --file server-ce/Dockerfile --build-arg OVERLEAF_BASE_TAG=typenook-base --tag typenook-oberflaeche .)
```

```bash
scripts/build-local typenook-oberflaeche
```

```bash
local/START.command
```

Danach in `local/version.json` unter `oberflaeche` den Commit eintragen, aus dem das Image gebaut ist.

### Windows-Paket bauen

1. In einen Ordner `dist/windows-programme` legen (`dist/` landet nicht im Repository):
   - `node-VERSION-win-x64.zip` von [nodejs.org](https://nodejs.org/dist/), erprobt mit 26.15.1
   - aus [TeX Live](https://mirror.ctan.org/systems/texlive/tlnet/archive/) die Archive `NAME.windows.tar.xz` für `kpathsea`, `luatex`, `luahbtex`, `latex-bin`, `latexmk`, `biber`, `texlive.infra`, `tlperl`, `pdftex`, `bibtex`, `makeindex`, `synctex` und `texcount`
2. In einen Ordner `dist/programmquellen` alle Archive aus `scripts/programmquellen.txt` legen. Die Adressen stehen dort. Sie liegen auch in `Typenook-Programmquellen.tar` beim Release.
3. Alles committen und bauen:

```bash
scripts/build-local-tex dist/programme dist/windows-programme dist/programmquellen
```

```bash
scripts/pack-local voll dist/Typenook-Windows.zip dist/programme
```

### Mac-Paket bauen

Geht nur auf einem Mac mit Apple-Prozessor und den Entwicklerwerkzeugen von Apple. In `dist/mac-programme` gehört `node-VERSION-darwin-arm64.tar.xz` von [nodejs.org](https://nodejs.org/dist/), erprobt mit 26.15.1. TeX kommt aus der Installation auf dem Mac, `dist/programmquellen` wie oben.

```bash
scripts/build-local-tex --mac dist/programme-mac dist/mac-programme dist/programmquellen
```

```bash
scripts/pack-local mac dist/Typenook-Mac.dmg dist/programme-mac
```

Neuere Fassungen der Programme brauchen angepasste Listen in `scripts/build-local-tex` und `scripts/programmquellen.txt`. Bei unbekannten Teilen bricht der Bau ab.

Wer das Paket weitergibt, legt `Typenook-Programmquellen.tar` daneben. Es entsteht so:

```bash
scripts/pack-quellen dist/Typenook-Programmquellen.tar dist/programmquellen
```

### Updates

`scripts/pack-local update` baut eine kleine Update-Datei. Typenook nimmt sie nur mit der passenden Unterschrift an. Für eine eigene Ausgabe den Schlüssel in `local/lib/update-schluessel.txt` löschen, mit `node scripts/update-schluessel.mjs` einen eigenen erzeugen und Updates mit `node scripts/update-signieren.mjs` unterschreiben.

### Tests

```bash
node --test local/test/*.test.mjs
```

Ohne TeX oder ohne das Zusatzpaket LanguageTool überspringt der Lauf einige Tests. Das fertige Paket prüft unter Windows `programm\TESTEN.cmd`, auf dem Mac `TESTEN.command` in `Typenook.app/Contents/Resources/programm`.

## Aufbau

| Ordner | Inhalt |
| --- | --- |
| `local/` | Typenook: Dienst (`lib/`), eigene Seiten (`client/`), Vorlage für das Paket (`paket/`), Tests |
| `scripts/` | Bau von Oberfläche, Paketen und Quellarchiven |
| `services/`, `libraries/`, `server-ce/`, `tools/` | Overleaf mit Erweiterungen, daraus entsteht die Oberfläche |
| `docs/`, `deploy/`, `develop/` | Dateien, die der Bau braucht oder die aus dem Original stammen |

Ein Serverbetrieb aus diesem Repository ist möglich, wird hier aber nicht beschrieben oder unterstützt.

## Herkunft und Lizenz

AGPL-3.0, siehe Datei `LICENSE`. Copyright (c) Overleaf und die Autoren von `ayakaleaf-pro` und `overleaf-cep`, für die Änderungen die Autoren von Typenook.

- Grundlage ist [`ayaka-notes/ayakaleaf-pro`](https://github.com/ayaka-notes/ayakaleaf-pro), Tag `pro-v6.3.2`, eine Erweiterung von [Overleaf Community Edition](https://github.com/overleaf/overleaf). Einzelne Module stammen aus [`yu-i-i/overleaf-cep`](https://github.com/yu-i-i/overleaf-cep).
- Geändert seit November 2026: Der Ordner `local/` ist neu und ersetzt Server und Datenbank durch einen kleinen Dienst. Neu sind auch die Module `ultra-languagetool` und `ultra-mcp-security`. Entfernt sind das Modul `learn` und die Handschrifterkennung der Symbolpalette. Name, Logos und Farben sind ersetzt, dazu kommen kleinere Änderungen an CLSI, Fußzeile und KI-Modulen.
- Typenook ist nicht mit Overleaf oder Digital Science verbunden. Overleaf ist eine Marke ihres Inhabers.
- Lizenzen mitgelieferter Bestandteile stehen in jedem Paket unter „Über Typenook“, Abschnitt „Quellcode und Lizenzen“.

## Unterstützung

Typenook ist ein privates Projekt ohne Zusage für Hilfe oder schnelle Korrekturen.
