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

- From each visitor: a random ID, an avatar address, height and captions, a name if they give it, whether they want
  no adverts, and that a person or an agent is at the controls. It never asks for age or home address.
- Everything stays in memory. A visitor's pass, permissions and records end after 15 minutes, and an order after 15
  minutes. All of it goes when you stop the program.
- Your web server may write its own log with visitors' network addresses. Turn that off, or say so. Never log the
  `Authorization` header.

## What strangers can do

They can enter, look around, and let our agent leave an order. They cannot change anything else. The limits are in
`limits.js`: 20 requests a second and 150 visitors for each address, 1000 visitors in all, and 60 orders on the board. A new
order then replaces the oldest.

## Change it, stop it

You may change the world's title, things and adverts in `worldB` in `start.js`. Keep the four things it asks for, and
the labels "Order board" and "Price sign": the page and the agent look for them. If you show other adverts, change the
sentence in `terms` so that it stays true.

Ctrl-C stops your world. Visitors then cannot cross; World A keeps working. To shut out our agent for good, start again
with a new secret and do not send it to us.
