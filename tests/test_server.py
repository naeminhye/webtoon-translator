"""Server transport and result tests; PaddleOCR inference is replaced by a fixture."""
import base64
import importlib.util
import io
from pathlib import Path
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

spec = importlib.util.spec_from_file_location('ocr_server', Path(__file__).parents[1] / 'server/paddleocr/server.py')
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)


class ServerTests(unittest.TestCase):
    def setUp(self):
        server.app.config['TESTING'] = True
        self.client = server.app.test_client()
        self.token = patch.object(server, 'OCR_TOKEN', '')
        self.token.start()
        self.addCleanup(self.token.stop)

    @staticmethod
    def image():
        output = io.BytesIO()
        Image.new('RGB', (20, 20), 'white').save(output, format='PNG')
        return 'data:image/png;base64,' + base64.b64encode(output.getvalue()).decode()

    def test_polygon_numpy_array_has_no_boolean_coercion(self):
        lines = server._extract_lines({'rec_texts': ['hello'], 'rec_scores': [.9], 'rec_boxes': [],
                                      'rec_polys': np.array([[[1, 2], [11, 2], [11, 12], [1, 12]]])})
        self.assertEqual(lines[0]['box'], [1, 2, 11, 12])
        self.assertEqual(lines[0]['confidence'], 90)

    def test_empty_numpy_polygons_fall_back_to_detection_polygons(self):
        lines = server._extract_lines({'rec_texts': ['hello'], 'rec_scores': [.9], 'rec_boxes': [],
                                      'rec_polys': np.array([]), 'dt_polys': np.array([[[0, 0], [5, 0], [5, 5], [0, 5]]])})
        self.assertEqual(lines[0]['box'], [0, 0, 5, 5])

    def test_web_origins_are_rejected_before_inference(self):
        response = self.client.post('/ocr', json={'image': self.image()}, headers={'Origin': 'https://untrusted.example'})
        self.assertEqual(response.status_code, 403)
        self.assertNotIn('Access-Control-Allow-Origin', response.headers)

    def test_extension_preflight_allows_authorization(self):
        response = self.client.options('/ocr', headers={'Origin': 'chrome-extension://example'})
        self.assertEqual(response.status_code, 204)
        self.assertEqual(response.headers['Access-Control-Allow-Origin'], 'chrome-extension://example')
        self.assertIn('Authorization', response.headers['Access-Control-Allow-Headers'])

    def test_token_is_required_when_configured(self):
        with patch.object(server, 'OCR_TOKEN', 'secret'):
            self.assertEqual(self.client.get('/health').status_code, 401)
            self.assertEqual(self.client.get('/health', headers={'Authorization': 'Bearer secret'}).status_code, 200)

    def test_health_distinguishes_liveness_from_model_readiness(self):
        with patch.object(server, '_ocr', None):
            self.assertFalse(self.client.get('/health').json['ready'])
        with patch.object(server, '_ocr', object()):
            self.assertTrue(self.client.get('/health').json['ready'])

    def test_oversized_request_is_rejected(self):
        response = self.client.post('/ocr', data=b'x' * (8 * 1024 * 1024 + 1), content_type='application/json')
        self.assertEqual(response.status_code, 413)

    def test_invalid_body_and_image_are_errors(self):
        self.assertEqual(self.client.post('/ocr', json=['invalid']).status_code, 400)
        with self.assertLogs('paddleocr-server', level='ERROR'):
            self.assertFalse(self.client.post('/ocr', json={'image': 'not-base64'}).json['ok'])
        self.assertFalse(self.client.post('/ocr', json={}).json['ok'])

    def test_success_joins_lines_in_reading_order_without_loading_models(self):
        class FakeOCR:
            def predict(self, _image):
                return [{'rec_texts': ['second', 'first'], 'rec_scores': [.8, 1],
                         'rec_boxes': np.array([[0, 10, 10, 20], [0, 0, 10, 10]])}]
        with patch.object(server, '_ocr', FakeOCR()):
            response = self.client.post('/ocr', json={'image': self.image()})
        self.assertTrue(response.json['ok'])
        self.assertEqual(response.json['text'], 'first second')
        self.assertEqual(response.json['confidence'], 90)


if __name__ == '__main__':
    unittest.main()
