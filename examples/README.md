# Examples

*Argotic · Developed By Soblend Development Studio*

| Example | |
| --- | --- |
| [bot](bot) | A bot with commands, separated from its connection so that it can be tested without WhatsApp |
| [archive.ts](archive.ts) | Keeps a copy of what arrives: texts, files and the recent history |
| [gateway.ts](gateway.ts) | Many accounts behind an HTTP server, with metrics for Prometheus |

With Node.js 22.18 or later they run as they are, in a project where `argotic` is installed:

```sh
node bot/main.ts
node --test bot/bot.test.ts
```

Before that version, Node.js needs the option `--experimental-strip-types`.
