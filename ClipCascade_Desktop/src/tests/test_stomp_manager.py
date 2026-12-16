import unittest
import types
from unittest.mock import patch

from core.config import Config
from clipboard.clipboard_manager import ClipboardManager
from stomp_ws.stomp_manager import STOMPManager
from utils.activity_log import ActivityLog


class InvalidSessionRequestManager:
    def __init__(self, config):
        self.config = config

    def validate_session(self):
        return False

    def validate_session_result(self):
        from utils.request_manager import SessionValidationResult

        return SessionValidationResult(
            valid=False,
            reason="server rejected saved login",
            http_status=403,
        )


class SequenceSessionRequestManager:
    def __init__(self, config):
        self.config = config
        self.results = [False, True]

    def validate_session(self):
        return self.results.pop(0)

    def validate_session_result(self):
        from utils.request_manager import SessionValidationResult

        valid = self.results.pop(0)
        return SessionValidationResult(
            valid=valid,
            reason="saved login active" if valid else "server rejected saved login",
            http_status=None if valid else 403,
        )

    @staticmethod
    def format_cookie(cookie):
        return f"JSESSIONID={cookie.get('JSESSIONID', '')};"

    def auth_headers(self):
        return {"Cookie": self.format_cookie(self.config.data.get("cookie") or {})}

    def stomp_headers(self):
        return {}


class FakeClient:
    instances = []

    def __init__(self, *args, **kwargs):
        self.args = args
        self.kwargs = kwargs
        self.connect_headers = None
        self.disconnect_called = False
        self.connected = False
        FakeClient.instances.append(self)

    def connect(self, timeout=0, headers=None, connectCallback=None, errorCallback=None):
        self.connect_headers = headers
        self.connected = True
        if connectCallback is not None:
            connectCallback(None)

    def subscribe(self, destination, callback=None, headers=None):
        return "sub-0", lambda: None

    def send(self, destination, headers=None, body=None):
        pass

    def disconnect(self):
        self.disconnect_called = True
        self.connected = False


