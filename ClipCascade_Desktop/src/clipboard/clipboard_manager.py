import base64
import hashlib
import io
import json
import logging
import os
import threading
import time
import xxhash


from PIL import Image
from core.constants import *
from core.config import Config
from utils.activity_log import ActivityLog

if PLATFORM.startswith(LINUX) and LINUX_USE_CLI_UI:
    from cli.tray import TaskbarPanel
else:
    from gui.tray import TaskbarPanel

if PLATFORM == WINDOWS or PLATFORM == MACOS:
    import pyperclip


if PLATFORM == WINDOWS:
    import win32clipboard
    from clipboard.windows_access import open_clipboard, ClipboardBusyError, ClipboardApplyCancelled
    from clipboard import clipboard_monitor_win as clipboard_monitor
elif PLATFORM == MACOS:
    import pasteboard
    from clipboard import clipboard_monitor_mac as clipboard_monitor
elif PLATFORM.startswith(LINUX):
    from clipboard import clipboard_monitor_linux as clipboard_monitor
    import subprocess


class ClipboardManager:
    def __init__(self, config: Config, activity_log: ActivityLog = None, transport: str = ""):
        self.config = config
        self.activity_log = activity_log
        self.transport = transport
        self.detected_callback = None
        self.previous_clipboard_hash = None
        self.previous_clipboard_hash_at = 0.0
        self._local_replay_hash = None
        self._local_replay_lock = threading.Lock()
        self.sys_tray: TaskbarPanel = None
        self.is_files_download_enabled = False

        if PLATFORM.startswith(LINUX) and XMODE:
            self.is_x_clipboard_owner = clipboard_monitor.is_x_clipboard_owner()

    def set_tray_ref(self, sys_tray: TaskbarPanel):
        """
        Sets the system tray reference.
        """
        self.sys_tray = sys_tray

    def append_activity(
        self,
        direction: str,
        payload_type: str,
        status: str,
        preview: str = "",
        detail: str = "",
        replay_text: str = None,
    ):
        if direction == "Local" and status == "Detected" and self.detected_callback is not None:
            try:
                self.detected_callback(payload_type)
            except Exception:
                logging.debug("Clipboard detection health report unavailable")
        if self.activity_log is not None:
            self.activity_log.append(
                direction=direction,
                payload_type=payload_type.title(),
                status=status,
                preview=preview,
                transport=self.transport,
                detail=detail,
                replay_text=replay_text,
            )

    def reset_files_download(self):
        """
        Resets the files download flag and disables the download functionality in the system tray if enabled.
        """
        if self.is_files_download_enabled:
            self.is_files_download_enabled = False
            if self.sys_tray:
                self.sys_tray.disable_files_download()

    @staticmethod
    def hash_clipboard(clipboard: str) -> int:
        return xxhash.xxh64(clipboard).intdigest()

    def is_clipboard_size_within_limit(
        self, clipboard_content: any, type_: str = "text"
    ) -> bool:
        if clipboard_content is None:
            raise ValueError("Clipboard content cannot be None")

        content_size_in_bytes = None
        if type_ == "text":
            content_size_in_bytes = len(clipboard_content.encode("utf-8"))
        elif type_ == "image":
            content_size_in_bytes = ClipboardManager.get_image_size(
                img=clipboard_content
            )
        elif type_ == "files":
            content_size_in_bytes = ClipboardManager.calculate_cumulative_file_size(
                files=clipboard_content
            )

        # Check if the content size exceeds the server limit
        max_allowed_size = self.config.data["maxsize"]
        if (
            max_allowed_size is not None
            and max_allowed_size >= 0
            and content_size_in_bytes > max_allowed_size
        ):
            logging.warning(
                "Clipboard content size exceeds the maximum allowed limit. "
                f"Allowed: {max_allowed_size} bytes, Found: {content_size_in_bytes} bytes."
            )
            return False

        # Check if the content size exceeds the local limit
        local_clipboard_size_limit = self.config.data[
            "max_clipboard_size_local_limit_bytes"
        ]
        if local_clipboard_size_limit is not None and local_clipboard_size_limit >= 0:
            if content_size_in_bytes > local_clipboard_size_limit:
                logging.warning(
                    "Clipboard content size exceeds the local allowed limit. "
                    f"Allowed: {local_clipboard_size_limit} bytes, Found: {content_size_in_bytes} bytes."
                )
                return False

        return True

    def reset_duplicate_detector(self):
        self.previous_clipboard_hash = None
        self.previous_clipboard_hash_at = 0.0
        self._remote_echo = None

    def is_remote_clipboard_echo(self, payload):
        echo = getattr(self, '_remote_echo', None)
        return bool(echo and echo[0] == ClipboardManager.hash_clipboard(payload)
                    and time.monotonic() - echo[1] < DUPLICATE_CLIPBOARD_SUPPRESSION_WINDOW_SEC)

    def has_clipboard_changed(self, payload: str, now: float = None) -> bool:
        """
        Check if the clipboard content has changed by comparing the current hash
        with the previous clipboard hash. Identical payloads are suppressed only
        for a short window to absorb immediate duplicate OS clipboard events and
        echo callbacks.

        Parameters:
        - payload: The current clipboard content.
        - now: Optional monotonic timestamp for tests.

        Returns:
        - True if the clipboard content has changed, False otherwise.
        """
        if now is None:
            now = time.monotonic()

        current_clipboard_hash = ClipboardManager.hash_clipboard(payload)
        duplicate_window_elapsed = (
            now - self.previous_clipboard_hash_at
            >= DUPLICATE_CLIPBOARD_SUPPRESSION_WINDOW_SEC
        )
        if (
            current_clipboard_hash != self.previous_clipboard_hash
            or duplicate_window_elapsed
        ):
            self.previous_clipboard_hash = current_clipboard_hash
            self.previous_clipboard_hash_at = now
            return True
        return False

    def on_copy(self, copy_callback):
        clipboard_monitor.on_update(
            callback=lambda type_, content: self.clipboard_to_base64(
                copy_callback, content, type_
            ),
            enable_image_monitoring=self.config.data["enable_image_sharing"],
            enable_file_monitoring=self.config.data["enable_file_sharing"],
        )

    def copy_text_locally(self, content: str) -> bool:
        replay_hash = self._hash_local_replay(content)
        with self._local_replay_lock:
            self._local_replay_hash = replay_hash

        try:
            self.paste(content, "text")
            return True
        except Exception:
            with self._local_replay_lock:
                if self._local_replay_hash == replay_hash:
                    self._local_replay_hash = None
            return False

    def _consume_local_replay(self, content: str) -> bool:
        content_hash = self._hash_local_replay(content)
        with self._local_replay_lock:
            pending_hash = self._local_replay_hash
            if pending_hash is None:
                return False
            self._local_replay_hash = None
        return pending_hash == content_hash

    @staticmethod
    def _hash_local_replay(content: str) -> bytes:
        return hashlib.sha3_256(str(content).encode("utf-8")).digest()

    def clipboard_to_base64(self, callback, content: any, type_: str = "text"):
        type_ = type_.lower()
        try:
            if type_ == "text" and self._consume_local_replay(content):
                logging.info("Local activity replay copied without synchronization")
                return

            self.reset_files_download()

            if type_ == "text":
                preview = ActivityLog.preview_text(content)
                self.append_activity(
                    "Local", type_, "Detected", preview, replay_text=content
                )
                if self.is_clipboard_size_within_limit(content, type_):
                    callback(content, type_)
                else:
                    self.append_activity(
                        "Local", type_, "Ignored", preview, "Size limit exceeded"
                    )

            elif type_ == "image":
                if isinstance(content, list):
                    if content is None or len(content) == 0:
                        raise ValueError(
                            "Clipboard image content cannot be None or empty"
                        )

                    content = Image.open(content[0])
                preview = ActivityLog.preview_image(
                    content,
                    ClipboardManager.get_image_size(content),
                )
                self.append_activity("Local", type_, "Detected", preview)
                if self.is_clipboard_size_within_limit(content, type_):
                    content_str = ClipboardManager.convert_image_to_base64(img=content)
                    callback(content_str, type_)
                else:
                    self.append_activity(
                        "Local", type_, "Ignored", preview, "Size limit exceeded"
                    )

            elif type_ == "files":
                if PLATFORM.startswith(LINUX):
                    if content is not None and len(content) > 0:
                        temp = []
                        for path in content:
                            if path.startswith("file:"):
                                temp.append(path[5:])
                            else:
                                temp.append(path)
                        content = temp

                preview = ActivityLog.preview_files(content)
                self.append_activity("Local", type_, "Detected", preview)
                if self.is_clipboard_size_within_limit(content, type_):
                    content_str = ClipboardManager.convert_files_to_base64(
                        file_paths=content
                    )
                    if content_str != "{}":  # Check if the JSON string is empty
                        callback(content_str, type_)
                    else:
                        self.append_activity(
                            "Local", type_, "Ignored", preview, "No readable files"
                        )
                else:
                    self.append_activity(
                        "Local", type_, "Ignored", preview, "Size limit exceeded"
                    )
        except Exception as e:
            logging.error(f"Failed to convert clipboard data to base64: {e}")
            self.append_activity("Local", type_, "Error", "", str(e))

    def base64_to_clipboard(self, base64_string: str, type_: str = "text", access_options=None):
        type_ = type_.lower()
        if type_ in ('text', 'image'):
            self._remote_echo = (ClipboardManager.hash_clipboard(base64_string), time.monotonic())
        if PLATFORM == WINDOWS:
            access_options = dict(access_options or {})
            access_options['on_acquired'] = lambda: setattr(
                self, '_remote_echo', (ClipboardManager.hash_clipboard(base64_string), time.monotonic()))
        try:
            if type_ == "text":
                txt = base64_string
                preview = ActivityLog.preview_text(txt)
                if self.is_clipboard_size_within_limit(txt, type_):
                    self.paste(txt, type_, **(access_options or {}))
                    self.append_activity(
                        "Remote", type_, "Applied", preview, replay_text=txt
                    )
                    return True
                else:
                    self.append_activity(
                        "Remote", type_, "Ignored", preview, "Size limit exceeded"
                    )
            elif type_ == "image":
                img = ClipboardManager.convert_base64_to_image(base64_img=base64_string)
                preview = ActivityLog.preview_image(
                    img,
                    ClipboardManager.get_image_size(img),
                )
                if self.is_clipboard_size_within_limit(img, type_):
                    self.paste(img, type_, **(access_options or {}))
                    self.append_activity("Remote", type_, "Applied", preview)
                    return True
                else:
                    self.append_activity(
                        "Remote", type_, "Ignored", preview, "Size limit exceeded"
                    )
            elif type_ == "files":
                file_objects = ClipboardManager.convert_base64_to_files(
                    base64_json=base64_string
                )
                preview = ActivityLog.preview_files(file_objects)
                if self.is_clipboard_size_within_limit(file_objects, type_):
                    self.paste(file_objects, type_)
                    self.append_activity("Remote", type_, "Available", preview, "File download queued; not applied to clipboard")
                else:
                    self.append_activity(
                        "Remote", type_, "Ignored", preview, "Size limit exceeded"
                    )
        except Exception as e:
            if PLATFORM == WINDOWS and isinstance(e, (ClipboardBusyError, ClipboardApplyCancelled)):
                self._remote_echo = None
                raise
            logging.error(f"Failed to convert base64 data to clipboard: {e}")
            self.append_activity("Remote", type_, "Error", "", str(e))
        self._remote_echo = None
        return False

    @staticmethod
    def execute_command(*args, input_data):
        """
        Execute a command with input data.

        Parameters:
        - *args: Positional arguments for the command.
        - input_data: Input data to be passed to the command.
        """
        if PLATFORM.startswith(LINUX):
            try:
                subprocess.run(
                    args,
                    input=input_data,
                    check=True,
                )
            except Exception as e:
                logging.error(f"Failed to execute command: {e}")
                raise

    def paste(self, payload: any, payload_type: str = "text", **access_options):
        try:
            self.reset_files_download()

            if payload_type == "text":
                if PLATFORM == WINDOWS:
                    with open_clipboard(write=True, **access_options):
                        win32clipboard.EmptyClipboard()
                        win32clipboard.SetClipboardText(payload, win32clipboard.CF_UNICODETEXT)
                elif PLATFORM == MACOS:
                    pyperclip.copy(payload)
                elif PLATFORM.startswith(LINUX):
                    if XMODE and self.is_x_clipboard_owner:
                        ClipboardManager.execute_command(
                            "xclip",
                            "-selection",
                            "clipboard",
                            input_data=payload.encode("utf-8"),
                        )
                    else:
                        ClipboardManager.execute_command(
                            "wl-copy",
                            input_data=payload.encode("utf-8"),
                        )

            elif payload_type == "image":
                if PLATFORM == WINDOWS:
                    # Save the image to a binary buffer in BMP format
                    with io.BytesIO() as output:
                        payload.convert("RGB").save(output, format="BMP")
                        bmp_data = output.getvalue()[14:]  # Skip BMP header (14 bytes)

                    with open_clipboard(write=True, **access_options):
                        win32clipboard.EmptyClipboard()
                        win32clipboard.SetClipboardData(win32clipboard.CF_DIB, bmp_data)
                        clipboard_monitor.enable_block_image_once()
                elif PLATFORM == MACOS:
                    # Save the image to a binary buffer in TIFF format
                    with io.BytesIO() as output:
                        payload.convert("RGB").save(output, format="TIFF")
                        tiff_data = output.getvalue()

                    clipboard_monitor.enable_block_image_once()  # Block image copy to prevent deadlock
                    clipboard_monitor.write_to_pasteboard(tiff_data, pasteboard.TIFF)
                elif PLATFORM.startswith(LINUX):
                    # Save the image to a binary buffer in PNG format
                    with io.BytesIO() as output:
                        payload.convert("RGB").save(output, format="PNG")
                        png_data = output.getvalue()

                    clipboard_monitor.enable_block_image_once()  # Block image copy to prevent deadlock
                    if XMODE and self.is_x_clipboard_owner:
                        ClipboardManager.execute_command(
                            "xclip",
                            "-selection",
                            "clipboard",
                            "-t",
                            "image/png",
                            input_data=png_data,
                        )
                    else:
                        ClipboardManager.execute_command(
                            "wl-copy",
                            "--type",
                            "image/png",
                            input_data=png_data,
                        )

            elif payload_type == "files":
                if (
                    payload is not None
                    and isinstance(payload, dict)
                    and len(payload) > 0
                ):
                    if self.sys_tray is not None:
                        self.is_files_download_enabled = True
                        self.sys_tray.enable_files_download(files=payload)

        except Exception as e:
            logging.error(f"Failed to copy data to clipboard: {e}")
            raise

    def stop(self):
        self.reset_files_download()
        clipboard_monitor.stop()

    @staticmethod
    def calculate_cumulative_file_size(files: tuple | list | dict) -> int:
        """
        Calculate the cumulative size of a list of files.

        Args:
            files (tuple or list): A tuple of file paths.
            files (dict): A dictionary of files with file names as keys and file object as values.

        Returns:
            int: The cumulative size of the files in bytes.

        Raises:
            IOError: If a file cannot be read or processed.
        """
        cumulative_size = 0
        if isinstance(files, tuple | list):
            for file_path in files:
                try:
                    if os.path.isfile(file_path):
                        cumulative_size += os.path.getsize(file_path)
                except Exception as e:
                    raise IOError(
                        f"Failed to calculate size for file '{file_path}' {e}."
                    ) from e

        if isinstance(files, dict):
            for file_name, file_object in files.items():
                try:
                    cumulative_size += file_object.getbuffer().nbytes
                except Exception as e:
                    raise IOError(
                        f"Failed to calculate size for file '{file_name}' {e}."
                    ) from e

        return cumulative_size

    @staticmethod
    def convert_files_to_base64(file_paths: tuple | list) -> str:
        """
        Converts a list of files to base64-encoded strings and returns them as a JSON string.

        Args:
            file_paths (tuple or list): A tuple of file paths to be converted.

        Returns:
            str: A JSON string where file names are keys and base64-encoded content is values.

        Raises:
            IOError: If a file cannot be read or processed.
        """
        base64_encoded_files = {}
        used_names = set()
        for file_path in file_paths:
            try:
                if os.path.isfile(file_path):
                    file_name = os.path.basename(file_path)
                    stem, suffix = os.path.splitext(file_name)
                    index = 1
                    while file_name.casefold() in used_names:
                        file_name = f'{stem} ({index}){suffix}'
                        index += 1
                    used_names.add(file_name.casefold())
                    with open(file_path, "rb") as file:
                        encoded_string = base64.b64encode(file.read()).decode("utf-8")
                        base64_encoded_files[file_name] = encoded_string
            except Exception as e:
                raise IOError(f"Failed to process file '{file_path}'. {e}") from e

        return json.dumps(base64_encoded_files)

    @staticmethod
    def convert_base64_to_files(base64_json: dict) -> dict:
        """
        Converts a JSON string with base64-encoded file content to a dictionary of file-like objects.

        Args:
            base64_json (str): A JSON string where file names are keys and base64-encoded content is values.

        Returns:
            dict: A dictionary where keys are file names, and values are BytesIO objects containing the decoded file data.
        """
        file_objects = {}
        try:
            base64_data = json.loads(base64_json)
            for file_name, encoded_content in base64_data.items():
                decoded_content = base64.b64decode(encoded_content)
                file_objects[file_name] = io.BytesIO(decoded_content)
        except Exception as e:
            raise IOError(f"Error processing base64 JSON. {e}") from e

        return file_objects

    @staticmethod
    def get_image_size(img: Image.Image | bytes) -> int:
        """
        Calculate the size of an image in bytes.

        Args:
            img (Image.Image | bytes): The image to calculate the size for.

        Returns:
            int: The size of the image in bytes.

        Raises:
            IOError: If the image cannot be processed or saved.
        """
        try:
            if isinstance(img, bytes):
                size_in_bytes = len(img)
            if isinstance(img, Image.Image):
                size_in_bytes = len(ClipboardManager.convert_image_to_png_bytes(img))

            return size_in_bytes
        except Exception as e:
            raise IOError(f"Failed to calculate the image size. {e}") from e

    @staticmethod
    def convert_image_to_png_bytes(img: Image.Image) -> bytes:
        with io.BytesIO() as buffer:
            img.save(buffer, format="PNG")
            return buffer.getvalue()

    @staticmethod
    def convert_image_to_base64(img: Image.Image | bytes) -> str:
        """
        Converts an image to a base64-encoded string.

        Args:
            img (Image.Image | bytes): The image to be converted.

        Returns:
            str: The base64-encoded string representation of the image.

        Raises:
            IOError: If the image cannot be processed or saved.
        """
        try:
            if isinstance(img, bytes):
                base64_string = base64.b64encode(img).decode("utf-8")
            if isinstance(img, Image.Image):
                base64_string = base64.b64encode(
                    ClipboardManager.convert_image_to_png_bytes(img)
                ).decode("utf-8")

            return base64_string
        except Exception as e:
            raise IOError(f"Failed to convert the image to base64. {e}") from e

    @staticmethod
    def convert_base64_to_image(base64_img: str) -> Image.Image:
        """
        Converts a base64-encoded string to a PIL Image object.

        Args:
            base64_img (str): The base64-encoded string to be converted.

        Returns:
            Image.Image: A PIL Image object representing the decoded image.

        Raises:
            ValueError: If the base64 string is invalid.
            IOError: If the image cannot be processed.
        """
        try:
            # Decode the base64 string
            image_data = base64.b64decode(base64_img)
        except base64.binascii.Error as e:
            raise ValueError("Invalid base64 string.") from e

        try:
            # Load the image from the decoded bytes
            with io.BytesIO(image_data) as image_stream:
                image = Image.open(image_stream)
                image.load()
            return image
        except IOError as e:
            raise IOError(f"Failed to process the image. {e}") from e
