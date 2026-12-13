# budget-baton

Hand a spend budget to something you delegate to, get the unused part back, and never have both sides holding the same remainder.

```ts
import { openBudget } from 'budget-baton';

const ledger = openBudget({ cap: 500_000 });   // tokens, cents, credits: whole units of whatever you meter

// The sender escrows at handoff time. Its own remaining drops before the receiver runs.
const baton = ledger.root.issue({ amount: 120_000, key: 'task-4821' });
ledger.available();                            // 380_000

// The receiver claims the grant the envelope names. The envelope carries no budget of its own.
const worker = ledger.adopt(baton.envelope);
worker.spend({ amount: 45_000, key: 'call-1' });

// The refund is computed from the ledger, not reported by the worker.
worker.settle();        // { granted: 120_000, consumed: 45_000, returned: 75_000 }
worker.settle();        // identical numbers, nothing moves
ledger.available();     // 455_000
```

## Passing the remainder does not hand over the budget

The obvious handoff puts the remaining budget in the envelope:

```
parent.remaining = 1000
child = handoff()          // child.remaining = 1000
child.spend(1000)          // 1000 <= 1000, allowed
parent.spend(1000)         // 1000 <= 1000, allowed
```

Total spend is 2000 against a cap of 1000. Neither check was wrong about the number it was given. They were given the same number.

## The reservation is the easy half

Deducting at handoff fixes that case. `parent.remaining` drops to 200 when 800 goes out, and the parent can no longer spend what the child holds. This is where most implementations stop, and it is the half that holds up in testing, because the failure lives on the way back.

The child finishes, reports 500 unused, and the parent credits it:

```
parent.available = 200
parent.credit(500)         // 700, correct
parent.credit(500)         // 1200, from the retry
parent.spend(1200)         // 1200 <= 1200, allowed
```

Actual spend is 1500 against a cap of 1000. The retry is not a bug in the caller: any at-least-once transport delivers a return twice eventually, and so does any worker that crashes after sending its result and replays on restart. Every individual spend passed its check against a remaining that the ledger sincerely believed. Nothing errors. The overrun surfaces in the provider bill, weeks later, with no single call to point at.

## Store the cost, do not apply the change

The credit above is a delta: `available += refund`. A delta applied twice is wrong by exactly the refund, and no amount of care at the call site fixes an operation that is unsafe to repeat.

Every grant here carries one number, its **contribution**, meaning what it currently costs its issuer:

- While open, contribution is the full escrow. The issuer is out the whole amount, because the holder may still spend all of it.
- Once settled, contribution is what the grant and everything below it actually consumed.

Settlement writes that number rather than adjusting a balance:

```ts
issuer.childCommitment += consumed - node.contribution;
node.contribution = consumed;
```

Run that line a second time and `consumed - node.contribution` is zero, because contribution already equals consumed. Idempotence is arithmetic here, not a convention that a caller has to honour. The state check that short circuits a repeat settle is a second line of defence, not the thing holding the invariant up.

Two smaller decisions fall out of the same reasoning:

**`settle()` takes no amount.** The returning side never says how much it did not use. The ledger already recorded every spend, so the refund is `granted - consumed` from its own books. A caller cannot inflate a refund with a parameter that does not exist.

**A grant with open children cannot settle.** Returning its full escrow while the grants it issued still believe they may spend is the same double count one level down. `settle()` refuses and names the open ids.

## Every operation carries a key, and there is no default

`issue` and `spend` both require an `IdempotencyKey`. There is no optional mode, because without a key a retry and a second genuine charge are the same call, and the ledger has nothing to distinguish them with.

Replaying a key returns the recorded result with `replayed: true`. Reusing a key for a different operation is refused rather than resolved:

```
The idempotency key "task-4821" was already used for issuing 800 from root, and this
call asks to issue 900 from root. Reusing a key for a different operation would let a
retry of one handoff quietly perform a second, different one.
```

Guessing which of the two the caller meant is how a retry becomes a second charge.

## Escrow is a hard sublimit

A grant of 100 cannot spend 101, even when the root is sitting on 900 of headroom. The whole point of handing over a bounded amount is that the bound holds without the holder having to ask permission again, so unused budget elsewhere in the tree is not silently borrowable.

Amounts are whole numbers only. Budgets in this library are counts of the smallest unit you meter, because fractional accumulation drifts and a conservation check that drifts cannot tell a rounding artifact from a real overrun. Pass cents, not dollars.

