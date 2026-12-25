# Real places

A page lists 20 real places. Three hosts run a world for them. Choose a place, see what its world says is in it and what
it asks for, and walk in.

    npm ci
    npm run places

Open http://127.0.0.1:27960/. The switches at http://127.0.0.1:27964/ stop a host, close or move a place, or change a record
on the way, so that you can see what the list says then. Ctrl-C stops everything. It needs Node 22 and a current browser.

**All three hosts are ours.** They run as separate programs with separate addresses. The rooms are made up; they are not
copies of the real places.

## Who says what

- **The place data** says that a place is real and where it is: Overture Maps, release 2026-12-16.0, licence
  CDLA-Permissive-2.0 (`known-ids.json`). A host's entry with a wrong ID, name or position is shown as not confirmed, with
  no way in.
- **The host** says that it runs a world for the place, has closed it, or that it moved (`{host}/places.json`). A move
  counts only when the new host lists the place too, and this directory saw it at the old host. The name, town and position
  on the page come from the place data, never from a host. Two hosts can name the same place; the page shows both. No host has
  shown that a place belongs to it.
- **The signature** says that a record is as its host published it. Each record and the list around them are signed with the
  host's key (`web/places/signed-list.mjs`). A record that was changed on the way is shown as not confirmed, with no way in.
  `record` in `/places.json` is the signed record, so a reader can check it without trusting this directory.
- **The world** says what is in it (`wow/contents`) and what it asks a visitor for (`claims` in `wow/world`). The page
  reads both when you open the place.

## Walking in

The page checks that the world and the host's hall answer, gives the world only what you typed or ticked, and opens the
hall in front of the ring to your place. The ring is the Lab's own crossing.

## For an agent

`/places.json` is the same list as data; the page names it in a `<link rel="alternate">`. For an open place, follow
`contents`, `asks` and `enter`.

## Check it

    npm run places-check
    npm run places-check -- --plant

The second repeats checks with planted faults, and passes only if every fault is caught for its own reason.

## What it does not do

- Nobody checks who owns a place. A signature says who published a record, no more.
- The directory is told each host's key by the person who runs it. A host has no way yet to change its key.
- The 3D view does not yet show the name you gave.
- A ring to a world does not itself ask. A person who opens a world's own address is not asked for anything.

A host and the directory are made for one computer (127.0.0.1). Open lines have the limits of the Lab's page server
(`src/line-keeper.js`), and the directory takes no record longer than 8,000 characters. Requests have no limit for each
address, so put a server that has one in front before you open a host to the internet.
