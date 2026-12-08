# BallBoy (볼보이)

BallBoy is a web app for tennis players who film their matches on a phone. You pick the match video in the browser, and BallBoy finds every rally from the sound of the ball, plays only the rallies, lets you fix the points by hand, and saves one point as a clip or the whole match as a rallies-only video. Everything runs in your browser: the video is never uploaded, and there is nothing to install or build.

The site is static: HTML, CSS, JavaScript modules and a self-hosted copy of ffmpeg.wasm. It is made for a computer browser with a mouse and keyboard. It has been tested in Chrome. Safari, Firefox and Edge have not been tested.

## Run it locally

You need Git, Python 3.7 or newer (or any other static file server) and Chrome. On Windows the Python command may be `py` instead of `python3`.

1. Clone the repo.

   ```
   git clone https://github.com/HYK4466/ballboy.git
   ```

2. Go into it.

   ```
   cd ballboy
   ```

3. Start a web server with `ballboy-site/` as the web root. Run this from the repo root and leave it running:

   ```
   python3 -m http.server 8765 --directory ballboy-site --bind 127.0.0.1
   ```

   `--bind 127.0.0.1` keeps the server reachable from this computer only.

4. Open one of these addresses in Chrome:

   | Address | Page |
   |---|---|
   | http://localhost:8765/app/ | The app |
   | http://localhost:8765/ | Landing page |
   | http://localhost:8765/en/ | Landing page in English (forwards to `/?lang=en`) |

   Each page starts in Korean if your browser's language is Korean, otherwise in English. The **KO / EN** buttons at the top switch it.

   Every upload or start button on the landing page links to `app/`.

5. To stop the server, press Ctrl+C in its terminal.

Things to know:

- **Serve `ballboy-site/`, not the repo root.** The site expects to be the root of its address, as it is on Netlify. For example, `en/index.html` forwards to `/?lang=en`, which only reaches the landing page when `ballboy-site/` is the root.
- **Don't open the HTML files by double-clicking.** On a `file://` page the browser blocks the app's JavaScript modules and the download of the video engine, so nothing works.
- **Other static servers work too**, as long as they serve `ballboy-site/` as the root and send `.js` files as JavaScript. For example, `npx serve ballboy-site` (it downloads the `serve` package from npm the first time; open the address it prints).
- **The video engine is local.** The app uses the single-threaded ffmpeg.wasm in `ballboy-site/vendor/ffmpeg/`. The `.wasm` file is about 32 MB. The app starts loading it when the page opens; if you pick a video before it is ready, the first step, 볼보이 준비 (Getting ready), shows the megabytes loaded. It needs no special server headers (no cross-origin isolation). The app tries unpkg.com only if the local copy fails to load.
- **No internet needed for the app.** Everything it needs comes from your local server. The one outside request is the Pretendard web font from jsDelivr; without it the page falls back to a system font.
- **Usage numbers:** the app sends nothing from `localhost`. The landing page does send rows to the project's Google Sheet, even locally. See [Usage numbers](#usage-numbers).

## Using the app

### 1. Pick a video

Open http://localhost:8765/app/ and click **🎥 내 경기 영상 고르기** (Pick my match video). Choose a match video file as it was filmed. It must have its sound, because rallies are found from the sound of the ball.

The **KO / EN** buttons at the top switch the language, and the choice is remembered. You can also add `?lang=en` or `?lang=ko` to the address.

### 2. Finding the rallies

The screen **랠리를 찾고 있어요** (Finding the rallies) shows a progress bar, the time left, and four steps:

1. 볼보이 준비 (Getting ready): the video engine loads.
2. 영상 확인 (Checking the video).
3. 공 치는 소리 찾기 (Listening for the ball): the sound is read, 10 minutes of video at a time. This is the long step.
4. 랠리 묶기 (Grouping rallies).

Stay on the page until it is done. **취소** (Cancel) stops the analysis.

### 3. Watch the rallies

- The summary above the player shows the full length, the rallies-only length, the time saved, and the number of points.
- The player plays your original file and jumps over the waiting time between points. A short note shows how much was skipped.
- The **랠리만 보기** (Rallies only) switch is on by default. Turn it off to watch the whole video; the waiting time is then labelled 대기 시간 (Waiting).
- Controls: ⏮ / ⏭ go to the previous or next point, ▶ plays and pauses (clicking the video does too), and clicking or dragging the timeline under the video seeks. ⛶ is full screen. 📤 makes a clip of the current point.
- The **찾은 포인트** (Points found) list shows every point with its start time and length. Click a point to jump to it. Points the detector is less sure about are marked 확실하지 않음 (Not sure).
- **탐지 민감도** (Sensitivity) has three levels:
  - 낮음 (Low): only clear rallies; short points may be left out.
  - 보통 (Medium): the default and recommended setting.
  - 높음 (High): misses fewer points, but may pick up other sounds.

  Changing the level is instant. The video is not read again.

