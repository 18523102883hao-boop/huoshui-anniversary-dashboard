import importlib.util
from pathlib import Path
import unittest
from unittest.mock import Mock, patch


SCRIPT = Path(__file__).resolve().parents[1] / (
    'operations-console/deploy/marketing-ai-bridge/extract-douyin-transcript.py'
)
SPEC = importlib.util.spec_from_file_location('douyin_transcript', SCRIPT)
extractor = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(extractor)


class DouyinTranscriptTests(unittest.TestCase):
    def test_only_https_platform_urls_can_enter_extractor(self):
        for url in (
            'http://douyin.com/video/1234567890123',
            'https://douyin.com.example.invalid/video/1234567890123',
            'https://douyin.com@localhost/video/1234567890123',
            'https://name@www.douyin.com/video/1234567890123',
            'https://douyin.com:8443/video/1234567890123',
            'https://127.0.0.1/video/1234567890123',
        ):
            with self.subTest(url=url), self.assertRaises(ValueError):
                extractor.resolve_work(url)

    def test_classifies_public_video_and_picture_routes(self):
        for kind in ('video', 'note', 'slides'):
            self.assertEqual(
                extractor.resolve_work(f'https://www.iesdouyin.com/share/{kind}/1234567890123/?extra=ignored'),
                (kind, '1234567890123'),
            )

    def test_resolves_short_link_to_picture(self):
        response = Mock(url='https://www.iesdouyin.com/share/note/1234567890123/')
        manager = unittest.mock.MagicMock()
        manager.__enter__.return_value = response
        with patch.object(extractor, 'request', return_value=manager):
            self.assertEqual(extractor.resolve_work('https://v.douyin.com/example/'), ('note', '1234567890123'))

    def test_rejects_redirect_outside_domain(self):
        error = extractor.urllib.error.HTTPError(
            'https://v.douyin.com/example/', 302, '', {'Location': 'http://127.0.0.1/private'}, None
        )
        with patch.object(extractor.OPENER, 'open', side_effect=error) as request:
            with self.assertRaises(ValueError):
                extractor.request('https://v.douyin.com/example/', extractor.PAGE_DOMAINS)
            self.assertEqual(request.call_count, 1)

    def test_prefers_audio_and_rejects_video_only_and_other_hosts(self):
        base = 'https://v11-web.douyinvod.com/video/tos/'
        self.assertGreater(
            extractor.media_priority(base + 'media-audio-und-mp4a'),
            extractor.media_priority(base + 'source.mp4'),
        )
        self.assertEqual(extractor.media_priority(base + 'media-video-avc1'), 0)
        self.assertEqual(extractor.media_priority('https://example.invalid/video/tos/source.mp4'), 0)
