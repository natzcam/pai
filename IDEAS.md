# Ideas

Ideas that aren't built and aren't promised. Each one says why it's worth doing,
how it would fit what pai already has, and what's still open. When an idea is
built, its design moves into [DESIGN.md](./DESIGN.md) and leaves this file.

## What comes next, most needed first

- **Cloud agents, once every vendor has one.** An agent that runs in the
  vendor's cloud with no computer on, started from the phone on the
  person's own key. Anthropic's Managed Agents and Google's Jules API
  allow that; OpenAI's Codex Cloud needs a ChatGPT sign-in and has no API
  for it, so the experience would differ by vendor. Open: notifications
  (a cloud session's state reaches only a webhook, which needs a receiver
  that's always on), and groups and workflows (their turns would run on a
  phone, only while the app is open).
- **A cloud model chat from the phone:** a raw model (no tools) on your API
  key, for quick questions without a computer or a container.
- **A hosted host,** as a paid tier, for people with no computer that's
  always on: a container per person running `pai daemon` on their own API
  key (Anthropic's terms don't allow running a person's Claude
  subscription there).
