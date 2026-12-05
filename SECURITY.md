# Security Policy

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's private reporting: *Security → Report a vulnerability* on this repository, or contact the maintainers directly. Expect an acknowledgement within a few days.

## Threat model (short version)

TuneTagz is a static site (GitHub Pages) plus a Google Apps Script web app. Everything shipped to the browser is public, including the web-app URL. So:

| Asset | Risk | Control |
|---|---|---|
| Order sheet and customer PII (name, phone, address) | Formula injection, spam, data exfiltration | Every cell is sanitised (`cell_`), fields are whitelisted and length-capped, `doGet` reveals nothing |
| Payment status | Forged "PAID" orders | Status is decided **only** server-side by calling the Razorpay API; payment IDs are accepted once |
| Owner's inbox | HTML/link injection | All values HTML-escaped; only `https://open.spotify.com/...` links allowed |
| Google Drive | Abuse as file host | Only png/jpeg/webp, size-capped, sanitised file names; SVG rejected |
| Mailbox quota / sheet | Flooding | `LockService`, daily caps (unverified orders and alert emails); verified paid orders bypass the order cap |

## Secrets

- Razorpay API keys live **only** in Apps Script *Script properties* (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`). Never commit them.
- Razorpay *payment button IDs* (`pl_...`) and the WhatsApp number are public by design.
- `.env*` is git-ignored. If a secret is ever committed, **rotate it first**, then clean history.

## Known limitations

- Unpaid orders (WhatsApp / pending) can still be spammed up to the daily cap; a real backend or captcha is the long-term fix.
- The browser uses `no-cors` to post orders, so it cannot show the server's verification result to the customer.
- The Apps Script was tested against a mock, not Google's runtime; always do a small real test payment after deploying.
