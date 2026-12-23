# CivGov website

The companion website for CivGov, a Minecraft plugin for player-run governments. The plugin is proposed to CivMC in [CivMC/Civ#1029](https://github.com/CivMC/Civ/pull/1029).

It has the bill editor, the constitution editor, the rule maker, and pages for courts, elections, land, taxes and departments.

## AI disclosure

This website was written with LLMs, and so was this readme: Claude Opus 5.5 and Claude Opus 5.6 through Claude Code, and GPT-6.3 Astra through Codex. The code has not had a line-by-line review by a person.

## Running it

You need Node.js (tested with v25.6.1), a Minecraft server with the plugin, and the plugin's `government` MariaDB database.

```
npm ci
npm start
```

Then open http://localhost:3000. Type `/gov web` in the game to get a sign-in code.

| Setting | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | Port of the website |
| `BASE_URL` | http://localhost:3000 | Address people use to open it |
| `CIVGOV_BIND` | every network address | Set to `127.0.0.1` to allow only this computer |
| `DB_HOST`, `DB_PORT` | 127.0.0.1, 3306 | Where the database is |
| `DB_USER`, `DB_PASS` | mariadb, mariadb | The defaults of CivMC's Docker test setup. Change them anywhere else |

The page style and scripts are in `public/`. The HTML is made by `server.js`.

This has only been run on a local test server.
