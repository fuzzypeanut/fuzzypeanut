"""Local directory source recovery and deduplication checks."""
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from publish import put, validate_staging


class SourceIntegrity(unittest.TestCase):
    def test_reuse(self):
        with TemporaryDirectory() as work:
            incoming, store = Path(work, "incoming"), Path(work, "store")
            incoming.mkdir()
            store.mkdir()
            data = b"fixture layer"
            name = sha256(data).hexdigest()
            staged, existing = incoming / name, store / name
            put(incoming, data)
            validate_staging(incoming, store)
            existing.write_bytes(data)
            validate_staging(incoming, store)
            existing.write_bytes(b"damaged layer")
            with self.assertRaisesRegex(SystemExit, "does not match"):
                validate_staging(incoming, store)
            self.assertEqual(staged.read_bytes(), data)
            existing.write_bytes(data)
            staged.write_bytes(b"wrong layer")
            with self.assertRaisesRegex(SystemExit, "does not match"):
                validate_staging(incoming, store)
            self.assertEqual(existing.read_bytes(), data)
            staged.unlink()
            staged.symlink_to(existing)
            with self.assertRaisesRegex(SystemExit, "regular"):
                validate_staging(incoming, store)
            staged.unlink()
            put(incoming, data)
            existing.unlink()
            existing.symlink_to(staged)
            with self.assertRaisesRegex(SystemExit, "regular"):
                validate_staging(incoming, store)
            staged.unlink()
            with self.assertRaisesRegex(SystemExit, "linked"):
                put(store, data)
            self.assertFalse(staged.exists())


if __name__ == "__main__":
    unittest.main()
