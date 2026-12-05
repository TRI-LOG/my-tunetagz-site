/**
 * ============================================================================
 * TuneTagZ Unified Google Sheets & Instant Email Notification Webhook
 * ============================================================================
 * 
 * Instructions for Setup in Google Sheets:
 * 1. Open your Google Sheet (e.g., "TuneTagz Orders").
 * 2. In the top menu, click Extensions > Apps Script.
 * 3. Delete any default code in Code.gs, paste this entire file, and click Save (Ctrl+S / Cmd+S).
 * 4. (Optional) Set your custom email in ADMIN_EMAIL below, or leave it blank to automatically
 *    use the Google account hosting this script.
 * 5. Click "Deploy" (top right) > "New deployment".
 * 6. Select type: "Web app".
 *    - Description: "TuneTagz Order Webhook v2"
 *    - Execute as: "Me"
 *    - Who has access: "Anyone" (important for customer checkouts)
 * 7. Click "Deploy", authorize permissions when prompted, and copy the "Web app URL".
 * 8. If you get a new Web app URL, paste it into window.TUNETAGZ_GOOGLE_SHEET_URL
 *    or GOOGLE_SHEET_WEBHOOK_URL in order.html.
 * ============================================================================
 */

// CONFIGURATION: Set your notification email or leave blank for auto-detection
var ADMIN_EMAIL = ""; // e.g. "tunetagz.official@gmail.com" or leave empty to auto-use your Google email
var SHEET_NAME = "Orders";
var DRIVE_FOLDER_NAME = "TuneTagz Orders Uploads";

// ---- Hardening limits -------------------------------------------------------
// Razorpay API keys are NOT stored in code. In the Apps Script editor go to
// Project Settings > Script properties and add:
//   RAZORPAY_KEY_ID      (use a restricted/read-only key if Razorpay offers one)
//   RAZORPAY_KEY_SECRET
var MAX_BODY_CHARS = 8000000;          // whole POST body (images are base64)
var MAX_ITEMS = 10;                    // keychains per order
var MAX_IMAGE_CHARS = 4000000;         // ~3 MB image once base64-decoded
var DAILY_ORDER_CAP = 150;             // orders accepted per day (spam brake)
var DAILY_EMAIL_CAP = 40;              // alert emails per day (protects MailApp quota)

/** Strip control chars and cap length. Always returns a string. */
function clean_(v, max) {
  if (v === null || v === undefined) return "";
  return String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").slice(0, max || 200);
}

/** Finite number, clamped; anything else becomes 0. */
function num_(v, max) {
  var n = Number(v);
  if (!isFinite(n) || n < 0) return 0;
  return Math.min(n, max || 1000000);
}

/** Only genuine Spotify web URLs survive; everything else becomes "". */
function spotifyUrl_(v) {
  var u = clean_(v, 300).trim();
  return /^https:\/\/open\.spotify\.com\/(intl-[a-z]{2,5}\/)?(track|playlist|album|artist|user)\/[A-Za-z0-9_\-]+(\?[A-Za-z0-9_=&%\-]*)?$/.test(u) ? u : "";
}

/** Accept only small png/jpeg/webp data URLs. SVG is rejected (script-capable). */
function imageDataUrl_(v) {
  if (typeof v !== "string" || v.length > MAX_IMAGE_CHARS) return "";
  var m = v.slice(0, 40).match(/^data:image\/(png|jpeg|webp);base64,/);
  return m ? v : "";
}

/** Neutralise spreadsheet formulas: text starting with = + - @ is stored as plain text. */
function cell_(v) {
  if (typeof v !== "string") return v;
  return /^[=+\-@\t\r]/.test(v) ? "'" + v : v;
}

