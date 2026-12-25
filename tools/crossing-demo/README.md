# The crossing demo

A person walks from one world to another. Then an agent does the same for her. Then she takes her permission back. At
the end she lets one world know her, is banned there, and clears her key.

    npm ci
    npm run crossing-demo

Open http://127.0.0.1:17940/ and press the buttons. Ctrl-C stops everything. It needs Node 22 and a current browser.

**All three worlds are ours.** They run as separate programs with separate addresses, keys and permission records, but one
team runs them. This shows separate hosts, not separate owners, until someone else runs one. `RUN-WORLD-B.md` tells another
person how to do that; the page then names them.

## What runs

- **The page**, port 17940. It is the visitor's side. Neither world serves it. It also keeps the avatar files.
- **World A**, port 17941. It asks for a name.
- **World B**, port 17942. It asks for an avatar, preferences and a name. It has terms: what it wants, and what it closes
  when a visitor refuses.
- **The errand agent**, port 17943. It has another ID and another secret at each world.
- **World C**, port 17944. Adverts are its price of entry. The page shows its answer; the walk goes on in World B.

Each world makes its own signing key when it starts. Nothing is saved when it stops, unless you name a folder
(`CROSSING_RECORDS`) for its known visitors and bans. While it runs, a visitor's pass and records end after 15 minutes, and
so does an order. A full order board drops its oldest order. Each address and the whole demo have limits (`limits.js`), so
it needs no daily restart.

## What happens

1. Ada refuses adverts. World C answers: not possible, adverts pay for all of it. World B answers: come in, to part of it.
   She walks through World A, which gets her name, to the door of World B. Every world is also told that a person is at the
   controls, and gets an ID made for that visit.
2. World B asks for three things. Ada decides what she keeps to herself, and goes in. World B leaves the advert board out of
   all it sends her and closes the Night market. Her age and address are never sent.
3. Ada changes her mind: adverts are fine, recording is not. World B opens the one and closes the other at once.
4. Ada lets the agent act for her. She signs a note with the key of her ID at World B. World B swaps the note, together
   with the agent's own secret, for a token that names both. The note opens nothing by itself.
5. The agent leaves an order. Ada allowed that.
6. The agent tries to change a price. World B refuses.
7. Ada withdraws. The agent's next order is refused, its live view closes, and it is out of World B.
8. Ada ends the agreement and leaves. She and World B keep the same records.

Then she may come back:

9. Ada agrees to be known. She comes back twice with the same ID, and World B recognizes it.
10. World B bans her. Her visit and her agent's end. Both try to come back, and both are refused.
11. Ada deletes her key for World B. She comes back with a new ID, and World B lets her in as someone new.

## What Ada refuses, and what a world answers

A world writes its terms in a small file (`terms/world-b.json`): what it **needs** to let anyone in, what it **wants**, and
what it leaves out and closes when a visitor refuses that. Ada has a short list of what she refuses: adverts, recording.
`web/wow-terms.mjs` compares the two on her side, before anything is sent. There are three answers: enter; enter in part,
with the closed places named; not possible, with the reason.

Nothing is accepted for her. When she presses the button, her side writes a short record and signs it. The world works the
record out again from its own terms, and signs the same record or refuses. Both keep it with both signatures. She can
change it or end it at any time. Her agent sees no more than she agreed to.

After each step her side looks at what World B shows her and compares it with the record. If World B broke its word, the
page says so.

**MyTerms (IEEE 7012-2025).** The record names one data agreement from the public MyTerms list, by its address:
`https://customercommons.org/myterm/SD-BY/0.9/`. Ada offers it, and a world accepts one she offers or refuses. That part
fits. The rest is the Lab's own proposal, because MyTerms does not cover it: its agreements say how personal data is used,
not whether a visitor is shown an advert; it has no word for a place, so none for entry in part; and it leaves the form of
the record, and how to change it, to whoever builds it. SD-BY 0.9 is a public beta. This is not a conformance claim, and
nobody makes a legal agreement here.

## Who does not follow the rules

The check tries these too (T8):

- **A visitor.** A closed place has one address, and no other spelling of it opens it. What Ada sent can be read back with her
  own pass only.
- **An agent.** An order may not take the name of a thing of World B, or call itself an advert: that would make World B look as
  if it broke its word. An agent may leave an order, not change the board. None is let in after the agreement has ended.
- **A world.** Ada's side sends only what was on the list she read, whatever the world asks for a moment later. Terms with
  long or misleading text, or with another world's address, are not used.

## Coming back

A world that bans someone must be able to refuse them when they return. For that it needs to see the same ID twice.

- **Before anything is sent**, a world says which visits it takes: one-time, lasting, or both. It also says whether it
  lets newcomers in, and how many days it remembers people. No pass is needed to read this.
- **One-time is the default.** Ada's ID is new on every such visit, and the world keeps no form of it once her
  pass has ended, unless it banned her.
