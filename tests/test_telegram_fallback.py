import os
import sys
import types
import unittest
from unittest.mock import patch

# The CI workflow compiles the engine without installing optional runtime deps.
# config.py only needs dotenv's no-op loader for these pure routing tests.
try:
    import dotenv  # noqa: F401
except ModuleNotFoundError:
    dotenv_stub = types.ModuleType('dotenv')
    dotenv_stub.load_dotenv = lambda: None
    sys.modules['dotenv'] = dotenv_stub

from engine.config import resolve_telegram_delivery


class TelegramFallbackTests(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict(os.environ, {
            "LOG_TELEGRAM_BOT_TOKEN": "LOG_ONLY_TOKEN",
            "LOG_TELEGRAM_CHAT_ID": "-100LOGS",
            "TELEGRAM_BOT_TOKEN": "DEFAULT_BOT_TOKEN",
            "TELEGRAM_CHAT_ID": "-100LEGACY_BACKUP",
            "TELEGRAM_BACKUP_CHAT_ID": "",
        }, clear=False)
        self.env.start()

    def tearDown(self):
        self.env.stop()

    def test_custom_bot_and_channel_use_custom_pair(self):
        result = resolve_telegram_delivery({
            "telegram_bot_token": "CUSTOM_TOKEN",
            "telegram_chat_id": "@custom_channel",
            "telegram_api_id": "123",
            "telegram_api_hash": "custom_hash",
        })
        self.assertEqual(result["source"], "platform_archive_forward")
        self.assertEqual(result["bot_token"], "DEFAULT_BOT_TOKEN")
        self.assertEqual(result["chat_id"], "-100LEGACY_BACKUP")
        self.assertEqual(result["forward_chat_id"], "@custom_channel")
        self.assertEqual(result["api_id"], "")

    def test_channel_only_uses_default_bot_and_custom_channel(self):
        result = resolve_telegram_delivery({"telegram_bot_token": "", "telegram_chat_id": "@custom_channel"})
        self.assertEqual(result["source"], "platform_archive_forward")
        self.assertEqual(result["bot_token"], "DEFAULT_BOT_TOKEN")
        self.assertEqual(result["chat_id"], "-100LEGACY_BACKUP")
        self.assertEqual(result["forward_chat_id"], "@custom_channel")
        self.assertEqual(result["api_id"], "")

    def test_bot_only_uses_default_pair(self):
        result = resolve_telegram_delivery({"telegram_bot_token": "IGNORED_CUSTOM", "telegram_chat_id": ""})
        self.assertEqual(result["source"], "deployment_default")
        self.assertEqual(result["bot_token"], "DEFAULT_BOT_TOKEN")
        self.assertEqual(result["chat_id"], "-100LEGACY_BACKUP")

    def test_neither_uses_deployment_archive(self):
        result = resolve_telegram_delivery({"telegram_bot_token": "", "telegram_chat_id": ""})
        self.assertEqual(result["source"], "deployment_default")
        self.assertEqual(result["bot_token"], "DEFAULT_BOT_TOKEN")
        self.assertEqual(result["chat_id"], "-100LEGACY_BACKUP")
        self.assertEqual(result["backup_chat_id"], "-100LEGACY_BACKUP")

    def test_dedicated_backup_channel_wins_and_log_group_is_never_the_archive(self):
        with patch.dict(os.environ, {
            "TELEGRAM_BACKUP_CHAT_ID": "-100VIDEO_BACKUPS",
            "TELEGRAM_CHAT_ID": "-100LEGACY_BACKUP",
            "LOG_TELEGRAM_CHAT_ID": "-100LOGS",
        }, clear=False):
            result = resolve_telegram_delivery({"telegram_bot_token": "", "telegram_chat_id": ""})
        self.assertEqual(result["chat_id"], "-100VIDEO_BACKUPS")
        self.assertNotEqual(result["chat_id"], "-100LOGS")

    def test_operational_log_group_alone_does_not_enable_media_upload(self):
        with patch.dict(os.environ, {
            "TELEGRAM_BACKUP_CHAT_ID": "",
            "TELEGRAM_CHAT_ID": "",
            "LOG_TELEGRAM_CHAT_ID": "-100LOGS",
        }, clear=False):
            result = resolve_telegram_delivery({"telegram_bot_token": "", "telegram_chat_id": ""})
        self.assertEqual(result["chat_id"], "")
        self.assertEqual(result["forward_chat_id"], "")

    def test_custom_destination_can_use_workspace_mtproto_credentials_without_deployment_archive(self):
        with patch.dict(os.environ, {
            "TELEGRAM_BACKUP_CHAT_ID": "",
            "TELEGRAM_CHAT_ID": "",
        }, clear=False):
            result = resolve_telegram_delivery({
                "telegram_bot_token": "CUSTOM_TOKEN",
                "telegram_chat_id": "@custom_channel",
                "telegram_api_id": "123",
                "telegram_api_hash": "custom_hash",
            })
        self.assertEqual(result["source"], "custom_fallback")
        self.assertEqual(result["chat_id"], "@custom_channel")
        self.assertEqual(result["api_id"], "123")
        self.assertEqual(result["api_hash"], "custom_hash")


if __name__ == "__main__":
    unittest.main()
