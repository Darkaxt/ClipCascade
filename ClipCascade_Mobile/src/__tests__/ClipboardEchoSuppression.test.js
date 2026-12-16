import {
  clearClipboardEchoSuppression,
  isLocalClipboardImageUri,
} from '../ClipboardEchoSuppression';

describe('clipboard echo identification', () => {
  test("identifies only the app's own cached clipboard image", () => {
    expect(
      isLocalClipboardImageUri(
        'content://com.darkaxt.clipcascade.fileprovider/my_cache/clipboard_image_1734370000000.png',
      ),
    ).toBe(true);
    // An unrelated screenshot or another app's image is never an echo.
    expect(
      isLocalClipboardImageUri(
        'content://com.android.providers.media.documents/document/image%3A42',
      ),
    ).toBe(false);
    expect(
      isLocalClipboardImageUri(
        'content://com.other.app.fileprovider/my_cache/clipboard_image_1.png',
      ),
    ).toBe(false);
    expect(
      isLocalClipboardImageUri(
        'content://com.darkaxt.clipcascade.fileprovider/my_cache/screenshot.png',
      ),
    ).toBe(false);
    expect(isLocalClipboardImageUri(undefined)).toBe(false);
  });

  test('clears the stored keys of the old time-window suppression', async () => {
    const storage = { clipboardEchoSuppressionType: 'image' };
    await clearClipboardEchoSuppression({
      setValue: async (key, value) => {
        storage[key] = value;
      },
    });
    expect(storage).toEqual({
      clipboardEchoSuppressionType: '',
      clipboardEchoSuppressionHash: '',
      clipboardEchoSuppressionUntil: '',
    });
  });
});
