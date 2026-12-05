# Vault & Vein trust boundary diagram

The diagram models the application in its configured Cloudflare Workers deployment. It shows which component controls each operation and where data crosses between the browser, the app, Neon and the other hosted services. The dashed boxes outline trust zones. B2 is a privilege boundary within the Next.js application.

```mermaid
flowchart TB
    subgraph CLIENT["Browser · untrusted state"]
        direction TB
        BUYER["Shopper"]
        CART[("Cart · local storage")]
        OPERATOR["Store admin"]
        BUYER --- CART
    end

    subgraph APP["Cloudflare Workers · Next.js server"]
        direction TB
        PUBLIC["Storefront and public APIs"]

        subgraph PRIV["B2 · Admin privilege"]
            direction TB
            AUTH["Identity and PIN check"]
            ADMIN["Store operations"]
            AUTH --> ADMIN
        end
    end

    subgraph NEON["Neon · managed services"]
        direction TB
        DB[("Postgres")]
        NEONAUTH["Managed Better Auth"]
    end

    SENDER["Scheduled receipt Worker"]
    SANDBOX_ORDERS["Sandbox Worker · private Orders entrypoint"]
    SANDBOX_DB[("Sandbox Postgres")]
    PIN_HASHER["Private PIN hashing Durable Object"]
    SMTP["Cloudflare Email Sending or authenticated SMTP"]
    MAIL["Admin email inbox"]
    CLOUDINARY["Cloudinary"]
    PAYHERE["PayHere"]
    RATES["Public exchange-rate feed"]

    BUYER <-->|"F1 · browse and contact<br/>F2 · prepare checkout"| PUBLIC
    OPERATOR <-->|"F3 · password, PIN and admin actions"| AUTH
    AUTH <-->|"F4 · passwords, sessions and OTP"| NEONAUTH
    NEONAUTH -->|"F4 · verification and recovery codes"| MAIL
    PUBLIC <-->|"F5 · catalogue, orders and inbox"| DB
    AUTH <-->|"F5 · PIN and limits"| DB
    ADMIN <-->|"F5 · store records"| DB
    ADMIN -->|"F6 · photo management"| CLOUDINARY
    CLOUDINARY -->|"F7 · public product images"| BUYER
    BUYER <-->|"F8 · hosted checkout"| PAYHERE
    PAYHERE -->|"F9 · signed notification"| PUBLIC
    PUBLIC <-->|"F10 · dated USD/LKR reference rate"| RATES

    DB -->|"F11 · leased paid order snapshot"| SENDER
    SENDER -->|"F12 · receipt over TLS"| SMTP
    SMTP -->|"Payment receipt"| BUYER
    AUTH <-->|"F13 · PIN hash derivation over private binding"| PIN_HASHER
    ADMIN <-->|"F14 · paginated sandbox order details"| SANDBOX_ORDERS
    SANDBOX_ORDERS -->|"F14 · read-only sandbox order query"| SANDBOX_DB

    style CLIENT stroke-dasharray: 5 4
    style APP stroke-dasharray: 5 4
    style PRIV stroke-dasharray: 5 4
    style NEON stroke-dasharray: 5 4
```

## Boundary register