/** HTML-escape every string inside an object/array (deep copy). */
function escapeDeep_(v) {
  if (typeof v === "string") {
    return v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  if (Array.isArray(v)) return v.map(escapeDeep_);
  if (v && typeof v === "object") {
    var o = {};
    for (var k in v) { if (Object.prototype.hasOwnProperty.call(v, k)) o[k] = escapeDeep_(v[k]); }
    return o;
  }
  return v;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** Counts events per IST day in Script Properties; returns false once the cap is hit. */
function underDailyCap_(name, cap) {
  var props = PropertiesService.getScriptProperties();
  var key = name + "_" + Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyyMMdd");
  var n = Number(props.getProperty(key) || 0);
  if (n >= cap) return false;
  props.setProperty(key, String(n + 1));
  return true;
}

/**
 * Asks Razorpay itself whether this payment really succeeded. The browser's
 * claim is never trusted. Returns {ok, amount, reason}.
 */
function verifyRazorpayPayment_(paymentId) {
  if (!/^pay_[A-Za-z0-9]{8,30}$/.test(paymentId)) return { ok: false, reason: "malformed payment id" };
  var props = PropertiesService.getScriptProperties();
  var keyId = props.getProperty("RAZORPAY_KEY_ID");
  var keySecret = props.getProperty("RAZORPAY_KEY_SECRET");
  if (!keyId || !keySecret) return { ok: false, reason: "Razorpay keys not set in Script properties" };
  try {
    var res = UrlFetchApp.fetch("https://api.razorpay.com/v1/payments/" + paymentId, {
      method: "get",
      headers: { Authorization: "Basic " + Utilities.base64Encode(keyId + ":" + keySecret) },
      muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) return { ok: false, reason: "Razorpay HTTP " + res.getResponseCode() };
    var p = JSON.parse(res.getContentText());
    if (p.status !== "captured") return { ok: false, reason: "status=" + p.status };
    if (p.currency !== "INR") return { ok: false, reason: "currency=" + p.currency };
    return { ok: true, amount: Number(p.amount) / 100 };
  } catch (err) {
    return { ok: false, reason: "verify error" };
  }
}

/** Builds a trusted copy of the browser payload. Nothing from the client is used as-is. */
function sanitizePayload_(raw) {
  var orderId = clean_(raw.orderId, 40);
  if (!/^[A-Za-z0-9\-]{3,40}$/.test(orderId)) {
    orderId = "TZ-" + Math.floor(10000 + Math.random() * 90000);
  }
  var phone = clean_(raw.phone, 20).replace(/[^0-9+\s\-]/g, "");
  var pincode = clean_(raw.pincode, 10).replace(/[^0-9A-Za-z\s\-]/g, "");

  var rawItems = (Array.isArray(raw.items) && raw.items.length > 0) ? raw.items : [raw];
  var items = [];
  for (var i = 0; i < Math.min(rawItems.length, MAX_ITEMS); i++) {
    var it = rawItems[i] || {};
    items.push({
      itemNumber: num_(it.itemNumber, 100) || (i + 1),
      totalUnits: num_(it.totalUnits, 100) || Math.min(rawItems.length, MAX_ITEMS),
      unitLabel: clean_(it.unitLabel, 20),
      productKey: clean_(it.productKey, 20),
      productName: clean_(it.productName, 80),
      finish: clean_(it.finish, 80),
      quantity: Math.max(1, Math.min(num_(it.quantity, 50), 50)),
      unitBasePrice: num_(it.unitBasePrice, 100000),
      unitTotalPrice: num_(it.unitTotalPrice, 100000),
      spotifySource: clean_(it.spotifySource, 60),
      songTitle: clean_(it.songTitle || it.song, 150),
      artist: clean_(it.artist, 150),
      spotifyUrl: spotifyUrl_(it.spotifyUrl),
      song2: clean_(it.song2, 150),
      spotifyUrl2: spotifyUrl_(it.spotifyUrl2),
      backCustomization: ["none", "text", "image"].indexOf(it.backCustomization) >= 0 ? it.backCustomization : "none",
      backText: clean_(it.backText || it.engrave, 120),
      backTextSize: clean_(it.backTextSize || it.textSize, 12),
      engrave2: clean_(it.engrave2, 120),
      hasNfc: it.hasNfc === true,
      hasGiftBox: it.hasGiftBox === true,
      isDuoSeparate: it.isDuoSeparate === true,
      uploadedCodeName: clean_(it.uploadedCodeName, 80),
      uploadedBackImgName: clean_(it.uploadedBackImgName, 80),
      uploadedCodeImg: imageDataUrl_(it.uploadedCodeImg),
      uploadedBackImg: imageDataUrl_(it.uploadedBackImg)
    });
  }

  return {
    orderId: orderId,
    customerName: clean_(raw.customerName, 100),
    phone: phone,
    streetAddress: clean_(raw.streetAddress, 200),
    city: clean_(raw.city, 80),
    pincode: pincode,
    fullAddress: clean_(raw.fullAddress || raw.address, 400),
    claimedTotal: num_(raw.totalAmount, 1000000),
    itemsSummary: clean_(raw.itemsSummary, 3000),
    channel: clean_(raw.channel || raw.paymentMethod, 60) || "Online Order",
    razorpayPaymentId: clean_(raw.razorpayPaymentId, 40),
    createdAt: Utilities.formatDate(new Date(), "Asia/Kolkata", "dd/MM/yyyy, hh:mm:ss a"),
    items: items
  };
}

/**
 * HTTP POST Handler - Receives order JSON from TuneTagz website
 */
function doPost(e) {
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return json_({ status: "error", message: "No post data received" });
    }
    if (e.postData.contents.length > MAX_BODY_CHARS) {
      return json_({ status: "error", message: "Payload too large" });
    }

    var parsed;
    try { parsed = JSON.parse(e.postData.contents); } catch (pe) {
      return json_({ status: "error", message: "Invalid JSON" });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return json_({ status: "error", message: "Invalid payload" });
    }

    lock.waitLock(25000); // one order at a time: no interleaved rows, no duplicate-payment race
    locked = true;

    var payload = sanitizePayload_(parsed);

    // Payment status is decided HERE, never by the browser.
    var paymentVerified = false;
    payload.totalAmount = payload.claimedTotal;
    payload.paymentStatus = "Pending Verification";
    if (payload.razorpayPaymentId) {
      var props = PropertiesService.getScriptProperties();
      if (props.getProperty("pay_" + payload.razorpayPaymentId)) {
        return json_({ status: "success", duplicate: true, orderId: payload.orderId, unitsLogged: 0 });
      }
      var v = verifyRazorpayPayment_(payload.razorpayPaymentId);
      if (v.ok) {
        paymentVerified = true;
        payload.channel = "Razorpay Online Payment";
        payload.totalAmount = v.amount;
        payload.paymentStatus = "PAID (Razorpay: " + payload.razorpayPaymentId + ")" +
          (Math.abs(v.amount - payload.claimedTotal) > 1 && payload.claimedTotal > 0
            ? " | CHECK AMOUNT: paid \u20B9" + v.amount + " vs cart \u20B9" + payload.claimedTotal : "");
        props.setProperty("pay_" + payload.razorpayPaymentId, payload.orderId);
      } else {
        payload.paymentStatus = "UNVERIFIED payment claim (" + v.reason + "): " + payload.razorpayPaymentId;
      }
    }

    // Spam brake applies to unverified orders only, so junk can never block a real paid order.
    if (!paymentVerified && !underDailyCap_("orders", DAILY_ORDER_CAP)) {
      return json_({ status: "error", message: "Order intake paused (daily limit). Please use WhatsApp." });
    }

    var sheet = getOrCreateOrdersSheet();
    var driveFolder = getOrCreateDriveFolder();

    var processedItems = [];

    // Iterate through each keychain item in the order
    // (If multiple different keychains were in cart, each is added as its own row with the SAME order number)
    var items = payload.items;

    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var itemNum = it.itemNumber || (i + 1);
      var totalUnits = it.totalUnits || items.length;
      var unitLabel = it.unitLabel || (itemNum + " of " + totalUnits);

      // Save uploaded Spotify code image to Google Drive if present
      var codeImgDriveUrl = "";
      if (it.uploadedCodeImg && it.uploadedCodeImg.indexOf("data:image") === 0) {
        var codeFileName = safeFileName_(payload.orderId + "_Item" + itemNum + "_SpotifyCode_" + (it.uploadedCodeName || "code.png"));
        codeImgDriveUrl = saveBase64ImageToDrive(it.uploadedCodeImg, codeFileName, driveFolder);
      } else if (it.uploadedCodeName) {
        codeImgDriveUrl = it.uploadedCodeName;
      }

      // Save uploaded metal back photo to Google Drive if present
      var backImgDriveUrl = "";
      if (it.uploadedBackImg && it.uploadedBackImg.indexOf("data:image") === 0) {
        var backFileName = safeFileName_(payload.orderId + "_Item" + itemNum + "_BackPhoto_" + (it.uploadedBackImgName || "back_photo.png"));
        backImgDriveUrl = saveBase64ImageToDrive(it.uploadedBackImg, backFileName, driveFolder);
      } else if (it.uploadedBackImgName) {
        backImgDriveUrl = it.uploadedBackImgName;
      }

      // Format clean back customization string
      var backCustomType = it.backCustomization || "none";
      var backDesc = "None (Plain / Standard Art)";
      if (backCustomType === "text") {
        backDesc = "Text Engraving: \"" + (it.backText || it.engrave || "") + "\" (" + (it.backTextSize || it.textSize || "18px") + ")";
      } else if (backCustomType === "image") {
        backDesc = "Custom Image: " + (it.uploadedBackImgName || "Photo Uploaded");
      }

      // Construct complete spreadsheet row (33 comprehensive columns)
      var row = [
        payload.createdAt || new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }), // 1. Timestamp (IST)
        payload.orderId || "TZ-N/A",                                                           // 2. Order ID (SAME for all keychains)
        unitLabel,                                                                             // 3. Keychain Unit #
        payload.customerName || "",                                                            // 4. Customer Name
        payload.phone || "",                                                                   // 5. Customer Phone Number
        payload.streetAddress || "",                                                           // 6. Delivery Street Address
        payload.city || "",                                                                    // 7. City
        payload.pincode || "",                                                                 // 8. Pincode
        payload.fullAddress || payload.address || "",                                          // 9. Full Shipping Address
        it.productName || "Spotify Keychain",                                                  // 10. Keychain Model Name
        it.productKey || "",                                                                   // 11. Product SKU / Key
        it.finish || "Standard",                                                               // 12. Finish / Tone
        it.quantity || 1,                                                                      // 13. Quantity
        it.unitBasePrice || 0,                                                                 // 14. Unit Base Price (₹)
        it.unitTotalPrice || 0,                                                                // 15. Item Subtotal (₹)
        it.spotifySource || (it.uploadedCodeImg ? "Custom Code Image" : "Spotify Link"),       // 16. Spotify Code Source
        it.songTitle || it.song || "",                                                         // 17. Spotify Song / Track Title
        it.artist || "",                                                                       // 18. Artist Name
        it.spotifyUrl || "",                                                                   // 19. Spotify Track URL
        codeImgDriveUrl ? (codeImgDriveUrl.indexOf("http") === 0 ? '=HYPERLINK("' + codeImgDriveUrl + '", "🖼️ View Code Image")' : codeImgDriveUrl) : "None", // 20. Code Image Link
        it.song2 || "",                                                                        // 21. Duo Tag 2 Song Title
        it.spotifyUrl2 || "",                                                                  // 22. Duo Tag 2 Spotify Link
        backCustomType.toUpperCase(),                                                          // 23. Back Customization Type
        it.backText || it.engrave || "",                                                       // 24. Back Engraved Text
        it.backTextSize || it.textSize || "",                                                  // 25. Back Text Font Size
        backImgDriveUrl ? (backImgDriveUrl.indexOf("http") === 0 ? '=HYPERLINK("' + backImgDriveUrl + '", "🖼️ View Back Photo")' : backImgDriveUrl) : (it.backCustomization === "none" ? "None" : ""), // 26. Back Photo Link
        it.engrave2 || "",                                                                     // 27. Duo Tag 2 Back Name
        it.hasNfc ? "YES (+₹80)" : "NO",                                                       // 28. Smart NFC Feature
        it.hasGiftBox ? "YES (+₹99)" : "NO",                                                   // 29. Luxury Gift Box
        payload.totalAmount || 0,                                                              // 30. Order Grand Total (₹)
        payload.channel || payload.paymentMethod || "Online Order",                            // 31. Payment / Checkout Channel
        payload.paymentStatus || "Pending Verification",                                       // 32. Payment Status
        JSON.stringify(rawItemForSheet_(it))                                                   // 33. Raw Item JSON (images stripped)
      ];

      // Neutralise formulas in every cell except our own Drive HYPERLINKs
      row = row.map(function (v, idx) {
        if ((idx === 19 || idx === 25) && typeof v === "string" && /^=HYPERLINK\("https:\/\/drive\.google\.com\//.test(v)) return v;
        return cell_(v);
      });

      sheet.appendRow(row);

      processedItems.push({
        unitLabel: unitLabel,
        productName: it.productName,
        finish: it.finish,
        unitPrice: it.unitTotalPrice,
        songTitle: it.songTitle || it.song,
        artist: it.artist,
        spotifyUrl: it.spotifyUrl,
        codeImgDriveUrl: codeImgDriveUrl,
        backDesc: backDesc,
        backImgDriveUrl: backImgDriveUrl,
        hasNfc: it.hasNfc,
        hasGiftBox: it.hasGiftBox,
        isDuoSeparate: it.isDuoSeparate,
        song2: it.song2,
        spotifyUrl2: it.spotifyUrl2,
        engrave2: it.engrave2
      });
    }

    // Send instant email notification with full order breakdown
    try {
      if (paymentVerified || underDailyCap_("emails", DAILY_EMAIL_CAP)) {
        sendOrderEmailNotification(payload, processedItems);
      }
    } catch (mailErr) {
      Logger.log("Email Notification Warning: " + mailErr.toString());
    }

    return json_({
      status: "success",
      orderId: payload.orderId,
      unitsLogged: items.length,
      paid: paymentVerified
    });

  } catch (err) {
    Logger.log("Fatal doPost Error: " + err.toString());
    return json_({ status: "error", error: "Internal error" }); // no stack/details to the caller
  } finally {
    if (locked) lock.releaseLock();
  }
}

