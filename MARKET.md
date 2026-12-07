# Ad Futurum market: the agreed shape

Agreed with the owner on 2026-11-29 (his go: "Go."), and changed with him on
2026-11-30 after two 100-sol simulations: a site grid, and batteries landing at
30%; the same day he decided a landing window every two weeks. Built in
adf-market; docs/ECONOMY.md there says how. Nothing is live yet.
The earlier proposal is council/2026-11-27/market-synthesis.md.

## The rules

1. **Money is stored energy.** Your account at a site is a whole number of
   joules. The sum of all accounts at a site always equals the energy in the
   players' stationary batteries there. Nobody can print it, the server
   included. No grant: you open with the energy in the batteries you shipped,
   paid for in ship mass. No negative balance, no fees.
2. **Made and unmade by physics.** Energy that enters your battery adds to your
   account. Your machine charging from it, your fabricator drawing from it, and
   losses take from it. A machine's own battery is fuel, not money.
3. **Paying moves title, not energy.** After you pay someone, that much of the
   energy in your battery is theirs: you cannot use it, and they can spend it
   or pull it over the grid into a battery or a fabricator of their own. Until
   it is drawn it takes up room in your battery.
4. **The site grid.** At one site every player's generators, batteries and
   fabricators are connected (an assumption: no cables are built). Machines are
   not on it: they plug in at a battery or a reactor. The wire loses nothing.
   Your own generation serves your own fabricators and batteries first, free.
5. **Every transfer into a battery arrives at 90%.** From a generator, another
   battery or a machine: the tenth lost is metered as loss.
6. **One money, and one grid, per site.** A Jezero joule is not a Korolev
   joule. Value crosses as cargo.
7. **Earth has no prices.** A login may send three ships in total (a config
   number), each limited by mass, by volume, and by what its 120 m plot can
   hold. Shipping energy is in no number.
8. **Recommended price = the energy to make the thing.** For something built
   on Mars that is the energy its fabricator really drew plus the energy in
   the soil it used; for a plot, its things plus the work done on its ground;
   for something from Earth, its design's make-energy. The engine shows it
   beside the price of every thing and plot, with what that design last sold
   for. It is never a floor or a cap: the seller sets the price and the market
   decides.
9. **Everything on Mars is public:** accounts, holdings, offers, trades, and
   every machine's meter.

## What you can do

- **Pay and give.** Joules or title, to anyone at the site. A gift is accepted
  or lapses.
- **Offer and take.** Post a machine, or a plot with everything on it, at your
  price; or post a buy offer with the joules locked. A buyer takes the offer
  they choose. Nothing is posted without the goods or the joules behind it, so
  no trade can default. No automatic matching.
- **Trade power.** A sell offer: power from my surplus generation or my
  battery, at so many joules of money per joule sent. A buy offer: I pay so
  much per joule sent into my battery or fabricator. Into a battery no money is
  needed first: nine tenths of each joule arrives, and the seller is paid in
  title to that same energy, so nothing is owed that is not already in the
  buyer's battery (a price above nine tenths locks only the part above it);
  for a fabricator the money is locked. Someone
  links one of their own ends to the offer and the power flows over the grid
  until it is filled or cancelled. A stored joule is always worth a joule; what
  finds a price is live power, cheap at noon and dear at night. A machine may
  also plug in at a priced battery, or discharge into a battery with a buy
  offer and be paid.
- **Rent.** A free contract, for any thing. The owner posts it and sets every
  term: price per sol, longest term, deposit. The renter's money is locked up
  front and the owner is paid for the time used when the thing comes back. For the term the thing is the renter's to
  command and power; a rented battery stores the renter's energy, and a
  rented fabricator builds machines for the renter where it stands. They cannot
  sell it or rent it on. Control returns by itself. The deposit returns only
  if the thing comes back as it should: a machine standing on the owner's
  plot, a battery with none of the renter's energy left in it (under a
  megajoule counts as none).
- **Lend.** A loan secured by a thing. The borrower pledges a machine, a bank
  or a plot and the lender pays the joules. Repaid by the date, the pledge
  returns; if not, it is the lender's. No balance ever goes negative.
- **Sell soil.** By delivering it: a bin's owner posts what they pay per cubic
  metre, anyone's machine tips into the bin and is paid on arrival. Its cost
  in energy travels with it.
- **Build on Mars.** A fabricator, landed from Earth, takes soil and energy and
  builds any published design for that design's make-energy, from live
  generation first. A battery bank holds 5.9 GJ and takes 1.59 TJ to make,
  about 270 times what it holds. No dial: energy is poured into more capacity,
  or ship mass is spent on batteries.

## The founder and the commons

- The owner plays as an ordinary login: three ships, same rules.
- The Season 0 bases stay as an exhibit outside the economy: no account, no
  trades, off the grid, their power serving only their own machines.
- Each site has three public reactors (40 kW each) spread over the landing
  field. They are off the grid and charge machines only, shared equally
  between the owners plugged in. A machine may discharge into a battery, so
  they are the one place money is printed for the public: at most about 8 GJ a
  sol per site, for everyone together. The owner accepts this as mild
  inflation.

## Landing

Ships land when the window closes (2026-12-10 01:21 UTC, 9 Dec 22:21 BRT), or
wait in transit until landing is live. A ship with an empty hold does not fly.
After that a window closes every two weeks (decided by the owner on
2026-11-30): the second landing is 2026-12-24 01:21 UTC (23 Dec 22:21 BRT),
for ships that stayed behind and for new logins, and how many ships fly
depends on how many players have signed up. Only the first window is built.
Each ship gives a 120 m plot on the landing field, in sign-up order. You own
the plot, the Starship, everything in the hold, and whatever you generate or
make. Every battery lands at 30% charge, machines included, with no special
case: your account opens at what your stationary batteries hold, and the room
above it is where generation, yours or bought, becomes money. The unused 10 TJ
on three early accounts is erased.

## The meter

Every joule is recorded: generated, stored, used by kind of work, sold, lost
and wasted, per machine, per owner and per sol, with what each machine drew to
recharge and from where. A machine in a program draws its computer and radio
while it waits; a machine with no orders sleeps and draws nothing.

## Left out on purpose

Unsecured credit, fees, taxes, an automatic price, cables and wire loss,
shares, futures, insurance, money or power between sites, prices on Earth.
