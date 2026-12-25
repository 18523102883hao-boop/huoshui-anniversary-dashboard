"""Extract public Douyin captions and speech in an isolated Chrome context."""

import asyncio
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urljoin, urlsplit


PAGE_DOMAINS = ("douyin.com", "iesdouyin.com")
MEDIA_DOMAINS = (*PAGE_DOMAINS, "douyinvod.com", "bytevcloudvod.com")
ASSET_DOMAINS = (*MEDIA_DOMAINS, "douyinpic.com", "douyinstatic.com", "douyincdn.com",
                 "pstatp.com", "bytedance.com", "byteimg.com", "snssdk.com", "zijieapi.com",
                 "bytetos.com", "bytescm.com", "yhgfb-cn-static.com", "bytegoofy.com",
                 "bytednsdoc.com", "applogcdn.com", "ibytedapm.com")
WORK = re.compile(r"^/(?:share/)?(video|note|slides)/(\d{10,24})/?$")
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
BIN = Path("/Library/Frameworks/Python.framework/Versions/3.13/bin")
MAX_MEDIA = 110 * 1024 * 1024
MAX_ASR_SECONDS = 180
USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36"


def allowed(url, domains):
    try:
        parsed = urlsplit(url)
        host = parsed.hostname or ""
        return (parsed.scheme == "https" and parsed.port in (None, 443)
                and parsed.username is None and parsed.password is None
                and any(host == d or host.endswith("." + d) for d in domains))
    except ValueError:
        return False


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_):
        return None


OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())


def request(url, domains, cookie_header=None, *, method="GET"):
    for _ in range(6):
        if not allowed(url, domains):
            raise ValueError("domain")
        headers = {"User-Agent": USER_AGENT, "Referer": "https://www.douyin.com/"}
        if cookie_header and url in cookie_header:
            headers["Cookie"] = cookie_header[url]
        try:
            return OPENER.open(urllib.request.Request(url, headers=headers, method=method), timeout=6)
        except urllib.error.HTTPError as error:
            with error:
                location = error.headers.get("Location")
                if error.code not in (301, 302, 303, 307, 308) or not location:
                    raise
                url = urljoin(url, location)
    raise ValueError("redirect_limit")


def resolve_work(url):
    if not allowed(url, PAGE_DOMAINS):
        raise ValueError("domain")
    parsed = urlsplit(url)
    work = WORK.fullmatch(parsed.path)
    if not work and parsed.hostname == "v.douyin.com":
        with request(url, PAGE_DOMAINS, method="HEAD") as response:
            work = WORK.fullmatch(urlsplit(response.url).path)
    if not work:
        raise ValueError("work")
    return work.groups()


def media_priority(url):
    if not allowed(url, MEDIA_DOMAINS):
        return 0
    path = urlsplit(url).path.lower()
    if "media-audio-und-mp4a" in path:
        return 3
    if "media-video-" in path:  # DASH video-only tracks cannot be transcribed.
        return 0
    return 1 if any(part in path for part in (".mp4", "video/tos", "/aweme/v1/play")) else 0


def cached_model():
    hub = Path.home() / ".cache/huggingface/hub"
    for model in ("whisper-large-v3-turbo", "whisper-small-mlx"):
        for path in (hub / f"models--mlx-community--{model}" / "snapshots").glob("*"):
            if (path / "config.json").is_file() and any((path / weights).is_file()
                    for weights in ("weights.safetensors", "weights.npz")):
                return path
    return None