### 4. Fix the points by hand

Click **✏️ 직접 편집** (Edit by hand), under the player or next to the point list's title. The page switches to edit mode:

- The **editing strip** shows the original video's timeline, zoomed in, under a fixed playhead. Points are coloured blocks and the cut-out parts are dimmed. The loudness of the sound and the detected hits are drawn across it, so you can see where the ball was hit.
- Drag the strip or turn the mouse wheel to move through the video. Ctrl + wheel (a trackpad pinch) or the − / + buttons zoom.
- Click a point to select it, then drag its ends to trim it.
- The tools under the strip act on the playhead or the selected point:
  - **여기부터** (Start here, Q): the point starts at the playhead.
  - **여기까지** (End here, W): the point ends at the playhead.
  - **자르기** (Split, S): splits the point under the playhead in two. Each half must be at least 1 second long.
  - **삭제** (Delete, the Delete or Backspace key): removes the selected point, or the one under the playhead.
  - **추가** (Add, A): in a cut-out part, adds a point of up to 5 seconds from the playhead. Trim it to fit.
  - **되돌리기** (Undo) and **다시** (Redo).
  - **단축키** (Shortcuts) lists the keys.
- A point must be at least 1 second long.
- In the point list, 🗑 deletes a point. **처음 결과로** (Reset all) goes back to the points BallBoy found; you can undo this too.
- The clock shows two times: 원본 (Original), the place in the original video, and 결과 (Result), the place in the rallies-only result.
- A saved video can only start a point on a keyframe (in phone videos, about every second). For MP4 and MOV files the app reads the video's keyframe table when you pick it, and then shows, plays and totals every point exactly as the saved video will cut it. So a start you set may move back slightly, to the keyframe at or before it.

Click **✓ 완료** (Done) to leave edit mode. Your fixes are saved for this video automatically.

### 5. Save one point as a clip

Click 📤 next to a point in the list, or 📤 under the player for the current point. The app cuts that point into a small `.mp4` without re-encoding, named like `ballboy-1208-point3.mp4`.

- **⬇️ 저장** (Save) downloads it.
- **📤 공유하기** (Share) appears only if the browser can share files with other apps.

A clip is at most 3 minutes long; for a longer point it holds the first 3 minutes. Because the cut is not re-encoded, a clip may start a second or two early.

### 6. Save the rallies-only video

Click **🎬 랠리만 모은 영상 저장** (Save a rallies-only video). The app builds one video file of all the current points, with your sensitivity setting and hand fixes, without re-encoding. It shows a preview and the file size, then **⬇️ 저장** (Save) downloads it, named like `ballboy-1208-rallies.mp4`. An MP4 gives an `.mp4` and a MOV gives a `.mov`.

- Your original video stays as it is. The new file needs about the shown size of free disk space.
- The new file leaves out the original's extra data tracks and its metadata, which can hold the place it was filmed.
- This works for MP4 and MOV files only. Some files are refused, for example other formats, unfinished recordings, files without a picture, encrypted videos, slow-motion edits, H.264 videos with "open GOP" keyframes (from some desktop encoders), and fragmented files whose fragments come before the movie header. The app then says 이 영상은 한 파일로 모아 저장할 수 없는 형식이에요 (This video's file type can't be saved as one file). You can still save points one by one as clips.

### 7. Come back later

The app keeps each analysed video's loudness curve, sensitivity, hand fixes and last position in the browser's IndexedDB. It never stores the video itself. When you pick the same file again (same name, size and modified date), the results open at once, without a new analysis. This data belongs to the browser and the site address, so another browser or another port starts fresh. To remove it, clear the site data for `localhost` in the browser settings.

**🎥 다른 영상 고르기** (Pick another video) opens another file.

### Keyboard shortcuts

Shortcuts work while the player is showing, also with the Korean keyboard on. They are off while a button or field has the focus, or while a clip or save window is open.

Watching:

| Key | Action |
|---|---|
| Space | Play / pause |
| ← | Start of this point; within 2 seconds of its start, the previous point |
| → | Next point |

Edit mode:

| Key | Action |
|---|---|
| Space | Play / pause |
| ← / → | One frame back / forward |
| Shift + ← / → | 1 second back / forward |
| ↑ / ↓ | Previous / next point (jumps to its start and selects it) |
| Q | Start here |
| W | End here |
| S | Split |
| Delete or Backspace | Delete |
| A | Add |
| + / - | Zoom the editing strip in / out |
| Cmd+Z or Ctrl+Z | Undo |
| Shift+Cmd+Z, Shift+Ctrl+Z or Ctrl+Y | Redo |

### Developer mode: `?dev`

