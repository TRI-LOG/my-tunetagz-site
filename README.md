# 🎵 TuneTagz

**Personalised Spotify keychains.** Customers paste a Spotify link, preview their scannable Spotify Code on a metal tag, optionally add back engraving or an NFC chip, and pay online or via WhatsApp. Orders land in a Google Sheet and in the owner's inbox.

**Live site:** <https://tri-log.github.io/my-tunetagz-site/> · **Order page:** [`order.html`](https://tri-log.github.io/my-tunetagz-site/order.html?product=mtl001)

![Static site](https://img.shields.io/badge/site-static%20HTML%2FCSS%2FJS-1DB954)
![Hosting](https://img.shields.io/badge/hosting-GitHub%20Pages-181717)
![Payments](https://img.shields.io/badge/payments-Razorpay-0C2451)
![Backend](https://img.shields.io/badge/backend-Google%20Apps%20Script-4285F4)

---

## Table of contents

1. [What it does](#what-it-does)
2. [Products and pricing](#products-and-pricing)
3. [Architecture](#architecture)
4. [Order flow](#order-flow)
5. [Payment verification](#payment-verification)
6. [Repository layout](#repository-layout)
7. [Local development](#local-development)
8. [Deployment and configuration](#deployment-and-configuration)
9. [Data model (Google Sheet)](#data-model-google-sheet)
10. [Security model](#security-model)
11. [Operations runbook](#operations-runbook)
12. [Roadmap](#roadmap)
13. [Contributing](#contributing)

---

## What it does

| Area | Details |
|---|---|
| **Storefront** | Landing page ([`index.html`](index.html)) with product gallery, posters, FAQ and structured data for SEO |
| **Customiser** | [`order.html`](order.html): paste a Spotify link, live-preview the real scannable code on the tag, track/playlist/album/artist support, Spotify oEmbed player |
| **Personalisation** | Back-side text engraving or custom image, optional NFC chip, optional gift box, separate customisation per tag on duo sets |
| **Cart** | Multi-item cart drawer ([`assets/js/cart.js`](assets/js/cart.js)), kept in the browser's localStorage |
| **Checkout** | Razorpay payment buttons (1 to 3 units, plain or with text engraving) or a WhatsApp order message |
| **Back office** | Google Sheet row per keychain, branded email alert per order, uploaded images stored in Google Drive |
| **3D preview** | [`keychain-3d.html`](keychain-3d.html) using Three.js |
| **PWA basics** | [`manifest.json`](manifest.json), `robots.txt`, `sitemap.xml` |

## Products and pricing

Only the **Spotify Metal Tag** is currently orderable. The other models are shown as *Coming Soon* and route to a WhatsApp waitlist.

| Model | Key | Status |
|---|---|---|
| Spotify Metal Tag | `mtl001` | ✅ In stock, launch offer ₹169 (was ₹279) |
| Spotify Code Tag | `spt001` | 🕒 Coming soon (batch opt-in) |
| Vinyl Record NFC Tag | `nfc001` | 🕒 Coming soon |
| Spotify Duo Set | `duo001` | 🕒 Coming soon |
| Rocky Keychain | `rky001` | 🕒 Coming soon |

Add-ons: back text engraving **+₹50**, back image **+₹99**, NFC chip **+₹80**, gift box **+₹99**, separate duo customisation **+₹99**. Maximum quantity per order is 3.

> Prices are defined in `order.html` and `assets/js/cart.js`. Razorpay buttons have fixed amounts configured in the Razorpay dashboard, so change both places together.

## Architecture

There is no server of our own. A static site talks to three external services.

```mermaid
flowchart LR
    subgraph Browser["Customer's browser"]
        IDX["index.html<br/>storefront"]
        ORD["order.html<br/>customiser + checkout"]
        CART["assets/js/cart.js<br/>cart (localStorage)"]
        IDX --> ORD
        ORD <--> CART
    end

    subgraph GH["GitHub Pages"]
        STATIC["Static files<br/>HTML / JS / images"]
    end

    subgraph Ext["Third-party services"]
        SPOT["Spotify<br/>oEmbed + scannable codes"]
        RZP["Razorpay<br/>payment buttons + API"]
        WA["WhatsApp<br/>wa.me deep link"]
    end

    subgraph Google["Google (owner's account)"]
        GAS["Apps Script web app<br/>backend/google-apps-script.js"]
        SHEET[("Google Sheet<br/>Orders tab")]
        DRIVE[("Drive folder<br/>uploaded images")]
        MAIL["MailApp<br/>owner alert email"]
        GAS --> SHEET
        GAS --> DRIVE
        GAS --> MAIL
    end

    STATIC --> Browser
    ORD -- "metadata + code image" --> SPOT
    ORD -- "pay" --> RZP
    ORD -- "chat order" --> WA
    ORD -- "POST order JSON" --> GAS
    GAS -- "GET /v1/payments/:id<br/>verify" --> RZP
```

**Design choices**

- **Static first.** No build step, no framework, no server to patch. Hosting is free and fast.
- **Google as the back office.** Sheets, Drive and email give the owner a ready-made order desk without a database.
- **Never trust the browser.** The site is public, so the Apps Script treats every request as hostile (see [Security model](#security-model)).

## Order flow

```mermaid
sequenceDiagram
    autonumber
    actor C as Customer
    participant O as order.html
    participant S as Spotify
    participant R as Razorpay
    participant G as Apps Script
    participant X as Sheet / Drive / Email
    actor W as Owner

    C->>O: Open order page (?product=mtl001)
    C->>O: Paste Spotify link
    O->>S: oEmbed + scannable code SVG
    S-->>O: Title, artist, code image
    O-->>C: Live preview on metal tag
    C->>O: Choose engraving / NFC / quantity
    Note over O: Payment buttons stay locked until a valid link is pasted
    C->>O: Click Razorpay button
    O->>O: Save pending order in localStorage
    C->>R: Pay
    R-->>O: Redirect back with razorpay_payment_id
    O->>G: POST order + payment id (no-cors)
    G->>G: Sanitise, cap, lock (see next diagram)
    G->>X: Append row(s), save images, send email
    X-->>W: Alert email + new sheet row
    O-->>C: Confirmation screen
```

**WhatsApp path:** instead of paying online, the customer is sent to `wa.me` with the order pre-filled. The order is still logged to the sheet as `Pending Verification`, and the owner confirms payment manually.

## Payment verification

The browser can claim anything, so **`PAID` is only ever written by the server** after Razorpay confirms the payment.

```mermaid
flowchart TD
    A["POST from browser"] --> B{"Body ≤ 8M chars<br/>valid JSON object?"}
    B -- no --> X1["Reject"]
    B -- yes --> C["Take script lock<br/>(one order at a time)"]
    C --> D["Sanitise payload<br/>whitelist fields, cap lengths,<br/>validate Spotify URLs and images"]
    D --> E{"Has razorpayPaymentId?"}
    E -- no --> P["Status: Pending Verification"]
    E -- yes --> F{"Payment id already used?"}
    F -- yes --> DUP["Return success, log nothing<br/>(replay ignored)"]
    F -- no --> G["GET Razorpay /v1/payments/:id"]
    G --> H{"status = captured<br/>and currency = INR?"}
    H -- yes --> I["Status: PAID<br/>amount = Razorpay's amount<br/>flag if cart total differs<br/>remember payment id"]
    H -- no --> J["Status: UNVERIFIED claim + reason"]
    P --> K{"Under daily cap?"}
    J --> K
    I --> L["Write rows"]
    K -- no --> X2["Reject: use WhatsApp"]
    K -- yes --> L
    L --> M{"Paid, or under<br/>daily email cap?"}
    M -- yes --> N["Send alert email"]
    M -- no --> Z["Skip email, row still logged"]
```

Statuses you will see in the sheet:

| Status | Meaning | Action |
|---|---|---|
| `PAID (Razorpay: pay_xxx)` | Razorpay confirmed the capture | Fulfil the order |
| `PAID … CHECK AMOUNT` | Paid, but the amount differs from the cart | Verify before shipping |
| `Pending Verification` | Chat/WhatsApp order, no payment yet | Confirm on WhatsApp |
| `UNVERIFIED payment claim (…)` | Browser sent a payment id Razorpay did not confirm | Do **not** ship; check the Razorpay dashboard |

## Repository layout

```text
.
├── index.html                  Storefront (public URL, keep at root)
├── order.html                  Customiser + checkout (public URL, keep at root)
├── keychain-3d.html            Three.js 3D preview
├── manifest.json               PWA manifest
├── robots.txt, sitemap.xml     SEO
├── assets/
│   ├── js/cart.js              Cart drawer and cart state
│   ├── vendor/                 three.min.js, OrbitControls.js
│   └── img/
│       ├── brand/              logo
│       ├── posters/            hero/poster images
│       ├── products/           product shots
│       └── customizer/         tag plate renders used by the live preview
├── backend/
│   └── google-apps-script.js   Order webhook (paste into Apps Script)
├── docs/
│   └── google-sheets-setup.md  Step-by-step backend setup
├── archive/                    Design sources and legacy files (not used by the site)
├── .github/
│   ├── workflows/ci.yml        Syntax, link and secret checks
│   ├── scripts/check_links.py
│   ├── ISSUE_TEMPLATE/, PULL_REQUEST_TEMPLATE.md
├── SECURITY.md, CONTRIBUTING.md
└── README.md
```

> **Why `index.html` and `order.html` stay at the root:** their URLs are public (shared links, search results, `sitemap.xml`). Moving them would break existing links.

## Local development

No build step.

```bash
git clone https://github.com/TRI-LOG/my-tunetagz-site.git
cd my-tunetagz-site
python3 -m http.server 8000
# open http://localhost:8000/ and http://localhost:8000/order.html?product=mtl001
```

Before opening a PR:

```bash
node --check backend/google-apps-script.js
node --check assets/js/cart.js
python3 .github/scripts/check_links.py
```

The same checks run in CI.

## Deployment and configuration

### 1. Frontend (GitHub Pages)

*Settings → Pages → Deploy from branch → `main` / root.* The site is served at `https://tri-log.github.io/my-tunetagz-site/`. `manifest.json` has `start_url` and `scope` set to `/my-tunetagz-site/`; change both if you move to a custom domain.

### 2. Backend (Google Apps Script)

Full walkthrough: [`docs/google-sheets-setup.md`](docs/google-sheets-setup.md). Short version:

1. Create a Google Sheet, then *Extensions → Apps Script*, and paste [`backend/google-apps-script.js`](backend/google-apps-script.js).
2. *Project Settings → Script properties*, add:

   | Property | Value |
   |---|---|
   | `RAZORPAY_KEY_ID` | Your Razorpay key id |
   | `RAZORPAY_KEY_SECRET` | Your Razorpay key secret |

3. *Deploy → New deployment → Web app*, **Execute as: Me**, **Who has access: Anyone**.
4. Copy the `/exec` URL into `GOOGLE_SHEET_WEBHOOK_URL` in [`order.html`](order.html).
5. Make one small real test payment and confirm the row says `PAID`.

### 3. Configuration reference

| Setting | Where | Notes |
|---|---|---|
| Webhook URL | `GOOGLE_SHEET_WEBHOOK_URL` in `order.html` (or `window.TUNETAGZ_GOOGLE_SHEET_URL`) | Public; rotate by redeploying |
| Razorpay button ids | `data-payment_button_id="pl_…"` in `order.html` | Public by design |
| Razorpay API keys | Apps Script **Script properties** | Secret; never in git |
| Alert email | `ADMIN_EMAIL` in the script (blank = script owner) | |
| Limits | `MAX_BODY_CHARS`, `MAX_ITEMS`, `MAX_IMAGE_CHARS`, `DAILY_ORDER_CAP`, `DAILY_EMAIL_CAP` | Top of the script |
| WhatsApp number | `wa.me/…` in `order.html` | |

## Data model (Google Sheet)

One row per keychain; all keychains in one checkout share the same Order ID.

```mermaid
erDiagram
    ORDER ||--|{ KEYCHAIN_ROW : "has 1..10"
    ORDER {
        string orderId "TZ-12345"
        string customerName
        string phone
        string fullAddress
        number totalAmount "Razorpay amount if paid"
        string paymentStatus "set by server"
        string channel
    }
    KEYCHAIN_ROW {
        string unitLabel "1 of 2"
        string productKey "mtl001"
        string finish
        number quantity
        string spotifyUrl "open.spotify.com only"
        string songTitle
        string backCustomization "none | text | image"
        string backText
        bool hasNfc
        bool hasGiftBox
        string rawItemJson "images stripped"
    }
    KEYCHAIN_ROW ||--o{ DRIVE_IMAGE : "uploads"
    DRIVE_IMAGE {
        string url "view-by-link"
        string mime "png | jpeg | webp"
    }
```

The sheet has 33 columns (timestamp, order id, customer, address, model, finish, quantity, prices, Spotify details, back customisation, NFC, gift box, totals, payment channel and status, raw JSON). The header row is created automatically on the first order.

## Security model

The site and the webhook URL are public, so the backend assumes every request is an attack.

| Threat | Mitigation |
|---|---|
| Forged "PAID" orders | Payment status is set only after the Razorpay API confirms a **captured INR** payment; ids are single-use |
| Spreadsheet formula injection (`=IMPORTDATA(…)`) | Every cell starting with `= + - @` is stored as text |
| HTML/link injection into the owner's email | All values escaped; only `https://open.spotify.com/…` links kept |
| Drive abuse | png/jpeg/webp only, size-capped, sanitised file names, SVG rejected |
| Flooding | Script lock, body/items/image caps, daily order and email caps (paid orders bypass the order cap) |
| Information leak | `doGet` returns one fixed line; errors return a generic message |
| Secrets in git | None committed; API keys live in Script properties; CI greps for key patterns |

Details, known limitations and how to report issues: [`SECURITY.md`](SECURITY.md).

## Operations runbook

| Situation | What to do |
|---|---|
| A customer paid but no row appeared | The `no-cors` post can fail silently. Check Razorpay dashboard, then add the order by hand |
| Row says `UNVERIFIED payment claim` | Do not ship. Look the payment id up in Razorpay; a keys-not-set reason means fix Script properties |
| Spam rows or bad traffic | Redeploy the script as a **New deployment**, update `GOOGLE_SHEET_WEBHOOK_URL`, archive the old deployment |
| No alert emails today | You hit `DAILY_EMAIL_CAP` or the Google mail quota; rows are still logged |
| Changing prices | Update `order.html`, `assets/js/cart.js` **and** the Razorpay buttons |
| Adding a new model | Add its key to the product tables in `order.html` and `cart.js`, add images under `assets/img/products/`, update `sitemap.xml` if it gets its own page |

## Roadmap

- [ ] Show the server's verification result to the customer (needs CORS-readable responses)
- [ ] Real backend or captcha for unpaid-order spam
- [ ] Move prices to a single config object shared by `order.html` and `cart.js`
- [ ] Split the 7,000-line `order.html` into modules (state, preview, checkout)
- [ ] Add a service worker so the PWA manifest is complete
- [ ] Enable the remaining models (Code Tag, NFC Vinyl, Duo Set, Rocky)
- [ ] Add browser tests for the order flow

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md). In short: branch → Conventional Commit → PR → squash merge, and CI must pass.

## Licence

© TuneTagz. All rights reserved. No licence is granted to copy or reuse the code, designs or images without permission. If you want to open-source parts of this project, add a `LICENSE` file first.
