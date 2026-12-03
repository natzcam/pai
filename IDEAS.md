# Ideas

Ideas that aren't built and aren't promised. Each one says why it's worth doing,
how it would fit what pai already has, and what's still open. When an idea is
built, its design moves into [DESIGN.md](./DESIGN.md) and leaves this file.

## What comes next, most needed first

- **Notifications for cloud agents.** A computer's agents push through
  Expo (DESIGN.md: Hosting agents); a cloud agent's session state reaches
  only a webhook (Managed Agents webhooks), which needs a receiver that's
  always on. A computer could be that receiver if it had the person's API
  key, which so far stays on the phone. Open: a relay, or the key on the
  computer.
- **A cloud model chat from the phone:** a raw model (no tools) on your API
  key, for quick questions without a computer or a container.
- **A hosted host,** as a paid tier, for people with no computer that's
  always on: a container per person running `pai daemon` on their own API
  key (Anthropic's terms don't allow running a person's Claude
  subscription there). Cloud agents already cover much of this.
