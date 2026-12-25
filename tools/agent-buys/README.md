# An agent buys something

A person sends an agent to a shop in another world. The shop learns that someone allowed the purchase. It does not learn
who.

    npm ci
    npm run agent-buys

Open http://127.0.0.1:17950/. Ctrl-C stops everything. It needs Node 22 and a current browser.

The coins, the lantern and Ada are made up. There is no wallet, no chain and no real payment. One team runs every part.

## What runs

- **The page**, port 17950. Ada's side. Her browser talks to World A, her bank and her agent, never to the shop.
- **World A**, port 17951. Ada is here, under her name.
- **World B**, port 17952, with a lantern stall.
- **The agent**, port 17953. It knows the limit. It is never told whose errand it is.
- **The play bank**, port 17954. It knows Ada.

The worlds are those of the crossing demo (`tools/crossing-demo/`).

## What happens

1. Ada chooses a price limit and a time limit. Her page makes a key for this one errand and signs a note with it: the
   holder of the agent's key may buy one lantern, here, until this time.
2. Her bank sets the limit aside. The bank and the agent know the limit. The shop is not told.
3. The agent walks through World A's door to World B and shows the note. It proves that the note was given to it.
4. The shop asks the bank: did an account holder allow this errand? The bank says yes, and nothing more.
5. The agent asks for the lantern. The shop answers 402 with the price. The agent signs a payment. The bank moves the
   coins, and the shop hands over the lantern and a signed receipt.

Ada can stop the errand at any moment. The bank ends it at once and passes her signed stop to the shop, which sends the
agent out. This works even if the agent does not listen.

The page says what the bank's statement says. The agent's word is not enough: it could buy and say that it did not.

If the bank's answer about a payment is lost, the agent sends the same payment again. The bank gives the same answer and
moves no more coins. The shop hands over the same lantern, not another one.

The bank reads the shop's offers on its own clock, once a minute. If it asked when Ada opens her page or writes an errand,
each question would tell the shop that somebody just did.

The times in Ada's note are the bank's time. Her own clock is a little wrong, always by the same amount, and the shop could
link her errands by that.

## Who refuses what

- **Over the limit:** the bank. The shop then knows that the limit is below its price, and no more.
- **After the time:** the shop, and the bank by itself.
- **A second purchase:** the bank, also when two payments arrive at once.
- **A copied errand:** the shop. Another agent cannot prove that the note was given to it.
- **After a stop:** the shop, and the bank by itself.
- **A banned agent:** the shop, at each step, and also while a payment is on its way. The coins come back when the errand's
  time ends.

## What the shop's files hold

The shop writes `book.jsonl` and `requests.jsonl` to a folder that the start command prints. They stay there when it stops.
Set `AGENT_BUYS_SHOP_FILES` to choose the folder. The second file holds each request with its headers, each visitor
who joins, with their ID, and each answer of the bank. It leaves out what follows a question mark in an address, and cuts
long values at 500 characters. It stops at 5 MB; requests that belong to no errand get at most 2 MB of that. The check searches both, and all else World B receives, keeps or prints.

## What this does not hide

- **The bank knows.** If the bank and the shop compare records, they can name Ada.
- **Time.** If World A and World B compare times, they can guess who sent the agent. The shop also sees how long the errand
  may take. If only one person always chose ten minutes, that would link her errands.
- **The limit, if the agent talks.** The agent knows the limit and could tell the shop.
- **The agent's name.** The shop knows the agent. If Ada were its only customer, that would name her.
- **Ada's network address,** from her bank, her agent and World A.

## x402

The agent and the shop speak x402 version 2 over HTTP, as published at github.com/x402-foundation/x402 and read on
2026-12-24: `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE` and `PAYMENT-RESPONSE`, with the bank as the facilitator (`/verify`,
`/settle`, `/supported`). The receipt is x402's own, from its offer and receipt extension.

Where the two do not fit:

- **The shop is not told that someone allowed it.** x402 has a payer and a payment. It has no word for an agent acting for
  a person, and it leaves budgets out on purpose. We added the note, the bank's question `/errand/known` and an extension
  called `agent-errand`. None of them is a standard.
- **Its nearest answer names the person's account.** On chains like Ethereum, x402 can pay from a permission that a smart
  account gave (`erc7710`), with a limit on the amount and on who is paid. That payment carries the account that gave the
  permission (`delegator`). The shop sees it each time.
- **The payer is a lasting name.** In x402 it is usually a wallet address, and a public chain shows every payment it makes.
  We use a new name for each errand. On a public chain the coins would have to reach that name from somewhere, and that
  can be seen.
- **No word for a stop.** x402 has no message by which a payer calls back a signed payment or tells the shop that an errand
  is over. A payer can end an `erc7710` permission on its chain, and `auth-capture` lets the shop release held money. Our
  stop works because the bank asks its own record again when it settles, and because it tells the shop.
- **The payer does not sign.** Here the agent signs for the errand's key. x402's usual `exact` payment expects the payer's
  own signature.
- **No such network.** `play:coins` is not a registered network and `exact` has no rules for it. The currency code XTS is
  the ISO code for tests.
- **Refusals.** x402 has no code for a stopped, spent or ended permission. Ours start with `errand_`.
- **The receipt leaves out the price.** Ada checks the price against her bank's statement.

## Check it

    npm run agent-buys-check
    npm run agent-buys-check -- --browser pictures

Every check is repeated with planted faults, and passes only if each fault is caught for its own reason.

## What it does not do

- It does not show two owners: one team runs both worlds and the bank.
- It does not prove that the bank's word is true. The shop trusts the bank.
- Only Ada's open page can stop an errand. If she closes it, the time limit ends the errand.
- If the bank's answer is lost, and Ada stops the errand or the time ends before the agent sends the payment again, she has
  paid and has no lantern.
- It does not say what happens when goods are bad. There are no refunds.
