# Helcim card returns

Open a paid order and choose **Review void or refund**. Check the invoice, amount and original purchase. Confirm only if the entire payment should go back to the original card. An open batch permits a void. A closed batch requires a refund. Admin checks again on submission and rejects a stale review. Returning a payment does not cancel the order, restock inventory or email the customer.

## Eligibility

The signed-in administrator must still be allowed to use Admin and must be individually listed in B2B_HELCIM_RETURN_OPERATORS (comma-separated email addresses, no domains). Configure that list only for authorized refund operators. Set B2B_HELCIM_TERMINAL_ID to the same B2B processing terminal as Portal. Missing or inconsistent configuration prevents a return. Production expects Cloudflare's connecting IP through the loopback tunnel, the Helcim API token with payment permissions, and access to the sibling Portal database in read-only mode.

Only a synchronized, fully paid USD Portal purchase with exact transaction evidence and a matching Shopify manual sale qualifies. Edited totals, partial payments, unrelated gateways, ambiguous receipts or missing Portal transaction IDs require review. There is no automatic import of returns initiated outside this screen.

## Recovery

- If a check fails before submission, inspect the order, invoice, purchase and batch. Refresh the review after resolving the mismatch.
- If the Helcim outcome is uncertain, check the original purchase and invoice history in Helcim. Never submit another payment return to resolve an unknown result. Escalate for reconciliation. There is no automatic unlock.
- If Helcim confirmed and Shopify has not been sent a request, **Finish Shopify sync** checks the original manual sale again before recording the return. It cannot call the Helcim payment endpoint.
- After any uncertain Shopify write, **Check Shopify record** only reads Shopify. A matching refund, payment parent, amount and return reference are required. Escalate any discrepancy. Do not issue a second refund.
- A complete receipt means Shopify was read back as fully refunded. The original paid event remains historical.

## Operations

The helcim_returns table is additive and contains a permanent claim per order, purchase and invoice. Preserve this table when rolling back code or restoring backups. Never restore a pre-return database over newer payment records. Disable new returns by removing operator authorization, then restart Admin and inspect any outstanding claims before reverting the application. An old build will not reconcile pending claims.
