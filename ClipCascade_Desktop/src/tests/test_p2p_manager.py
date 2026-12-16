import unittest
import types
import asyncio
import json
from threading import Event, Thread
from unittest.mock import patch, Mock

from core.config import Config
from clipboard.clipboard_manager import ClipboardManager
from p2p.p2p_manager import P2PManager
from utils.activity_log import ActivityLog


class InvalidSessionRequestManager:
    def __init__(self, config):
        self.config = config

    def validate_session_result(self):
        from utils.request_manager import SessionValidationResult

        return SessionValidationResult(
            valid=False,
            reason="server redirected to login",
            http_status=302,
            location="https://clipcascade.example.test/login",
        )


class P2PManagerSessionTests(unittest.TestCase):
    def test_explicit_resend_reuses_p2p_send_without_duplicate_rejection(self):
        channel = types.SimpleNamespace(readyState="open", send=Mock())
        holder = types.SimpleNamespace(
            config=Config(), clipboard_manager=Mock(),
            data_channels={"peer": channel}, reset_sending_fragment_id=Mock(),
            reset_receiving_fragments=Mock(), append_activity=Mock(),
        )
        holder.config.data['cipher_enabled'] = False
        holder.clipboard_manager.has_clipboard_changed.return_value = False
        asyncio.run(P2PManager._send(holder, 'same text'))
        channel.send.assert_not_called()
        asyncio.run(P2PManager._send(holder, 'same text', force=True))
        channel.send.assert_called_once()
        self.assertIn('same text', channel.send.call_args.args[0])

    def make_manager(self):
        with patch('p2p.p2p_manager.Thread'):
            manager = P2PManager(Config(), is_login_phase=False, activity_log=ActivityLog())
        self.addCleanup(manager.loop.close)
        manager.config.data['cipher_enabled'] = False
        manager.clipboard_manager = Mock()
        manager.clipboard_manager.is_remote_clipboard_echo.return_value = False
        return manager

    def test_stop_interrupts_backoff_and_old_close_cannot_clear_replacement(self):
        manager = self.make_manager()
        old = manager.ws_client = Mock()
        entered = Event()
        wait = manager._signaling_stop.wait
        manager._signaling_stop.wait = lambda timeout: (entered.set(), wait(timeout))[1]
        runner = Thread(target=manager._on_ws_close, args=(old,), daemon=True)
        with patch.object(manager, '_connect_signaling', return_value=(True, '')) as connect:
            runner.start()
            self.assertTrue(entered.wait(2))
            manager.disconnect()
            manager.loop.run_until_complete(asyncio.sleep(0))
            runner.join(2)
            self.assertFalse(runner.is_alive())
            connect.assert_not_called()
            manager.manual_reconnect()
            connect.assert_called_once_with(manager._signaling_stop)
        replacement = manager.ws_client = Mock()
        manager.is_connected = True
        manager._on_ws_close(old)
        self.assertIs(manager.ws_client, replacement)
        self.assertTrue(manager.is_connected)

    def test_windows_wire_and_android_compatible_fragments_preserve_boundary_code_point(self):
        from p2p.p2p_manager import FRAGMENT_SIZE
        manager = self.make_manager()
        channel = Mock(readyState='open')
        manager.data_channels['peer'] = channel
        left, right = 'a' * (FRAGMENT_SIZE - 1), '🙂tail'
        text = left + right
        asyncio.run(manager._send(text))
        sent = [json.loads(call.args[0]) for call in channel.send.call_args_list]
        self.assertEqual([body['payload'] for body in sent], [left, right])
        self.assertEqual([body['metadata']['index'] for body in sent], [0, 1])
        for index, chunk in enumerate((left, right)):
            manager._receive(json.dumps({'type': 'text', 'payload': chunk, 'metadata': {
                'id': 'android-wire', 'isFragmented': True,
                'index': index, 'totalFragments': 2, 'combinedRawPayloadSizeInBytes': len(left) + 8,
            }}))
        manager.clipboard_manager.base64_to_clipboard.assert_called_once_with(base64_string=text, type_='text')

    def test_invalid_fragment_coordinates_budget_and_expiry_do_not_reach_clipboard(self):
        from p2p.p2p_manager import MAX_FRAGMENT_COUNT
        manager = self.make_manager()
        def receive(index, count=2):
            manager._receive(json.dumps({'type': 'text', 'payload': 'abc', 'metadata': {
                'id': 'incomplete', 'isFragmented': True, 'index': index,
                'totalFragments': count, 'combinedRawPayloadSizeInBytes': 1,
            }}))
        receive(-1)
        receive(0, MAX_FRAGMENT_COUNT + 1)
        self.assertFalse(manager.receiving_fragments)
        with patch('p2p.p2p_manager.P2P_RECEIVE_HARD_CAP_BYTES', 5):
            receive(0)
            receive(1)
        self.assertFalse(manager.receiving_fragments)
        with patch('p2p.p2p_manager.FRAGMENT_EXPIRY_SECONDS', 0):
            receive(0)
            self.assertTrue(manager.receiving_fragments)
            manager.loop.run_until_complete(asyncio.sleep(0))
        self.assertFalse(manager.receiving_fragments)
        manager.clipboard_manager.base64_to_clipboard.assert_not_called()
        details = [row.detail for row in manager.activity_log.snapshot()]
        self.assertIn('Clipboard transfer exceeds the size limit', details)
        self.assertIn('Incomplete clipboard transfer expired', details)

    def test_fragment_deadline_runs_from_the_last_fragment(self):
        manager = self.make_manager()
        handles = []
        def call_later(delay, callback):
            handles.append(Mock())
            return handles[-1]
        def receive(index):
            manager._receive(json.dumps({'type': 'text', 'payload': 'abc', 'metadata': {
                'id': 'slow', 'isFragmented': True, 'index': index,
                'totalFragments': 3, 'combinedRawPayloadSizeInBytes': 9,
            }}))
        with patch.object(manager.loop, 'call_later', side_effect=call_later):
            receive(0)
            receive(1)
            self.assertEqual(len(handles), 2)
            handles[0].cancel.assert_called_once()
            receive(2)
        handles[1].cancel.assert_called()
        manager.clipboard_manager.base64_to_clipboard.assert_called_once_with(base64_string='abcabcabc', type_='text')

    def test_unusable_fragment_ids_are_reported_once(self):
        manager = self.make_manager()
        for _ in range(3):
            manager._receive(json.dumps({'type': 'text', 'payload': 'abc', 'metadata': {
                'id': 7, 'isFragmented': True, 'index': 0,
                'totalFragments': 2, 'combinedRawPayloadSizeInBytes': 3,
            }}))
        details = [row.detail for row in manager.activity_log.snapshot()]
        self.assertEqual(details.count('Invalid clipboard fragment refused'), 1)

    def test_fragment_budget_follows_the_configured_limit(self):
        from p2p.p2p_manager import P2P_RECEIVE_HARD_CAP_BYTES
        manager = self.make_manager()
        manager.config.data['max_clipboard_size_local_limit_bytes'] = None
        self.assertEqual(manager._fragment_budget_bytes(), P2P_RECEIVE_HARD_CAP_BYTES)
        manager.config.data['max_clipboard_size_local_limit_bytes'] = 1000
        self.assertEqual(manager._fragment_budget_bytes(), 1000 * 2 + 65536)
        manager.config.data['max_clipboard_size_local_limit_bytes'] = 10 ** 12
        self.assertEqual(manager._fragment_budget_bytes(), P2P_RECEIVE_HARD_CAP_BYTES)

    def test_oversized_fragments_from_older_android_senders_assemble(self):
        # 3.2.0.42 Android cut multibyte characters at the boundary into U+FFFD,
        # giving fragments a few bytes over FRAGMENT_SIZE.
        from p2p.p2p_manager import FRAGMENT_SIZE
        manager = self.make_manager()
        first = 'a' * (FRAGMENT_SIZE - 1) + '�'
        second = '�' + 'tail'
        self.assertGreater(len(first.encode('utf-8')), FRAGMENT_SIZE)
        for index, chunk in enumerate((first, second)):
            manager._receive(json.dumps({'type': 'text', 'payload': chunk, 'metadata': {
                'id': 'android-042', 'isFragmented': True, 'index': index,
                'totalFragments': 2, 'combinedRawPayloadSizeInBytes': 1,
            }}))
        manager.clipboard_manager.base64_to_clipboard.assert_called_once_with(
            base64_string=first + second, type_='text')

    def test_no_recipient_or_closed_channel_is_not_sent(self):
        manager = self.make_manager()
        asyncio.run(manager._send('test content'))
        self.assertEqual(manager.activity_log.snapshot()[0].detail, 'No recipient available')
        broken = Mock(readyState='open')
        broken.send.side_effect = RuntimeError('channel closed')
        manager.data_channels['broken'] = broken
        asyncio.run(manager._send('test content'))
        self.assertNotEqual(manager.activity_log.snapshot()[0].status, 'Sent')
        manager.data_channels['good'] = Mock(readyState='open')
        asyncio.run(manager._send('test content'))
        self.assertEqual(manager.activity_log.snapshot()[0].status, 'Sent')

    def test_text_transport_rows_retain_private_replay_payload(self):
        activity_log = ActivityLog()
        holder = types.SimpleNamespace(activity_log=activity_log)

        P2PManager.append_activity(
            holder,
            "Local",
            "text",
            "Sent",
            "preview",
            replay_text="full p2p text",
        )

        row = activity_log.snapshot()[0]
        self.assertTrue(row.replayable)
        self.assertEqual(activity_log.get_replay_text(row.event_id), "full p2p text")

    def test_connect_stops_before_signaling_socket_when_saved_session_invalid(self):
        config = Config()
        config.data.update(
            {
                "server_url": "https://clipcascade.example.test",
                "websocket_url": "wss://clipcascade.example.test/p2psignaling",
                "cookie": {"JSESSIONID": "expired"},
            }
        )

        with (
            patch("p2p.p2p_manager.RequestManager", InvalidSessionRequestManager),
            patch("p2p.p2p_manager.websocket.WebSocketApp") as mock_socket,
            patch.object(ClipboardManager, "stop") as mock_stop,
            patch.object(Config, "save"),
            patch("p2p.p2p_manager.NotificationManager.notify"),
            self.assertLogs(level="ERROR") as logs,
        ):
            manager = P2PManager(config, is_login_phase=False)
            manager.is_clipboard_monitoring_on = True
            try:
                success, message = manager.connect()
            finally:
                manager.loop.call_soon_threadsafe(manager.loop.stop)

        self.assertFalse(success)
        self.assertIn("Saved login no longer valid", message)
        self.assertTrue(any("HTTP 302" in line for line in logs.output))
        self.assertFalse(manager.is_clipboard_monitoring_on)
        mock_stop.assert_called_once()
        mock_socket.assert_not_called()


if __name__ == "__main__":
    unittest.main()
