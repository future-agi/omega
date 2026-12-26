/**
 * The part of the `omega web` page that takes a picture: chosen, pasted or dropped. It draws the picture anew in the
 * browser before anything is sent. So it has the size that a model works with, it stands the way the camera meant it,
 * and nothing goes along that the file says beside the picture, such as the place where a photo was taken. The file
 * itself stays as it is.
 */

/** The characters a picture can have when it is sent, about 1.4 MB. web-conversations.ts refuses a longer one. */
export const WEB_PICTURE_MAX = 2_000_000;
/** The longest side in pixels. Larger ones are made smaller by the model's provider anyway. */
const PICTURE_SIDE = 2_000;

/** Stands behind the script of the conversation, in the same `<script>`. */
export const WEB_PAGE_PICTURE = String.raw`
  function sayBelow(words) { log.appendChild(textElement("div", "meta note", words)); log.scrollTop = log.scrollHeight; }
  function drawn(url) {
    return new Promise(function(done, failed) {
      const picture = new Image();
      picture.onload = function() { done(picture); }; picture.onerror = failed; picture.src = url;
    });
  }
  let isNarrow = false; // whether the picture that was drawn last lost its small letters
  // Gives "" when it stays too large, and fails when the file is no picture that this browser knows.
  async function smallPicture(file) {
    const picture = await drawn(await blobAsDataUrl(file));
    const longest = Math.max(picture.naturalWidth, picture.naturalHeight);
    if (!longest) throw new Error("a picture without a size");
    const isPhoto = /^image\/(?:jpeg|heic|heif|avif)$/.test(file.type);
    for (const side of [${String(PICTURE_SIDE)}, 1400, 1000, 700]) {
      const scale = Math.min(1, side / longest), canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(picture.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(picture.naturalHeight * scale));
      const pen = canvas.getContext("2d");
      pen.imageSmoothingQuality = "high";
      pen.drawImage(picture, 0, 0, canvas.width, canvas.height);
      // A long page or a wide panorama: the longest side has to fit, and the other one becomes too small for letters.
      isNarrow = scale < 0.5 && Math.min(canvas.width, canvas.height) < 600;
      // Small letters stay sharp in a PNG, and what is transparent stays so.
      const exact = isPhoto ? "" : canvas.toDataURL("image/png");
      if (exact && exact.length <= ${String(WEB_PICTURE_MAX)}) return exact;
      pen.globalCompositeOperation = "destination-over"; pen.fillStyle = "#fff"; // a JPEG has no transparency
      pen.fillRect(0, 0, canvas.width, canvas.height);
      for (const quality of [0.9, 0.75, 0.6]) {
        const url = canvas.toDataURL("image/jpeg", quality);
        if (url.length <= ${String(WEB_PICTURE_MAX)}) return url;
      }
    }
    return "";
  }
  let picturesTaken = 0, preparing = null; // preparing: the picture that is being drawn, true once it can be sent
  function setPicture(url) {
    pendingImage = url || null; attach.textContent = url ? "📎✓" : "📎";
    attach.title = url ? "A picture goes with your message. Click to take it out." : "Attach an image";
    attach.ariaLabel = attach.title;
  }
  /** Takes out the picture that waits for the message. False: there was none. */
  function dropPicture() {
    if (!pendingImage && !preparing) return false;
    picturesTaken += 1; preparing = null; setPicture(""); return true;
  }
  function takePicture(file) {
    const mine = picturesTaken += 1;
    setPicture(""); attach.textContent = "📎…";
    preparing = smallPicture(file).catch(function() { return null; }).then(function(url) {
      if (mine !== picturesTaken) return false; // another one was chosen since, or this one was taken out
      preparing = null; setPicture(url);
      if (url === null) sayBelow("This browser cannot read that file as a picture. Save it as JPEG or PNG, and attach it again.");
      if (url && isNarrow) sayBelow("That picture is very long. It was made smaller to send it, so small text in it may not be readable. Better attach only the part that matters.");
      if (url === "") sayBelow("That picture cannot be made small enough to send. Cut out the part that matters, and attach that.");
      return Boolean(url);
    });
  }
  function takeFirstPicture(files) {
    const pictures = Array.from(files || []).filter(function(file) { return /^image\//.test(file.type); });
    if (pictures.length > 1) sayBelow("One picture goes with each message. The first one is attached.");
    if (pictures.length) takePicture(pictures[0]);
    return pictures.length > 0;
  }
  input.addEventListener("paste", function(e) {
    const data = e.clipboardData, types = Array.from((data && data.types) || []);
    // Text copied from a document or a table comes with a picture of itself. There the text is meant.
    if (!data || (types.includes("text/plain") && types.includes("text/html"))) return;
    if (takeFirstPicture(data.files)) e.preventDefault();
  });
  // Without these two, a browser opens a dropped file in place of the page.
  function hasFiles(e) { return Array.from((e.dataTransfer && e.dataTransfer.types) || []).includes("Files"); }
  window.addEventListener("dragover", function(e) { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener("drop", function(e) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (!form.hidden && !takeFirstPicture(e.dataTransfer.files)) sayBelow("Only pictures can be attached here.");
  });
`;