function safeFileName_(name) {
  return String(name).replace(/[^A-Za-z0-9._\-]/g, "_").slice(0, 100);
}

function rawItemForSheet_(it) {
  var c = {};
  for (var k in it) { if (k !== "uploadedCodeImg" && k !== "uploadedBackImg") c[k] = it[k]; }
  return c;
}

/**
 * HTTP GET Handler - Diagnostic status page
 */
function doGet(e) {
  // Intentionally reveals nothing (no sheet name, counts or admin email).
  return ContentService.createTextOutput("TuneTagZ order endpoint").setMimeType(ContentService.MimeType.TEXT);
}

/**
 * Retrieves or creates the Orders sheet tab with formatted headers
 */
function getOrCreateOrdersSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME);

  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME, 0);
  }

  // Create header row if empty
  if (sheet.getLastRow() === 0) {
    var headers = [
      "Timestamp (IST)",
      "Order ID",
      "Keychain Unit #",
      "Customer Name",
      "Phone Number",
      "Street Address",
      "City",
      "Pincode",
      "Full Shipping Address",
      "Keychain Model",
      "Product SKU",
      "Finish / Tone",
      "Quantity",
      "Unit Base Price (₹)",
      "Item Total (₹)",
      "Spotify Code Source",
      "Song / Track Title",
      "Artist Name",
      "Spotify URL / Track Link",
      "Uploaded Code Image",
      "Duo Tag 2 Song Title",
      "Duo Tag 2 Spotify Link",
      "Back Customization Type",
      "Back Engraved Text",
      "Back Text Font Size",
      "Back Photo / Image",
      "Duo Tag 2 Back Name",
      "Smart NFC Feature",
      "Luxury Gift Box",
      "Order Grand Total (₹)",
      "Payment Channel",
      "Payment Status",
      "Raw Item JSON"
    ];

    sheet.appendRow(headers);

    // Format Header Row: TuneTagz Dark Green Palette
    var headerRange = sheet.getRange(1, 1, 1, headers.length);
    headerRange.setBackground("#072a1a");
    headerRange.setFontColor("#f1eada");
    headerRange.setFontWeight("bold");
    headerRange.setFontFamily("Segoe UI");
    headerRange.setFontSize(10);
    headerRange.setHorizontalAlignment("center");
    headerRange.setVerticalAlignment("middle");
    sheet.setRowHeight(1, 38);
    sheet.setFrozenRows(1);
    sheet.setFrozenColumns(2); // Freeze Timestamp and Order ID
  }

  return sheet;
}

