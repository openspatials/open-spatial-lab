# The crossing demo

A person walks from one world to another. Then an agent does the same for her. Then she takes her permission back.

    npm ci
    npm run crossing-demo

Open http://127.0.0.1:17940/ and press the buttons. Ctrl-C stops everything. It needs Node 22 and a current browser.

**Both worlds are ours.** They run as separate programs with separate addresses, keys and permission records, but one
team runs both. This shows two hosts, not two owners, until someone else runs one. `RUN-WORLD-B.md` tells another
person how to do that; the page then names them.

## What runs

- **The page**, port 17940. It is the visitor's side. Neither world serves it. It also keeps the avatar files.
- **World A**, port 17941. It asks for a name.
- **World B**, port 17942. It asks for an avatar, preferences, a name, and whether the visitor wants no adverts.
- **The errand agent**, port 17943. It has a name and a secret of its own at each world.

Each world makes its own signing key when it starts. Nothing is saved when it stops. While it runs, a visitor's pass and
records end after 15 minutes, and so does an order. A full order board drops its oldest order. Each address and the whole demo have limits (`limits.js`), so it
needs no daily restart.

## What happens

1. Ada enters World A, which gets her name. Every world is also told that a person is at the controls, and gets an ID
   made for that visit.
2. She follows World A's doorway to World B. World B says beforehand that one sponsor sign must stay, so its answer to
   "no adverts" is entry in part. It gets the four things it asked for. Her age and address are never sent.
3. Ada lets the agent act for her. She signs a note with a key made for this. World B swaps the note, together with the
   agent's own secret, for a token that names both. The note opens nothing by itself.
4. The agent leaves an order. Ada allowed that.
5. The agent tries to change a price. World B refuses.
6. Ada withdraws. The agent's next order is refused, its live view closes, and it is out of World B.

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
- **What she chooses to say to both,** such as her name, or an exact height.
- **The page's own host.** It serves the avatar, so it can see which worlds fetch it.
- **Her agent.** It uses one name in both worlds. World A learns that this agent passed through, not for whom.

## Check it

    npm run crossing-demo-check
    npm run crossing-demo-check -- --browser pictures
    npm run crossing-demo-check-https -- --browser pictures

The second also walks the page in headless Chrome for Testing and saves pictures. The third does all of it over HTTPS,
with four host names behind a proxy. Each check is repeated with planted
faults, and passes only if every fault is caught for its own reason.

## What it does not show

- Two owners, until another person runs World B.
- A finished standard. The World API is a draft. The signed forms, the "no adverts" claim and its terms, and each
  world's door (`door/...`) are the Lab's own proposals.
- Proof of who Ada is. Everything she says is her own word, and so is the agent's statement that it is an agent.
- A payment, or a 3D view.
- That World B keeps its word. The page shows what World B says it received and does.
- A forced exit for Ada. When she withdraws, her agent stops; her own pass runs out after 15 minutes.
- Any other signature than Ed25519.