Add `?dev` to the app's address (http://localhost:8765/app/?dev). In edit mode a **정답 파일 (JSON)** (Labels (JSON)) button then appears. It downloads your hand-checked points as `labels-<video name>.json`, the ground truth for `tools/eval/look.mjs`. On a deployed site, `?dev` also turns off the usage numbers.

## Repo layout

| Path | What it is |
|---|---|
| `ballboy-site/` | The whole site. Serve or deploy this folder as the web root. |
| `ballboy-site/index.html` | Landing page, in Korean and English |
| `ballboy-site/en/index.html` | English entry for shared links; forwards to `/?lang=en` |
| `ballboy-site/app/index.html` | The app |
| `ballboy-site/assets/` | Shared styles (`style.css`), language pick (`lang.js`), the landing page script (`ballboy.js`) and link-preview images |
| `ballboy-site/assets/app/` | The app's code (see below) |
| `ballboy-site/vendor/ffmpeg/` | Self-hosted ffmpeg.wasm (single-threaded core) |
| `backend/Code.gs` | Google Apps Script backend for the usage numbers (kept as is) |
| `tools/` | Node scripts to check the detector, the hand-fix rules and the rallies-only export |

The app's modules in `ballboy-site/assets/app/`:

| File | Job |
|---|---|
| `app.js` | The page: screens, progress, point list, sensitivity, edit mode, keys |
| `extract.js` | Video file to loudness curve (ffmpeg.wasm) |
| `detector.js` | Loudness curve to hits, rallies and points |
| `player.js` | Plays the original file and skips the waiting time |
| `editor.js` | Hand-fix rules: remove, move, split, add |
| `timeline.js` | The editing strip in edit mode |
| `clip.js` | Cuts one point into an `.mp4` |
| `stitch.js` | Builds the rallies-only video and reads the keyframe table |
| `store.js` | Remembers analysed videos (IndexedDB) |
| `metrics.js` | Usage numbers for the Google Sheet |

## Developer tools

The scripts in `tools/` need Node.js 20 or newer (`stitch-check.mjs` uses `fs.openAsBlob`, which older versions lack). There is nothing to install with npm. Run them from the repo root. Each script's header comment lists all its options.

| Script | What it does | Needs |
|---|---|---|
| `tools/detector-check.mjs` | Runs the detector on a made-up 30-minute match and prints what each sensitivity level keeps | Node only |
| `tools/editor-check.mjs` | Checks the hand-fix rules in `editor.js` | Node only |
| `tools/make-test-match.mjs` | Writes a made-up match's sound (WAV) and its true points (JSON) | Node; ffmpeg to make a video from it |
| `tools/eval/look.mjs` | Runs the detector on a real video; with labels, scores it | `ffmpeg` and `ffprobe` on your PATH |
| `tools/stitch-check.mjs` | Builds a rallies-only file from a real video and checks every frame and the sound sync | `ffmpeg` and `ffprobe`; check 4 needs macOS with `swiftc` |

Check the detector and the hand-fix rules:

```
node tools/detector-check.mjs
```

```
node tools/editor-check.mjs
```

### A test video without real footage

Keep test videos outside `ballboy-site/`, or they get deployed with the site. A `videos/` folder at the repo root works; `.gitignore` already ignores it.

```
mkdir -p videos
```

Write a 20-minute made-up match:

```
node tools/make-test-match.mjs videos/match.wav videos/truth.json 20
```

Give it a picture with ffmpeg (`d=1200` is the length in seconds; change it if you change the minutes):

```
ffmpeg -f lavfi -i "testsrc2=s=480x270:r=15:d=1200" -i videos/match.wav -map 0:v -map 1:a -c:v libx264 -preset ultrafast -crf 32 -c:a aac -shortest videos/match-20min.mp4
```

Pick `videos/match-20min.mp4` in the app, or run the detector on it and score it against the true points:

```
node tools/eval/look.mjs videos/match-20min.mp4 --labels videos/truth.json
```

`look.mjs` keeps the sound it reads in a `.cache/` folder next to the video, so the next run is instant. For real footage, label the points by hand in the app with `?dev` and pass the downloaded `labels-*.json` file with `--labels`.

Check the rallies-only export on a video. It makes one short point every 10 seconds unless you pass `--labels`, writes the result to the system's temp folder unless you pass `--out`, and skips check 4 with `--no-apple`:

```
node tools/stitch-check.mjs videos/match-20min.mp4
```

## Usage numbers

The live site records usage numbers in a Google Sheet: visits, what visitors do, and one row per analysis. The rows never include the video, its name, or anything from inside it.