/**
 * Retrieves or creates a Google Drive folder for order image uploads
 */
function getOrCreateDriveFolder() {
  try {
    var folders = DriveApp.getFoldersByName(DRIVE_FOLDER_NAME);
    if (folders.hasNext()) {
      return folders.next();
    }
    var folder = DriveApp.createFolder(DRIVE_FOLDER_NAME);
    folder.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    return folder;
  } catch (e) {
    Logger.log("Drive folder retrieval error: " + e.toString());
    return null;
  }
}

/**
 * Saves a Base64 data URL string directly to Google Drive as an image file
 */
function saveBase64ImageToDrive(base64Data, fileName, folder) {
  try {
    if (!folder) folder = getOrCreateDriveFolder();
    if (!folder) return "";

    var parts = base64Data.split(",");
    if (parts.length < 2) return "";

    var meta = parts[0];
    var data = parts[1];
    var mimeMatch = meta.match(/:(.*?);/);
    var mimeType = mimeMatch ? mimeMatch[1] : "";
    if (["image/png", "image/jpeg", "image/webp"].indexOf(mimeType) < 0) return "";

    var decodedBytes = Utilities.base64Decode(data);
    var blob = Utilities.newBlob(decodedBytes, mimeType, fileName);

    var file = folder.createFile(blob);
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    return file.getUrl();
  } catch (err) {
    Logger.log("Save Base64 to Drive error: " + err.toString());
    return fileName || "Image Saved";
  }
}

