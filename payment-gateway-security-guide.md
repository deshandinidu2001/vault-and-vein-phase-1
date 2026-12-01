# Secure Payment Gateway Implementation Guide

This guide covers a merchant website that accepts online card payments through a payment service provider (PSP). The worked example uses Stripe-hosted Checkout, Node.js, Express and PostgreSQL for one-time, automatically captured card payments in a single merchant account. The same architecture works with other hosted providers when you use their APIs, signature rules and payment states.

## Contents

- [Architecture and payment flow](#architecture-and-payment-flow)
- [PCI DSS, tokenization, TLS and 3-D Secure](#pci-dss-tokenization-tls-and-3-d-secure)
- [Threat model and fraud checks](#threat-model-and-fraud-checks)
- [Implementation and sample code](#implementation-and-sample-code)
- [Testing and acceptance criteria](#testing-and-acceptance-criteria)
- [Production checklist](#production-checklist)
- [Sources](#sources)

## Architecture and payment flow

```text
Customer browser ── HTTPS ── Merchant checkout API ── PostgreSQL orders
       │                              │
       │                       Authenticated PSP API
       │                              │
       └─ HTTPS redirect ──> PSP-hosted card entry ──> Acquirer / processor
                                      │                        │
                                      │                   Card network
                                      │                        │
                                      │                      Issuer
                                      │
                               Signed HTTPS webhook
                                      ▼
                            Webhook endpoint → Durable inbox
                                                      │
                                   PSP read API ← Payment worker
                                                      │
                                     Order update + fulfillment outbox
                                                      │
                                             Fulfillment service

PSP transaction, fee, refund, dispute and payout reports → Finance reconciliation
```

| Step | What happens | Merchant decision |
| --- | --- | --- |
| 1. Price the order | The server validates inventory, pricing, discounts, tax and shipping. It saves the final amount and currency as an immutable order snapshot. | Accept the order ID from the authenticated buyer. Read the amount and currency from the owned order. |
| 2. Start Checkout | The server creates or resumes a hosted session using a stable idempotency key and stores the provider session ID. The browser navigates to the provider’s HTTPS URL. | Bind the session to the order and keep provider API credentials on the server. |
| 3. Collect and authenticate | Card details go directly from the customer to the PSP. The issuer may authenticate the cardholder through EMV 3-D Secure. | Keep card input on the PSP page. Show a pending state while authentication or payment is unresolved. |
| 4. Authorize and capture | The issuer approves or declines the authorization. With automatic capture, an approved payment is submitted for capture. Some products separate these steps. | With manual capture, record `authorized` separately and wait for verified capture before releasing goods. |
| 5. Verify and fulfill | The provider sends a signed event. A worker reads current provider state, matches the order and records the successful payment and an outbox job in one database transaction. | A browser return only opens an authenticated status page. Fulfillment consumes the durable job and checks for holds or reversals before release. |
| 6. Reconcile | Settlement between payment participants and payout to the merchant occur later. Payouts can group sales, fees and adjustments. | Reconcile provider IDs, gross amounts, fees, refunds, disputes and net payouts against the merchant ledger and bank deposits. |

The merchant database needs order IDs, payment references, amount, currency, status and timestamps. Route card numbers (PANs), card verification codes (CVV/CVC), magnetic-stripe data and PIN data away from merchant endpoints, logs, analytics, error tracking and support tools. Protect processor references and customer data with least privilege and a documented retention period. [Razorpay’s transaction-flow overview][razorpay] · [Stripe Checkout fulfillment][stripe-fulfillment] · [Stripe payout reconciliation][stripe-reconcile]

## PCI DSS, tokenization, TLS and 3-D Secure

### PCI DSS scope and evidence

- Use PCI DSS v4.0.1 as the published baseline consulted for this guide. Map card data flows and systems that can affect the security of the cardholder data environment. Cover network controls, secure configurations, data protection in storage and transit, malware protection, secure development, access and authentication, physical access where applicable, logging, security testing and governance. [PCI SSC document library][pci-library]
- Obtain the PSP’s current Attestation of Compliance (AOC) for the services you use. Keep an inventory of payment service providers and a written responsibility matrix. Ask the acquirer or other compliance-accepting entity which validation method applies, such as a Self-Assessment Questionnaire (SAQ) with an AOC or a Report on Compliance. Confirm scanning scope, cadence and evidence with that entity. Use a Qualified Security Assessor when needed. [PCI SSC document library][pci-library] · [PCI SSC outsourcing FAQ][pci-outsourcing] · [Fastflowpe on institutional due diligence][fastflowpe]
- A fully hosted redirect can simplify the merchant’s scope. PCI SSC FAQ 1588 explains that the specific SAQ A script-attack eligibility criterion applies to embedded payment pages or forms, and excludes merchant-page redirects and fully outsourced payment functions. Confirm every other SAQ eligibility condition for your design. For embedded forms, follow the provider’s instructions and document how you meet the criterion. Where PCI DSS requirements 6.4.3 and 11.6.1 apply, maintain authorized script inventory and integrity controls and detect unauthorized changes to relevant payment-page content and headers. [PCI SSC FAQ 1588][pci-saq] · [PCI SSC document library][pci-library]
- Never retain card verification codes after authorization, even encrypted. For this design, collect them only on the provider page. Inventory payment data in backups, support channels and third-party tools as part of scoping. [PCI SSC FAQ 1280][pci-cvv]

### Tokenization and secrets

For saved cards, use the PSP’s supported vault and store its payment-method identifier with the corresponding provider customer and merchant account. Authorize use against the signed-in account and record the customer’s consent for the intended on-session or off-session payments. Use provider-supported saved-payment flows and handle reauthentication when required. A provider vault reference and an EMV network token serve different layers and can have different PCI scope treatment. Have the scope confirmed for the actual token type and environment. [Binary Stream on tokenization][binary] · [Vegaah on tokenization][vegaah] · [PCI SSC FAQ 1326][pci-tokens] · [Stripe integration security][stripe-security]

Keep API keys and webhook secrets in a managed secret store. Use restricted keys where supported, and separate environments, endpoint secrets and service access. Rotate credentials with an overlap period supported by the provider. Encrypt payment-related personal data and backups at rest with managed keys and test restore access. Retain only the identifiers and personal data needed for payment operations and legal obligations. [Stripe key management][stripe-keys]

### TLS and browser security

Use HTTPS for the entire checkout journey, public APIs and webhooks. Prefer TLS 1.3 and allow TLS 1.2 with modern cipher suites where compatibility requires it. Disable SSL and TLS 1.0/1.1. Validate the certificate and hostname for outbound traffic and protected internal hops. Automate renewal, monitor expiry and disable TLS early data for payment requests that change state. Apply HSTS to verified HTTPS deployments. Use `Secure`, `HttpOnly` and appropriate `SameSite` session cookies, a restrictive Content Security Policy and a short list of authorized scripts on the merchant checkout page. [IETF RFC 9325][tls] · [Binary Stream on transport security][binary]

### EMV 3-D Secure (3DS)

Let the PSP coordinate authentication with the issuer. In a **frictionless flow**, the issuer can authenticate using transaction data without a customer prompt. In a **challenge flow**, the issuer may require a banking-app approval, a one-time code or another verification method. Leave challenge collection to the issuer and PSP. Test successful, failed, abandoned and timed-out challenges. Authentication, authorization and capture are separate outcomes. Apply the PSP’s settings for local strong customer authentication requirements and confirm any liability-shift treatment with the acquirer. [EMVCo on EMV 3DS][emvco] · [Stripe 3DS flow][stripe-3ds]

## Threat model and fraud checks

Protect customer data, order totals, payment state, API credentials and the ability to capture, refund or fulfill orders. The main trust boundaries are browser to merchant, browser to PSP, PSP to webhook endpoint, worker to database and staff to payment operations.

| Threat | Control | Signal to monitor |
| --- | --- | --- |
| Order ID or price tampering | Check order ownership on every request. Set amount and currency from the server snapshot. Recheck both against the PSP before recording payment. | Ownership failures and order-to-payment mismatches |
| Checkout script tampering or card skimming | Use hosted card entry and a fixed provider URL policy. Restrict merchant-page scripts and review new tags. Detect unauthorized changes to checkout pages. | New script origins, policy violations and unexpected redirects |
| Forged, replayed or out-of-order webhook | Verify the raw body with the official SDK, maintain accurate clocks, deduplicate event IDs and read current provider state. | Invalid signatures, delivery failures and oldest unprocessed event |
| Duplicate charge or fulfillment | Reuse a stable create key, bind one provider session to each order, lock the order during payment recording and use a unique outbox key. | Old unlinked sessions, duplicate attempts and fulfillment retries |
| Account takeover or refund abuse | Require staff MFA, narrowly scoped roles, audit trails and approval for high-risk refunds. Authorize payment actions against the correct customer and account. | Privilege changes, abnormal refunds and correlated login failures |
| Card testing and stolen-card purchases | Rate-limit checkout creation by customer and network, use bot controls when justified and enable provider fraud screening. | Bursts of declined attempts, repeated low-value orders and disputes |
| PSP outage, worker crash or reconciliation gap | Preserve pending state, use bounded retries, alert on backlogs and compare local records with provider and bank records. | Retry exhaustion, processing lag and unmatched transactions or payouts |

Use the following fraud checks together. Tune decisions and thresholds against your own data.

1. **Before session creation**, check account and network velocity, monitored bot signals and repeated checkout creation against the same order. Apply rate limits through shared storage so multiple servers enforce the same policy.
2. **At the provider**, combine risk scores with issuer-provided address verification (AVS) and CVV result codes where available, plus amount, account age and unusual location or device signals. Store a result code only when operationally needed. Treat missing and mismatched AVS as different outcomes and calibrate by market. Let provider rules request 3DS, block or flag transactions for review.
3. **Before fulfillment**, hold orders routed to manual review. Evaluate delivery-address changes, high-value goods, repeated attempts and signs of account takeover. Use the latest provider review, refund and dispute information before shipping or granting access.
4. **After payment**, track approvals, declines, 3DS completion, review outcomes, fraud losses and disputes. Review false positives with the fraud team. Give support a process to verify order references without collecting card data.

[Binary Stream on AVS][binary] · [Vegaah on anomaly detection][vegaah] · [Stripe payment security strategy][stripe-article] · [Stripe Radar rules][stripe-radar] · [Stripe card-testing controls][stripe-card-testing] · [OWASP payment integration guidance][owasp]

## Implementation and sample code

### Set up the integration

1. Create a PSP sandbox and register the HTTPS `POST /webhooks/stripe` endpoint for the `checkout.session.completed` **snapshot event** from the example’s own Stripe account. Use separate databases, restricted credentials and webhook endpoints for sandbox and production.
2. Create `payment_orders` rows from your authenticated order-finalization service. Persist the buyer ID and final total before accepting payment. The example keeps one session per order, uses a fixed price in the currency’s smallest unit and assumes no additional adjustments inside Checkout. Enforce provider-supported currencies and amount limits at order creation, including zero-decimal currency rules. Reserve inventory and define an expiry policy before launch.
3. Install the `express`, `pg` and `stripe` packages in a supported Node.js project. Pin the package versions and test the SDK and webhook event API versions together. Supply `DATABASE_URL`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_MODE` (`test` or `live`) and `PUBLIC_ORIGIN` (the merchant’s HTTPS origin). Configure the database connection to validate the server’s certificate in production.
4. Use your application’s server-side session and a shared checkout limiter. `requireUser` authenticates and sets `req.user.id` to the customer UUID. `checkoutLimiter` counts attempts per authenticated customer and source network and returns `429` when limited. Behind a reverse proxy, configure Express to trust only the proxies you control before using forwarded network information. Mount payment routes before middleware that parses JSON or changes webhook bodies. Never log raw webhook bodies, signature headers, session URLs or secrets.
5. Run the payment worker and an outbox dispatcher as supervised processes. The return page at `/orders/:orderId/payment` polls the owner-only status endpoint with backoff and a time limit. If confirmation takes longer, keep the order pending and give the customer a way to check back. Define a stable fulfillment key per order, retry dispatch safely and enforce the same key at the fulfillment destination.

[Stripe Checkout Session API][stripe-create] · [Stripe webhook verification][stripe-webhooks] · [Stripe idempotency][stripe-idempotency]

### Database schema

Keep the customer, amount and currency immutable once checkout starts. In production, restrict updates to these columns through database permissions or a database guard. Retain inbox IDs across the provider’s replay window and keep the payment and outbox uniqueness constraints even after routine inbox cleanup.

```sql
CREATE TABLE payment_orders (
    id uuid PRIMARY KEY,
    customer_id uuid NOT NULL,
    amount_minor integer NOT NULL CHECK (amount_minor > 0),
    currency text NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
    checkout_started_at timestamptz,
    stripe_session_id text UNIQUE,
    stripe_payment_intent_id text UNIQUE,
    paid_at timestamptz,
    CHECK (
        (paid_at IS NULL AND stripe_payment_intent_id IS NULL) OR
        (paid_at IS NOT NULL AND stripe_payment_intent_id IS NOT NULL
         AND stripe_session_id IS NOT NULL)
    )
);

CREATE TABLE payment_event_inbox (
    event_id text PRIMARY KEY,
    session_id text NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now(),
    state text NOT NULL DEFAULT 'pending'
        CHECK (state IN ('pending', 'done', 'ignored', 'review')),
    attempt_count integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    lease_token uuid,
    lease_until timestamptz,
    reason text
);

CREATE INDEX payment_event_ready_idx
    ON payment_event_inbox (next_attempt_at, received_at)
    WHERE state = 'pending';

CREATE TABLE fulfillment_outbox (
    order_id uuid NOT NULL REFERENCES payment_orders(id),
    topic text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    dispatched_at timestamptz,
    PRIMARY KEY (order_id, topic)
);
```

### Secure API and webhook handler

The checkout API accepts the order identifier in the path and uses no request body. The webhook handler verifies unmodified bytes and the expected event mode before saving a minimal record. The sample runs with a single Stripe account and assumes the signing secret belongs to its account-level event destination. A multi-account integration must include the account in routing, scope checks and uniqueness keys.

```javascript
// payments.mjs
import { randomUUID } from 'node:crypto';
import express from 'express';
import pg from 'pg';
import Stripe from 'stripe';

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing configuration: ${name}`);
  return value;
}

const mode = requiredEnv('STRIPE_MODE');
const apiKey = requiredEnv('STRIPE_SECRET_KEY');
if (!['test', 'live'].includes(mode) ||
    ![ `sk_${mode}_`, `rk_${mode}_` ].some(prefix => apiKey.startsWith(prefix))) {
  throw new Error('Stripe mode and API key do not match');
}

const liveMode = mode === 'live';
const pool = new pg.Pool({ connectionString: requiredEnv('DATABASE_URL') });
const stripe = new Stripe(apiKey, { timeout: 10_000, maxNetworkRetries: 1 });
const integration = 'merchant-checkout-v1';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function noStore(req, res, next) {
  res.set('Cache-Control', 'no-store');
  next();
}

function sessionMatchesOrder(session, order) {
  return session.livemode === liveMode && session.mode === 'payment' &&
    session.metadata?.integration === integration &&
    session.client_reference_id === order.id &&
    session.amount_total === order.amount_minor && session.currency === order.currency;
}

export function installPaymentRoutes(app, { requireUser, checkoutLimiter }) {
  const origin = new URL(requiredEnv('PUBLIC_ORIGIN'));
  if (origin.protocol !== 'https:' || origin.href !== `${origin.origin}/`) {
    throw new Error('PUBLIC_ORIGIN must be an HTTPS origin');
  }
  const signingSecret = requiredEnv('STRIPE_WEBHOOK_SECRET');

  app.post('/webhooks/stripe',
    express.raw({ type: 'application/json', limit: '1mb', inflate: false }),
    async (req, res) => {
      const signature = req.get('Stripe-Signature');
      if (!signature || !Buffer.isBuffer(req.body)) return res.sendStatus(400);

      let event;
      try {
        // Preserve the SDK's timestamp tolerance and keep the system clock synchronized.
        event = stripe.webhooks.constructEvent(req.body, signature, signingSecret);
      } catch {
        return res.sendStatus(400);
      }

      if (event.livemode !== liveMode || event.account || event.context) {
        return res.sendStatus(400);
      }
      if (event.type !== 'checkout.session.completed') return res.sendStatus(204);

      const session = event.data?.object;
      if (typeof event.id !== 'string' || session?.object !== 'checkout.session' ||
          typeof session.id !== 'string') {
        return res.sendStatus(400);
      }
      try {
        await pool.query(
          `INSERT INTO payment_event_inbox (event_id, session_id)
           VALUES ($1, $2) ON CONFLICT (event_id) DO NOTHING`,
          [event.id, session.id],
        );
        return res.sendStatus(204);
      } catch {
        return res.sendStatus(503);
      }
    });

  function requireSameOrigin(req, res, next) {
    if (req.get('Origin') !== origin.origin) return res.sendStatus(403);
    next();
  }

  app.post('/api/orders/:orderId/checkout', noStore, requireSameOrigin,
    requireUser, checkoutLimiter, async (req, res) => {
      const { orderId } = req.params;
      if (!uuid.test(orderId)) return res.sendStatus(404);

      try {
        const { rows: [order] } = await pool.query(
          `UPDATE payment_orders
              SET checkout_started_at = COALESCE(checkout_started_at, now())
            WHERE id = $1 AND customer_id = $2 AND paid_at IS NULL
            RETURNING id, amount_minor, currency, stripe_session_id,
                checkout_started_at > now() - interval '20 hours' AS can_retry_create`,
          [orderId, req.user.id],
        );
        if (!order) return res.sendStatus(404);
        if (!order.stripe_session_id && !order.can_retry_create) {
          return res.status(409).json({ error: 'payment_needs_review' });
        }

        const returnUrl = `${origin.origin}/orders/${order.id}/payment`;
        const session = order.stripe_session_id
          ? await stripe.checkout.sessions.retrieve(order.stripe_session_id)
          : await stripe.checkout.sessions.create({
              mode: 'payment',
              payment_method_types: ['card'],
              client_reference_id: order.id,
              metadata: { integration },
              line_items: [{
                quantity: 1,
                price_data: {
                  currency: order.currency,
                  unit_amount: order.amount_minor,
                  product_data: { name: 'Order payment' },
                },
              }],
              success_url: returnUrl,
              cancel_url: returnUrl,
            }, { idempotencyKey: `merchant-checkout-v1/${order.id}` });

        if (!sessionMatchesOrder(session, order)) {
          return res.status(409).json({ error: 'payment_needs_review' });
        }

        const saved = await pool.query(
          `UPDATE payment_orders SET stripe_session_id = $2
            WHERE id = $1 AND (stripe_session_id IS NULL OR stripe_session_id = $2)`,
          [order.id, session.id],
        );
        if (saved.rowCount !== 1) {
          return res.status(409).json({ error: 'payment_needs_review' });
        }
        if (session.status !== 'open' || !session.url) {
          return res.status(409).json({ error: 'checkout_closed' });
        }
        const redirect = new URL(session.url);
        if (redirect.origin !== 'https://checkout.stripe.com' ||
            redirect.username || redirect.password) {
          return res.sendStatus(502);
        }
        return res.json({ url: redirect.href });
      } catch {
        // Send only controlled diagnostics to monitoring. Retry against the same order.
        return res.sendStatus(503);
      }
    });

  app.get('/api/orders/:orderId/payment', noStore, requireUser, async (req, res) => {
    if (!uuid.test(req.params.orderId)) return res.sendStatus(404);
    try {
      const { rows: [order] } = await pool.query(
        'SELECT paid_at FROM payment_orders WHERE id = $1 AND customer_id = $2',
        [req.params.orderId, req.user.id],
      );
      if (!order) return res.sendStatus(404);
      return res.json({ status: order.paid_at ? 'paid' : 'pending' });
    } catch {
      return res.sendStatus(503);
    }
  });
}
```

The checkout page makes a same-origin `POST` using its signed-in session and navigates to the returned URL. Handle `409` by showing that checkout is closed or under review. On a retryable error, reuse the same order with backoff. Keep the provider Session creation parameters stable for retries, including during deployments. Stripe can remove API v1 idempotency keys once they are at least 24 hours old. This example caps automatic re-creation after an ambiguous response at 20 hours from the first local attempt. A persisted session continues to use the retrieve operation. [Stripe idempotency][stripe-idempotency] · [Stripe Checkout Session object][stripe-session]

### Worker and fulfillment transaction

Append this code to `payments.mjs`. Have a supervised worker call `processOnePaymentEvent()` repeatedly, pausing briefly if it returns `false` and backing off on infrastructure failures. The inbox lease lets another worker recover after a crash. The database transaction binds the provider session and PaymentIntent, records the payment and inserts the outbox row before it completes the event. If the signed event arrives before the API saves the session ID, the worker can establish that binding after verifying the same order fields.

```javascript
export async function processOnePaymentEvent() {
  const leaseToken = randomUUID();
  const { rows: [job] } = await pool.query(
    `WITH ready AS (
        SELECT event_id FROM payment_event_inbox
         WHERE state = 'pending' AND next_attempt_at <= now()
           AND (lease_until IS NULL OR lease_until <= now())
         ORDER BY next_attempt_at, received_at, event_id
         LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE payment_event_inbox AS inbox
        SET lease_token = $1, lease_until = now() + interval '2 minutes',
            attempt_count = attempt_count + 1
       FROM ready WHERE inbox.event_id = ready.event_id
       RETURNING inbox.event_id, inbox.session_id, inbox.attempt_count`,
    [leaseToken],
  );
  if (!job) return false;

  const retry = async reason => {
    const delaySeconds = Math.min(900, 5 * 2 ** job.attempt_count);
    await pool.query(
      `UPDATE payment_event_inbox
          SET state = CASE WHEN attempt_count >= 10 THEN 'review' ELSE 'pending' END,
              next_attempt_at = now() + make_interval(secs => $3),
              reason = $4, lease_token = NULL, lease_until = NULL
        WHERE event_id = $1 AND lease_token = $2 AND lease_until > now()`,
      [job.event_id, leaseToken, delaySeconds, reason],
    );
  };

  if (job.attempt_count > 10) {
    await retry('attempts_exhausted');
    return true;
  }

  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(job.session_id);
  } catch {
    await retry('provider_read_failed');
    return true;
  }

  if (session.metadata?.integration === integration &&
      (session.status !== 'complete' || session.payment_status !== 'paid')) {
    await retry('payment_unconfirmed');
    return true;
  }

  const db = await pool.connect();
  let retryReason;
  let rollbackFailed = false;
  try {
    await db.query('BEGIN');
    const claimed = await db.query(
      `SELECT event_id FROM payment_event_inbox
        WHERE event_id = $1 AND lease_token = $2 AND lease_until > now()
        FOR UPDATE`,
      [job.event_id, leaseToken],
    );
    if (claimed.rowCount !== 1) {
      await db.query('ROLLBACK');
      return true;
    }

    let state = 'ignored';
    let reason = 'different_integration';
    if (session.metadata?.integration === integration) {
      state = 'review';
      reason = 'payment_order_mismatch';
      const orderId = session.client_reference_id;
      if (typeof orderId === 'string' && uuid.test(orderId)) {
        const { rows: [order] } = await db.query(
          'SELECT * FROM payment_orders WHERE id = $1 FOR UPDATE', [orderId],
        );
        const paymentId = session.payment_intent;
        if (order?.checkout_started_at && session.id === job.session_id &&
            sessionMatchesOrder(session, order) &&
            typeof paymentId === 'string' &&
            (!order.stripe_session_id || order.stripe_session_id === session.id) &&
            (!order.stripe_payment_intent_id || order.stripe_payment_intent_id === paymentId)) {
          await db.query(
            `UPDATE payment_orders
                SET stripe_session_id = $2, stripe_payment_intent_id = $3,
                    paid_at = COALESCE(paid_at, now())
              WHERE id = $1`,
            [order.id, session.id, paymentId],
          );
          await db.query(
            `INSERT INTO fulfillment_outbox (order_id, topic)
             VALUES ($1, 'payment_verified') ON CONFLICT (order_id, topic) DO NOTHING`,
            [order.id],
          );
          state = 'done';
          reason = null;
        }
      }
    }

    await db.query(
      `UPDATE payment_event_inbox
          SET state = $2, reason = $3, lease_token = NULL, lease_until = NULL
        WHERE event_id = $1`,
      [job.event_id, state, reason],
    );
    await db.query('COMMIT');
  } catch (error) {
    retryReason = error?.code === '23505' ? 'provider_reference_conflict' : 'database_error';
    try {
      await db.query('ROLLBACK');
    } catch {
      rollbackFailed = true;
    }
  } finally {
    db.release(rollbackFailed);
  }
  if (retryReason) await retry(retryReason);
  return true;
}
```

### Recovery, reconciliation and provider changes

- **When the outcome is unknown**, keep the order pending. Within the retry window, replay the same create request and key. After the cutoff, reconcile the provider’s session or transaction records using the merchant order reference. Escalate ambiguous outcomes. Before replacing an attempt, confirm that the old session cannot complete, check for a successful or in-flight payment, and link any replacement to the same commercial sale with a single fulfillment limit. Avoid automatic recovery links in this one-session design.
- **During a webhook delay or outage**, alert on overdue inbox work and reconcile open orders against provider records. With a known Checkout Session ID, retrieve it and use the same verified database transition for replay or recovery. Investigate rows in `review` and record any authorized manual correction. Persist health and rejection metrics separately from request payloads.
- **For fulfillment and money movement**, treat `paid_at` as the time the merchant recorded the original payment. The outbox consumer rechecks holds and reversals and uses a stable order key on retried dispatch. Keep refunds and disputes as separate ledger entries with their own provider IDs and idempotency rules. Compare orders with provider payments frequently and reconcile payout totals, fees and adjustments against bank deposits on a schedule. Restrict refund APIs to authorized staff, validate the refundable balance, and record an audit trail for each request.
- **Before adding delayed payment methods**, implement and test pending, success and failure handling, including `checkout.session.async_payment_succeeded` and `checkout.session.async_payment_failed` in Stripe Checkout. Manual capture and subscriptions also need their own events and state transitions.
- **For a Razorpay integration**, create the Razorpay Order on your server. Verify the checkout payment signature using the server’s original Razorpay order ID and the payment ID, as described by Razorpay. Independently verify `X-Razorpay-Signature` over the raw webhook body using the Razorpay webhook secret, deduplicate `X-Razorpay-Event-Id` deliveries and confirm captured payment status and the order match before fulfillment. Use the provider’s specific event and retry rules. [Razorpay Standard Checkout][razorpay-integration] · [Razorpay webhook validation][razorpay-webhooks]

[Stripe fulfillment][stripe-fulfillment] · [Stripe session expiration][stripe-expire] · [Stripe payout reconciliation][stripe-reconcile] · [OWASP payment integration guidance][owasp]

## Testing and acceptance criteria

Use test-mode keys and provider test cards, plus local fixtures for application and concurrency tests. For Stripe CLI forwarding, run `stripe listen --events checkout.session.completed --forward-to localhost:3000/webhooks/stripe` and use the signing secret printed by the CLI for that receiver. Create a real sandbox checkout through your app to verify order linkage and payment state end to end. A standalone test event exercises delivery, and its objects may lack your app’s order reference. [Stripe testing][stripe-testing] · [Stripe webhooks][stripe-webhooks]

| Test | Expected result |
| --- | --- |
| Successful checkout with the browser closed after payment | The verified event eventually records payment and queues one fulfillment job. |
| Return page opens before the webhook, or the buyer cancels | The page stays pending until server state changes. No fulfillment job is created for a canceled payment. |
| Another customer’s order, unauthenticated request or request from an unrelated origin | The checkout API denies access. It creates no provider session. |
| Browser sends its own amount, or the provider amount/currency differs from the order snapshot | Client-supplied fields have no effect. Provider mismatches go to review without fulfillment. |
| Invalid or stale webhook signature, changed body or sandbox event at the production endpoint | The request is rejected and adds no inbox row. |
| Duplicate deliveries, separate event IDs for the same purchase or concurrent workers | The order records one PaymentIntent and the outbox contains one job. |
| Provider succeeds while the API loses the response, or webhook arrives before local session binding | A retry resumes the same session, or the worker safely binds the verified session. |
| Worker crashes while leased, database is unavailable during receipt, or dispatch acknowledgment is lost | The lease becomes recoverable, the sender receives a retryable response for failed persistence, and the downstream fulfillment key prevents duplicate release. |
| 3DS frictionless, challenge success, challenge failure, decline or expired session | Payment is recorded only after verified success. The customer receives the appropriate pending, retry or closed state. |
| Fraud review, refund, dispute and payout reconciliation | Holds block release, adjustments are auditable and unmatched transactions trigger investigation. |

## Production checklist

- [ ] Confirm the provider’s service coverage, PCI evidence, merchant validation method and responsibilities with the acquirer or compliance-accepting entity.
- [ ] Review the payment data flow, retention schedule and card-data exclusions for logs, backups, support and analytics.
- [ ] Enforce TLS, certificate validation, browser policy, checkout ownership, origin checks and shared rate limits.
- [ ] Separate sandbox and live credentials, accounts or environments, endpoints and data. Test secret rotation and recovery from an exposed key.
- [ ] Check the final amount, currency and account binding. Verify webhook signatures, persistence and duplicate handling before enabling fulfillment.
- [ ] Run end-to-end sandbox checks, concurrent retries, restore and reconciliation drills, and security testing required for the confirmed PCI scope.
- [ ] Approve fraud rules, manual review and refund permissions. Confirm the fulfillment consumer honors holds and is idempotent at the destination.
- [ ] Assign owners for payment alerts, unresolved attempts, reconciliation breaks, disputes and incident communications. Document response times and provider escalation contacts.
- [ ] Check live endpoint configuration and payment status monitoring. Run an authorized low-value live purchase and applicable refund, and verify corresponding ledger and payout records.

## Sources

### Five supplied articles

| Source | Contribution to the guide |
| --- | --- |
| [Fastflowpe — Payment Gateway Security for Banks][fastflowpe] | Provider due diligence, compliance evidence, operational resilience and monitoring |
| [Binary Stream — Top 5 Payment Gateway Security Protocols][binary] | Transport security, 3DS, tokenization and AVS as a fraud signal |
| [Stripe — Payment Security Explained][stripe-article] | Payment security strategy, layered controls and ongoing assessment |
| [Vegaah — Payment Gateway Security: How to Ensure Safe Digital Transactions][vegaah] | The relationship between encryption, tokens, customer verification and fraud anomaly detection |
| [Razorpay — Secure Payment Gateway Explained for Businesses][razorpay] | The request path through acquirer, network and issuer, plus payment authentication and settlement context |

### Standards and implementation references

- PCI Security Standards Council — [PCI DSS document library][pci-library], [SAQ A script eligibility][pci-saq], [outsourced payment processing][pci-outsourcing], [card verification code storage][pci-cvv] and [EMV payment token scope][pci-tokens].
- [IETF TLS recommendations][tls], [EMVCo EMV 3-D Secure][emvco] and [OWASP third-party payment gateway integration][owasp].
- Stripe — [Checkout Session creation][stripe-create], [Checkout Session object][stripe-session], [session expiration][stripe-expire], [idempotency][stripe-idempotency], [webhooks][stripe-webhooks] and [fulfillment][stripe-fulfillment].
- Stripe — [integration security][stripe-security], [API key management][stripe-keys], [3DS authentication][stripe-3ds], [fraud rules][stripe-radar], [card-testing prevention][stripe-card-testing], [sandbox tests][stripe-testing] and [payout reconciliation][stripe-reconcile].
- Razorpay — [Standard Checkout integration][razorpay-integration] and [webhook verification and testing][razorpay-webhooks].

[fastflowpe]: https://fastflowpe.com/blog/payment-gateway-security-for-banks-compliance/
[binary]: https://binarystream.com/top-5-payment-gateway-security-protocols/
[stripe-article]: https://stripe.com/resources/more/payment-security
[vegaah]: https://vegaah.com/payment-gateway-security-safe-digital-transactions/
[razorpay]: https://razorpay.com/blog/secure-payment-gateway/
[pci-library]: https://www.pcisecuritystandards.org/document_library/
[pci-saq]: https://www.pcisecuritystandards.org/faqs/1588/
[pci-outsourcing]: https://www.pcisecuritystandards.org/faqs/does-pci-dss-apply-to-merchants-who-outsource-all-payment-processing-operations-and-never-store-process-or-transmit-cardholder-data/
[pci-cvv]: https://www.pcisecuritystandards.org/faqs/1280/
[pci-tokens]: https://www.pcisecuritystandards.org/faqs/1326/
[tls]: https://www.rfc-editor.org/rfc/rfc9325.html
[emvco]: https://www.emvco.com/emv-technologies/3-d-secure/
[owasp]: https://cheatsheetseries.owasp.org/cheatsheets/Third_Party_Payment_Gateway_Integration_Cheat_Sheet.html
[stripe-create]: https://docs.stripe.com/api/checkout/sessions/create?lang=node
[stripe-session]: https://docs.stripe.com/api/checkout/sessions/object
[stripe-expire]: https://docs.stripe.com/api/checkout/sessions/expire
[stripe-idempotency]: https://docs.stripe.com/api/idempotent_requests?lang=node
[stripe-webhooks]: https://docs.stripe.com/webhooks?lang=node
[stripe-fulfillment]: https://docs.stripe.com/checkout/fulfillment?ui=full-page
[stripe-security]: https://docs.stripe.com/security/guide
[stripe-keys]: https://docs.stripe.com/keys-best-practices
[stripe-3ds]: https://docs.stripe.com/payments/3d-secure/authentication-flow
[stripe-radar]: https://docs.stripe.com/radar/rules
[stripe-card-testing]: https://docs.stripe.com/disputes/prevention/card-testing
[stripe-testing]: https://docs.stripe.com/testing
[stripe-reconcile]: https://docs.stripe.com/reports/payout-reconciliation
[razorpay-integration]: https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps
[razorpay-webhooks]: https://razorpay.com/docs/webhooks/validate-test
