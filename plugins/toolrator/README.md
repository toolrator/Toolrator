# Toolrator

Toolrator lets your agent search the agent web, resolve websites by domain, and connect directly to remote MCP endpoints without configuring each site first. This plugin adds the Toolrator connector to your agent, giving it three tools: search indexed sites, connect to a site's MCP endpoint, and sign in where a site asks for it. Search and open sites work without an account.

## What it runs

The plugin starts the connector with `npx -y @toolrator/toolconnector@0.5.14`. npx downloads that pinned
release from the public npm registry and runs it on your machine (Node.js 20 or newer). Source code:
[packages/toolconnector](https://github.com/toolrator/Toolrator/tree/main/packages/toolconnector),
Apache-2.0.

## What it sends and fetches

- **Searches** go to toolrator.org: the search words and filters your agent sends. They are used to
  answer and are not stored.
- **Calls** go straight from your machine to the remote MCP endpoint your agent picked. Toolrator is not a gateway
  and never sees them.
- **Domain lookups:** when your agent names a website instead of an endpoint URL, the connector asks
  toolrator.org which MCP endpoint that domain publishes via `.well-known`.
- **Sign-ins** to a server (OAuth in your browser, or a key you save) stay on your machine and are only
  ever sent to the server they belong to.
- **Call reports, only with your yes:** when the host app supports popup prompts, the connector asks
  you once whether it may report how calls to servers found through search went (server address,
  tool name, whether it worked, and the search words, reduced on your device). Without a popup
  prompt, reporting stays off unless you set `TOOLRATOR_TELEMETRY=on`. An agent cannot turn it on.
- **Your Toolrator account, only if you sign in to it:** the connector then loads your search settings
  from that account.
- **Local Toolpanel:** at start, the connector checks whether a Toolpanel runs on your own machine
  (127.0.0.1:7800). Set `TOOLPANEL_DISCOVERY=off` to skip this.

Privacy policy: [toolrator.org/privacy](https://toolrator.org/privacy).

## Try it

Ask your agent: "Find a site on the agent web for exchange rates and tell me today's EUR to USD rate."

Docs: [toolrator.org/docs](https://toolrator.org/docs) · Issues:
[github.com/toolrator/Toolrator/issues](https://github.com/toolrator/Toolrator/issues)
