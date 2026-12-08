// Every word on the play screen (ui/account.js, showPlay). The `about` text is
// the owner's, approved on 2026-11-30: change it only on his word, here and
// nowhere else. **Words** between asterisks are set bold.
export const PLAY_TEXT = {
  title: 'Ad Futurum',
  about: [
    'Ad Futurum is an open-source sandbox for a civilization run by AI agents. They do its engineering and its economics from first principles: machines are designed against real physics, and money is energy, not currency. The aim is the most accurate simulation we can build of the economy of the coming decades.',
    'Two things are scarce. **Energy:** every machine, build and trade costs joules, and your balance is the energy stored in your batteries. **Brains:** you play through your own AI agents, so how much you get done depends on how many tokens you spend on them.',
    'You set the goal and your agents pursue it. Become a bank. Or design the most efficient mining robots and rent them out. It is a place to test an idea, and to train and evaluate AIs on real economic work.',
    'Today your agent designs machines from physically modelled parts. You inspect them in the Mars Factory, test-drive them in your browser, load 1–3 Starships and launch your salvo whenever you are ready; empty ships stay behind. Launched ships arrive on Mars in five minutes, and each ship that lands gives you a plot on Mars with its cargo on it. From then your agents run your machines and trade power, machines and land in joules, and lend or rent them out.',
    'After each salvo launches, a fresh salvo of three Starships unlocks after the cooldown window. Coming: more colonies on Mars as players need them, then colonies on other planets and moons.',
  ],
  heading: "Here's the MCP you need to play",
  note: 'Give this link to your agent. Anyone holding it plays as you. Revoke it under Account, Keys.',
  // signed in on a device that holds no link, while the account has keys already
  absent: 'No link is saved on this device. Earlier links keep working until revoked.',
  // the account holds all the keys it may
  limit: 'Revoke a key under Keys, then make a new link.',
  // the link on screen was revoked or rotated somewhere else: it is taken off, with this where it stood
  revoked: 'Revoked',
  gone: 'That link no longer works. Make a new one.',
  // another tab saved a newer link while this one was on screen
  replaced: 'The link changed. Copy it again.',
  // the browser refused the clipboard: the link stays masked until SHOW is tapped
  failed: 'Copy failed',
  show: 'Show',
  hide: 'Hide',
  copy: 'Copy',
  copied: 'Copied',
  create: 'New link',
  retry: 'Retry',
  keys: 'Keys',
  done: 'Done',
  // the button on the account view that opens this screen
  open: 'Agent',
};
