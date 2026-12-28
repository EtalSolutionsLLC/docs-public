import importlib.machinery
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parents[1] / 'pm-export-language-bundles'

class ExportTests(unittest.TestCase):
    def fixture(self, root):
        content = root / 'content'; content.mkdir()
        (content / 'locales.json').write_text(json.dumps([
            dict(locale='en-US', translationCode='en', direction='ltr'),
            dict(locale='ar', translationCode='ar', direction='rtl')]))
        for locale in ['en-US', 'ar']:
            (content / locale).mkdir()
            (content / locale / 'public.json').write_text(json.dumps({'message': '{name} {{template}}', 'items': ['one']}))

    def run_tool(self, root):
        return subprocess.run([sys.executable, str(TOOL), '--project-root', str(root)], capture_output=True, text=True)

    def test_exports_arabic_and_repeats_identically(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); self.fixture(root)
            self.assertEqual(self.run_tool(root).returncode, 0)
            export = root / 'content/translate'
            self.assertTrue((export / 'ar-public.json').is_file())
            before = {p.name: p.read_bytes() for p in export.iterdir()}
            self.assertEqual(self.run_tool(root).returncode, 0)
            self.assertEqual(before, {p.name: p.read_bytes() for p in export.iterdir()})

    def test_invalid_placeholder_stops_before_writing(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); self.fixture(root)
            target = root / 'content/ar/public.json'
            target.write_text(json.dumps({'message': '{wrong} {{template}}', 'items': ['one']}))
            result = self.run_tool(root)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('placeholder mismatch', result.stderr)
            self.assertFalse((root / 'content/translate').exists())

if __name__ == '__main__': unittest.main()
