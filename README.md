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
- `tracks.js` – ścieżki i klipy oraz miks ścieżek do eksportu
- `project.js` – zapis i wczytywanie projektów
- `ask.js` – pytania (np. o zapis) w stylu programu
- `recorder.js`, `rec-worklet.js`, `wav.js` – nagrywanie z mikrofonu i zapis WAV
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

## Ścieżki i nagrywanie
- **＋ Dodaj** (Ctrl+I) albo upuszczenie kolejnych plików dokłada je jako nowe ścieżki; **＋ Ścieżka** dodaje pustą
- Każda ścieżka ma nazwę, głośność, balans, wyciszenie (M), solo (S) i wybór do nagrywania (●)
- Klip przesuwa się za pasek z nazwą, także na inną ścieżkę; końce paska przycinają, Ctrl kopiuje, Alt wyłącza przyciąganie
- **S** dzieli klip, Ctrl+C / X / V kopiuje, wycina i wkleja w miejscu kursora, Ctrl+D powiela
- **Tnij:** wybiera, czy usuwanie, przywracanie i cisza dotyczą jednej ścieżki (zostaje przerwa), czy wszystkich (czas znika z całości)
- **Nagraj** (N) nagrywa z mikrofonu od miejsca kursora i jednocześnie odtwarza pozostałe ścieżki.
  Trafia na ścieżkę z ●, na wybraną, jeśli jest dalej pusta, albo na nową
- Nagrania zapisują się na bieżąco jako WAV w `Muzyka\AudioCut` (folder można zmienić)
- Efekty działają na cały miks

## Projekty
- **Zapisz projekt** (Ctrl+S, z Shift jako nowy plik) i **Otwórz projekt** (Ctrl+Shift+O); plik `.audiocut` można też upuścić na okno
- Projekt pamięta ścieżki, klipy, cięcia i efekty. Dźwięk zostaje w oryginalnych plikach, więc trzeba je zachować;
  gdy zmienią miejsce, program szuka ich obok projektu, a potem pyta, gdzie są
- Domyślnie otwiera się systemowy folder Muzyka (do zmiany w ustawieniach)
- Przy zamykaniu i otwieraniu innego pliku program pyta o zapis, jeśli są niezapisane zmiany
- Niezapisana praca ma kopię w `%APPDATA%\AudioCut\recovery`, robioną po każdej zmianie. Po awarii AudioCut przy starcie pyta, czy ją odzyskać,
  razem z przerwanym nagraniem

- **Ustawienia** (Ctrl+,): język (polski / English), motyw i kolor akcentu, mikrofon, kolor fali, krok kursora, pamiętanie efektów,
  domyślny folder i dopisek nazwy przy eksporcie, link do profilu twórcy

Pełna lista skrótów: przycisk **Skróty** w aplikacji.