| Boundary | Flows | Data and trust decisions |
| --- | --- | --- |
| **B1 · Browser ↔ application** | F1–F3 | The browser carries cart display data, shopper contact or delivery details, order access keys and admin session cookies. The server validates submitted data and reads current catalogue prices. Order lookups require both the order ID and access key. |
| **B2 · Authenticated identity ↔ admin privilege** | F3–F5 | A valid Neon session, verified allowlisted email and server-issued proof of password sign-in establish identity. A separate signed PIN proof bound to that session and the current PIN revision gates privileged reads and writes. The storefront navigation action clears the PIN unlock. |
| **B3 · Next.js ↔ Neon Postgres** | F5 | Server-only database credentials are used by Prisma. SQL functions enforce stock holds and apply payment events. Migrations enable row-level security on store tables and restrict public execution of sensitive functions. The live runtime role and grants depend on deployment configuration. |
| **B4 · Next.js and admin browser ↔ identity services** | F4 | Managed Better Auth validates the password, changes or resets it, and sends email codes. The app checks each privileged request against the live Neon session and verifies PIN setup and reset codes through Neon. |
| **B5 · Application and browsers ↔ Cloudinary** | F6–F7 | The server sends validated image uploads using server-only Cloudinary credentials and stores approved image references. Browsers fetch public product photos from the CDN. |
| **B6 · Browser and application ↔ PayHere** | F2, F8–F9 | The shopper submits a signed LKR form with order and contact details, city, country and the combined address lines. Province and postal code are kept in the order snapshot for delivery. Card details are entered at PayHere. A verified server notification authorizes a payment state transition. |
| **B7 · Application ↔ exchange-rate feed** | F10 | The server fetches a public USD/LKR rate from fixed HTTPS endpoints without sending shopper or order data. The rate is used for display estimates. The database determines checkout totals from LKR prices. |
| **B8 · Live admin ↔ sandbox Worker** | F14 | The live Worker checks the admin session and PIN before using a private service binding. The entrypoint queries the separate sandbox database and returns selected fields for display. It exposes no order tokens, merchant fields or mutation methods. |

### Code references

- [Admin identity and session proofs](../../src/lib/admin-auth.ts) · [PIN storage](../../src/lib/admin-pin.ts) · [Request security headers](../../src/proxy.ts)
- [Checkout route](../../src/app/api/checkout/route.ts) · [Payment form and order status lookup](../../src/lib/checkout.ts) · [PayHere notification route](../../src/app/api/payhere/notify/route.ts)
- [Database schema](../../prisma/schema.prisma) · [Database policies and functions](../../prisma/migrations/20261123000100_initial/migration.sql) · [Cloudinary uploads](../../src/lib/cloudinary.ts)

See the [STRIDE diagram](stride.md) for the threats and checks associated with these boundaries. The diagram describes repository behavior. Hosted provider settings and permissions require deployment-side verification. [Microsoft data-flow modeling reference](https://learn.microsoft.com/en-us/azure/security/develop/threat-modeling-tool-feature-overview)

The runtime login inherits `vault_store_runtime`. The separate migration owner owns the tables and constrained checkout functions. Order dispatch permits the paid-to-shipped transition. Server-side unlock records bind PIN proofs to a session and are revoked on lock or sign-out. Payment processing serializes receipts by order and signed status. Provider payment IDs are metadata.

### Payment receipt delivery

When explicitly enabled, product and cart links send selected public listing IDs to the sandbox checkout. The checkout resolves prices and availability against the separate sandbox Neon database. A maintenance script copies public catalogue fields from production using a read-only transaction. The sandbox uses separate storefront and receipt Workers and preserves independent stock and order records.

Both receipt Workers use Cloudflare Email Sending with an allowlisted sender. The sender uses the verified provider binding or a TLS-authenticated SMTP connection when configured without that binding. Cloudflare assigns the email Message-ID for binding-based sends.

`PayHere → verified notification → Neon paid order + receipt job → scheduled receipt Worker → email provider → buyer mailbox`. The storefront binds each new order to a merchant and environment. The separate Worker holds the sender-only database login. Its database functions return a leased paid order’s email, line items, amounts and timestamp. Both modes use the checkout email saved in the order snapshot. Cloudflare Workers Free accepts verified destination addresses. Each receipt includes an HTML and plain-text version with order details. Messages omit order-access tokens, delivery addresses and card details.

The Cloudflare admin Worker delegates scrypt to the private `ADMIN_PIN_HASHER` Durable Object. The storefront sends a fixed-size keyed digest and salt over a binding. The object returns the derived key and stores no PIN material. Deploy `workers/admin-pin/wrangler.jsonc` before deploying the storefront configuration that binds it.
