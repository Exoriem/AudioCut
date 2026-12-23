# AudioCut

Szybkie narzędzie do wycinania fragmentów audio na Windows (Electron + ffmpeg).

## Uruchomienie
- Gotowa aplikacja: [najnowsze wydanie](https://github.com/Exoriem/AudioCut/releases/latest) (rozpakuj .zip i uruchom `AudioCut.exe`)
- Zbudowana aplikacja: `dist\AudioCut-win32-x64\AudioCut.exe`
- Z kodu: `npm install`, potem `npm start`
- Zbudowanie .exe: `npm run build` (wynik w `dist\AudioCut-win32-x64`)

## Struktura
- `main.js` – proces główny Electrona: okno, dialogi, uruchamianie ffmpeg, eksport
- `graph.js` – budowanie grafu filtrów ffmpeg (cięcia + efekty)
- `renderer.js`, `index.html`, `style.css` – interfejs, oś czasu, odtwarzanie (Web Audio)
- `i18n.js` – tłumaczenia interfejsu (PL / EN)
- `test/serve.js` + `test/mock.js` – podgląd interfejsu w przeglądarce bez Electrona
  (`node test/serve.js` → http://localhost:5178, wymaga pliku `test/test.mp3`)

Do eksportu i podglądu efektów potrzebny jest ffmpeg (szukany w PATH, w folderze WinGet
i obok aplikacji — można po prostu wrzucić `ffmpeg.exe` do `dist\AudioCut-win32-x64\resources\`).

## Obsługa
- Przeciągnij plik (audio lub wideo) do okna albo kliknij **Otwórz**
- Przeciągnij myszą po fali, żeby zaznaczyć → **Delete** usuwa, **K** zostawia tylko zaznaczenie, **R** przywraca
- Usunięte fragmenty są czerwone i przekreślone; przy odtwarzaniu są pomijane
- Kółko myszy = zoom, Shift + kółko = przewijanie, dwuklik = zaznacz cały fragment między cięciami
- **Usuń ciszę…** automatycznie wycina ciche miejsca (w całym pliku albo w zaznaczeniu)
- Panel efektów: prędkość, pitch (z zachowaniem formantów), głośność, bas/soprany, fade in/out,
  normalizacja, redukcja szumu, filtr 80 Hz, kompresor, limiter, mono, odwrócenie
- **Renderuj podgląd** — odsłuch wyniku z efektami przed zapisem
- Eksport: MP3 / WAV / FLAC / M4A / OGG / Opus, opcjonalnie każdy fragment jako osobny plik

- **⚙ Ustawienia** (Ctrl+,): język (polski / English), kolor fali, krok kursora, pamiętanie efektów,
  domyślny folder i dopisek nazwy przy eksporcie, link do profilu twórcy

Pełna lista skrótów: przycisk **⌨ Skróty** w aplikacji.