def transcribe(url, cookies, workdir, material, deadline):
    model = cached_model()
    if not model:
        material["reason"] = "model_not_cached"
        return
    media = workdir / "source.mp4"
    with request(url, MEDIA_DOMAINS, {url: cookies}) as response, media.open("wb") as output:
        if response.headers.get("Content-Type", "").startswith(("text/", "application/json")):
            raise ValueError("media_response")
        total = 0
        while chunk := response.read(65536):
            total += len(chunk)
            if total > MAX_MEDIA or time.monotonic() >= deadline:
                raise ValueError("media_limit")
            output.write(chunk)

    env = {**os.environ, "HF_HUB_OFFLINE": "1", "PATH": f"/opt/homebrew/bin:{os.defpath}"}
    duration = subprocess.run(
        ["/opt/homebrew/bin/ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe", "-f", "mov", "-show_entries", "format=duration",
         "-of", "csv=p=0", str(media)], capture_output=True, text=True, timeout=4,
    )
    try:
        seconds = float(duration.stdout)
        if 0 < seconds < 86400:
            material["durationSeconds"] = round(seconds, 1)
    except ValueError:
        pass
    speech_file = workdir / "speech.wav"
    subprocess.run(
        ["/opt/homebrew/bin/ffmpeg", "-v", "error", "-y", "-protocol_whitelist", "file,pipe", "-f", "mov", "-i", str(media), "-map", "0:a:0",
         "-t", str(MAX_ASR_SECONDS), "-ac", "1", "-ar", "16000", str(speech_file)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        timeout=max(1, min(12, deadline - time.monotonic())), check=True,
    )
    media.unlink()
    subprocess.run(
        [str(BIN / "mlx_whisper"), str(speech_file), "--model", str(model), "--language", "zh",
         "--initial-prompt", "以下是中文普通话口播。可能涉及健身、游泳、泳训、自由泳、换气、会籍和活水泳池。",
         "--verbose", "False", "--output-format", "json", "--output-dir", str(workdir),
         "--output-name", "speech", "--condition-on-previous-text", "False"],
        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        timeout=max(1, deadline - time.monotonic()), check=True,
    )
    result = json.loads((workdir / "speech.json").read_text())
    speech = "".join(segment["text"] for segment in result.get("segments", [])
                     if segment.get("no_speech_prob", 0) < 0.6).strip()
    if speech:
        material.update(mode="audio_asr", transcript=speech[:2600], reason="",
                        transcriptTruncated=len(speech) > 2600 or material.get("durationSeconds", 0) > MAX_ASR_SECONDS)
    else:
        material["reason"] = "no_speech"


async def browser_material(kind, item_id, material):
    from playwright.async_api import Error as PlaywrightError, async_playwright
    resolver = ", ".join(["MAP * ~NOTFOUND", *(
        f"EXCLUDE {host}" for domain in ASSET_DOMAINS for host in (domain, "*." + domain)
    )])
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            executable_path=CHROME,
            headless=os.getenv("MARKETING_TRANSCRIPT_HEADLESS", "true") != "false",
            args=["--autoplay-policy=no-user-gesture-required", "--mute-audio", "--no-proxy-server",
                  f"--host-resolver-rules={resolver}"],
        )
        context = await browser.new_context(user_agent=USER_AGENT, locale="zh-CN",
                                            service_workers="block", accept_downloads=False)
        async def route_request(route):
            domains = PAGE_DOMAINS if route.request.is_navigation_request() else ASSET_DOMAINS
            try:
                if allowed(route.request.url, domains):
                    await route.continue_()
                else:
                    await route.abort()
            except PlaywrightError:
                pass  # Navigation or browser closed while dispatching this resource.

        await context.route("**/*", route_request)
        page = await context.new_page()
        media = {}
        if kind == "video":
            def observe(req):
                priority = media_priority(req.url)
                if priority:
                    media[req.url] = priority
            page.on("request", observe)
        try:
            page_kind = "note" if kind == "slides" else kind
            await page.goto(f"https://www.douyin.com/{page_kind}/{item_id}",
                            wait_until="domcontentloaded", timeout=11000)
        except Exception:
            pass
        for _ in range(12):
            current = WORK.fullmatch(urlsplit(page.url).path)
            if current and current.group(2) == item_id:
                caption = await page.locator('meta[name="description"]').first.get_attribute(
                    "content", timeout=450
                ) if await page.locator('meta[name="description"]').count() else ""
                if caption and not caption.startswith(("抖音是一个", "抖音，记录美好生活")):
                    material.update(mode="meta_caption", officialCaption=caption[:1200], reason="")
                if kind != "video" and material.get("officialCaption"):
                    return []
                if kind == "video":
                    await page.evaluate("() => { const v = document.querySelector('video'); if(v) { v.muted=true; v.play().catch(() => {}); } }")
                    if material.get("officialCaption") and media:
                        break
            await asyncio.sleep(0.55)
        if kind != "video" or not material.get("officialCaption"):
            return []
        candidates = sorted(media, key=media.get, reverse=True)[:3]
        return [(url, "; ".join(f'{cookie["name"]}={cookie["value"]}'
                               for cookie in await context.cookies([url]))) for url in candidates]


async def extract(url, workdir):
    started = time.monotonic()
    material = {"mode": "title_only", "reason": "page_unavailable"}
    try:
        async with asyncio.timeout(23):
            kind, item_id = await asyncio.to_thread(resolve_work, url)
            candidates = await browser_material(kind, item_id, material)
            if kind == "video" and not candidates and material["mode"] == "meta_caption":
                material["reason"] = "no_audio_track"
        for media, cookies in candidates:
            try:
                material["reason"] = "audio_unavailable"
                await asyncio.to_thread(transcribe, media, cookies, workdir, material, started + 62)
                if material["mode"] == "audio_asr" or time.monotonic() >= started + 60:
                    break
            except (OSError, ValueError, subprocess.SubprocessError):
                pass
    except TimeoutError:
        material["reason"] = "extraction_timeout"
    except Exception:
        pass
    finally:
        for name in ("source.mp4", "speech.wav", "speech.json"):
            (workdir / name).unlink(missing_ok=True)
    material["elapsedMs"] = round((time.monotonic() - started) * 1000)
    return material


if __name__ == "__main__":
    print(json.dumps(asyncio.run(extract(sys.argv[1], Path(sys.argv[2]))), ensure_ascii=False))