class STOMPManagerSessionTests(unittest.TestCase):
    def test_same_basename_files_survive_send_and_existing_download_is_preserved(self):
        import io
        import json
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from gui.tray import TaskbarPanel

        with TemporaryDirectory() as directory:
            root = Path(directory)
            sources = [root / folder / 'name.txt' for folder in ('a', 'b')]
            for path, data in zip(sources, (b'first', b'second')):
                path.parent.mkdir()
                path.write_bytes(data)
            encoded = ClipboardManager.convert_files_to_base64(sources)
            self.assertEqual(list(json.loads(encoded)), ['name.txt', 'name (1).txt'])
            target = root / 'downloads'
            target.mkdir()
            (target / 'name.txt').write_bytes(b'existing')
            for name, file_obj in ClipboardManager.convert_base64_to_files(encoded).items():
                TaskbarPanel._save_download(target, name, file_obj)
            self.assertEqual((target / 'name.txt').read_bytes(), b'existing')
            self.assertCountEqual([p.read_bytes() for p in target.iterdir()], [b'existing', b'first', b'second'])
            for name in ('../outside.txt', '..\\outside.txt', 'name.txt:stream', 'NUL.txt'):
                with self.assertRaises(ValueError):
                    TaskbarPanel._save_download(target, name, io.BytesIO(b'invalid'))

    def test_text_transport_rows_retain_private_replay_payload(self):
        activity_log = ActivityLog()
        holder = types.SimpleNamespace(activity_log=activity_log)

        STOMPManager.append_activity(
            holder,
            "Remote",
            "text",
            "Received",
            "preview",
            replay_text="full stomp text",
        )

        row = activity_log.snapshot()[0]
        self.assertTrue(row.replayable)
        self.assertEqual(activity_log.get_replay_text(row.event_id), "full stomp text")

    def test_connect_stops_before_websocket_when_saved_session_expired(self):
        config = Config()
        config.data.update(
            {
                "server_url": "https://clipcascade.example.test",
                "websocket_url": "wss://clipcascade.example.test/clipsocket",
                "cookie": {"JSESSIONID": "expired"},
            }
        )

        with (
            patch("stomp_ws.stomp_manager.RequestManager", InvalidSessionRequestManager),
            patch("stomp_ws.stomp_manager.Client") as mock_client,
            patch.object(ClipboardManager, "on_copy"),
            patch.object(ClipboardManager, "stop") as mock_stop,
            patch.object(Config, "save"),
            patch("stomp_ws.stomp_manager.NotificationManager.notify") as mock_notify,
            self.assertLogs(level="ERROR") as logs,
        ):
            manager = STOMPManager(config, is_login_phase=False)
            success, message = manager.connect()

        self.assertFalse(success)
        self.assertIn("Saved login no longer valid", message)
        self.assertTrue(any("HTTP 403" in line for line in logs.output))
        mock_notify.assert_called_once()
        self.assertIn("Login Required", mock_notify.call_args.kwargs["title"])
        self.assertTrue(manager.disconnected)
        mock_stop.assert_called_once()
        mock_client.assert_not_called()

    def test_login_after_expired_session_does_not_self_disconnect(self):
        FakeClient.instances = []
        config = Config()
        config.data.update(
            {
                "server_url": "https://clipcascade.example.test",
                "websocket_url": "wss://clipcascade.example.test/clipsocket",
                "cookie": {"JSESSIONID": "fresh"},
            }
        )

        with (
            patch("stomp_ws.stomp_manager.RequestManager", SequenceSessionRequestManager),
            patch("stomp_ws.stomp_manager.Client", FakeClient),
            patch.object(ClipboardManager, "on_copy"),
            patch.object(Config, "save"),
            self.assertLogs(level="ERROR") as logs,
        ):
            manager = STOMPManager(config, is_login_phase=True)
            first_success, first_message = manager.connect()
            config.data["cookie"] = {"JSESSIONID": "fresh"}
            second_success, second_message = manager.connect()

        self.assertFalse(first_success)
        self.assertIn("Saved login no longer valid", first_message)
        self.assertTrue(any("Saved login rejected" in line for line in logs.output))
        self.assertTrue(second_success)
        self.assertEqual("Websocket connected", second_message)
        self.assertFalse(manager.disconnected)
        self.assertFalse(FakeClient.instances[-1].disconnect_called)

    def test_first_encrypted_delivery_during_subscribe_is_applied(self):
        import json
        from unittest.mock import Mock
        from utils.cipher_manager import CipherManager
        from core.constants import SUBSCRIPTION_DESTINATION

        config = Config()
        config.data['hashed_password'] = b'k' * 32
        manager = STOMPManager(config)
        manager.clipboard_manager.base64_to_clipboard = Mock(return_value=True)
        encoded = CipherManager.encode_to_json_string(**manager.cipher_manager.encrypt('first encrypted text'))
        frame = types.SimpleNamespace(body=json.dumps({'payload': encoded, 'type': 'text',
            'metadata': {'sourceSessionId': 'peer', 'deliveryId': 'first'}}))
        client = Mock(connected=True)
        client.connect.side_effect = lambda **kwargs: kwargs['connectCallback'](None)
        def subscribe(destination, callback=None, headers=None):
            if destination == SUBSCRIPTION_DESTINATION:
                callback(frame)
        client.subscribe.side_effect = subscribe
        with (patch('stomp_ws.stomp_manager.Client', return_value=client),
              patch.object(manager, '_validate_saved_session_before_connect', return_value=(True, '')),
              patch.object(manager.clipboard_manager, 'on_copy')):
            self.assertTrue(manager.connect()[0])
        self.assertEqual(manager.clipboard_manager.base64_to_clipboard.call_args.kwargs['base64_string'],
                         'first encrypted text')

    def test_manual_reconnect_replaces_a_client_still_marked_connected(self):
        FakeClient.instances = []
        manager = STOMPManager(Config(), is_login_phase=False)
        with (patch('stomp_ws.stomp_manager.Client', FakeClient),
              patch.object(manager, '_validate_saved_session_before_connect', return_value=(True, '')),
              patch.object(manager.clipboard_manager, 'on_copy')):
            self.assertTrue(manager.connect()[0])
            old = manager.client
            manager.manual_reconnect()
        self.assertTrue(old.disconnect_called)
        self.assertIsNot(old, manager.client)
        self.assertTrue(manager.is_connected)

    def test_connect_uses_api_key_headers_for_websocket_and_stomp_connect(self):
        FakeClient.instances = []
        config = Config()
        config.data.update(
            {
                "server_url": "https://clipcascade.example.test",
                "websocket_url": "wss://clipcascade.example.test/clipsocket",
                "api_key": "cck_secret",
            }
        )

        with (
            patch("stomp_ws.stomp_manager.Client", FakeClient),
            patch.object(ClipboardManager, "on_copy"),
        ):
            manager = STOMPManager(config, is_login_phase=True)
            success, message = manager.connect()

        self.assertTrue(success)
        self.assertEqual("Websocket connected", message)
        self.assertEqual(
            {"X-ClipCascade-Api-Key": "cck_secret"},
            FakeClient.instances[-1].kwargs["headers"],
        )
        self.assertEqual(
            {"x-clipcascade-api-key": "cck_secret"},
            FakeClient.instances[-1].connect_headers,
        )


if __name__ == "__main__":
    unittest.main()