- **The app** (`assets/app/metrics.js`) sends nothing when the page comes from `localhost`, `127.x`, `10.x`, `192.168.x`, `[::1]` or a `file://` address, or when the address has `?dev`. It only prints the rows to the browser console (`[ballboy] events {...}`). Running the app locally sends nothing.
- **The landing page** (`assets/ballboy.js`) has no such rule. Opening http://localhost:8765/ (or `/en/`, which forwards there) sends a `visits` row and `events` rows (scroll depth, time on page, clicks, language, demo use) to the project's live Sheet. To stop that, set `apiUrl` to `""` in `CONFIG` at the top of `ballboy-site/assets/ballboy.js`; the rows are then only printed to the console. Or open `/app/` directly.

### Using your own Sheet (optional)

You don't need this to run BallBoy.

`backend/Code.gs` is the Google Apps Script the live site uses. It is deployed as a web app (Execute as: Me, Who has access: Anyone), and the pages call it as `<web app URL>?action=insert&table=<tab>&data=<json>`. It adds one row to the tab named `<tab>` in the spreadsheet given by `SHEET_URL` at the top of the script, putting each JSON value under the column with the same name. A row is not saved if the tab doesn't exist or if the data lacks any column of that tab's header row.

To collect the numbers in a Sheet of your own:

1. Make these tabs, each with exactly this header row in row 1:

   | Tab | Header row | Sent by |
   |---|---|---|
   | `visits` | `id lang time_stamp landingUrl referer utm device` | Landing page and app |
   | `events` | `id time_stamp event detail` | Landing page and app |
   | `runs` | `id time_stamp device browser video_minutes rally_minutes rallies_found sensitivity process_seconds status error` | App |
   | `submissions` | `id lang time_stamp name email question utm consent` | Landing page signup form (no button in the current pages opens it) |

   The app's tabs and the meaning of each `event` are described at the top of `assets/app/metrics.js`, the landing page's at the top of `assets/ballboy.js`.

2. In your Sheet, open **Extensions → Apps Script**, paste in all of `backend/Code.gs`, and set `SHEET_URL` in that pasted copy to your own Sheet's link. Then **Deploy → New deployment → Web app**, with Execute as: Me and Who has access: Anyone.

3. Put its URL (ending in `/exec`) in both places: `API_URL` in `ballboy-site/assets/app/metrics.js` and `CONFIG.apiUrl` in `ballboy-site/assets/ballboy.js`. An empty string `""` in either place means console only.

If a row doesn't arrive, the console shows `[ballboy] NOT saved to the "<tab>" tab`. That message mentions a `sheet-setup.txt` file, which is not part of this repo; the header rows are the ones in the table above.

## Deploy

Optional. Drag the `ballboy-site/` folder onto Netlify Drop (https://app.netlify.com/drop), or put it on any static host as the site root (not in a subfolder, because `/en/` forwards to `/?lang=en`).

Before you deploy your own copy:

- Change or empty `API_URL` in `assets/app/metrics.js` and `CONFIG.apiUrl` in `assets/ballboy.js`. Otherwise your copy sends rows to this project's Sheet: the app from any address that isn't local, the landing page from every address.
- The link-preview images (`og:image`) in `index.html` and `en/index.html` point to `https://ball-boy.netlify.app/`. Change them to your own address.
- `app/index.html` has `<meta name="robots" content="noindex">`, which keeps the app out of search engines.

## Troubleshooting

- **Picking a video does nothing.** Check that the address starts with `http://localhost:8765/`, not `file://`. If you use another server, check that it sends `.js` files as JavaScript; the browser console says so if a module script was blocked.
- **`Address already in use` when starting the server.** Another program has port 8765. Pick another port, for example 8766, in both the command and the addresses.
- **`/` shows a list of files, or `/en/` says "File not found".** The server is serving the repo root. Start it with `--directory ballboy-site` from the repo root.
- **볼보이를 준비하지 못했어요 (Couldn't get BallBoy ready).** The video engine didn't load. The message mentions your internet connection, but locally it usually means `ballboy-site/vendor/ffmpeg/core/ffmpeg-core.wasm` wasn't reachable, for example because the wrong folder is served. This should print `200 OK`:

  ```
  curl -sI http://localhost:8765/vendor/ffmpeg/core/ffmpeg-core.wasm
  ```

- **이 영상에는 소리가 없어요 (This video has no sound).** BallBoy needs the sound track to find rallies.
- **이 영상을 열지 못했어요 (Couldn't open this video).** ffmpeg couldn't read the file or its length. Pick the original file as it was filmed.
- **영상을 읽다가 멈췄어요 (Reading the video stopped).** Reading the sound failed partway. Keep the screen on, stay on the page, and try again.
- **이 브라우저에서는 이 영상을 재생할 수 없어요 (This browser can't play this video).** The browser can't play the video's format, even though the analysis may have worked. Try Chrome.
- **The rallies-only video is refused.** See the file limits in [Save the rallies-only video](#6-save-the-rallies-only-video). Clips of single points still work.
