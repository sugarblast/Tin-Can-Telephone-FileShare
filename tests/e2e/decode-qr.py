"""Reads QR codes out of picture files, for the real-Chrome test of the Donations window (tests/e2e/run.mjs).

Usage: python3 -I tests/e2e/decode-qr.py file1.png file2.png ...
Prints one JSON object: {"file": "decoded text, or null if nothing could be read"}.
Needs OpenCV (pip install opencv-python-headless). If it is missing, it prints {"error": "..."} and the test says "skipped".
"""

import json
import sys

try:
    import cv2
except Exception as error:  # the test treats this as "cannot check here", not as a failure
    print(json.dumps({'error': f'OpenCV is not installed ({error})'}))
    sys.exit(0)

detector = cv2.QRCodeDetector()
result = {}
for path in sys.argv[1:]:
    image = cv2.imread(path)
    text = None
    if image is not None:
        text, _, _ = detector.detectAndDecode(image)
    result[path] = text or None
print(json.dumps(result))
