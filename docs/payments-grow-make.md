# Payments: Grow through Make

Grow's own API is a paid add-on, but Grow's Make app is free, so the server talks to Grow through two Make scenarios. See ADR-0009 for why.

## The flow

1. The shopper clicks **Continue to secure payment**. The server sends the order (amount, name, phone, email, order id) to Make scenario 1.
2. Scenario 1 runs Grow's **Create Payment Link** and returns `{ url, processId, processToken }`. The server stores them on the payment attempt and sends the shopper to the link.
3. The shopper pays on Grow's page (card, Bit or Apple Pay; installments from ₪300).
4. Grow posts its payment notice **straight to our server**: `SERVER_URL/v1/payment/grow/notify`.
5. The server checks the notice against the link it created (process id and token, order id, amount), then asks Make scenario 2 to run Grow's **Approve Transaction**. Only if Grow approves does the order become `CONFIRMED`, and only then are the confirmation email and invoice sent.
6. Grow sends the shopper back to `/checkout/payment/<order>?returned=1`. That page shows "Confirming your payment…" until the order is confirmed, then moves to the order page.

Edge cases:

| Case | What happens |
|---|---|
| Make is down when the shopper clicks Pay | The page says "try again in a minute". The order stays unpaid, and nothing is charged. |
| The shopper closes Grow's page | The order stays unpaid. It is released after `PENDING_ORDER_TTL_MINUTES`, but never while its payment link is under 2 hours old. |
| Make is down when the notice arrives | The server answers 503 and Grow resends the notice (up to 5 times). |
| The notice is forged or for another amount | It is ignored. A forged notice has no real transaction for Grow to approve. |
| The same notice arrives twice | The second one changes nothing. |
| A payment arrives after the order expired | The order is restored if its stock is still there. If not, it gets a **Refund Pending** (admin badge) to refund in Grow's dashboard. |
| The same order is paid twice | The second payment gets a **Refund Pending**. |

## Make setup

Every call from the server carries the header `x-make-apikey` (the value of `GROW_MAKE_SECRET`). Both webhooks have **API Key authentication** set to that key (a Make keychain), so Make refuses calls without it.

### Scenario 1: "BAIA - create Grow payment link"

1. **Webhooks > Custom webhook**: create a new hook named `baia-grow-create-link`. Copy its address into `GROW_MAKE_CREATE_LINK_URL`.
2. On the webhook: **Edit > API Key authentication > Add API key > Create a keychain** with the key from `GROW_MAKE_SECRET`.
3. **Grow > Create Payment Link**:
   - Connection: Grow (live)
   - Sending Mode: `none`
   - Full Name ← `fullName`, Phone ← `phone`, Email ← `email`
   - Page title ← `pageTitle`
   - Charge Type: Regular Charge
   - Products List, item 1: Product Name ← `productName`, Price ← `amount` (shekels, agorot allowed: 149.9 works), Quantity `1`, VAT Type **VAT Exempt** (osek patur; change to Regular VAT if the business status changes)
   - Payment Types: Payment Type **Payments**, Max or Custom **Custom Payments**, Payments Number ← `paymentsNum`. The shopper picks the count on our payment page (1, or up to `PAYMENT_INSTALLMENTS_MAX` from `PAYMENT_INSTALLMENTS_MIN_TOTAL`). A mapped Max/Custom switch does not work: Make then drops the custom count and Grow answers 427.
   - Transaction Type: Credit Card, Bit, Apple Pay
   - Invoice License Number (customer ID number): **Required**
   - Products List item 1, Product URL ← `productImageUrl` (the first item's photo, else the BAIA logo)
   - Success URL ← `successUrl`, Notify URL ← `notifyUrl`
   - Custom field 1 (cField1) ← `orderId`
4. **Webhooks > Webhook response**: status `200`, body
   `{"url":"<Grow URL>","processId":"<Payment Link Process ID>","processToken":"<Payment Link Process Token>"}`
   plus `"status":"<Status>"`, with the values mapped from step 3's output. Custom header `Content-Type: application/json`.
5. Scheduling: **Immediately**. Turn the scenario **ON**.

### Scenario 2: "BAIA - approve Grow transaction"

1. **Webhooks > Custom webhook**: create a new hook named `baia-grow-approve`. Copy its address into `GROW_MAKE_APPROVE_URL`.
2. On the webhook: **API Key authentication** with the same keychain.
3. **Grow > Approve Transaction** (it has five fields): Transaction ID ← `transactionId`, Transaction Token ← `transactionToken`, Full Name ← `fullName`, Payer Phone ← `payerPhone`, Asmachta ← `asmachta`. The server forwards Grow's whole notice, flattened (`customFields_cField1`, ...). For a transaction Grow does not know, Grow answers "180 - payment not found" and the scenario fails, so Make answers 500 and the order is not confirmed.
4. **Webhooks > Webhook response**: status `200`, body `{"status":"<status from step 3>"}`.
5. Scheduling: **Immediately**. Turn the scenario **ON**.

To teach Make each webhook's fields, click **Redetermine data structure** and send a sample call (the server's own field names).

## Server settings (Railway, server service)

```
PAYMENT_PROVIDER=grow
SERVER_URL=https://<public API address>
GROW_MAKE_CREATE_LINK_URL=<scenario 1 webhook>
GROW_MAKE_APPROVE_URL=<scenario 2 webhook>
GROW_MAKE_SECRET=<the key>
GROW_VAT_TYPE=exempt
GROW_PAYMENT_METHODS=card,bit,apple_pay
PAYMENT_INSTALLMENTS_MIN_TOTAL=300
PAYMENT_INSTALLMENTS_MAX=3
PAYMENTS_ENABLED=false   # true at launch, after the live test
```

The server refuses to boot with `PAYMENT_PROVIDER=grow` if any of these are missing or the webhook addresses are not `https://...make.com`.

## Live test (₪1)

1. Create a hidden ₪1 product in the admin panel, and make sure shipping is free for the test (or temporarily set the free-shipping threshold to ₪0).
2. With `PAYMENTS_ENABLED=true`, order it and pay by card. Check that:
   - the order turns `CONFIRMED`
   - the confirmation email arrives
   - Grow's invoice arrives at the customer's email
3. Repeat with Bit and Apple Pay (on an iPhone in Safari).
4. On the first payment, check the server log has no "no payment link of ours matches" line (it lists the notice's field names if Grow's format differs from what the server expects).
5. Refund the test payments in Grow's dashboard.

## Grow account settings (not in Make)

The business name and logo at the top of Grow's page ("Baia swim"), Apple Pay availability, and receipts (קבלה) for an osek patur are set in the Grow dashboard or by Grow support, not per payment link.

## Status (2026-12-27)

- Both scenarios exist in Make, are **Active**, and run "Immediately". Scenario 1 was tested live: it created ₪1 and ₪149.90 links (no payment made), and the page showed VAT 0 and the right product line.
- Webhook addresses and the shared key are in the git-ignored `.env.grow` at the repo root.
- **Still to do by the owner:** add the API key to each webhook (Make > Webhooks > edit `baia-grow-create-link` / `baia-grow-approve` > API Key authentication > Add API key > Create a keychain, paste `GROW_MAKE_SECRET`). Until then the webhooks are protected only by their secret addresses.
- Unknown until the first real payment: whether Grow keeps Bit / Apple Pay when the shopper picked more than one payment.
