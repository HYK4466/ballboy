# BallBoy (볼보이)

BallBoy finds every rally in a tennis match video from the sound of the ball, plays only the rallies, and saves a rallies-only video. It runs in your browser, and your video is never uploaded.

## What you need

- Git
- Python 3.7 or newer. On Windows the command may be `py` instead of `python3`.
- Chrome on a computer
- Your match video as an MP4 or MOV file, with its sound, as it was filmed

## Run it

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

4. Open http://localhost:8765/app/ in Chrome.

5. To stop the server, press Ctrl+C in its terminal.

## Use it with your video

1. Click **🎥 내 경기 영상 고르기** (Pick my match video) and choose your video.
2. Wait while **랠리를 찾고 있어요** (Finding the rallies) shows, and stay on the page until it is done. Reading the sound is the long step.
3. Watch. The player skips the waiting time between points. Click a point in the **찾은 포인트** (Points found) list to jump to it. Space plays and pauses; → goes to the next point, and ← goes back to the start of the point (press it again for the previous one).
4. Optional: the **탐지 민감도** (Sensitivity) slider has 낮음 (Low), 보통 (Medium, the default) and 높음 (High). A change is instant; the video is not read again.
5. Optional: **✏️ 직접 편집** (Edit by hand) lets you trim, split, add and delete points. Click **✓ 완료** (Done) when you finish.
6. Save. Click **🎬 랠리만 모은 영상 저장** (Save a rallies-only video), then **⬇️ 저장** (Save). To save just one point, click 📤 next to it in the list.

If you pick the same file again later, the results open at once. They are kept in this browser; the video itself is not.

The **KO / EN** buttons at the top switch the language.

## If it doesn't work

- **Don't open the HTML files by double-clicking.** On a `file://` page the browser blocks the app's JavaScript modules, so nothing works.
- **Serve `ballboy-site/`, not the repo root.** Run the command in step 3 from the repo root, with `--directory ballboy-site`.
- **`Address already in use`:** another program has port 8765. Pick another port, for example 8766, in both the command and the address.
- **The rallies-only video is refused:** some files can't be saved as one video, but you can still save points one by one with 📤.
