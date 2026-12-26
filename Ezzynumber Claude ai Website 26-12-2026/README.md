# Ezzy Numbers

## Deploy
1. **GitHub:** create a private repository and upload everything inside this folder (server.js must be at the top level).
2. **Neon:** create a project and copy the connection string.
3. **Render:** New > Blueprint, choose the repository. Enter DATABASE_URL, ADMIN_PASSWORD (long and unique) and STRIPE_SECRET_KEY (start with the test key, sk_test_...). Put any placeholder in STRIPE_WEBHOOK_SECRET for now; RESEND_API_KEY can be blank.
4. **Stripe:** Developers > Webhooks > add endpoint `https://YOUR-SITE/stripe/webhook` with events `checkout.session.completed` and `checkout.session.expired`. Copy its signing secret (whsec_...) into STRIPE_WEBHOOK_SECRET on Render.
5. **Email:** create a Resend account, verify ezzynumbers.co.uk (DNS records), then add RESEND_API_KEY. The orders@ and help@ mailboxes must exist with your email host.
6. **Domain:** add it in Render, then set BASE_URL=https://ezzynumbers.co.uk and update the Stripe webhook address.
7. Sign in at `/admin` and add your numbers. Test with card 4242 4242 4242 4242, then switch to live keys (live mode needs its own webhook and secret).

## Editing
- Numbers, prices, WhatsApp, email, delivery text: `/admin`
- Delivery, returns, privacy and terms wording: `pages.json`
- Home page text and footer: `views/home.ejs`
- Colours: top of `public/styles.css`
- Logo and hero picture: replace `public/logo.jpg` and `public/hero.jpg`

Render's free plan sleeps when idle, so the first visit is slow. Use a paid plan for a live shop.
