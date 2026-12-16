// Echo suppression keys used by earlier versions (a 5 s type/hash window).
// They are only cleared now: a time window dropped unrelated images and fresh
// external copies of the same text. Local writes are identified instead by the
// native write-origin marker (text and images) and, for images, by the app's
// own clipboard cache URI below.
export const CLIPBOARD_ECHO_SUPPRESSION_TYPE_KEY =
  'clipboardEchoSuppressionType';
export const CLIPBOARD_ECHO_SUPPRESSION_HASH_KEY =
  'clipboardEchoSuppressionHash';
export const CLIPBOARD_ECHO_SUPPRESSION_UNTIL_KEY =
  'clipboardEchoSuppressionUntil';

export const clearClipboardEchoSuppression = async ({ setValue }) => {
  await setValue(CLIPBOARD_ECHO_SUPPRESSION_TYPE_KEY, '');
  await setValue(CLIPBOARD_ECHO_SUPPRESSION_HASH_KEY, '');
  await setValue(CLIPBOARD_ECHO_SUPPRESSION_UNTIL_KEY, '');
};

// NativeBridgeModule.copyBase64ImageToClipboardUsingCache writes inbound images
// as content://<applicationId>.fileprovider/<cache>/clipboard_image_<ms>.png.
const LOCAL_CLIPBOARD_IMAGE_URI =
  /^content:\/\/com\.darkaxt\.clipcascade[\w.]*\.fileprovider\/[^?#]*\/clipboard_image_\d+\.png$/;

export const isLocalClipboardImageUri = content =>
  typeof content === 'string' && LOCAL_CLIPBOARD_IMAGE_URI.test(content);
