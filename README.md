# Midnight Persona Backend

The backend of Midnight Persona, a conversational AI product available through Telegram and Web. The service owns the shared business logic and product state across both applications and coordinates their interaction with the dialogue engine.

## Architecture

<img width="1640" height="1048" alt="midnight-persona-system-architecture-polished" src="https://github.com/user-attachments/assets/4ee89035-289e-48be-aecd-77cc098d22e3" />


The backend is written in TypeScript using Fastify and organized as a modular monolith.

Routing, access control, and commerce were originally implemented in n8n and later moved to TypeScript. n8n is used for dialogue processing, Telegram presentation, and workflow orchestration. PostgreSQL stores application state and handles operations that require transactional guarantees.

Business logic is divided into seven domain modules under `src/modules/`:

| Module | Responsibility |
|---|---|
| Accounts | Identity, account linking and merging |
| Chats | Chat management, history, and dialogue operations |
| Access | Entitlements, usage limits, and rewards |
| Products | Catalog, pricing, promotions, and upgrades |
| Commerce | Purchases, payments, and fulfillment |
| Media | Content selection and delivery |
| Experiments | A/B test assignments and parameters |

Operations involving several domains are coordinated through `src/application`. The modules run within one application, without additional network calls or separate transactions between them.

The dialogue engine, database schema, and migrations are maintained in separate repositories.

## Accounts and access

Telegram and Web share the same accounts, chat history, credit balances, and access rights. Daily usage limits are shared across both channels.

Two existing accounts can be merged. Conflicting chats are resolved based on user activity, and remaining subscription periods are combined according to their respective plans.

Financial records retain their original identifiers and ownership history. Payments initiated before the merge are processed against the current account owner.

## Commerce

The commerce system handles subscriptions, chat unlocks, individual media purchases, credit top-ups, and product upgrades.

Access rights can apply to the entire account or a particular chat session. Media offers depend on the current dialogue context, available content, and user entitlements. The backend determines which actions are available and under what conditions, while each client handles their presentation.

Prices, promotions, and commercial offers can be changed through server-side configuration and A/B experiments. The terms of an existing purchase are not affected by these changes.

## Payments

Payment providers are implemented as separate adapters. Payment confirmation, fulfillment, and content delivery are tracked independently.

A cryptocurrency top-up invoice can have several payment attempts with different amounts, currencies, and statuses. The first payment that satisfies the order conditions is accepted for fulfillment. Additional payments are recorded for reconciliation without crediting the user's balance again.

Payment amounts are checked against the original order using exact decimal arithmetic. Late or repeated notifications cannot invalidate an established payment or grant the same credits twice.

Credit balances are maintained through an append-only PostgreSQL ledger. Balance changes are serialized at the account level to prevent concurrent spending of the same credits. Refunds use compensating entries, and disputed payments can restrict further spending until reconciliation.

If a payment provider does not respond, the system preserves the unresolved operation rather than automatically creating another payment.

## State and consistency

Operations that require atomic changes to several related records are executed through PostgreSQL transactions, SQL functions, and constraints.

Web dialogue requests are stored before being sent to the engine. A background worker delivers events using persistent identifiers, allowing interrupted dispatch to resume without creating another dialogue request.

Message admission is tracked separately from dialogue turns. Messages grouped into a single model request are still counted individually against the user's quota.

Chat session identifiers and state revisions prevent delayed model responses from being applied to a chat that has already been reset.

Similar checks apply to media delivery and commercial operations. A failed delivery can be recovered without another charge, but a recovered result must not overwrite a newer chat or media panel.

## Testing

The repository contains automated tests for business logic, HTTP contracts, payment adapters, and database operations.

A separate integration environment runs the actual Web application, backend, n8n workflows, and PostgreSQL with controlled external services.

Tests cover complete product flows, concurrent operations, payment reconciliation, account merging, and recovery after interrupted processing. Database migrations are tested against both clean databases and established schema versions with existing application data.

## Related

[Dialogue Engine](https://github.com/thaelr/EngageFlowAI)

[Midnight Persona — Web Client](https://github.com/thaelr/midnight-persona-web)

[Midnight Persona — Project Overview](https://thaelr.com/work/midnight-persona/)