- **A lasting visit is Ada's choice.** Her software makes one key for that world and keeps it in her browser. No page can
  copy it out, but the page that runs her software can sign with it. No two worlds get the same ID.
- **A pass comes after the ID check.** Ada proves the ID first. A banned ID gets no pass, but hears the reason, the end
  date and whom to write to. Someone who only names a banned ID hears nothing of this.
- **No list, log or file of the world holds the ID.** They hold a form scrambled with the world's own secret, so a stolen
  list cannot be matched with another world's. The agreement both signed names the ID. It stays in memory while the pass
  lasts, 15 minutes at most. It forgets a known visitor after 90 days away and a visit after 30. A ban lasts a year at most.
- **A ban covers agents.** The world checks the visitor and every agent in the chain, at each pass and each request. It
  can also ban an agent.

**What a ban cannot do.** A world recognizes a key, not a person. If Ada deletes her key, uses another browser or opens a
private window, she comes back as new. The browser may also delete the key by itself: Safari can after seven days
without a visit. A ban stops a returning ID, not a determined person.

When Ada clears her key, her software first asks the world to drop her from its known visitors. A ban on the old ID stays
until its end date, and so do the records of her visits, for at most 30 days. Anything the world had tied to the old ID is
lost to her.

## What the two worlds could compare

Ada gives each world a different ID, a different key and a different address for her avatar. The check compares all that
World A and World B receive, keep and print. The only thing they share because she is one person is her name, which she
chose to give both.

Some things can still join her visits, and this demo does not hide them:

- **Her network address and her browser's own headers.** She talks to both worlds directly.
- **Time.** She leaves A and arrives at B a moment later.
- **The avatar file.** Its address differs, but the bytes are the same. An unusual avatar is as good as a name.
- **The host in the avatar's address.** Here everyone's avatars are on the page's host. If Ada alone used that host, it
  would name her.
- **What she chooses to say to both,** such as her name, an exact height, or a list of refusals that few others have.
- **The page's own host.** It serves the avatar, so it can see which worlds fetch it.
- **Her agent.** Its ID differs in each world, but it calls itself "Errand agent" in both. World A learns that an errand
  agent passed through, not for whom. Anyone who asks the agent can also learn its ID at each world. One agent serves
  everyone here. An agent that served Ada alone would name her.

## Signature methods

A US government advisory of 2 December 2026 lists Ed25519, and P-256 too, among the methods to replace. So each side here
holds its own list of methods, best first:

- **A world's list** is its setting `signing_methods`, and the world states it as `osl_signing_methods`. All three worlds use
  `ES384, Ed25519`. The first one signs the world's own passes.
- **Ada's list** is in her program. She uses the first of the world's list that she also has. With none in common, she
  sends nothing.
- **Nobody can talk a world down.** Ada signs her own list, so World B sees when she used a weaker method than both have.
  A note for the agent must use the method of her key at World B, whatever the note itself says. The records of what they
  agreed are signed the same way.
- **A lasting key counts once the world took it, and only with the best method both have.** Somebody on the way can change what
  a world says about itself. So a new key is stored only after the world let her in, and World B refuses the weaker of two
  methods. When a world begins to accept a better method, Ada's software makes a new key, and that world knows her as new,
  once. That is the price of the safe side.

While a world accepts Ed25519, someone who can forge Ed25519 can still use it there. Only a list without it ends that.

Try it. Stop the demo between the two:

    npm run crossing-demo                              then open http://127.0.0.1:17940/?key=old
    CROSSING_B_SIGNING="ES384" npm run crossing-demo   then open the same address

`?key=old` makes Ada's program use Ed25519 only. The first World B lets her in. The second turns her away before she
sends anything. Without `?key=old` she gets into both.

ES384 (P-384) is what browsers and Node 22 have today. The lasting answer is ML-DSA, and it would be one more entry in
`web/signing/methods.mjs`.

## Check it

    npm run crossing-demo-check
    npm run crossing-demo-check -- --browser pictures
    npm run crossing-demo-check-https -- --browser pictures
    npm run crossing-demo-check-signing -- --browser pictures

The second also walks the page in headless Chrome for Testing and saves pictures. The third does all of it over HTTPS,
with five host names behind a proxy. The fourth checks the signature methods. Each check is repeated with planted
faults, and passes only if every fault is caught for its own reason.

## What it does not show

- Two owners, until another person runs World B.
- A finished standard. The World API is a draft. The signed forms, the terms and their record, each world's door
  (`door/...`), and one-time and lasting visits are the Lab's own proposals.
- Proof of who Ada is. Everything she says is her own word, and so is the agent's statement that it is an agent.
- A payment, or a 3D view.
- All that a world does. Her side finds what World B shows her and should not. It cannot see a hidden recording, or an
  advert that does not say it is one.
- A real recording. World B's Story stage says that talks are recorded, but nothing is.
- Moderation as a real world needs it. In step 10 the visitor plays the moderator and can ban only herself.
- A signature that is safe against a quantum computer. ES384 is a stopgap, see above.
