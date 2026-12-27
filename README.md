# Chat Group By

A Hermes Desktop plugin that adds **Group by: Agent / Project / Machine** to the Chats sidebar of the redesigned interface.

<img src="docs/sidebar.png" width="320" alt="The Chats sidebar grouped by project, with chat and project names hidden">

- **Project** puts all chats of a project together, whichever agent they belong to. Chats outside any project get their own section.
- **Machine** has one group per connected computer.
- **Agent** is the list Hermes already has, unchanged.

In Project and Machine, every chat shows two circles: the machine and the agent's own avatar.

## What you can do in the list

- Right-click a chat, or use the **⋯** that replaces its time when you point at it, for Hermes' own chat menu.
- Drag a chat to reorder it, or onto another project to move it there. Drop it on **Not in a project** to take it out.
- Drag a project or machine heading to reorder the groups. `Alt+Up` and `Alt+Down` work for headings and chats too.
- Use **+** on a heading to start a chat there, **⋮** for the project or machine menu, and **+** beside **Projects** for a new project.
- See unread, working, needs-input and background markers. A folded group shows the most urgent one inside it.

**Sort by recent activity** at the bottom clears the order you dragged things into.

## Install

You need Hermes Desktop 1.1.1 or newer.

```bash
hermes plugins install mmhus/hermes-chat-group-by --enable
```

Then turn on **Chat Group By** in the app's list of installed plugins. If it is not listed yet, use **Rescan** there or restart the app.

To install it by hand instead, copy `desktop/plugin.js` to `desktop-plugins/chat-group-by/plugin.js` in your Hermes folder (`%LOCALAPPDATA%\hermes` on Windows, `~/.hermes` elsewhere).

## Before you install

**It is not in the Hermes plugin catalog, and a Hermes update can break it.** The plugin SDK has no place for a plugin inside the Chats sidebar ([hermes-agent#172791](https://github.com/NousResearch/hermes-agent/issues/172791)). This plugin therefore inserts its list next to the built-in one, hides the built-in one while another grouping is on, and passes menu clicks and drags on to it. Catalog rules do not allow that. `hermes plugins validate` reports it as a "desktop surface" failure.

If the sidebar changes and the plugin cannot find it, it leaves the built-in list alone and offers its own list as a **Chat groups** page in the left rail.

What it does with your data:

- It reads the list of chats, projects, agents and live status through Hermes, about every 30 seconds and when a chat changes. Live status is read every 5 seconds.
- It makes no network calls of its own, has no telemetry, and reads no files, clipboard or credentials.
- It stores only its own settings: the grouping, which groups are folded, and your order.
- Chats and projects change only through Hermes' own menus. When it moves a chat or opens **New project**, it works that menu out of sight and blocks your clicks and keys from reaching it for that moment.
- When names are ambiguous, for example two projects with one name under one agent, it does nothing and says so, because those menus can delete things.

## Limits

- The sidebar's **Filters** button does not affect the Project and Machine lists. While you search, Hermes' own list takes over.
- Your order applies to this list only, not to the Agent view.
- The plugin's own labels are in English.
- Tested on Windows with Hermes Desktop 1.1.1 and one machine. Reports from other systems and from setups with several machines are welcome.

## Development

`desktop/plugin.js` is the whole plugin, without a build step. The tests run it against a small fake of the sidebar:

```bash
cd test
npm install
npm test
```

## License

[MIT](LICENSE)