/**
 * Sends a rich, formatted HTML email notification to the store owner
 */
function sendOrderEmailNotification(rawPayload, rawItems) {
  // Everything below is rendered as HTML: escape all customer-supplied strings first.
  var payload = escapeDeep_(rawPayload);
  var items = escapeDeep_(rawItems);
  var recipient = ADMIN_EMAIL || Session.getActiveUser().getEmail();
  if (!recipient) return;

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheetUrl = ss.getUrl();

  var subject = "🎵 TuneTagZ New Order #" + rawPayload.orderId + " - " + rawPayload.customerName + " (₹" + rawPayload.totalAmount + ")";

  // Build items table HTML
  var itemsTableHtml = "";
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    itemsTableHtml += '<tr style="border-bottom:1px solid #1a3325;">' +
      '<td style="padding:12px; font-weight:bold; color:#22c55e;">#' + (i + 1) + ' (' + it.unitLabel + ')</td>' +
      '<td style="padding:12px;">' +
        '<strong style="font-size:15px; color:#f1eada;">' + it.productName + '</strong><br/>' +
        '<span style="color:#94a3b8; font-size:12px;">Tone: ' + it.finish + '</span><br/>' +
        (it.songTitle ? '🎵 <b>' + it.songTitle + '</b> ' + (it.artist ? '— ' + it.artist : '') + '<br/>' : '') +
        (it.spotifyUrl ? '🔗 <a href="' + it.spotifyUrl + '" style="color:#22c55e; text-decoration:none;">Spotify Link ↗</a><br/>' : '') +
        (it.codeImgDriveUrl && it.codeImgDriveUrl.indexOf("http") === 0 ? '📁 <a href="' + it.codeImgDriveUrl + '" style="color:#38bdf8; text-decoration:none;">View Uploaded Code Image ↗</a><br/>' : '') +
        (it.isDuoSeparate ? '<div style="background:rgba(244,63,94,0.1); padding:6px; border-radius:4px; margin-top:4px;">' +
          '<b>Tag 2:</b> ' + (it.song2 || '') + (it.spotifyUrl2 ? ' (<a href="' + it.spotifyUrl2 + '" style="color:#f43f5e;">Link ↗</a>)' : '') + '<br/>' +
          (it.engrave2 ? '<b>Tag 2 Back:</b> "' + it.engrave2 + '"' : '') +
        '</div>' : '') +
      '</td>' +
      '<td style="padding:12px; font-size:13px; color:#cbd5e1;">' +
        it.backDesc + '<br/>' +
        (it.backImgDriveUrl && it.backImgDriveUrl.indexOf("http") === 0 ? '<a href="' + it.backImgDriveUrl + '" style="color:#38bdf8; text-decoration:none;">🖼️ Open High-Res Back Photo ↗</a><br/>' : '') +
        (it.hasNfc ? '<span style="color:#f59e0b;">📶 Smart NFC (+₹80)</span><br/>' : '') +
        (it.hasGiftBox ? '<span style="color:#eab308;">🎁 Gift Box (+₹99)</span>' : '') +
      '</td>' +
      '<td style="padding:12px; text-align:right; font-weight:bold; color:#f1eada; font-size:15px;">₹' + it.unitPrice + '</td>' +
    '</tr>';
  }

  var htmlBody = '<!DOCTYPE html><html><body style="font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,sans-serif; background:#020a06; color:#f1eada; margin:0; padding:24px;">' +
    '<div style="max-width:680px; margin:0 auto; background:#051810; border:1px solid #166534; border-radius:8px; overflow:hidden; box-shadow:0 8px 30px rgba(0,0,0,0.6);">' +
      '<div style="background:linear-gradient(135deg, #072a1a, #0d4a2b); padding:24px 28px; border-bottom:2px solid #22c55e;">' +
        '<h1 style="margin:0; font-size:24px; color:#22c55e; letter-spacing:0.04em;">TuneTagZ Order Recorded</h1>' +
        '<div style="color:rgba(241,234,218,0.8); font-size:13px; margin-top:6px;">Order ID: <strong style="color:#fff; font-size:15px;">' + payload.orderId + '</strong> • ' + payload.createdAt + '</div>' +
      '</div>' +
      
      '<div style="padding:24px 28px;">' +
        '<div style="background:#030f09; border:1px solid rgba(241,234,218,0.1); border-radius:6px; padding:16px 20px; margin-bottom:22px;">' +
          '<h3 style="margin:0 0 10px; font-size:14px; text-transform:uppercase; color:#22c55e; letter-spacing:0.05em;">Customer & Delivery Details</h3>' +
          '<table style="width:100%; font-size:13px; color:#cbd5e1; border-collapse:collapse;">' +
            '<tr><td style="padding:4px 0; width:130px; color:#94a3b8;">Customer Name:</td><td style="padding:4px 0; font-weight:bold; color:#fff;">' + payload.customerName + '</td></tr>' +
            '<tr><td style="padding:4px 0; color:#94a3b8;">Phone:</td><td style="padding:4px 0;"><a href="tel:' + payload.phone + '" style="color:#22c55e; text-decoration:none; font-weight:bold;">' + payload.phone + '</a> (<a href="https://wa.me/91' + payload.phone.replace(/[^0-9]/g, '') + '" style="color:#22c55e; text-decoration:none;">Open WhatsApp ↗</a>)</td></tr>' +
            '<tr><td style="padding:4px 0; color:#94a3b8;">Shipping Address:</td><td style="padding:4px 0; color:#f1eada;">' + (payload.fullAddress || payload.address) + '</td></tr>' +
            '<tr><td style="padding:4px 0; color:#94a3b8;">Checkout Channel:</td><td style="padding:4px 0; color:#e2e8f0;">' + (payload.channel || payload.paymentMethod || 'Online Checkout') + '</td></tr>' +
            '<tr><td style="padding:4px 0; color:#94a3b8;">Payment Status:</td><td style="padding:4px 0; font-weight:bold; color:#22c55e;">' + (payload.paymentStatus || 'Pending Verification') + '</td></tr>' +
          '</table>' +
        '</div>' +

        '<h3 style="margin:0 0 12px; font-size:14px; text-transform:uppercase; color:#22c55e; letter-spacing:0.05em;">Ordered Keychain Items (' + items.length + ')</h3>' +
        '<table style="width:100%; border-collapse:collapse; margin-bottom:20px;">' +
          '<thead><tr style="background:#072a1a; color:#22c55e; font-size:11px; text-transform:uppercase; letter-spacing:0.05em;">' +
            '<th style="padding:8px 12px; text-align:left;">#</th>' +
            '<th style="padding:8px 12px; text-align:left;">Keychain / Spotify Code</th>' +
            '<th style="padding:8px 12px; text-align:left;">Back & Features</th>' +
            '<th style="padding:8px 12px; text-align:right;">Subtotal</th>' +
          '</tr></thead>' +
          '<tbody>' + itemsTableHtml + '</tbody>' +
        '</table>' +

        '<div style="text-align:right; padding:16px 0; border-top:1px dashed rgba(241,234,218,0.2); font-size:18px;">' +
          'Total Order Amount: <strong style="color:#22c55e; font-size:24px;">₹' + payload.totalAmount + '</strong>' +
          '<div style="font-size:11px; color:#94a3b8; margin-top:4px;">Includes Free Tracked Shipping Across India</div>' +
        '</div>' +

        '<div style="margin-top:24px; text-align:center;">' +
          '<a href="' + sheetUrl + '" style="display:inline-block; background:#22c55e; color:#030c07; text-decoration:none; font-weight:bold; font-size:13px; padding:12px 24px; border-radius:4px; text-transform:uppercase; letter-spacing:0.06em;">Open Orders in Google Sheets ↗</a>' +
        '</div>' +
      '</div>' +

      '<div style="background:#020a06; padding:16px 28px; text-align:center; font-size:11px; color:rgba(241,234,218,0.5); border-top:1px solid rgba(241,234,218,0.08);">' +
        'TuneTagZ Production Notification System • Automatically logged to Google Sheets' +
      '</div>' +
    '</div></body></html>';

  MailApp.sendEmail({
    to: recipient,
    subject: subject,
    htmlBody: htmlBody,
    body: "New TuneTagz Order #" + rawPayload.orderId + "\n\nCustomer: " + rawPayload.customerName + " (" + rawPayload.phone + ")\nAddress: " + rawPayload.fullAddress + "\nPayment: " + rawPayload.paymentStatus + "\nTotal: ₹" + rawPayload.totalAmount + "\n\n" + (rawPayload.itemsSummary || "") + "\n\nView Sheet: " + sheetUrl
  });
}

