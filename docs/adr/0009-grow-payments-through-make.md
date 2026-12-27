# Grow payments go through Make, and Grow's notice comes straight to the server

The payment provider is Grow, but Grow's API is a paid add-on and its Make app is free. So the server asks a Make scenario to create each payment link (Grow's hosted page, `sendingMode` none), and another to approve each transaction. Grow posts its payment notice **directly to our server** rather than to Make. That way the server sees Grow's raw data and owns the decision. It confirms an order only when the notice matches the link it created (process id and token, order id, amount), and only after Grow accepts the approval of that transaction, which a forged notice cannot pass.

Rejected options:
- **Grow's paid API**: it costs money and gives the shopper the same experience.
- **Make forwarding a "paid" message to the server**: the server would trust Make's mapping and a shared secret instead of Grow's own approval.

Consequences:
- Refunds cannot be automated, because Make exposes no refund. They stay manual (ADR-0007).
- Make is a dependency: when it is down, checkout says "try again in a minute" and Grow resends its notices.
- A payment that lands after the abandoned-order sweep restores the order if its stock is still there. Otherwise it becomes a Refund Pending.
