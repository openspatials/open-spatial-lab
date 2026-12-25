# Run World B yourself

You run one of the two worlds in the crossing demo. Visitors walk from our World A into your World B, on your machine,
with your keys and your records. That makes it a crossing between two owners, which is the point.

## What you need

- A machine with Node 22 that stays on.
- A web address of your own that starts with `https://`, such as `https://world.example.org/`.
- A web server in front that handles HTTPS, such as Caddy or nginx.
- Two things from us: the address of the demo page, and a secret of 32 characters or more. Get the secret privately, not
  by open email or chat. By itself it only lets our agent read your world. A
  visitor must allow the agent before it can enter, watch or leave an order.

## Start it

    npm ci
    export CROSSING_WORLD="https://world.example.org/"
    export CROSSING_PAGE="https://the-demo-page.example/"
    read -rs CROSSING_SECRET && export CROSSING_SECRET
    node tools/crossing-demo/start-world.js

The `read` line waits while you paste the secret, so it stays out of your command history. Your world now listens on port
17942 of your own machine only. Add another number after `start-world.js` to change the port.

With Caddy, this is the whole web server file:

    world.example.org {
        reverse_proxy 127.0.0.1:17942
    }

With another server, pass WebSocket connections on, and add the caller's address to the end of `X-Forwarded-For`. The
request limits rely on it. Do not open port 17942 to the internet.

## Check it

- `https://world.example.org/healthz` answers 200.
- `https://world.example.org/wow/world` answers 401. Nobody reads your world without a pass.

Then send us your address and the name you want on the page. The page will say "World B is run by" and that name.

## What your world receives

- From each visitor: an ID, an avatar address, height and captions, a name if they give it, that a person or an agent is
  at the controls, and the agreement they sign: what they refuse, and what your world closes for it. It never asks for age
  or home address.
- The ID is new on each visit, unless the visitor chooses to be known. No list, log or file of your world holds the ID
  itself, only a form scrambled with your world's own secret. The agreement names the ID; it stays in memory while the
  visitor's pass lasts.
- A visitor's pass, permissions and agreement end after 15 minutes, and so does an order. Your world forgets a known visitor
  after 90 days away, and a visit after 30 days.
- Everything stays in memory and goes when you stop the program, unless you set `CROSSING_RECORDS` (below).
- Your web server may write its own log with visitors' network addresses. Turn that off, or say so. Never log the
  `Authorization` header.

## Ban someone

Set these before you start your world. All are optional.

    export CROSSING_RECORDS="$HOME/world-b-records"
    export CROSSING_CONTACT="appeals@example.org"
    read -rs CROSSING_MODERATOR && export CROSSING_MODERATOR

- `CROSSING_RECORDS` is a folder for known visitors, visits and bans, so that a ban outlives a restart. Your world keeps
  two files in its subfolder `b`: the lists in `visitors.json`, and `secret`, which turns IDs into their scrambled form.
  Do not store a copy of one beside a copy of the other. If you lose either file, your world does not start until you put
  it back, or remove the other one too and start with no bans.
- The lists have ends. Your world remembers at most 20,000 known visitors and 50,000 visits. In a day, one address can add
  200 known visitors and begin 1,000 lasting visits, and one visitor can begin 50. In a full list, whoever stayed away for a
  week and came on the fewest days makes room. A visitor who finds no room is let in and told `remembered: false`. One
  address cannot fill the lists. Many addresses together can, and then old visits and rare visitors go first.
- `CROSSING_CONTACT` is whom a banned visitor may write to. They see it with the reason and the end date.
- `CROSSING_MODERATOR` is a secret of your own, 32 characters or more.

See who came in the last 30 days, ban a visitor by the name of a visit, see your bans, and lift one:

    curl -H "Authorization: Bearer $CROSSING_MODERATOR" https://world.example.org/door/visits
    curl -H "Authorization: Bearer $CROSSING_MODERATOR" https://world.example.org/door/bans \
      -d '{"visit":"guest-...","reason":"shouting at the market","days":30,"by":"Bea"}'
    curl -H "Authorization: Bearer $CROSSING_MODERATOR" https://world.example.org/door/bans
    curl -H "Authorization: Bearer $CROSSING_MODERATOR" -X DELETE https://world.example.org/door/bans/1

To ban an agent, write `"agent":"agent-..."` in place of the visit. A ban ends the visit at once. A visit marked
`"lasting": false` can be banned only while it lasts.

**Your world recognizes a key, not a person.** A banned visitor who deletes the key, or uses another browser, comes back as
someone new. To be stricter, change `visits` in `worldB` in `start.js`. With `takes: ['lasting']` only visitors who agree
to be known get in. With `newcomers: false` only visitors your world already knows get in.

These records are probably personal data under European law. A public world needs a notice, and a way to ask for deletion.

## What strangers can do

They can enter, look around, let our agent leave an order, and ban their own ID for an hour (a button of the demo; remove
`demo: true` in `worldB` to turn it off). They cannot change anything else. The limits are in
`limits.js`: 20 requests a second and 150 visitors for each address, 1000 visitors in all, and 60 orders on the board. A new
order then replaces the oldest.

## Change it, stop it

To accept only the newer signature method, set `CROSSING_B_SIGNING="ES384"` before you start. Visitors with an old key are
then turned away. The README explains it.

You may change the world's title and things in `worldB` in `start.js`. Keep the three things it asks for, and the labels
"Order board" and "Price sign": the page and the agent look for them.

Your terms are in `terms/world-b.json`. `wants` names what you would like, the things you leave out and the places you close
when a visitor refuses it. `needs` names what nobody gets in without. `never` names what you promise not to do. Every thing
and place must exist in `worldB`; the world does not start otherwise. Give each advert `properties: { practice: 'adverts' }`.
`agreements` are addresses from the public MyTerms list. Read each agreement before you name it: you promise to keep to it.

Ctrl-C stops your world. Visitors then cannot cross; World A keeps working. To shut out our agent for good, start again
with a new secret and do not send it to us.