## The envelope is a name, not a wallet

What crosses the handoff boundary names a grant that the ledger already escrowed. It carries no spendable value, which is why delivering the same envelope twice yields the same grant instead of a second budget: the money moved when the sender issued, so a second delivery has nothing left to move.

Envelopes carry a checksum over the ledger id, grant id, issuer, and amount. That is an integrity check, not an authentication check. There is no secret in it, so anyone who can build an envelope can build a valid checksum. It exists so that a truncated string or a hand edited amount fails loudly at the boundary instead of quietly disagreeing with the ledger about what a grant was worth. `adopt()` then checks the amount against the escrow anyway and trusts the ledger, not the envelope.

## One identity, checked on every call

Every unit of the cap is in exactly one of three places: already spent, still free at the root, or escrowed to exactly one open grant. Never two of them at once.

```
totalSpent + rootAvailable + heldByOpenGrants === cap
```

`audit()` recomputes that from the grant tree, compares it against the cached figures, and throws `LedgerCorruptError` listing every discrepancy. It runs before and after every operation, so a ledger whose numbers have stopped adding up refuses to answer questions rather than answering wrongly. The library's own tests corrupt an internal figure and assert the refusal, because an invariant nobody has seen fail is an invariant nobody has tested.

## Charging a real model call

Provider `usage` blocks can be fed in directly. Prices are never built in: you pass rates in the unit the ledger meters.

```ts
import { openBudget, meteredCall, usageFrom, costOf } from 'budget-baton';

const ledger = openBudget({ cap: 5_000_000 });                         // micro-dollars, for example
const rates = { input: IN, output: OUT, cacheRead: CR, cacheCreation: CW };   // your rates, ledger units per 1M tokens

const { result, charged, overrun } = await meteredCall(ledger, {
  from: worker.report().id,        // omit to draw from the root
  reserve: 50_000,                 // escrowed before the call; refused up front if not available
  key: 'turn-17',
  run: () => client.messages.create({ /* ... */ }),
  cost: (r) => costOf(usageFrom(r), rates),
});
```

`usageFrom` accepts Anthropic Messages usage (including `cache_read_input_tokens` and `cache_creation_input_tokens`), OpenAI Chat Completions and Responses usage (cached tokens are split out of the input count), and Vercel AI SDK usage. `costOf` rounds up to a whole unit. If `run` throws, the escrow is returned in full. If the real cost exceeds the reserve, the ledger records the reserve and `overrun` reports the difference, because the provider has already billed it. `meteredCall` does not replay a finished call for a repeated key: it throws, since the first call's result was not stored.

## Known limitations

**The ledger is in process and authoritative.** Sender and receiver must reach the same `BudgetLedger` instance. Envelopes serialize, the ledger does not. Spreading this across processes means putting the grant tree behind a store with compare and set semantics; the idempotency keys and the replace-the-value settlement are the parts that make that safe, but the storage layer is not written here.

**Nothing is concurrency safe.** There are no locks. Two `spend` calls interleaved on the same grant from two async contexts can both read the same available figure. In a single threaded event loop the mutating section is synchronous and therefore atomic, which covers Node as normally used, but a worker thread or a shared store is outside what this handles.

**`audit()` runs on every call and is O(number of grants).** Handoff trees are small, so this is cheap, and catching a broken invariant immediately is worth more than the cycles. A ledger with tens of thousands of live grants would want the check moved to a periodic sweep.

**Reserved budget is idle budget.** An open grant holds its full escrow until it settles, so a receiver that asks for 100_000 and spends 5_000 keeps 95_000 unusable for its whole life. That is the cost of the guarantee: the alternative is letting someone else spend against budget that is still claimed. Issue smaller grants more often if utilisation matters more than round trips.

**Settlement is not automatic.** A grant that is never settled holds its escrow forever. There is no timeout, no garbage collection, and no way to force a grant closed from the issuer, because forcing it closed while the holder is still running recreates the double spend from the top of this file.

**The cap cannot be changed after construction.** Raising a cap mid flight would mean deciding which grants get the new headroom, and there is no answer to that which does not surprise somebody.

## Test

```bash
npm install
npm test   # 107 tests: usage adapters, metered calls, escrow, retried returns, key conflicts, envelope tampering, conservation
```

The suite includes the two implementations this library replaces, written out and asserted to overrun, so the failure is visible rather than described.

## License

MIT
