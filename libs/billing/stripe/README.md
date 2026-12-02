# @acra/billing-stripe

Stripe billing adapter (ADR-044, Phase 11): a small typed fetch client (customers, Checkout and portal sessions,
subscription retrieval) pinned to API version `2025-03-31.basil`, webhook signature verification, and the mapping
from Stripe prices and statuses to plans. No card data is ever handled.
