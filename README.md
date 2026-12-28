# AudioCut

A fast audio cutter for Windows. Use it to remove mistakes and silence from a recording, shorten a song, take the sound out of a video, record your voice over other tracks and save the result in the format you need.

You always see the whole sound as a waveform. Cuts never touch the original file.

## Download and run

1. Download `AudioCut-…-win-x64.zip` from the [latest release](https://github.com/Exoriem/AudioCut/releases/latest).
2. Unpack it anywhere and run `AudioCut.exe`.
3. Install FFmpeg, a free tool that AudioCut uses for export, effect previews and less common formats:

```powershell
winget install Gyan.FFmpeg
```

You can also put `ffmpeg.exe` in the `resources` folder next to `AudioCut.exe`. The status bar shows whether it was found.

Requires 64-bit Windows 10 or 11. The program is not digitally signed, so Windows may show a warning on the first start. Choose **More info → Run anyway**.

## First steps

1. **Open a file**: drag audio or video onto the window or click **Open**.
2. **Select a part** by dragging the mouse over the waveform.
3. **Cut**: **Delete** removes the selection, **K** keeps only the selection and **R** brings removed parts back. Removed parts turn red and are skipped during playback.
4. **Listen** with **Space**. If you use effects, **Render preview** (**P**) plays the exact result.
5. **Export…** saves the result as MP3, WAV, FLAC, M4A, OGG or Opus. Each part can also become a separate file.

The mouse wheel zooms, **Shift + wheel** scrolls and a double-click selects everything between two cuts. The **Shortcuts** button shows the full list.

## Features

- **Remove silence…** finds quiet parts and cuts them out, in the whole file or only in the selection
- **Effects**: speed, pitch with natural voice timbre, volume, bass and treble, fades, loudness normalization, noise reduction, rumble filter, compressor, limiter, mono and reverse
- **Tracks**: add more files as tracks (**Ctrl+I**), move, trim, split (**S**), copy and duplicate clips; every track has its own volume, balance, mute and solo
- **Recording** (**N**): records the microphone from the cursor while the other tracks play. Recordings are saved right away as WAV files in `Music\AudioCut`
- **Projects** (**Ctrl+S**): an `.audiocut` file remembers tracks, clips, cuts and effects
- **Crash recovery**: unsaved work, including an interrupted recording, can be restored at the next start
- **Settings** (**Ctrl+,**): English or Polish interface, theme, accent and waveform color, microphone, folders and file names

## Good to know

- A project does not contain the sound itself, only links to the original files, so keep them. If they were moved, AudioCut looks for them next to the project and then asks where they are.
- Effects apply to the whole mix.
- **Cut:** decides whether deleting affects one track and leaves a gap, or all tracks and removes the time everywhere.

## Build from source

Requires Node.js.

```powershell
npm install
npm start
npm run build
```

`npm start` runs the program and `npm run build` creates it in `dist\AudioCut-win32-x64`.

<details>
<summary>Files in the project</summary>

- `main.js`: window, dialogs, running FFmpeg, export and crash recovery
- `graph.js`: FFmpeg filters for cuts and effects
- `renderer.js`, `index.html`, `style.css`: interface, timeline and playback
- `tracks.js`: tracks, clips and mixing for export
- `project.js`: saving and loading projects
- `ask.js`: questions in the style of the program
- `recorder.js`, `rec-worklet.js`, `wav.js`: microphone recording and WAV files
- `i18n.js`: English and Polish texts
- `test/serve.js`, `test/mock.js`: interface preview in a browser (`node test/serve.js`, then http://localhost:5178; needs `test/test.mp3`)

</details>

---

Made by [Exoriem](https://github.com/Exoriem)
