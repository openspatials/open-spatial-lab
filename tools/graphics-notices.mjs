// Two messages that Chrome itself writes on a computer without a graphics card. A check that wants a quiet console leaves
// out exactly these, by their whole text. Everything else still counts. One limit: Chrome writes the ReadPixels message for
// any visible canvas there, and also when a page reads pixels back itself. The text is the same, so a check that leaves it
// out does not notice a page that begins to do that.
const NOTICES = [
  /^\[GroupMarkerNotSet\(crbug\.com\/242999\)!:[0-9A-F]+\]Automatic fallback to software WebGL has been deprecated\. Please use the --enable-unsafe-swiftshader \(about:flags#enable-unsafe-swiftshader\) flag to opt in to lower security guarantees for trusted content\.$/,
  /^\[\.WebGL-0x[0-9a-f]+\]GL Driver Message \(OpenGL, Performance, GL_CLOSE_PATH_NV, High\): GPU stall due to ReadPixels( \(this message will no longer repeat\))?$/,
];

/** Whether a console message ({ type, text }) is one of the two. */
export const isGraphicsNotice = ({ type, text }) => ["warn", "warning"].includes(type) && NOTICES.some((notice) => notice.test(text));