/**
 * Quick Test Function: Run directly from Apps Script editor to test spreadsheet and email
 */
function testSync() {
  var samplePayload = {
    orderId: "TZ-99999",
    customerName: "Test Customer",
    phone: "9876543210",
    streetAddress: "123 Music Boulevard, Suite 4B",
    city: "Mumbai",
    pincode: "400001",
    fullAddress: "123 Music Boulevard, Suite 4B, Mumbai - 400001",
    totalAmount: 518,
    channel: "WhatsApp Checkout",
    paymentStatus: "Pending Verification",
    createdAt: new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }),
    items: [
      {
        itemNumber: 1,
        totalUnits: 2,
        unitLabel: "1 of 2",
        productKey: "mtl001",
        productName: "Spotify Metal Tag",
        finish: "Metallic Edition",
        quantity: 1,
        unitBasePrice: 169,
        unitTotalPrice: 219,
        spotifySource: "Spotify Track Link",
        songTitle: "Blinding Lights",
        artist: "The Weeknd",
        spotifyUrl: "https://open.spotify.com/track/0VjIjW4GlUZAMYd2vXMi3b",
        backCustomization: "text",
        backText: "Sneha & Arjun • 14.02.2024",
        backTextSize: "18px",
        hasNfc: false,
        hasGiftBox: false
      },
      {
        itemNumber: 2,
        totalUnits: 2,
        unitLabel: "2 of 2",
        productKey: "spt001",
        productName: "Spotify Code Tag",
        finish: "Matte Black + Silk Gold PLA",
        quantity: 1,
        unitBasePrice: 249,
        unitTotalPrice: 299,
        spotifySource: "Custom Uploaded Image",
        uploadedCodeName: "custom_code_qr.png",
        backCustomization: "none",
        backText: "",
        hasNfc: false,
        hasGiftBox: false
      }
    ]
  };

  var fakeEvent = { postData: { contents: JSON.stringify(samplePayload) } };
  var res = doPost(fakeEvent);
  Logger.log("Test Output: " + res.getContent());
}
